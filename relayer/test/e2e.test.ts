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
import { createPublicClient, createTestClient, createWalletClient, http, keccak256, concat, parseAbi, parseEther, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { announcerAbi, accountAbi, executeHash, signExecute, stealthAddress, toWire, type Call } from "../../sdk/src/account.ts";
import { scan } from "../../sdk/src/scanner.ts";
import { deriveStealthPublicKey, generateRecipient, sealMemo, verify } from "../../sdk/src/stealth.ts";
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

const post = async (body: unknown) => {
  const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: (await r.json()) as { txHash?: Hex; error?: string; account?: Address } };
};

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

  relayer = createRelayer({ publicClient, walletClient: wallet(relayerAccount), account: relayerAccount, chain, factory, accountCreationCode: creationCode });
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

  await t.test("relayer refuses a replay", async () => {
    const r = await post(toWire(good));
    assert.equal(r.status, 400);
    assert.match(r.body.error!, /simulation failed/);
  });
});
