// Public nodes answer event queries a few thousand blocks at a time and limit how many each
// visitor may send, so a page that scans the whole history itself stops working as the chain
// grows. This function keeps the history of the site's three event-emitting contracts in a
// store, fetches only the blocks added since its last run, and hands every visitor the result.
import { getStore } from "@netlify/blobs";
import deployment from "../../src/deployment.mainnet.json" with { type: "json" };

const RPC = "https://bsc.api.pocket.network";
const ADDRESSES = [deployment.registry, deployment.announcer, deployment.allowance];
const SPAN = 5000;
const BUDGET_MS = 7000;
const FRESH_MS = 3000;

type Log = { blockNumber: string; logIndex: string };
type State = { next: number; checkedAt: number; logs: Log[] };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function rpc(method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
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

export default async (req: Request) => {
  if (req.method !== "GET") return new Response("", { status: 405 });
  const store = getStore("logs");
  const key = `v1-${deployment.chainId}-${deployment.startBlock}`;
  const state = ((await store.get(key, { type: "json" })) as State | null) ?? { next: deployment.startBlock, checkedAt: 0, logs: [] };
  const started = Date.now();
  if (started - state.checkedAt > FRESH_MS) {
    try {
      // Two blocks behind the tip, so a node that is slightly behind can still answer.
      const head = Number(BigInt((await rpc("eth_blockNumber", [])) as string)) - 2;
      while (state.next <= head && Date.now() - started < BUDGET_MS) {
        const batch: [number, number][] = [];
        for (let from = state.next; from <= head && batch.length < 4; from += SPAN) batch.push([from, Math.min(from + SPAN - 1, head)]);
        const parts = await Promise.all(batch.map(([from, to]) => range(from, to)));
        state.logs.push(...parts.flat());
        state.next = batch[batch.length - 1]![1] + 1;
      }
      state.checkedAt = Date.now();
    } catch {
      // The node refused. Keep what was fetched; the next request carries on from there.
    }
    await store.setJSON(key, state);
  }
  return new Response(JSON.stringify({ upTo: state.next - 1, logs: state.logs }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=2", "access-control-allow-origin": "*" },
  });
};

export const config = { path: "/logs" };
