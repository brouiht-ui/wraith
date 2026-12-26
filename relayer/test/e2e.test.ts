// End to end on a local chain: a sender pays a one-time account, the recipient's scanner
// finds it among other people's announcements and a spoof, and the recipient spends through
// the relayer without their own wallet ever touching the chain.
//
// The local chain has no ML-DSA precompile, so 0x71 is a mock that repeats answers from the
// real verifier (see contracts/test/MockMLDSA.sol). The payment here is plain BNB rather than
// an encrypted token, because the local chain has no Zama contracts either.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, concat, parseAbi, parseEther, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { announcerAbi, accountAbi, executeHash, signExecute, stealthAddress, toWire, type Call } from "../../sdk/src/account.ts";
import { scan } from "../../sdk/src/scanner.ts";
import { deriveStealthPublicKey, generateRecipient, recoverStealthKey, sealMemo, verify } from "../../sdk/src/stealth.ts";
import { createRelayer } from "../src/relayer.ts";

const PORT = 8599;
const RELAY_PORT = 8598;
const rpc = `http://127.0.0.1:${PORT}`;
const chain = { ...foundry, rpcUrls: { default: { http: [rpc] } } };
// Anvil's published development keys. Never used anywhere real.
const deployer = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");
const relayerAccount = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const sender = privateKeyToAccount("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a");

const artifact = (name: string, dir = name) => JSON.parse(readFileSync(new URL(`../../contracts/out/${dir}.sol/${name}.json`, import.meta.url), "utf8"));
const bytesOf = (h: Hex) => new Uint8Array(Buffer.from(h.slice(2), "hex"));

// No caching: this test reads the chain head right after writing to it.
const publicClient = createPublicClient({ chain, transport: http(rpc), cacheTime: 0, pollingInterval: 50 });
const testClient = createTestClient({ chain, transport: http(rpc), mode: "anvil" });
const wallet = (account: typeof deployer) => createWalletClient({ chain, transport: http(rpc), account });

let anvil: ChildProcess;
const logged: string[] = [];
let relayer: ReturnType<typeof createRelayer>;
let factory: Address, announcer: Address;
const creationCode = artifact("StealthAccount").bytecode.object as Hex;
const PRECOMPILE = "0x0000000000000000000000000000000000000071" as Address;

const recipient = generateRecipient(new Uint8Array(32).fill(7));
const stranger = generateRecipient(new Uint8Array(32).fill(9));
const bob = privateKeyToAccount(generatePrivateKey()).address;

async function deploy(name: string) {
  const a = artifact(name);
  const hash = await wallet(deployer).deployContract({ abi: a.abi, bytecode: a.bytecode.object });
  return (await publicClient.waitForTransactionReceipt({ hash })).contractAddress!;
}

/** Ask the real verifier, then teach the mock precompile the answer. */
async function oracle(publicKey: Hex, hash: Hex, signature: Hex) {
  const ok = verify(bytesOf(signature), bytesOf(hash), bytesOf(publicKey));
  if (ok) {
    const tx = await wallet(deployer).writeContract({ address: PRECOMPILE, abi: parseAbi(["function allow(bytes32)"]), functionName: "allow", args: [keccak256(concat([publicKey, hash, signature]))] });
    await publicClient.waitForTransactionReceipt({ hash: tx });
  }
  return ok;
}

