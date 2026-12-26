// A private wallet for an AI agent, as plain functions. No MCP in here; see server.ts for that.
//
// The agent spends from an allowance its owner funded (contracts/src/AgentAllowance.sol) and
// receives into its own one-time accounts. Nothing in this file returns or logs the agent's
// signing key, its receiving seed or its note key.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, formatEther, formatUnits, getAbiItem, getAddress, hexToBytes, http, isAddress, isHex, keccak256, parseEther, parseUnits, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { registryAbi } from "../../sdk/src/account.ts";
import { agentPay, allowanceAbi, allowanceActivity, NotEnoughBnbError, readAllowance, type AllowancePayment } from "../../sdk/src/agent.ts";
import { encryptAmounts, hasLocalFhe, readLocal } from "../../sdk/src/fhe-local.ts";
import { fetchRange, scan, type Found, type ScanCursor } from "../../sdk/src/scanner.ts";
import { pickDecoys } from "../../sdk/src/send.ts";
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
// History that was already read is kept in memory and only newer blocks are asked for. The
// last few blocks are read again each time, in case the chain replaced them since.
const REREAD = 12n;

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

type Ctx = {
  cfg: WalletConfig; client: PublicClient; wallet: WalletClient; agent: Address; id: bigint; read: (h: Hex) => Promise<bigint>; startBlock: bigint;
  /** What has been read from the chain so far. Lives as long as the process; nothing is written to disk. */
  directory: { next: bigint; latest: Map<string, Hex> };
  inbox: { cursor?: ScanCursor; found: Found[] };
  past: { next: bigint; rows: AllowancePayment[]; times: Map<bigint, bigint> };
  busy: Map<string, Promise<unknown>>;
};
const contexts = new WeakMap<WalletConfig, Ctx>();

