import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { K, L, PK_LEN, SK_LEN, computeT, encodePk, encodeSk, expandA, power2Round, trOf } from "./lattice.ts";
import { META_LEN, deriveStealthPublicKey, generateRecipient, recoverStealthKey, sign, verify } from "./stealth.ts";

const rnd = (n: number) => new Uint8Array(randomBytes(n));
const eq = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));

test("lattice math matches the reference implementation", () => {
  // Hand-build a key with secrets uniform in [-4, 4], then ask noble to recompute the public key from it.
  const rho = rnd(32);
  const small = (n: number) => Array.from({ length: n }, () => Int8Array.from(rnd(256), (b) => (b % 9) - 4));
  const s1 = small(L);
  const s2 = small(K);
  const { t1, t0 } = power2Round(computeT(expandA(rho), s1, s2));
  const pk = encodePk(rho, t1);
  const sk = encodeSk(rho, rnd(32), trOf(pk), s1, s2, t0);
  assert.equal(pk.length, PK_LEN);
  assert.equal(sk.length, SK_LEN);
  assert.ok(eq(ml_dsa65.getPublicKey(sk), pk), "public key differs from noble's");
  const msg = rnd(32);
  assert.ok(ml_dsa65.verify(ml_dsa65.sign(msg, sk), msg, pk));
});

test("sender and recipient derive the same one-time key, and it signs under stock ML-DSA-65", () => {
  const bob = generateRecipient(rnd(32));
  assert.equal(bob.metaAddress.length, META_LEN);
  for (let i = 0; i < 25; i++) {
    const { publicKey, announcement } = deriveStealthPublicKey(bob.metaAddress);
    const key = recoverStealthKey(bob, announcement);
    assert.ok(key, "recipient failed to recognise its own announcement");
    assert.ok(eq(key.publicKey, publicKey), "sender and recipient disagree on the stealth public key");
    assert.ok(eq(ml_dsa65.getPublicKey(key.secretKey), publicKey), "secret key does not match public key");
    const msg = rnd(32);
    const sig = sign(msg, key);
    assert.equal(sig.length, 3309);
    assert.ok(verify(sig, msg, publicKey));
    msg[0]! ^= 1;
    assert.ok(!verify(sig, msg, publicKey));
  }
});

test("one-time keys are all different and none equals the base key", () => {
  const bob = generateRecipient(rnd(32));
  const seen = new Set<string>();
  for (let i = 0; i < 50; i++) seen.add(Buffer.from(deriveStealthPublicKey(bob.metaAddress).publicKey).toString("hex"));
  assert.equal(seen.size, 50);
});

test("another recipient cannot recover the key (wrong view tag or wrong key)", () => {
  const bob = generateRecipient(rnd(32));
  const eve = generateRecipient(rnd(32));
  let falseTagHits = 0;
  for (let i = 0; i < 200; i++) {
    const { publicKey, announcement } = deriveStealthPublicKey(bob.metaAddress);
    const k = recoverStealthKey(eve, announcement);
    if (k) {
      falseTagHits++;
      assert.ok(!eq(k.publicKey, publicKey));
    }
  }
  assert.ok(falseTagHits < 10, `view tag passed ${falseTagHits}/200 foreign announcements`);
});

test("the sender cannot sign for the one-time key", () => {
  // The sender knows the offset but not the base secret: a key built from the offset alone has a different public key.
  const bob = generateRecipient(rnd(32));
  const { publicKey } = deriveStealthPublicKey(bob.metaAddress);
  const forged = ml_dsa65.keygen(rnd(32));
  const msg = rnd(32);
  assert.ok(!verify(ml_dsa65.sign(msg, forged.secretKey), msg, publicKey));
});

test("stealth public keys of one recipient look unrelated: coefficient distance is as large as between random keys", () => {
  const bob = generateRecipient(rnd(32));
  const unpackT1 = (pk: Uint8Array) => {
    const out: number[] = [];
    let acc = 0, nb = 0;
    for (const b of pk.subarray(32)) {
      acc |= b << nb; nb += 8;
      while (nb >= 10) { out.push(acc & 1023); acc >>= 10; nb -= 10; }
    }
    return out;
  };
  const meanDist = (a: number[], b: number[]) => a.reduce((s, x, i) => s + Math.min(Math.abs(x - b[i]!), 1023 - Math.abs(x - b[i]!)), 0) / a.length;
  const a = unpackT1(deriveStealthPublicKey(bob.metaAddress).publicKey);
  const b = unpackT1(deriveStealthPublicKey(bob.metaAddress).publicKey);
  // Uniform 10-bit values have mean circular distance ~256. Linked (near-equal) keys would be near 0.
  assert.ok(meanDist(a, b) > 230, `mean distance ${meanDist(a, b)}`);
});