type Answer = { txHash?: Hex; error?: string; account?: Address; duplicate?: boolean; retryAfter?: number };
const post = async (body: unknown, port = RELAY_PORT) => {
  const r = await fetch(`http://127.0.0.1:${port}/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: (await r.json()) as Answer };
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const relayerNonce = (blockTag: "latest" | "pending" = "pending") => publicClient.getTransactionCount({ address: relayerAccount.address, blockTag });
/** The relayer lets go of an account once it has seen the transaction in a block. */
async function settled(r: { inFlight: () => number } = relayer) {
  for (let i = 0; r.inFlight() > 0; i++) {
    if (i > 200) throw new Error("the relayer never let go of the account");
    await wait(25);
  }
}

/** A fresh one-time account of the recipient's with BNB in it, and a way to sign for it that the mock check accepts. */
async function fundedAccount(value = parseEther("0.02")) {
  const d = deriveStealthPublicKey(recipient.metaAddress);
  const key = recoverStealthKey(recipient, d.announcement)!;
  const account = stealthAddress(factory, creationCode, key.publicKey);
  await publicClient.waitForTransactionReceipt({ hash: await wallet(sender).sendTransaction({ to: account, value }) });
  const sign = async (calls: Call[], p: { fee?: bigint; nonce?: bigint; deadline?: bigint } = {}) => {
    const q = { chainId: chain.id, account, nonce: p.nonce ?? 0n, deadline: p.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 3600), fee: p.fee ?? parseEther("0.003"), calls };
    const signed = signExecute(key, q);
    assert.ok(await oracle(signed.publicKey, executeHash(q.chainId, q.account, q.nonce, q.deadline, q.fee, q.calls), signed.signature));
    return toWire(signed);
  };
  return { account, sign };
}
const payBob = (wei: bigint): Call[] => [{ to: bob, value: wei, data: "0x" }];

before(async () => {
  anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await publicClient.getBlockNumber();
      break;
    } catch {
      if (i > 100) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  announcer = await deploy("Announcer");
  factory = await deploy("StealthAccountFactory");
  const mock = await deploy("MockMLDSA");
  await testClient.setCode({ address: PRECOMPILE, bytecode: (await publicClient.getCode({ address: mock }))! });

  // Limits are tested on relayers of their own further down; this one is used by many tests from one address.
  relayer = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, rateLimit: { perIp: 1000, perAccount: 100 }, log: (line) => logged.push(line) });
  await new Promise<void>((r) => relayer.server.listen(RELAY_PORT, r));
});

after(() => {
  relayer?.server.close();
  anvil?.kill();
});

test("send, scan, and spend through the relayer", async (t) => {
  const paid = parseEther("0.01");

  // --- Sender: derive one-time accounts from public meta-addresses and announce them.
  const mine = deriveStealthPublicKey(recipient.metaAddress);
  const theirs = deriveStealthPublicKey(stranger.metaAddress);
  const myAccount = stealthAddress(factory, creationCode, mine.publicKey);
  const theirAccount = stealthAddress(factory, creationCode, theirs.publicKey);
  const attacker = privateKeyToAccount(generatePrivateKey()).address;
  const fromBlock = await publicClient.getBlockNumber();

  const announce = async (account: Address, d: typeof mine, memo: Hex) => {
    const hash = await wallet(sender).writeContract({ address: announcer, abi: announcerAbi, functionName: "announce", args: [account, toHex(d.announcement.viewTag, { size: 1 }), toHex(d.announcement.ciphertext), memo] });
    await publicClient.waitForTransactionReceipt({ hash });
  };
  await announce(theirAccount, theirs, "0x");
  await announce(myAccount, mine, toHex(sealMemo(paid, mine.memoKey)));
  // A spoof: a genuine ciphertext for the recipient, but naming an account they do not control.
  await announce(attacker, mine, "0x");
  await publicClient.waitForTransactionReceipt({ hash: await wallet(sender).sendTransaction({ to: myAccount, value: paid }) });
  assert.equal(await publicClient.getCode({ address: myAccount }), undefined, "the account is paid before it exists");

  // --- Recipient: scan. Their own wallet sends nothing.
  const result = await scan(publicClient, { announcer, factory, accountCreationCode: creationCode, recipient, fromBlock, toBlock: await publicClient.getBlockNumber() });
  assert.equal(result.seen, 3);
  assert.equal(result.found.length, 1, "exactly one payment is ours");
  assert.equal(result.spoofed, 1, "the spoofed announcement is recognised and dropped");
  const found = result.found[0]!;
  assert.equal(found.account.toLowerCase(), myAccount.toLowerCase());
  assert.equal(found.claimedAmount, paid, "the memo decrypts to the amount the sender stated");
  const strangerView = await scan(publicClient, { announcer, factory, accountCreationCode: creationCode, recipient: stranger, fromBlock, toBlock: await publicClient.getBlockNumber() });
  assert.equal(strangerView.found.length, 1);
  assert.equal(strangerView.found[0]!.claimedAmount, undefined, "a stranger cannot read our memo");

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const calls: Call[] = [{ to: bob, value: parseEther("0.004"), data: "0x" }];
  const signFor = async (c: Call[], fee: bigint, nonce = 0n) => {
    const signed = signExecute(found.key, { chainId: chain.id, account: found.account, nonce, deadline, fee, calls: c });
    assert.ok(await oracle(signed.publicKey, executeHash(chain.id, found.account, nonce, deadline, fee, c), signed.signature), "real verifier accepts our signature");
    return signed;
  };

  await t.test("relayer refuses a fee that does not cover gas", async () => {
    const r = await post(toWire(await signFor(calls, 1n)));
    assert.equal(r.status, 402);
    assert.match(r.body.error!, /fee too low/);
  });

  const fee = parseEther("0.003");
  const good = await signFor(calls, fee);

  await t.test("relayer refuses a tampered action without spending gas", async () => {
    const before = await publicClient.getTransactionCount({ address: relayerAccount.address });
    const evil = { ...toWire(good), calls: [{ to: attacker, value: parseEther("0.009").toString(), data: "0x" }] };
    const r = await post(evil);
    assert.equal(r.status, 400);
    assert.match(r.body.error!, /simulation failed/);
    assert.equal(await publicClient.getTransactionCount({ address: relayerAccount.address }), before, "nothing was sent");
    assert.equal(await publicClient.getBalance({ address: attacker }), 0n);
  });

  await t.test("relayer rejects malformed requests", async () => {
    assert.equal((await post({ ...toWire(good), publicKey: "0x1234" })).status, 400);
    assert.equal((await post({ ...toWire(good), deadline: "1" })).status, 400);
  });

  await t.test("relayer deploys the account and executes the signed action", async () => {
    const relayerBefore = await publicClient.getBalance({ address: relayerAccount.address });
    const r = await post(toWire(good));
    assert.equal(r.status, 200, r.body.error);
    assert.equal(r.body.account!.toLowerCase(), myAccount.toLowerCase());
    const receipt = await publicClient.waitForTransactionReceipt({ hash: r.body.txHash! });
    assert.equal(receipt.status, "success");
    assert.equal(receipt.from.toLowerCase(), relayerAccount.address.toLowerCase(), "the relayer, not the recipient, sent the transaction");
    assert.equal(await publicClient.getBalance({ address: bob }), parseEther("0.004"));
    assert.equal(await publicClient.readContract({ address: myAccount, abi: accountAbi, functionName: "nonce" }), 1n);
    assert.equal(await publicClient.getBalance({ address: myAccount }), paid - parseEther("0.004") - fee);
    const relayerAfter = await publicClient.getBalance({ address: relayerAccount.address });
    assert.ok(relayerAfter > relayerBefore, "the fee more than covered the relayer's gas");
  });

  await t.test("a replay is answered with the first transaction and sends nothing", async () => {
    await settled();
    const first = await publicClient.getTransactionReceipt({ hash: (await post(toWire(good))).body.txHash! });
    const before = await relayerNonce();
    const r = await post(toWire(good));
    assert.equal(r.status, 200);
    assert.equal(r.body.duplicate, true);
    assert.equal(r.body.txHash, first.transactionHash, "the same transaction, not a new one");
    assert.equal(await relayerNonce(), before, "nothing was sent");
    assert.equal(await publicClient.getBalance({ address: bob }), parseEther("0.004"), "bob was paid once");
  });

  await t.test("a used signature from a relayer with no memory of it fails simulation", async () => {
    // What stops a replay in the end is the account's nonce, not any relayer's memory.
    const fresh = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, log: () => {} });
    const before = await relayerNonce();
    await assert.rejects(fresh.relay(toWire(good)), /simulation failed: BadSignature/);
    assert.equal(await relayerNonce(), before);
  });
});

test("the same action posted twice at once goes out in one transaction", async () => {
  const a = await fundedAccount();
  const action = await a.sign(payBob(1n));
  const before = await relayerNonce();
  const [x, y] = await Promise.all([post(action), post(action)]);
  assert.deepEqual([x.status, y.status], [200, 200]);
  assert.equal(x.body.txHash, y.body.txHash);
  assert.equal([x, y].filter((r) => r.body.duplicate).length, 1, "one of the two was recognised as a copy");
  assert.equal((await publicClient.waitForTransactionReceipt({ hash: x.body.txHash! })).status, "success");
  await settled();
  assert.equal(await relayerNonce(), before + 1, "the relayer sent, and paid for, one transaction");
});

test("while an account's action waits for its block, nothing else is sent for that account", async () => {
  const a = await fundedAccount();
  const other = await fundedAccount();
  // All signed up front: the mock signature check needs a mined transaction to learn each one.
  const first = await a.sign(payBob(2n));
  const different = await a.sign(payBob(3n));
  const next = await a.sign(payBob(4n), { nonce: 1n });
  const unrelated = await other.sign(payBob(5n));
  const before = await relayerNonce();

  await testClient.setAutomine(false);
  try {
    const sent = await post(first);
    assert.equal(sent.status, 200, sent.body.error);
    assert.equal(await relayerNonce("pending"), before + 1);
    assert.equal(await relayerNonce("latest"), before, "sent but not in a block yet");
    assert.equal(relayer.inFlight(), 1);

    // The audited case: the same signed action again while the first is pending. At the
    // latest state it would pass simulation, be sent, revert on the nonce and cost the relayer.
    const again = await post(first);
    assert.deepEqual([again.status, again.body.txHash, again.body.duplicate], [200, sent.body.txHash, true]);

    // A different action for the same account, valid against the latest state, is held back too.
    const second = await post(different);
    assert.equal(second.status, 409);
    assert.match(second.body.error!, /still being relayed/);

    // Other accounts are not held up by it.
    const elsewhere = await post(unrelated);
    assert.equal(elsewhere.status, 200, elsewhere.body.error);

    assert.equal(await relayerNonce("pending"), before + 2, "one transaction per account, whatever was posted");

    await testClient.mine({ blocks: 1 });
    assert.equal((await publicClient.waitForTransactionReceipt({ hash: sent.body.txHash! })).status, "success");
    await settled();
  } finally {
    await testClient.setAutomine(true);
  }

  // Once the first is in a block the account is free again, for its next nonce.
  const stale = await post(different);
  assert.equal(stale.status, 400, "the action signed for the old nonce is dead");
  assert.match(stale.body.error!, /simulation failed: BadSignature/);
  const third = await post(next);
  assert.equal(third.status, 200, third.body.error);
  assert.equal((await publicClient.waitForTransactionReceipt({ hash: third.body.txHash! })).status, "success");
  await settled();
  assert.equal(await publicClient.readContract({ address: a.account, abi: accountAbi, functionName: "nonce" }), 2n);
});

test("a relayer that restarts does not resend what is still pending", async () => {
  // A second relayer on the same wallet knows nothing about the first one's sends. Simulating
  // against pending state is what tells it the action is already on its way.
  const a = await fundedAccount();
  const action = await a.sign(payBob(6n));
  const restarted = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, log: () => {} });
  const before = await relayerNonce();
  await testClient.setAutomine(false);
  try {
    const sent = await relayer.relay(action);
    await assert.rejects(restarted.relay(action), /simulation failed: BadSignature/);
    assert.equal(await relayerNonce("pending"), before + 1);
    await testClient.mine({ blocks: 1 });
    await publicClient.waitForTransactionReceipt({ hash: sent.txHash });
    await settled();
  } finally {
    await testClient.setAutomine(true);
  }
});

test("requests are limited per caller and per account", async () => {
  const limited = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, rateLimit: { perIp: 6, perAccount: 2 }, log: () => {} });
  await new Promise<void>((r) => limited.server.listen(RELAY_PORT - 1, "127.0.0.1", r));
  try {
    const before = await relayerNonce();
    const a = await fundedAccount();
    // Well-formed, but for calls the account never signed: each one costs the relayer a simulation.
    const bad = { ...(await a.sign(payBob(1n))), calls: [{ to: bob, value: "9", data: "0x" }] };
    assert.equal((await post(bad, RELAY_PORT - 1)).status, 400);
    assert.equal((await post(bad, RELAY_PORT - 1)).status, 400);
    const third = await post(bad, RELAY_PORT - 1);
    assert.equal(third.status, 429, "the third for one account in a minute is turned away unsimulated");
    assert.match(third.body.error!, /this account/);
    assert.ok(third.body.retryAfter! > 0 && Number(third.headers.get("retry-after")) === third.body.retryAfter);

    // Per caller: whatever is in the request, the seventh from one address is not even read.
    for (let i = 0; i < 3; i++) assert.equal((await post({ nonsense: i }, RELAY_PORT - 1)).status, 400);
    const flood = await post({ nonsense: true }, RELAY_PORT - 1);
    assert.equal(flood.status, 429);
    assert.match(flood.body.error!, /too many requests/);
    // Reading the fee is not counted against the caller.
    assert.equal((await fetch(`http://127.0.0.1:${RELAY_PORT - 1}/info`)).status, 200);
    assert.equal(await relayerNonce(), before, "none of it was sent");
  } finally {
    limited.server.close();
  }
});

