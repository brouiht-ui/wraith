// Agent wallets: budgets an owner gives an AI agent, read from and written to the
// AgentAllowance contract. The owner here is the main wallet. For agents created in this
// browser the agent's own keys are kept in localStorage too, so the page can stand in for the
// agent ("make a payment") and hand its config to the tool server.
import { createWalletClient, hexToBytes, keccak256, parseEther, toHex, type Address, type Hex, type WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registryAbi } from "../../sdk/src/account.ts";
import { agentPay, allowanceAbi, allowanceActivity, createAllowance, fundAllowance, listAllowances, newNoteKey, readAllowance, setDailyLimit, setPaused, withdrawAllowance, type AllowancePayment, type AllowanceState } from "../../sdk/src/agent.ts";
import { generateRecipient, usableMetaAddress } from "../../sdk/src/stealth.ts";
import { t } from "./i18n.tsx";
import { OUTPUTS, bnb, cfg, chain, directory, encrypt, live, lookupMeta, mined, publicClient, read, rpc, stipendPerOutput, walletAddress, walletClient, walletState } from "./lib.ts";

/** `id` is the allowance the key belongs to, once the chain has confirmed it. */
type Keys = { name: string; key: Hex; seedHex: Hex; noteKey?: Hex; id?: string };
type Seeded = Keys & { id: string; address: Address; owner: string };
const extra = cfg as typeof cfg & { allowance?: Address; agents?: Seeded[] };

/** False when the running chain predates agent wallets (restart the demo chain). */
export const agentsAvailable = !!extra.allowance;
const allowance = extra.allowance as Address;
const DAY = 86_400n;
/** BNB handed to a new agent so it can pay network fees and stipends. */
export const AGENT_GAS = parseEther(live ? "0.001" : "0.5");
/** The largest amount an encrypted 64-bit balance can hold. */
export const MAX_AMOUNT = 2n ** 64n - 1n;
// What a four-output payment is assumed to burn when the node cannot estimate it. Deliberately high.
const PAY_GAS_FALLBACK = 3_000_000n;
// The limit the last real payment was sent with. Better than the fallback once one has gone out.
let payGasSeen: bigint | undefined;

const lower = (a: string) => a.toLowerCase();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ZERO_HASH = /^0x0+$/;

/** True when a wallet error, or anything it wraps, carries this provider code (4001: the user said no). */
function hasCode(e: unknown, code: number): boolean {
  let x = e as { code?: number; cause?: unknown } | undefined;
  for (let depth = 0; x && depth < 8; depth++) {
    if (x.code === code) return true;
    x = x.cause as typeof x;
  }
  return false;
}
/** True when the chain itself refused the call, as opposed to a node or network hiccup. */
function reverted(e: unknown): boolean {
  let x = e as { name?: string; cause?: unknown } | undefined;
  for (let depth = 0; x && depth < 8; depth++) {
    if (/Revert/i.test(x.name ?? "")) return true;
    x = x.cause as typeof x;
  }
  return false;
}

// ---------------------------------------------------------------- keys kept in this browser

// Keys of agents created or restored here, by agent address. Tied to this deployment so a restarted chain starts clean.
const STORE = `wraith.agents.v1.${allowance}`;
function loadStore(): Record<string, Keys> {
  const raw = localStorage.getItem(STORE);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, Keys> | null;
    if (parsed && typeof parsed === "object") return parsed;
  } catch { /* fall through */ }
  // Unreadable. Set it aside rather than write over it: it may still hold keys someone can recover by hand.
  try { localStorage.setItem(`${STORE}.damaged.${Date.now()}`, raw); localStorage.removeItem(STORE); } catch { /* nothing more to do */ }
  return {};
}
function saveKeys(address: Address, k: Keys) {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...loadStore(), [lower(address)]: k }));
  } catch {
    throw new Error(t("This browser would not save the agent's key, so nothing was done. Leave private browsing or free up storage for this site, then try again."));
  }
}
function dropKeys(address: Address) {
  const { [lower(address)]: _gone, ...rest } = loadStore();
  try { localStorage.setItem(STORE, JSON.stringify(rest)); } catch { /* it stays; harmless */ }
}

