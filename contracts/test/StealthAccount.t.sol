// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {TestFhevm} from "@fhevm/forge/TestFhevm.sol";
import {Vm} from "forge-std/Vm.sol";
import {euint64, externalEuint64} from "encrypted-types/EncryptedTypes.sol";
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

    /// The same message as `_hash`, for an account other than the default one.
    function _hashFor(address account, StealthAccount.Call[] memory calls, uint256 nonce, uint256 deadline, uint256 fee)
        internal
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encode(keccak256("wraith/v1/execute"), block.chainid, account, nonce, deadline, fee, calls)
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

    // ------------------------------------------------------- fees and failures

    /// The account signed a fee it does not hold. Nothing happens, including the payment.
    function test_feeFailed_whenAccountCannotPayTheFee() public {
        _fundStealth(250 * U, 0.0001 ether);
        StealthAccount.Call[] memory calls = _payCall(bob.addr, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        uint256 fee = 0.0004 ether; // four times what the account holds
        bytes32 hash = _hash(calls, 0, deadline, fee);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));

        vm.prank(relayer);
        vm.expectRevert(StealthAccount.FeeFailed.selector);
        factory.deployAndExecute(calls, deadline, fee, pk, sig);
        assertEq(stealth.code.length, 0, "the deployment was rolled back with everything else");
        assertEq(stealth.balance, 0.0001 ether);
        assertEq(relayer.balance, 0);

        // Called on the account directly, the answer is the same and the nonce does not move.
        StealthAccount account = factory.deploy(keccak256(stealthPk));
        vm.prank(relayer);
        vm.expectRevert(StealthAccount.FeeFailed.selector);
        account.execute(calls, deadline, fee, pk, sig);
        assertEq(account.nonce(), 0);
        assertEq(euint64.unwrap(cusd.confidentialBalanceOf(bob.addr)), bytes32(0), "bob was not paid");
    }

    /// A call inside the action fails. The error says which call and carries its reason.
    function test_callFailed_reportsIndexAndReason() public {
        _fundStealth(250 * U, 0.001 ether);
        StealthAccount.Call[] memory pay = _payCall(bob.addr, 100 * U);
        StealthAccount.Call[] memory calls = new StealthAccount.Call[](2);
        calls[0] = pay[0];
        calls[1] = StealthAccount.Call({
            to: address(registry),
            value: 0,
            data: abi.encodeCall(MetaRegistry.register, (hex"010203"))
        });
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 hash = _hash(calls, 0, deadline, 0);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));

        StealthAccount account = factory.deploy(keccak256(stealthPk));
        vm.expectRevert(
            abi.encodeWithSelector(
                StealthAccount.CallFailed.selector,
                1,
                abi.encodeWithSelector(MetaRegistry.BadMetaLength.selector, 3)
            )
        );
        account.execute(calls, deadline, 0, pk, sig);
        assertEq(account.nonce(), 0, "a failed action does not use up the nonce");
        assertEq(euint64.unwrap(cusd.confidentialBalanceOf(bob.addr)), bytes32(0), "the first call was undone too");
    }

    /// A signed action is not tied to a relayer. Someone who sees it can submit it themselves:
    /// they collect the fee, the action runs exactly once, and the relayer's copy then fails.
    function test_thirdPartySubmitsASignedActionDirectly() public {
        _fundStealth(250 * U, 0.001 ether);
        StealthAccount account = factory.deploy(keccak256(stealthPk));
        StealthAccount.Call[] memory calls = _payCall(bob.addr, 100 * U);
        uint256 deadline = block.timestamp + 1 hours;
        uint256 fee = 0.0004 ether;
        bytes32 hash = _hash(calls, 0, deadline, fee);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));

        address stranger = makeAddr("stranger");
        vm.expectEmit(true, true, false, true, stealth);
        emit StealthAccount.Executed(0, stranger, fee);
        vm.prank(stranger);
        account.execute(calls, deadline, fee, pk, sig);

        assertEq(stranger.balance, fee, "the fee goes to whoever submitted");
        assertEq(account.nonce(), 1);
        assertEq(_bobBalance(), 100 * U, "the action ran as signed");
        assertEq(stealth.balance, 0.001 ether - fee);

        // The relayer arrives second, through the factory and directly. Both fail.
        vm.prank(relayer);
        vm.expectRevert(StealthAccount.BadSignature.selector);
        factory.deployAndExecute(calls, deadline, fee, pk, sig);
        vm.prank(relayer);
        vm.expectRevert(StealthAccount.BadSignature.selector);
        account.execute(calls, deadline, fee, pk, sig);

        assertEq(relayer.balance, 0);
        assertEq(account.nonce(), 1);
        assertEq(_bobBalance(), 100 * U, "bob was paid once");
        assertEq(stealth.balance, 0.001 ether - fee, "the fee was paid once");
    }

    // ------------------------------------------------------------------ factory

    /// The relayer can keep using the factory after the account exists. Nothing is deployed
    /// twice and each action still needs its own nonce.
    function test_deployAndExecute_onAnAlreadyDeployedAccount() public {
        _fundStealth(250 * U, 0.001 ether);
        StealthAccount account = factory.deploy(keccak256(stealthPk));
        assertEq(address(account), stealth);
        assertEq(address(factory.deploy(keccak256(stealthPk))), stealth, "deploying again returns the same account");

        uint256 deadline = block.timestamp + 1 hours;
        uint256 fee = 0.0002 ether;
        for (uint256 n; n < 2; ++n) {
            StealthAccount.Call[] memory calls = _payCall(bob.addr, 50 * U);
            bytes32 hash = _hash(calls, n, deadline, fee);
            (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
            assertTrue(_oracle(pk, hash, sig));
            vm.recordLogs();
            vm.prank(relayer);
            factory.deployAndExecute(calls, deadline, fee, pk, sig);
            Vm.Log[] memory logs = vm.getRecordedLogs();
            for (uint256 i; i < logs.length; ++i) {
                assertTrue(logs[i].topics[0] != StealthAccountFactory.Deployed.selector, "deployed a second time");
            }
        }
        assertEq(account.nonce(), 2);
        assertEq(relayer.balance, 2 * fee);
        assertEq(_bobBalance(), 100 * U);
        assertEq(address(factory).balance, 0);
    }

    /// The factory has no way to send BNB back, so it does not take any from a plain transfer.
    function test_factory_refusesPlainBnb() public {
        vm.prank(alice.addr);
        (bool ok, bytes memory ret) = address(factory).call{value: 0.01 ether}("");
        assertFalse(ok, "a plain transfer was accepted");
        assertEq(bytes4(ret), StealthAccountFactory.UnexpectedPayment.selector);

        // An existing account is refused as well when the factory is not running it.
        _fundStealth(1 * U, 0.001 ether);
        factory.deploy(keccak256(stealthPk));
        vm.prank(stealth);
        (ok,) = address(factory).call{value: 0.0005 ether}("");
        assertFalse(ok, "accepted BNB from an account outside deployAndExecute");

        // Sending nothing is refused too, so the rule has no special cases.
        (ok,) = address(factory).call("");
        assertFalse(ok);
        assertEq(address(factory).balance, 0);
    }

    /// An action whose own calls send BNB to the factory does not strand it there: everything
    /// that arrived during the call goes on to the relayer with the fee.
    function test_factory_forwardsEverythingItReceivesDuringACall() public {
        _fundStealth(1 * U, 0.001 ether);
        StealthAccount.Call[] memory calls = new StealthAccount.Call[](1);
        calls[0] = StealthAccount.Call({to: address(factory), value: 0.0003 ether, data: ""});
        uint256 deadline = block.timestamp + 1 hours;
        uint256 fee = 0.0004 ether;
        bytes32 hash = _hash(calls, 0, deadline, fee);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));

        vm.prank(relayer);
        factory.deployAndExecute(calls, deadline, fee, pk, sig);
        assertEq(address(factory).balance, 0, "nothing stays in the factory");
        assertEq(relayer.balance, 0.0007 ether);
        assertEq(stealth.balance, 0.0003 ether);

        // Once the call is over the factory is closed again.
        vm.prank(stealth);
        (bool ok,) = address(factory).call{value: 1}("");
        assertFalse(ok);
    }

    /// One account's action runs a second account through the factory. Each fee reaches the
    /// right submitter: the inner one goes to the outer account, the outer one to the relayer.
    function test_factory_nestedDeployAndExecute_feesGoToTheRightCallers() public {
        bytes32 entropy2 = keccak256("payment 2");
        bytes memory out = _ffi3("derive", vm.toString(RECIPIENT_SEED), vm.toString(entropy2));
        bytes memory pk2 = _slice(out, 0, PK);
        address stealth2 = factory.addressOf(keccak256(pk2));
        assertTrue(stealth2 != stealth);
        vm.deal(stealth2, 0.001 ether);
        _fundStealth(1 * U, 0.001 ether);

        uint256 deadline = block.timestamp + 1 hours;
        uint256 innerFee = 0.0003 ether;
        uint256 outerFee = 0.0005 ether;

        StealthAccount.Call[] memory innerCalls = new StealthAccount.Call[](0);
        bytes32 innerHash = _hashFor(stealth2, innerCalls, 0, deadline, innerFee);
        (bytes memory innerPk, bytes memory innerSig) = _sign(RECIPIENT_SEED, entropy2, innerHash);
        assertEq(keccak256(innerPk), keccak256(pk2));
        assertTrue(_oracle(innerPk, innerHash, innerSig));

        StealthAccount.Call[] memory calls = new StealthAccount.Call[](1);
        calls[0] = StealthAccount.Call({
            to: address(factory),
            value: 0,
            data: abi.encodeCall(
                StealthAccountFactory.deployAndExecute, (innerCalls, deadline, innerFee, innerPk, innerSig)
            )
        });
        bytes32 hash = _hash(calls, 0, deadline, outerFee);
        (bytes memory pk, bytes memory sig) = _sign(RECIPIENT_SEED, ENTROPY, hash);
        assertTrue(_oracle(pk, hash, sig));

        vm.prank(relayer);
        factory.deployAndExecute(calls, deadline, outerFee, pk, sig);

        assertEq(StealthAccount(payable(stealth)).nonce(), 1);
        assertEq(StealthAccount(payable(stealth2)).nonce(), 1);
        assertEq(stealth2.balance, 0.001 ether - innerFee);
        assertEq(stealth.balance, 0.001 ether + innerFee - outerFee);
        assertEq(relayer.balance, outerFee);
        assertEq(address(factory).balance, 0);
    }

    // ----------------------------------------------------------------- registry

    /// Registering again replaces the meta-address. The registrant stays listed once, in the
    /// same place, so the decoy pool does not fill up with one person.
    function test_registry_reRegisteringOverwritesWithoutDuplicating() public {
        bytes memory first = new bytes(5600);
        first[0] = 0x01;
        bytes memory second = new bytes(5600);
        second[0] = 0x02;
        bytes memory third = new bytes(5600);
        third[5599] = 0x03;

        vm.prank(alice.addr);
        registry.register(first);
        vm.prank(bob.addr);
        registry.register(third);
        assertEq(registry.registrantCount(), 2);

        vm.expectEmit(true, true, false, true, address(registry));
        emit MetaRegistry.Registered(alice.addr, keccak256(second), second);
        vm.prank(alice.addr);
        registry.register(second);

        assertEq(registry.metaHashOf(alice.addr), keccak256(second), "the new meta-address replaced the old one");
        assertEq(registry.metaHashOf(bob.addr), keccak256(third), "someone else's entry is untouched");
        assertEq(registry.registrantCount(), 2, "no duplicate registrant");
        assertEq(registry.registrants(0), alice.addr);
        assertEq(registry.registrants(1), bob.addr);
        vm.expectRevert();
        registry.registrants(2);

        // Going back to the first one works the same way.
        vm.prank(alice.addr);
        registry.register(first);
        assertEq(registry.metaHashOf(alice.addr), keccak256(first));
        assertEq(registry.registrantCount(), 2);
    }
}
