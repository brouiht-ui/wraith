// A private wallet for an AI agent, as plain functions. No MCP in here; see server.ts for that.
//
// The agent spends from an allowance its owner funded (contracts/src/AgentAllowance.sol) and
// receives into its own one-time accounts. Nothing in this file returns or logs the agent's
// signing key, its receiving seed or its note key.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, formatUnits, getAbiItem, getAddress, hexToBytes, http, isAddress, isHex, keccak256, parseEther, parseUnits, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { registryAbi } from "../../sdk/src/account.ts";
import { agentPay, allowanceActivity, readAllowance } from "../../sdk/src/agent.ts";
import { encryptAmounts, hasLocalFhe, readLocal } from "../../sdk/src/fhe-local.ts";
import { scan } from "../../sdk/src/scanner.ts";
import { generateRecipient, usableMetaAddress } from "../../sdk/src/stealth.ts";
import { wrapperAbi } from "../../sdk/src/token.ts";

export type WalletConfig = {
  rpcUrl: string;
  chainId: number;
  /** The AgentAllowance contract and this agent's allowance in it. */
  allowance: Address;
  allowanceId: string | number;
  /** Secret: the key the agent signs payments with. */
  agentKey: Hex;
  /** Secret: 32 bytes the agent's receiving keys are derived from. */
  seedHex: Hex;
  /** Secret, optional: encrypts the "who and why" note the owner reads. */
  noteKey?: Hex;
  factory: Address;
  accountCreationCode: Hex;
  announcer: Address;
  registry: Address;
  /** The private dollar token. */
  token: Address;
  startBlock?: number;
  /** People and agents this agent can pay by name. */
  names?: Record<string, Address>;
  /** Optional: BNB (in wei) attached to every output so its owner can pay a relayer. Default 0.02 BNB. */
  stipendWei?: string;
};

const DECIMALS = 6;
const DECOYS = 3;
const DEFAULT_STIPEND = parseEther("0.02");
const DAY = 86_400n;
const MAX_UINT64 = 2n ** 64n - 1n;

const dollars = (units: bigint) => formatUnits(units, DECIMALS);

/** "12.50" → 12500000. Plain decimal dollars only, at most six decimal places, more than zero. */
export function parseDollars(text: string): bigint {
  const t = String(text).trim().replace(/^\$/, "");
  if (!/^\d+(\.\d{1,6})?$/.test(t)) throw new Error(`"${text}" is not a dollar amount. Write it like 12.50 (digits, at most six decimal places).`);
  const units = parseUnits(t, DECIMALS);
  if (units === 0n) throw new Error("The amount must be more than zero.");
  if (units > MAX_UINT64) throw new Error("That amount is too large.");
  return units;
}

// ------------------------------------------------------------------ config

function check(c: Record<string, unknown>, where: string): WalletConfig {
  const need = (k: string, ok: (v: unknown) => boolean, what: string) => {
    if (!ok(c[k])) throw new Error(`Wallet config ${where}: "${k}" must be ${what}.`);
  };
  const address = (v: unknown) => typeof v === "string" && isAddress(v);
  const hex = (v: unknown) => typeof v === "string" && isHex(v);
  need("rpcUrl", (v) => typeof v === "string" && /^https?:\/\//.test(v), "an http(s) URL");
  need("chainId", (v) => Number.isInteger(v), "a whole number");
  for (const k of ["allowance", "factory", "announcer", "registry", "token"]) need(k, address, "an address");
  need("allowanceId", (v) => /^\d+$/.test(String(v)), "a whole number");
  need("agentKey", (v) => hex(v) && (v as string).length === 66, "a 32-byte hex key");
  need("seedHex", (v) => hex(v) && (v as string).length === 66, "32 bytes of hex");
  need("accountCreationCode", hex, "hex bytecode");
  if (c.noteKey !== undefined) need("noteKey", hex, "hex");
  if (c.stipendWei !== undefined) need("stipendWei", (v) => /^\d+$/.test(String(v)), "a whole number of wei");
  if (c.names !== undefined) {
    if (typeof c.names !== "object" || c.names === null) throw new Error(`Wallet config ${where}: "names" must be an object of name → address.`);
    for (const [name, a] of Object.entries(c.names)) if (!address(a)) throw new Error(`Wallet config ${where}: the address for "${name}" is not valid.`);
  }
  return c as unknown as WalletConfig;
}

let cached: { path: string; cfg: WalletConfig } | undefined;

/** Read the wallet config named by the AGENT_WALLET_CONFIG environment variable. */
export function loadConfig(): WalletConfig {
  const path = process.env.AGENT_WALLET_CONFIG;
  if (!path) throw new Error("No wallet is configured: set the AGENT_WALLET_CONFIG environment variable to the path of the wallet config file.");
  if (cached?.path === path) return cached.cfg;
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { throw new Error(`Could not read the wallet config file at ${path}.`); }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`The wallet config file at ${path} is not valid JSON.`); }
  if (typeof parsed !== "object" || parsed === null) throw new Error(`The wallet config file at ${path} must hold a JSON object.`);
  const cfg = check(parsed as Record<string, unknown>, `at ${path}`);
  cached = { path, cfg };
  return cfg;
}

