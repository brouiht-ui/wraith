// The relayer submits signed actions for one-time accounts and pays the gas, so an account's
// owner never funds it from a wallet that identifies them. It is refunded in BNB by the
// account in the same transaction.
//
// It holds no user funds and cannot change an action: the account checks a post-quantum
// signature over the exact calls, deadline and fee. The worst a relayer can do is refuse.
//
// What it has to defend is its own gas money. A transaction that reverts on chain still costs
// the relayer gas and pays it nothing, so every action is run without sending first, only one
// action per account is in the air at a time, and an account whose action reverted anyway is
// turned away for a while.
//
// It does see the caller's IP address. It uses it to count requests and never writes it down.
// Ordinary requests are not logged at all; a failure is logged with its reason and the one-time
// account (which is public on chain), never with a signature or a key.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { BaseError, isAddress, isHex, keccak256, type Account, type Address, type Chain, type Hex, type PublicClient, type WalletClient } from "viem";
import { accountAbi, factoryAbi, stealthAddress } from "../../sdk/src/account.ts";

export type RelayRequest = { calls: { to: Address; value: bigint; data: Hex }[]; deadline: bigint; fee: bigint; publicKey: Hex; signature: Hex };

export type RelayerConfig = {
  publicClient: PublicClient;
  walletClient: WalletClient;
  account: Account;
  chain: Chain;
  factory: Address;
  accountCreationCode: Hex;
  /** Fee must cover estimated gas cost times this, in percent. Default 110. */
  marginPercent?: bigint;
  maxCalls?: number;
  /** Requests to /relay allowed per window, per caller IP and per one-time account. Defaults: 60 and 10 per minute. */
  rateLimit?: { perIp?: number; perAccount?: number; windowMs?: number };
  /** How long an account is turned away after one of its relayed actions reverted on chain. Default 10 minutes. */
  penaltyMs?: number;
  /** How long to wait for a sent transaction before letting the account try again. Default 2 minutes. */
  receiptTimeoutMs?: number;
  /** Web origins allowed to call this relayer from a browser: exact origins, "localhost" for any local port, or "*". Default ["localhost"]. */
  allowedOrigins?: readonly string[] | "*";
  /** Take the caller's IP from X-Forwarded-For. Only behind a proxy that sets it; otherwise anyone can pick their own. */
  trustProxy?: boolean;
  /** Where failures are written. Default: stderr. */
  log?: (line: string) => void;
  /** Runs on a well-formed request just before it is simulated. The local demo teaches its stand-in signature check here. */
  prepare?: (req: RelayRequest) => Promise<void>;
};

const PK_HEX = 2 + 1952 * 2;
const SIG_HEX = 2 + 3309 * 2;
const MAX_BODY = 256 * 1024;
const FIRST_SPEND_GAS_BUDGET = 1_200_000n;
const REMEMBER_MS = 10 * 60_000;
const PENDING_RETRY_MS = 5 * 60_000;
const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

// The account's own errors, so a failed simulation can say which one it was.
const simulateAbi = [...factoryAbi, ...accountAbi.filter((x) => x.type === "error")] as const;

class Reject extends Error {
  status: number;
  /** For a fee rejection: the fee that would have been accepted, so the client can re-sign. */
  required?: string;
  /** For a rate limit or a penalty: seconds until it is worth asking again. */
  retryAfter?: number;
  /** For an action this relayer already sent: the transaction it went out in. */
  txHash?: Hex;
  constructor(message: string, status = 400, extra: { required?: bigint; retryAfter?: number; txHash?: Hex } = {}) {
    super(message);
    this.status = status;
    this.required = extra.required?.toString();
    this.retryAfter = extra.retryAfter;
    this.txHash = extra.txHash;
  }
}

