// Private notes: a short text only one registered user can read, carried by the same announcer
// that carries payments. Nothing new is deployed and no money moves.
//
// The sender encapsulates to the recipient's published ML-KEM-768 key, which yields a secret only
// the two of them can compute, and encrypts the text under it with AES-256-GCM. The announcement
// names a fixed marker account instead of a one-time account, so payment scanners skip it and
// note readers can ask for notes alone.
//
// What the chain shows: who sent a note (their wallet pays the network fee), when, and roughly how
// long it is (the text is padded to a multiple of 128 bytes). Not who it is for, and not the text.
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { getAbiItem, getAddress, hexToBytes, keccak256, stringToBytes, toHex, type Address, type Hex, type PublicClient } from "viem";
import { announcerAbi } from "./account.ts";
import { concat } from "./lattice.ts";
import { fetchRange, type RangeOptions } from "./scanner.ts";
import { KEM_CT_LEN, META_LEN, T_LEN, viewSecret, type RecipientKeys } from "./stealth.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const h = (dkLen: number, ...parts: Uint8Array[]) => shake256(concat(...parts), { dkLen });

/** The account every note names. Nobody holds a key for it; it only marks an announcement as a note. */
export const NOTE_ACCOUNT: Address = getAddress(("0x" + keccak256(stringToBytes("wraith/v1/note")).slice(-40)) as Hex);
/** Longest text a note carries, in UTF-8 bytes. */
export const NOTE_MAX_BYTES = 1000;
const VERSION = 1;
const BLOCK = 128;

export type SealedNote = { stealthAccount: Address; viewTag: Hex; ciphertext: Hex; memo: Hex };
export type NoteContext = { chainId: number | bigint; sender: Address };

function derive(sharedSecret: Uint8Array, ciphertext: Uint8Array, metaAddress: Uint8Array) {
  const bind = concat(sharedSecret, ciphertext, h(32, metaAddress));
  return { key: h(32, enc("wraith/v1/note-key"), bind), nonce: h(12, enc("wraith/v1/note-nonce"), bind), viewTag: h(1, enc("wraith/v1/note-tag"), bind)[0]! };
}

// The sender's address and the chain are sealed in with the text. A copy of the note published
// by another wallet, or on another chain, does not open, so the sender shown is the real one.
const bound = (c: NoteContext) => concat(enc("wraith/v1/note"), hexToBytes(toHex(BigInt(c.chainId), { size: 8 })), hexToBytes(c.sender));
// TypeScript's Web Crypto types want a plain ArrayBuffer behind every array.
const bytes = (a: Uint8Array) => new Uint8Array(a) as Uint8Array<ArrayBuffer>;
const aes = (key: Uint8Array, use: "encrypt" | "decrypt") => crypto.subtle.importKey("raw", bytes(key), "AES-GCM", false, [use]);

/** How many UTF-8 bytes a text takes. A note may carry up to NOTE_MAX_BYTES. */
export const noteBytes = (text: string) => enc(text).length;

/** Sender: seal a text for the owner of `metaAddress`. `sender` must be the wallet that will publish it. */
export async function sealNote(metaAddress: Uint8Array, text: string, context: NoteContext, entropy?: Uint8Array): Promise<SealedNote> {
  if (metaAddress.length !== META_LEN) throw new Error("bad meta-address length");
  const body = enc(text);
  if (body.length === 0) throw new Error("a note needs some text");
  if (body.length > NOTE_MAX_BYTES) throw new Error(`a note carries at most ${NOTE_MAX_BYTES} bytes`);
  // Two bytes of length, the text, then zeros up to the next multiple of 128.
  const padded = new Uint8Array(Math.ceil((2 + body.length) / BLOCK) * BLOCK);
  new DataView(padded.buffer).setUint16(0, body.length);
  padded.set(body, 2);
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(metaAddress.subarray(T_LEN), entropy);
  const d = derive(sharedSecret, cipherText, metaAddress);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: bytes(d.nonce), additionalData: bytes(bound(context)) }, await aes(d.key, "encrypt"), padded));
  return { stealthAccount: NOTE_ACCOUNT, viewTag: toHex(d.viewTag, { size: 1 }), ciphertext: toHex(cipherText), memo: toHex(concat(Uint8Array.of(VERSION), sealed)) };
}

/** Recipient: open a note. Undefined when it is for someone else, was altered, or was not published by `sender`. */
export async function openNote(recipient: RecipientKeys, note: { viewTag: number; ciphertext: Uint8Array; memo: Uint8Array }, context: NoteContext): Promise<string | undefined> {
  if (note.ciphertext.length !== KEM_CT_LEN || note.memo.length < 1 + BLOCK + 16 || note.memo[0] !== VERSION) return undefined;
  const d = derive(viewSecret(recipient, note.ciphertext), note.ciphertext, recipient.metaAddress);
  if (d.viewTag !== note.viewTag) return undefined;
  try {
    const padded = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(d.nonce), additionalData: bytes(bound(context)) }, await aes(d.key, "decrypt"), bytes(note.memo.subarray(1))));
    const length = new DataView(padded.buffer).getUint16(0);
    if (length === 0 || 2 + length > padded.length) return undefined;
    return new TextDecoder("utf-8", { fatal: true }).decode(padded.subarray(2, 2 + length));
  } catch {
    return undefined;
  }
}

export type ReceivedNote = { from: Address; text: string; blockNumber: bigint; txHash: Hex; logIndex: number };

const event = getAbiItem({ abi: announcerAbi, name: "Announcement" });

/**
 * Recipient: read every note addressed to these keys. All matching happens here; the node is asked
 * only for every note in a block range, the same request whoever is asking.
 */
export async function readNotes(
  client: PublicClient,
  p: { announcer: Address; recipient: RecipientKeys; chainId: number | bigint; fromBlock: bigint; toBlock: bigint } & RangeOptions,
): Promise<{ notes: ReceivedNote[]; seen: number }> {
  const logs = await fetchRange((fromBlock, toBlock) => client.getLogs({ address: p.announcer, event, args: { stealthAccount: NOTE_ACCOUNT }, fromBlock, toBlock }), p);
  const notes: ReceivedNote[] = [];
  for (const log of logs) {
    const { caller, viewTag, ciphertext, memo } = log.args;
    if (!caller || !viewTag || !ciphertext || !memo) continue;
    const text = await openNote(p.recipient, { viewTag: parseInt(viewTag.slice(2), 16), ciphertext: hexToBytes(ciphertext), memo: hexToBytes(memo) }, { chainId: p.chainId, sender: caller });
    if (text !== undefined) notes.push({ from: caller, text, blockNumber: log.blockNumber!, txHash: log.transactionHash!, logIndex: log.logIndex! });
  }
  return { notes, seen: logs.length };
}
