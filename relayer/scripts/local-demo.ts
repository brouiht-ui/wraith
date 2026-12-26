// LOCAL DEMO ONLY. Starts a throwaway chain, deploys the contracts, runs the relayer, and
// writes app/src/deployment.local.json so the web app can be used end to end on one machine.
//
// Two things here are stand-ins and exist nowhere else:
//  - 0x71 is a mock. Before relaying, this script runs the real ML-DSA-65 verifier on the
//    request and tells the mock the answer. On BNB testnet the chain does this itself.
//  - The encrypted token runs on Zama's local stand-in stack (see sdk/src/fhe-local.ts): same
//    contracts and handles as the real network, but amounts are readable on the node.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { concat, createPublicClient, createTestClient, createWalletClient, hexToBytes, http, keccak256, parseAbi, parseEther, stringToBytes, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { accountAbi, executeHash, registryAbi, stealthAddress } from "../../sdk/src/account.ts";
import { agentPay, createAllowance } from "../../sdk/src/agent.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { buildSend } from "../../sdk/src/send.ts";
import { generateRecipient, verify } from "../../sdk/src/stealth.ts";
import { erc20Abi, routerAbi, wrapperAbi } from "../../sdk/src/token.ts";
import { createRelayer, parseOrigins } from "../src/relayer.ts";

const CHAIN_PORT = Number(process.env.CHAIN_PORT ?? 8546);
const RELAY_PORT = Number(process.env.RELAY_PORT ?? 8787);
// The demo relayer signs with throwaway keys and trusts whatever it is told about signatures,
// so by default only this machine can reach it, and only pages served from this machine may
// call it from a browser. HOST and CORS_ORIGINS (comma-separated, or "*") widen that.
const HOST = process.env.HOST || "127.0.0.1";
const ORIGINS = parseOrigins(process.env.CORS_ORIGINS) ?? ["localhost"];
const OUT_FILE = process.env.OUT_FILE ?? new URL("../../app/src/deployment.local.json", import.meta.url);
const rpc = `http://127.0.0.1:${CHAIN_PORT}`;
const chain = { ...foundry, rpcUrls: { default: { http: [rpc] } } };
const PRECOMPILE = "0x0000000000000000000000000000000000000071" as Address;

// Throwaway keys derived from fixed labels. They only ever hold play money on the local chain.
const key = (label: string) => keccak256(stringToBytes("wraith local demo / " + label));
const deployer = privateKeyToAccount(key("deployer"));
const relayerAcct = privateKeyToAccount(key("relayer"));
const devWalletKey = key("your wallet");
const contacts = ["Mara", "Idris", "Wen"].map((name) => ({ name, account: privateKeyToAccount(key(name)), keys: generateRecipient(hexToBytes(key(name + " seed"))) }));

// Two demo AI agents Mara gives a private budget to. Same kind of throwaway key as above: the
// signing key, the receiving-key seed and the note key all come from the label.
const agents = [
  { name: "Research agent", funds: 500n, dailyLimit: 100n },
  { name: "Price feed agent", funds: 200n, dailyLimit: 50n },
].map((a) => ({ ...a, key: key(a.name), account: privateKeyToAccount(key(a.name)), seedHex: key(a.name + " seed"), keys: generateRecipient(hexToBytes(key(a.name + " seed"))), noteKey: key(a.name + " note key"), id: 0n }));

const artifact = (name: string) => JSON.parse(readFileSync(new URL(`../../contracts/out/${name}.sol/${name}.json`, import.meta.url), "utf8"));
const creationCode = artifact("StealthAccount").bytecode.object as Hex;

// Foundry's installer puts anvil in ~/.foundry/bin, which is not always on PATH.
const foundryAnvil = join(homedir(), ".foundry", "bin", process.platform === "win32" ? "anvil.exe" : "anvil");
const anvilPath = process.env.ANVIL ?? (existsSync(foundryAnvil) ? foundryAnvil : "anvil");

