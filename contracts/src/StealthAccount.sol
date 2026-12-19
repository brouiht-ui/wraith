// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

/// @notice A one-time account controlled by a single ML-DSA-65 key. There is no ECDSA owner.
/// Every action is authorized by a post-quantum signature checked through BNB Chain's
/// BEP-736 precompile. Anyone may submit a signed action, so a relayer can pay the gas and
/// the account's owner never has to fund it from a wallet that identifies them.
contract StealthAccount {
    /// BEP-736 MLDSA65VERIFY. Input: publicKey (1952) || message (32) || signature (3309).
    /// Output: 32 bytes, 1 if valid. Never reverts on a bad signature.
    address internal constant MLDSA65_VERIFY = address(0x71);
    uint256 internal constant PUBLIC_KEY_LENGTH = 1952;
    uint256 internal constant SIGNATURE_LENGTH = 3309;

    bytes4 internal constant ERC1271_MAGIC = 0x1626ba7e;
    bytes32 internal constant EXECUTE_TAG = keccak256("wraith/v1/execute");
    bytes32 internal constant ERC1271_TAG = keccak256("wraith/v1/erc1271");

    struct Call {
        address to;
        uint256 value;
        bytes data;
    }

    /// keccak256 of the ML-DSA-65 public key that controls this account.
    bytes32 public immutable publicKeyHash;
    uint256 public nonce;

    event Executed(uint256 indexed nonce, address indexed relayer, uint256 fee);

    error Expired();
    error BadSignature();
    error CallFailed(uint256 index, bytes returndata);
    error FeeFailed();

    constructor(bytes32 publicKeyHash_) {
        publicKeyHash = publicKeyHash_;
    }

    receive() external payable {}

    /// @notice Runs `calls` if `signature` is the account key's signature over them.
    /// `fee` (in BNB) is paid to whoever submits the transaction.
    function execute(
        Call[] calldata calls,
        uint256 deadline,
        uint256 fee,
        bytes calldata publicKey,
        bytes calldata signature
    ) external {
        if (block.timestamp > deadline) revert Expired();
        uint256 n = nonce;
        if (!_verify(executeHash(calls, n, deadline, fee), publicKey, signature)) revert BadSignature();
        nonce = n + 1;

        for (uint256 i; i < calls.length; ++i) {
            (bool ok, bytes memory ret) = calls[i].to.call{value: calls[i].value}(calls[i].data);
            if (!ok) revert CallFailed(i, ret);
        }
        if (fee != 0) {
            (bool paid,) = msg.sender.call{value: fee}("");
            if (!paid) revert FeeFailed();
        }
        emit Executed(n, msg.sender, fee);
    }

    /// @notice The 32-byte message the account key signs to authorize `execute`.
    function executeHash(Call[] calldata calls, uint256 nonce_, uint256 deadline, uint256 fee)
        public
        view
        returns (bytes32)
    {
        return keccak256(abi.encode(EXECUTE_TAG, block.chainid, address(this), nonce_, deadline, fee, calls));
    }

    /// @notice ERC-1271. `signature` is publicKey || mlDsaSignature over `erc1271Hash(hash)`.
    /// Wrapping the hash keeps a signature made for one purpose from being valid for another.
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        if (signature.length != PUBLIC_KEY_LENGTH + SIGNATURE_LENGTH) return 0xffffffff;
        bool ok = _verify(erc1271Hash(hash), signature[:PUBLIC_KEY_LENGTH], signature[PUBLIC_KEY_LENGTH:]);
        return ok ? ERC1271_MAGIC : bytes4(0xffffffff);
    }

    function erc1271Hash(bytes32 hash) public view returns (bytes32) {
        return keccak256(abi.encode(ERC1271_TAG, block.chainid, address(this), hash));
    }

    function _verify(bytes32 message, bytes calldata publicKey, bytes calldata signature)
        internal
        view
        returns (bool)
    {
        if (publicKey.length != PUBLIC_KEY_LENGTH || signature.length != SIGNATURE_LENGTH) return false;
        if (keccak256(publicKey) != publicKeyHash) return false;
        (bool ok, bytes memory out) = MLDSA65_VERIFY.staticcall(abi.encodePacked(publicKey, message, signature));
        // On a chain without the precompile the call succeeds with empty output, which fails here.
        return ok && out.length == 32 && abi.decode(out, (uint256)) == 1;
    }
}
