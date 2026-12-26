// The agent wallet against the local demo chain: the two seeded agents pay each other through
// the plain functions, then the real MCP server is driven over stdio.
//
// Same two stand-ins as every local test (the 0x71 check and Zama's network), so amounts are
// readable on this node. What this proves is that the wallet, the allowance contract, the
// scanner and the MCP layer fit together.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createPublicClient, hexToBytes, http, keccak256, stringToBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { scan } from "../../sdk/src/scanner.ts";
import { generateRecipient } from "../../sdk/src/stealth.ts";
import { balance, history, pay, received, type WalletConfig } from "../src/wallet.ts";

const CHAIN_PORT = 8593, RELAY_PORT = 8592, PROXY_PORT = 8583;
const chainClient = createPublicClient({ transport: http(`http://127.0.0.1:${CHAIN_PORT}`) });
const dir = mkdtempSync(join(tmpdir(), "wraith-agent-"));
const out = join(dir, "deployment.json");
const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let demo: ChildProcess;
let research: WalletConfig, priceFeed: WalletConfig;
let researchPath: string;
let paidTx: Hex;

// A pass-through in front of the chain that writes down what the wallet asks the node for,
// and can be told to refuse a history request the way a public node does.
type Call = { method: string; params: unknown[] };
const asked: Call[] = [];
let refuseNextLogs = 0;
let proxy: Server;
const logRanges = () => asked.filter((c) => c.method === "eth_getLogs").map((c) => { const f = c.params[0] as { fromBlock: Hex; toBlock: Hex }; return [Number(f.fromBlock), Number(f.toBlock)] as const; });

function makeConfig(name: string, file: string): WalletConfig {
  const to = join(dir, file);
  execFileSync(process.execPath, [path("../scripts/make-config.ts"), name, out, to], { stdio: "pipe" });
  return JSON.parse(readFileSync(to, "utf8"));
}

