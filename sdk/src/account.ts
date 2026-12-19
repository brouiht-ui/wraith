// Chain-side helpers for one-time accounts: addresses, the message an account signs, and ABIs.
// Everything here is computed locally. In particular an owner never asks an RPC node
// "what is the address for this key", which would tell the node which accounts are theirs.
import { concat, encodeAbiParameters, hexToBytes, getContractAddress, keccak256, parseAbi, stringToBytes, toHex, type Address, type Hex } from "viem";
import { sign, type StealthKey } from "./stealth.ts";

export type Call = { to: Address; value: bigint; data: Hex };

const EXECUTE_TAG = keccak256(stringToBytes("wraith/v1/execute"));
const ERC1271_TAG = keccak256(stringToBytes("wraith/v1/erc1271"));
const ZERO_SALT = ("0x" + "00".repeat(32)) as Hex;

const CALLS = { type: "tuple[]", components: [{ name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "data", type: "bytes" }] } as const;

/** The address of the one-time account for a public key, deployed or not. */
export function stealthAddress(factory: Address, accountCreationCode: Hex, publicKey: Uint8Array): Address {
  const pkHash = keccak256(publicKey);
  const initCode = concat([accountCreationCode, encodeAbiParameters([{ type: "bytes32" }], [pkHash])]);
  return getContractAddress({ opcode: "CREATE2", from: factory, salt: ZERO_SALT, bytecode: initCode });
}

/** Mirrors StealthAccount.executeHash. */
export function executeHash(chainId: number | bigint, account: Address, nonce: bigint, deadline: bigint, fee: bigint, calls: Call[]): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, CALLS],
      [EXECUTE_TAG, BigInt(chainId), account, nonce, deadline, fee, calls],
    ),
  );
}

/** Mirrors StealthAccount.erc1271Hash. */
export function erc1271Hash(chainId: number | bigint, account: Address, hash: Hex): Hex {
  return keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "uint256" }, { type: "address" }, { type: "bytes32" }], [ERC1271_TAG, BigInt(chainId), account, hash]));
}


export type SignedExecute = { calls: Call[]; deadline: bigint; fee: bigint; publicKey: Hex; signature: Hex };

/** Sign an action with a one-time key. The result is what a relayer submits. */
export function signExecute(key: StealthKey, p: { chainId: number | bigint; account: Address; nonce: bigint; deadline: bigint; fee: bigint; calls: Call[] }): SignedExecute {
  const hash = executeHash(p.chainId, p.account, p.nonce, p.deadline, p.fee, p.calls);
  return { calls: p.calls, deadline: p.deadline, fee: p.fee, publicKey: toHex(key.publicKey), signature: toHex(sign(hexToBytes(hash), key)) };
}

/** JSON-safe form for sending to a relayer. */
export const toWire = (s: SignedExecute) => ({
  calls: s.calls.map((c) => ({ to: c.to, value: c.value.toString(), data: c.data })),
  deadline: s.deadline.toString(),
  fee: s.fee.toString(),
  publicKey: s.publicKey,
  signature: s.signature,
});

export const factoryAbi = parseAbi([
  "struct Call { address to; uint256 value; bytes data; }",
  "function addressOf(bytes32 publicKeyHash) view returns (address)",
  "function deploy(bytes32 publicKeyHash) returns (address)",
  "function deployAndExecute(Call[] calls, uint256 deadline, uint256 fee, bytes publicKey, bytes signature)",
]);

export const accountAbi = parseAbi([
  "struct Call { address to; uint256 value; bytes data; }",
  "function nonce() view returns (uint256)",
  "function publicKeyHash() view returns (bytes32)",
  "function execute(Call[] calls, uint256 deadline, uint256 fee, bytes publicKey, bytes signature)",
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
  "error Expired()",
  "error BadSignature()",
  "error CallFailed(uint256 index, bytes returndata)",
  "error FeeFailed()",
]);

export const announcerAbi = parseAbi([
  "function announce(address stealthAccount, bytes1 viewTag, bytes ciphertext, bytes memo)",
  "event Announcement(address indexed stealthAccount, address indexed caller, bytes1 viewTag, bytes ciphertext, bytes memo)",
]);

export const registryAbi = parseAbi([
  "function register(bytes metaAddress)",
  "function metaHashOf(address) view returns (bytes32)",
  "function registrantCount() view returns (uint256)",
  "function registrants(uint256) view returns (address)",
  "event Registered(address indexed owner, bytes32 indexed metaHash, bytes metaAddress)",
]);
