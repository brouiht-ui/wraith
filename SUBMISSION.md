# Hackathon submission checklist

BNB Chain Privacy Hackathon, HackQuest. Closes Jan 15, 2027 (check the Zama track page for its own deadline). Last updated Dec 19, 2026.

## The four required links

| Link | Status | What is left |
|---|---|---|
| Project codebase | Repo exists, **private** | Make it public (or add the judges), after the rename |
| App website | **Not hosted.** Runs locally only | Deploy contracts to BNB testnet, wire Zama's relayer SDK and a wallet connection, host the app |
| X post introducing the product | **Not written** | Needs the name and artwork |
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
- Pick the product name ("Wraith" is taken by another project).
- Decide when the repo goes public.

## Blocked on a date

- Dec 21, 2026 06:30 UTC: the `0x71` precompile reaches BNB testnet. First chance to test real post-quantum signatures on chain.

## Build order from here

1. Testnet deploy, then swap the app's encrypt/read functions to Zama's relayer SDK.
2. Wallet connection in the app.
3. Test `0x71` and Zama decryption for one-time accounts on testnet.
4. Host the app. Rename. Make the repo public.
5. Swap screen, auditor disclosure, cover spends (in that order, as time allows).
6. X post, video, submit.