before(async () => {
  demo = spawn(process.execPath, [path("../../relayer/scripts/local-demo.ts")], {
    env: { ...process.env, CHAIN_PORT: String(CHAIN_PORT), RELAY_PORT: String(RELAY_PORT), OUT_FILE: out }, stdio: "ignore",
  });
  for (let i = 0; !existsSync(out); i++) {
    if (demo.exitCode !== null) throw new Error("the demo chain exited before it was ready (is `forge build` done in contracts/?)");
    if (i > 1200) throw new Error("demo chain did not come up");
    await wait(100);
  }
  research = makeConfig("Research agent", "research.json");
  priceFeed = makeConfig("price feed agent", "price-feed.json"); // names match without regard to case
  researchPath = join(dir, "research.json");

  proxy = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Call & { id: number };
    asked.push({ method: call.method, params: call.params });
    res.writeHead(200, { "content-type": "application/json" });
    if (call.method === "eth_getLogs" && refuseNextLogs > 0) {
      refuseNextLogs--;
      return res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32602, message: "exceed maximum block range: 5000" } }));
    }
    const upstream = await fetch(`http://127.0.0.1:${CHAIN_PORT}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call) });
    res.end(await upstream.text());
  });
  await new Promise<void>((r) => proxy.listen(PROXY_PORT, "127.0.0.1", r));
});
after(() => {
  proxy?.close();
  if (!demo?.pid) return;
  // The demo stops its chain when asked politely, which Windows cannot do: take the pair down together.
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
  else demo.kill();
});

const secretsOf = (c: WalletConfig) => [c.agentKey, c.seedHex, c.noteKey].filter(Boolean) as string[];
const leaks = (value: unknown, c: WalletConfig) => secretsOf(c).some((s) => JSON.stringify(value).toLowerCase().includes(s.slice(2).toLowerCase()));

test("the research agent sees its budget", async () => {
  // Seeded by the demo: 500 funded, 100 a day, two payments (12.50 and 30) already made today.
  const b = await balance(research);
  assert.deepEqual(b, { balance: "457.5", dailyLimit: "100", spentToday: "42.5", leftToday: "57.5", paused: false });
  assert.ok(!leaks(b, research));
});

test("a payment by name arrives, and the payee reads the amount from the chain", async () => {
  const before = await received(priceFeed);
  const paid = await pay({ to: "Price feed agent", amount: "7.25", purpose: "Spot prices, 20 calls" }, research);
  assert.equal(paid.status, "sent");
  assert.equal(paid.amount, "7.25");
  assert.equal(paid.reason, undefined);
  assert.ok(!leaks(paid, research));
  paidTx = paid.txHash!;

  const now = await received(priceFeed);
  assert.equal(now.length, before.length + 1, "exactly one new payment; cover outputs are not listed");
  const mine = now.find((r) => r.txHash === paid.txHash);
  assert.ok(mine, "the payee finds it");
  assert.equal(mine.amount, "7.25");
  assert.ok(mine.block > 0);
  assert.ok(!leaks(now, priceFeed));

  const b = await balance(research);
  assert.equal(b.balance, "450.25");
  assert.equal(b.spentToday, "49.75");
  assert.equal(b.leftToday, "50.25");
});

test("the cover for a payment is three different other people, never the payer", async () => {
  // The demo derives everyone's receiving keys from fixed labels, so the test can look for each person's output.
  const keysOf = (name: string) => generateRecipient(hexToBytes(keccak256(stringToBytes(`wraith local demo / ${name} seed`))));
  const block = (await chainClient.getTransactionReceipt({ hash: paidTx })).blockNumber;
  const outputsFor = async (recipient: ReturnType<typeof keysOf>) =>
    (await scan(chainClient, { announcer: research.announcer, factory: research.factory, accountCreationCode: research.accountCreationCode, recipient, fromBlock: block, toBlock: block })).found.filter((f) => f.txHash === paidTx).length;

  assert.equal(await outputsFor(generateRecipient(hexToBytes(priceFeed.seedHex))), 1, "the payee has the one real output");
  // Five people are registered. Without the payee and the payer that leaves exactly three, so each must appear once.
  assert.deepEqual(await Promise.all(["Mara", "Idris", "Wen"].map((n) => outputsFor(keysOf(n)))), [1, 1, 1], "each other person covers once, none twice");
  assert.equal(await outputsFor(generateRecipient(hexToBytes(research.seedHex))), 0, "the paying agent is not its own cover");
});

test("a payment over what is left today is refused before anything is sent or spent", async () => {
  const start = await balance(research);
  const tooMuch = (Number(start.leftToday) + 1).toString();
  const agent = privateKeyToAccount(research.agentKey).address;
  const [bnb, nonce, listed] = [await chainClient.getBalance({ address: agent }), await chainClient.getTransactionCount({ address: agent }), (await history(research)).length];

  const paid = await pay({ to: "Price feed agent", amount: tooMuch, purpose: "Everything you have" }, research);
  assert.equal(paid.status, "blocked");
  assert.equal(paid.amount, tooMuch);
  assert.equal(paid.txHash, undefined, "no transaction");
  assert.match(paid.reason!, /Nothing was sent and nothing was spent/);
  assert.match(paid.reason!, new RegExp(`more than the ${start.leftToday.replace(".", "\\.")} left of today's limit of 100`));

  // Over the balance is caught the same way, and says so.
  const overBalance = await pay({ to: "Price feed agent", amount: (Number(start.balance) + 1).toString(), purpose: "More than there is" }, research);
  assert.equal(overBalance.txHash, undefined);
  assert.match(overBalance.reason!, new RegExp(`more than the balance of ${start.balance.replace(".", "\\.")}`));

  assert.equal(await chainClient.getTransactionCount({ address: agent }), nonce, "the agent sent nothing");
  assert.equal(await chainClient.getBalance({ address: agent }), bnb, "and paid nothing: no network fee, no stipends");
  assert.deepEqual(await balance(research), start);
  assert.equal((await history(research)).length, listed, "a payment refused here never reached the chain");
});

