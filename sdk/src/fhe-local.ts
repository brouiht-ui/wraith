// LOCAL CHAIN ONLY. Zama ships a stand-in for its network ("cleartext stack") for local
// development: the same contracts and handles, but no real encryption. Values ride along in
// the proof and are stored readable on the node. This file builds inputs for that stand-in
// and reads values back, so the app can exercise the encrypted-token contracts end to end
// on one machine. Nothing here is private, and none of it runs against BNB testnet, where
// Zama's relayer SDK does this job with real encryption.
import { concat, encodePacked, keccak256, numberToHex, pad, parseAbi, sliceHex, toHex, type Address, type Hex, type PublicClient } from "viem";
import { mnemonicToAccount } from "viem/accounts";

// Canonical addresses of the stand-in stack (same on every local chain).
export const LOCAL_FHE = {
  acl: "0x50157CFfD6bBFA2DECe204a89ec419c23ef5755D",
  inputVerifier: "0x36772142b74871f255CbD7A3e89B401d3e45825f",
  cleartextDb: "0x6933Afcf0F4bCE1A611baD0A6FaafF0337a7ba1E",
} as const satisfies Record<string, Address>;

// Published development mnemonic of the stand-in's signers. Public, and worthless off a local chain.
const SIGNER_MNEMONIC = "test test test test test test test future home engine virtual motion";
const signers = Array.from({ length: 4 }, (_, i) => mnemonicToAccount(SIGNER_MNEMONIC, { path: `m/44'/60'/0'/2/${i}` }));

const verifierAbi = parseAbi([
  "function inputProof(bytes32[] ctHandles, address userAddress, address contractAddress, bytes extraData) view returns (bytes32 digest, address[] signers, uint256 threshold)",
]);
const dbAbi = parseAbi(["function get(bytes32 handle) view returns (uint256)", "function has(bytes32 handle) view returns (bool)"]);

const EUINT64 = 5;
const ZERO_HANDLE = pad("0x", { size: 32 });

/**
 * Bundle 64-bit amounts into handles plus the proof `FHE.fromExternal` accepts.
 * `contract` is the contract that will call fromExternal; `user` is whoever calls that contract.
 */
export async function encryptAmounts(client: PublicClient, args: { contract: Address; user: Address; values: bigint[] }): Promise<{ handles: Hex[]; inputProof: Hex }> {
  const chainId = BigInt(await client.getChainId());
  const { contract, user, values } = args;
  if (values.length === 0 || values.length > 30) throw new Error("between 1 and 30 amounts per bundle");

  const meta = encodePacked(["address", "address", "address", "uint256"], [contract, user, LOCAL_FHE.acl, chainId]);
  const blob = concat(values.map((v) => concat([toHex(crypto.getRandomValues(new Uint8Array(8))), meta, numberToHex(v, { size: 32 })])));
  const blobHash = keccak256(concat([toHex("ZK-w_rct"), blob]));

  const handles = values.map((_, i) => {
    const h = keccak256(encodePacked(["bytes8", "bytes32", "uint8", "address", "uint256"], [toHex("ZK-w_hdl"), blobHash, i, LOCAL_FHE.acl, chainId]));
    // hash[0:21] || index || chainId (8 bytes) || type || version
    return concat([sliceHex(h, 0, 21), numberToHex(i, { size: 1 }), numberToHex(chainId, { size: 8 }), numberToHex(EUINT64, { size: 1 }), "0x00"]);
  });
  const extraData = concat([...values.map((v) => numberToHex(v, { size: 32 })), "0x00"]);

  const [digest, required, threshold] = await client.readContract({ address: LOCAL_FHE.inputVerifier, abi: verifierAbi, functionName: "inputProof", args: [handles, user, contract, extraData] });
  const chosen = required.slice(0, Number(threshold)).map((addr) => {
    const s = signers.find((x) => x.address.toLowerCase() === addr.toLowerCase());
    if (!s) throw new Error("this chain's input verifier is not the local stand-in");
    return s;
  });
  const signatures = await Promise.all(chosen.map((s) => s.sign({ hash: digest })));

  const inputProof = concat([numberToHex(values.length, { size: 1 }), numberToHex(chosen.length, { size: 1 }), ...handles, ...signatures, extraData]);
  return { handles, inputProof };
}

/** Read the value behind a handle straight off the local node. Works for anyone, which is the point of the warning above. */
export async function readLocal(client: PublicClient, handle: Hex): Promise<bigint> {
  if (handle === ZERO_HANDLE) return 0n;
  return client.readContract({ address: LOCAL_FHE.cleartextDb, abi: dbAbi, functionName: "get", args: [handle] });
}

/** Whether the connected chain carries the stand-in stack. */
export async function hasLocalFhe(client: PublicClient): Promise<boolean> {
  return !!(await client.getCode({ address: LOCAL_FHE.cleartextDb }));
}
