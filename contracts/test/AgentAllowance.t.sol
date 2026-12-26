// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput, LibEncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {TypedValue} from "@fhevm/forge/TypedValue.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {Announcer} from "../src/Announcer.sol";
import {AgentAllowance} from "../src/AgentAllowance.sol";
import {MockCUSD} from "./MockCUSD.sol";

/// An agent that is a contract. When it receives BNB (a stipend, as one of its own outputs)
/// it calls back into the allowance once with a second, prepared payment.
contract ReentrantAgent {
    address public target;
    bytes public inner;
    bool public armed;
    bool public innerOk;
    bool public innerRan;

    function arm(address target_, bytes calldata inner_) external {
        target = target_;
        inner = inner_;
        armed = true;
    }

    function run(bytes calldata outer) external payable {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(outer);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }

    receive() external payable {
        if (armed) {
            armed = false;
            innerRan = true;
            (innerOk,) = target.call(inner);
        }
    }
}

/// A contract with no way to receive BNB.
contract NoReceive {
    function run(address target, bytes calldata data) external payable {
        (bool ok, bytes memory ret) = target.call{value: msg.value}(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}

contract AgentAllowanceTest is TestFhevm {
    using LibEncryptedInput for EncryptedInput;

    uint64 constant U = 1e6;
    uint64 constant MAX = type(uint64).max;
    uint256 constant STIPEND = 0.001 ether;

    MockCUSD cusd;
    Announcer announcer;
    AgentAllowance allow;

    Account owner;
    Account agent;
    Account owner2;
    Account agent2;
    Account stranger;
    Account r1;
    Account r2;
    Account r3;
    Account r4;

    // the encrypted values of the most recent Paid event
    euint64 lastRequested;
    euint64 lastSent;

    function setUp() public override {
        super.setUp();
        vm.warp(1_800_000_000);
        cusd = new MockCUSD();
        announcer = new Announcer();
        allow = new AgentAllowance(IERC7984(address(cusd)), announcer);
        owner = makeAccount("owner");
        agent = makeAccount("agent");
        owner2 = makeAccount("owner2");
        agent2 = makeAccount("agent2");
        stranger = makeAccount("stranger");
        r1 = makeAccount("r1");
        r2 = makeAccount("r2");
        r3 = makeAccount("r3");
        r4 = makeAccount("r4");
        cusd.mint(owner.addr, 1000 * U);
        cusd.mint(owner2.addr, 1000 * U);
        vm.deal(owner.addr, 10 ether);
        vm.deal(owner2.addr, 10 ether);
        vm.deal(agent.addr, 10 ether);
        vm.deal(agent2.addr, 10 ether);
        vm.deal(stranger.addr, 10 ether);
        _operator(owner.addr);
        _operator(owner2.addr);
    }

    // ---------------------------------------------------------------- helpers

    function _operator(address who) internal {
        vm.prank(who);
        cusd.setOperator(address(allow), uint48(block.timestamp + 365 days));
    }

    function _create(Account memory o, address agentAddr, uint64 funds, uint64 limit, uint256 value)
        internal
        returns (uint256 id)
    {
        EncryptedInput memory e = encryptValues(tvUint64(funds), tvUint64(limit), address(allow), o.addr);
        bytes memory proof = e.inputProof();
        vm.prank(o.addr);
        id = allow.create{value: value}(agentAddr, e.externalEuint64At(0), e.externalEuint64At(1), proof);
    }

    function _outs(address[] memory to, uint64[] memory amounts, address user)
        internal
        returns (AgentAllowance.Output[] memory outs, bytes memory proof)
    {
        TypedValue[] memory vals = new TypedValue[](amounts.length);
        for (uint256 i; i < amounts.length; ++i) {
            vals[i] = tvUint64(amounts[i]);
        }
        EncryptedInput memory e = encryptValues(vals, address(allow), user);
        proof = e.inputProof();
        outs = new AgentAllowance.Output[](to.length);
        for (uint256 i; i < to.length; ++i) {
            outs[i] = AgentAllowance.Output({
                stealthAccount: to[i],
                viewTag: bytes1(uint8(i)),
                ciphertext: new bytes(1088),
                memo: "",
                amount: e.externalEuint64At(i)
            });
        }
    }

    function _readPaid() internal {
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(allow) && logs[i].topics[0] == AgentAllowance.Paid.selector) {
                (lastRequested, lastSent,,,) = abi.decode(logs[i].data, (euint64, euint64, uint256, uint256, bytes));
            }
        }
    }

    function _pay(uint256 id, Account memory ag, address[] memory to, uint64[] memory amounts, uint256 stipend)
        internal
    {
        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(to, amounts, ag.addr);
        vm.recordLogs();
        vm.prank(ag.addr);
        allow.pay{value: stipend * to.length}(id, outs, proof, stipend, "note");
        _readPaid();
    }

    function _pay1(uint256 id, Account memory ag, address to, uint64 amount) internal {
        _pay(id, ag, _a(to), _u(amount), 0);
    }

    function _balH(uint256 id) internal view returns (euint64 h) {
        (,,,, h,,) = allow.allowances(id);
    }

    function _limH(uint256 id) internal view returns (euint64 h) {
        (,,,,, h,) = allow.allowances(id);
    }

    function _spentH(uint256 id) internal view returns (euint64 h) {
        (,,,,,, h) = allow.allowances(id);
    }

    function _bal(uint256 id, Account memory who) internal returns (uint64) {
        return decrypt(_balH(id), address(allow), who.key);
    }

    function _lim(uint256 id, Account memory who) internal returns (uint64) {
        return decrypt(_limH(id), address(allow), who.key);
    }

    function _spent(uint256 id, Account memory who) internal returns (uint64) {
        return decrypt(_spentH(id), address(allow), who.key);
    }

    /// What `who` holds in the token, decrypted with their own key.
    function _held(Account memory who) internal returns (uint64) {
        euint64 h = cusd.confidentialBalanceOf(who.addr);
        if (euint64.unwrap(h) == bytes32(0)) return 0;
        return decrypt(h, address(cusd), who.key);
    }

    /// What the allowance contract itself holds in the token (test cheat, no key involved).
    function _pool() internal returns (uint64) {
        return plaintextOf(cusd.confidentialBalanceOf(address(allow)));
    }

    function decryptExt(euint64 h, address c, uint256 key) external returns (uint64) {
        return decrypt(h, c, key);
    }

    function _cannotDecrypt(euint64 h, address c, uint256 key) internal {
        try this.decryptExt(h, c, key) returns (uint64) {
            fail("decryption should have been refused");
        } catch {}
    }

    function _a(address a) internal pure returns (address[] memory arr) {
        arr = new address[](1);
        arr[0] = a;
    }

    function _a(address a, address b) internal pure returns (address[] memory arr) {
        arr = new address[](2);
        arr[0] = a;
        arr[1] = b;
    }

    function _a(address a, address b, address c) internal pure returns (address[] memory arr) {
        arr = new address[](3);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
    }

    function _a(address a, address b, address c, address d) internal pure returns (address[] memory arr) {
        arr = new address[](4);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
        arr[3] = d;
    }

    function _u(uint64 a) internal pure returns (uint64[] memory arr) {
        arr = new uint64[](1);
        arr[0] = a;
    }

    function _u(uint64 a, uint64 b) internal pure returns (uint64[] memory arr) {
        arr = new uint64[](2);
        arr[0] = a;
        arr[1] = b;
    }

    function _u(uint64 a, uint64 b, uint64 c) internal pure returns (uint64[] memory arr) {
        arr = new uint64[](3);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
    }

    function _u(uint64 a, uint64 b, uint64 c, uint64 d) internal pure returns (uint64[] memory arr) {
        arr = new uint64[](4);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
        arr[3] = d;
    }

    /// Nothing reached any of the four recipients and the allowance is untouched.
    function _assertNothingMoved(uint256 id, uint64 balance, uint64 spent) internal {
        assertEq(_held(r1), 0, "r1 got nothing");
        assertEq(_held(r2), 0, "r2 got nothing");
        assertEq(_held(r3), 0, "r3 got nothing");
        assertEq(_held(r4), 0, "r4 got nothing");
        assertEq(_bal(id, owner), balance, "balance unchanged");
        assertEq(_spent(id, owner), spent, "spent unchanged");
        assertEq(decrypt(lastSent, address(allow), owner.key), 0, "sent is zero");
    }

    // ----------------------------------------------------------------- create

    function test_create_fundsAllowanceAndForwardsBnb() public {
        uint256 before = agent.addr.balance;
        vm.recordLogs();
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0.05 ether);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 created;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == AgentAllowance.Created.selector) {
                created++;
                assertEq(uint256(logs[i].topics[1]), 1);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), owner.addr);
                assertEq(address(uint160(uint256(logs[i].topics[3]))), agent.addr);
            }
        }
        assertEq(created, 1);

        assertEq(id, 1);
        assertEq(allow.count(), 1);
        (address o, address a, bool paused, uint64 start,,,) = allow.allowances(id);
        assertEq(o, owner.addr);
        assertEq(a, agent.addr);
        assertFalse(paused);
        assertEq(start, block.timestamp);
        assertEq(_bal(id, owner), 300 * U);
        assertEq(_lim(id, owner), 100 * U);
        assertEq(_spent(id, owner), 0);
        assertEq(_held(owner), 700 * U, "owner was debited");
        assertEq(_pool(), 300 * U, "the contract holds the funds");
        assertEq(agent.addr.balance, before + 0.05 ether, "gas money forwarded to the agent");
        assertEq(address(allow).balance, 0);
    }

    function test_create_ownerHoldsTooLittle_creditsZero() public {
        uint256 id = _create(owner, agent.addr, 5000 * U, 100 * U, 0); // owner holds 1000
        assertEq(_bal(id, owner), 0, "nothing was credited");
        assertEq(_held(owner), 1000 * U, "owner keeps everything");
        assertEq(_pool(), 0);

        // and the empty allowance cannot pay
        _pay1(id, agent, r1.addr, 1 * U);
        _assertNothingMoved(id, 0, 0);
    }

    function test_create_reverts() public {
        EncryptedInput memory e = encryptValues(tvUint64(1 * U), tvUint64(1 * U), address(allow), owner.addr);
        bytes memory proof = e.inputProof();
        vm.prank(owner.addr);
        vm.expectRevert(AgentAllowance.ZeroAgent.selector);
        allow.create(address(0), e.externalEuint64At(0), e.externalEuint64At(1), proof);

        // someone who never made the contract an operator cannot open one
        cusd.mint(stranger.addr, 10 * U);
        EncryptedInput memory s = encryptValues(tvUint64(1 * U), tvUint64(1 * U), address(allow), stranger.addr);
        bytes memory sproof = s.inputProof();
        vm.prank(stranger.addr);
        vm.expectRevert();
        allow.create(agent.addr, s.externalEuint64At(0), s.externalEuint64At(1), sproof);
    }

    // -------------------------------------------------------------------- pay

    function test_pay_withinLimit_realOutputAmongDecoys() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        uint256 agentBnb = agent.addr.balance;

        (AgentAllowance.Output[] memory outs, bytes memory proof) =
            _outs(_a(r1.addr, r2.addr, r3.addr, r4.addr), _u(0, 40 * U, 0, 0), agent.addr);
        vm.recordLogs();
        vm.prank(agent.addr);
        allow.pay{value: 4 * STIPEND}(id, outs, proof, STIPEND, "for the owner's eyes");

        // What an observer sees: four transfers and four announcements of the same shape.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 transfers;
        uint256 announcements;
        uint256 paid;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IERC7984.ConfidentialTransfer.selector) {
                transfers++;
                assertEq(logs[i].data.length, 0, "a transfer event carries no plaintext");
            }
            if (logs[i].topics[0] == Announcer.Announcement.selector) announcements++;
            if (logs[i].topics[0] == AgentAllowance.Paid.selector) {
                paid++;
                assertEq(uint256(logs[i].topics[1]), id);
                uint256 n;
                uint256 each;
                bytes memory note;
                (lastRequested, lastSent, n, each, note) =
                    abi.decode(logs[i].data, (euint64, euint64, uint256, uint256, bytes));
                assertEq(n, 4);
                assertEq(each, STIPEND);
                assertEq(note, bytes("for the owner's eyes"));
            }
        }
        assertEq(transfers, 4);
        assertEq(announcements, 4);
        assertEq(paid, 1);

        assertEq(_held(r2), 40 * U, "the real output holds the payment");
        assertEq(_held(r1), 0, "decoy holds zero");
        assertEq(_held(r3), 0, "decoy holds zero");
        assertEq(_held(r4), 0, "decoy holds zero");
        assertEq(r1.addr.balance, STIPEND);
        assertEq(r2.addr.balance, STIPEND);
        assertEq(r3.addr.balance, STIPEND);
        assertEq(r4.addr.balance, STIPEND);
        assertEq(agent.addr.balance, agentBnb - 4 * STIPEND);
        assertEq(address(allow).balance, 0, "no BNB is left in the contract");

        // accounting
        assertEq(_bal(id, owner), 260 * U);
        assertEq(_spent(id, owner), 40 * U);
        assertEq(_lim(id, owner), 100 * U);
        assertEq(_pool(), 260 * U);
        assertEq(decrypt(lastSent, address(allow), owner.key), 40 * U);
        assertEq(decrypt(lastRequested, address(allow), owner.key), 40 * U);
    }

    function test_pay_splitAcrossTwoRealOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr), _u(30 * U, 0, 70 * U), 0);
        assertEq(_held(r1), 30 * U);
        assertEq(_held(r2), 0);
        assertEq(_held(r3), 70 * U);
        assertEq(_spent(id, owner), 100 * U, "exactly the limit is allowed");
        assertEq(_bal(id, owner), 200 * U);
    }

    function test_pay_overDailyLimit_sendsZeroEverywhere() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr, r4.addr), _u(0, 100 * U + 1, 0, 0), STIPEND);
        _assertNothingMoved(id, 300 * U, 0);
        assertEq(decrypt(lastRequested, address(allow), owner.key), 100 * U + 1, "owner sees what was asked");
        assertEq(_pool(), 300 * U);
        assertEq(r2.addr.balance, STIPEND, "the stipend still goes out, so the tx looks the same");

        // the sum counts, not each output
        _pay(id, agent, _a(r1.addr, r2.addr), _u(60 * U, 50 * U), 0);
        _assertNothingMoved(id, 300 * U, 0);
    }

    function test_pay_severalPayments_theCrossingOneIsBlocked() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay1(id, agent, r1.addr, 40 * U);
        _pay1(id, agent, r2.addr, 40 * U);
        assertEq(_spent(id, owner), 80 * U);

        _pay1(id, agent, r3.addr, 21 * U); // 101 > 100
        assertEq(_held(r3), 0, "the crossing payment sends zero");
        assertEq(decrypt(lastSent, address(allow), owner.key), 0);
        assertEq(_spent(id, owner), 80 * U);
        assertEq(_bal(id, owner), 220 * U);

        _pay1(id, agent, r4.addr, 20 * U); // exactly 100
        assertEq(_held(r4), 20 * U, "a smaller one that fits still goes through");
        assertEq(_spent(id, owner), 100 * U);
        assertEq(_bal(id, owner), 200 * U);

        _pay1(id, agent, r3.addr, 1); // one unit more
        assertEq(_held(r3), 0);
        assertEq(_spent(id, owner), 100 * U);
    }

    function test_pay_overBalance_blocked() public {
        uint256 id = _create(owner, agent.addr, 50 * U, 100 * U, 0);
        _pay1(id, agent, r1.addr, 50 * U + 1);
        _assertNothingMoved(id, 50 * U, 0);

        _pay1(id, agent, r1.addr, 50 * U);
        assertEq(_held(r1), 50 * U, "the whole balance can be paid");
        assertEq(_bal(id, owner), 0);

        _pay1(id, agent, r2.addr, 1);
        assertEq(_held(r2), 0, "nothing left");
        assertEq(_bal(id, owner), 0, "balance did not wrap");
        assertEq(_spent(id, owner), 50 * U);
    }

    function test_dayRollover_resetsSpent() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        uint256 t0 = block.timestamp;
        _pay1(id, agent, r1.addr, 100 * U);
        _pay1(id, agent, r2.addr, 1 * U);
        assertEq(_held(r2), 0, "limit reached");

        vm.warp(t0 + 1 days - 1);
        _pay1(id, agent, r2.addr, 1 * U);
        assertEq(_held(r2), 0, "one second before the day ends the limit still holds");
        assertEq(_spent(id, owner), 100 * U);

        vm.warp(t0 + 1 days);
        _pay1(id, agent, r2.addr, 70 * U);
        assertEq(_held(r2), 70 * U, "new day, new budget");
        assertEq(_spent(id, owner), 70 * U);
        assertEq(_bal(id, owner), 130 * U);
        (,,, uint64 start,,,) = allow.allowances(id);
        assertEq(start, t0 + 1 days, "the new day starts at the first payment after rollover");

        _pay1(id, agent, r3.addr, 31 * U);
        assertEq(_held(r3), 0, "and the new day has the same limit");
    }

    function test_setDailyLimit_belowSpent_blocksWithoutUnderflow() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay1(id, agent, r1.addr, 80 * U);

        (externalEuint64 enc, bytes memory proof) = encryptUint64(50 * U, address(allow), owner.addr);
        vm.expectEmit(true, false, false, false, address(allow));
        emit AgentAllowance.LimitChanged(id);
        vm.prank(owner.addr);
        allow.setDailyLimit(id, enc, proof);
        assertEq(_lim(id, owner), 50 * U);
        assertEq(_lim(id, agent), 50 * U, "the agent can read the new limit");

        // limit(50) - spent(80) would underflow in the clear; every size of payment must be refused
        _pay1(id, agent, r2.addr, 1);
        assertEq(_held(r2), 0);
        _pay1(id, agent, r2.addr, 10 * U);
        assertEq(_held(r2), 0);
        _pay1(id, agent, r2.addr, 50 * U);
        assertEq(_held(r2), 0);
        _pay1(id, agent, r2.addr, 0);
        assertEq(_held(r2), 0);
        assertEq(_spent(id, owner), 80 * U);
        assertEq(_bal(id, owner), 220 * U);

        // limit zero
        (enc, proof) = encryptUint64(0, address(allow), owner.addr);
        vm.prank(owner.addr);
        allow.setDailyLimit(id, enc, proof);
        _pay1(id, agent, r2.addr, 1);
        assertEq(_held(r2), 0);

        // raising it again lets the rest through
        (enc, proof) = encryptUint64(90 * U, address(allow), owner.addr);
        vm.prank(owner.addr);
        allow.setDailyLimit(id, enc, proof);
        _pay1(id, agent, r2.addr, 11 * U);
        assertEq(_held(r2), 0, "81 + 11 > 90");
        _pay1(id, agent, r2.addr, 10 * U);
        assertEq(_held(r2), 10 * U);
        assertEq(_spent(id, owner), 90 * U);
    }

    function test_fund_adds() public {
        uint256 id = _create(owner, agent.addr, 100 * U, 500 * U, 0);
        (externalEuint64 enc, bytes memory proof) = encryptUint64(250 * U, address(allow), owner.addr);
        vm.recordLogs();
        vm.prank(owner.addr);
        allow.fund(id, enc, proof);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        euint64 added;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == AgentAllowance.Funded.selector) added = abi.decode(logs[i].data, (euint64));
        }
        assertEq(decrypt(added, address(allow), owner.key), 250 * U, "owner can read the Funded amount");
        assertEq(_bal(id, owner), 350 * U);
        assertEq(_held(owner), 650 * U);

        // funding more than the owner holds adds nothing
        (enc, proof) = encryptUint64(651 * U, address(allow), owner.addr);
        vm.prank(owner.addr);
        allow.fund(id, enc, proof);
        assertEq(_bal(id, owner), 350 * U);
        assertEq(_held(owner), 650 * U);

        // the added money is spendable
        _pay1(id, agent, r1.addr, 350 * U);
        assertEq(_held(r1), 350 * U);
    }

    function test_withdraw_returnsEverything_thenPaymentsSendZero() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay1(id, agent, r1.addr, 30 * U);

        vm.recordLogs();
        vm.prank(owner.addr);
        allow.withdraw(id);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        euint64 moved;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == AgentAllowance.Withdrawn.selector) moved = abi.decode(logs[i].data, (euint64));
        }
        assertEq(decrypt(moved, address(allow), owner.key), 270 * U, "owner can read the Withdrawn amount");
        assertEq(_held(owner), 970 * U);
        assertEq(_bal(id, owner), 0);
        assertEq(_pool(), 0);

        _pay1(id, agent, r2.addr, 1 * U);
        assertEq(_held(r2), 0, "nothing left to pay with");
        assertEq(decrypt(lastSent, address(allow), owner.key), 0);
        assertEq(_bal(id, owner), 0);
        assertEq(_spent(id, owner), 30 * U);

        // withdrawing twice is harmless
        vm.prank(owner.addr);
        allow.withdraw(id);
        assertEq(_held(owner), 970 * U);
    }

    function test_pause_blocks_resume_allows() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        vm.expectEmit(true, false, false, true, address(allow));
        emit AgentAllowance.Paused(id, true);
        vm.prank(owner.addr);
        allow.setPaused(id, true);

        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(_a(r1.addr), _u(10 * U), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(AgentAllowance.IsPaused.selector);
        allow.pay(id, outs, proof, 0, "");

        // the owner can still take the money out while paused
        vm.prank(owner.addr);
        allow.setPaused(id, false);
        vm.prank(agent.addr);
        allow.pay(id, outs, proof, 0, "");
        assertEq(_held(r1), 10 * U);
    }

    function test_accessControl() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        (externalEuint64 encS, bytes memory proofS) = encryptUint64(1 * U, address(allow), stranger.addr);
        (externalEuint64 encA, bytes memory proofA) = encryptUint64(1 * U, address(allow), agent.addr);

        address[3] memory notOwner = [stranger.addr, agent.addr, owner2.addr];
        for (uint256 i; i < notOwner.length; ++i) {
            vm.startPrank(notOwner[i]);
            vm.expectRevert(AgentAllowance.NotOwner.selector);
            allow.fund(id, encS, proofS);
            vm.expectRevert(AgentAllowance.NotOwner.selector);
            allow.setDailyLimit(id, encA, proofA);
            vm.expectRevert(AgentAllowance.NotOwner.selector);
            allow.setPaused(id, true);
            vm.expectRevert(AgentAllowance.NotOwner.selector);
            allow.withdraw(id);
            vm.stopPrank();
        }

        // an allowance that does not exist has no owner and no agent
        vm.startPrank(stranger.addr);
        vm.expectRevert(AgentAllowance.NotOwner.selector);
        allow.withdraw(99);
        vm.expectRevert(AgentAllowance.NotOwner.selector);
        allow.withdraw(0);
        vm.stopPrank();

        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(_a(r1.addr), _u(1 * U), owner.addr);
        vm.prank(owner.addr);
        vm.expectRevert(AgentAllowance.NotAgent.selector);
        allow.pay(id, outs, proof, 0, "");
        (outs, proof) = _outs(_a(r1.addr), _u(1 * U), stranger.addr);
        vm.startPrank(stranger.addr);
        vm.expectRevert(AgentAllowance.NotAgent.selector);
        allow.pay(id, outs, proof, 0, "");
        vm.expectRevert(AgentAllowance.NotAgent.selector);
        allow.pay(99, outs, proof, 0, "");
        vm.stopPrank();

        assertEq(_bal(id, owner), 300 * U);
    }

    function test_reverts_stipendTotalAndOutputCount() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        (AgentAllowance.Output[] memory outs, bytes memory proof) =
            _outs(_a(r1.addr, r2.addr), _u(1 * U, 0), agent.addr);

        vm.startPrank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.WrongStipendTotal.selector, 0, 2 * STIPEND));
        allow.pay(id, outs, proof, STIPEND, "");
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.WrongStipendTotal.selector, STIPEND, 2 * STIPEND));
        allow.pay{value: STIPEND}(id, outs, proof, STIPEND, "");
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.WrongStipendTotal.selector, 3 * STIPEND, 2 * STIPEND));
        allow.pay{value: 3 * STIPEND}(id, outs, proof, STIPEND, "");
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.WrongStipendTotal.selector, 1, 0));
        allow.pay{value: 1}(id, outs, proof, 0, "");

        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutputCount.selector, 0));
        allow.pay(id, new AgentAllowance.Output[](0), proof, 0, "");
        vm.stopPrank();

        address[] memory nine = new address[](9);
        uint64[] memory nineAmounts = new uint64[](9);
        for (uint256 i; i < 9; ++i) {
            nine[i] = address(uint160(0xBEEF00 + i));
        }
        (outs, proof) = _outs(nine, nineAmounts, agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutputCount.selector, 9));
        allow.pay(id, outs, proof, 0, "");

        // a wrong-length recipient ciphertext is refused by the announcer
        (outs, proof) = _outs(_a(r1.addr), _u(1 * U), agent.addr);
        outs[0].ciphertext = new bytes(1087);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(Announcer.BadCiphertextLength.selector, 1087));
        allow.pay(id, outs, proof, 0, "");

        assertEq(_bal(id, owner), 300 * U, "none of the reverted calls moved anything");
        assertEq(_spent(id, owner), 0);
    }

    function test_pay_eightOutputsIsTheMaximum() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        address[] memory eight = new address[](8);
        uint64[] memory amounts = new uint64[](8);
        for (uint256 i; i < 8; ++i) {
            eight[i] = address(uint160(0xBEEF00 + i));
        }
        eight[5] = r1.addr;
        amounts[5] = 25 * U;
        _pay(id, agent, eight, amounts, STIPEND);
        assertEq(_held(r1), 25 * U);
        assertEq(_spent(id, owner), 25 * U);
        for (uint256 i; i < 8; ++i) {
            assertEq(eight[i].balance, STIPEND);
        }
    }

    function test_twoAllowances_cannotSpendEachOthersMoney() public {
        uint256 idA = _create(owner, agent.addr, 100 * U, MAX, 0);
        uint256 idB = _create(owner2, agent2.addr, 500 * U, MAX, 0);
        assertEq(_pool(), 600 * U, "one shared token balance");

        // A's agent asks for more than A holds; the contract could cover it from B's money
        _pay1(idA, agent, r1.addr, 100 * U + 1);
        assertEq(_held(r1), 0);
        _pay1(idA, agent, r1.addr, 600 * U);
        assertEq(_held(r1), 0);
        _pay(idA, agent, _a(r1.addr, r2.addr), _u(100 * U, 1), 0);
        assertEq(_held(r1), 0);
        assertEq(_held(r2), 0);

        // A's agent cannot act on B at all
        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(_a(r1.addr), _u(1 * U), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(AgentAllowance.NotAgent.selector);
        allow.pay(idB, outs, proof, 0, "");
        vm.prank(owner.addr);
        vm.expectRevert(AgentAllowance.NotOwner.selector);
        allow.withdraw(idB);

        // A drains exactly A
        _pay1(idA, agent, r1.addr, 100 * U);
        assertEq(_held(r1), 100 * U);
        _pay1(idA, agent, r2.addr, 1);
        assertEq(_held(r2), 0);
        vm.prank(owner.addr);
        allow.withdraw(idA);
        assertEq(_held(owner), 900 * U, "nothing more comes back to A's owner");

        // B is whole
        assertEq(_bal(idB, owner2), 500 * U);
        assertEq(_pool(), 500 * U);
        vm.prank(owner2.addr);
        allow.withdraw(idB);
        assertEq(_held(owner2), 1000 * U);
        assertEq(_pool(), 0);
    }

    function test_whoCanDecrypt() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(40 * U, 0), 0);

        // owner
        assertEq(_bal(id, owner), 260 * U);
        assertEq(_lim(id, owner), 100 * U);
        assertEq(_spent(id, owner), 40 * U);
        assertEq(decrypt(lastSent, address(allow), owner.key), 40 * U);
        assertEq(decrypt(lastRequested, address(allow), owner.key), 40 * U);
        // agent
        assertEq(_bal(id, agent), 260 * U);
        assertEq(_lim(id, agent), 100 * U);
        assertEq(_spent(id, agent), 40 * U);
        assertEq(decrypt(lastSent, address(allow), agent.key), 40 * U);

        // nobody else: a stranger, another allowance's owner and agent, a recipient
        uint256 id2 = _create(owner2, agent2.addr, 10 * U, 10 * U, 0);
        uint256[4] memory keys = [stranger.key, owner2.key, agent2.key, r1.key];
        for (uint256 i; i < keys.length; ++i) {
            _cannotDecrypt(_balH(id), address(allow), keys[i]);
            _cannotDecrypt(_limH(id), address(allow), keys[i]);
            _cannotDecrypt(_spentH(id), address(allow), keys[i]);
            _cannotDecrypt(lastSent, address(allow), keys[i]);
            _cannotDecrypt(lastRequested, address(allow), keys[i]);
            _cannotDecrypt(lastSent, address(cusd), keys[i]);
        }
        _cannotDecrypt(_balH(id2), address(allow), owner.key);
        _cannotDecrypt(_balH(id2), address(allow), agent.key);

        // a recipient reads only its own token balance; a stranger cannot read it
        assertEq(_held(r1), 40 * U);
        _cannotDecrypt(cusd.confidentialBalanceOf(r1.addr), address(cusd), stranger.key);
        _cannotDecrypt(cusd.confidentialBalanceOf(r1.addr), address(cusd), r2.key);
        // nor can anyone but the contract's own users read the shared pool
        _cannotDecrypt(cusd.confidentialBalanceOf(address(allow)), address(cusd), stranger.key);
        _cannotDecrypt(cusd.confidentialBalanceOf(address(allow)), address(cusd), agent.key);
    }

    function test_whoCanDecrypt_blockedPayment() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay1(id, agent, r1.addr, 150 * U);
        assertEq(decrypt(lastSent, address(allow), owner.key), 0);
        assertEq(decrypt(lastSent, address(allow), agent.key), 0, "the agent learns it was blocked");
        assertEq(decrypt(lastRequested, address(allow), owner.key), 150 * U);
        _cannotDecrypt(lastSent, address(allow), stranger.key);
        _cannotDecrypt(lastRequested, address(allow), stranger.key);
    }

    // ---------------------------------------------------------------- attacks

    /// 2^64-100 + 150 wraps to 50, which is under every limit.
    function test_attack_wrapAround_twoOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, MAX, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(MAX - 99, 150), 0);
        _assertNothingMoved(id, 300 * U, 0);
        assertEq(_pool(), 300 * U);

        // reversed order
        _pay(id, agent, _a(r1.addr, r2.addr), _u(150, MAX - 99), 0);
        _assertNothingMoved(id, 300 * U, 0);

        // wrap to exactly zero
        _pay(id, agent, _a(r1.addr, r2.addr), _u(MAX, 1), 0);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(uint64(1) << 63, uint64(1) << 63), 0);
        _assertNothingMoved(id, 300 * U, 0);
    }

    /// The wrap happens in the middle and the running total recovers afterwards.
    function test_attack_wrapAround_manyOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, MAX, 0);
        uint64 half = uint64(1) << 63;

        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr), _u(half, half, 50 * U), 0);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr, r4.addr), _u(10 * U, MAX, 20 * U, MAX), 0);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr, r4.addr), _u(half, 1 * U, half, 1 * U), 0);
        _assertNothingMoved(id, 300 * U, 0);
        // wrap on the very last output
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr, r4.addr), _u(1 * U, 1 * U, 1 * U, MAX), 0);
        _assertNothingMoved(id, 300 * U, 0);
        assertEq(_pool(), 300 * U);
    }

    /// Eight outputs that sum to exactly 2^64 + 8.
    function test_attack_wrapAround_eightOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, MAX, 0);
        address[] memory to = new address[](8);
        uint64[] memory amounts = new uint64[](8);
        for (uint256 i; i < 8; ++i) {
            to[i] = i < 4 ? [r1.addr, r2.addr, r3.addr, r4.addr][i] : address(uint160(0xD00D00 + i));
            amounts[i] = (uint64(1) << 61) + 1;
        }
        _pay(id, agent, to, amounts, 0);
        _assertNothingMoved(id, 300 * U, 0);
        assertEq(_pool(), 300 * U);
    }

    /// Same wrap, with a small limit and with some of the limit already used.
    function test_attack_wrapAround_withSmallLimitAndPriorSpend() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay1(id, agent, r4.addr, 90 * U);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(5 * U, MAX - 5 * U + 1), 0); // sums to 0
        assertEq(_held(r1), 0);
        assertEq(_held(r2), 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(5 * U, MAX - 1), 0); // sums to 5U - 2
        assertEq(_held(r1), 0);
        assertEq(_held(r2), 0);
        assertEq(_spent(id, owner), 90 * U);
        assertEq(_bal(id, owner), 210 * U);
    }

    function test_attack_singleHugeAmount() public {
        uint256 id = _create(owner, agent.addr, 300 * U, MAX, 0);
        _pay1(id, agent, r1.addr, MAX);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(MAX, 0), 0);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(0, MAX), 0);
        _assertNothingMoved(id, 300 * U, 0);
    }

    /// With the limit at the maximum only the balance holds the agent back, across many payments.
    function test_attack_limitMaxUint64_balanceStillBinds() public {
        uint256 id = _create(owner, agent.addr, 300 * U, MAX, 0);
        _pay1(id, agent, r1.addr, 200 * U);
        assertEq(_held(r1), 200 * U);
        _pay1(id, agent, r2.addr, 100 * U + 1);
        assertEq(_held(r2), 0);
        _pay1(id, agent, r2.addr, 100 * U);
        assertEq(_held(r2), 100 * U);
        _pay1(id, agent, r3.addr, 1);
        assertEq(_held(r3), 0);
        assertEq(_bal(id, owner), 0);
        assertEq(_spent(id, owner), 300 * U);
        assertEq(_pool(), 0);
    }

    /// total > dailyLimit makes `dailyLimit - total` wrap to a huge number; `spent <= huge` is then true.
    function test_attack_limitMinusTotalWraps() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 10 * U, 0);
        _pay1(id, agent, r1.addr, 50 * U);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(0, 50 * U), 0); // first output alone is within the limit
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr), _u(10 * U, 0, 1), 0);
        _assertNothingMoved(id, 300 * U, 0);

        // with something already spent
        _pay1(id, agent, r4.addr, 6 * U);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(5 * U, 6 * U), 0);
        assertEq(_held(r1), 0);
        assertEq(_held(r2), 0);
        assertEq(_spent(id, owner), 6 * U);
    }

    function test_attack_zeroLimit() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 0, 0);
        _pay1(id, agent, r1.addr, 1);
        _assertNothingMoved(id, 300 * U, 0);
        _pay(id, agent, _a(r1.addr, r2.addr), _u(MAX, 1), 0);
        _assertNothingMoved(id, 300 * U, 0);
    }

    function test_attack_ownerIsAlsoTheAgent() public {
        uint256 id = _create(owner, owner.addr, 300 * U, 100 * U, 0.01 ether);
        _pay1(id, owner, r1.addr, 100 * U);
        assertEq(_held(r1), 100 * U);
        _pay1(id, owner, r2.addr, 1);
        assertEq(_held(r2), 0, "the limit binds the owner-agent too");
        assertEq(_spent(id, owner), 100 * U);
        vm.prank(owner.addr);
        allow.withdraw(id);
        assertEq(_held(owner), 900 * U);
    }

    function test_attack_agentContractThatRejectsBnb() public {
        NoReceive bad = new NoReceive();
        EncryptedInput memory e = encryptValues(tvUint64(100 * U), tvUint64(50 * U), address(allow), owner.addr);
        bytes memory proof = e.inputProof();
        vm.prank(owner.addr);
        vm.expectRevert(AgentAllowance.GasTopUpFailed.selector);
        allow.create{value: 1 ether}(address(bad), e.externalEuint64At(0), e.externalEuint64At(1), proof);
        assertEq(_held(owner), 1000 * U, "the failed create took nothing");
        assertEq(allow.count(), 0);

        // without a top-up it opens fine, and the contract agent can pay
        uint256 id = _create(owner, address(bad), 100 * U, 50 * U, 0);
        (AgentAllowance.Output[] memory outs, bytes memory p) = _outs(_a(r1.addr), _u(20 * U), address(bad));
        bad.run(address(allow), abi.encodeCall(AgentAllowance.pay, (id, outs, p, 0, "")));
        assertEq(_held(r1), 20 * U);
    }

    function test_attack_outputThatRejectsBnb_revertsWholePayment() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        NoReceive bad = new NoReceive();
        (AgentAllowance.Output[] memory outs, bytes memory proof) =
            _outs(_a(r1.addr, address(bad)), _u(10 * U, 0), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.StipendFailed.selector, 1));
        allow.pay{value: 2 * STIPEND}(id, outs, proof, STIPEND, "");
        assertEq(_held(r1), 0);
        assertEq(_bal(id, owner), 300 * U);

        // paying the contract's own address is refused outright, with or without a stipend
        (outs, proof) = _outs(_a(address(allow)), _u(10 * U), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutput.selector, 0));
        allow.pay{value: STIPEND}(id, outs, proof, STIPEND, "");
    }

    /// REGRESSION. An agent with code names itself as an output and, when the stipend reaches
    /// it, calls pay again. Before the fix the inner call was checked against the old `spent`
    /// and `balance`, so the agent got twice the daily limit, paid out of another allowance's money.
    function test_attack_reentrancyThroughStipend() public {
        ReentrantAgent evil = new ReentrantAgent();
        vm.deal(address(evil), 1 ether);
        uint256 idA = _create(owner, address(evil), 100 * U, 100 * U, 0);
        uint256 idB = _create(owner2, agent2.addr, 500 * U, MAX, 0);

        (AgentAllowance.Output[] memory innerOuts, bytes memory innerProof) =
            _outs(_a(r1.addr), _u(100 * U), address(evil));
        evil.arm(address(allow), abi.encodeCall(AgentAllowance.pay, (idA, innerOuts, innerProof, 0, "")));

        (AgentAllowance.Output[] memory outerOuts, bytes memory outerProof) =
            _outs(_a(address(evil)), _u(100 * U), address(evil));
        evil.run{value: 1}(abi.encodeCall(AgentAllowance.pay, (idA, outerOuts, outerProof, 1, "")));
        assertTrue(evil.innerRan(), "the callback fired");

        uint64 gotOuter = plaintextOf(cusd.confidentialBalanceOf(address(evil)));
        uint64 gotInner = _held(r1);
        assertEq(uint256(gotOuter) + gotInner, 100 * U, "one day's limit, not two");
        assertEq(_spent(idA, owner), 100 * U);
        assertEq(_bal(idA, owner), 0, "balance did not wrap");
        assertEq(_pool(), 500 * U, "B's money is still in the contract");

        vm.prank(owner2.addr);
        allow.withdraw(idB);
        assertEq(_held(owner2), 1000 * U, "B's owner gets everything back");
    }

    /// Same idea within the limit: the nested payment is counted, not lost.
    function test_attack_reentrancy_nestedPaymentIsCounted() public {
        ReentrantAgent evil = new ReentrantAgent();
        vm.deal(address(evil), 1 ether);
        uint256 id = _create(owner, address(evil), 300 * U, 100 * U, 0);

        (AgentAllowance.Output[] memory innerOuts, bytes memory innerProof) =
            _outs(_a(r1.addr), _u(30 * U), address(evil));
        evil.arm(address(allow), abi.encodeCall(AgentAllowance.pay, (id, innerOuts, innerProof, 0, "")));
        (AgentAllowance.Output[] memory outerOuts, bytes memory outerProof) =
            _outs(_a(address(evil), r2.addr), _u(0, 60 * U), address(evil));
        evil.run{value: 2}(abi.encodeCall(AgentAllowance.pay, (id, outerOuts, outerProof, 1, "")));

        assertTrue(evil.innerOk());
        assertEq(_held(r1), 30 * U);
        assertEq(_held(r2), 60 * U);
        assertEq(_spent(id, owner), 90 * U);
        assertEq(_bal(id, owner), 210 * U);
        assertEq(_pool(), 210 * U);
    }

    /// Replaying the same outputs and proof is just another payment: the limit counts it again.
    function test_attack_replayInputProof() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(_a(r1.addr), _u(60 * U), agent.addr);
        vm.startPrank(agent.addr);
        allow.pay(id, outs, proof, 0, "");
        allow.pay(id, outs, proof, 0, ""); // 120 > 100
        allow.pay(id, outs, proof, 0, "");
        vm.stopPrank();
        assertEq(_held(r1), 60 * U, "only the first one moved money");
        assertEq(_spent(id, owner), 60 * U);
        assertEq(_bal(id, owner), 240 * U);

        // somebody else replaying the agent's calldata gets nowhere
        vm.prank(stranger.addr);
        vm.expectRevert(AgentAllowance.NotAgent.selector);
        allow.pay(id, outs, proof, 0, "");

        // the owner's create proof cannot be replayed by the owner as a second funding
        // beyond what they hold, nor by anyone else at all
        EncryptedInput memory e = encryptValues(tvUint64(10 * U), tvUint64(1 * U), address(allow), owner.addr);
        bytes memory cproof = e.inputProof();
        vm.prank(stranger.addr);
        vm.expectRevert();
        allow.create(stranger.addr, e.externalEuint64At(0), e.externalEuint64At(1), cproof);
    }

    function test_attack_proofMadeForAnotherCaller() public {
        uint256 idA = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        uint256 idB = _create(owner2, agent2.addr, 300 * U, 100 * U, 0);

        // agent2 lifts agent's encrypted amount and proof for use on its own allowance
        (AgentAllowance.Output[] memory outs, bytes memory proof) = _outs(_a(r1.addr), _u(10 * U), agent.addr);
        vm.prank(agent2.addr);
        vm.expectRevert();
        allow.pay(idB, outs, proof, 0, "");

        // a proof the stranger made, submitted by the agent
        (outs, proof) = _outs(_a(r1.addr), _u(10 * U), stranger.addr);
        vm.prank(agent.addr);
        vm.expectRevert();
        allow.pay(idA, outs, proof, 0, "");

        // a proof bound to a different contract (the token)
        (externalEuint64 enc, bytes memory tproof) = encryptUint64(10 * U, address(cusd), agent.addr);
        (outs,) = _outs(_a(r1.addr), _u(10 * U), agent.addr);
        outs[0].amount = enc;
        vm.prank(agent.addr);
        vm.expectRevert();
        allow.pay(idA, outs, tproof, 0, "");

        // a handle that does not belong to the proof
        (outs, proof) = _outs(_a(r1.addr), _u(10 * U), agent.addr);
        outs[0].amount = externalEuint64.wrap(bytes32(uint256(externalEuint64.unwrap(outs[0].amount)) ^ (1 << 200)));
        vm.prank(agent.addr);
        vm.expectRevert();
        allow.pay(idA, outs, proof, 0, "");

        // the owner's limit proof used by the agent to try to set amounts / by a stranger to set the limit
        (externalEuint64 lim, bytes memory lproof) = encryptUint64(MAX, address(allow), agent.addr);
        vm.prank(owner.addr);
        vm.expectRevert();
        allow.setDailyLimit(idA, lim, lproof);

        assertEq(_held(r1), 0);
        assertEq(_lim(idA, owner), 100 * U);
    }

    /// With an empty proof `fromExternal` accepts any handle the caller may already use.
    /// The agent may use its own numbers that way, but not another allowance's.
    function test_attack_emptyProof_existingHandles() public {
        uint256 idA = _create(owner, agent.addr, 80 * U, 100 * U, 0);
        uint256 idB = _create(owner2, agent2.addr, 500 * U, MAX, 0);

        AgentAllowance.Output[] memory outs = new AgentAllowance.Output[](1);
        outs[0] = AgentAllowance.Output({
            stealthAccount: r1.addr,
            viewTag: 0x00,
            ciphertext: new bytes(1088),
            memo: "",
            amount: externalEuint64.wrap(euint64.unwrap(_balH(idB)))
        });
        vm.prank(agent.addr);
        vm.expectRevert();
        allow.pay(idA, outs, "", 0, "");

        // its own balance handle: "pay everything", still subject to the limit and balance
        outs[0].amount = externalEuint64.wrap(euint64.unwrap(_balH(idA)));
        vm.prank(agent.addr);
        allow.pay(idA, outs, "", 0, "");
        assertEq(_held(r1), 80 * U);
        assertEq(_bal(idA, owner), 0);
        assertEq(_spent(idA, owner), 80 * U);

        // its own limit handle as an amount (100) with nothing left: blocked
        outs[0].amount = externalEuint64.wrap(euint64.unwrap(_limH(idA)));
        outs[0].stealthAccount = r2.addr;
        vm.prank(agent.addr);
        allow.pay(idA, outs, "", 0, "");
        assertEq(_held(r2), 0);

        // the null handle with no proof is an encrypted zero
        outs[0].amount = externalEuint64.wrap(bytes32(0));
        vm.prank(agent.addr);
        allow.pay(idA, outs, "", 0, "");
        assertEq(_held(r2), 0);

        // a stranger-owner cannot point their limit at someone else's numbers
        externalEuint64 foreign = externalEuint64.wrap(euint64.unwrap(_balH(idB)));
        vm.prank(owner.addr);
        vm.expectRevert();
        allow.setDailyLimit(idA, foreign, "");
        vm.prank(owner.addr);
        vm.expectRevert();
        allow.fund(idA, foreign, "");
        assertEq(_pool(), 500 * U);
    }

    /// Duplicate outputs and an output equal to the agent or owner do not confuse the sum.
    function test_attack_duplicateAndSelfOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        _pay(id, agent, _a(r1.addr, r1.addr, r1.addr), _u(40 * U, 40 * U, 40 * U), 0);
        assertEq(_held(r1), 0, "120 > 100");
        _pay(id, agent, _a(r1.addr, r1.addr, agent.addr), _u(40 * U, 40 * U, 20 * U), 0);
        assertEq(_held(r1), 80 * U);
        assertEq(_held(agent), 20 * U);
        assertEq(_spent(id, owner), 100 * U);
        assertEq(_bal(id, owner), 200 * U);
    }

    /// DOCUMENTED BEHAVIOUR, not fixed: the day is a fixed window that restarts at the first
    /// payment after it ends, so an agent can spend one full limit at the end of a window and
    /// another right after: twice the limit within two seconds.
    function test_behaviour_windowBoundaryAllowsTwoLimitsBackToBack() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);
        vm.warp(block.timestamp + 1 days - 1);
        _pay1(id, agent, r1.addr, 100 * U);
        vm.warp(block.timestamp + 1);
        _pay1(id, agent, r2.addr, 100 * U);
        assertEq(_held(r1), 100 * U);
        assertEq(_held(r2), 100 * U);
        assertEq(_bal(id, owner), 100 * U);
    }

    /// The wrap check, the limit and the balance against a plain-integer model.
    function testFuzz_threeOutputs_matchPlainModel(uint64 a, uint64 b, uint64 c, uint64 limit, uint64 funds, uint64 pre)
        public
    {
        funds = uint64(bound(funds, 0, 1000 * U));
        uint256 id = _create(owner, agent.addr, funds, limit, 0);

        // an earlier payment, so `spent` is not always zero
        uint256 spent;
        uint256 balance = funds;
        _pay1(id, agent, r4.addr, pre);
        if (pre <= limit && pre <= balance) {
            spent = pre;
            balance -= pre;
        }
        assertEq(_held(r4), spent);

        _pay(id, agent, _a(r1.addr, r2.addr, r3.addr), _u(a, b, c), 0);
        uint256 total = uint256(a) + b + c;
        bool ok = spent + total <= limit && total <= balance;
        assertEq(_held(r1), ok ? a : 0);
        assertEq(_held(r2), ok ? b : 0);
        assertEq(_held(r3), ok ? c : 0);
        assertEq(_spent(id, owner), spent + (ok ? total : 0));
        assertEq(_bal(id, owner), balance - (ok ? total : 0));
        assertEq(_pool(), balance - (ok ? total : 0));
    }

    /// Fuzz biased towards the 2^64 edge, where wrap-around lives.
    function testFuzz_wrapEdge(uint64 x, uint64 y, uint64 limit) public {
        x = uint64(bound(x, 0, 2000 * U));
        y = uint64(bound(y, 0, 2000 * U));
        uint256 id = _create(owner, agent.addr, 1000 * U, limit, 0);
        uint64 a = MAX - x;
        uint64 b = y;
        _pay(id, agent, _a(r1.addr, r2.addr), _u(a, b), 0);
        // `a` alone is far above the balance, so nothing may move whatever the wrapped sum looks like
        assertEq(_held(r1), 0);
        assertEq(_held(r2), 0);
        assertEq(_spent(id, owner), 0);
        assertEq(_bal(id, owner), 1000 * U);
    }

    /// An output that names the allowance contract would lower the allowance while the tokens
    /// never leave the shared pool, where nobody owns them. It is refused, and so is the zero
    /// address, before anything is booked.
    function test_pay_rejectsTheContractItselfAndZeroAsOutputs() public {
        uint256 id = _create(owner, agent.addr, 300 * U, 100 * U, 0);

        (AgentAllowance.Output[] memory outs, bytes memory proof) =
            _outs(_a(r1.addr, address(allow), r2.addr), _u(10 * U, 20 * U, 0), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutput.selector, 1));
        allow.pay(id, outs, proof, 0, "note");

        (outs, proof) = _outs(_a(address(0), r1.addr), _u(10 * U, 0), agent.addr);
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutput.selector, 0));
        allow.pay(id, outs, proof, 0, "note");

        // A stipend does not change the answer, and the BNB stays with the agent.
        (outs, proof) = _outs(_a(address(allow)), _u(10 * U), agent.addr);
        uint256 bnbBefore = agent.addr.balance;
        vm.prank(agent.addr);
        vm.expectRevert(abi.encodeWithSelector(AgentAllowance.BadOutput.selector, 0));
        allow.pay{value: STIPEND}(id, outs, proof, STIPEND, "note");
        assertEq(agent.addr.balance, bnbBefore);
        assertEq(address(allow).balance, 0);

        assertEq(_bal(id, owner), 300 * U, "allowance untouched");
        assertEq(_spent(id, owner), 0, "nothing counted as spent");
        assertEq(_pool(), 300 * U, "the pool still matches what the allowances own");

        // The same agent can still pay a real account afterwards.
        _pay1(id, agent, r1.addr, 10 * U);
        assertEq(_held(r1), 10 * U);
        assertEq(_pool(), 290 * U);
        assertEq(_bal(id, owner), 290 * U);
    }
}
