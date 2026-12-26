// MCP server (stdio) that gives an AI agent a private wallet. Four tools over the plain
// functions in wallet.ts. stdout belongs to the protocol; anything for a human goes to stderr.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { balance, history, loadConfig, pay, received } from "./wallet.ts";

const ok = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

/** Turn anything thrown into one plain sentence. viem errors carry a short form; use it. */
function plain(e: unknown): string {
  const err = e as { shortMessage?: string; message?: string };
  const text = err?.shortMessage ?? err?.message ?? String(e);
  return text.split("\n")[0]!.trim() || "Something went wrong.";
}
const guarded = <A extends unknown[]>(fn: (...args: A) => Promise<unknown>) => async (...args: A) => {
  try { return ok(await fn(...args)); } catch (e) { return { isError: true, content: [{ type: "text" as const, text: plain(e) }] }; }
};

const server = new McpServer({ name: "wraith-agent-wallet", version: "0.1.0" });

server.registerTool("wallet_balance", {
  title: "Wallet balance",
  description:
    "Show what this wallet can spend. Amounts are in dollars, as decimal strings. Returns balance (what the owner has put in and you have not spent), " +
    "dailyLimit (the most you may pay out per day, set by the owner), spentToday, leftToday (the most a single payment can be right now) and paused " +
    "(true means the owner has stopped the wallet and payments will fail). Check this before paying: a payment larger than leftToday sends nothing.",
  annotations: { readOnlyHint: true },
}, guarded(() => balance()));

server.registerTool("wallet_pay", {
  title: "Pay someone",
  description:
    "Pay dollars from this wallet to a person or agent, privately. `amount` is in dollars as a decimal string, for example \"12.50\". " +
    "IMPORTANT: a payment over the daily limit or over the balance is NOT an error. Where this wallet can see it in advance it is refused before anything is sent (no `txHash`); " +
    "otherwise it goes through and silently sends nothing, and still costs the network fee. " +
    "So always read the returned `status`: \"sent\" means the money moved; \"blocked\" means nothing was sent, and `reason` says why. Never tell anyone they were paid unless status is \"sent\". " +
    "Do not retry a blocked payment with the same amount; check wallet_balance first. " +
    "The owner of this wallet can see every payment you make: who, how much and the purpose you give. Outsiders cannot see the amount or who was paid. Payments cannot be undone.",
  inputSchema: {
    to: z.string().describe("Who to pay: a name this wallet knows, or a 0x address that has published a receiving key."),
    amount: z.string().describe("Dollars as a decimal string, e.g. \"5\" or \"12.50\". No currency sign needed."),
    purpose: z.string().describe("What the payment is for, in a few words. The owner reads this."),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
}, guarded((args: { to: string; amount: string; purpose: string }) => pay(args)));

server.registerTool("wallet_received", {
  title: "Payments received",
  description:
    "List payments other people or agents have made to this wallet. Amounts are in dollars and are what each payment actually holds now, read from the chain, not what the sender claimed. " +
    "Money received is separate from the balance in wallet_balance: it is not counted in it and cannot be spent with wallet_pay.",
  annotations: { readOnlyHint: true },
}, guarded(async () => {
  const payments = await received();
  return { count: payments.length, payments };
}));

server.registerTool("wallet_history", {
  title: "Payment history",
  description:
    "List every payment this wallet has tried to make, newest first, with who it was to, the purpose, the time and the status. Amounts are in dollars. " +
    "status \"blocked\" means that payment sent nothing (it was over the daily limit or the balance); `sent` is then \"0\". The owner sees this same list. " +
    "An amount reads \"unknown\" where only the owner is allowed to see it. Payments refused before sending (no `txHash` from wallet_pay) never reached the chain and are not listed.",
  annotations: { readOnlyHint: true },
}, guarded(async () => {
  const payments = await history();
  return { count: payments.length, payments };
}));

try { loadConfig(); } catch (e) { console.error(`wraith agent wallet: ${plain(e)} Tools will report this until it is fixed.`); }

await server.connect(new StdioServerTransport());
