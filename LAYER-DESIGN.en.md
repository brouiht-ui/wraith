> 中文版：[LAYER-DESIGN.md](LAYER-DESIGN.md)

# The private balance layer for BNB

Design, 2026-12-18. The project is named Wraith ([@WraithBNB](https://x.com/WraithBNB)). An unrelated project, Wraith Protocol, uses the same word on other chains (see Prior art).

> **Bio:** The private balance for BNB. Deposit, send, swap and hold any token or stock with amounts and recipients hidden. No BN254, and nothing stored on-chain that a quantum computer can later unmask.

Status: the stealth-key cryptography is prototyped and passes 6/6 tests (`sdk/`, described in `DESIGN.en.md`). The encrypted-token patterns were first tried in an earlier internal prototype. Week 1 contracts (`contracts/`: `MetaRegistry`, `Announcer`, `StealthAccount`, `StealthAccountFactory`) are written and pass 9/9 local tests: a one-time account is paid an encrypted amount before it exists, then deployed by a relayer and spends with a real ML-DSA-65 signature from an SDK-derived key. The `0x71` precompile is stood in for locally by a mock that only repeats answers from the real off-chain verifier; the real precompile reaches BNB testnet on Dec 21 and is untested by us. `SendRouter` is also written and tested (13/13 total): one real payment among three encrypted-zero decoys, and a two-hop payment where a one-time account pays onward with change through a relayer. The relayer service (`relayer/`) and scanner (`sdk/src/scanner.ts`) are written and pass an end-to-end run on a local chain: send, scan (ignoring a stranger's payment and a spoof), then spend through the relayer over HTTP. That run uses plain BNB, not an encrypted token, because the local chain has no Zama contracts. `BatchSwap`, the stand-in `StockToken` and the confidential wrapper are written and tested (20/20 contract tests including one that only provisions the local stand-in stack): a batch reveals only its sum, trades once against a mock pool, and pays each depositor pro rata on ciphertext; it refunds when too few people join or the price floor is missed. Not built in this version: netting of opposite directions (section 6 describes it; the contract does one direction per batch), the PancakeSwap adapter, disclosure and decoy cover spends. The web app (`app/`, port 5312) now uses the encrypted token and was checked in a browser against the local demo chain (`npm run demo:chain`, then `npm run demo:app`): publish a receiving key, receive 250 private dollars hidden among three decoys, convert public dollars to private, pay a contact as four outputs, and pay onward from a received account through the relayer. Locally Zama's network is replaced by its own cleartext test stack (`sdk/src/fhe-local.ts`), so amounts are readable on the node; an end-to-end test covers this path (`relayer/test/private.test.ts`). Paying onward from a received account goes to a single new account without decoys. There is no swap screen and no disclosure yet. Deploy is scripted (`contracts/deploy.sh`) and was rehearsed on a local fork of BNB testnet. Update, Dec 20: the contracts are deployed on BNB Chain mainnet (chain 56), and the web app is live at [wraithbnb.com](https://wraithbnb.com) as a mainnet build with a browser-wallet connection and agent wallet screens, using Zama's relayer for encryption. On the live site, steps that encrypt or read an amount need a Zama API key set on the host, spending from a one-time account is off because `0x71` is not active on mainnet, and no relayer is hosted. Nothing is deployed on BNB testnet. The [README](README.en.md) has the addresses and the current state. Run everything with `npm run test:sdk`, `test:contracts`, `test:e2e`.

---

## 1. Why this, why now

Three things happened in the last two weeks.

1. **Dec 6: the Ethereum Foundation said BN254 should be treated as insecure**, including against ordinary (non-quantum) attackers. BN254 is the curve under Tornado Cash, Railgun and Privacy Pools. BNB's own Intelligent Privacy Pool is built on Privacy Pools. Umbra on Solana is mid-migration for the same reason.
2. **Dec 15: Zama's confidential tokens went live on BNB testnet**, mainnet planned Q1 2027. They hide balances and amounts. By Zama's own description they leave wallet addresses, token contracts and timing visible.
3. **Dec 21: BNB testnet activates a precompile (`0x71`) that verifies ML-DSA-65**, a NIST post-quantum signature, for 9,000 gas. Mainnet is targeted for mid to late January 2027.

So BNB now has hidden amounts with visible addresses, a privacy pool sitting on a flagged curve, and a brand-new post-quantum primitive nobody has used for privacy. This layer joins them: Zama hides the amount, our stealth accounts hide who holds it, and the new precompile authorizes spending.

It also matches what BNB has said it wants (docs "Privacy at Scale", the Dec 14 whitepaper): private holdings of tokenized stocks, institutional transfers, and "selective visibility" for auditors.

---

## 2. What a user does

| Action | What they do | What the chain shows |
|---|---|---|
| **Deposit** | Wrap a token into its encrypted form, then pay their own private balance | The deposit amount and depositing wallet (unavoidable at the edge) |
| **Receive** | Share one public "meta-address". Nothing else | A payment to a fresh one-time account nobody can tie to them |
| **Send** | Enter a meta-address and an amount | Several one-time accounts each receive *something*; nobody can tell which got paid or how much |
| **Swap** | Join the next batch for a pair | Only the batch total. Individual sizes stay encrypted |
| **Hold stocks** | Same as any token | Encrypted balances at unlinkable accounts |
| **Disclose** | Hand an auditor one receipt, or one viewing key | Nothing new on-chain for a receipt; one permission grant for a balance |
| **Withdraw** | Unwrap to any wallet | The withdrawal amount and destination (unavoidable at the edge) |

---

## 3. Architecture

Three mechanisms, each doing one job.

### 3.1 Hidden amounts: Zama encrypted tokens (ERC-7984)

Any BEP-20 is wrapped into a confidential token. Balances and transfer amounts are ciphertexts; the contract does arithmetic on them without decrypting. We use Zama's deployed stack on BNB testnet as is (`@fhevm/solidity` 0.14.9, OpenZeppelin confidential-contracts 0.5.3, `@zama-fhe/sdk` 3.9.2), the same versions already exercised in an earlier internal prototype.

Two properties of these tokens carry the whole design:

- **A transfer of zero looks identical to a transfer of a million.** Same events, same gas shape, same ciphertext size.
- **A transfer the sender cannot afford silently moves zero** instead of reverting.

### 3.2 Hidden holders: one-time post-quantum accounts

Each user publishes one meta-address (5,600 bytes: a lattice spending key and an ML-KEM-768 key). A sender derives a fresh ML-DSA-65 public key from it that only the recipient can sign for. The construction is specified and tested in `DESIGN.en.md`.

Each one-time key controls a smart account at a CREATE2 address computed from `keccak256(publicKey)`. The sender can compute that address and pay it before the account exists. The account has no ECDSA owner at all; every action is authorized by an ML-DSA-65 signature checked through `0x71`.

### 3.3 Hidden links: deniable edges

Stealth addresses alone hide *who* a recipient is, but the arrow from sender to that address is still public. Umbra hides the arrow with a shared pool and zero-knowledge proofs. We hide it a different way that needs no proof system:

**Every send pays `k` one-time accounts at once (default `k = 4`). One receives the real amount, the rest receive an encrypted zero.** The other `k − 1` are real one-time accounts of other registered users, derived from their public meta-addresses, so they are indistinguishable from the true recipient. An observer sees four arrows and cannot tell which carries value.

This compounds. After two hops, a deposit could have reached any of 16 accounts; after three, 64. Anyone can also emit zero-value sends at any time as cover traffic, and those are indistinguishable from real ones.

The trade against a pooled design: the anonymity set per hop is `k`, not "everyone in the pool". The gain: no SNARK, no trusted setup, no curve to break, and it works on Zama's tokens unmodified.

---

## 4. Contracts

| Contract | Job | Notes |
|---|---|---|
| `MetaRegistry` | Publishes a user's meta-address | Stores the hash, emits the 5,600 bytes in an event. Also the source of decoy recipients |
| `Announcer` | Emits, per output: one-time address, ML-KEM ciphertext (1,088 bytes), 1-byte view tag, encrypted memo | Memo is the amount plus an optional note, encrypted under the shared secret, so the recipient knows what arrived before touching the chain |
| `StealthAccount` + `Factory` | The one-time account | `execute(calls, nonce, deadline, fee, publicKey, signature)`; checks `keccak256(publicKey)`, then static-calls `0x71` with `publicKey ‖ hash ‖ signature`. Implements ERC-1271 with the same check |
| `SendRouter` | One transaction that makes `k` encrypted transfers, `k` announcements and `k` gas stipends | Acts as the sender's token operator. All `k` amounts come in one encrypted input |
| `BatchSwap` | Sealed batch swaps per token pair | Section 6 |
| `StockToken` (testnet only) | Stand-in tokenized stocks | Section 7 |

### Spending from a one-time account

1. The user's device signs an `execute` payload with the one-time ML-DSA key.
2. A relayer submits it and pays the gas. The account is deployed in the same transaction if it does not exist yet.
3. The account refunds the relayer in BNB from a small **gas stipend** the sender attached to every output (real and decoy alike, so the stipend does not mark the real one).
4. The payload's calls are another `k`-output send: the payment, the change back to a fresh account of the user's own, and decoys.

The user's main wallet never touches a one-time account, so there is no gas-funding link.

### Reading a balance

Zama lets an account decrypt its own balance by signing a request. For a smart account that signature goes through ERC-1271, which Zama caps at 250,000 gas. An ML-DSA check through `0x71` should cost roughly 60–70k including calldata, so it should fit. **This is inferred from SDK source and untested.**

Until that is proven, the encrypted memo is the working path: the wallet shows the sender-stated amount immediately, and the true balance is confirmed the first time the account acts.

---

## 5. Who sees what

| Fact | Public | Other senders' decoys | Relayer | Zama operators | Auditor (if granted) |
|---|---|---|---|---|---|
| Deposit and withdrawal amounts | Yes | Yes | Yes | Yes | Yes |
| Amount of any internal payment | No | No | No | Could, if their threshold committee colluded | Yes |
| Which of `k` outputs is real | No | Each decoy learns *it* is not | No | Same caveat | Yes |
| Who owns a one-time account | No | No | No (sees an IP unless routed through Nym) | No | Yes, with the viewing key |
| That a send happened at all | Yes | Yes | Yes | Yes | Yes |
| Individual swap size | No | n/a | No | Same caveat | Yes |
| Batch swap total | Yes | Yes | Yes | Yes | Yes |

What this does **not** hide: timing, the fact of activity, deposit and withdrawal amounts, and (without a mixnet) the user's IP address from the relayer and RPC node.

---

## 6. Private swaps

Swapping an encrypted amount against a public pool reveals the amount the moment the trade executes. So trades are batched.

1. Users transfer an encrypted amount of token A into the current batch for the A→B pair.
2. When the batch closes, only the **sum** is made decryptable. Zama's network decrypts it and the contract checks the signatures (`makePubliclyDecryptable` + `FHE.checkSignatures`, proven in an earlier internal prototype).
3. The contract unwraps that total, executes it as a single trade on PancakeSwap, and wraps the output.
4. Each user claims `their input × total out ÷ total in`, computed on ciphertexts with a plaintext divisor (`FHE.mulDiv`, the claim pattern from that prototype). The claim pays a fresh one-time account.

Opposite directions (A→B and B→A) in the same batch are netted first, so only the difference touches the public pool.

Limits to state plainly:

- **Price protection is per batch, not per order.** A batch carries one public minimum price; if the trade cannot meet it, everyone is refunded.
- **A batch only hides you among honest co-traders.** If every other participant colludes, they subtract their own amounts from the total and learn yours. A minimum participant count helps against accidents, not against a determined attacker running many accounts.
- **Swaps are not instant.** They settle at batch close.

---

## 7. Stocks

On testnet, stand-in stock tokens (for example tAAPL, tTSLA, tNVDA) with a PancakeSwap testnet pool against the mock dollar, each wrapped as a confidential token. They behave exactly like any other token in the layer, which is the point: a private stock holding is just a private balance.

Mainnet path: Zama's contracts are live on BNB mainnet, where this layer is deployed with stand-in tokens. Real tokenized stocks (Binance bStocks) already trade on BNB mainnet through PancakeSwap, and a router for those tokens can serve as the batch's execution leg. Whether real stock tokens carry transfer restrictions that block wrapping is **not checked**.

---

## 8. Selective disclosure

BNB's phrase is "selective visibility". Three levels, all opt-in:

| Level | What the user hands over | What the auditor learns |
|---|---|---|
| **One payment** | The shared secret for one announcement | That this user received (or sent) that payment, and its stated amount |
| **One balance** | An on-chain permission grant from the account to the auditor's address | The true decrypted balance of that one account |
| **Everything incoming** | The ML-KEM viewing key | Every one-time account the user has ever been paid at. Cannot spend |

Caveat inherited from the stealth scheme: the viewing key plus any single leaked one-time spending key reveals the master spending key. An auditor holding the viewing key must never also obtain a spending key.

---

## 9. Cryptographic posture

| Piece | Built on | BN254? | Quantum |
|---|---|---|---|
| Amounts stored on-chain | TFHE (lattice) | No | Believed resistant |
| Recipient discovery | ML-KEM-768 | No | Resistant (NIST standard) |
| Spend authorization | ML-DSA-65 via `0x71` | No | Resistant (NIST standard), with the reduced margin noted in `DESIGN.en.md` |
| Zama's input proofs | Pairing proof over BLS12-446 | No | **Not resistant.** Zama states soundness is pre-quantum only and is working on a lattice replacement |
| Zama's decryption network | Threshold committee | Unknown | A trust assumption, not ours to fix |
| Relayer transactions, deposits, withdrawals | Ordinary BNB wallets (secp256k1) | No | Not resistant, same as the rest of the chain |

The claim we can defend: **nothing this layer leaves on-chain forever can be unmasked later by a quantum computer**, as far as current knowledge goes. Amounts are lattice ciphertexts, recipient discovery is ML-KEM, and no elliptic-curve key ever guards who owns what.

The claim we cannot make: "fully post-quantum". Zama's input proofs are not, and a future quantum attacker could forge a malformed encrypted input. My reading is that this threatens correctness going forward and does not expose past amounts, but that is my inference, not something Zama has stated.

---

## 10. Prior art and what is new

| Project | What it does | Gap |
|---|---|---|
| Zama confidential tokens on BNB (Dec 15) | Hides balances and amounts | Addresses visible, by their own description |
| BNB Intelligent Privacy Pool (Brevis + 0xbow) | Private withdrawals with compliance proofs | Privacy Pools uses BN254 |
| Umbra / Nimbus (Solana, Robinhood Chain) | Private balance, send, swap, stocks | Not on BNB; migrating off BN254 |
| Hinkal, Nullmask (on BNB) | Shielded balances | Proof systems not checked |
| Wraith Protocol (CKB, EVM, Solana, Stellar) | Elliptic-curve stealth addresses | Classical cryptography; unrelated project with the same name |
| ERC-8441 (draft) | ML-KEM announcements | Spending still on secp256k1 |
| zama-confidential-payroll (GitHub) | Encrypted payroll on BNB testnet | Single-purpose, no address privacy seen |

New here, to my knowledge: stealth accounts combined with encrypted-amount tokens; decoy outputs using zero-value encrypted transfers; and stealth spending keys that verify under the unmodified ML-DSA-65 precompile. One search found no project combining stealth addresses with ERC-7984. That is weak evidence, and the Blockstream DilithiumRKS paper still needs reading before any "first" claim.

---

## 11. Hackathon plan

Deadline Jan 15, 2027, 23:59 UTC. Needs four links: code, live app, X post, video pitch.

- **Zama track ($10k), primary.** Requires BNB testnet, a live web demo and a 3-minute video. Everything here runs on Zama's tokens.
- **Nym track ($10k), secondary and optional.** Route relayer submissions and chain scanning through the mixnet, which closes the IP gap in section 5. Needs a routing report. Only if the core is done by week 3.

| Week | Work | Done when |
|---|---|---|
| Dec 18–24 | `StealthAccount`, `Factory`, `Announcer`, `MetaRegistry`. Real `0x71` test on testnet after Dec 21 | A one-time account moves a confidential token on testnet, authorized by an ML-DSA signature |
| Dec 25–31 | `SendRouter` with decoys, relayer, scanner, SDK glue. Test the ERC-1271 decrypt path | A full send→scan→spend round trip with `k = 4`, no main-wallet link |
| Jan 1–7 | `BatchSwap`, stand-in stocks, disclosure. Web app | Swap dollars for a stock privately and show an auditor one balance |
| Jan 8–15 | Deploy, end-to-end run on testnet, video, X post, Nym if time | All four links live |

Needed from outside: testnet BNB for the deployer and relayer wallets.

---

## 12. Risks and open questions

1. **`0x71` is not live until Dec 21** and the spec is still a draft. Week 1 starts on a mock.
2. **The 250,000-gas ERC-1271 decrypt path is untested.** The memo fallback covers the demo if it fails.
3. **Gas costs are estimates, not measurements.** Each output carries a 1,088-byte ciphertext plus an encrypted transfer; a 4-output send may cost over a million gas. Cheap on BNB, but unmeasured.
4. **Zama's per-transaction computation limit** may cap `k`. Unmeasured.
5. **Decoys cost their recipients a little attention**: their wallet sees a zero payment. They also learn they are not the real recipient, which shrinks the set if they collude.
6. **Stipends sent to decoys are a real cost** to the sender (recoverable by the decoy's owner).
7. **The stealth scheme has no formal proof and no audit**, with a security margin below standard ML-DSA-65. All caveats in `DESIGN.en.md` still apply.
8. **Spending is itself a signal.** An output that later spends onward was probably the real one, since a decoy has nothing to move. Decoy owners can send zero-value cover spends (indistinguishable on-chain, paid for by the stipend they received), but that needs wallets to do it by default. Not built.
8a. **Small early anonymity sets.** With few registered users, decoys repeat.
9. **On mainnet, spending waits for the precompile.** The layer is deployed on BNB mainnet with stand-in tokens, but `0x71` is not active there, so one-time accounts cannot spend yet.
10. **Not checked:** BNB's privacy whitepaper in the original (press only), the BNB privacy pool's response to the BN254 warning, and Zama's on-chain verifier beyond the curve named in tfhe-rs source.

---

## Sources

- Ethereum Foundation BN254 warning, via The Register: https://www.theregister.com/security/2026/12/07/ethereum-foundation-flags-bn254-as-insecure-and-urges-tornado-cash-withdrawals/5314941
- Privacy Pools response: https://x.com/0xprivacypools/status/2129629164882006054
- ethereum.org listing with BN254 notice: https://ethereum.org/apps/privacy-pools/
- Zama on BNB Chain: https://www.zama.org/post/zama-is-now-multichain-bringing-confidentiality-to-the-bnb-chain-ecosystem
- Zama litepaper (ZKPoK not quantum-resistant): https://docs.zama.org/protocol/zama-protocol-litepaper
- tfhe-rs zk source (BLS12-446): https://docs.rs/crate/tfhe/1.6.1/source/src/zk/mod.rs
- Zama NIST slides: https://csrc.nist.gov/csrc/media/presentations/2026/mpts2026-2b3/images-media/mpts2026-2b3-slides-zama-fhe-smart.pdf
- BEP-736: https://github.com/bnb-chain/BEPs/blob/HEAD/BEPs/BEP-736.md
- BNB docs, Privacy at Scale: https://docs.bnbchain.org/developer-kit/privacy-at-scale/
- Umbra docs: https://docs.umbraprivacy.com/docs/introduction/what-is-umbra
- Wraith Protocol (unrelated, same name): https://talk.nervos.org/t/wraith-protocol-stealth-address-payments-on-ckb/10186
- zama-confidential-payroll: a GitHub project seen in December 2026; its page is no longer available