// ----------------------------------------------------------------- context

type Ctx = { cfg: WalletConfig; client: PublicClient; wallet: WalletClient; agent: Address; id: bigint; read: (h: Hex) => Promise<bigint>; startBlock: bigint };
const contexts = new WeakMap<WalletConfig, Ctx>();

function context(cfg: WalletConfig): Ctx {
  let ctx = contexts.get(cfg);
  if (ctx) return ctx;
  const chain = defineChain({ id: cfg.chainId, name: "wraith", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
  const client = createPublicClient({ chain, transport: http(cfg.rpcUrl), cacheTime: 0, pollingInterval: 100 }) as PublicClient;
  const account = privateKeyToAccount(cfg.agentKey);
  const wallet = createWalletClient({ chain, transport: http(cfg.rpcUrl), account }) as WalletClient;
  ctx = { cfg, client, wallet, agent: account.address, id: BigInt(cfg.allowanceId), read: (h) => readLocal(client, h), startBlock: BigInt(cfg.startBlock ?? 0) };
  contexts.set(cfg, ctx);
  return ctx;
}

/** Amounts can only be built and read against Zama's local stand-in for now. Say so instead of failing oddly. */
async function requireLocal(ctx: Ctx) {
  let ok: boolean;
  try { ok = await hasLocalFhe(ctx.client); } catch { throw new Error(`Could not reach the chain at ${ctx.cfg.rpcUrl}. Is the local demo chain running?`); }
  if (!ok) throw new Error("This wallet only works on the local demo chain for now: the chain it is pointed at does not carry Zama's local stand-in.");
}

// ----------------------------------------------------------------- balance

export type Balance = { balance: string; dailyLimit: string; spentToday: string; leftToday: string; paused: boolean };

async function state(ctx: Ctx) {
  const [s, block] = await Promise.all([
    readAllowance(ctx.client, { allowance: ctx.cfg.allowance, id: ctx.id, read: ctx.read }),
    ctx.client.getBlock(),
  ]);
  // The contract starts a new spending day on the first payment after 24 hours; until then
  // the stored figure is yesterday's.
  const spent = block.timestamp >= s.periodStart + DAY ? 0n : s.spent;
  const underLimit = s.dailyLimit > spent ? s.dailyLimit - spent : 0n;
  const left = underLimit < s.balance ? underLimit : s.balance;
  return { ...s, spent, left };
}

/**
 * What the agent has to spend. `leftToday` is the most one payment can be right now: what
 * remains under today's limit, or the whole balance if that is smaller.
 */
export async function balance(cfg: WalletConfig = loadConfig()): Promise<Balance> {
  const ctx = context(cfg);
  await requireLocal(ctx);
  const s = await state(ctx);
  return { balance: dollars(s.balance), dailyLimit: dollars(s.dailyLimit), spentToday: dollars(s.spent), leftToday: dollars(s.left), paused: s.paused };
}

// --------------------------------------------------------------------- pay

/** Everyone's current receiving key, read from the registry's own history. */
async function directory(ctx: Ctx): Promise<Map<string, Hex>> {
  const logs = await ctx.client.getLogs({ address: ctx.cfg.registry, event: getAbiItem({ abi: registryAbi, name: "Registered" }), fromBlock: ctx.startBlock });
  const latest = new Map<string, Hex>();
  for (const l of logs) if (l.args.owner && l.args.metaAddress) latest.set(l.args.owner.toLowerCase(), l.args.metaAddress);
  return latest;
}

function resolve(cfg: WalletConfig, to: string): { address: Address; label: string } {
  const names = Object.entries(cfg.names ?? {});
  const wanted = String(to ?? "").trim();
  if (!wanted) throw new Error("Say who to pay: a name or an address.");
  if (isAddress(wanted, { strict: false })) {
    const address = getAddress(wanted);
    const known = names.find(([, a]) => a.toLowerCase() === address.toLowerCase());
    return { address, label: known ? known[0] : address };
  }
  const hit = names.find(([name]) => name.toLowerCase() === wanted.toLowerCase());
  if (!hit) throw new Error(`Nobody called "${wanted}" is known to this wallet. ${names.length ? "Known names: " + names.map(([n]) => n).join(", ") + "." : "No names are configured."} An address works too.`);
  return { address: getAddress(hit[1]), label: hit[0] };
}

export type PayResult = { status: "sent" | "blocked"; amount: string; txHash: Hex; reason?: string };

// One payment at a time: two at once from the same signing key would collide.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Pay `amount` dollars to a registered address or a configured name. The real payment is
 * hidden among three zero-value outputs to other registered users.
 *
 * A payment over the daily limit or the balance is not rejected by the contract; it goes
 * through carrying zero. That comes back here as status "blocked".
 */
export function pay(args: { to: string; amount: string; purpose: string }, cfg: WalletConfig = loadConfig()): Promise<PayResult> {
  const run = queue.then(() => payNow(args, cfg));
  queue = run.catch(() => {});
  return run;
}

async function payNow(args: { to: string; amount: string; purpose: string }, cfg: WalletConfig): Promise<PayResult> {
  const ctx = context(cfg);
  const amount = parseDollars(args.amount);
  const target = resolve(cfg, args.to);
  const purpose = String(args.purpose ?? "").trim();
  if (!purpose) throw new Error("Say what the payment is for. The owner reads this.");
  await requireLocal(ctx);

  const s = await readAllowance(ctx.client, { allowance: cfg.allowance, id: ctx.id, read: ctx.read });
  if (s.agent.toLowerCase() !== ctx.agent.toLowerCase()) throw new Error("This wallet's key is not the agent of the configured allowance.");
  if (s.paused) throw new Error("The owner has paused this wallet. Nothing was sent.");

  const stored = await ctx.client.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [target.address] });
  if (/^0x0+$/.test(stored)) throw new Error(`${target.label} has not published a receiving key, so they cannot be paid privately yet.`);
  const dir = await directory(ctx);
  const meta = dir.get(target.address.toLowerCase());
  if (!meta || keccak256(meta) !== stored) throw new Error(`Could not find ${target.label}'s receiving key in the chain history.`);
  const others = [...dir].filter(([owner]) => owner !== target.address.toLowerCase()).map(([, m]) => m).filter((m) => usableMetaAddress(hexToBytes(m)));
  if (others.length === 0) throw new Error("Nobody else is registered to act as cover yet. Nothing was sent.");
  const decoys = Array.from({ length: DECOYS }, () => hexToBytes(others[crypto.getRandomValues(new Uint32Array(1))[0]! % others.length]!));

  const stipendEach = cfg.stipendWei !== undefined ? BigInt(cfg.stipendWei) : DEFAULT_STIPEND;
  const gasMoney = await ctx.client.getBalance({ address: ctx.agent });
  if (gasMoney < stipendEach * BigInt(DECOYS + 1)) throw new Error("This wallet does not hold enough BNB to cover the network fee for a payment. Ask the owner to top it up. Nothing was sent.");

  const paid = await agentPay(ctx.wallet, ctx.client, {
    allowance: cfg.allowance, id: ctx.id, encrypt: (x) => encryptAmounts(ctx.client, x), read: ctx.read,
    factory: cfg.factory, accountCreationCode: cfg.accountCreationCode,
    recipient: hexToBytes(meta), amount, decoys, stipendEach,
    noteKey: cfg.noteKey, note: { to: target.label, purpose },
  });
  if (paid.blocked) {
    return {
      status: "blocked", amount: dollars(paid.requested), txHash: paid.txHash,
      reason: "Nothing was sent. The transaction went through carrying zero, which is what happens when a payment is more than what is left of today's limit or more than the balance. Check wallet_balance and try a smaller amount, or ask the owner.",
    };
  }
  return { status: "sent", amount: dollars(paid.sent), txHash: paid.txHash };
}

