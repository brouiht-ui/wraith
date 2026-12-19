// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {externalEuint64} from "encrypted-types/EncryptedTypes.sol";
import {StealthAccount} from "../src/StealthAccount.sol";
import {StealthAccountFactory} from "../src/StealthAccountFactory.sol";
import {Announcer} from "../src/Announcer.sol";
import {MetaRegistry} from "../src/MetaRegistry.sol";
import {MockCUSD} from "./MockCUSD.sol";
import {MockMLDSA} from "./MockMLDSA.sol";

/// Signatures in these tests are real ML-DSA-65 signatures, made by one-time keys that the
/// SDK derives sender-side and recovers recipient-side. Only the precompile is stood in for.
contract StealthAccountTest is TestFhevm {
    address constant PRECOMPILE = address(0x71);
    uint256 constant PK = 1952;
    uint256 constant CT = 1088;
    uint64 constant U = 1e6;

    bytes32 constant RECIPIENT_SEED = keccak256("recipient seed");
    bytes32 constant OTHER_SEED = keccak256("someone else");
    bytes32 constant ENTROPY = keccak256("payment 1");

    MockCUSD cusd;
    StealthAccountFactory factory;
    Announcer announcer;
    MetaRegistry registry;
    Account alice;
    Account bob;
    address relayer = makeAddr("relayer");

    bytes stealthPk;
    bytes ciphertext;
    bytes1 viewTag;
    address stealth;

    function setUp() public override {
        super.setUp();
        vm.etch(PRECOMPILE, address(new MockMLDSA()).code);
        cusd = new MockCUSD();
        factory = new StealthAccountFactory();
        announcer = new Announcer();
        registry = new MetaRegistry();
        alice = makeAccount("alice");
        bob = makeAccount("bob");
        cusd.mint(alice.addr, 1000 * U);
        vm.deal(alice.addr, 1 ether);

        // Sender side: derive a one-time key for the recipient from public data only.
        bytes memory out = _ffi3("derive", vm.toString(RECIPIENT_SEED), vm.toString(ENTROPY));
        stealthPk = _slice(out, 0, PK);
        ciphertext = _slice(out, PK, CT);
        viewTag = out[PK + CT];
        stealth = factory.addressOf(keccak256(stealthPk));
    }

    // ---------------------------------------------------------------- helpers

    function _ffi3(string memory cmd, string memory a, string memory b) internal returns (bytes memory) {
        string[] memory args = new string[](5);
        args[0] = "node";
        args[1] = "../sdk/src/ffi.ts";
        args[2] = cmd;
        args[3] = a;
        args[4] = b;
        return vm.ffi(args);
    }

    function _sign(bytes32 seed, bytes32 entropy, bytes32 hash) internal returns (bytes memory pk, bytes memory sig) {
        string[] memory args = new string[](6);
        args[0] = "node";
        args[1] = "../sdk/src/ffi.ts";
        args[2] = "sign";
        args[3] = vm.toString(seed);
        args[4] = vm.toString(entropy);
        args[5] = vm.toString(hash);
        bytes memory out = vm.ffi(args);
        pk = _slice(out, 0, PK);
        sig = _slice(out, PK, out.length - PK);
    }

    /// Runs the real verifier on an exact precompile input and teaches the mock the answer.
    function _oracle(bytes memory pk, bytes32 hash, bytes memory sig) internal returns (bool ok) {
        bytes memory input = abi.encodePacked(pk, hash, sig);
        string[] memory args = new string[](4);
        args[0] = "node";
        args[1] = "../sdk/src/ffi.ts";
        args[2] = "verify";
        args[3] = vm.toString(input);
        ok = abi.decode(vm.ffi(args), (uint256)) == 1;
        if (ok) MockMLDSA(PRECOMPILE).allow(keccak256(input));
    }

    function _slice(bytes memory b, uint256 start, uint256 len) internal pure returns (bytes memory out) {
        out = new bytes(len);
        for (uint256 i; i < len; ++i) {
            out[i] = b[start + i];
        }
    }

    function _hash(StealthAccount.Call[] memory calls, uint256 nonce, uint256 deadline, uint256 fee)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(keccak256("wraith/v1/execute"), block.chainid, stealth, nonce, deadline, fee, calls)
        );
    }

    function _payCall(address to, uint64 amount) internal returns (StealthAccount.Call[] memory calls) {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(cusd), stealth);
        calls = new StealthAccount.Call[](1);
        calls[0] = StealthAccount.Call({
            to: address(cusd),
            value: 0,
            data: abi.encodeWithSignature(
                "confidentialTransfer(address,bytes32,bytes)", to, externalEuint64.unwrap(enc), proof
            )
        });
    }

    /// Alice pays the not-yet-deployed one-time account an encrypted amount plus a gas stipend.
    function _fundStealth(uint64 amount, uint256 stipend) internal {
        (externalEuint64 enc, bytes memory proof) = encryptUint64(amount, address(cusd), alice.addr);
        vm.startPrank(alice.addr);
        cusd.confidentialTransfer(stealth, enc, proof);
        (bool ok,) = stealth.call{value: stipend}("");
        require(ok);
        announcer.announce(stealth, viewTag, ciphertext, "");
        vm.stopPrank();
    }

    function _bobBalance() internal returns (uint64) {
        return decrypt(cusd.confidentialBalanceOf(bob.addr), address(cusd), bob.key);
    }

    // ------------------------------------------------------------------ tests

    function test_paidBeforeDeployment_thenSpendsWithPostQuantumSignature() public {
        assertEq(stealth.code.length, 0, "account must not exist yet");
        _fundStealth(250 * U, 0.001 ether);

        StealthAccount.Call[] memory calls = _payCall(bob.addr, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        uint256 fee = 0.0004 ether;
        bytes32 hash = _hash(calls, 0, deadline, fee);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertEq(keccak256(pk), keccak256(stealthPk), "recipient recovered a different key than the sender derived");
        assertTrue(_oracle(pk, hash, sig), "real verifier rejected a genuine signature");

        vm.prank(relayer);
        factory.deployAndExecute(calls, deadline, fee, pk, sig);

        assertGt(stealth.code.length, 0, "account deployed");
        assertEq(StealthAccount(payable(stealth)).nonce(), 1);
        assertEq(relayer.balance, fee, "relayer refunded from the stipend");
        assertEq(stealth.balance, 0.001 ether - fee);
        assertEq(_bobBalance(), 100 * U, "bob received the encrypted payment");
    }

    function test_executeHashMatchesOffchainHash() public {
        StealthAccount account = factory.deploy(keccak256(stealthPk));
        StealthAccount.Call[] memory calls = _payCall(bob.addr, 1 * U);
        assertEq(account.executeHash(calls, 0, 123, 456), _hash(calls, 0, 123, 456));
    }

    function test_rejects_tamperedCalls() public {
        _fundStealth(250 * U, 0.001 ether);
        StealthAccount.Call[] memory calls = _payCall(bob.addr, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        _oracle(pk, hash, sig);

        // A relayer swaps in its own recipient and reuses the signature.
        StealthAccount.Call[] memory evil = _payCall(relayer, 100 * U);
        assertFalse(_oracle(pk, _hash(evil, 0, deadline, 0), sig), "real verifier accepted a tampered message");
        vm.expectRevert(StealthAccount.BadSignature.selector);
        factory.deployAndExecute(evil, deadline, 0, pk, sig);

        // Same signature, larger fee.
        assertFalse(_oracle(pk, _hash(calls, 0, deadline, 0.001 ether), sig));
        vm.expectRevert(StealthAccount.BadSignature.selector);
        factory.deployAndExecute(calls, deadline, 0.001 ether, pk, sig);
    }

    function test_rejects_replay() public {
        _fundStealth(250 * U, 0.001 ether);
        StealthAccount.Call[] memory calls = _payCall(bob.addr, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        _oracle(pk, hash, sig);
        factory.deployAndExecute(calls, deadline, 0, pk, sig);

        assertFalse(_oracle(pk, _hash(calls, 1, deadline, 0), sig));
        vm.expectRevert(StealthAccount.BadSignature.selector);
        StealthAccount(payable(stealth)).execute(calls, deadline, 0, pk, sig);
    }

    function test_rejects_anotherUsersKey() public {
        _fundStealth(250 * U, 0.001 ether);
        factory.deploy(keccak256(stealthPk));
        StealthAccount.Call[] memory calls = _payCall(relayer, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        // A genuine signature, but from a one-time key belonging to a different recipient.
        (bytes memory pk, bytes memory sig) = _sign(OTHER_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));
        vm.expectRevert(StealthAccount.BadSignature.selector);
        StealthAccount(payable(stealth)).execute(calls, deadline, 0, pk, sig);
    }

    function test_rejects_expired() public {
        factory.deploy(keccak256(stealthPk));
        StealthAccount.Call[] memory calls = new StealthAccount.Call[](0);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        _oracle(pk, hash, sig);
        vm.warp(deadline + 1);
        vm.expectRevert(StealthAccount.Expired.selector);
        StealthAccount(payable(stealth)).execute(calls, deadline, 0, pk, sig);
    }

    function test_failsClosed_onChainWithoutPrecompile() public {
        factory.deploy(keccak256(stealthPk));
        StealthAccount.Call[] memory calls = new StealthAccount.Call[](0);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        vm.etch(PRECOMPILE, "");
        vm.expectRevert(StealthAccount.BadSignature.selector);
        StealthAccount(payable(stealth)).execute(calls, deadline, 0, pk, sig);
    }

    function test_erc1271() public {
        StealthAccount account = factory.deploy(keccak256(stealthPk));
        bytes32 digest = keccak256("decrypt my balance");
        bytes32 wrapped = account.erc1271Hash(digest);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, wrapped);
        _oracle(pk, wrapped, sig);

        uint256 g = gasleft();
        bytes4 magic = account.isValidSignature(digest, abi.encodePacked(pk, sig));
        emit log_named_uint("isValidSignature execution gas (mock precompile, excludes calldata)", g - gasleft());
        assertEq(magic, bytes4(0x1626ba7e));

        assertEq(account.isValidSignature(keccak256("something else"), abi.encodePacked(pk, sig)), bytes4(0xffffffff));
        assertEq(account.isValidSignature(digest, hex"1234"), bytes4(0xffffffff));
    }

    function test_registryAndAnnouncer() public {
        bytes memory meta = _ffi3("meta", vm.toString(RECIPIENT_SEED), "");
        assertEq(meta.length, 5600);
        vm.prank(alice.addr);
        registry.register(meta);
        assertEq(registry.metaHashOf(alice.addr), keccak256(meta));
        assertEq(registry.registrantCount(), 1);
        vm.prank(alice.addr);
        registry.register(meta);
        assertEq(registry.registrantCount(), 1, "re-registering does not duplicate");

        vm.expectRevert(abi.encodeWithSelector(MetaRegistry.BadMetaLength.selector, 3));
        registry.register(hex"010203");
        vm.expectRevert(abi.encodeWithSelector(Announcer.BadCiphertextLength.selector, 3));
        announcer.announce(stealth, viewTag, hex"010203", "");
    }
}
