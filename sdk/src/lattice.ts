// Minimal ML-DSA-65 (FIPS 204) lattice arithmetic and key encodings.
// Only what key derivation needs; signing and verifying stay in @noble/post-quantum.
import { shake128, shake256 } from "@noble/hashes/sha3.js";

export const Q = 8380417;
export const N = 256;
export const K = 6; // rows of A, length of s2 / t
export const L = 5; // columns of A, length of s1
export const ETA = 4;
export const D = 13;
export const PK_LEN = 32 + K * 320; // 1952
export const SK_LEN = 32 + 32 + 64 + (L + K) * 128 + K * 416; // 4032

export type Poly = Int32Array; // 256 coefficients, canonical in [0, Q)
export type Vec = Poly[];

const mod = (a: number) => ((a % Q) + Q) % Q;
const mul = (a: number, b: number) => Number((BigInt(a) * BigInt(b)) % BigInt(Q));

// zetas[k] = 1753^bitrev8(k) mod q
const ZETAS = (() => {
  const z = new Int32Array(N);
  const pow = new Int32Array(N);
  pow[0] = 1;
  for (let i = 1; i < N; i++) pow[i] = mul(pow[i - 1]!, 1753);
  for (let k = 0; k < N; k++) {
    let r = 0;
    for (let b = 0; b < 8; b++) r |= ((k >> b) & 1) << (7 - b);
    z[k] = pow[r]!;
  }
  return z;
})();
const INV_N = 8347681; // 256^-1 mod q

export function ntt(p: Poly): Poly {
  const w = Int32Array.from(p);
  let m = 0;
  for (let len = 128; len >= 1; len >>= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      const z = ZETAS[++m]!;
      for (let j = start; j < start + len; j++) {
        const t = mul(z, w[j + len]!);
        w[j + len] = mod(w[j]! - t);
        w[j] = mod(w[j]! + t);
      }
    }
  }
  return w;
}

export function intt(p: Poly): Poly {
  const w = Int32Array.from(p);
  let m = N;
  for (let len = 1; len < N; len <<= 1) {
    for (let start = 0; start < N; start += 2 * len) {
      const z = Q - ZETAS[--m]!;
      for (let j = start; j < start + len; j++) {
        const t = w[j]!;
        w[j] = mod(t + w[j + len]!);
        w[j + len] = mul(z, mod(t - w[j + len]!));
      }
    }
  }
  for (let i = 0; i < N; i++) w[i] = mul(w[i]!, INV_N);
  return w;
}

export const addPoly = (a: Poly, b: Poly): Poly => a.map((x, i) => mod(x + b[i]!));
export const addVec = (a: Vec, b: Vec): Vec => a.map((p, i) => addPoly(p, b[i]!));
/** Lift a small signed polynomial into [0, Q). */
export const lift = (p: Int8Array | Int32Array): Poly => Int32Array.from(p, mod);

/** ExpandA (FIPS 204 Alg 32): the public matrix, already in the NTT domain. */
export function expandA(rho: Uint8Array): Poly[][] {
  const A: Poly[][] = [];
  for (let r = 0; r < K; r++) {
    const row: Poly[] = [];
    for (let s = 0; s < L; s++) {
      const xof = shake128.create().update(rho).update(Uint8Array.of(s, r));
      const out = new Int32Array(N);
      let j = 0;
      while (j < N) {
        const buf = xof.xof(168);
        for (let i = 0; i + 3 <= buf.length && j < N; i += 3) {
          const z = buf[i]! | (buf[i + 1]! << 8) | ((buf[i + 2]! & 0x7f) << 16);
          if (z < Q) out[j++] = z;
        }
      }
      row.push(out);
    }
    A.push(row);
  }
  return A;
}

/** t = A·s1 + s2, with small s1 (length L) and s2 (length K). */
export function computeT(A: Poly[][], s1: Int8Array[], s2: Int8Array[]): Vec {
  const s1Hat = s1.map((p) => ntt(lift(p)));
  return A.map((row, r) => {
    const acc = new Int32Array(N);
    for (let s = 0; s < L; s++) for (let i = 0; i < N; i++) acc[i] = mod(acc[i]! + mul(row[s]![i]!, s1Hat[s]![i]!));
    return addPoly(intt(acc), lift(s2[r]!));
  });
}