test("only allowed web origins may use the relayer from a browser", async () => {
  const ask = (origin: string | undefined, method = "GET", path = "/info") => new Promise<{ status: number; allow?: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: RELAY_PORT, path, method, headers: origin ? { origin } : {} }, (res) => {
      res.resume();
      res.on("end", () => resolve({ status: res.statusCode!, allow: res.headers["access-control-allow-origin"] as string | undefined }));
    });
    req.on("error", reject);
    req.end();
  });
  // The default: pages served from this machine, on any port.
  assert.deepEqual(await ask("http://localhost:5173"), { status: 200, allow: "http://localhost:5173" });
  assert.deepEqual(await ask("http://127.0.0.1:4173", "OPTIONS", "/relay"), { status: 204, allow: "http://127.0.0.1:4173" });
  // Any other site is refused outright, and gets no header that would let a browser read the answer.
  assert.deepEqual(await ask("https://evil.example"), { status: 403, allow: undefined });
  assert.deepEqual(await ask("https://evil.example", "POST", "/relay"), { status: 403, allow: undefined });
  assert.deepEqual(await ask("http://localhost.evil.example"), { status: 403, allow: undefined });
  // A caller that is not a browser sends no Origin and is served as before.
  assert.deepEqual(await ask(undefined), { status: 200, allow: undefined });

  // A relayer for a real site names that site.
  const site = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, allowedOrigins: ["https://wallet.example/"], log: () => {} });
  await new Promise<void>((r) => site.server.listen(RELAY_PORT - 1, "127.0.0.1", r));
  try {
    const at = (origin: string) => fetch(`http://127.0.0.1:${RELAY_PORT - 1}/info`, { headers: { origin } }).then((r) => [r.status, r.headers.get("access-control-allow-origin")]);
    assert.deepEqual(await at("https://wallet.example"), [200, "https://wallet.example"]);
    assert.deepEqual(await at("http://localhost:5173"), [403, null]);
  } finally {
    site.server.close();
  }
});

