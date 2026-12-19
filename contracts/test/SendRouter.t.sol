// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {EncryptedInput, LibEncryptedInput} from "@fhevm/forge/LibEncryptedInput.sol";
import {TypedValue} from "@fhevm/forge/TypedValue.sol";
import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {Vm} from "forge-std/Vm.sol";
import {IERC7984} from "@openzeppelin/confidential-contracts/interfaces/IERC7984.sol";
import {StealthAccount} from "../src/StealthAccount.sol";
import {StealthAccountFactory} from "../src/StealthAccountFactory.sol";
import {Announcer} from "../src/Announcer.sol";
import {SendRouter} from "../src/SendRouter.sol";
import {MockCUSD} from "./MockCUSD.sol";
import {MockMLDSA} from "./MockMLDSA.sol";

/// One real payment hidden among decoys, then spent onward. All signatures are real
/// ML-DSA-65 signatures from SDK-derived one-time keys; only the precompile is stood in for.
contract SendRouterTest is TestFhevm {
    using LibEncryptedInput for EncryptedInput;

    address constant PRECOMPILE = address(0x71);
    uint256 constant PK = 1952;
    uint256 constant CT = 1088;
    uint64 constant U = 1e6;

    struct Derived {
        bytes32 seed;
        bytes32 entropy;
        bytes pk;
        bytes ciphertext;
        bytes1 viewTag;
        address addr;
    }

    MockCUSD cusd;
    StealthAccountFactory factory;
    Announcer announcer;
    SendRouter router;
    Account alice;
    Account dave;
    address relayer = makeAddr("relayer");

    bytes32 constant RECIPIENT = keccak256("recipient");
    bytes32 constant BOB = keccak256("bob");
    bytes32 constant DECOY_A = keccak256("decoy a");
    bytes32 constant DECOY_B = keccak256("decoy b");
    bytes32 constant DECOY_C = keccak256("decoy c");

    function setUp() public override {
        super.setUp();
        vm.etch(PRECOMPILE, address(new MockMLDSA()).code);
        cusd = new MockCUSD();
        factory = new StealthAccountFactory();
        announcer = new Announcer();
        router = new SendRouter(announcer);
        alice = makeAccount("alice");
        dave = makeAccount("dave");
        cusd.mint(alice.addr, 1000 * U);
        vm.deal(alice.addr, 1 ether);
        vm.prank(alice.addr);
        cusd.setOperator(address(router), uint48(block.timestamp + 1 days));
    }

    // ---------------------------------------------------------------- helpers

    function _node(string[] memory rest) internal returns (bytes memory) {
        string[] memory args = new string[](rest.length + 2);
        args[0] = "node";
        args[1] = "../sdk/src/ffi.ts";
        for (uint256 i; i < rest.length; ++i) {
            args[i + 2] = rest[i];
        }
        return vm.ffi(args);
    }

    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = b[start + i];
        }
    }

    /// Sender side: a one-time account for the owner of `seed`, from public data only.
    function _derive(bytes32 seed, bytes32 entropy) internal returns (Derived memory d) {
        string[] memory a = new string[](3);
        a[0] = "derive";
        a[1] = vm.toString(seed);
        a[2] = vm.toString(entropy);
        bytes memory out = _node(a);
        d.seed = seed;
        d.entropy = entropy;
        d.pk = _slice(out, 0, PK);
        d.ciphertext = _slice(out, PK, CT);
        d.viewTag = out[PK + CT];
        d.addr = factory.addressOf(keccak256(d.pk));
    }

    /// Owner side: recover the key, sign, check with the real verifier, submit via relayer.
    function _spend(Derived memory d, StealthAccount.Call[] memory calls, uint256 fee) internal {
        uint256 nonce = d.addr.code.length == 0 ? 0 : StealthAccount(payable(d.addr)).nonce();
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash =
            keccak256(abi.encode(keccak256("wraith/v1/execute"), block.chainid, d.addr, nonce, deadline, fee, calls));

        string[] memory a = new string[](4);
        a[0] = "sign";
        a[1] = vm.toString(d.seed);
        a[2] = vm.toString(d.entropy);
        a[3] = vm.toString(hash);
        bytes memory out = _node(a);
        bytes memory sig = _slice(out, PK, out.length - PK);

        bytes memory input = abi.encodePacked(d.pk, hash, sig);
        string[] memory v = new string[](2);
        v[0] = "verify";
        v[1] = vm.toString(input);
        require(abi.decode(_node(v), (uint256)) == 1, "real verifier rejected the signature");
        MockMLDSA(PRECOMPILE).allow(keccak256(input));

        vm.prank(relayer);
        factory.deployAndExecute(calls, deadline, fee, d.pk, sig);
    }

    function _outputs(Derived[] memory to, uint64[] memory amounts, address from)
        internal
        returns (SendRouter.Output[] memory outs, bytes memory proof)
    {
        TypedValue[] memory vals = new TypedValue[](amounts.length);
        for (uint256 i; i < amounts.length; ++i) {
            vals[i] = tvUint64(amounts[i]);
        }
        EncryptedInput memory e = encryptValues(vals, address(router), from);
        proof = e.inputProof();
        outs = new SendRouter.Output[](to.length);
        for (uint256 i; i < to.length; ++i) {
            outs[i] = SendRouter.Output({
                stealthAccount: to[i].addr,
                viewTag: to[i].viewTag,
                ciphertext: to[i].ciphertext,
                memo: "",
                amount: e.externalEuint64At(i)
            });
        }
    }

    function _payDave(Derived memory from, uint64 amount) internal {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(cusd), from.addr);
        StealthAccount.Call[] memory calls = new StealthAccount.Call[](1);
        calls[0] = StealthAccount.Call({
            to: address(cusd),
            value: 0,
            data: abi.encodeWithSignature(
                "confidentialTransfer(address,bytes32,bytes)", dave.addr, externalEuint64.unwrap(enc), proof
            )
        });
        _spend(from, calls, 0);
    }

    function _dave() internal returns (uint64) {
        return decrypt(cusd.confidentialBalanceOf(dave.addr), address(cusd), dave.key);
    }

    function _four(Derived memory a, Derived memory b, Derived memory c, Derived memory d)
        internal
        pure
        returns (Derived[] memory arr)
    {
        arr = new Derived[](4);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
        arr[3] = d;
    }

    function _amounts(uint64 a, uint64 b, uint64 c, uint64 d) internal pure returns (uint64[] memory arr) {
        arr = new uint64[](4);
        arr[0] = a;
        arr[1] = b;
        arr[2] = c;
        arr[3] = d;
    }

    // ------------------------------------------------------------------ tests

    function test_oneRealPaymentAmongThreeDecoys() public {
        Derived memory real = _derive(RECIPIENT, keccak256("e1"));
        Derived[] memory to = _four(
            _derive(DECOY_A, keccak256("e2")), real, _derive(DECOY_B, keccak256("e3")), _derive(DECOY_C, keccak256("e4"))
        );
        (SendRouter.Output[] memory outs, bytes memory proof) = _outputs(to, _amounts(0, 100 * U, 0, 0), alice.addr);

        vm.recordLogs();
        vm.prank(alice.addr);
        uint256 g = gasleft();
        router.send{value: 0.004 ether}(IERC7984(address(cusd)), outs, proof, 0.001 ether);
        emit log_named_uint("4-output send, execution gas with mock FHE (not a real-chain figure)", g - gasleft());

        // What an observer sees: four transfers and four announcements of identical shape.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 transfers;
        uint256 announcements;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == IERC7984.ConfidentialTransfer.selector) {
                transfers++;
                assertEq(logs[i].topics.length, 4);
                assertEq(logs[i].data.length, 0, "a transfer event carries no plaintext");
            }
            if (logs[i].topics[0] == Announcer.Announcement.selector) announcements++;
        }
        assertEq(transfers, 4);
        assertEq(announcements, 4);
        for (uint256 i; i < 4; ++i) {
            assertEq(to[i].addr.balance, 0.001 ether, "every output gets the same stipend");
        }

        // Each of the four owners tries to move 100 on to dave. Only the real one can:
        // a transfer the account cannot afford moves an encrypted zero instead of failing.
        _payDave(to[0], 100 * U);
        assertEq(_dave(), 0, "decoy held nothing");
        _payDave(to[2], 100 * U);
        _payDave(to[3], 100 * U);
        assertEq(_dave(), 0, "decoys held nothing");
        _payDave(to[1], 100 * U);
        assertEq(_dave(), 100 * U, "the real output held the payment");
    }

    function test_twoHops_spendOnwardWithChange() public {
        // Hop 1: alice pays the recipient 100 among decoys.
        Derived memory r = _derive(RECIPIENT, keccak256("h1"));
        Derived[] memory hop1 = _four(
            r, _derive(DECOY_A, keccak256("h2")), _derive(DECOY_B, keccak256("h3")), _derive(DECOY_C, keccak256("h4"))
        );
        (SendRouter.Output[] memory outs1, bytes memory proof1) = _outputs(hop1, _amounts(100 * U, 0, 0, 0), alice.addr);
        vm.prank(alice.addr);
        router.send{value: 0.04 ether}(IERC7984(address(cusd)), outs1, proof1, 0.01 ether);

        // Hop 2: the recipient's one-time account pays bob 60, sends itself 40 change at a
        // fresh one-time account, and adds two decoys. Its main wallet is never involved.
        Derived memory toBob = _derive(BOB, keccak256("h5"));
        Derived memory change = _derive(RECIPIENT, keccak256("h6"));
        Derived[] memory hop2 = _four(
            _derive(DECOY_A, keccak256("h7")), toBob, change, _derive(DECOY_C, keccak256("h8"))
        );
        (SendRouter.Output[] memory outs2, bytes memory proof2) = _outputs(hop2, _amounts(0, 60 * U, 40 * U, 0), r.addr);

        StealthAccount.Call[] memory calls = new StealthAccount.Call[](2);
        calls[0] = StealthAccount.Call({
            to: address(cusd),
            value: 0,
            data: abi.encodeCall(IERC7984.setOperator, (address(router), uint48(block.timestamp + 1 hours)))
        });
        calls[1] = StealthAccount.Call({
            to: address(router),
            value: 0.004 ether,
            data: abi.encodeCall(SendRouter.send, (IERC7984(address(cusd)), outs2, proof2, 0.001 ether))
        });
        _spend(r, calls, 0.0005 ether);

        assertEq(relayer.balance, 0.0005 ether, "relayer refunded");
        assertEq(r.addr.balance, 0.01 ether - 0.004 ether - 0.0005 ether);

        // Bob and the change account each cash out to dave to reveal what they held.
        _payDave(toBob, 60 * U);
        assertEq(_dave(), 60 * U, "bob's one-time account held 60");
        _payDave(change, 40 * U);
        assertEq(_dave(), 100 * U, "the change account held 40");
        _payDave(r, 1 * U);
        assertEq(_dave(), 100 * U, "the spent account is empty");
    }

    function test_overspendMovesNothing() public {
        Derived memory r = _derive(RECIPIENT, keccak256("o1"));
        Derived[] memory to = new Derived[](1);
        to[0] = r;
        uint64[] memory amts = new uint64[](1);
        amts[0] = 5000 * U; // alice only has 1000
        (SendRouter.Output[] memory outs, bytes memory proof) = _outputs(to, amts, alice.addr);
        vm.prank(alice.addr);
        router.send{value: 0.001 ether}(IERC7984(address(cusd)), outs, proof, 0.001 ether);
        _payDave(r, 1 * U);
        assertEq(_dave(), 0);
    }

    function test_reverts() public {
        Derived memory r = _derive(RECIPIENT, keccak256("r1"));
        Derived[] memory to = new Derived[](1);
        to[0] = r;
        uint64[] memory amts = new uint64[](1);
        amts[0] = 1 * U;
        (SendRouter.Output[] memory outs, bytes memory proof) = _outputs(to, amts, alice.addr);

        vm.prank(alice.addr);
        vm.expectRevert(abi.encodeWithSelector(SendRouter.WrongStipendTotal.selector, 0, 0.001 ether));
        router.send(IERC7984(address(cusd)), outs, proof, 0.001 ether);

        vm.prank(alice.addr);
        vm.expectRevert(SendRouter.NoOutputs.selector);
        router.send(IERC7984(address(cusd)), new SendRouter.Output[](0), proof, 0);

        // A caller who never made the router an operator cannot be drained through it.
        (SendRouter.Output[] memory outsD, bytes memory proofD) = _outputs(to, amts, dave.addr);
        vm.prank(dave.addr);
        vm.expectRevert();
        router.send(IERC7984(address(cusd)), outsD, proofD, 0);
    }
}
