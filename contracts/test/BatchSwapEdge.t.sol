// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {BatchSwap} from "../src/BatchSwap.sol";
import {ISwapVenue} from "../src/ISwapVenue.sol";
import {ConfidentialWrapper} from "../src/ConfidentialWrapper.sol";

/// Test-only token with a chosen number of decimals and no faucet limit.
contract PlainToken is ERC20 {
    uint8 internal immutable _dec;

    constructor(string memory symbol_, uint8 decimals_) ERC20(symbol_, symbol_) {
        _dec = decimals_;
    }

    function decimals() public view override returns (uint8) {
        return _dec;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

/// Test-only venue that pays a fixed amount the test chooses, whatever comes in. It lets a
/// test put an exact number, with exact dust, in front of the settlement code.
contract FixedPayoutVenue is ISwapVenue {
    uint256 public payout;
    uint256 public lastAmountIn;
    uint256 public lastMinOut;

    function setPayout(uint256 payout_) external {
        payout = payout_;
    }

    function swap(IERC20 tokenIn, IERC20 tokenOut, uint256 amountIn, uint256 minAmountOut)
        external
        returns (uint256)
    {
        require(payout >= minAmountOut, "slippage");
        lastAmountIn = amountIn;
        lastMinOut = minAmountOut;
        tokenIn.transferFrom(msg.sender, address(this), amountIn);
        tokenOut.transfer(msg.sender, payout);
        return payout;
    }
}

/// The corners of settlement that the ordinary pool never reaches: a token with more decimals
/// than a confidential balance can carry, proceeds too large for 64 bits, and a failure after
/// the trade itself went through.
contract BatchSwapEdgeTest is TestFhevm {
    uint64 constant U = 1e6;
    uint256 constant RATE = 1e12; // 18 underlying decimals against 6 confidential ones

    PlainToken usd; // 6 decimals, one confidential unit per underlying unit
    PlainToken coin; // 18 decimals, one confidential unit per 1e12 underlying units
    ConfidentialWrapper cUsd;
    ConfidentialWrapper cCoin;
    FixedPayoutVenue venue;
    BatchSwap swap;
    Account alice;
    Account bob;

    function setUp() public override {
        super.setUp();
        usd = new PlainToken("tUSD", 6);
        coin = new PlainToken("tCOIN", 18);
        cUsd = new ConfidentialWrapper(IERC20(address(usd)), "Confidential tUSD", "ctUSD");
        cCoin = new ConfidentialWrapper(IERC20(address(coin)), "Confidential tCOIN", "ctCOIN");
        assertEq(cUsd.rate(), 1);
        assertEq(cCoin.rate(), RATE);
        venue = new FixedPayoutVenue();
        ERC7984ERC20Wrapper[] memory tokens = new ERC7984ERC20Wrapper[](2);
        tokens[0] = cUsd;
        tokens[1] = cCoin;
        swap = new BatchSwap(venue, tokens);
        alice = makeAccount("alice");
        bob = makeAccount("bob");
    }

    function _shield(PlainToken t, ConfidentialWrapper c, Account memory a, uint256 underlyingAmount) internal {
        t.mint(a.addr, underlyingAmount);
        vm.startPrank(a.addr);
        t.approve(address(c), underlyingAmount);
        c.wrap(a.addr, underlyingAmount);
        c.setOperator(address(swap), uint48(block.timestamp + 30 days));
        vm.stopPrank();
    }

    function _deposit(Account memory a, uint256 id, uint64 amount) internal {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(swap), a.addr);
        vm.prank(a.addr);
        swap.deposit(id, enc, proof);
    }

    function _unwrapId(uint256 id) internal view returns (bytes32 unwrapId) {
        (,,,,,,,, unwrapId,,) = swap.batches(id);
    }

    function _status(uint256 id) internal view returns (BatchSwap.Status s) {
        (,,,,, s,,,,,) = swap.batches(id);
    }

    function _totals(uint256 id) internal view returns (uint64 totalIn, uint64 totalOut) {
        (,,,,,,,,, totalIn, totalOut) = swap.batches(id);
    }

    function _closeAndSettle(uint256 id) internal returns (uint64 clear) {
        vm.warp(block.timestamp + 10 minutes);
        swap.close(id);
        bytes memory proof;
        (clear, proof) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(id)));
        swap.settle(id, clear, proof);
    }

    function _bal(ERC7984ERC20Wrapper t, Account memory a) internal returns (uint64) {
        euint64 h = t.confidentialBalanceOf(a.addr);
        if (euint64.unwrap(h) == bytes32(0)) return 0;
        return decrypt(h, address(t), a.key);
    }

    function _claim(uint256 id, Account memory a) internal {
        vm.prank(a.addr);
        swap.claim(id, a.addr);
    }

    // ------------------------------------------------- output with 18 decimals

    /// Proceeds arrive in a token with 18 decimals. Only whole confidential units are wrapped;
    /// the part smaller than one unit cannot be represented and stays in the contract.
    function test_outputWithMoreDecimals_wrapsWholeUnits_dustStays() public {
        _shield(usd, cUsd, alice, 1_000 * U);
        _shield(usd, cUsd, bob, 3_000 * U);
        uint256 dust = 123_456_789_012; // just under one confidential unit
        uint256 payout = 20 * 1e18 + dust;
        coin.mint(address(venue), payout);
        venue.setPayout(payout);

        // 0.005 coin per dollar, in underlying units: 5e15 out per 1e6 in.
        uint256 id = swap.open(cUsd, cCoin, uint48(block.timestamp + 10 minutes), 5e9 * 1e18, 2);
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 3_000 * U);
        uint64 clear = _closeAndSettle(id);

        assertEq(clear, 4_000 * U);
        assertEq(venue.lastAmountIn(), 4_000 * U);
        assertEq(venue.lastMinOut(), 20 * 1e18, "the floor is applied in underlying units");
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 4_000 * U);
        assertEq(totalOut, 20 * U, "20 coins in confidential units");
        assertEq(coin.balanceOf(address(cCoin)), 20 * 1e18, "whole units went into the wrapper");
        assertEq(coin.balanceOf(address(swap)), dust, "the remainder stays here");
        assertEq(coin.allowance(address(swap), address(cCoin)), 0, "nothing stays approved");

        _claim(id, alice);
        _claim(id, bob);
        assertEq(_bal(cCoin, alice), 5 * U);
        assertEq(_bal(cCoin, bob), 15 * U);
        assertEq(plaintextOf(cCoin.confidentialBalanceOf(address(swap))), 0);
    }

    // -------------------------------------------------- input with 18 decimals

    /// The input has 18 decimals. The amount traded is the proven sum times the token's rate,
    /// which is exactly what the token paid out for it.
    function test_inputWithMoreDecimals_tradesSumTimesRate() public {
        _shield(coin, cCoin, alice, 2 * 1e18);
        _shield(coin, cCoin, bob, 6 * 1e18);
        usd.mint(address(venue), 1_600 * U);
        venue.setPayout(1_600 * U);

        // 200 dollars a coin: 200e6 out per 1e18 in.
        uint256 id = swap.open(cCoin, cUsd, uint48(block.timestamp + 10 minutes), 2e8, 2);
        _deposit(alice, id, 2 * U);
        _deposit(bob, id, 6 * U);
        uint64 clear = _closeAndSettle(id);

        assertEq(clear, 8 * U);
        assertEq(venue.lastAmountIn(), 8 * 1e18, "sum times rate");
        assertEq(venue.lastMinOut(), 1_600 * U);
        assertEq(coin.balanceOf(address(venue)), 8 * 1e18);
        assertEq(coin.balanceOf(address(swap)), 0);
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 8 * U);
        assertEq(totalOut, 1_600 * U);

        _claim(id, alice);
        _claim(id, bob);
        assertEq(_bal(cUsd, alice), 400 * U);
        assertEq(_bal(cUsd, bob), 1_200 * U);
    }

    /// Same input, but the venue cannot meet the floor. The whole sum, times the rate, is
    /// wrapped back and every depositor gets their units back.
    function test_inputWithMoreDecimals_refundsInFull_whenFloorIsNotMet() public {
        _shield(coin, cCoin, alice, 2 * 1e18);
        _shield(coin, cCoin, bob, 6 * 1e18);
        usd.mint(address(venue), 1_599 * U);
        venue.setPayout(1_599 * U); // one dollar short of the floor

        uint256 id = swap.open(cCoin, cUsd, uint48(block.timestamp + 10 minutes), 2e8, 2);
        _deposit(alice, id, 2 * U);
        _deposit(bob, id, 6 * U);
        uint256 wrapperBefore = coin.balanceOf(address(cCoin));
        _closeAndSettle(id);

        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Refunded));
        assertEq(coin.balanceOf(address(swap)), 0, "all of it went back into the wrapper");
        assertEq(coin.balanceOf(address(cCoin)), wrapperBefore, "the wrapper holds what it held before the close");
        assertEq(coin.balanceOf(address(venue)), 0);
        assertEq(coin.allowance(address(swap), address(venue)), 0, "the venue keeps no approval");
        assertEq(usd.balanceOf(address(venue)), 1_599 * U);

        _claim(id, alice);
        _claim(id, bob);
        assertEq(_bal(cCoin, alice), 2 * U);
        assertEq(_bal(cCoin, bob), 6 * U);
        assertEq(_bal(cUsd, alice), 0);
    }

    // ---------------------------------------------------------- 64-bit ceiling

    /// The venue pays more than a confidential balance can hold. The proceeds are capped at
    /// the largest 64-bit amount, the batch settles, and the excess stays in the contract.
    function test_proceedsAboveUint64_areCapped() public {
        _shield(usd, cUsd, alice, 1_000 * U);
        _shield(usd, cUsd, bob, 3_000 * U);
        uint256 excess = 12_345;
        uint256 payout = uint256(type(uint64).max) * RATE + excess * RATE + 7;
        coin.mint(address(venue), payout);
        venue.setPayout(payout);

        uint256 id = swap.open(cUsd, cCoin, uint48(block.timestamp + 10 minutes), 1, 2);
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 3_000 * U);
        _closeAndSettle(id);

        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Settled));
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 4_000 * U);
        assertEq(totalOut, type(uint64).max);
        assertEq(coin.balanceOf(address(cCoin)), uint256(type(uint64).max) * RATE);
        assertEq(coin.balanceOf(address(swap)), excess * RATE + 7, "what could not be wrapped stays here");

        // The split is computed without overflowing, even at the ceiling.
        _claim(id, alice);
        _claim(id, bob);
        assertEq(_bal(cCoin, alice), type(uint64).max / 4);
        assertEq(_bal(cCoin, bob), uint64((uint256(type(uint64).max) * 3) / 4));
    }

    /// The trade goes through but its proceeds cannot be wrapped: the output token already
    /// has holders, and adding a capped 64-bit amount would overflow its supply. The trade is
    /// undone and the batch refunded. Before, `settle` reverted every time and the deposits
    /// were stuck for good.
    function test_failureAfterTheTrade_refundsInsteadOfBlockingTheBatch() public {
        _shield(usd, cUsd, alice, 1_000 * U);
        _shield(usd, cUsd, bob, 3_000 * U);
        _shield(coin, cCoin, bob, 1 * 1e18); // the output token is already in use
        uint256 payout = (uint256(type(uint64).max) + 1) * RATE;
        coin.mint(address(venue), payout);
        venue.setPayout(payout);

        uint256 id = swap.open(cUsd, cCoin, uint48(block.timestamp + 10 minutes), 1, 2);
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 3_000 * U);
        _closeAndSettle(id);

        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Refunded));
        assertEq(coin.balanceOf(address(venue)), payout, "the trade was undone");
        assertEq(usd.balanceOf(address(venue)), 0);
        assertEq(usd.balanceOf(address(swap)), 0);
        assertEq(usd.allowance(address(swap), address(venue)), 0);

        _claim(id, alice);
        _claim(id, bob);
        assertEq(_bal(cUsd, alice), 1_000 * U);
        assertEq(_bal(cUsd, bob), 3_000 * U);
        assertEq(_bal(cCoin, bob), 1 * U, "bob's own coins are untouched");
    }
}
