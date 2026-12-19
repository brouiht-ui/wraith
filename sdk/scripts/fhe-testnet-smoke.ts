// Smoke test for sdk/src/fhe-testnet.ts against Zama's real stack on BNB testnet (chain 97).
// Needs no deployment of ours and sends no transaction:
//   1. reads Zama's contracts on BNB testnet and compares them with what our contracts compile in,
//   2. encrypts one 64-bit amount for a dummy contract and user (this goes through Zama's relayer),
//   3. builds and signs a decryption permit with a throwaway key made in memory,
//   4. asks to decrypt the handle from step 2, which must be refused: nobody was allowed to read it.
//
// Run from the repo root:  node sdk/scripts/fhe-testnet-smoke.ts
// Optional env: BSC_TESTNET_RPC, SEPOLIA_RPC
import { createPublicClient, http, parseAbi, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BSC_TESTNET_RPC, SEPOLIA_RPC, ZAMA_BSC_TESTNET, createTestnetFhe } from "../src/fhe-testnet.ts";

const rpcUrl = process.env.BSC_TESTNET_RPC ?? BSC_TESTNET_RPC;
const sepoliaRpcUrl = process.env.SEPOLIA_RPC ?? SEPOLIA_RPC;
const dummyContract: Address = "0x00000000000000000000000000000000000c0ffe";
const AMOUNT = 123_456_789n;

const step = async <T>(name: string, run: () => Promise<T>): Promise<T | undefined> => {
  const t = Date.now();
  try {
    const out = await run();
    console.log(`ok    ${name} (${Date.now() - t} ms)`);
    return out;
  } catch (e) {
    const err = e as Error;
    console.log(`FAIL  ${name} (${Date.now() - t} ms)\n      ${err.name}: ${err.message.split("\n").slice(0, 6).join("\n      ")}`);
    return undefined;
  }
};

const client = createPublicClient({ transport: http(rpcUrl) });
const account = privateKeyToAccount(generatePrivateKey()); // never funded, never reused
console.log(`rpc ${rpcUrl}\nthrowaway user ${account.address}\n`);

// 1. Zama's contracts, as the chain reports them.
await step("BNB testnet reachable and carries Zama's contracts", async () => {
  const chainId = await client.getChainId();
  if (chainId !== 97) throw new Error(`expected chain 97, got ${chainId}`);
  const executorAbi = parseAbi(["function getInputVerifierAddress() view returns (address)", "function getACLAddress() view returns (address)", "function getHCULimitAddress() view returns (address)"]);
  const limitAbi = parseAbi(["function getMaxHCUPerTx() view returns (uint48)", "function getMaxHCUDepthPerTx() view returns (uint48)", "function getGlobalHCUCapPerBlock() view returns (uint48)"]);
  const ex = { address: ZAMA_BSC_TESTNET.executor, abi: executorAbi } as const;
  const [inputVerifier, acl, hcuLimit] = await Promise.all([
    client.readContract({ ...ex, functionName: "getInputVerifierAddress" }),
    client.readContract({ ...ex, functionName: "getACLAddress" }),
    client.readContract({ ...ex, functionName: "getHCULimitAddress" }),
  ]);
  console.log(`      executor says: acl ${acl}, inputVerifier ${inputVerifier}, hcuLimit ${hcuLimit}`);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(acl, ZAMA_BSC_TESTNET.acl) || !same(inputVerifier, ZAMA_BSC_TESTNET.inputVerifier)) throw new Error("addresses differ from the ones in fhe-testnet.ts");
  for (const fn of ["getMaxHCUPerTx", "getMaxHCUDepthPerTx", "getGlobalHCUCapPerBlock"] as const) {
    try { console.log(`      ${fn}() = ${await client.readContract({ address: hcuLimit, abi: limitAbi, functionName: fn })}`); }
    catch (e) { console.log(`      ${fn}() not readable: ${(e as Error).message.split("\n")[0]}`); }
  }
});

const fhe = createTestnetFhe({ rpcUrl, sepoliaRpcUrl, signer: account, contracts: [dummyContract], log: (m) => console.log(`      [sdk] ${m}`) });

