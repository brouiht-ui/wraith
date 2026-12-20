> 中文版：[README.md](README.md)

# Agent wallet

A private wallet an AI agent can use, as an MCP server.

The owner funds an allowance on chain and sets a daily limit (see `contracts/src/AgentAllowance.sol`). The agent gets four tools: check the balance, pay someone, see what it has been paid, and list its own payments. Amounts, the limit and who was paid are hidden from outsiders. The owner sees every payment.

> **Local demo only.** The Wraith contracts are deployed on BNB Chain mainnet and the website at [wraithbnb.com](https://wraithbnb.com) has agent screens, but this tool server runs against the local demo chain only. Test money only. Read [Limits](#limits) before relying on anything here.

## Run it

Needs Node 24+, [Foundry](https://getfoundry.sh) and the local demo chain from the repo root.

```sh
npm install
cd contracts && forge soldeer install && forge build && cd ..   # once: fetch contract dependencies, compile to contracts/out
npm run demo:chain                                        # terminal 1: local chain with two seeded agents
node agent/scripts/make-config.ts "Research agent"        # writes agent/agent.local.json
```

The demo seeds two agents, both funded by the contact "Mara": `Research agent` (500 dollars, 100 a day) and `Price feed agent` (200 dollars, 50 a day).

`make-config.ts` takes `"<agent name>" [deployment.json] [out.json]`. The defaults are `app/src/deployment.local.json` in and `agent/agent.local.json` out. Restarting the demo chain makes a new chain, so write the config again afterwards.

## Add it to an MCP client

```json
{
  "mcpServers": {
    "wraith-wallet": {
      "command": "node",
      "args": ["/absolute/path/to/wraith/agent/src/server.ts"],
      "env": { "AGENT_WALLET_CONFIG": "/absolute/path/to/wraith/agent/agent.local.json" }
    }
  }
}
```

The server talks over stdio. `npm run agent` from the repo root starts it by hand (it needs `AGENT_WALLET_CONFIG` set and then waits for a client).

## The config file

`AGENT_WALLET_CONFIG` is the path of a JSON file:

| Field | What it is |
|---|---|
| `rpcUrl`, `chainId` | The chain |
| `allowance`, `allowanceId` | The AgentAllowance contract and this agent's allowance in it |
| `agentKey` | **Secret.** The key the agent signs payments with |
| `seedHex` | **Secret.** 32 bytes the agent's receiving keys come from |
| `noteKey` | **Secret**, optional. Shared with the owner; seals the "who and why" note on each payment |
| `factory`, `accountCreationCode`, `announcer`, `registry` | The one-time account contracts |
| `token` | The private dollar token |
| `startBlock` | Optional. Where to start reading chain history. Default 0 |
| `names` | Optional. Name → address for everyone the agent may pay by name |
| `stipendWei` | Optional. BNB attached to each output so its owner can pay a relayer later. Default 0.02 BNB |

The three secrets are never returned by a tool or written to a log. The file itself holds them in plain text, so keep it out of git and away from the model's file access.

## The tools

All amounts are dollars as decimal strings (`"12.50"`). Results are JSON text.

| Tool | Takes | Returns |
|---|---|---|
| `wallet_balance` | nothing | `balance`, `dailyLimit`, `spentToday`, `leftToday`, `paused`. `leftToday` is the most one payment can be right now: what remains under today's limit, or the whole balance if that is smaller |
| `wallet_pay` | `to` (a name or an address), `amount`, `purpose` | `status` (`"sent"` or `"blocked"`), `amount`, `txHash`, and `reason` when blocked |
| `wallet_received` | nothing | Payments made to the agent: `amount`, `block`, `txHash`, `account` |
| `wallet_history` | nothing | Every payment the agent tried, newest first: `status`, `requested`, `sent`, `to`, `purpose`, `time`, `block`, `txHash` |

Three things a model has to know, and the tool descriptions say them:

- **A payment over the limit is not rejected.** The contract lets it through carrying zero, so that outsiders cannot tell a limit was hit. The tool reads back what was actually sent and returns `"blocked"`. Trust `status`, not the fact that a transaction exists.
- **The owner sees everything**: who, how much, and the purpose the agent wrote.
- **Received money is separate.** It is not part of `balance` and `wallet_pay` cannot spend it.

How a payment goes out: the recipient's receiving key is read from the registry and checked against the hash stored there. Three decoy keys are drawn at random from the other registered users. The draw is with replacement, so with few users the same person can be picked more than once. One transaction pays four new one-time accounts; one holds the money and three hold an encrypted zero.

Failures (unknown name, bad amount, wallet paused, no BNB for fees, chain unreachable) come back as tool errors with one plain sentence. Payments run one at a time.

## Test it

```sh
npm test -w agent
```

Six tests. They start their own demo chain on ports 8593 and 8592, pay between the two seeded agents through the plain functions in `src/wallet.ts`, then drive the real server over stdio with the MCP SDK's client. They need the contract build from [Run it](#run-it) (`forge soldeer install && forge build` in `contracts/`).

## Limits

- **Local chain only for now.** The wallet builds and reads amounts with Zama's local stand-in (`sdk/src/fhe-local.ts`) and refuses to run on a chain without it (`requireLocal` in `src/wallet.ts`). A public network needs Zama's relayer SDK in its place. The web app has that; this tool server does not yet.
- **On the local chain, amounts are not private.** The stand-in stores them readable on the node. Anyone with the RPC URL can read every balance, limit and payment. This is by design for local development and it is why nothing here proves privacy against a node operator yet.
- **The agent's signing address is public.** So is the fact that an allowance exists, who owns it, and whether it is paused.
- **The limit hides the cap, not the activity.** Outsiders see that the agent paid, when, and which four one-time accounts were touched. They do not see how much, which of the four is real, or whether the payment was blocked.
- **A blocked payment still costs BNB.** The transaction goes through, so the network fee and the four stipends are spent.
- **Money the agent receives is outside the owner's limit.** It lands in the agent's own one-time accounts, controlled by `seedHex`. The owner cannot see it, cap it or take it back. This wallet has no tool to spend it yet, but whoever holds the seed can.
- **`wallet_received` leaves out accounts that hold nothing.** That hides cover outputs aimed at the agent, and it would also hide a received payment once it has been spent.
- **Small crowds.** With few registered users, the same people act as cover again and again.
- **The config file holds keys in plain text.** Fine for throwaway local keys. Not fine for anything else.
- Unaudited.