test("a payment the contract itself blocks goes through carrying zero and moves nothing", async () => {
  const start = await balance(research);
  const tooMuch = (Number(start.leftToday) + 1).toString();
  const got = (await received(priceFeed)).length;

  // With the local check off, this is what the chain does with a payment over the limit.
  const paid = await pay({ to: research.names!["Price feed agent"]! /* by address this time */, amount: tooMuch, purpose: "Everything you have" }, research, { precheck: false });
  assert.equal(paid.status, "blocked");
  assert.equal(paid.amount, tooMuch);
  assert.match(paid.txHash!, /^0x[0-9a-f]{64}$/);
  assert.match(paid.reason!, /Nothing was sent/);
  assert.match(paid.reason!, /limit/);
  assert.match(paid.reason!, /balance/);

  assert.deepEqual(await balance(research), start, "balance, spent and left are unchanged");
  assert.equal((await received(priceFeed)).length, got, "the payee received nothing");
});

test("a wallet that cannot cover the stipends and the network fee is told so before sending", async () => {
  const agent = privateKeyToAccount(research.agentKey).address;
  const [bnb, nonce] = [await chainClient.getBalance({ address: agent }), await chainClient.getTransactionCount({ address: agent })];
  const attempt = (stipendWei: bigint) => pay({ to: "Price feed agent", amount: "1", purpose: "x" }, { ...research, stipendWei: stipendWei.toString() });

  await assert.rejects(attempt(bnb), /needs about .* BNB .*Ask the owner to top it up\. Nothing was sent/, "four stipends alone are more than it holds");
  // Exactly enough for the four stipends and nothing over for the network fee. The old check let this through.
  await assert.rejects(attempt(bnb / 4n), /plus the network fee\).*Nothing was sent/);
  assert.equal(await chainClient.getTransactionCount({ address: agent }), nonce);
  assert.equal(await chainClient.getBalance({ address: agent }), bnb);
});

test("history already read is kept: later calls only ask the node for new blocks", async () => {
  const viaProxy: WalletConfig = { ...priceFeed, rpcUrl: `http://127.0.0.1:${PROXY_PORT}` };
  const head = Number(await chainClient.getBlockNumber());
  const direct = await received(priceFeed);

  asked.length = 0;
  assert.deepEqual(await received(viaProxy), direct);
  assert.deepEqual(logRanges(), [[0, head]], "the first call reads from the start");

  asked.length = 0;
  assert.deepEqual(await received(viaProxy), direct, "the same answer the second time");
  const again = logRanges();
  assert.equal(again.length, 1);
  assert.ok(again[0]![0] > 0 && again[0]![0] >= head - 12, `only the last few blocks are read again, got ${again[0]}`);

  // The same holds for the payment history and for the directory of receiving keys used by pay.
  const mine: WalletConfig = { ...research, rpcUrl: `http://127.0.0.1:${PROXY_PORT}` };
  asked.length = 0;
  const first = await history(mine);
  assert.deepEqual(first, await history(research));
  assert.deepEqual(logRanges(), [[0, head]]);
  const blockLookups = asked.filter((c) => c.method === "eth_getBlockByNumber" && c.params[0] !== "latest").length;
  assert.equal(blockLookups, new Set(first.map((p) => p.block)).size, "one time lookup per block that holds a payment");
  asked.length = 0;
  assert.deepEqual(await history(mine), first);
  assert.ok(logRanges().every(([from]) => from >= head - 12));
  assert.equal(asked.filter((c) => c.method === "eth_getBlockByNumber" && c.params[0] !== "latest").length, 0, "block times are remembered");

  asked.length = 0;
  await assert.rejects(pay({ to: "Price feed agent", amount: "1", purpose: "x" }, { ...mine, stipendWei: (10n ** 30n).toString() }), /Nothing was sent/);
  assert.deepEqual(logRanges(), [[0, head]], "the directory is read once from the start");
});

