import { test } from "node:test";
import assert from "node:assert/strict";
import { hexToBytes, toHex, type Address, type PublicClient } from "viem";
import { NOTE_ACCOUNT, NOTE_MAX_BYTES, openNote, readNotes, sealNote } from "./note.ts";
import { NOTE_MARKER } from "./scanner.ts";
import { generateRecipient, recoverStealthKey } from "./stealth.ts";

const seed = (n: number) => new Uint8Array(32).fill(n);
const alice = generateRecipient(seed(1)), bob = generateRecipient(seed(2));
const sender: Address = "0x1111111111111111111111111111111111111111";
const other: Address = "0x2222222222222222222222222222222222222222";
const ctx = { chainId: 56, sender };
const parts = (n: Awaited<ReturnType<typeof sealNote>>) => ({ viewTag: parseInt(n.viewTag.slice(2), 16), ciphertext: hexToBytes(n.ciphertext), memo: hexToBytes(n.memo) });

test("the recipient reads the note, in any script", async () => {
  for (const text of ["hello", "发票 #42：请于周五前支付 120 tUSD。", "x".repeat(NOTE_MAX_BYTES)]) {
    assert.equal(await openNote(alice, parts(await sealNote(alice.metaAddress, text, ctx)), ctx), text);
  }
});

test("nobody else reads it", async () => {
  const note = parts(await sealNote(alice.metaAddress, "for alice only", ctx));
  // Try enough notes that a one-in-256 tag match would show up and still have to fail decryption.
  for (let i = 0; i < 40; i++) assert.equal(await openNote(bob, parts(await sealNote(alice.metaAddress, "for alice only", ctx)), ctx), undefined);
  assert.equal(await openNote(bob, note, ctx), undefined);
});

test("a note copied by another wallet, or to another chain, does not open", async () => {
  const note = parts(await sealNote(alice.metaAddress, "pay me", ctx));
  assert.equal(await openNote(alice, note, { chainId: 56, sender: other }), undefined);
  assert.equal(await openNote(alice, note, { chainId: 97, sender }), undefined);
});

test("an altered note does not open", async () => {
  const note = parts(await sealNote(alice.metaAddress, "pay 10", ctx));
  note.memo[20]! ^= 1;
  assert.equal(await openNote(alice, note, ctx), undefined);
});

test("length is hidden up to the next 128 bytes, and limits are enforced", async () => {
  const size = async (text: string) => hexToBytes((await sealNote(alice.metaAddress, text, ctx)).memo).length;
  assert.equal(await size("a"), await size("a".repeat(126)));
  assert.equal(await size("a".repeat(127)), (await size("a")) + 128);
  await assert.rejects(sealNote(alice.metaAddress, "", ctx));
  await assert.rejects(sealNote(alice.metaAddress, "x".repeat(NOTE_MAX_BYTES + 1), ctx));
  await assert.rejects(sealNote(alice.metaAddress.subarray(1), "x", ctx));
});

test("a note is never mistaken for a payment", async () => {
  assert.equal(NOTE_ACCOUNT.toLowerCase(), NOTE_MARKER);
  let tagMatches = 0;
  for (let i = 0; i < 300; i++) {
    const n = parts(await sealNote(alice.metaAddress, "n", ctx));
    if (recoverStealthKey(alice, n)) tagMatches++;
  }
  // The payment tag is derived separately, so a note matches it only by the one-in-256 chance.
  assert.ok(tagMatches < 12, `${tagMatches} of 300 notes matched the payment tag`);
});

test("readNotes returns only notes for these keys, with their real sender", async () => {
  const mine = await sealNote(alice.metaAddress, "one", ctx), theirs = await sealNote(bob.metaAddress, "two", ctx);
  const log = (n: typeof mine, caller: Address, i: number) => ({ args: { stealthAccount: n.stealthAccount, caller, viewTag: n.viewTag, ciphertext: n.ciphertext, memo: n.memo }, blockNumber: 5n, transactionHash: toHex(i, { size: 32 }), logIndex: i });
  const client = { getLogs: async () => [log(mine, sender, 0), log(theirs, sender, 1), log(mine, other, 2)] } as unknown as PublicClient;
  const r = await readNotes(client, { announcer: other, recipient: alice, chainId: 56, fromBlock: 1n, toBlock: 9n });
  assert.equal(r.seen, 3);
  assert.deepEqual(r.notes.map((n) => [n.from, n.text]), [[sender, "one"]]);
});