test("a failure is logged with its reason and answered without it", async () => {
  // A relayer whose chain node is gone.
  const lines: string[] = [];
  const dead = createPublicClient({ chain, transport: http("http://127.0.0.1:1", { retryCount: 0 }) });
  const broken = createRelayer({ publicClient: dead, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, log: (line) => lines.push(line) });
  await new Promise<void>((r) => broken.server.listen(RELAY_PORT - 1, "127.0.0.1", r));
  try {
    const a = await fundedAccount();
    const action = await a.sign(payBob(1n));
    const r = await post(action, RELAY_PORT - 1);
    assert.equal(r.status, 503);
    assert.match(r.body.error!, /cannot reach its chain node right now; nothing was sent \(ref [a-z0-9]+\)/);
    assert.ok(!/127\.0\.0\.1:1|fetch failed|HTTP request/i.test(r.body.error!), "the caller is not told how the relayer is set up");

    assert.equal(lines.length, 1, "one line per failure");
    const ref = /ref ([a-z0-9]+)/.exec(r.body.error!)![1]!;
    assert.ok(lines[0]!.includes(ref), "the answer points at the log line");
    assert.ok(lines[0]!.includes(a.account), "the log names the one-time account");
    assert.match(lines[0]!, /HTTP request failed|fetch failed/i, "and gives the real reason");
    assert.ok(!lines[0]!.includes(action.signature.slice(2, 80)) && !lines[0]!.includes(action.publicKey.slice(2, 80)), "but no signature or key");
    assert.ok(lines[0]!.length < 600);
    assert.equal(broken.inFlight(), 0, "a failed attempt does not leave the account locked");

    // A malformed request is the caller's mistake: answered plainly and not logged.
    assert.equal((await post({ nonsense: true }, RELAY_PORT - 1)).status, 400);
    assert.equal(lines.length, 1);
  } finally {
    broken.server.close();
  }
  assert.ok(logged.every((l) => !/0x[0-9a-f]{200}/i.test(l)), "nothing the main relayer logged holds a signature or a key");
});

