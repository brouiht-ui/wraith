// Post-quantum stealth addresses whose one-time keys verify under unmodified ML-DSA-65.
//
// Recipient publishes a meta-address: an ML-KEM-768 key (viewing) and an UNROUNDED lattice key
// t = A·s1 + s2 (spending) with secrets in [-2, 2], under a matrix A shared by everyone.
// A sender encapsulates to the viewing key, derives a small offset (h1, h2) in [-2, 2] from the
// shared secret, and computes t' = t + A·h1 + h2. Rounding t' gives a standard ML-DSA-65 public key.
// Only the recipient knows s1 + h1 and s2 + h2, which stay inside ML-DSA-65's [-4, 4] bound, so the
// one-time secret key is a well-formed FIPS 204 key and any standard verifier accepts its signatures.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { shake256 } from "@noble/hashes/sha3.js";
import { K, L, addSmall, addVec, computeT, concat, decodeT, encodePk, encodeSk, encodeT, expandA, power2Round, sampleSmall, trOf } from "./lattice.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const h = (dkLen: number, ...parts: Uint8Array[]) => shake256(concat(...parts), { dkLen });

/** Nothing-up-my-sleeve seed for the matrix every user shares. */
export const RHO_STAR = h(32, enc("wraith/v1/shared-matrix-seed"));
let _A: ReturnType<typeof expandA> | undefined;
const A = () => (_A ??= expandA(RHO_STAR));

export const KEM_PK_LEN = 1184;
export const KEM_CT_LEN = 1088;
export const T_LEN = K * 736; // 4416
export const META_LEN = T_LEN + KEM_PK_LEN; // 5600

export type RecipientKeys = { seed: Uint8Array; metaAddress: Uint8Array };
export type Announcement = { ciphertext: Uint8Array; viewTag: number };
export type StealthKey = { publicKey: Uint8Array; secretKey: Uint8Array; memoKey?: Uint8Array };

function spendSecrets(seed: Uint8Array) {
  const s = h(64, enc("wraith/v1/spend"), seed);
  return { s1: sampleSmall(s, L, 0), s2: sampleSmall(s, K, L) };
}
const _kem = new WeakMap<Uint8Array, ReturnType<typeof ml_kem768.keygen>>();
function kemKeys(seed: Uint8Array) {
  let k = _kem.get(seed);
  if (!k) _kem.set(seed, (k = ml_kem768.keygen(h(64, enc("wraith/v1/view"), seed))));
  return k;
}

/** Recipient: the secret a sender sealed into an ML-KEM ciphertext for these keys. Notes are opened with it. */
export const viewSecret = (recipient: RecipientKeys, ciphertext: Uint8Array) => ml_kem768.decapsulate(ciphertext, kemKeys(recipient.seed).secretKey);

/** Recipient: derive the published meta-address from a 32-byte master seed. */
export function generateRecipient(seed: Uint8Array): RecipientKeys {
  if (seed.length !== 32) throw new Error("seed must be 32 bytes");
  const { s1, s2 } = spendSecrets(seed);
  const t = computeT(A(), s1, s2);
  return { seed, metaAddress: concat(encodeT(t), kemKeys(seed).publicKey) };
}

/** Everything both sides derive from the KEM shared secret. Bound to the ciphertext and the meta-address. */
function derive(sharedSecret: Uint8Array, ciphertext: Uint8Array, metaAddress: Uint8Array) {
  const bind = concat(sharedSecret, ciphertext, h(32, metaAddress), RHO_STAR);
  const offsetSeed = h(64, enc("wraith/v1/offset"), bind);
  return {
    h1: sampleSmall(offsetSeed, L, 0),
    h2: sampleSmall(offsetSeed, K, L),
    viewTag: h(1, enc("wraith/v1/view-tag"), bind)[0]!,
    memoKey: h(32, enc("wraith/v1/memo"), bind),
  };
}

