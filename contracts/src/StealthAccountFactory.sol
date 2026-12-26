// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {StealthAccount} from "./StealthAccount.sol";

/// @notice Deploys one-time accounts at addresses a sender can compute in advance from the
/// one-time public key alone, so an account can be paid before it exists on-chain.
contract StealthAccountFactory {
    event Deployed(address indexed account, bytes32 indexed publicKeyHash);

    error UnexpectedPayment();

    bytes32 private constant PAYER_SLOT = keccak256("wraith/v1/factory/payer");

    function addressOf(bytes32 publicKeyHash) public view returns (address) {
        bytes32 initCodeHash = keccak256(abi.encodePacked(type(StealthAccount).creationCode, abi.encode(publicKeyHash)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), bytes32(0), initCodeHash)))));
    }

    /// @notice Deploys the account if it does not exist yet. Safe to call repeatedly.
    function deploy(bytes32 publicKeyHash) public returns (StealthAccount account) {
        address predicted = addressOf(publicKeyHash);
        if (predicted.code.length != 0) return StealthAccount(payable(predicted));
        account = new StealthAccount{salt: bytes32(0)}(publicKeyHash);
        emit Deployed(address(account), publicKeyHash);
    }

    /// @notice Deploys if needed, then runs a signed action. This is what a relayer calls for
    /// an account's first spend. The fee is forwarded to the relayer.
    ///
    /// The account pays its fee to whoever called `execute`, which here is this factory, so the
    /// factory has to be able to receive BNB for a moment. It only accepts it from the account
    /// it is running, only while it is running it, and passes on everything that arrived before
    /// returning. Nothing is ever left behind.
    function deployAndExecute(
        StealthAccount.Call[] calldata calls,
        uint256 deadline,
        uint256 fee,
        bytes calldata publicKey,
        bytes calldata signature
    ) external {
        StealthAccount account = deploy(keccak256(publicKey));
        // A signed action may itself call back into this function for another account. Remember
        // the outer account and put it back afterwards, so its fee is still accepted.
        address outer = _payer();
        uint256 balanceBefore = address(this).balance;
        _setPayer(address(account));
        account.execute(calls, deadline, fee, publicKey, signature);
        _setPayer(outer);
        // Normally exactly `fee`. Forwarding what actually arrived, rather than the number in the
        // arguments, also covers an action that sends this factory BNB from one of its calls.
        uint256 received = address(this).balance - balanceBefore;
        if (received != 0) {
            (bool ok,) = msg.sender.call{value: received}("");
            require(ok, "fee forward failed");
        }
    }

    /// BNB is accepted only from the account `deployAndExecute` is running right now. A plain
    /// transfer from anyone else is refused, because this contract has no way to send it back.
    receive() external payable {
        if (msg.sender != _payer()) revert UnexpectedPayment();
    }

    /// The account whose fee is expected. Kept in transient storage: it only means something
    /// inside one transaction and is empty again when the transaction ends.
    function _payer() private view returns (address payer) {
        bytes32 slot = PAYER_SLOT;
        assembly ("memory-safe") {
            payer := tload(slot)
        }
    }

    function _setPayer(address payer) private {
        bytes32 slot = PAYER_SLOT;
        assembly ("memory-safe") {
            tstore(slot, payer)
        }
    }
}