test("a node that refuses a history request for its size is asked again for less", async () => {
  const viaProxy: WalletConfig = { ...priceFeed, rpcUrl: `http://127.0.0.1:${PROXY_PORT}` };
  const head = Number(await chainClient.getBlockNumber());
  asked.length = 0;
  refuseNextLogs = 1;
  assert.deepEqual(await received(viaProxy), await received(priceFeed), "nothing is lost");
  const ranges = logRanges();
  assert.deepEqual(ranges[0], [0, head]);
  const pieces = ranges.slice(1);
  assert.ok(pieces.length >= 2, "refused once, then read in smaller pieces");
  assert.ok(pieces.every(([from, to]) => to - from + 1 <= Math.ceil((head + 1) / 2)), "each no more than half of what was refused");
  assert.equal(pieces[0]![0], 0);
  assert.equal(pieces.at(-1)![1], head);
  for (let i = 1; i < pieces.length; i++) assert.equal(pieces[i]![0], pieces[i - 1]![1] + 1, "the pieces meet with no gap and no overlap");
});

test("bad requests fail with a plain message before anything is sent", async () => {
  const start = await history(research);
  await assert.rejects(pay({ to: "Nobody", amount: "1", purpose: "x" }, research), /Nobody called "Nobody".*Known names: .*Price feed agent/);
  await assert.rejects(pay({ to: "Price feed agent", amount: "ten", purpose: "x" }, research), /not a dollar amount/);
  await assert.rejects(pay({ to: "Price feed agent", amount: "0", purpose: "x" }, research), /more than zero/);
  await assert.rejects(pay({ to: "Price feed agent", amount: "1", purpose: " " }, research), /what the payment is for/);
  await assert.rejects(pay({ to: "0x00000000000000000000000000000000000000aa", amount: "1", purpose: "x" }, research), /has not published a receiving key/);
  assert.equal((await history(research)).length, start.length);
});

test("history lists every attempt, newest first, with the notes the owner reads", async () => {
  const h = await history(research);
  assert.equal(h.length, 5, "three seeded by the demo, two from this run");
  assert.deepEqual(h.map((p) => p.status), ["blocked", "sent", "blocked", "sent", "sent"]);
  const [blocked, sent] = h;
  assert.deepEqual({ to: blocked!.to, purpose: blocked!.purpose, sent: blocked!.sent }, { to: "Price feed agent", purpose: "Everything you have", sent: "0" });
  assert.deepEqual({ to: sent!.to, purpose: sent!.purpose, requested: sent!.requested, sent: sent!.sent }, { to: "Price feed agent", purpose: "Spot prices, 20 calls", requested: "7.25", sent: "7.25" });
  assert.equal(h[4]!.purpose, "Market data, 40 calls");
  assert.ok(h.every((p) => !Number.isNaN(Date.parse(p.time)) && p.block > 0));
  assert.ok(!leaks(h, research));
});

test("the MCP server offers four tools over stdio and answers wallet_balance", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath, args: [path("../src/server.ts")],
    env: { ...getDefaultEnvironment(), AGENT_WALLET_CONFIG: researchPath }, stderr: "pipe",
  });
  const client = new Client({ name: "wallet-test", version: "0.0.0" });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["wallet_balance", "wallet_history", "wallet_pay", "wallet_received"]);
    const payTool = tools.find((t) => t.name === "wallet_pay")!;
    assert.deepEqual(Object.keys(payTool.inputSchema.properties ?? {}).sort(), ["amount", "purpose", "to"]);
    assert.match(payTool.description!, /dollars/);
    assert.match(payTool.description!, /silently sends nothing/);
    assert.match(payTool.description!, /owner .*can see every payment/);

    const text = (r: Awaited<ReturnType<typeof client.callTool>>) => (r.content as { type: string; text: string }[])[0]!.text;
    const result = await client.callTool({ name: "wallet_balance", arguments: {} });
    assert.ok(!result.isError);
    assert.deepEqual(JSON.parse(text(result)), await balance(research));

    // A failure is a tool error with one plain sentence, and the server keeps running.
    const bad = await client.callTool({ name: "wallet_pay", arguments: { to: "Nobody", amount: "1", purpose: "test" } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /^Nobody called "Nobody"/);

    const hist = await client.callTool({ name: "wallet_history", arguments: {} });
    assert.equal(JSON.parse(text(hist)).count, 5);
    assert.ok(!leaks([text(result), text(bad), text(hist)], research));
  } finally {
    await client.close();
  }
});
