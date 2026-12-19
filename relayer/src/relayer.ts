// The relayer submits signed actions for one-time accounts and pays the gas, so an account's
// owner never funds it from a wallet that identifies them. It is refunded in BNB by the
// account in the same transaction.
//
// It holds no user funds and cannot change an action: the account checks a post-quantum
// signature over the exact calls, deadline and fee. The worst a relayer can do is refuse.
// It does see the caller's IP address; it deliberately logs nothing about requests.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { isAddress, isHex, keccak256, type Account, type Address, type Chain, type Hex, type PublicClient, type WalletClient } from "viem";
import { factoryAbi, stealthAddress } from "../../sdk/src/account.ts";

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
};

const PK_HEX = 2 + 1952 * 2;
const SIG_HEX = 2 + 3309 * 2;
const MAX_BODY = 256 * 1024;
const FIRST_SPEND_GAS_BUDGET = 1_200_000n;

class Reject extends Error {
  status: number;
  /** For a fee rejection: the fee that would have been accepted, so the client can re-sign. */
  required?: string;
  constructor(message: string, status = 400, required?: bigint) {
    super(message);
    this.status = status;
    this.required = required?.toString();
  }
}

function parse(body: unknown, maxCalls: number) {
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
  const calls = b.calls.map((c: Record<string, unknown>, i: number) => {
    if (!c || typeof c.to !== "string" || !isAddress(c.to) || typeof c.data !== "string" || !isHex(c.data)) throw new Reject(`call ${i} is malformed`);
    try {
      return { to: c.to as Address, value: BigInt(c.value as string), data: c.data as Hex };
    } catch {
      throw new Reject(`call ${i} has a bad value`);
    }
  });
  return { calls, deadline, fee, publicKey: publicKey as Hex, signature: signature as Hex };
}

export function createRelayer(cfg: RelayerConfig) {
  const margin = cfg.marginPercent ?? 110n;
  const maxCalls = cfg.maxCalls ?? 16;
  let queue: Promise<unknown> = Promise.resolve();

  async function quote(req: ReturnType<typeof parse>) {
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (req.deadline < now + 30n) throw new Reject("deadline is too close or already passed");
    const args = [req.calls, req.deadline, req.fee, req.publicKey, req.signature] as const;
    let gas: bigint;
    try {
      // Runs the whole action without sending it. A bad signature, a failing call or an
      // account that cannot pay the fee all show up here, before any gas is spent.
      gas = await cfg.publicClient.estimateContractGas({ address: cfg.factory, abi: factoryAbi, functionName: "deployAndExecute", args, account: cfg.account });
    } catch (e) {
      throw new Reject("simulation failed: " + ((e as { shortMessage?: string }).shortMessage ?? "reverted"));
    }
    const gasPrice = await cfg.publicClient.getGasPrice();
    const required = (gas * gasPrice * margin) / 100n;
    if (req.fee < required) throw new Reject(`fee too low: need at least ${required} wei`, 402, required);
    return { args, gas };
  }

  async function relay(body: unknown) {
    const req = parse(body, maxCalls);
    // One at a time, so the relayer wallet's transactions never race each other.
    const run = queue.then(async () => {
      const { args, gas } = await quote(req);
      const hash = await cfg.walletClient.writeContract({ address: cfg.factory, abi: factoryAbi, functionName: "deployAndExecute", args, account: cfg.account, chain: cfg.chain, gas: (gas * 120n) / 100n });
      return { txHash: hash, account: stealthAddress(cfg.factory, cfg.accountCreationCode, Buffer.from(req.publicKey.slice(2), "hex")) };
    });
    queue = run.catch(() => {});
    return run;
  }

  async function info() {
    const gasPrice = await cfg.publicClient.getGasPrice();
    return { relayer: cfg.account.address, factory: cfg.factory, chainId: cfg.chain.id, marginPercent: margin.toString(), gasPrice: gasPrice.toString(),
      // A fee that covers a first spend (which also deploys the account) with room to spare.
      // The fee is part of what the account signs, so the client has to pick it up front.
      suggestedFee: ((gasPrice * FIRST_SPEND_GAS_BUDGET * margin) / 100n).toString(), accountCodeHash: keccak256(cfg.accountCreationCode) };
  }

  function send(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "access-control-allow-headers": "content-type" });
    res.end(JSON.stringify(body));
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

  const server: Server = createServer(async (req, res) => {
    try {
      if (req.method === "OPTIONS") return send(res, 204, {});
      if (req.method === "GET" && req.url === "/info") return send(res, 200, await info());
      if (req.method === "POST" && req.url === "/relay") return send(res, 200, await relay(await readJson(req)));
      send(res, 404, { error: "not found" });
    } catch (e) {
      if (e instanceof Reject) return send(res, e.status, { error: e.message, required: e.required });
      send(res, 500, { error: "relayer error" });
    }
  });

  return { server, relay, info };
}