function stealthPublicKey(metaAddress: Uint8Array, h1: Int8Array[], h2: Int8Array[]) {
  const t = decodeT(metaAddress.subarray(0, T_LEN));
  const tPrime = addVec(t, computeT(A(), h1, h2));
  const { t1, t0 } = power2Round(tPrime);
  return { publicKey: encodePk(RHO_STAR, t1), t0 };
}

/** Sender: derive a one-time ML-DSA-65 public key for the recipient, plus the announcement to publish. */
export function deriveStealthPublicKey(metaAddress: Uint8Array, entropy?: Uint8Array): { publicKey: Uint8Array; announcement: Announcement; memoKey: Uint8Array } {
  if (metaAddress.length !== META_LEN) throw new Error("bad meta-address length");
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(metaAddress.subarray(T_LEN), entropy);
  const d = derive(sharedSecret, cipherText, metaAddress);
  return { publicKey: stealthPublicKey(metaAddress, d.h1, d.h2).publicKey, announcement: { ciphertext: cipherText, viewTag: d.viewTag }, memoKey: d.memoKey };
}

/**
 * The registry checks only the length of a receiving key. True when one can really be paid to,
 * so a junk entry is never picked as a decoy, where it would make the whole payment fail.
 */
export function usableMetaAddress(metaAddress: Uint8Array): boolean {
  try {
    deriveStealthPublicKey(metaAddress);
    return true;
  } catch {
    return false;
  }
}

/**
 * Recipient: test an announcement. Returns the one-time key pair if it is ours, otherwise undefined.
 * `expectedPublicKeyHash`-style filtering is the caller's job; the view tag rejects 255/256 of foreign announcements.
 */
export function recoverStealthKey(recipient: RecipientKeys, announcement: Announcement): StealthKey | undefined {
  const ss = ml_kem768.decapsulate(announcement.ciphertext, kemKeys(recipient.seed).secretKey);
  const d = derive(ss, announcement.ciphertext, recipient.metaAddress);
  if (d.viewTag !== announcement.viewTag) return undefined;
  const { s1, s2 } = spendSecrets(recipient.seed);
  const { publicKey, t0 } = stealthPublicKey(recipient.metaAddress, d.h1, d.h2);
  // Per-key signing seed K, reproducible from the master seed and never shared with the sender.
  const signSeed = h(32, enc("wraith/v1/sign-seed"), recipient.seed, ss, announcement.ciphertext);
  const secretKey = encodeSk(RHO_STAR, signSeed, trOf(publicKey), addSmall(s1, d.h1), addSmall(s2, d.h2), t0);
  return { publicKey, secretKey, memoKey: d.memoKey };
}

/**
 * Memo: the amount the sender says they paid, readable only by the recipient. Each memo key is
 * used once, so a hash-derived pad is enough. The 8-byte tag catches corruption, not a lying
 * sender: the amount is a claim until the recipient checks the real encrypted balance.
 */
const MEMO_LEN = 16; // 8-byte amount + 8-byte tag
export function sealMemo(amount: bigint, memoKey: Uint8Array): Uint8Array {
  const body = new Uint8Array(8);
  new DataView(body.buffer).setBigUint64(0, amount);
  const pad = h(8, enc("wraith/v1/memo-pad"), memoKey);
  const ct = body.map((b, i) => b ^ pad[i]!);
  return concat(ct, h(8, enc("wraith/v1/memo-tag"), memoKey, ct));
}
export function openMemo(memo: Uint8Array, memoKey: Uint8Array): bigint | undefined {
  if (memo.length !== MEMO_LEN) return undefined;
  const ct = memo.subarray(0, 8);
  const tag = h(8, enc("wraith/v1/memo-tag"), memoKey, ct);
  if (!tag.every((b, i) => b === memo[8 + i])) return undefined;
  const pad = h(8, enc("wraith/v1/memo-pad"), memoKey);
  const body = ct.map((b, i) => b ^ pad[i]!);
  return new DataView(body.buffer, body.byteOffset, 8).getBigUint64(0);
}

export const sign = (message: Uint8Array, key: StealthKey) => ml_dsa65.sign(message, key.secretKey);
export const verify = (signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array) => ml_dsa65.verify(signature, message, publicKey);