function parse(body: unknown, maxCalls: number): RelayRequest {
  const b = body as Record<string, unknown>;
  if (!b || typeof b !== "object") throw new Reject("body must be a JSON object");
  const { publicKey, signature } = b;
  if (typeof publicKey !== "string" || !isHex(publicKey) || publicKey.length !== PK_HEX) throw new Reject("publicKey must be 1952 bytes of hex");
  if (typeof signature !== "string" || !isHex(signature) || signature.length !== SIG_HEX) throw new Reject("signature must be 3309 bytes of hex");
  if (!Array.isArray(b.calls) || b.calls.length > maxCalls) throw new Reject(`calls must be an array of at most ${maxCalls}`);
  let deadline: bigint, fee: bigint;
  try {
    deadline = BigInt(b.deadline as string);
    fee = BigInt(b.fee as string);
  } catch {
    throw new Reject("deadline and fee must be integers");
  }
  if (deadline < 0n || fee < 0n) throw new Reject("deadline and fee must not be negative");
  const calls = b.calls.map((c: Record<string, unknown>, i: number) => {
    if (!c || typeof c.to !== "string" || !isAddress(c.to) || typeof c.data !== "string" || !isHex(c.data)) throw new Reject(`call ${i} is malformed`);
    try {
      const value = BigInt(c.value as string);
      if (value < 0n) throw new Error("negative");
      return { to: c.to as Address, value, data: c.data as Hex };
    } catch {
      throw new Reject(`call ${i} has a bad value`);
    }
  });
  return { calls, deadline, fee, publicKey: publicKey as Hex, signature: signature as Hex };
}

/** Counts requests per key in fixed windows. Returns 0 if this one is allowed, else the seconds to wait. */
function limiter(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; resets: number }>();
  return (key: string): number => {
    const now = Date.now();
    // Forget finished windows now and then, so a flood of made-up keys cannot grow this forever.
    if (hits.size > 10_000) for (const [k, h] of hits) if (h.resets <= now) hits.delete(k);
    const h = hits.get(key);
    if (!h || h.resets <= now) {
      hits.set(key, { n: 1, resets: now + windowMs });
      return 0;
    }
    h.n++;
    return h.n > max ? Math.max(1, Math.ceil((h.resets - now) / 1000)) : 0;
  };
}

const named = (e: unknown, ...names: string[]) => e instanceof BaseError && !!e.walk((x) => names.includes((x as Error).name));
/** The chain ran the call and it failed, as opposed to the node not answering or not understanding. */
const isRevert = (e: unknown) => named(e, "ContractFunctionRevertedError", "ContractFunctionZeroDataError", "ExecutionRevertedError");

/** Long hex is a signature, a public key or calldata. Keep enough to recognise it and drop the rest. */
const scrub = (text: string) => text.replace(/0x[0-9a-fA-F]{65,}/g, (h) => `${h.slice(0, 10)}…(${(h.length - 2) >> 1} bytes)`);

/** One line saying what went wrong, safe to write to a log. viem's long form repeats the whole request, so it is not used. */
function reason(e: unknown): string {
  const err = e as { shortMessage?: string; details?: string; message?: string };
  const short = err?.shortMessage ?? String(err?.message ?? e).split("\n")[0]!;
  const text = err?.details && !short.includes(err.details) ? `${short} (${err.details})` : short;
  return scrub(text).slice(0, 400);
}

/** Which origins may read answers in a browser. Exported so the local demo and tests share one rule. */
export function originAllowed(origin: string, allowed: readonly string[] | "*" = ["localhost"]): boolean {
  if (allowed === "*") return true;
  return allowed.some((a) => (a === "localhost" ? LOCAL_ORIGIN.test(origin) : a.replace(/\/$/, "").toLowerCase() === origin.toLowerCase()));
}

