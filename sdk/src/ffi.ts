// Command-line bridge used by the Foundry tests (vm.ffi). Prints hex on stdout.
//
//   meta   <seedHex>                          -> metaAddress (5600)
//   derive <seedHex> <entropyHex>             -> publicKey (1952) || ciphertext (1088) || viewTag (1)
//   sign   <seedHex> <entropyHex> <hashHex>   -> publicKey (1952) || signature (3309)
//   verify <inputHex>                         -> 32-byte 1 or 0, for publicKey || message(32) || signature
//
// `sign` goes the long way round on purpose: the sender derives the one-time key from the
// public meta-address, then the recipient recovers the secret key from the announcement.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { deriveStealthPublicKey, generateRecipient, recoverStealthKey, sign } from "./stealth.ts";

const hex = (b: Uint8Array) => "0x" + Buffer.from(b).toString("hex");
const bytes = (s: string) => new Uint8Array(Buffer.from(s.replace(/^0x/, ""), "hex"));
const word = (ok: boolean) => "0x" + "0".repeat(63) + (ok ? "1" : "0");

const [cmd, a, b, c] = process.argv.slice(2);

if (cmd === "meta") {
  console.log(hex(generateRecipient(bytes(a!)).metaAddress));
} else if (cmd === "derive" || cmd === "sign") {
  const recipient = generateRecipient(bytes(a!));
  const { publicKey, announcement } = deriveStealthPublicKey(recipient.metaAddress, bytes(b!));
  if (cmd === "derive") {
    console.log(hex(Buffer.concat([publicKey, announcement.ciphertext, Uint8Array.of(announcement.viewTag)])));
  } else {
    const key = recoverStealthKey(recipient, announcement);
    if (!key) throw new Error("recipient could not recover the one-time key");
    if (hex(key.publicKey) !== hex(publicKey)) throw new Error("sender and recipient derived different keys");
    console.log(hex(Buffer.concat([publicKey, sign(bytes(c!), key)])));
  }
} else if (cmd === "verify") {
  const input = bytes(a!);
  if (input.length !== 1952 + 32 + 3309) {
    console.log(word(false));
  } else {
    const pk = input.subarray(0, 1952);
    const msg = input.subarray(1952, 1984);
    const sig = input.subarray(1984);
    let ok = false;
    try {
      ok = ml_dsa65.verify(sig, msg, pk);
    } catch {}
    console.log(word(ok));
  }
} else {
  throw new Error("unknown command");
}