const publicClient = createPublicClient({ chain, transport: http(rpc), cacheTime: 0, pollingInterval: 100 });
const testClient = createTestClient({ chain, transport: http(rpc), mode: "anvil" });
const wallet = (account: typeof deployer) => createWalletClient({ chain, transport: http(rpc), account });
const mined = (hash: Hex) => publicClient.waitForTransactionReceipt({ hash });

let anvil: ChildProcess | undefined;
// Whatever ends this script (a failed step below, Ctrl-C, a port already in use) the chain it
// started goes with it. Left running, it would hold the port and the next start would meet it.
process.on("exit", () => { anvil?.kill(); });
const stop = () => process.exit(0);
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
const fail = (e: unknown): never => {
  console.error("local demo failed:", e instanceof Error ? e.message : e);
  process.exit(1);
};
process.on("uncaughtException", fail);
process.on("unhandledRejection", fail);

// Something may already be listening on the chain port: an earlier demo that was not stopped,
// or a different chain altogether. Deploying onto it would mix this demo's contracts and play
// money into state nobody expects, and overwrite code at fixed addresses. Only a chain with
// the right id and nothing on it yet is used as it is; anything else is refused.
const answering = await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }), signal: AbortSignal.timeout(2000) })
  // No answer: the port is free. An answer that is not a chain's: something else lives there.
  .then((r) => r.json().then((j) => Number((j as { result?: string }).result), () => NaN), () => undefined);
if (answering !== undefined && !Number.isInteger(answering)) fail(new Error(`port ${CHAIN_PORT} is in use by something that is not a chain node. Stop it or set CHAIN_PORT to a free port.`));
if (answering !== undefined) {
  const [height, deploys] = await Promise.all([publicClient.getBlockNumber(), publicClient.getTransactionCount({ address: deployer.address })]);
  if (answering !== chain.id) fail(new Error(`port ${CHAIN_PORT} already answers as chain ${answering}, not the local demo chain ${chain.id}. Stop it or set CHAIN_PORT to a free port.`));
  if (height > 0n || deploys > 0) fail(new Error(`a chain with existing state (block ${height}) is already running on port ${CHAIN_PORT}. Stop it or set CHAIN_PORT to a free port; the demo only deploys onto a fresh chain.`));
  console.log(`using the empty local chain already running on port ${CHAIN_PORT}`);
} else {
  anvil = spawn(anvilPath, ["--port", String(CHAIN_PORT), "--silent"], { stdio: "ignore" });
  let gone: string | undefined;
  anvil.on("error", (e) => { gone = `could not start anvil (${e.message}). Is Foundry installed? Set ANVIL to its path.`; });
  anvil.on("exit", (code) => { gone ??= `anvil exited with code ${code} before the demo was ready`; });
  for (let i = 0; ; i++) {
    if (gone) fail(new Error(gone));
    try { await publicClient.getBlockNumber(); break; } catch {
      if (i > 100) fail(new Error("anvil did not start"));
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  // From here on anvil only stops because this script does.
  anvil.removeAllListeners("exit");
  anvil.on("exit", (code) => fail(new Error(`the local chain stopped (code ${code})`)));
}
for (const a of [deployer, relayerAcct, privateKeyToAccount(devWalletKey), ...contacts.map((c) => c.account)]) {
  await testClient.setBalance({ address: a.address, value: parseEther("10") });
}

// Zama's local stand-in stack, captured once from a provisioned anvil (contracts/test/ProvisionAnvil.t.sol).
const fheState = JSON.parse(readFileSync(new URL("./fhe-local-state.json", import.meta.url), "utf8")) as Record<Address, { nonce: number; code?: Hex; storage?: Record<Hex, Hex> }>;
for (const [address, a] of Object.entries(fheState) as [Address, (typeof fheState)[Address]][]) {
  if (a.code) await testClient.setCode({ address, bytecode: a.code });
  for (const [slot, value] of Object.entries(a.storage ?? {}) as [Hex, Hex][]) await testClient.setStorageAt({ address, index: slot, value });
  await testClient.setNonce({ address, nonce: a.nonce });
}
// The stand-in contracts call Foundry's test-only address to pause gas metering. On a plain
// node nothing lives there and the call reverts, so put a do-nothing contract at it.
await testClient.setCode({ address: "0x7109709ECfa91a80626fF3989D68f67F5b1DD12D", bytecode: "0x00" });

async function deploy(name: string, args: unknown[] = []) {
  const a = artifact(name);
  return (await mined(await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object, args }))).contractAddress!;
}
const announcer = await deploy("Announcer");
const factory = await deploy("StealthAccountFactory");
const registry = await deploy("MetaRegistry");
await testClient.setCode({ address: PRECOMPILE, bytecode: (await publicClient.getCode({ address: await deploy("MockMLDSA") }))! });
for (const c of contacts) {
  await mined(await wallet(c.account).writeContract({ address: registry, abi: registryAbi, functionName: "register", args: [toHex(c.keys.metaAddress)] }));
}

