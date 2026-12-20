> 中文版：[DESIGN.md](DESIGN.md)

# Wraith: post-quantum stealth accounts for BNB Chain

Status 2026-12-20: the core cryptography is tested (`sdk/`, 6/6 tests). The contracts, scanner, relayer and app described below are built, and the contracts are deployed on BNB Chain mainnet; the [README](README.en.md) says what runs where. The `0x71` precompile is not active on mainnet, so spending with these keys on chain has only been run against a local stand-in.

## The problem

Stealth addresses (ERC-5564, Umbra, Fluidkey) let someone be paid at a fresh address nobody can link to them. They rest on elliptic-curve maths. A quantum computer breaks that maths, and for privacy the break is retroactive: the recipient's public meta-address is on-chain forever, so anyone who records the chain today can later recover the viewing key and link every past payment. A signature scheme can be migrated before quantum computers arrive. Privacy that was recorded cannot.

The draft standard ERC-8441 (Aug 2026) fixes half of this: it adds ML-KEM to the announcement so payments cannot be discovered by a quantum adversary. It leaves spending on secp256k1 and says a post-quantum spending key needs "a later and separate migration".

BNB Chain's Hooke hardfork (BEP-736; BSC testnet 2026-12-21 06:30 UTC, mainnet targeted mid to late January 2027) adds a precompile at `0x71` that verifies standard ML-DSA-65 signatures for 9,000 gas. That makes the missing half buildable.

## What is new

One-time stealth spending keys that a sender can derive from public information and that verify under the unmodified ML-DSA-65 verifier, so they work with the chain precompile as shipped.

This is hard because ML-DSA public keys are rounded, and rounding breaks the "add an offset to the public key" trick stealth addresses rely on. Earlier work either changes the verifier (Eaton, Stebila, Stracovsky 2021), leaves the signature scheme unspecified (Mikić et al. 2025), or supports only hardened derivation (Project Eleven 2026, Quantus QIP-0002).

The construction:

1. Everyone shares one public matrix `A`, expanded from a fixed nothing-up-my-sleeve seed.
2. The recipient samples spending secrets `s1, s2` with coefficients in [-2, 2] and publishes the **unrounded** `t = A·s1 + s2` plus an ML-KEM-768 key. This is the meta-address (5,600 bytes).
3. The sender encapsulates to the ML-KEM key, derives a small offset `h1, h2` in [-2, 2] from the shared secret, computes `t' = t + A·h1 + h2`, and only then rounds. The result is a standard 1,952-byte ML-DSA-65 public key.
4. The recipient decapsulates, derives the same offset, and holds `s1+h1, s2+h2`. These stay inside ML-DSA-65's [-4, 4] bound, so the one-time secret key is a well-formed FIPS 204 secret key. Any standard signer signs with it and any standard verifier accepts the result.

Halving the secret range is what makes the sum land inside the standard bound. To our knowledge this combination is new; the closest work to check before claiming it publicly is Blockstream's DilithiumRKS (ePrint 2026/1628, HD wallets) and SPIRIT (CCS 2023, stealth signatures from Dilithium and Kyber).

## What is built

| Piece | What it does |
|---|---|
| `sdk/` (TypeScript) | Meta-address generation, sender derivation, recipient scanning, signing. |
| `MetaRegistry` | Maps an account to the hash of its meta-address and emits the full bytes in an event. |
| `Announcer` | Emits the 1,088-byte ML-KEM ciphertext, a 1-byte view tag and the stealth address. ERC-5564-shaped. |
| `StealthAccount` + factory | Counterfactual CREATE2 smart account keyed on `keccak256(stealthPublicKey)`. Spends are authorized by `0x71`. Implements ERC-1271. No ECDSA owner anywhere. |
| Relayer | Submits the first spend so the recipient never funds the stealth account from a linked wallet. Paid from a small BNB stipend the sender attaches. Runs with the local demo only; none is hosted. |
| Scanner (`sdk/src/scanner.ts`) | Watches announcements, filters by view tag, recovers keys locally. |
| Web app (`app/`) | Send to a meta-address, watch it arrive, spend it with a post-quantum signature. Live at [wraithbnb.com](https://wraithbnb.com) on mainnet, where the spend step is off until `0x71` is active. |

## Hackathon fit

There is no general or post-quantum prize; every prize belongs to a sponsor track, and whether one project may enter several is not stated.

- **Zama ($10K), primary.** Pay a stealth account in cUSDC (ERC-7984). The amount is hidden by FHE, the recipient by the stealth derivation, and spending is authorized by ML-DSA. FHE is lattice-based too, so the whole payment is post-quantum. Zama's user decryption accepts contract accounts through ERC-1271 with a 250,000-gas cap; an ML-DSA check through `0x71` costs about 53k calldata plus 9k, so it should fit. This is inferred from SDK source and not yet tested.
- **Nym ($10K), secondary.** Route announcement scanning and spend submission through the mixnet so IP and timing do not undo the stealth. Needs the track's routing report.

## Caveats that must be stated

1. No formal security proof for this exact scheme. An independent review found it correct and found no attack, with a random-oracle proof sketch only.
2. Security is below ML-DSA-65's nominal category 3: roughly 160–170 bits classical by interpolation, not yet run through the lattice estimator.
3. The shared matrix concentrates risk: one lattice precomputation applies to every user.
4. A leaked one-time secret key plus the viewing key or the sender's knowledge reveals the master spending key. ERC-5564 has the same property.
5. Key generation is not FIPS 204 key generation. Verification is.
6. Single-hop derivation only.
7. Gas funding, timing and amounts can still link payments. The relayer and the Zama and Nym integrations address these; they are not solved by the cryptography.
8. Unaudited; side channels unaddressed. Stand-in tokens only.

## Verified so far

- Hand-built keys from this code reproduce the reference library's public key byte for byte.
- Sender-derived and recipient-derived one-time public keys match across 25 runs, and signatures verify under `@noble/post-quantum` ML-DSA-65 (the library BNB's own demo uses).
- Foreign recipients are rejected; one-time keys of one recipient show no coefficient correlation.

Not yet verified: the on-chain precompile (on BNB testnet from Dec 21, not active on mainnet), the Zama ERC-1271 path, and anything involving the Nym SDK.

## Sources

- BEP-736: https://github.com/bnb-chain/BEPs/blob/HEAD/BEPs/BEP-736.md
- BNB demo account: https://github.com/bnb-chain/erc4337-pqc-wallet-demo
- ERC-8441: https://eips.ethereum.org/EIPS/eip-8441
- Post-quantum threats to Ethereum privacy: https://ethresear.ch/t/post-quantum-threats-to-ethereum-privacy/24450
- Mikić et al., Post-Quantum Stealth Address Protocols: https://arxiv.org/abs/2501.13733
- Eaton, Stebila, Stracovsky, key blinding: https://eprint.iacr.org/2021/963
- SPIRIT: https://eprint.iacr.org/2023/1148
- Blockstream lattice signatures: https://blog.blockstream.com/lattice-signatures-for-bitcoin/
- Project Eleven lattice HD wallets: https://eprint.iacr.org/2026/380