const keysOf = (agent: Address): Keys | undefined =>
  loadStore()[lower(agent)] ?? extra.agents?.find((a) => lower(a.address) === lower(agent));

// Deriving a receiving key from its seed is slow enough to be worth doing once per seed.
const metas = new Map<Hex, Uint8Array>();
function metaOf(seedHex: Hex): Uint8Array {
  let meta = metas.get(seedHex);
  if (!meta) metas.set(seedHex, (meta = generateRecipient(hexToBytes(seedHex)).metaAddress));
  return meta;
}

// ---------------------------------------------------------------- reading

export type Agent = AllowanceState & {
  /** The name given here, or "" when this browser never learned one. Show it with agentName(). */
  name: string;
  /** Owned by the main wallet, so owner actions are available. */
  mine: boolean;
  ownerName: string;
  /** This browser holds the agent's keys. */
  hasKeys: boolean;
  /** The agent has a receiving key in the registry, so it can be paid by address. */
  published: boolean;
  /** This browser holds the keys and the registry does not show their receiving key: creation stopped half way. */
  needsSetup: boolean;
  spentToday: bigint;
  /** The most one payment can be right now. */
  leftToday: bigint;
  /** BNB the agent holds for fees. */
  gas: bigint;
  /** What one more payment is expected to cost the agent in BNB, when that could be worked out. */
  payCost?: bigint;
  /** The agent cannot afford one more payment. */
  lowGas: boolean;
  activity: AllowancePayment[];
};

/** The agent's name in the current language. Translated when shown, so a language switch takes effect at once. */
export const agentName = (a: Pick<Agent, "name" | "id">) => a.name || t("Agent {0}", a.id.toString());

// A key that is published stays published, so only agents still missing one are asked about again.
const publishedHash = new Map<string, Hex>();
async function registryHash(agent: Address): Promise<Hex> {
  const known = publishedHash.get(lower(agent));
  if (known) return known;
  const stored = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [agent] });
  if (!ZERO_HASH.test(stored)) publishedHash.set(lower(agent), stored);
  return stored;
}

// Reading the payment history costs one block lookup and two decryptions per payment. The list
// only ever grows, so it is read again only when the chain shows a payment this page has not seen.
const activityCache = new Map<string, { mark: string; rows: AllowancePayment[] }>();
async function activityOf(id: bigint, reader: Address, noteKey?: Hex): Promise<AllowancePayment[]> {
  const fromBlock = BigInt(cfg.startBlock);
  const logs = await publicClient.getContractEvents({ address: allowance, abi: allowanceAbi, eventName: "Paid", args: { id }, fromBlock, strict: true });
  const mark = [lower(reader), noteKey ?? "", logs.length, logs[logs.length - 1]?.transactionHash ?? ""].join(":");
  const hit = activityCache.get(id.toString());
  if (hit?.mark === mark) return hit.rows;
  const rows = await allowanceActivity(publicClient, { allowance, id, read, noteKey, fromBlock });
  // Only keep it if it matches what was counted; a payment landing in between is picked up next time.
  if (rows.length === logs.length) activityCache.set(id.toString(), { mark, rows });
  return rows;
}

/** The price the agent's next transaction will be allowed to pay per unit of gas. */
async function feePerGas(): Promise<bigint> {
  const fees = (await publicClient.estimateFeesPerGas().catch(() => undefined)) as { maxFeePerGas?: bigint; gasPrice?: bigint } | undefined;
  return fees?.maxFeePerGas ?? fees?.gasPrice ?? publicClient.getGasPrice();
}

/** BNB one payment is expected to cost the agent: the network fee plus a stipend for each output. */
export async function paymentCost(): Promise<bigint> {
  const [fee, stipendEach] = await Promise.all([feePerGas(), stipendPerOutput()]);
  return fee * (payGasSeen ?? PAY_GAS_FALLBACK) + stipendEach * BigInt(OUTPUTS);
}

