// The local demo script around its edges: it must not deploy onto a chain it did not start,
// and it must not leave its own chain running when it fails part-way.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";

const script = fileURLToPath(new URL("../scripts/local-demo.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "wraith-guard-"));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const started: ChildProcess[] = [];

/** Whether a chain node answers on the port. */
const answers = (port: number) => fetch(`http://127.0.0.1:${port}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }), signal: AbortSignal.timeout(1000) }).then((r) => r.ok, () => false);

/** Runs the demo to its end and returns how it ended and what it said. */
function runDemo(env: Record<string, string>, timeoutMs: number) {
  return new Promise<{ code: number | null; stderr: string; stdout: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    started.push(child);
    let stderr = "", stdout = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const timer = setTimeout(() => reject(new Error(`the demo was still running after ${timeoutMs} ms:\n${stdout}\n${stderr}`)), timeoutMs);
    child.on("exit", (code) => { clearTimeout(timer); resolve({ code, stderr, stdout }); });
  });
}

after(() => {
  for (const child of started) {
    if (child.exitCode !== null || !child.pid) continue;
    if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    else child.kill();
  }
});

test("the demo refuses a port where a chain with existing state already answers, and leaves that chain alone", async () => {
  const PORT = 8587;
  const chain = { ...foundry, rpcUrls: { default: { http: [`http://127.0.0.1:${PORT}`] } } };
  const anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  started.push(anvil);
  try {
    for (let i = 0; !(await answers(PORT)); i++) {
      if (i > 100) throw new Error("anvil did not start");
      await wait(100);
    }
    // Somebody's chain, with something already on it. Anvil's published development key; never used anywhere real.
    const someone = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
    const client = createPublicClient({ chain, transport: http() });
    await client.waitForTransactionReceipt({ hash: await createWalletClient({ chain, transport: http(), account: someone }).sendTransaction({ to: someone.address, value: parseEther("1") }), pollingInterval: 50 });
    const height = await client.getBlockNumber();
    assert.ok(height > 0n);

    const out = join(dir, "refused.json");
    const run = await runDemo({ CHAIN_PORT: String(PORT), RELAY_PORT: "8586", OUT_FILE: out }, 20_000);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /existing state .* already running on port 8587/);
    assert.ok(!existsSync(out), "no deployment file was written");
    assert.equal(await client.getBlockNumber(), height, "nothing was sent to the chain");
    assert.ok(await answers(PORT), "and the chain, which the demo did not start, is still running");
  } finally {
    anvil.kill();
  }
});

test("the demo refuses a port held by a chain with another id", async () => {
  const PORT = 8587;
  const anvil = spawn("anvil", ["--port", String(PORT), "--chain-id", "97", "--silent"], { stdio: "ignore" });
  started.push(anvil);
  try {
    for (let i = 0; !(await answers(PORT)); i++) {
      if (i > 100) throw new Error("anvil did not start");
      await wait(100);
    }
    const run = await runDemo({ CHAIN_PORT: String(PORT), RELAY_PORT: "8586", OUT_FILE: join(dir, "wrong-chain.json") }, 20_000);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /already answers as chain 97, not the local demo chain 31337/);
    assert.ok(await answers(PORT));
  } finally {
    anvil.kill();
  }
});

test("the demo refuses a port held by something that is not a chain", async () => {
  const PORT = 8587;
  const web = createServer((_req, res) => res.end("<html>hello</html>"));
  await new Promise<void>((r) => web.listen(PORT, "127.0.0.1", r));
  try {
    const run = await runDemo({ CHAIN_PORT: String(PORT), RELAY_PORT: "8586", OUT_FILE: join(dir, "not-a-chain.json") }, 20_000);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /port 8587 is in use by something that is not a chain node/);
  } finally {
    web.close();
  }
});

test("when setup fails after the chain is up, the demo takes its chain down with it", async () => {
  const CHAIN_PORT = 8585, RELAY_PORT = 8584;
  // The relay port is taken, which the demo only finds out at the very end of its setup.
  const squatter = createServer((_req, res) => res.end("busy"));
  await new Promise<void>((r) => squatter.listen(RELAY_PORT, "127.0.0.1", r));
  try {
    assert.equal(await answers(CHAIN_PORT), false, "the port is free to begin with");
    const run = await runDemo({ CHAIN_PORT: String(CHAIN_PORT), RELAY_PORT: String(RELAY_PORT), OUT_FILE: join(dir, "failed.json") }, 120_000);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /local demo failed: .*EADDRINUSE/);
    assert.ok(!existsSync(join(dir, "failed.json")), "and it did not announce itself as ready");
    for (let i = 0; i < 20 && (await answers(CHAIN_PORT)); i++) await wait(100);
    assert.equal(await answers(CHAIN_PORT), false, "the chain it started is gone");
  } finally {
    squatter.close();
  }
});