// ---------------------------------------------------------------- received

export type Received = { amount: string; block: number; txHash: Hex; account: Address };

/**
 * Payments made to this agent, found by scanning announcements with its own receiving keys.
 * `amount` is what the one-time account holds now, read from the token, not what the sender
 * claimed. Accounts holding nothing (cover outputs, or already spent) are left out.
 */
export async function received(cfg: WalletConfig = loadConfig()): Promise<Received[]> {
  const ctx = context(cfg);
  await requireLocal(ctx);
  const me = generateRecipient(hexToBytes(cfg.seedHex));
  const head = await ctx.client.getBlockNumber();
  const { found } = await scan(ctx.client, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: ctx.startBlock, toBlock: head });
  const out: Received[] = [];
  for (const f of found) {
    const handle = await ctx.client.readContract({ address: cfg.token, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [f.account] });
    const held = await ctx.read(handle);
    if (held === 0n) continue;
    out.push({ amount: dollars(held), block: Number(f.blockNumber), txHash: f.txHash, account: f.account });
  }
  return out;
}

// ----------------------------------------------------------------- history

export type HistoryEntry = { status: "sent" | "blocked"; requested: string; sent: string; to?: string; purpose?: string; time: string; block: number; txHash: Hex };

/** Every payment this agent has tried from its allowance, newest first. The owner sees the same list. */
export async function history(cfg: WalletConfig = loadConfig()): Promise<HistoryEntry[]> {
  const ctx = context(cfg);
  await requireLocal(ctx);
  const rows = await allowanceActivity(ctx.client, { allowance: cfg.allowance, id: ctx.id, read: ctx.read, noteKey: cfg.noteKey, fromBlock: ctx.startBlock });
  return rows.map((r) => ({
    status: r.blocked ? "blocked" as const : "sent" as const,
    requested: dollars(r.requested), sent: dollars(r.sent),
    to: r.note?.to, purpose: r.note?.purpose,
    time: new Date(Number(r.time) * 1000).toISOString(), block: Number(r.block), txHash: r.txHash,
  }));
}