type Seen = { owner: Address; now: bigint; payCost?: bigint };

async function view(id: bigint, ownerName: string, seen: Seen): Promise<Agent> {
  const state = await readAllowance(publicClient, { allowance, id, read });
  const keys = keysOf(state.agent);
  const [activity, gas, stored] = await Promise.all([
    activityOf(id, seen.owner, keys?.noteKey),
    publicClient.getBalance({ address: state.agent }),
    registryHash(state.agent),
  ]);
  // The contract only resets "spent" on the next payment; a day with none still shows yesterday's.
  const spentToday = seen.now >= state.periodStart + DAY ? 0n : state.spent;
  const room = state.dailyLimit > spentToday ? state.dailyLimit - spentToday : 0n;
  const mine = lower(state.owner) === lower(seen.owner);
  return {
    ...state, name: keys?.name ?? "", mine, ownerName, hasKeys: !!keys,
    published: !ZERO_HASH.test(stored),
    needsSetup: !!keys && stored !== keccak256(metaOf(keys.seedHex)),
    spentToday, leftToday: room < state.balance ? room : state.balance,
    gas, payCost: seen.payCost, lowGas: seen.payCost !== undefined && gas < seen.payCost, activity,
  };
}

export type Loaded = {
  mine: Agent[]; examples: Agent[];
  /** The amounts cannot be read until the wallet signs its read permit. */
  locked?: boolean;
  /** Agents of this wallet that could not be read this time and are missing from `mine`. */
  unreadable: number;
};

/** Agents the main wallet owns, then the examples the demo chain seeded. */
export async function loadAgents(): Promise<Loaded> {
  // On a public network the amounts can only be read after the wallet signs its read permit.
  if (live && !walletState().unlocked) return { mine: [], examples: [], locked: true, unreadable: 0 };
  // Fixed for the whole load, so an account switch half way cannot mix two wallets' answers.
  const owner = walletAddress;
  const [owned, block, payCost] = await Promise.all([
    listAllowances(publicClient, { allowance, owner, fromBlock: BigInt(cfg.startBlock) }),
    publicClient.getBlock(),
    paymentCost().catch(() => undefined),
  ]);
  const seen: Seen = { owner, now: block.timestamp, payCost };
  const [mine, examples] = await Promise.all([
    Promise.allSettled(owned.map((a) => view(a.id, "", seen))),
    Promise.allSettled((extra.agents ?? []).map((a) => view(BigInt(a.id), a.owner, seen))),
  ]);
  const loaded = (list: PromiseSettledResult<Agent>[]) => list.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  const ok = loaded(mine);
  // One agent failing to load should not hide the others. All of them failing is a real error (no Zama key, node down).
  const failed = mine.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
  if (failed && ok.length === 0) throw failed.reason;
  return { mine: ok.reverse(), examples: loaded(examples), unreadable: mine.length - ok.length };
}

// ---------------------------------------------------------------- owner actions

/**
 * Before the main wallet signs anything: it has to be connected and on this deployment's network.
 * A wallet that wandered to another network is asked to switch back, and to add the network if it
 * has never seen it.
 */
async function ownerReady() {
  if (!walletState().connected) throw new Error(t("Connect your wallet first."));
  if ((await walletClient.getChainId()) === cfg.chainId) return;
  const wrong = () => new Error(t("Switch your wallet to {0} to continue.", cfg.network));
  try {
    await walletClient.switchChain({ id: cfg.chainId });
  } catch (e) {
    if (hasCode(e, 4001)) throw wrong();
    try { await walletClient.addChain({ chain }); } catch { throw wrong(); }
  }
  if ((await walletClient.getChainId()) !== cfg.chainId) throw wrong();
}

const agentWallet = (key: Hex) => createWalletClient({ chain, transport: rpc, account: privateKeyToAccount(key) });

