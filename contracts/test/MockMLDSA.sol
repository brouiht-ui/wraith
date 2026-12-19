// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice Test stand-in for the BEP-736 precompile at 0x71, which local EVMs do not have.
/// It does no cryptography itself. The test harness runs the real ML-DSA-65 verifier
/// (the noble post-quantum library, off-chain) on an exact precompile input and records the result
/// here, so this contract answers exactly as the real verifier would for inputs it was
/// shown, and 0 for everything else.
contract MockMLDSA {
    mapping(bytes32 => bool) internal valid;

    function allow(bytes32 inputHash) external {
        valid[inputHash] = true;
    }

    fallback(bytes calldata input) external returns (bytes memory) {
        return abi.encode(uint256(valid[keccak256(input)] ? 1 : 0));
    }
}