/** Reads a comma-separated allow-list, as given in an environment variable. Empty or missing means the default. */
export function parseOrigins(text: string | undefined): readonly string[] | "*" | undefined {
  const items = (text ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return undefined;
  return items.includes("*") ? "*" : items;
}

export function createRelayer(cfg: RelayerConfig) {
  const margin = cfg.marginPercent ?? 110n;
  const maxCalls = cfg.maxCalls ?? 16;
  const windowMs = cfg.rateLimit?.windowMs ?? 60_000;
  const ipLimit = limiter(cfg.rateLimit?.perIp ?? 60, windowMs);
  const accountLimit = limiter(cfg.rateLimit?.perAccount ?? 10, windowMs);
  const penaltyMs = cfg.penaltyMs ?? 10 * 60_000;
  const receiptTimeoutMs = cfg.receiptTimeoutMs ?? 120_000;
  const allowed = cfg.allowedOrigins ?? ["localhost"];
  const log = cfg.log ?? ((line: string) => console.error(line));

  type Result = { txHash: Hex; account: Address; duplicate?: true };
  type Sent = { sig: Hex; txHash: Hex; account: Address; slot: string; expires: number };

  let queue: Promise<unknown> = Promise.resolve();
  // Accounts with an action between "accepted" and "seen in a block or given up on".
  const inFlight = new Map<string, { sig: Hex; run: Promise<Result> }>();
  // What was sent lately, by signature and by account+nonce. A node that is a block behind
  // would let the same action through simulation a second time; this does not.
  const bySignature = new Map<Hex, Sent>();
  const bySlot = new Map<string, Sent>();
  const penalised = new Map<string, number>();

  function forget(s: Sent) {
    if (bySignature.get(s.sig) === s) bySignature.delete(s.sig);
    if (bySlot.get(s.slot) === s) bySlot.delete(s.slot);
  }
  function tidy(now: number) {
    for (const s of bySignature.values()) if (s.expires <= now) forget(s);
    for (const [a, until] of penalised) if (until <= now) penalised.delete(a);
  }

  // Simulating against pending state sees transactions that are sent but not yet in a block,
  // which is exactly when a second copy of an action would slip through. Not every node
  // offers it; one that does not is asked for the latest state instead, and tried again later.
  let pendingOffAt = 0;
  async function atHead<T>(fn: (blockTag: "pending" | "latest") => Promise<T>): Promise<T> {
    if (Date.now() - pendingOffAt < PENDING_RETRY_MS) return fn("latest");
    try {
      return await fn("pending");
    } catch (e) {
      if (isRevert(e)) throw e;
      const value = await fn("latest");
      pendingOffAt = Date.now();
      return value;
    }
  }

  /** The nonce the account will check next. An account that is not deployed yet starts at 0. */
  async function nonceOf(account: Address): Promise<bigint> {
    try {
      return await atHead((blockTag) => cfg.publicClient.readContract({ address: account, abi: accountAbi, functionName: "nonce", blockTag }));
    } catch (e) {
      if (named(e, "ContractFunctionZeroDataError")) return 0n;
      throw e;
    }
  }

  async function quote(req: RelayRequest) {
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (req.deadline < now + 30n) throw new Reject("deadline is too close or already passed");
    const args = [req.calls, req.deadline, req.fee, req.publicKey, req.signature] as const;
    let gas: bigint;
    try {
      // Runs the whole action without sending it. A bad signature, a failing call or an
      // account that cannot pay the fee all show up here, before any gas is spent.
      gas = await atHead((blockTag) => cfg.publicClient.estimateContractGas({ address: cfg.factory, abi: simulateAbi, functionName: "deployAndExecute", args, account: cfg.account, blockTag }));
    } catch (e) {
      if (!isRevert(e)) throw e;
      const name = e instanceof BaseError ? (e.walk((x) => "data" in (x as object)) as { data?: { errorName?: string } } | null)?.data?.errorName : undefined;
      throw new Reject("simulation failed: " + (name ?? scrub((e as { shortMessage?: string }).shortMessage ?? "reverted")));
    }
    // Checked against the gas price right now, as the last thing before sending.
    const [gasPrice, block] = await Promise.all([cfg.publicClient.getGasPrice(), cfg.publicClient.getBlock()]);
    const required = (gas * gasPrice * margin) / 100n;
    if (req.fee < required) throw new Reject(`fee too low: need at least ${required} wei`, 402, { required });
    // The transaction may not pay more per gas than the fee was checked against. If the price
    // jumps after this point it waits; it never costs the relayer more than it was promised.
    const cap = (gasPrice * margin) / 100n;
    const base = block.baseFeePerGas;
    const fees = base == null
      ? { gasPrice }
      : { maxFeePerGas: cap, maxPriorityFeePerGas: gasPrice > base ? gasPrice - base : cap > base ? cap - base : 0n };
    return { args, gas, fees };
  }

  /** Runs in the background after a send: holds the account until its transaction is in a block. */
  async function settle(key: string, sent: Sent) {
    try {
      const receipt = await cfg.publicClient.waitForTransactionReceipt({ hash: sent.txHash, timeout: receiptTimeoutMs });
      if (receipt.status !== "success") {
        // The relayer paid for this and was not refunded. The nonce was not used, so the same
        // action could be sent straight back; the account sits out instead.
        forget(sent);
        penalised.set(key, Date.now() + penaltyMs);
        log(`[relayer] ${sent.txHash} for account ${sent.account} reverted on chain; turning the account away for ${Math.round(penaltyMs / 1000)}s`);
      }
    } catch (e) {
      // Not seen in time. It may still land, so what was sent stays remembered and the same
      // nonce is not sent again; a different action has to wait for the pending check.
      log(`[relayer] no receipt for ${sent.txHash} (account ${sent.account}): ${reason(e)}`);
    } finally {
      inFlight.delete(key);
    }
  }

  async function relay(body: unknown): Promise<Result> {
    const req = parse(body, maxCalls);
    const account = stealthAddress(cfg.factory, cfg.accountCreationCode, Buffer.from(req.publicKey.slice(2), "hex"));
    const key = account.toLowerCase();
    const sig = keccak256(req.signature);
    const now = Date.now();
    tidy(now);

    const wait = accountLimit(key);
    if (wait) throw new Reject("too many requests for this account; slow down", 429, { retryAfter: wait });
    // The very same signed action again is answered with what happened to it the first time.
    // That makes a client's retry after a dropped connection harmless.
    const before = bySignature.get(sig);
    if (before) return { txHash: before.txHash, account, duplicate: true };
    const current = inFlight.get(key);
    if (current) {
      if (current.sig === sig) return current.run.then((r) => ({ ...r, duplicate: true as const }));
      throw new Reject("another action for this account is still being relayed; wait for it to confirm", 409);
    }
    const until = penalised.get(key);
    if (until) throw new Reject("this account's last relayed action failed on chain; it is not being relayed for now", 429, { retryAfter: Math.ceil((until - now) / 1000) });

    let sent: Sent | undefined;
    // One at a time, so the relayer wallet's transactions never race each other.
    const run = queue.then(async () => {
      await cfg.prepare?.(req);
      const slot = `${key}:${await nonceOf(account)}`;
      const taken = bySlot.get(slot);
      if (taken) throw new Reject("an action for this account at this nonce was already sent; wait for it to confirm", 409, { txHash: taken.txHash });
      const { args, gas, fees } = await quote(req);
      const txHash = await cfg.walletClient.writeContract({ address: cfg.factory, abi: factoryAbi, functionName: "deployAndExecute", args, account: cfg.account, chain: cfg.chain, gas: (gas * 120n) / 100n, ...fees });
      sent = { sig, txHash, account, slot, expires: Date.now() + REMEMBER_MS };
      bySignature.set(sig, sent);
      bySlot.set(slot, sent);
      return { txHash, account };
    });
    queue = run.catch(() => {});
    // Taken before anything is awaited, so a second copy arriving a moment later meets it.
    inFlight.set(key, { sig, run });
    try {
      const result = await run;
      void settle(key, sent!);
      return result;
    } catch (e) {
      inFlight.delete(key);
      throw e;
    }
  }

  let priceAt = 0, price = 0n;
  async function info() {
    // /info is open to anyone; a short memory keeps it from turning into one node request per hit.
    if (Date.now() - priceAt > 2_000) [price, priceAt] = [await cfg.publicClient.getGasPrice(), Date.now()];
    const gasPrice = price;
    return { relayer: cfg.account.address, factory: cfg.factory, chainId: cfg.chain.id, marginPercent: margin.toString(), gasPrice: gasPrice.toString(),
      // A fee that covers a first spend (which also deploys the account) with room to spare.
      // The fee is part of what the account signs, so the client has to pick it up front.
      suggestedFee: ((gasPrice * FIRST_SPEND_GAS_BUDGET * margin) / 100n).toString(), accountCodeHash: keccak256(cfg.accountCreationCode) };
  }

  /** Turns anything unexpected into a log line with the real reason and an answer that gives nothing away. */
  function failure(e: unknown, account?: Address): { status: number; error: string } {
    const ref = Math.random().toString(36).slice(2, 8);
    log(`[relayer] ${ref}${account ? ` account ${account}` : ""}: ${reason(e)}`);
    if (named(e, "HttpRequestError", "TimeoutError", "WebSocketRequestError", "SocketClosedError")) return { status: 503, error: `the relayer cannot reach its chain node right now; nothing was sent (ref ${ref})` };
    if (named(e, "InsufficientFundsError")) return { status: 503, error: `the relayer's gas wallet is empty; nothing was sent (ref ${ref})` };
    if (named(e, "NonceTooLowError", "NonceTooHighError", "TransactionExecutionError")) return { status: 503, error: `the relayer could not get the transaction accepted by its node; try again shortly (ref ${ref})` };
    return { status: 500, error: `the relayer hit an internal error; the action was probably not sent, check the account before trying again (ref ${ref})` };
  }

  function send(req: IncomingMessage, res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) {
    const origin = req.headers.origin;
    const cors: Record<string, string> = allowed === "*" ? { "access-control-allow-origin": "*" }
      : origin && originAllowed(origin, allowed) ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET, POST, OPTIONS", ...cors, ...extra });
    res.end(status === 204 ? undefined : JSON.stringify(body));
  }

  async function readJson(req: IncomingMessage) {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) throw new Reject("request too large", 413);
      chunks.push(c as Buffer);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new Reject("body is not valid JSON");
    }
  }

  const ipOf = (req: IncomingMessage) => (cfg.trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0]!.trim() : "") || req.socket.remoteAddress || "unknown";

  const server: Server = createServer(async (req, res) => {
    let body: unknown;
    try {
      // A page on another site must not be able to post here from a visitor's browser. Callers
      // that are not browsers send no Origin and are not affected.
      if (req.headers.origin && !originAllowed(req.headers.origin, allowed)) return send(req, res, 403, { error: "this origin is not allowed to use this relayer" });
      const path = (req.url ?? "").split("?")[0];
      if (req.method === "OPTIONS") return send(req, res, 204, undefined);
      if (req.method === "GET" && path === "/info") return send(req, res, 200, await info());
      if (req.method === "POST" && path === "/relay") {
        const wait = ipLimit(ipOf(req));
        if (wait) throw new Reject("too many requests; slow down", 429, { retryAfter: wait });
        body = await readJson(req);
        return send(req, res, 200, await relay(body));
      }
      send(req, res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof Reject) return send(req, res, e.status, { error: e.message, required: e.required, retryAfter: e.retryAfter, txHash: e.txHash }, e.retryAfter ? { "retry-after": String(e.retryAfter) } : {});
      let account: Address | undefined;
      try { account = stealthAddress(cfg.factory, cfg.accountCreationCode, Buffer.from(parse(body, maxCalls).publicKey.slice(2), "hex")); } catch { /* failed before the request was read */ }
      const f = failure(e, account);
      send(req, res, f.status, { error: f.error });
    }
  });

  return { server, relay, info, /** Accounts with an action still waiting for its block. */ inFlight: () => inFlight.size };
}
