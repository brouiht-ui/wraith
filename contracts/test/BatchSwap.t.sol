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
    /// A floor the test pool clears: 0.004 shares per dollar, 250 dollars a share at worst.
    uint256 constant FLOOR = 0.004e18;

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
        uint256 id = _open(FLOOR, 3);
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
        uint256 id = _open(FLOOR, 2);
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
        uint256 id = _open(FLOOR, 2);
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
        uint256 id = _open(FLOOR, 2);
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
        uint256 id = _open(FLOOR, 2);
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
        swap.open(other, cAapl, uint48(block.timestamp + 10 minutes), FLOOR, 0);
        vm.expectRevert(BatchSwap.UnsupportedToken.selector);
        swap.open(cUsd, other, uint48(block.timestamp + 10 minutes), FLOOR, 0);
    }

    /// A batch with no floor would let whoever calls `settle` pick the price.
    function test_open_rejectsZeroFloor() public {
        vm.expectRevert(BatchSwap.BadParams.selector);
        swap.open(cUsd, cAapl, uint48(block.timestamp + 10 minutes), 0, 2);
        // The smallest floor is accepted; the opener decides how tight it is.
        swap.open(cUsd, cAapl, uint48(block.timestamp + 10 minutes), 1, 2);
    }

    /// The step `settle` runs through itself cannot be called by anyone else.
    function test_tradeAndWrap_onlyTheContractItself() public {
        uint256 id = _open(FLOOR, 2);
        _deposit(alice, id, 100 * U);
        _deposit(bob, id, 100 * U);
        vm.warp(block.timestamp + 10 minutes);
        swap.close(id);
        vm.prank(alice.addr);
        vm.expectRevert(BatchSwap.WrongStatus.selector);
        swap.tradeAndWrap(id, 200 * U);
    }

    /// Two batches are open at once and their money sits in the same contract balance. Each
    /// settles on its own sum and pays only its own depositors.
    function test_twoBatchesAtOnce_settleAndPayIndependently() public {
        uint256 a = _open(FLOOR, 2);
        uint256 b = _open(FLOOR, 2);
        _deposit(alice, a, 1_000 * U);
        _deposit(bob, b, 500 * U);
        _deposit(bob, a, 3_000 * U);
        _deposit(carol, b, 1_500 * U);

        vm.warp(block.timestamp + 10 minutes);
        swap.close(a);
        swap.close(b);
        (uint64 clearA, bytes memory proofA) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(a)));
        (uint64 clearB, bytes memory proofB) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(b)));
        assertEq(clearA, 4_000 * U);
        assertEq(clearB, 2_000 * U);

        // One batch's proof does not settle the other.
        vm.expectRevert();
        swap.settle(a, clearB, proofB);

        // The later batch settles first, while the earlier one's money is not even here yet.
        uint256 expectedB = amm.quote(IERC20(address(usd)), 2_000 * U);
        swap.settle(b, clearB, proofB);
        assertEq(uint8(_status(a)), uint8(BatchSwap.Status.Unwrapping), "the other batch is untouched");
        uint256 expectedA = amm.quote(IERC20(address(usd)), 4_000 * U);
        swap.settle(a, clearA, proofA);

        (uint64 inA, uint64 outA) = _totals(a);
        (uint64 inB, uint64 outB) = _totals(b);
        assertEq(inA, 4_000 * U);
        assertEq(inB, 2_000 * U);
        assertEq(outA, expectedA);
        assertEq(outB, expectedB);
        assertEq(usd.balanceOf(address(swap)), 0, "every dollar of both sums was traded");

        vm.prank(carol.addr);
        swap.claim(b, carol.addr);
        vm.prank(alice.addr);
        swap.claim(a, alice.addr);
        vm.prank(bob.addr);
        swap.claim(a, bob.addr);
        vm.prank(bob.addr);
        swap.claim(b, bob.addr);

        // Alice was only in the first batch and cannot claim from the second.
        vm.prank(alice.addr);
        vm.expectRevert(BatchSwap.NothingToClaim.selector);
        swap.claim(b, alice.addr);

        assertEq(_bal(cAapl, alice), uint256(outA) / 4);
        assertEq(_bal(cAapl, bob), (uint256(outA) * 3) / 4 + uint256(outB) / 4);
        assertEq(_bal(cAapl, carol), (uint256(outB) * 3) / 4);
        // Whatever is left is rounding dust: less than one unit per claim.
        uint256 paid = uint256(_bal(cAapl, alice)) + _bal(cAapl, bob) + _bal(cAapl, carol);
        uint256 left = plaintextOf(cAapl.confidentialBalanceOf(address(swap)));
        assertEq(paid + left, uint256(outA) + outB, "nothing was created or lost");
        assertLt(left, 4, "only rounding dust stays behind");
    }

    /// One batch trades and the other is refunded, out of the same balances. The refund must
    /// come back in full and must not eat into the other batch's proceeds.
    function test_twoBatchesAtOnce_oneSettlesOneRefunds() public {
        uint256 good = _open(FLOOR, 2);
        uint256 bad = _open(0.006e18, 2); // a floor the pool cannot meet
        _deposit(alice, good, 1_000 * U);
        _deposit(bob, good, 1_000 * U);
        _deposit(alice, bad, 700 * U);
        _deposit(carol, bad, 300 * U);

        vm.warp(block.timestamp + 10 minutes);
        swap.close(good);
        swap.close(bad);
        (uint64 clearGood, bytes memory proofGood) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(good)));
        (uint64 clearBad, bytes memory proofBad) = decryptPublicWithSignatures(euint64.wrap(_unwrapId(bad)));
        swap.settle(good, clearGood, proofGood);
        swap.settle(bad, clearBad, proofBad);
        assertEq(uint8(_status(good)), uint8(BatchSwap.Status.Settled));
        assertEq(uint8(_status(bad)), uint8(BatchSwap.Status.Refunded));
        assertEq(usd.balanceOf(address(swap)), 0, "the refunded sum was wrapped again, not left loose");

        (, uint64 out) = _totals(good);
        vm.prank(alice.addr);
        swap.claim(bad, alice.addr);
        vm.prank(carol.addr);
        swap.claim(bad, carol.addr);
        vm.prank(alice.addr);
        swap.claim(good, alice.addr);
        vm.prank(bob.addr);
        swap.claim(good, bob.addr);

        assertEq(_bal(cUsd, alice), 9_000 * U, "the refund came back; the traded part did not");
        assertEq(_bal(cUsd, carol), 10_000 * U);
        assertEq(_bal(cUsd, bob), 9_000 * U);
        assertEq(_bal(cAapl, alice), out / 2);
        assertEq(_bal(cAapl, bob), out / 2);
        assertEq(_bal(cAapl, carol), 0);
        assertEq(plaintextOf(cUsd.confidentialBalanceOf(address(swap))), 0, "no input is left in the contract");
    }

    /// Every deposit turned out to be zero. The batch still closes cleanly, with no trade.
    function test_settle_zeroTotal() public {
        uint256 id = _open(FLOOR, 2);
        _deposit(alice, id, 0);
        _deposit(bob, id, 50_000 * U); // more than bob has, so it counts as zero
        uint256 poolUsdBefore = usd.balanceOf(address(amm));
        uint64 clear = _closeAndSettle(id);
        assertEq(clear, 0);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Settled));
        (uint64 totalIn, uint64 totalOut) = _totals(id);
        assertEq(totalIn, 0);
        assertEq(totalOut, 0);
        assertEq(usd.balanceOf(address(amm)), poolUsdBefore, "nothing to trade");

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        vm.prank(alice.addr);
        vm.expectRevert(BatchSwap.NothingToClaim.selector);
        swap.claim(id, alice.addr);
        assertEq(_bal(cAapl, alice), 0);
        assertEq(_bal(cAapl, bob), 0);
        assertEq(_bal(cUsd, alice), 10_000 * U);
        assertEq(_bal(cUsd, bob), 10_000 * U);
    }

    /// The unwrap was finalized on the token by a stranger, so the money was already here when
    /// `settle` ran. The floor is not met. The refund is the proven sum, wrapped back.
    function test_refunds_whenPriceFloorIsNotMet_afterDirectFinalize() public {
        uint256 id = _open(0.006e18, 2);
        _deposit(alice, id, 1_000 * U);
        _deposit(bob, id, 2_000 * U);
        vm.warp(block.timestamp + 10 minutes);
        swap.close(id);
        bytes32 unwrapId = _unwrapId(id);
        (uint64 clear, bytes memory proof) = decryptPublicWithSignatures(euint64.wrap(unwrapId));
        vm.prank(carol.addr);
        cUsd.finalizeUnwrap(unwrapId, clear, proof);
        // Loose dollars that belong to nobody must not be swept into the refund.
        usd.mint(address(swap), 77 * U);

        uint256 poolUsdBefore = usd.balanceOf(address(amm));
        swap.settle(id, clear, proof);
        assertEq(uint8(_status(id)), uint8(BatchSwap.Status.Refunded));
        assertEq(usd.balanceOf(address(amm)), poolUsdBefore, "no trade happened");
        assertEq(usd.balanceOf(address(swap)), 77 * U, "exactly the proven sum was wrapped back");
        assertEq(usd.allowance(address(swap), address(amm)), 0, "the venue keeps no approval");

        vm.prank(alice.addr);
        swap.claim(id, alice.addr);
        vm.prank(bob.addr);
        swap.claim(id, bob.addr);
        assertEq(_bal(cUsd, alice), 10_000 * U);
        assertEq(_bal(cUsd, bob), 10_000 * U);
    }
}