// A play dollar, its encrypted wrapper, and the router that sends it with decoys.
const UNIT = 10n ** 6n;
const usd = await deploy("StockToken", ["Test Dollar", "tUSD"]);
const privateUsd = await deploy("ConfidentialWrapper", [usd, "Private Test Dollar", "pUSD"]);
const router = await deploy("SendRouter", [announcer]);
const FOREVER = 2 ** 48 - 1;
await mined(await wallet(deployer).writeContract({ address: usd, abi: erc20Abi, functionName: "mint", args: [privateKeyToAccount(devWalletKey).address, 5_000n * UNIT] }));
for (const c of contacts) {
  const w = wallet(c.account);
  await mined(await w.writeContract({ address: usd, abi: erc20Abi, functionName: "mint", args: [c.account.address, 50_000n * UNIT] }));
  await mined(await w.writeContract({ address: usd, abi: erc20Abi, functionName: "approve", args: [privateUsd, 50_000n * UNIT] }));
  await mined(await w.writeContract({ address: privateUsd, abi: wrapperAbi, functionName: "wrap", args: [c.account.address, 50_000n * UNIT] }));
  await mined(await w.writeContract({ address: privateUsd, abi: wrapperAbi, functionName: "setOperator", args: [router, FOREVER] }));
}
const STIPEND = parseEther("0.02");

// Agent allowances: Mara funds a private budget for each demo agent, and the agents publish
// receiving keys of their own so they can pay each other.
const allowance = await deploy("AgentAllowance", [privateUsd, announcer]);
const encrypt = (x: Parameters<typeof encryptAmounts>[1]) => encryptAmounts(publicClient, x);
const read = (handle: Hex) => readLocal(publicClient, handle);
for (const a of agents) {
  a.id = (await createAllowance(wallet(contacts[0]!.account), publicClient, { allowance, token: privateUsd, encrypt, agent: a.account.address, funds: a.funds * UNIT, dailyLimit: a.dailyLimit * UNIT, gas: parseEther("1") })).id;
  await mined(await wallet(a.account).writeContract({ address: registry, abi: registryAbi, functionName: "register", args: [toHex(a.keys.metaAddress)] }));
}
// A little history: the research agent buys data from the price feed agent. The third payment
// would take the day's spending past the limit of 100, so it goes out carrying zeros.
const [research, priceFeed] = [agents[0]!, agents[1]!];
for (const [amount, purpose] of [[12_500_000n, "Market data, 40 calls"], [30n * UNIT, "Historical prices, one month"], [80n * UNIT, "Full order book archive"]] as const) {
  await agentPay(wallet(research.account), publicClient, {
    allowance, id: research.id, encrypt, read, factory, accountCreationCode: creationCode,
    recipient: priceFeed.keys.metaAddress, amount, decoys: contacts.map((c) => c.keys.metaAddress), stipendEach: STIPEND,
    noteKey: research.noteKey, note: { to: priceFeed.name, purpose },
  });
}