test("an account whose relayed action reverted on chain is turned away for a while", async () => {
  // Last in this file: it moves the chain's clock forward.
  const a = await fundedAccount();
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 45);
  const expiring = await a.sign(payBob(7n), { deadline });
  const later = await a.sign(payBob(8n));
  const strict = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode, penaltyMs: 60_000, log: (line) => logged.push(line) });
  const relayerBefore = await publicClient.getBalance({ address: relayerAccount.address });

  await testClient.setAutomine(false);
  let txHash: Hex;
  try {
    // It passes simulation now, and then sits unmined until its deadline has gone by.
    ({ txHash } = await strict.relay(expiring));
    await testClient.setNextBlockTimestamp({ timestamp: deadline + 60n });
    await testClient.mine({ blocks: 1 });
  } finally {
    await testClient.setAutomine(true);
  }
  assert.equal((await publicClient.waitForTransactionReceipt({ hash: txHash })).status, "reverted");
  await settled(strict);
  assert.ok(await publicClient.getBalance({ address: relayerAccount.address }) < relayerBefore, "the relayer paid for that and got nothing back");

  // The nonce was not used, so the account could ask again at once. It is made to wait.
  const before = await relayerNonce();
  await assert.rejects(strict.relay(later), (e: { status: number; retryAfter: number; message: string }) => e.status === 429 && e.retryAfter > 0 && e.retryAfter <= 60 && /failed on chain/.test(e.message));
  await assert.rejects(strict.relay(expiring), (e: { status: number }) => e.status === 429, "the reverted action is not answered as a copy either");
  assert.equal(await relayerNonce(), before);
  assert.ok(logged.some((l) => l.includes(txHash) && l.includes(a.account) && /reverted on chain/.test(l)), "and it is logged");

  // Other accounts are unaffected.
  const b = await fundedAccount();
  const fine = await strict.relay(await b.sign(payBob(9n)));
  assert.equal((await publicClient.waitForTransactionReceipt({ hash: fine.txHash })).status, "success");
  await settled(strict);
});
