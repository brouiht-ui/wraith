<p align="center"><img src="brand/banner-agents.png" alt="Wraith. Private balances for AI agents, on BNB Chain." width="100%"></p>

# Wraith

**Private balances for people and AI agents on BNB Chain.**

[Website](https://wraith-bnb.netlify.app) · [X: @WraithBNB](https://x.com/WraithBNB) · [GitHub](https://github.com/brouiht-ui/wraith) · [BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) · [Design](LAYER-DESIGN.md) · [Submission status](SUBMISSION.md)

Hold and send money on BNB Chain where the amount is encrypted, the recipient is a fresh one-time account nobody can tie to them, and every payment is hidden among decoys. Give an AI agent a budget nobody can see, with a daily limit it cannot break. The account signatures are post-quantum.

Built for the BNB Chain Privacy Hackathon (Dec 15, 2026 to Jan 15, 2027), Zama track.

> **Status: local demo.** Everything below runs end to end on one machine. It is not deployed to BNB testnet yet, and two pieces are stand-ins when run locally. See [What is real and what is a stand-in](#what-is-real-and-what-is-a-stand-in). Unaudited. Test money only.

## What it does

| You want to | What happens | What the chain sees |
|---|---|---|
| Hold dollars privately | Convert a public token into its encrypted twin (ERC-7984, Zama) | The amount once, at conversion. Nothing after. |
| Pay someone | The payment goes to 4 new one-time accounts. One holds the money, three hold an encrypted zero and belong to other users. | Your wallet paid 4 accounts. Not which is real, not how much, not who owns any of them. |
| Get paid | Your device scans public announcements and recognises the ones meant for you. | A request for all announcements, the same for every user. |
| Spend what you received | The one-time account signs with its own post-quantum key. A relayer submits and is repaid from a small BNB stipend that came with the payment. | A relayer submitted something. Your wallet does not appear. |

## Why it is different

- **No BN254.** The shielded pools on BNB today rely on SNARKs over a curve the Ethereum Foundation flagged as below the security bar in December 2026. This design has no SNARK and no trusted setup. Hidden amounts come from Zama's encryption, hidden owners from one-time accounts, hidden links from decoys.
- **Post-quantum accounts.** Each one-time account is controlled by an ML-DSA-65 key (FIPS 204) and verified by BNB's new `0x71` precompile (BEP-736, on testnet from Dec 21, 2026). The recipient's keys are derived so that a standard, unmodified verifier accepts them.
- **Works on Zama's tokens as they are.** Decoys are zero-value encrypted transfers, which Zama's token standard makes indistinguishable from real ones.

The full design, threat model and prior art are in [LAYER-DESIGN.md](LAYER-DESIGN.md). The key derivation is specified in [DESIGN.md](DESIGN.md).

## Agent wallets

`contracts/src/AgentAllowance.sol` holds a budget for an AI agent. The owner funds it with private dollars and sets a daily limit. The balance, the limit and every amount are encrypted, and the limit is checked on the encrypted numbers. A payment over the limit sends an encrypted zero instead of failing, so the chain cannot tell a limit was hit. The owner can read everything their agent did, pause it, and take the money back.

`agent/` is a small tool server (MCP) that gives any agent four tools: `wallet_balance`, `wallet_pay`, `wallet_received`, `wallet_history`. See [agent/README.md](agent/README.md).

Limits specific to agents:

- The agent's signing address, the times it pays and the one-time accounts it pays are public. So is the pause switch.
- The day is a fixed 24-hour window, so an agent can spend one limit just before it ends and another just after.
- A blocked payment still costs the agent its network fee and the BNB stipends, and the recipient still gets a memo claiming the amount. Recipients must read the balance, not the memo.
- Money an agent receives lands in its own one-time accounts, outside the owner's limit.
- There is no way to change an allowance's agent address. If the key leaks: pause, withdraw, create a new one.
- In the app, the agent's keys are created and kept in the browser, and "Test payment" stands in for the agent. A real agent uses the tool server.

## Run it

Needs Node 24+ and [Foundry](https://getfoundry.sh) (for the local chain).

```sh
npm install
npm run demo:chain   # terminal 1: local chain, contracts, relayer
npm run demo:app     # terminal 2: web app on http://localhost:5312
```

In the app: publish your receiving key (a welcome payment of 250 test dollars arrives, hidden among three decoys), make some of your public dollars private, pay a contact, then spend from a received account through the relayer. The bottom panel shows what an observer of the chain sees, with black bars over what they cannot work out.

## Test it

```sh
npm run test:sdk         # 6 tests: key derivation, signatures, memos
npm run test:e2e         # 13 tests: scan, relay, the encrypted path and agent allowances on a local chain
npm test -w agent        # 6 tests: the agent wallet tool server
cd contracts && forge soldeer install && cd ..
npm run test:contracts   # 59 tests: accounts, send router with decoys, batch swap, agent allowance (39, with attack tests)
```

## What is real and what is a stand-in

| Piece | Local demo | BNB testnet |
|---|---|---|
| Contracts (accounts, router, token wrapper, batch swap) | Real | Same code. Deploy is scripted (`contracts/deploy.sh`) and rehearsed on a fork. **Not deployed yet.** |
| Post-quantum key derivation, signing, scanning | Real, in the browser | Same |
| `0x71` signature check | **Stand-in.** A mock that repeats the answer of the real verifier run off-chain. | Real from Dec 21, 2026. **Untested by us until then.** |
| Zama's network | **Stand-in.** Zama's own local test stack: same contracts and handles, but the node can read amounts. | Real encryption. The app's two encrypt/read functions swap to Zama's relayer SDK. **Not wired yet.** |
| Wallet | A throwaway key written by the demo script | A connected wallet. **Not built yet.** |

So today the demo proves the contracts, proofs, decoys, scanning and relaying fit together. It does not yet prove privacy against a real node operator, because locally the amounts are readable by design.

## Known limits

- **Paying onward from a received account has no decoys.** Decoys are added only when paying from a wallet. Spending is itself a signal an observer can use; cover spends are designed but not built.
- **The first conversion is public.** Converting public dollars to private ones shows the amount once.
- **Small crowds.** With few registered users, decoy owners repeat.
- **Stealth key derivation has no formal proof** and has not been audited. See DESIGN.md for the caveats.
- **Reading a one-time account's balance on testnet** needs Zama's decryption to accept a contract signature that calls `0x71`. Untested.
- Batch swaps work in contracts and tests but have no screen. Auditor disclosure is designed, not built.

## Layout

```
sdk/        key derivation, scanner, send builder, relayer client
contracts/  Solidity (Foundry): StealthAccount, SendRouter, ConfidentialWrapper, BatchSwap
agent/      tool server that gives an AI agent a private wallet
relayer/    HTTP relayer, local demo chain, end-to-end tests
app/        web app (Vite, React, viem)
```

## Links

- Website: [wraith-bnb.netlify.app](https://wraith-bnb.netlify.app). The hosted page shows the product and docs; the wallet and agent screens need the local chain running on your machine until the testnet deployment.
- X: [@WraithBNB](https://x.com/WraithBNB)
- Code: [github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith)
- Hackathon: [BNB Chain Privacy Hackathon on HackQuest](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon), Zama track

Wraith is not related to Wraith Protocol, a separate stealth-address project on other chains.

## License

MIT. See [LICENSE](LICENSE).