function context(cfg: WalletConfig): Ctx {
  let ctx = contexts.get(cfg);
  if (ctx) return ctx;
  const chain = defineChain({ id: cfg.chainId, name: "wraith", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
  const client = createPublicClient({ chain, transport: http(cfg.rpcUrl), cacheTime: 0, pollingInterval: 100 }) as PublicClient;
  const account = privateKeyToAccount(cfg.agentKey);
  const wallet = createWalletClient({ chain, transport: http(cfg.rpcUrl), account }) as WalletClient;
  const startBlock = BigInt(cfg.startBlock ?? 0);
  ctx = {
    cfg, client, wallet, agent: account.address, id: BigInt(cfg.allowanceId), read: (h) => readLocal(client, h), startBlock,
    directory: { next: startBlock, latest: new Map() }, inbox: { found: [] }, past: { next: startBlock, rows: [], times: new Map() }, busy: new Map(),
  };
  contexts.set(cfg, ctx);
  return ctx;
}

/** Runs `fn` after any earlier call with the same name has finished, so two tools called at once do not both extend the same memory. */
function oneAtATime<T>(ctx: Ctx, name: string, fn: () => Promise<T>): Promise<T> {
  const run = (ctx.busy.get(name) ?? Promise.resolve()).then(fn, fn);
  ctx.busy.set(name, run.catch(() => {}));
  return run;
}

/** Where the next read starts: a little before where the last one ended, never before the start. */
const resumeFrom = (ctx: Ctx, next: bigint) => (next - REREAD > ctx.startBlock ? next - REREAD : ctx.startBlock);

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

/** Everyone's current receiving key, read from the registry's own history. Only blocks not seen before are fetched. */
function directory(ctx: Ctx): Promise<Map<string, Hex>> {
  return oneAtATime(ctx, "directory", async () => {
    const head = await ctx.client.getBlockNumber();
    const event = getAbiItem({ abi: registryAbi, name: "Registered" });
    const logs = await fetchRange((fromBlock, toBlock) => ctx.client.getLogs({ address: ctx.cfg.registry, event, fromBlock, toBlock }), { fromBlock: resumeFrom(ctx, ctx.directory.next), toBlock: head });
    // Oldest first, so a later registration replaces an earlier one. Reading a block twice changes nothing.
    for (const l of logs) if (l.args.owner && l.args.metaAddress) ctx.directory.latest.set(l.args.owner.toLowerCase(), l.args.metaAddress);
    ctx.directory.next = head + 1n;
    return new Map(ctx.directory.latest);
  });
}

/**
 * The allowance as far as this agent can see it. Who the agent is and whether it is paused are
 * public. The three amounts are encrypted; each is undefined if this wallet could not read it.
 */
async function budget(ctx: Ctx) {
  const [[owner, agent, paused, periodStart, balance, dailyLimit, spent], block] = await Promise.all([
    ctx.client.readContract({ address: ctx.cfg.allowance, abi: allowanceAbi, functionName: "allowances", args: [ctx.id] }),
    ctx.client.getBlock(),
  ]);
  if (/^0x0+$/.test(owner)) throw new Error(`There is no allowance ${ctx.id}.`);
  const tryRead = (h: Hex) => ctx.read(h).then((v): bigint | undefined => v, () => undefined);
  const [b, l, s] = await Promise.all([tryRead(balance), tryRead(dailyLimit), tryRead(spent)]);
  // Same rule as in `state`: after 24 hours the stored figure is yesterday's.
  return { agent, paused, balance: b, dailyLimit: l, spent: s === undefined ? undefined : block.timestamp >= periodStart + DAY ? 0n : s };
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

/** `txHash` is missing when a payment was refused here, before anything was sent or spent. */
export type PayResult = { status: "sent" | "blocked"; amount: string; txHash?: Hex; reason?: string };

export type PayOptions = {
  /**
   * Default true: a payment this wallet can already see is over the balance or today's limit
   * is refused here, for free. Set false to send it anyway; the contract then lets it through
   * carrying zero, which costs the network fee and the stipends but leaves the attempt in the
   * history the owner reads.
   */
  precheck?: boolean;
};

// One payment at a time: two at once from the same signing key would collide.
let queue: Promise<unknown> = Promise.resolve();

/**
 * Pay `amount` dollars to a registered address or a configured name. The real payment is
 * hidden among three zero-value outputs to other registered users.
 *
 * A payment over the daily limit or the balance is not rejected by the contract; it goes
 * through carrying zero, and still costs the network fee and a stipend per output. So the
 * budget is checked here first, and a payment that plainly cannot go through comes back as
 * status "blocked" without anything being sent. One that only the contract can tell is over
 * (the owner changed the limit a moment ago, say) still goes out and also comes back "blocked".
 */
export function pay(args: { to: string; amount: string; purpose: string }, cfg: WalletConfig = loadConfig(), opts: PayOptions = {}): Promise<PayResult> {
  const run = queue.then(() => payNow(args, cfg, opts));
  queue = run.catch(() => {});
  return run;
}

async function payNow(args: { to: string; amount: string; purpose: string }, cfg: WalletConfig, opts: PayOptions): Promise<PayResult> {
  const ctx = context(cfg);
  const amount = parseDollars(args.amount);
  const target = resolve(cfg, args.to);
  const purpose = String(args.purpose ?? "").trim();
  if (!purpose) throw new Error("Say what the payment is for. The owner reads this.");
  await requireLocal(ctx);

  const s = await budget(ctx);
  if (s.agent.toLowerCase() !== ctx.agent.toLowerCase()) throw new Error("This wallet's key is not the agent of the configured allowance.");
  if (s.paused) throw new Error("The owner has paused this wallet. Nothing was sent.");

  const stored = await ctx.client.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [target.address] });
  if (/^0x0+$/.test(stored)) throw new Error(`${target.label} has not published a receiving key, so they cannot be paid privately yet.`);
  const dir = await directory(ctx);
  const payee = target.address.toLowerCase(), self = ctx.agent.toLowerCase();
  const meta = dir.get(payee);
  if (!meta || keccak256(meta) !== stored) throw new Error(`Could not find ${target.label}'s receiving key in the chain history.`);

  if (opts.precheck !== false) {
    const refusal = (why: string): PayResult => ({ status: "blocked", amount: dollars(amount), reason: `Nothing was sent and nothing was spent: ${why} Check wallet_balance and try a smaller amount, or ask the owner.` });
    if (s.balance !== undefined && amount > s.balance) return refusal(`${dollars(amount)} is more than the balance of ${dollars(s.balance)}.`);
    if (s.dailyLimit !== undefined && s.spent !== undefined) {
      const left = s.dailyLimit > s.spent ? s.dailyLimit - s.spent : 0n;
      if (amount > left) return refusal(`${dollars(amount)} is more than the ${dollars(left)} left of today's limit of ${dollars(s.dailyLimit)}.`);
    }
  }

  // Cover: other registered people, each at most once, never the payee and not this agent
  // itself unless there is nobody else at all.
  const usable = [...dir].filter(([owner, m]) => owner !== payee && m !== meta && usableMetaAddress(hexToBytes(m)));
  const decoys = pickDecoys(usable.filter(([owner]) => owner !== self).map(([, m]) => m), DECOYS, usable.filter(([owner]) => owner === self).map(([, m]) => m));
  if (decoys.length === 0) throw new Error("Nobody else is registered to act as cover yet. Nothing was sent.");

  const stipendEach = cfg.stipendWei !== undefined ? BigInt(cfg.stipendWei) : DEFAULT_STIPEND;
  const short = (have: bigint, need: bigint) => new Error(`This wallet holds ${formatEther(have)} BNB and a payment needs about ${formatEther(need)} BNB (a stipend for each of the ${DECOYS + 1} outputs, plus the network fee). Ask the owner to top it up. Nothing was sent.`);
  // The stipends alone are a floor; agentPay adds the network fee once it can estimate it.
  const gasMoney = await ctx.client.getBalance({ address: ctx.agent });
  if (gasMoney < stipendEach * BigInt(DECOYS + 1)) throw short(gasMoney, stipendEach * BigInt(DECOYS + 1));

  let paid: Awaited<ReturnType<typeof agentPay>>;
  try {
    paid = await agentPay(ctx.wallet, ctx.client, {
      allowance: cfg.allowance, id: ctx.id, encrypt: (x) => encryptAmounts(ctx.client, x), read: ctx.read,
      factory: cfg.factory, accountCreationCode: cfg.accountCreationCode,
      recipient: hexToBytes(meta), amount, decoys: decoys.map((m) => hexToBytes(m)), stipendEach,
      noteKey: cfg.noteKey, note: { to: target.label, purpose }, checkFunds: true,
    });
  } catch (e) {
    if (e instanceof NotEnoughBnbError) throw short(e.have, e.need);
    throw e;
  }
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
  // Announcements already gone through are remembered; each call only scans what is new.
  const found = await oneAtATime(ctx, "inbox", async () => {
    const head = await ctx.client.getBlockNumber();
    const cursor = ctx.inbox.cursor && { ...ctx.inbox.cursor, nextBlock: resumeFrom(ctx, ctx.inbox.cursor.nextBlock) };
    const r = await scan(ctx.client, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: ctx.startBlock, toBlock: head, cursor });
    ctx.inbox.found.push(...r.found);
    ctx.inbox.cursor = r.cursor;
    return [...ctx.inbox.found];
  });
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

/**
 * `status` is "unknown", and an amount is the word "unknown", only where this wallet was not
 * allowed to read the figure from the chain. What was asked for in a blocked payment is one
 * such figure on a network with real encryption: only the owner may read it.
 */
export type HistoryEntry = { status: "sent" | "blocked" | "unknown"; requested: string; sent: string; to?: string; purpose?: string; time: string; block: number; txHash: Hex };

/** Every payment this agent has tried from its allowance, newest first. The owner sees the same list. */
export async function history(cfg: WalletConfig = loadConfig()): Promise<HistoryEntry[]> {
  const ctx = context(cfg);
  await requireLocal(ctx);
  const rows = await oneAtATime(ctx, "history", async () => {
    const head = await ctx.client.getBlockNumber();
    const from = resumeFrom(ctx, ctx.past.next);
    const fresh = await allowanceActivity(ctx.client, { allowance: cfg.allowance, id: ctx.id, read: ctx.read, noteKey: cfg.noteKey, fromBlock: from, toBlock: head, chunk: 2000n, times: ctx.past.times });
    // Rows from the blocks just read again are replaced, not added twice.
    ctx.past.rows = [...fresh, ...ctx.past.rows.filter((r) => r.block < from)];
    ctx.past.next = head + 1n;
    return [...ctx.past.rows];
  });
  return rows.map((r) => {
    const hidden = (field: "requested" | "sent") => r.unreadable?.includes(field) ?? false;
    return {
      status: hidden("sent") ? "unknown" as const : r.blocked ? "blocked" as const : "sent" as const,
      requested: hidden("requested") ? "unknown" : dollars(r.requested), sent: hidden("sent") ? "unknown" : dollars(r.sent),
      to: r.note?.to, purpose: r.note?.purpose,
      time: new Date(Number(r.time) * 1000).toISOString(), block: Number(r.block), txHash: r.txHash,
    };
  });
}