/** Power2Round (FIPS 204 Alg 35): t = t1·2^13 + t0, t0 in (-2^12, 2^12]. */
export function power2Round(t: Vec): { t1: Vec; t0: Vec } {
  const t1: Vec = [];
  const t0: Vec = [];
  for (const p of t) {
    const hi = new Int32Array(N);
    const lo = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      let r0 = p[i]! & ((1 << D) - 1);
      if (r0 > 1 << (D - 1)) r0 -= 1 << D;
      lo[i] = r0;
      hi[i] = (p[i]! - r0) >> D;
    }
    t1.push(hi);
    t0.push(lo);
  }
  return { t1, t0 };
}

/** Little-endian bit packing of non-negative values, `bits` bits each. */
function pack(values: ArrayLike<number>, bits: number): Uint8Array {
  const out = new Uint8Array((values.length * bits) / 8);
  let acc = 0n;
  let nb = 0;
  let o = 0;
  for (let i = 0; i < values.length; i++) {
    acc |= BigInt(values[i]!) << BigInt(nb);
    nb += bits;
    while (nb >= 8) {
      out[o++] = Number(acc & 0xffn);
      acc >>= 8n;
      nb -= 8;
    }
  }
  return out;
}
function unpack(bytes: Uint8Array, bits: number, count: number): Int32Array {
  const out = new Int32Array(count);
  let acc = 0n;
  let nb = 0;
  let o = 0;
  const mask = (1n << BigInt(bits)) - 1n;
  for (let i = 0; i < count; i++) {
    while (nb < bits) {
      acc |= BigInt(bytes[o++]!) << BigInt(nb);
      nb += 8;
    }
    out[i] = Number(acc & mask);
    acc >>= BigInt(bits);
    nb -= bits;
  }
  return out;
}
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) (out.set(p, o), (o += p.length));
  return out;
};

/** pkEncode (Alg 22): rho || t1 at 10 bits per coefficient. */
export const encodePk = (rho: Uint8Array, t1: Vec) => concat(rho, ...t1.map((p) => pack(p, 10)));

/** skEncode (Alg 24). Throws if a secret coefficient is outside [-eta, eta]. */
export function encodeSk(rho: Uint8Array, key: Uint8Array, tr: Uint8Array, s1: Int8Array[], s2: Int8Array[], t0: Vec) {
  const eta = (p: Int8Array) => {
    for (const c of p) if (c < -ETA || c > ETA) throw new Error("secret coefficient outside [-eta, eta]");
    return pack(Array.from(p, (c) => ETA - c), 4);
  };
  return concat(rho, key, tr, ...s1.map(eta), ...s2.map(eta), ...t0.map((p) => pack(Array.from(p, (c) => (1 << (D - 1)) - c), 13)));
}

export const trOf = (pk: Uint8Array) => shake256(pk, { dkLen: 64 });

/** Unrounded t, 23 bits per coefficient (K·736 = 4416 bytes). Used only in meta-addresses. */
export const encodeT = (t: Vec) => concat(...t.map((p) => pack(p, 23)));
export function decodeT(bytes: Uint8Array): Vec {
  if (bytes.length !== K * 736) throw new Error("bad t length");
  const t: Vec = [];
  for (let r = 0; r < K; r++) {
    const p = unpack(bytes.subarray(r * 736, (r + 1) * 736), 23, N);
    for (const c of p) if (c >= Q) throw new Error("t coefficient out of range");
    t.push(p);
  }
  return t;
}

/**
 * Deterministic small vector with coefficients uniform in [-bound, bound] for bound = 2.
 * Rejection-samples nibbles of SHAKE256(seed || index), as FIPS 204 RejBoundedPoly does for eta = 2.
 */
export function sampleSmall(seed: Uint8Array, count: number, offset = 0): Int8Array[] {
  const out: Int8Array[] = [];
  for (let n = 0; n < count; n++) {
    const xof = shake256.create().update(seed).update(Uint8Array.of((offset + n) & 0xff, (offset + n) >> 8));
    const p = new Int8Array(N);
    let j = 0;
    while (j < N) {
      for (const b of xof.xof(136)) {
        for (const nib of [b & 15, b >> 4]) if (nib < 15 && j < N) p[j++] = 2 - (nib % 5);
      }
    }
    out.push(p);
  }
  return out;
}

export const addSmall = (a: Int8Array[], b: Int8Array[]) => a.map((p, i) => p.map((c, j) => c + b[i]![j]!));
export { concat };
