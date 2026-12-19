// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {StealthAccount} from "./StealthAccount.sol";

/// @notice Deploys one-time accounts at addresses a sender can compute in advance from the
/// one-time public key alone, so an account can be paid before it exists on-chain.
contract StealthAccountFactory {
    event Deployed(address indexed account, bytes32 indexed publicKeyHash);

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
    function deployAndExecute(
        StealthAccount.Call[] calldata calls,
        uint256 deadline,
        uint256 fee,
        bytes calldata publicKey,
        bytes calldata signature
    ) external {
        StealthAccount account = deploy(keccak256(publicKey));
        account.execute(calls, deadline, fee, publicKey, signature);
        if (fee != 0) {
            (bool ok,) = msg.sender.call{value: fee}("");
            require(ok, "fee forward failed");
        }
    }

    receive() external payable {}
}
