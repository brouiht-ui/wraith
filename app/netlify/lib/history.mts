// Public nodes answer event queries a few thousand blocks at a time and limit how many each
// visitor may send, so a page that scans the whole history itself stops working as the chain
// grows. The site keeps the history of its three event-emitting contracts in a store instead.
// A scheduled job brings the store up to date every minute; a visitor's request serves what is
// stored and only tries to add the last few blocks.
import { getStore } from "@netlify/blobs";
import deployment from "../../src/deployment.mainnet.json" with { type: "json" };

const RPC = "https://bsc.api.pocket.network";
const ADDRESSES = [deployment.registry, deployment.announcer, deployment.allowance];
const SPAN = 5000;
const KEY = `v1-${deployment.chainId}-${deployment.startBlock}`;

type Log = { blockNumber: string; logIndex: string };
export type State = { next: number; checkedAt: number; logs: Log[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`node answered ${res.status}`);
  const body = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (body.error) throw new Error(body.error.message);
  return body.result;
}

// Some nodes behind the endpoint take 500 blocks at most, and any of them may refuse a request.
// Wait and ask again, then halve the range, before giving up on it.
async function range(from: number, to: number, tries = 2): Promise<Log[]> {
  try {
    return (await rpc("eth_getLogs", [{ address: ADDRESSES, fromBlock: "0x" + from.toString(16), toBlock: "0x" + to.toString(16) }])) as Log[];
  } catch (e) {
    if (tries > 0) {
      await sleep(400 * (3 - tries));
      return range(from, to, tries - 1);
    }
    if (to - from < 400) throw e;
    const mid = from + Math.floor((to - from) / 2);
    return [...(await range(from, mid)), ...(await range(mid + 1, to))];
  }
}

export async function stored(): Promise<State> {
  return ((await getStore("logs").get(KEY, { type: "json" })) as State | null) ?? { next: deployment.startBlock, checkedAt: 0, logs: [] };
}

/** Fetches the blocks added since the last run, for at most `budgetMs`, and saves the result. */
export async function update(state: State, budgetMs: number): Promise<State> {
  const started = Date.now();
  const before = state.next;
  try {
    // Two blocks behind the tip, so a node that is slightly behind can still answer.
    const head = Number(BigInt((await rpc("eth_blockNumber", [])) as string)) - 2;
    while (state.next <= head && Date.now() - started < budgetMs) {
      const batch: [number, number][] = [];
      for (let from = state.next; from <= head && batch.length < 4; from += SPAN) batch.push([from, Math.min(from + SPAN - 1, head)]);
      const parts = await Promise.all(batch.map(([from, to]) => range(from, to)));
      state.logs.push(...parts.flat());
      state.next = batch[batch.length - 1]![1] + 1;
    }
    state.checkedAt = Date.now();
  } catch {
    // The node refused. Keep what was fetched; the next run carries on from there.
  }
  // Two runs can overlap. Only the one that is further along is kept, so no range is stored twice.
  const now = await stored();
  if (state.next > before && state.next > now.next) await getStore("logs").setJSON(KEY, state);
  return state.next >= now.next ? state : now;
}
