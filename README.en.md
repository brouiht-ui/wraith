> 中文版：[README.md](README.md)

<p align="center"><img src="brand/banner-agents.png" alt="Wraith. Private balances for AI agents, on BNB Chain." width="100%"></p>

# Wraith

**Private balances for people and AI agents on BNB Chain.**

[Website](https://wraithbnb.com) · [X: @WraithBNB](https://x.com/WraithBNB) · [GitHub](https://github.com/brouiht-ui/wraith) · [BNB Chain Privacy Hackathon](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon) · [HackQuest project](https://www.hackquest.io/projects/WraithBNB-Vlbnv1) · [Design](LAYER-DESIGN.en.md) · [Submission](SUBMISSION.en.md)

Hold and send money on BNB Chain where the amount is encrypted, the recipient is a fresh one-time account nobody can tie to them, and every payment is hidden among decoys. Give an AI agent a budget nobody can see, with a daily limit it cannot break. The account signatures are post-quantum.

Built for the BNB Chain Privacy Hackathon (Dec 15, 2026 to Jan 15, 2027), Zama track.

> **Status: live on BNB Chain mainnet at [wraithbnb.com](https://wraithbnb.com), with two gaps.** The site connects a browser wallet to the mainnet contracts listed below. Two things do not work there yet. Encrypted amounts go through Zama's relayer by way of the site's `/zama` server function, which needs a Zama API key set on the host; until that key is set, every step that encrypts or reads an amount fails on the live site. Spending from a one-time account needs the `0x71` precompile, which is not active on BNB mainnet. See [What is real and what is a stand-in](#what-is-real-and-what-is-a-stand-in). Unaudited. The tokens are stand-ins with no value.

## What it does

| You want to | What happens | What the chain sees |
|---|---|---|
| Hold dollars privately | Convert a public token into its encrypted twin (ERC-7984, Zama) | The amount once, at conversion. Nothing after. |
| Pay someone | The payment goes to 4 new one-time accounts. One holds the money, three hold an encrypted zero and belong to other users. | Your wallet paid 4 accounts. Not which is real, not how much, not who owns any of them. |
| Get paid | Your device scans public announcements and recognises the ones meant for you. | A request for all announcements, the same for every user. |
| Send someone a private note | The text is sealed in your browser to the recipient's post-quantum key (ML-KEM-768) and published through the existing announcer contract. No money moves, and it works on mainnet today. | Your wallet sent a note, and when. Not who it is for, not what it says. |
| Spend what you received | The one-time account signs with its own post-quantum key. A relayer submits and is repaid from a small BNB stipend that came with the payment. | A relayer submitted something. Your wallet does not appear. |

## Why it is different

- **No BN254.** The shielded pools on BNB today rely on SNARKs over a curve the Ethereum Foundation flagged as below the security bar in December 2026. This design has no SNARK and no trusted setup. Hidden amounts come from Zama's encryption, hidden owners from one-time accounts, hidden links from decoys.
- **Post-quantum accounts.** Each one-time account is controlled by an ML-DSA-65 key (FIPS 204) and verified by BNB's new `0x71` precompile (BEP-736, on testnet from Dec 21, 2026). The recipient's keys are derived so that a standard, unmodified verifier accepts them.
- **Works on Zama's tokens as they are.** Decoys are zero-value encrypted transfers, which Zama's token standard makes indistinguishable from real ones.

The full design, threat model and prior art are in [LAYER-DESIGN.en.md](LAYER-DESIGN.en.md). The key derivation is specified in [DESIGN.en.md](DESIGN.en.md).

## Agent wallets

`contracts/src/AgentAllowance.sol` holds a budget for an AI agent. The owner funds it with private dollars and sets a daily limit. The balance, the limit and every amount are encrypted, and the limit is checked on the encrypted numbers. A payment over the limit sends an encrypted zero instead of failing, so the chain cannot tell a limit was hit. The owner can read everything their agent did, pause it, and take the money back.

`agent/` is a small tool server (MCP) that gives any agent four tools: `wallet_balance`, `wallet_pay`, `wallet_received`, `wallet_history`. It runs against the local demo chain only for now. See [agent/README.en.md](agent/README.en.md).

Limits specific to agents:

- The agent's signing address, the times it pays and the one-time accounts it pays are public. So is the pause switch.
- The day is a fixed 24-hour window, so an agent can spend one limit just before it ends and another just after.
- A blocked payment still costs the agent its network fee and the BNB stipends, and the recipient still gets a memo claiming the amount. Recipients must read the balance, not the memo.
- Money an agent receives lands in its own one-time accounts, outside the owner's limit.
- There is no way to change an allowance's agent address. If the key leaks: pause, withdraw, create a new one.
- In the app, the agent's keys are created and kept in the browser, and "Test payment" stands in for the agent. A real agent uses the tool server, which is local only for now.

## Deployed on BNB Chain (mainnet, chain 56)

Deployed Dec 19, 2026 by `0xc2A6aFF6C3b6db529Ce1989E6cBf7152efE3f2Ad`. **Unaudited.** The tokens are stand-ins with an open faucet and no value; do not send real assets to these contracts.

| Contract | Address |
|---|---|
| MetaRegistry | [`0xAF0e4e21876BAA1aaE6C275AD95352E0fA63F9f1`](https://bscscan.com/address/0xAF0e4e21876BAA1aaE6C275AD95352E0fA63F9f1) |
| Announcer | [`0x53884Fe43Df6eF39373a37E0EA30D7D5efd5f199`](https://bscscan.com/address/0x53884Fe43Df6eF39373a37E0EA30D7D5efd5f199) |
| StealthAccountFactory | [`0x9890a6F53dFbf27B908A0B070f8a89Fa2BbdbB70`](https://bscscan.com/address/0x9890a6F53dFbf27B908A0B070f8a89Fa2BbdbB70) |
| SendRouter | [`0x7196Ed4329D798F6628a5BABe8700422b10D0B40`](https://bscscan.com/address/0x7196Ed4329D798F6628a5BABe8700422b10D0B40) |
| AgentAllowance | [`0xbcD6C4BCbD00AB7e8Da0641DeE5372B04CEd0bC2`](https://bscscan.com/address/0xbcD6C4BCbD00AB7e8Da0641DeE5372B04CEd0bC2) |
| BatchSwap | [`0x329a76AD511221A1A400d27C01F06BB4128C98bb`](https://bscscan.com/address/0x329a76AD511221A1A400d27C01F06BB4128C98bb) |
| Test Dollar (tUSD) | [`0x763f924659634BB1de18d07b31b07389B68a10B5`](https://bscscan.com/address/0x763f924659634BB1de18d07b31b07389B68a10B5) |
| Confidential Test Dollar (ctUSD) | [`0x067A804Cf8f84793146287c7328E1006833E812a`](https://bscscan.com/address/0x067A804Cf8f84793146287c7328E1006833E812a) |
| Test pool (tUSD/tAAPL) | [`0xd70DF5052BE47113136c7b644F2B64D17CbD9Cde`](https://bscscan.com/address/0xd70DF5052BE47113136c7b644F2B64D17CbD9Cde) |

The BatchSwap at this address is an earlier build. The source in this repo has since been fixed to accept only the tokens it is deployed with and to settle a batch whose unwrap was finalized on the token directly; the fixed build is not deployed yet. Do not use the deployed one with anything of value. The source of AgentAllowance and StealthAccountFactory has also been hardened since deployment (an agent can no longer name the allowance contract itself as a payment output; the factory refuses stray BNB), and BatchSwap now requires a price floor and refunds a batch whose proceeds cannot be wrapped. The addresses above still run the builds they were deployed with.

The full list, including the three stand-in stocks, is in [app/src/deployment.mainnet.json](app/src/deployment.mainnet.json).

What works there today, and what does not:

- **The website uses these contracts.** [wraithbnb.com](https://wraithbnb.com) is a mainnet build: connect a browser wallet, mint tUSD, make it private, publish a receiving key, send, and open the agent screens (create an agent wallet, fund it, set its daily limit, pause it, withdraw).
- **Steps that need no encryption work today:** connecting, minting tUSD, making it private (the amount is public at that point anyway) and publishing a receiving key.
- **Steps that encrypt or read an amount wait for an API key.** Sending, reading a private balance and the agent screens call Zama's mainnet relayer through the site's `/zama` server function (`app/netlify/functions/zama.mts`). Zama's relayer only answers requests that carry an API key, and the function reads it from the `ZAMA_API_KEY` setting on the host. Until that is set, these steps fail with a message saying so.
- **Spending from a one-time account does not work on mainnet yet.** It needs the `0x71` post-quantum verifier (BEP-736), which is not active there. The site switches spending off on mainnet. For the same reason a one-time account cannot yet sign to read its own balance, so the inbox shows the amount stated in the sender's memo and marks it unverified.
- **No relayer is hosted for mainnet.** The relayer in `relayer/` runs with the local demo only.
- **The agent tool server is local only.** `agent/` refuses any chain that does not carry Zama's local stand-in.
- Not on BNB testnet. A first encrypted deposit was rehearsed on a copy of mainnet before the site went live.

## Run it

The live site needs nothing installed: open [wraithbnb.com](https://wraithbnb.com) with a browser wallet on BNB Chain and a little BNB for network fees.

The local demo runs everything on your own machine, including the two pieces mainnet lacks (a stand-in for `0x71` and a relayer). It needs Node 24+ and [Foundry](https://getfoundry.sh) (for the compiler and the local chain).

```sh
npm install
cd contracts && forge soldeer install && forge build && cd ..   # once: fetch contract dependencies, compile to contracts/out
npm run demo:chain   # terminal 1: local chain, contracts, relayer
npm run demo:app     # terminal 2: web app on http://localhost:5312
```

The `forge` line is needed on a fresh clone. `contracts/dependencies/` and `contracts/out/` are not in the repository, and the demo chain reads the compiled contracts from `contracts/out/`.

In the local app: publish your receiving key (a welcome payment of 250 test dollars arrives, hidden among three decoys), make some of your public dollars private, pay a contact, then spend from a received account through the relayer. The bottom panel shows what an observer of the chain sees, with black bars over what they cannot work out.

## Test it

```sh
cd contracts && forge soldeer install && forge build && cd ..   # skip if already done under "Run it"
npm run test:sdk         # 35 tests: lattice maths, key derivation, signatures, unlinkability, scanning, decoys, the relay client, private notes
npm run test:e2e         # 25 tests: scan, memos, relay, the encrypted path and agent allowances on a local chain
npm test -w agent        # 11 tests: the agent wallet tool server
npm run test:contracts   # 81 tests: accounts, send router with decoys, batch swap, agent allowance (40, with attack tests)
```

Only `test:sdk` runs without the contract build. The end-to-end and agent tests read `contracts/out/`, and the contract tests need the dependencies.

## What is real and what is a stand-in

| Piece | Local demo | wraithbnb.com (BNB Chain mainnet) |
|---|---|---|
| Contracts (accounts, router, token wrapper, agent allowance, batch swap) | Real | Same code, deployed. Addresses above. |
| Post-quantum key derivation, signing, scanning | Real, in the browser | Same |
| `0x71` signature check | **Stand-in.** A mock that repeats the answer of the real verifier run off-chain. | **Not active on mainnet.** Spending from a one-time account is switched off. On BNB testnet from Dec 21, 2026; untested by us. |
| Zama's network | **Stand-in.** Zama's own local test stack: same contracts and handles, but the node can read amounts. | Real encryption, through Zama's relayer and the site's `/zama` server function. **Needs a Zama API key on the host; until it is set, encrypt and read steps fail.** |
| Wallet | A throwaway key written by the demo script | A connected browser wallet |
| Relayer | Runs on your machine | **None hosted.** |
| Tokens | Stand-ins | Stand-ins anyone can mint. No value. |
| Agent tool server (`agent/`) | Works | **Local only.** The agent screens on the site use the mainnet contract instead, and wait for the API key like every encrypted step. |

So the local demo proves the contracts, proofs, decoys, scanning and relaying fit together. It does not prove privacy against a real node operator, because locally the amounts are readable by design. The mainnet build uses real encryption, but its encrypted steps wait for the API key and its spend step waits for `0x71`, so the full round trip has only been shown locally.

## Known limits

- **Paying onward from a received account has no decoys.** Decoys are added only when paying from a wallet. Spending is itself a signal an observer can use; cover spends are designed but not built.
- **The first conversion is public.** Converting public dollars to private ones shows the amount once.
- **Small crowds.** Decoys are drawn at random from the other registered users and may repeat. With few users the same owners show up again and again; on the live site, if nobody else is registered, the decoys go to the recipient's own key, which hides the amount but not the recipient.
- **Stealth key derivation has no formal proof** and has not been audited. See [DESIGN.en.md](DESIGN.en.md) for the caveats.
- **Reading a one-time account's balance on a public network** needs Zama's decryption to accept a contract signature that calls `0x71`. Untested.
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

- Website: [wraithbnb.com](https://wraithbnb.com). Runs against the BNB Chain mainnet contracts above. Steps that encrypt or read an amount wait for the Zama API key on the host.
- X: [@WraithBNB](https://x.com/WraithBNB)
- Code: [github.com/brouiht-ui/wraith](https://github.com/brouiht-ui/wraith)
- Hackathon: [BNB Chain Privacy Hackathon on HackQuest](https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon), Zama track. Project page: [WraithBNB on HackQuest](https://www.hackquest.io/projects/WraithBNB-Vlbnv1)

Wraith is not related to Wraith Protocol, a separate stealth-address project on other chains.

## License

MIT. See [LICENSE](LICENSE).