// 2. Real encryption, proof checked and countersigned by Zama's coprocessors through the relayer.
const enc = await step("encrypt one uint64 (WASM + relayer input proof)", async () => {
  const out = await fhe.encrypt({ contract: dummyContract, user: account.address, values: [AMOUNT] });
  console.log(`      handle     ${out.handles[0]}`);
  console.log(`      inputProof ${out.inputProof.slice(0, 66)}… (${(out.inputProof.length - 2) / 2} bytes)`);
  const h = out.handles[0]!;
  console.log(`      handle says: chain ${BigInt("0x" + h.slice(46, 62))}, type ${parseInt(h.slice(62, 64), 16)} (5 = euint64), version ${parseInt(h.slice(64, 66), 16)}`);
  return out;
});

// 3. The permit a wallet signs once to read its own amounts.
await step("build and sign a decryption permit (EIP-712, throwaway key)", async () => {
  const p = await fhe.permit();
  console.log(`      permit version ${p.version}, signature ${(p.signature.length - 2) / 2} bytes, valid ${p.durationSeconds} s, contracts ${p.contracts.join(", ")}`);
});

// 3b. The door for contract accounts (our one-time stealth accounts): a signer that is just an
// address and a callback. First with an ordinary signature made by the callback, which must pass.
// Then with a blob that is not a 65-byte signature, as a stealth account's would be: Zama's SDK
// must then ask the address itself (ERC-1271 isValidSignature) on BNB testnet, and since this
// address has no code, refuse with exactly that reason.
await step("permit through a custom signer callback (ordinary signature)", async () => {
  const custom = createTestnetFhe({ rpcUrl, sepoliaRpcUrl, contracts: [dummyContract], signer: { address: account.address, signPermit: ({ digest }) => account.sign({ hash: digest }) } });
  const p = await custom.permit();
  console.log(`      permit version ${p.version}, signature ${(p.signature.length - 2) / 2} bytes`);
});
{
  const blob = ("0x" + "11".repeat(1952 + 3309)) as `0x${string}`; // the size of publicKey || ML-DSA-65 signature
  const custom = createTestnetFhe({ rpcUrl, sepoliaRpcUrl, contracts: [dummyContract], signer: { address: account.address, signPermit: async () => blob } });
  const t = Date.now();
  try {
    await custom.permit();
    console.log("UNEXPECTED a 5261-byte blob was accepted for an address without code");
  } catch (e) {
    const err = e as Error;
    console.log(`${err.name.startsWith("Erc1271") ? "ok   " : "FAIL "} contract-account path: SDK tried ERC-1271 on the signer (${Date.now() - t} ms)\n      ${err.name}: ${err.message.split("\n")[0]}`);
  }
}

// 3c. Is the ML-DSA-65 verifier our stealth accounts call (precompile 0x71) on this chain at all?
await step("ML-DSA precompile 0x71 on BNB testnet", async () => {
  const to = "0x0000000000000000000000000000000000000071" as const;
  const data = ("0x" + "00".repeat(1952 + 32 + 3309)) as `0x${string}`;
  const out = await client.call({ to, data });
  console.log(`      eth_call with a zeroed publicKey || message || signature returned ${out.data ?? "0x (empty: no precompile at this address, or it rejects the input by returning nothing)"}`);
  try { console.log(`      eth_estimateGas for that call: ${await client.estimateGas({ to, data, account: account.address })} (includes 21000 + calldata)`); }
  catch (e) { console.log(`      eth_estimateGas failed: ${(e as Error).message.split("\n")[0]}`); }
});

// 4. Reading must fail here: the handle was never used on chain, so the ACL allows nobody.
if (enc) {
  const t = Date.now();
  try {
    const v = await fhe.read(enc.handles[0]!);
    console.log(`UNEXPECTED read returned ${v} (${Date.now() - t} ms)`);
  } catch (e) {
    const err = e as Error;
    console.log(`ok    read refused, as it must be for a handle nobody was allowed on (${Date.now() - t} ms)\n      ${err.name}: ${err.message.split("\n")[0]}`);
  }
}
process.exit(0); // the SDK keeps worker threads alive
