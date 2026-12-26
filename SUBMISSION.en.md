> 中文版：[SUBMISSION.md](SUBMISSION.md)

# Hackathon submission

Wraith's entry for the BNB Chain Privacy Hackathon on HackQuest, Zama track. The [Zama track deadline](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) is January 15, 2027 at 23:59 UTC. Last updated Dec 20, 2026.

## Links

| Link | Where | Status |
|---|---|---|
| HackQuest project | [WraithBNB on HackQuest](https://www.hackquest.io/projects/WraithBNB-Vlbnv1) | Registered |
| Project codebase | [github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith) | Public |
| App website | [wraithbnb.com](https://wraithbnb.com) | Live on BNB Chain mainnet (chain 56). Steps that encrypt or read an amount wait for a Zama API key; see [Open items](#open-items) |
| X profile | [@WraithBNB](https://x.com/WraithBNB) | Live |
| X post introducing the product | [x.com/WraithBNB](https://x.com/WraithBNB/status/2134217806220755408) | Published |
| Video pitch | [x.com/WraithBNB](https://x.com/WraithBNB/status/2134217806220755408) | The X post is the pitch link in the HackQuest submission |

## Zama track requirements

| Requirement | Status |
|---|---|
| Uses Zama's confidential tokens | Yes: ERC-7984 wrapper, send router, agent allowance, batch swap |
| Runs on BNB testnet | **No.** The contracts are on BNB Chain mainnet, where Zama's contracts are also live. The testnet deploy is scripted (`contracts/deploy.sh`) and rehearsed on a fork, but has not been done |
| Live web demo | Yes: [wraithbnb.com](https://wraithbnb.com), against mainnet. Encrypted steps wait for the Zama API key |
| Demonstrates the privacy benefit end to end | Locally yes, with stand-in encryption. On mainnet not yet: sending needs the API key, and spending from a one-time account needs the `0x71` precompile |

## What is built

- **Contracts** (`contracts/`, 81 tests): one-time accounts and their factory, the registry and announcer, the 4-output send router, the confidential token wrapper, batch swap, and `AgentAllowance` (39 of the tests; attack testing found and fixed two bugs, a reentrancy through the stipend call and a missing decrypt permission).
- **SDK** (`sdk/`): post-quantum key derivation and signing, scanner, send builder, relayer client, agent allowance client (`sdk/src/agent.ts`).
- **Web app** (`app/`): connects a browser wallet, mints tUSD (a stand-in token anyone can mint), makes it private, publishes a receiving key, sends as four outputs, shows an inbox, and has agent screens. `app/src/agents.ts` reads and writes the deployed `AgentAllowance` contract: create an agent wallet, fund it, set the daily limit, pause, withdraw, and make a test payment.
- **Agent tool server** (`agent/`): an MCP server with four wallet tools. It runs against the local demo chain only.
- **Relayer** (`relayer/`): submits spends from one-time accounts. It runs with the local demo only.

## Mainnet deployment (Dec 19)

Contracts are deployed on BNB Chain mainnet (chain 56). Addresses are in the [README](README.en.md#deployed-on-bnb-chain-mainnet-chain-56) and in [`app/src/deployment.mainnet.json`](app/src/deployment.mainnet.json). The tokens are stand-ins with no value and the contracts are unaudited.

## Open items

- **Zama API key (needs a person).** On mainnet, encrypted amounts go through Zama's relayer by way of the site's `/zama` server function, which reads `ZAMA_API_KEY` from the host. Until it is set, every step on the live site that encrypts or reads an amount fails.
- **`0x71` on mainnet.** The precompile (BEP-736) is not active on BNB mainnet, so spending from a one-time account is switched off there. It reaches BNB testnet on Dec 21, 2026 at 06:30 UTC, the first chance to test real post-quantum signatures on chain and Zama's decryption for one-time accounts.
- **BNB testnet.** The Zama track asks for BNB testnet. Not deployed there.
- **No hosted relayer**, and the agent tool server is local only.
- **Video.** The pitch link is the X post. A separate 3 minute video is not made.
- **Not built:** swap screen, auditor disclosure, cover spends. Not measured: Zama's per-transaction compute cap on a 4-output `pay`.

## Project information for HackQuest

**Project page** — [hackquest.io/projects/WraithBNB-Vlbnv1](https://www.hackquest.io/projects/WraithBNB-Vlbnv1)

**X profile** — [@WraithBNB](https://x.com/WraithBNB)

**Name** — Wraith. An unrelated project called Wraith Protocol exists on other chains.

**Track** — Zama — Confidential Onchain Finance

**Tagline** — Send confidential payments to one-time accounts on BNB Chain.

**Category** — Payments, wallet infrastructure, privacy

**Logo** — [Project mark](app/public/mark.png)

### Problem and audience

Paying a contractor from a public wallet can expose their rate and make repeat payments easy to follow. Even when a token hides the amount, a recurring address can identify the recipient. We want wallet developers to be able to protect both parts of a payment.

### Product

Wraith pairs confidential tokens with fresh receiving accounts. A sender converts test dollars into their confidential equivalent. Each wallet payment produces four shuffled outputs. One carries the payment and three carry encrypted zeros. All four receive the same gas stipend. The recipient scans announcements locally and signs an onward payment for a relayer to submit. An owner can also give an AI agent a wallet with an encrypted balance and an encrypted daily limit.

### How Zama is used

The payment router operates on encrypted ERC-7984 amounts. The token contract updates balances without requiring the app to publish the amount of each output. The intended access policy lets holders decrypt their balances and transfer participants read their own transfer amounts. The wallet verifies incoming value against the balance because a sender can write an inaccurate memo.

### What remains public

The initial conversion amount, sending account, token contract, transaction time, output addresses and gas stipends remain visible. A later spend can suggest which output held value. Relayed spends currently have one output. In the local demo, anyone running the test node can read the amounts. The design offers no guarantee of anonymity.

### Implementation and readiness

Solidity, Foundry, OpenZeppelin Confidential Contracts, Zama FHEVM, TypeScript, React, Vite and viem. The SDK uses ML-KEM-768 for payment discovery and ML-DSA-65 for signatures. The custom derivation is experimental and unaudited. The contracts are deployed on BNB Chain mainnet and the website runs against them with a browser wallet. Encrypted amounts on mainnet go through Zama's relayer and need the site's API key to be set. Native signature verification (`0x71`) is not active on mainnet, so spending from a one-time account and authorized decryption for those accounts are shown only in the local demo, which uses a local FHE test environment and a stand-in verifier. The tokens are stand-ins with no value.

### Reproduction

On the live site: open [wraithbnb.com](https://wraithbnb.com), connect a browser wallet on BNB Chain, mint tUSD, make it private and publish a receiving key. Sending and the agent screens need the Zama API key to be set on the host. For the full round trip, follow the [README](README.en.md#run-it) to start the local chain and app. Publish a receiving key, check the incoming test payment, then compare the four public outputs with your inbox. Convert test dollars and review a send. Pay onward from a received account and inspect the relayer entry. Use the [design notes](LAYER-DESIGN.en.md) for limitations.

## Introductory X thread draft

1/ Paying a contractor onchain can reveal their rate and connect months of payments. Wraith pairs encrypted amounts with a new receiving account for every payment. The contracts are on BNB Chain and the site is at https://wraithbnb.com

2/ One wallet send creates four outputs. One carries the payment and the others carry encrypted zeros. Each gets the same gas stipend. Recipients scan announcements on their own device.

3/ The public ledger still shows addresses and timing. Spending later can offer clues. The tokens are stand-ins with no value, the contracts are unaudited, and spending from a one-time account waits for the 0x71 precompile on mainnet.
