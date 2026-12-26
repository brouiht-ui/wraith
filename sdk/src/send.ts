// Build one private send: the real payment plus decoys, in random order.
// Every output is a fresh one-time account with an encrypted amount; decoys carry zero.
// An observer sees N identical-looking outputs and cannot tell which one holds the money.
import { toHex, type Address, type Hex } from "viem";
import { stealthAddress } from "./account.ts";
import { deriveStealthPublicKey, sealMemo } from "./stealth.ts";

export type Encrypt = (args: { contract: Address; user: Address; values: bigint[] }) => Promise<{ handles: Hex[]; inputProof: Hex }>;

export type RouterOutput = { stealthAccount: Address; viewTag: Hex; ciphertext: Hex; memo: Hex; amount: Hex };

/** A whole number from 0 up to but not including `n`, every one equally likely. */
function randomBelow(n: number): number {
  // Taking a random 32-bit number modulo n favours the low results slightly. Throwing away
  // the few draws that fall in the uneven top end removes that.
  const fair = Math.floor(0x1_0000_0000 / n) * n;
  const word = new Uint32Array(1);
  do crypto.getRandomValues(word); while (word[0]! >= fair);
  return word[0]! % n;
}

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = randomBelow(i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/**
 * Choose `count` receiving keys to act as cover. Different people are used for as long as
 * there are enough of them, each equally likely: the same key twice in one payment makes the
 * crowd it hides in smaller than it looks. `others` should already leave out the payee and
 * the payer. `lastResort` (for example the payer's own key) is only drawn from when `others`
 * runs out, and only when both run out is anyone used twice.
 */
export function pickDecoys<T extends string | Uint8Array>(others: T[], count: number, lastResort: T[] = []): T[] {
  const id = (x: T) => (typeof x === "string" ? x.toLowerCase() : toHex(x));
  const distinct = (items: T[], seen: Set<string>) => items.filter((x) => !seen.has(id(x)) && !!seen.add(id(x)));
  const seen = new Set<string>();
  const first = shuffle(distinct(others, seen));
  const second = shuffle(distinct(lastResort, seen));
  const picked = [...first, ...second].slice(0, count);
  if (picked.length === 0) return picked;
  const pool = [...picked];
  while (picked.length < count) picked.push(pool[randomBelow(pool.length)]!);
  return picked;
}

/** One output for `meta` (a published receiving key) carrying `amount` in the memo. */
export function outputFor(factory: Address, accountCreationCode: Hex, meta: Uint8Array, amount: bigint) {
  const d = deriveStealthPublicKey(meta);
  return {
    stealthAccount: stealthAddress(factory, accountCreationCode, d.publicKey),
    viewTag: toHex(d.announcement.viewTag, { size: 1 }),
    ciphertext: toHex(d.announcement.ciphertext),
    memo: toHex(sealMemo(amount, d.memoKey)),
  };
}

/**
 * @param sender   who will call the router (the amounts are bound to this address)
 * @param decoys   receiving keys of other users; each gets a zero-value one-time account
 */
export async function buildSend(args: {
  encrypt: Encrypt; router: Address; factory: Address; accountCreationCode: Hex; sender: Address;
  recipient: Uint8Array; amount: bigint; decoys: Uint8Array[];
}): Promise<{ outputs: RouterOutput[]; inputProof: Hex; realAccount: Address }> {
  const real = { ...outputFor(args.factory, args.accountCreationCode, args.recipient, args.amount), value: args.amount };
  const all = shuffle([real, ...args.decoys.map((m) => ({ ...outputFor(args.factory, args.accountCreationCode, m, 0n), value: 0n }))]);
  const { handles, inputProof } = await args.encrypt({ contract: args.router, user: args.sender, values: all.map((o) => o.value) });
  const outputs = all.map(({ value: _value, ...o }, i) => ({ ...o, amount: handles[i]! }));
  return { outputs, inputProof, realAccount: real.stealthAccount };
}
