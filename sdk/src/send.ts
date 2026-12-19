// Build one private send: the real payment plus decoys, in random order.
// Every output is a fresh one-time account with an encrypted amount; decoys carry zero.
// An observer sees N identical-looking outputs and cannot tell which one holds the money.
import { toHex, type Address, type Hex } from "viem";
import { stealthAddress } from "./account.ts";
import { deriveStealthPublicKey, sealMemo } from "./stealth.ts";

export type Encrypt = (args: { contract: Address; user: Address; values: bigint[] }) => Promise<{ handles: Hex[]; inputProof: Hex }>;

export type RouterOutput = { stealthAccount: Address; viewTag: Hex; ciphertext: Hex; memo: Hex; amount: Hex };

function shuffle<T>(items: T[]): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.getRandomValues(new Uint32Array(1))[0]! % (i + 1);
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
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