/** Stand-in for the chain's own signature check: verify for real, then teach the mock. */
async function oracle(body: { calls: { to: Address; value: bigint; data: Hex }[]; deadline: bigint; fee: bigint; publicKey: Hex; signature: Hex }) {
  const account = stealthAddress(factory, creationCode, hexToBytes(body.publicKey));
  const deployed = await publicClient.getCode({ address: account });
  const nonce = deployed ? await publicClient.readContract({ address: account, abi: accountAbi, functionName: "nonce" }) : 0n;
  const hash = executeHash(chain.id, account, nonce, body.deadline, body.fee, body.calls);
  if (!verify(hexToBytes(body.signature), hexToBytes(hash), hexToBytes(body.publicKey))) return;
  await mined(await wallet(deployer).writeContract({ address: PRECOMPILE, abi: parseAbi(["function allow(bytes32)"]), functionName: "allow", args: [keccak256(concat([body.publicKey, hash, body.signature]))] }));
}

// The same relayer the real network gets, limits and all, with the stand-in check run just
// before each action is simulated. One browser on one machine makes every request from the
// same address, so the per-caller limit is set well above what clicking around can reach.
const relayer = createRelayer({
  publicClient, walletClient: wallet(relayerAcct), account: relayerAcct, chain, factory, accountCreationCode: creationCode,
  allowedOrigins: ORIGINS, rateLimit: { perIp: 600 },
  prepare: (req) => oracle(req).catch(() => {}),
});

// Welcome payment: when someone new registers, Mara pays them, so the inbox has something in it.
const mara = contacts[0]!;
const welcomed = new Set<string>([...contacts, ...agents].map((c) => c.account.address.toLowerCase()));
publicClient.watchContractEvent({
  address: registry, abi: registryAbi, eventName: "Registered", pollingInterval: 500,
  onLogs: async (logs) => {
    for (const log of logs) {
      const owner = log.args.owner!.toLowerCase();
      if (welcomed.has(owner)) continue;
      welcomed.add(owner);
      try {
      // 250 private dollars to the newcomer, hidden among three zero-value decoys.
      const send = await buildSend({
        encrypt, router, factory, accountCreationCode: creationCode, sender: mara.account.address,
        recipient: hexToBytes(log.args.metaAddress!), amount: 250n * UNIT,
        decoys: [contacts[1]!, contacts[2]!, contacts[1]!].map((c) => c.keys.metaAddress),
      });
      await mined(await wallet(mara.account).writeContract({ address: router, abi: routerAbi, functionName: "send", args: [privateUsd, send.outputs, send.inputProof, STIPEND], value: STIPEND * BigInt(send.outputs.length) }));
      } catch (e) {
        // A receiving key that cannot be paid to must not take the demo down.
        console.error("welcome payment skipped:", e instanceof Error ? e.message : e);
      }
    }
  },
});

// Written only once the relayer is listening: the file appearing is how the app and the tests
// know the demo is ready, and a demo that failed to start must not leave one behind.
const deployment = {
  network: "Local demo chain", chainId: chain.id, rpcUrl: rpc, relayerUrl: `http://127.0.0.1:${RELAY_PORT}`,
  announcer, factory, registry, accountCreationCode: creationCode, startBlock: 0,
  usd, privateUsd, router, fheMode: "local-stand-in", devWalletKey,
  contacts: contacts.map((c) => ({ name: c.name, address: c.account.address })),
  // Throwaway local-chain keys, like devWalletKey: the app signs as the demo agents and as their owner.
  allowance,
  agents: agents.map((a) => ({ name: a.name, id: a.id.toString(), address: a.account.address, key: a.key, seedHex: a.seedHex, noteKey: a.noteKey, owner: "Mara" })),
  ownerKeys: { Mara: key("Mara") },
};
relayer.server.listen(RELAY_PORT, HOST, () => {
  writeFileSync(OUT_FILE, JSON.stringify(deployment, null, 2));
  console.log(`local demo ready: chain ${rpc}, relayer http://${HOST}:${RELAY_PORT}`);
});