/**
 * Publish the agent's receiving key, signed by the agent itself, unless the registry already has it.
 * Tried a few times: right after the allowance is opened, the node that answers may not have seen
 * the block that gave the agent its fee money yet.
 */
async function publishKey(address: Address, keys: Keys) {
  const meta = metaOf(keys.seedHex);
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(live ? 3000 : 400);
    try {
      const stored = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [address] });
      if (stored !== keccak256(meta)) {
        if ((await publicClient.getBalance({ address })) === 0n) throw new Error(t("The agent has no BNB to pay the network fee. Add BNB to it, then finish setup."));
        await mined(await agentWallet(keys.key).writeContract({ address: cfg.registry, abi: registryAbi, functionName: "register", args: [toHex(meta)] }));
      }
      publishedHash.delete(lower(address));
      return;
    } catch (e) {
      last = e;
      if (reverted(e)) break;
    }
  }
  throw last;
}

/**
 * Open an allowance for a brand-new agent. Its signing key, receiving seed and note key are
 * made here and stay in this browser. Funding moves private dollars out of the main wallet;
 * the amount is encrypted, but the fact that this wallet opened an allowance is public.
 *
 * Two transactions: the owner opens and funds the allowance, then the agent publishes its
 * receiving key. If only the second fails, the agent exists and holds money, so this still
 * returns, with `setupError`; finishSetup() retries that step alone.
 */
export async function createAgent(input: { name: string; funds: bigint; dailyLimit: bigint }, step: (note: string) => void): Promise<{ id: bigint; setupError?: unknown }> {
  await ownerReady();
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const keys: Keys = { name: input.name, key, seedHex: toHex(crypto.getRandomValues(new Uint8Array(32))), noteKey: newNoteKey() };
  // Saved before any money moves. If the page dies from here on, the agent is found again by its address.
  saveKeys(account.address, keys);

  step(t("Opening the allowance and funding it…"));
  let id: bigint;
  try {
    ({ id } = await createAllowance(walletClient, publicClient, { allowance, token: cfg.privateUsd, encrypt, agent: account.address, funds: input.funds, dailyLimit: input.dailyLimit, gas: AGENT_GAS }));
  } catch (e) {
    // Turned down in the wallet: nothing was sent, so this key will never be used. After any other
    // failure the transaction may still be mined, so the key is kept.
    if (hasCode(e, 4001)) dropKeys(account.address);
    throw e;
  }
  saveKeys(account.address, { ...keys, id: id.toString() });

  // So other agents and people can pay it by address.
  step(t("Publishing the agent's receiving key…"));
  try { await publishKey(account.address, keys); } catch (setupError) { return { id, setupError }; }
  return { id };
}

/** Retry the one step of creation that can be left undone: publishing the agent's receiving key. */
export async function finishSetup(agent: Agent) {
  const keys = keysOf(agent.agent);
  if (!keys) throw new Error(t("This browser does not hold that agent's key."));
  await publishKey(agent.agent, keys);
}

export async function fundAgent(id: bigint, amount: bigint) {
  await ownerReady();
  return fundAllowance(walletClient, publicClient, { allowance, token: cfg.privateUsd, encrypt, id, amount });
}
export async function changeLimit(id: bigint, dailyLimit: bigint) {
  await ownerReady();
  return setDailyLimit(walletClient, publicClient, { allowance, encrypt, id, dailyLimit });
}
export async function pauseAgent(id: bigint, paused: boolean) {
  await ownerReady();
  return setPaused(walletClient, publicClient, { allowance, id, paused });
}
export async function withdrawAgent(id: bigint) {
  await ownerReady();
  return withdrawAllowance(walletClient, publicClient, { allowance, id });
}
/** Send BNB from the main wallet to the agent, so it can keep paying fees and stipends. Public. */
export async function topUpAgent(agent: Address, amount: bigint) {
  await ownerReady();
  await mined(await walletClient.sendTransaction({ to: agent, value: amount }));
}

// ---------------------------------------------------------------- paying as the agent

