// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Emits what a recipient needs to find a payment: the one-time account, the ML-KEM
/// ciphertext that lets only them recompute its key, a one-byte view tag that lets a scanner
/// skip 255 of every 256 foreign announcements, and an optional encrypted memo.
/// Anyone may announce anything; a scanner trusts only what it can recompute itself.
contract Announcer {
    uint256 public constant CIPHERTEXT_LENGTH = 1088; // ML-KEM-768

    event Announcement(
        address indexed stealthAccount, address indexed caller, bytes1 viewTag, bytes ciphertext, bytes memo
    );

    error BadCiphertextLength(uint256 length);

    function announce(address stealthAccount, bytes1 viewTag, bytes calldata ciphertext, bytes calldata memo)
        external
    {
        if (ciphertext.length != CIPHERTEXT_LENGTH) revert BadCiphertextLength(ciphertext.length);
        emit Announcement(stealthAccount, msg.sender, viewTag, ciphertext, memo);
    }
}
