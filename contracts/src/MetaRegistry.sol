// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Publishes each user's meta-address: the public data a sender needs to derive a
/// one-time account for them. Only the hash is stored; the bytes live in the event log.
/// The list of registrants doubles as the pool that senders draw decoy recipients from.
contract MetaRegistry {
    /// Unrounded lattice spending key (4,416 bytes) followed by an ML-KEM-768 public key (1,184 bytes).
    uint256 public constant META_LENGTH = 5600;

    mapping(address => bytes32) public metaHashOf;
    address[] public registrants;

    event Registered(address indexed owner, bytes32 indexed metaHash, bytes metaAddress);

    error BadMetaLength(uint256 length);

    function register(bytes calldata metaAddress) external {
        if (metaAddress.length != META_LENGTH) revert BadMetaLength(metaAddress.length);
        bytes32 h = keccak256(metaAddress);
        if (metaHashOf[msg.sender] == bytes32(0)) registrants.push(msg.sender);
        metaHashOf[msg.sender] = h;
        emit Registered(msg.sender, h, metaAddress);
    }

    function registrantCount() external view returns (uint256) {
        return registrants.length;
    }
}