/** Who an agent can pay by name: the demo contacts and every other agent with a published key. */
export function payees(self: Agent, all: Agent[]): { name: string; address: Address }[] {
  const listed = new Set([lower(self.agent)]);
  const out: { name: string; address: Address }[] = [];
  const add = (name: string, address: Address) => { if (!listed.has(lower(address))) { listed.add(lower(address)); out.push({ name, address }); } };
  for (const a of all) if (a.published) add(agentName(a), a.agent);
  for (const c of cfg.contacts) add(c.name, c.address);
  if (live && walletState().connected) add(t("Your wallet"), walletAddress);
  return out;
}

/**
 * Receiving keys for the decoy outputs. Different people where there are enough of them, never the
 * payee, and the agent's own key only as a last resort before repeating.
 */
function pickDecoys(dir: Map<string, Uint8Array>, payee: Address, self: Address, payeeMeta: Uint8Array): Uint8Array[] {
  const taken = new Set([toHex(payeeMeta)]);
  const others: Uint8Array[] = [];
  let own: Uint8Array | undefined;
  for (const [owner, meta] of dir) {
    if (owner === lower(payee) || !usableMetaAddress(meta) || taken.has(toHex(meta))) continue;
    taken.add(toHex(meta));
    if (owner === lower(self)) own = meta; else others.push(meta);
  }
  for (let i = others.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1);
    [others[i], others[j]] = [others[j]!, others[i]!];
  }
  const pool = own ? [...others, own] : others;
  if (pool.length === 0) {
    if (!live) throw new Error(t("There is nobody else registered to act as cover yet."));
    // With nobody else registered the decoys go to the payee too: the amounts stay hidden, the payee is less so.
    pool.push(payeeMeta);
  }
  return Array.from({ length: OUTPUTS - 1 }, (_, i) => pool[i % pool.length]!);
}

/**
 * The agent's wallet, with one check added just before the payment is signed: can the agent
 * afford it? The SDK builds and encrypts the payment, so this is the only place the finished
 * call can be priced without encrypting everything twice.
 */
function carefulWallet(key: Hex): WalletClient {
  const wallet = agentWallet(key);
  const writeContract = async (request: { value?: bigint }) => {
    const value = request.value ?? 0n;
    const [balance, fee] = await Promise.all([publicClient.getBalance({ address: wallet.account.address }), feePerGas()]);
    // Checked first: a node will not even estimate a call whose sender cannot cover the value sent with it.
    if (balance < value) throw new Error(t("The agent holds {0} BNB, less than the {1} BNB of stipends this payment hands out. Add BNB to the agent, then try again.", bnb(balance), bnb(value)));
    let gas: bigint;
    try {
      // A fifth on top, because the amount of work an encrypted transfer does can shift between estimate and mining.
      gas = ((await publicClient.estimateContractGas({ ...request, account: wallet.account } as never)) * 12n) / 10n;
    } catch (e) {
      // A paused agent, a bad output and the like: the payment itself would fail. Say so now, before any fee is spent.
      if (reverted(e)) throw e;
      gas = PAY_GAS_FALLBACK;
    }
    const need = value + gas * fee;
    if (balance < need) throw new Error(t("The agent holds {0} BNB but this payment needs about {1} BNB for the network fee and stipends. Add BNB to the agent, then try again.", bnb(balance), bnb(need)));
    payGasSeen = gas;
    return wallet.writeContract({ ...request, gas } as never);
  };
  return { ...wallet, writeContract } as unknown as WalletClient;
}

/**
 * Stand in for the agent and make one payment with its key: one real output and three decoys.
 * A payment over the daily limit or the balance goes through as zeros; `blocked` says so.
 */
