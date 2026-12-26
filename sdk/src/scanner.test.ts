// The scanner and the range reader against a made-up node: replayed announcements, resuming
// from where an earlier scan stopped, and nodes that refuse or drop requests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { toHex, type Address, type Hex, type PublicClient } from "viem";
import { stealthAddress } from "./account.ts";
import { fetchRange, scan } from "./scanner.ts";
import { deriveStealthPublicKey, generateRecipient, sealMemo } from "./stealth.ts";

const factory = "0x00000000000000000000000000000000000000f1" as Address;
const announcer = "0x00000000000000000000000000000000000000a1" as Address;
const code = "0x6080" as Hex;
const me = generateRecipient(new Uint8Array(32).fill(1));
const other = generateRecipient(new Uint8Array(32).fill(2));

type Log = { args: { stealthAccount: Address; viewTag: Hex; ciphertext: Hex; memo: Hex }; blockNumber: bigint; transactionHash: Hex };
let txs = 0;
/** An announcement paying `to`, as the chain would report it. */
function announcement(to: typeof me, block: bigint, amount = 5n): Log {
  const d = deriveStealthPublicKey(to.metaAddress);
  return {
    args: { stealthAccount: stealthAddress(factory, code, d.publicKey), viewTag: toHex(d.announcement.viewTag, { size: 1 }), ciphertext: toHex(d.announcement.ciphertext), memo: toHex(sealMemo(amount, d.memoKey)) },
    blockNumber: block, transactionHash: toHex(++txs, { size: 32 }),
  };
}
/** The same announcement published again by somebody else, in a later block. */
const replayed = (l: Log, block: bigint): Log => ({ ...l, blockNumber: block, transactionHash: toHex(++txs, { size: 32 }) });

function node(logs: Log[]) {
  const asked: [bigint, bigint][] = [];
  const client = { getLogs: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => { asked.push([fromBlock, toBlock]); return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock); } } as unknown as PublicClient;
  return { client, asked };
}
const base = { announcer, factory, accountCreationCode: code, recipient: me };

test("an announcement published a second time is one payment, not two", async () => {
  const mine = announcement(me, 10n, 7n);
  const { client } = node([announcement(other, 5n), mine, replayed(mine, 11n), replayed(mine, 3000n), announcement(me, 3001n, 9n)]);
  const r = await scan(client, { ...base, fromBlock: 0n, toBlock: 4000n });
  assert.equal(r.seen, 5, "every announcement was looked at");
  assert.equal(r.tagMatches >= 4, true);
  assert.equal(r.found.length, 2, "the replayed one is counted once");
  assert.deepEqual(r.found.map((f) => [f.claimedAmount, f.blockNumber]), [[7n, 10n], [9n, 3001n]], "and it is the first sighting that is kept");
  assert.equal(new Set(r.found.map((f) => f.account)).size, 2);
});

test("a scan resumed from a cursor reads only new blocks and does not report an old account again", async () => {
  const first = announcement(me, 10n, 7n);
  const logs = [first];
  const { client, asked } = node(logs);
  const a = await scan(client, { ...base, fromBlock: 0n, toBlock: 100n });
  assert.equal(a.found.length, 1);
  assert.deepEqual(a.cursor, { nextBlock: 101n, accounts: [first.args.stealthAccount.toLowerCase()] });

  // Later: the old announcement is published again, and a new payment arrives.
  logs.push(replayed(first, 150n), announcement(me, 160n, 9n));
  asked.length = 0;
  const b = await scan(client, { ...base, fromBlock: 0n, toBlock: 200n, cursor: a.cursor });
  assert.deepEqual(asked, [[101n, 200n]], "blocks already scanned are not asked for again");
  assert.deepEqual(b.found.map((f) => f.claimedAmount), [9n], "only the new payment");
  assert.equal(b.cursor.nextBlock, 201n);
  assert.equal(b.cursor.accounts.length, 2);

  // Nothing new: no request at all, and the cursor stays where it is.
  asked.length = 0;
  const c = await scan(client, { ...base, fromBlock: 0n, toBlock: 200n, cursor: b.cursor });
  assert.deepEqual([c.found.length, c.seen, asked.length], [0, 0, 0]);
  assert.deepEqual(c.cursor, b.cursor);

  // A caller that steps the cursor back (to re-read blocks the chain may have replaced) gets no duplicates.
  const d = await scan(client, { ...base, fromBlock: 0n, toBlock: 200n, cursor: { ...b.cursor, nextBlock: 5n } });
  assert.equal(d.found.length, 0);
  assert.equal(d.seen, 3);
});

test("a range the node says is too big is read in halves", async () => {
  const asked: [bigint, bigint][] = [];
  const get = async (from: bigint, to: bigint) => {
    asked.push([from, to]);
    if (to - from + 1n > 250n) throw Object.assign(new Error("RPC error"), { details: "exceed maximum block range: 250" });
    return [`${from}-${to}`];
  };
  const got = await fetchRange(get, { fromBlock: 0n, toBlock: 999n, chunk: 1000n, backoffMs: 1 });
  assert.deepEqual(got, ["0-249", "250-499", "500-749", "750-999"], "every block exactly once, in order");
  assert.deepEqual(asked.slice(0, 3), [[0n, 999n], [0n, 499n], [0n, 249n]]);
});

test("a request that fails for another reason is tried again, a few times, then given up on", async () => {
  let fails = 2;
  const flaky = async (from: bigint, to: bigint) => {
    if (fails-- > 0) throw new Error("socket hang up");
    return [[from, to]];
  };
  assert.deepEqual(await fetchRange(flaky, { fromBlock: 5n, toBlock: 9n, backoffMs: 1 }), [[5n, 9n]]);

  let calls = 0;
  const down = async () => { calls++; throw new Error("socket hang up"); };
  await assert.rejects(fetchRange(down, { fromBlock: 0n, toBlock: 9n, retries: 2, backoffMs: 1 }), /socket hang up/);
  assert.equal(calls, 3, "once, then two more");

  // Being told to slow down is waited out at the same size, not answered by asking for less.
  const sizes: bigint[] = [];
  let limited = 1;
  const busy = async (from: bigint, to: bigint) => {
    sizes.push(to - from + 1n);
    if (limited-- > 0) throw Object.assign(new Error("HTTP request failed"), { status: 429, details: "rate limit exceeded" });
    return [];
  };
  await fetchRange(busy, { fromBlock: 0n, toBlock: 99n, chunk: 100n, backoffMs: 1 });
  assert.deepEqual(sizes, [100n, 100n]);
});

test("an empty range asks for nothing", async () => {
  let calls = 0;
  assert.deepEqual(await fetchRange(async () => { calls++; return [1]; }, { fromBlock: 10n, toBlock: 9n }), []);
  assert.equal(calls, 0);
});
