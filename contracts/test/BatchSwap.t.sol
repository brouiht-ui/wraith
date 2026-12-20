// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC7984ERC20Wrapper} from "@openzeppelin/confidential-contracts/token/ERC7984/extensions/ERC7984ERC20Wrapper.sol";
import {BatchSwap} from "../src/BatchSwap.sol";
import {StockToken} from "../src/StockToken.sol";
import {ConfidentialWrapper} from "../src/ConfidentialWrapper.sol";
import {MockAmm} from "./MockAmm.sol";

contract BatchSwapTest is TestFhevm {
    uint64 constant U = 1e6;

    StockToken usd;
    StockToken aapl;
    ConfidentialWrapper cUsd;
    ConfidentialWrapper cAapl;
    MockAmm amm;
    BatchSwap swap;
    Account alice;
    Account bob;
    Account carol;
    Account fresh;

    function setUp() public override {
        super.setUp();
        usd = new StockToken("Test Dollar", "tUSD");
        aapl = new StockToken("Test Apple", "tAAPL");
        cUsd = new ConfidentialWrapper(IERC20(address(usd)), "Confidential tUSD", "ctUSD");
        cAapl = new ConfidentialWrapper(IERC20(address(aapl)), "Confidential tAAPL", "ctAAPL");
        amm = new MockAmm(IERC20(address(usd)), IERC20(address(aapl)));
        // Pool priced at 200 dollars a share: 2,000,000 tUSD against 10,000 tAAPL.
        for (uint256 i; i < 20; ++i) {
            usd.mint(address(amm), 100_000 * U);
        }
        aapl.mint(address(amm), 10_000 * U);
        ERC7984ERC20Wrapper[] memory tokens = new ERC7984ERC20Wrapper[](2);
        tokens[0] = cUsd;
        tokens[1] = cAapl;
        swap = new BatchSwap(amm, tokens);

        alice = makeAccount("alice");
        bob = makeAccount("bob");
        carol = makeAccount("carol");
        fresh = makeAccount("fresh one-time account");
        _shield(alice, 10_000 * U);
        _shield(bob, 10_000 * U);
        _shield(carol, 10_000 * U);
    }

    function _shield(Account memory a, uint64 amount) internal {
        usd.mint(a.addr, amount);
        vm.startPrank(a.addr);
        usd.approve(address(cUsd), amount);
        cUsd.wrap(a.addr, amount);
        cUsd.setOperator(address(swap), uint48(block.timestamp + 30 days));
        vm.stopPrank();
    }

    function _open(uint256 minPriceE18, uint32 minDepositors) internal returns (uint256) {
        return swap.open(cUsd, cAapl, uint48(block.timestamp + 10 minutes), minPriceE18, minDepositors);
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

    // ------------------------------------------------------------------ tests

    function test_batchTradesOnce_andSplitsProRata() public {
        uint256 id = _open(0.004e18, 2); // floor: 0.004 shares per dollar = 250 dollars a share
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 3_000 * U);
        _deposit(carol, id, 0); // cover: an encrypted zero is a valid deposit

        uint256 expectedOut = amm.quote(IERC20(address(usd)), 4_000 * U);
        uint256 poolUsdBefore = usd.balanceOf(address(amm));
        uint64 clear = _closeAndSettle(id);

        assertEq(clear, 4_000 * U, "only the sum is revealed");
        assertEq(usd.balanceOf(address(amm)) - poolUsdBefore, 4_000 * U, "one trade for the whole batch");
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 4_000 * U);
        assertEq(totalOut, expectedOut);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Settled));

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, fresh.addr); // proceeds can go to an account unrelated to the depositor
        vm.prank(carol.addr);
        swap.claim(id, carol.addr);

        assertEq(_bal(cAapl, alice), expectedOut / 4, "alice put in a quarter");
        assertEq(_bal(cAapl, fresh), (expectedOut * 3) / 4, "bob put in three quarters");
        assertEq(_bal(cAapl, bob), 0);
        assertEq(_bal(cAapl, carol), 0, "a zero deposit earns nothing");
        assertEq(_bal(cUsd, alice), 9_000 * U);
        assertEq(_bal(cUsd, bob), 7_000 * U);
        assertEq(_bal(cUsd, carol), 10_000 * U);
        emit log_named_uint("shares bought for 4,000 dollars (6 decimals)", expectedOut);
    }

    function test_refunds_whenTooFewDepositors_withoutRevealingAnything() public {
        uint256 id = _open(0, 3);
        _deposit(alice, id, 500 * U);
        _deposit(bob, id, 700 * U);
        vm.warp(block.timestamp + 10 minutes);
        swap.close(id);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Refunded));
        assertEq(_unwrapId(id), bytes32(0), "no decryption was ever requested");

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        assertEq(_bal(cUsd, alice), 10_000 * U);
        assertEq(_bal(cUsd, bob), 10_000 * U);
    }

    function test_refunds_whenPriceFloorIsNotMet() public {
        uint256 id = _open(0.006e18, 2); // demands shares at about 166 dollars; the pool is at 200
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 2_000 * U);
        uint256 poolUsdBefore = usd.balanceOf(address(amm));
        _closeAndSettle(id);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Refunded));
        assertEq(usd.balanceOf(address(amm)), poolUsdBefore, "no trade happened");

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        assertEq(_bal(cUsd, alice), 10_000 * U);
        assertEq(_bal(cUsd, bob), 10_000 * U);
        assertEq(_bal(cAapl, alice), 0);
    }

    function test_overdepositCountsAsZero() public {
        uint256 id = _open(0, 2);
        _deposit(alice, id, 50_000 * U); // alice only has 10,000
        _deposit(bob, id, 1_000 * U);
        uint64 clear = _closeAndSettle(id);
        assertEq(clear, 1_000 * U);
        (, uint64 totalOut) = _totals(id);
        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        assertEq(_bal(cAapl, alice), 0);
        assertEq(_bal(cAapl, bob), totalOut);
        assertEq(_bal(cUsd, alice), 10_000 * U, "nothing left alice's balance");
    }

    function test_twoDepositsBySameAccountAddUp() public {
        uint256 id = _open(0, 2);
        _deposit(alice, id, 400 * U);
        _deposit(alice, id, 600 * U);
        _deposit(bob, id, 1_000 * U);
        (,,, uint32 depositors,,,,,,,) = swap.batches(id);
        assertEq(depositors, 2);
        _closeAndSettle(id);
        (, uint64 totalOut) = _totals(id);
        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        assertEq(_bal(cAapl, alice), totalOut / 2);
    }

    function test_guards() public {
        uint256 id = _open(0, 2);
        _deposit(alice, id, 100 * U);
        _deposit(bob, id, 100 * U);

        vm.expectRevert(BatchSwap.TooEarly.selector);
        swap.close(id);
        vm.prank(alice.addr);
        vm.expectRevert(BatchSwap.WrongStatus.selector);
        swap.claim(id, alice.addr);

        vm.warp(block.timestamp + 10 minutes);
        (externalEuint64 enc, bytes memory proof) = encryptUint64(1, address(swap), carol.addr);
        vm.prank(carol.addr);
        vm.expectRevert(BatchSwap.NotOpen.selector);
        swap.deposit(id, enc, proof);

        swap.close(id);
        (uint64 clear, bytes memory dproof) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(id)));
        // A wrong sum is rejected by the network's proof check.
        vm.expectRevert();
        swap.settle(id, clear + 1, dproof);
        swap.settle(id, clear, dproof);
        vm.expectRevert(BatchSwap.WrongStatus.selector);
        swap.settle(id, clear, dproof);

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(alice.addr);
        vm.expectRevert(BatchSwap.NothingToClaim.selector);
        swap.claim(id, alice.addr);
        vm.prank(carol.addr);
        vm.expectRevert(BatchSwap.NothingToClaim.selector);
        swap.claim(id, carol.addr);
    }

    /// Anyone can finalize the unwrap on the token itself. The batch must still settle and pay.
    function test_attack_directFinalizeOnTheToken_batchStillSettles() public {
        uint256 id = _open(0, 2);
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 3_000 * U);
        vm.warp(block.timestamp + 10 minutes);
        swap.close(id);
        bytes32 unwrapId = _unwrapId(id);
        (uint64 clear, bytes memory proof) = decryptPublicWithSignatures(euint64.wrap(unwrapId));

        vm.prank(carol.addr);
        cUsd.finalizeUnwrap(unwrapId, clear, proof);
        assertEq(usd.balanceOf(address(swap)), 4_000 * U, "the money arrived outside settle");

        // A wrong sum is still refused once the token has nothing left to finalize.
        vm.expectRevert();
        swap.settle(id, clear + 1, proof);

        swap.settle(id, clear, proof);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Settled));
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 4_000 * U);
        assertGt(totalOut, 0);

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        assertEq(_bal(cAapl, alice), totalOut / 4);
        assertEq(_bal(cAapl, bob), (uint256(totalOut) * 3) / 4);
    }

    /// A token this contract was not deployed with cannot open a batch, in either position,
    /// so nothing it reports is ever paid out of the shared balance.
    function test_attack_unknownTokenCannotOpenABatch() public {
        ConfidentialWrapper other = new ConfidentialWrapper(IERC20(address(usd)), "Other", "cOTHER");
        vm.expectRevert(BatchSwap.UnsupportedToken.selector);
        swap.open(other, cAapl, uint48(block.timestamp + 10 minutes), 0, 0);
        vm.expectRevert(BatchSwap.UnsupportedToken.selector);
        swap.open(cUsd, other, uint48(block.timestamp + 10 minutes), 0, 0);
    }
}