export async function payAsAgent(agent: Agent, to: { name: string; address: Address }, amount: bigint, purpose: string) {
  const keys = keysOf(agent.agent);
  if (!keys) throw new Error(t("This browser does not hold that agent's key."));
  const dir = await directory();
  const recipient = await lookupMeta(to.address, dir);
  const decoys = pickDecoys(dir, to.address, agent.agent, recipient);
  const stipendEach = await stipendPerOutput();
  return agentPay(carefulWallet(keys.key), publicClient, {
    allowance, id: agent.id, encrypt, read, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode,
    recipient, amount, decoys, stipendEach,
    // A note can only be sealed with the note key; a restored agent may not have one.
    ...(keys.noteKey ? { noteKey: keys.noteKey, note: { to: to.name, purpose } } : {}),
  });
}

// ---------------------------------------------------------------- key files

/** The file the agent tool server reads (see agent/README.md). It contains the agent's keys. */
export function toolServerConfig(agent: Agent, all: Agent[]): string | undefined {
  const keys = keysOf(agent.agent);
  if (!keys) return undefined;
  return JSON.stringify({
    rpcUrl: cfg.rpcUrl, chainId: cfg.chainId, allowance, allowanceId: agent.id.toString(),
    agentKey: keys.key, seedHex: keys.seedHex, noteKey: keys.noteKey,
    factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, announcer: cfg.announcer, registry: cfg.registry,
    token: cfg.privateUsd, startBlock: cfg.startBlock,
    names: Object.fromEntries(payees(agent, all).map((p) => [p.name, p.address])),
  }, null, 2);
}

const BACKUP_KIND = "wraith-agent-key";

/**
 * Everything this browser knows about the agent, as a file the owner can keep. Whoever holds it
 * can sign as the agent, so it is as sensitive as the budget is large.
 */
export function agentBackup(agent: Agent): { file: string; text: string } | undefined {
  const keys = keysOf(agent.agent);
  if (!keys) return undefined;
  const text = JSON.stringify({
    kind: BACKUP_KIND, version: 1, network: cfg.network, chainId: cfg.chainId, allowance,
    allowanceId: agent.id.toString(), address: agent.agent, name: keys.name,
    agentKey: keys.key, seedHex: keys.seedHex, noteKey: keys.noteKey,
  }, null, 2);
  return { file: `wraith-agent-${agent.id}-${agent.agent.slice(2, 10).toLowerCase()}.key.json`, text };
}

/**
 * Put an agent's keys back into this browser from a backup file (or a tool server config, which
 * carries the same three secrets). Returns the address the key signs with.
 */
export function restoreAgent(text: string): { address: Address; name: string } {
  const notAKeyFile = () => new Error(t("That file is not an agent key file."));
  const secret = (v: unknown): v is Hex => typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
  let file: Record<string, unknown>;
  try { file = JSON.parse(text) as Record<string, unknown>; } catch { throw notAKeyFile(); }
  if (!file || typeof file !== "object" || !secret(file.agentKey) || !secret(file.seedHex)) throw notAKeyFile();
  const elsewhere = (file.chainId !== undefined && Number(file.chainId) !== cfg.chainId)
    || (typeof file.allowance === "string" && lower(file.allowance) !== lower(allowance));
  if (elsewhere) throw new Error(t("That key file belongs to a different network or deployment, not {0}.", cfg.network));

  let address: Address;
  try { address = privateKeyToAccount(file.agentKey).address; } catch { throw notAKeyFile(); }
  if (typeof file.address === "string" && lower(file.address) !== lower(address)) throw notAKeyFile();

  const name = typeof file.name === "string" ? file.name.trim().slice(0, 40) : "";
  const held = loadStore()[lower(address)];
  // Keys already here were made here, so they win; the file only fills in what is missing.
  const keys: Keys = held
    ? { ...held, name: held.name || name, noteKey: held.noteKey ?? (secret(file.noteKey) ? file.noteKey : undefined) }
    : { name, key: file.agentKey, seedHex: file.seedHex, noteKey: secret(file.noteKey) ? file.noteKey : undefined, id: typeof file.allowanceId === "string" ? file.allowanceId : undefined };
  saveKeys(address, keys);
  return { address, name: keys.name };
}
