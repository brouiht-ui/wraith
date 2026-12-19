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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { balance, history, pay, received, type WalletConfig } from "../src/wallet.ts";

const CHAIN_PORT = 8593, RELAY_PORT = 8592;
const dir = mkdtempSync(join(tmpdir(), "wraith-agent-"));
const out = join(dir, "deployment.json");
const path = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let demo: ChildProcess;
let research: WalletConfig, priceFeed: WalletConfig;
let researchPath: string;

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
});
after(() => {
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

test("a payment over what is left today is blocked and moves nothing", async () => {
  const start = await balance(research);
  const tooMuch = (Number(start.leftToday) + 1).toString();
  const got = (await received(priceFeed)).length;

  const paid = await pay({ to: research.names!["Price feed agent"]! /* by address this time */, amount: tooMuch, purpose: "Everything you have" }, research);
  assert.equal(paid.status, "blocked");
  assert.equal(paid.amount, tooMuch);
  assert.match(paid.reason!, /Nothing was sent/);
  assert.match(paid.reason!, /limit/);
  assert.match(paid.reason!, /balance/);

  assert.deepEqual(await balance(research), start, "balance, spent and left are unchanged");
  assert.equal((await received(priceFeed)).length, got, "the payee received nothing");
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
