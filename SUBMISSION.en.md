> 中文版：[SUBMISSION.md](SUBMISSION.md)

# Hackathon submission checklist

BNB Chain Privacy Hackathon, HackQuest. [Zama track deadline](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) is January 15, 2027 at 23:59 UTC. Last updated Dec 19, 2026.

## The four required links

| Link | Status | What is left |
|---|---|---|
| Project codebase | [GitHub](https://github.com/brouiht-ui/wraith), public | Done |
| App website | [wraithbnb.com](https://wraithbnb.com), hosted. **Wallet and agent screens only work against a local chain** | Deploy contracts to BNB testnet, wire Zama's relayer SDK and a wallet connection, redeploy |
| X post introducing the product | Draft below | Confirm name, publish thread and add its URL |
| Video pitch | **Not made** | Zama asks for about 3 minutes; record once testnet works |

## Zama track requirements

| Requirement | Status |
|---|---|
| Uses Zama's confidential tokens | Yes: ERC-7984 wrapper, send router, batch swap |
| Runs on BNB testnet | **No.** Scripted and rehearsed on a fork; the deployer wallet has no test BNB |
| Live web demo | **No.** Local only |
| Demonstrates the privacy benefit end to end | Locally yes, with stand-in encryption. On testnet not yet |

## Blocked on a person

- Register the project on HackQuest.
- Send about 0.05 test BNB to the deployer wallet.
- Name: **Wraith** ([@WraithBNB](https://x.com/WraithBNB)). An unrelated project called Wraith Protocol exists on other chains.
- Decide when the repo goes public.

## Blocked on a date

- Dec 21, 2026 06:30 UTC: the `0x71` precompile reaches BNB testnet. First chance to test real post-quantum signatures on chain.

## Agent wallets (added Dec 19)

Built and tested on the local chain: the `AgentAllowance` contract (39 tests; attack testing found and fixed two bugs, a reentrancy through the stipend call and a missing decrypt permission), `sdk/src/agent.ts`, the `agent/` tool server, and seeded demo agents. Not done: agent screens in the app (the front end is being built against a mock in `app/src/agents.ts`), testnet deployment, and a measurement of Zama's per-transaction compute cap on a 4-output `pay`.

## Mainnet deployment (Dec 19)

Contracts are deployed on BNB Chain mainnet (chain 56); addresses are in the README and `app/src/deployment.mainnet.json`. The Zama track asks for **BSC testnet**, so a testnet deployment is still needed for the submission. The deployer has no test BNB yet.

## Build order from here

1. Testnet deploy, then swap the app's encrypt/read functions to Zama's relayer SDK.
2. Wallet connection in the app.
3. Test `0x71` and Zama decryption for one-time accounts on testnet.
4. Host the app. Rename. Make the repo public.
5. Swap screen, auditor disclosure, cover spends (in that order, as time allows).
6. X post, video, submit.

## Project information for HackQuest

**X profile** — [@WraithBNB](https://x.com/WraithBNB)

**Name** — Wraith

**Track** — Zama — Confidential Onchain Finance

**Tagline** — Send confidential payments to one-time accounts on BNB Chain.

**Category** — Payments, wallet infrastructure, privacy

**Logo** — [Project mark](app/public/mark.png)

### Problem and audience

Paying a contractor from a public wallet can expose their rate and make repeat payments easy to follow. Even when a token hides the amount, a recurring address can identify the recipient. We want wallet developers to be able to protect both parts of a payment.

### Product

Private Balance pairs confidential tokens with fresh receiving accounts. A sender converts test dollars into their confidential equivalent. Each wallet payment produces four shuffled outputs. One carries the payment and three carry encrypted zeros. All four receive the same gas stipend. The recipient scans announcements locally and signs an onward payment for a relayer to submit.

### How Zama is used

The payment router operates on encrypted ERC-7984 amounts. The token contract updates balances without requiring the app to publish the amount of each output. The intended access policy lets holders decrypt their balances and transfer participants read their own transfer amounts. The wallet verifies incoming value against the balance because a sender can write an inaccurate memo.

### What remains public

The initial conversion amount, sending account, token contract, transaction time, output addresses and gas stipends remain visible. A later spend can suggest which output held value. Relayed spends currently have one output. Anyone running the local test node can read the test amounts. The design offers no guarantee of anonymity.

### Implementation and readiness

Solidity, Foundry, OpenZeppelin Confidential Contracts, Zama FHEVM, TypeScript, React, Vite and viem. The SDK uses ML-KEM-768 for payment discovery and ML-DSA-65 for signatures. The custom derivation is experimental and unaudited. The Windows demo uses a local FHE test environment and simulated chain verification. The BSC testnet deployment, native signature verification and authorized decryption on the live network still require validation. Only test funds are supported.

### Reproduction

Follow [README](README.md) to start the local chain and app. Publish a receiving key, check the incoming test payment, then compare the four public outputs with your inbox. Convert test dollars and review a send. Pay onward from a received account and inspect the relayer entry. Use the [design notes](LAYER-DESIGN.md) for limitations.

## Introductory X thread draft

1/ Paying a contractor onchain can reveal their rate and connect months of payments. We built a local prototype for BNB Chain that pairs encrypted amounts with a new receiving account for every payment.

2/ One wallet send creates four outputs. One carries the payment and the others carry encrypted zeros. Each gets the same gas stipend. Recipients scan announcements on their own device.

3/ The public ledger still shows addresses and timing. Spending later can offer clues. Our local demo uses simulated encryption infrastructure, and we still need to validate the flow on BSC testnet for the Zama track.
