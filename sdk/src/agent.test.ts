// The payment history against a made-up node: what an agent sees when it may read `sent` but
// not `requested`, and how often block times are asked for.
import { test } from "node:test";
import assert from "node:assert/strict";
import { toHex, type Address, type Hex, type PublicClient } from "viem";
import { allowanceActivity, newNoteKey, sealNote } from "./agent.ts";

const allowance = "0x00000000000000000000000000000000000000a7" as Address;
const handle = (n: number) => toHex(n, { size: 32 });
// Handles and the amounts behind them. Requested handles are 1xx, sent handles are 2xx.
const values = new Map<Hex, bigint>([[handle(101), 40n], [handle(201), 40n], [handle(102), 80n], [handle(202), 0n], [handle(103), 5n], [handle(203), 5n]]);
const ownerRead = async (h: Hex) => values.get(h)!;
/** The agent is refused every `requested` handle, as on a network with real encryption. */
const agentRead = async (h: Hex) => { if (BigInt(h) < 200n) throw new Error("not allowed to decrypt this handle"); return values.get(h)!; };

async function node(noteKey: Hex) {
  const row = async (n: number, block: bigint, logIndex: number, purpose: string) => ({
    args: { id: 1n, requested: handle(100 + n), sent: handle(200 + n), outputs: 4n, stipendEach: 7n, note: await sealNote(noteKey, { to: "Wen", purpose }) },
    blockNumber: block, logIndex, transactionHash: toHex(n, { size: 32 }),
  });
  // Two payments share block 50.
  const logs = [await row(1, 50n, 0, "first"), await row(2, 50n, 3, "second"), await row(3, 70n, 1, "third")];
  const asked = { blocks: [] as bigint[], ranges: [] as [bigint, bigint][] };
  const client = {
    getBlockNumber: async () => 100n,
    getContractEvents: async ({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) => { asked.ranges.push([fromBlock, toBlock]); return logs.filter((l) => l.blockNumber >= fromBlock && l.blockNumber <= toBlock); },
    getBlock: async ({ blockNumber }: { blockNumber: bigint }) => { asked.blocks.push(blockNumber); return { timestamp: 1_000n + blockNumber }; },
  } as unknown as PublicClient;
  return { client, asked };
}

test("the owner reads every amount", async () => {
  const noteKey = newNoteKey();
  const { client } = await node(noteKey);
  const rows = await allowanceActivity(client, { allowance, id: 1n, read: ownerRead, noteKey });
  assert.deepEqual(rows.map((r) => [r.requested, r.sent, r.blocked, r.note?.purpose, r.time]), [[5n, 5n, false, "third", 1070n], [80n, 0n, true, "second", 1050n], [40n, 40n, false, "first", 1050n]]);
  assert.ok(rows.every((r) => r.unreadable === undefined && !("unreadable" in r)));
});

test("the agent, refused `requested`, still gets its whole history", async () => {
  const noteKey = newNoteKey();
  const { client } = await node(noteKey);
  const rows = await allowanceActivity(client, { allowance, id: 1n, read: agentRead, noteKey });
  assert.equal(rows.length, 3, "one refused read does not fail the list");
  const [third, second, first] = rows;
  // A payment that went through asked for exactly what it sent.
  assert.deepEqual([first!.requested, first!.sent, first!.blocked, first!.unreadable], [40n, 40n, false, undefined]);
  assert.deepEqual([third!.requested, third!.sent, third!.blocked, third!.unreadable], [5n, 5n, false, undefined]);
  // A blocked one moved nothing; what was asked for stays hidden and is marked so.
  assert.deepEqual([second!.requested, second!.sent, second!.blocked, second!.unreadable], [0n, 0n, true, ["requested"]]);
  assert.deepEqual(rows.map((r) => r.note?.purpose), ["third", "second", "first"], "notes are not affected");
});

test("a reader allowed nothing gets rows marked unreadable instead of an error", async () => {
  const { client } = await node(newNoteKey());
  const rows = await allowanceActivity(client, { allowance, id: 1n, read: async () => { throw new Error("no"); } });
  assert.equal(rows.length, 3);
  assert.ok(rows.every((r) => r.requested === 0n && r.sent === 0n && r.blocked === false && r.note === undefined));
  assert.deepEqual(rows.map((r) => r.unreadable), [["sent", "requested"], ["sent", "requested"], ["sent", "requested"]]);
  assert.deepEqual(rows.map((r) => [r.outputs, r.stipendEach, r.block]), [[4, 7n, 70n], [4, 7n, 50n], [4, 7n, 50n]], "the public fields are all there");
});

test("each block's time is asked for once per call, and not at all once the caller has it", async () => {
  const { client, asked } = await node(newNoteKey());
  await allowanceActivity(client, { allowance, id: 1n, read: ownerRead });
  assert.deepEqual([...asked.blocks].sort(), [50n, 70n], "two payments in block 50, one lookup");

  const times = new Map<bigint, bigint>();
  asked.blocks.length = 0;
  await allowanceActivity(client, { allowance, id: 1n, read: ownerRead, times });
  assert.equal(asked.blocks.length, 2);
  assert.deepEqual([...times], [[50n, 1050n], [70n, 1070n]], "the caller's map is filled in");
  asked.blocks.length = 0;
  const again = await allowanceActivity(client, { allowance, id: 1n, read: ownerRead, times });
  assert.equal(asked.blocks.length, 0, "nothing is looked up twice");
  assert.deepEqual(again.map((r) => r.time), [1070n, 1050n, 1050n]);
});

test("a block range can be given, so a caller only asks for what is new", async () => {
  const { client, asked } = await node(newNoteKey());
  const rows = await allowanceActivity(client, { allowance, id: 1n, read: ownerRead, fromBlock: 60n, toBlock: 80n });
  assert.deepEqual(rows.map((r) => r.block), [70n]);
  assert.deepEqual(asked.ranges, [[60n, 80n]]);
  asked.ranges.length = 0;
  await allowanceActivity(client, { allowance, id: 1n, read: ownerRead, fromBlock: 0n, toBlock: 99n, chunk: 40n });
  assert.deepEqual(asked.ranges, [[0n, 39n], [40n, 79n], [80n, 99n]], "and in pieces when asked");
});
