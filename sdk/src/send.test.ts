// Choosing cover for a payment, and building one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { toHex, type Address, type Hex } from "viem";
import { buildSend, pickDecoys } from "./send.ts";
import { generateRecipient } from "./stealth.ts";

test("cover is made of different people while there are enough of them", () => {
  const others = ["0xaa", "0xbb", "0xcc", "0xdd", "0xee"];
  const counts = new Map<string, number>();
  for (let i = 0; i < 600; i++) {
    const picked = pickDecoys(others, 3, ["0xff"]);
    assert.equal(picked.length, 3);
    assert.equal(new Set(picked).size, 3, "nobody twice");
    assert.ok(!picked.includes("0xff"), "the last resort is not touched");
    for (const p of picked) counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  // Each of five should turn up about 360 times in 1,800 picks. Far outside that means the draw is skewed.
  assert.equal(counts.size, 5);
  for (const n of counts.values()) assert.ok(n > 280 && n < 440, `picked ${n} times`);
});

test("with too few people the last resort fills in, and only then is anyone repeated", () => {
  const a = pickDecoys(["0xaa", "0xbb"], 3, ["0xff"]);
  assert.deepEqual([...a].sort(), ["0xaa", "0xbb", "0xff"]);
  assert.deepEqual(a.slice(0, 2).sort(), ["0xaa", "0xbb"], "other people come first");

  const b = pickDecoys(["0xaa", "0xbb"], 3);
  assert.equal(b.length, 3);
  assert.deepEqual([...new Set(b)].sort(), ["0xaa", "0xbb"], "both are used before either is used twice");

  assert.deepEqual(pickDecoys(["0xaa"], 3), ["0xaa", "0xaa", "0xaa"]);
  assert.deepEqual(pickDecoys([], 3, ["0xff"]), ["0xff", "0xff", "0xff"]);
  assert.deepEqual(pickDecoys([], 3), [], "nobody to hide among is the caller's problem to report");
});

test("the same key listed twice, or in both lists, counts as one person", () => {
  const picked = pickDecoys(["0xAA", "0xaa", "0xbb", "0xcc"], 3, ["0xbb"]);
  assert.deepEqual(picked.map((p) => p.toLowerCase()).sort(), ["0xaa", "0xbb", "0xcc"]);
  const bytes = pickDecoys([new Uint8Array([1]), new Uint8Array([1]), new Uint8Array([2])], 2);
  assert.deepEqual(bytes.map((b) => b[0]).sort(), [1, 2]);
});

test("a send carries the real amount in exactly one of its look-alike outputs", async () => {
  const factory = "0x00000000000000000000000000000000000000f1" as Address;
  const people = [1, 2, 3, 4].map((n) => generateRecipient(new Uint8Array(32).fill(n)).metaAddress);
  let values: bigint[] = [];
  const encrypt = async (x: { values: bigint[] }) => { values = x.values; return { handles: x.values.map((_, i) => toHex(i + 1, { size: 32 })), inputProof: "0x01" as Hex }; };
  const positions = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const send = await buildSend({ encrypt, router: factory, factory, accountCreationCode: "0x6080", sender: factory, recipient: people[0]!, amount: 42n, decoys: people.slice(1) });
    assert.equal(send.outputs.length, 4);
    assert.deepEqual([...values].sort(), [0n, 0n, 0n, 42n]);
    assert.equal(new Set(send.outputs.map((o) => o.stealthAccount)).size, 4);
    const at = send.outputs.findIndex((o) => o.stealthAccount === send.realAccount);
    assert.equal(values[at], 42n, "the real account is the one holding the amount");
    positions.add(at);
  }
  assert.ok(positions.size > 1, "the real output does not sit in a fixed place");
});
