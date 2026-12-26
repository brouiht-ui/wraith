// Agent allowances on the local demo chain: the seeded history of the two demo agents reads
// back, the paid agent finds its money, and a fresh owner runs an allowance through its whole
// life: create, pay, limit, pause, withdraw.
//
// Zama's network is a local stand-in here (see sdk/src/fhe-local.ts), so amounts are readable
// on this node. What this proves is that the limit is enforced on the handles, that a blocked
// payment looks like any other from outside, and that the SDK reads all of it back correctly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, getAbiItem, hexToBytes, http, numberToHex, parseEther, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { announcerAbi, registryAbi } from "../../sdk/src/account.ts";
import { agentPay, allowanceAbi, allowanceActivity, createAllowance, fundAllowance, listAllowances, newNoteKey, openNote, readAllowance, sealNote, setDailyLimit, setPaused, withdrawAllowance } from "../../sdk/src/agent.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { scan } from "../../sdk/src/scanner.ts";
import { generateRecipient } from "../../sdk/src/stealth.ts";
import { erc20Abi, wrapperAbi } from "../../sdk/src/token.ts";
import type { Encrypt } from "../../sdk/src/send.ts";

const CHAIN_PORT = 8591, RELAY_PORT = 8590;
const rpc = `http://127.0.0.1:${CHAIN_PORT}`;
const chain = { ...foundry, rpcUrls: { default: { http: [rpc] } } };
const out = join(mkdtempSync(join(tmpdir(), "wraith-")), "deployment.json");
const UNIT = 10n ** 6n;
const STIPEND = parseEther("0.02");
const publicClient = createPublicClient({ chain, transport: http(rpc), cacheTime: 0, pollingInterval: 100 });
const walletFor = (key: Hex) => createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(key) });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const encrypt: Encrypt = (x) => encryptAmounts(publicClient, x);
const read = (handle: Hex) => readLocal(publicClient, handle);

type DemoAgent = { name: string; id: string; address: Address; key: Hex; seedHex: Hex; noteKey: Hex; owner: string };
let demo: ChildProcess;
let cfg: {
  announcer: Address; factory: Address; registry: Address; accountCreationCode: Hex; usd: Address; privateUsd: Address; router: Address;
  devWalletKey: Hex; contacts: { name: string; address: Address }[];
  allowance: Address; agents: DemoAgent[]; ownerKeys: Record<string, Hex>;
};
let research: DemoAgent, priceFeed: DemoAgent;

const balanceOf = async (a: Address) => read(await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [a] }));
const announcements = async (txHash: Hex) => (await publicClient.getLogs({ address: cfg.announcer, event: getAbiItem({ abi: announcerAbi, name: "Announcement" }), fromBlock: 0n })).filter((l) => l.transactionHash === txHash);

before(async () => {
  demo = spawn(process.execPath, [new URL("../scripts/local-demo.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], {
    env: { ...process.env, CHAIN_PORT: String(CHAIN_PORT), RELAY_PORT: String(RELAY_PORT), OUT_FILE: out }, stdio: "ignore",
  });
  for (let i = 0; !existsSync(out); i++) {
    if (i > 1200) throw new Error("demo chain did not come up");
    await wait(100);
  }
  cfg = JSON.parse(readFileSync(out, "utf8"));
  [research, priceFeed] = [cfg.agents.find((a) => a.name === "Research agent")!, cfg.agents.find((a) => a.name === "Price feed agent")!];
});
after(() => {
  if (!demo?.pid) return;
  // The demo stops its chain when asked politely, which Windows cannot do: take the pair down together.
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
  else demo.kill();
});

test("the demo seeds two agents owned by Mara", async () => {
  const mara = cfg.contacts.find((c) => c.name === "Mara")!.address;
  assert.equal(cfg.agents.length, 2);
  assert.equal(privateKeyToAccount(cfg.ownerKeys.Mara!).address, mara, "ownerKeys.Mara is Mara's key");
  for (const a of cfg.agents) assert.equal(privateKeyToAccount(a.key).address, a.address);

  const listed = await listAllowances(publicClient, { allowance: cfg.allowance, owner: mara });
  assert.deepEqual(listed.map((l) => [l.id.toString(), l.agent]), cfg.agents.map((a) => [a.id, a.address]));
  assert.deepEqual((await listAllowances(publicClient, { allowance: cfg.allowance, agent: priceFeed.address })).map((l) => l.id), [BigInt(priceFeed.id)]);

  const r = await readAllowance(publicClient, { allowance: cfg.allowance, id: BigInt(research.id), read });
  assert.deepEqual({ ...r, periodStart: 0n }, { id: BigInt(research.id), owner: mara, agent: research.address, paused: false, periodStart: 0n, balance: 457_500_000n, dailyLimit: 100n * UNIT, spent: 42_500_000n });
  assert.ok(r.periodStart > 0n);
  const p = await readAllowance(publicClient, { allowance: cfg.allowance, id: BigInt(priceFeed.id), read });
  assert.deepEqual([p.balance, p.dailyLimit, p.spent], [200n * UNIT, 50n * UNIT, 0n]);
  await assert.rejects(readAllowance(publicClient, { allowance: cfg.allowance, id: 99n, read }), /no allowance/);
});

test("the seeded history reads back: two sent, one blocked, notes only for the key holder", async () => {
  const id = BigInt(research.id);
  const activity = await allowanceActivity(publicClient, { allowance: cfg.allowance, id, read, noteKey: research.noteKey });
  assert.equal(activity.length, 3);
  // Newest first.
  assert.deepEqual(activity.map((p) => [p.requested, p.sent, p.blocked]), [[80n * UNIT, 0n, true], [30n * UNIT, 30n * UNIT, false], [12_500_000n, 12_500_000n, false]]);
  assert.ok(activity[0]!.block > activity[1]!.block && activity[1]!.block > activity[2]!.block);
  assert.ok(activity.every((p) => p.outputs === 4 && p.stipendEach === STIPEND && p.time > 0n));
  assert.deepEqual(activity[2]!.note, { to: "Price feed agent", purpose: "Market data, 40 calls" });
  assert.ok(activity.every((p) => p.note?.to === "Price feed agent" && p.note.purpose.length > 0));

  // Without the key, or with someone else's, the notes stay shut.
  assert.ok((await allowanceActivity(publicClient, { allowance: cfg.allowance, id, read })).every((p) => p.note === undefined));
  const wrong = await allowanceActivity(publicClient, { allowance: cfg.allowance, id, read, noteKey: priceFeed.noteKey });
  assert.deepEqual(wrong.map((p) => [p.sent, p.note]), activity.map((p) => [p.sent, undefined]));
  assert.equal((await allowanceActivity(publicClient, { allowance: cfg.allowance, id: BigInt(priceFeed.id), read })).length, 0);

  // A blocked payment is, from outside, the same transaction as a sent one.
  const [blocked, sent] = await Promise.all([activity[0]!, activity[1]!].map((p) => publicClient.getTransactionReceipt({ hash: p.txHash })));
  assert.equal(blocked!.status, "success");
  assert.equal(blocked!.logs.length, sent!.logs.length);
  assert.deepEqual(blocked!.logs.map((l) => [l.address, l.topics[0], l.data.length]), sent!.logs.map((l) => [l.address, l.topics[0], l.data.length]));
});

test("notes seal and open", async () => {
  const k = newNoteKey();
  assert.match(k, /^0x[0-9a-f]{64}$/);
  const note = { to: "Wen", purpose: "Translation, 3 pages — ünïcode" };
  const sealed = await sealNote(k, note);
  assert.deepEqual(await openNote(k, sealed), note);
  assert.notEqual(await sealNote(k, note), sealed, "a fresh nonce every time");
  assert.equal(await openNote(newNoteKey(), sealed), undefined);
  assert.equal(await openNote(k, "0x"), undefined);
  assert.equal(await openNote(k, (sealed.slice(0, -2) + (sealed.endsWith("00") ? "01" : "00")) as Hex), undefined, "tampering is caught");
});

test("the paid agent finds its payments with its own seed", async () => {
  const keys = generateRecipient(hexToBytes(priceFeed.seedHex));
  assert.equal(await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "registrantCount" }), 5n, "three contacts and two agents have published keys");
  const { found } = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: keys, fromBlock: 0n, toBlock: await publicClient.getBlockNumber() });
  // Three accounts were announced to it. The blocked payment's memo still claims 80, but the
  // account holds an encrypted zero: a memo is the payer's word, the balance is the truth.
  assert.deepEqual(found.map((f) => f.claimedAmount), [12_500_000n, 30n * UNIT, 80n * UNIT]);
  const held = await Promise.all(found.map((f) => balanceOf(f.account)));
  assert.deepEqual(held, [12_500_000n, 30n * UNIT, 0n]);
  assert.equal(held.filter((v) => v > 0n).length, 2, "exactly two payments arrived");
});

test("a paid transaction shows four look-alike outputs and no amount", async () => {
  const activity = await allowanceActivity(publicClient, { allowance: cfg.allowance, id: BigInt(research.id), read });
  const first = activity[2]!; // 12.50
  const announced = await announcements(first.txHash);
  assert.equal(announced.length, 4);
  assert.ok(announced.every((l) => l.args.caller!.toLowerCase() === cfg.allowance.toLowerCase()), "announced by the allowance contract, not the agent");
  const accounts = announced.map((l) => l.args.stealthAccount!);
  assert.equal(new Set(accounts).size, 4);
  const stipends = await Promise.all(accounts.map((a) => publicClient.getBalance({ address: a })));
  assert.deepEqual(stipends, [STIPEND, STIPEND, STIPEND, STIPEND], "every output carries the same stipend");
  const handles = await Promise.all(accounts.map((a) => publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [a] })));
  assert.equal(new Set(handles).size, 4, "four distinct balance handles");
  assert.ok(handles.every((h) => !/^0x0+$/.test(h)), "decoys hold an encrypted zero, not nothing");
  assert.deepEqual((await Promise.all(handles.map(read))).sort((a, b) => Number(a - b)), [0n, 0n, 0n, 12_500_000n]);

  // Nothing our contracts emit carries the amount. (The stand-in FHE stack's own bookkeeping is not checked: locally it is readable by design.)
  const receipt = await publicClient.getTransactionReceipt({ hash: first.txHash });
  const ours = receipt.logs.filter((l) => [cfg.allowance, cfg.privateUsd, cfg.announcer].some((a) => a.toLowerCase() === l.address.toLowerCase()));
  const paid = ours.filter((l) => l.address.toLowerCase() === cfg.allowance.toLowerCase());
  assert.equal(paid.length, 1);
  assert.ok(ours.length >= 9, "one Paid, four transfers, four announcements");
  const plain = numberToHex(12_500_000n, { size: 32 }).slice(2);
  for (const l of ours) {
    assert.ok(!l.data.includes(plain), "amount not in event data");
    assert.ok(l.topics.every((t) => t.slice(2) !== plain), "amount not in event topics");
  }
  console.log(`      pay with 4 outputs: gas ${receipt.gasUsed}`);
});

test("a fresh owner: create, pay, limit, pause, withdraw", async () => {
  const owner = walletFor(cfg.devWalletKey);
  const me = owner.account.address;
  const mined = (hash: Hex) => publicClient.waitForTransactionReceipt({ hash });
  await mined(await owner.writeContract({ address: cfg.usd, abi: erc20Abi, functionName: "approve", args: [cfg.privateUsd, 1_000n * UNIT] }));
  await mined(await owner.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "wrap", args: [me, 1_000n * UNIT] }));
  const startedWith = await balanceOf(me);
  assert.equal(startedWith, 1_000n * UNIT);

  const agent = walletFor(generatePrivateKey());
  const noteKey = newNoteKey();
  const payee = generateRecipient(crypto.getRandomValues(new Uint8Array(32)));
  const decoys = cfg.agents.map((a) => generateRecipient(hexToBytes(a.seedHex)).metaAddress).concat(generateRecipient(new Uint8Array(32).fill(3)).metaAddress);
  const state = () => readAllowance(publicClient, { allowance: cfg.allowance, id, read });
  const pay = (amount: bigint, purpose: string) => agentPay(agent, publicClient, {
    allowance: cfg.allowance, id, encrypt, read, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode,
    recipient: payee.metaAddress, amount, decoys, stipendEach: STIPEND, noteKey, note: { to: "Translator", purpose },
  });

  // Create: 300 in, 100 a day, and a BNB top-up so the agent can pay for gas and stipends.
  assert.equal(await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "isOperator", args: [me, cfg.allowance] }), false);
  const { id, txHash } = await createAllowance(owner, publicClient, { allowance: cfg.allowance, token: cfg.privateUsd, encrypt, agent: agent.account.address, funds: 300n * UNIT, dailyLimit: 100n * UNIT, gas: parseEther("1") });
  assert.equal(id, 3n);
  assert.equal((await mined(txHash)).status, "success");
  assert.equal(await publicClient.getBalance({ address: agent.account.address }), parseEther("1"));
  assert.equal(await balanceOf(me), 700n * UNIT);
  assert.deepEqual(await state(), { id, owner: me, agent: agent.account.address, paused: false, periodStart: (await state()).periodStart, balance: 300n * UNIT, dailyLimit: 100n * UNIT, spent: 0n });
  assert.deepEqual(await listAllowances(publicClient, { allowance: cfg.allowance, owner: me }), [{ id, owner: me, agent: agent.account.address }]);

  // The agent pays 40.
  const first = await pay(40n * UNIT, "Contract, 12 pages");
  assert.deepEqual([first.requested, first.sent, first.blocked], [40n * UNIT, 40n * UNIT, false]);
  assert.equal(await balanceOf(first.realAccount), 40n * UNIT);
  assert.equal((await announcements(first.txHash)).length, 4);
  assert.deepEqual([(await state()).balance, (await state()).spent], [260n * UNIT, 40n * UNIT]);

  // Only the agent can pay, and only the owner can change anything.
  const stranger = walletFor(cfg.ownerKeys.Mara!);
  await assert.rejects(agentPay(stranger, publicClient, { allowance: cfg.allowance, id, encrypt, read, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: payee.metaAddress, amount: UNIT, decoys, stipendEach: STIPEND }), /NotAgent/);
  await assert.rejects(setPaused(agent, publicClient, { allowance: cfg.allowance, id, paused: true }), /NotOwner/);
  await assert.rejects(withdrawAllowance(stranger, publicClient, { allowance: cfg.allowance, id }), /NotOwner/);

  // The owner lowers the limit to 50. With 40 spent today, 20 more does not fit: it goes out as zeros.
  await setDailyLimit(owner, publicClient, { allowance: cfg.allowance, encrypt, id, dailyLimit: 50n * UNIT });
  assert.equal((await state()).dailyLimit, 50n * UNIT);
  const second = await pay(20n * UNIT, "Rush fee");
  assert.deepEqual([second.requested, second.sent, second.blocked], [20n * UNIT, 0n, true]);
  assert.equal(await balanceOf(second.realAccount), 0n);
  assert.deepEqual([(await state()).balance, (await state()).spent], [260n * UNIT, 40n * UNIT], "a blocked payment moves nothing");
  // 10 still fits exactly.
  const third = await pay(10n * UNIT, "Proofreading");
  assert.deepEqual([third.sent, third.blocked], [10n * UNIT, false]);
  assert.deepEqual([(await state()).balance, (await state()).spent], [250n * UNIT, 50n * UNIT]);

  // Top up: the balance grows, today's limit does not.
  await fundAllowance(owner, publicClient, { allowance: cfg.allowance, token: cfg.privateUsd, encrypt, id, amount: 50n * UNIT });
  assert.equal((await state()).balance, 300n * UNIT);
  assert.equal(await balanceOf(me), 650n * UNIT);
  assert.equal((await pay(UNIT, "One more")).blocked, true);

  // Pause is a hard, public stop: pay reverts.
  await setPaused(owner, publicClient, { allowance: cfg.allowance, id, paused: true });
  assert.equal((await state()).paused, true);
  await assert.rejects(pay(UNIT, "While paused"), /IsPaused/);
  await setPaused(owner, publicClient, { allowance: cfg.allowance, id, paused: false });
  assert.equal((await state()).paused, false);
  await setPaused(owner, publicClient, { allowance: cfg.allowance, id, paused: true });

  // What the owner sees afterwards, newest first.
  const activity = await allowanceActivity(publicClient, { allowance: cfg.allowance, id, read, noteKey });
  assert.deepEqual(activity.map((p) => [p.requested, p.sent, p.blocked, p.note?.purpose]), [
    [UNIT, 0n, true, "One more"], [10n * UNIT, 10n * UNIT, false, "Proofreading"], [20n * UNIT, 0n, true, "Rush fee"], [40n * UNIT, 40n * UNIT, false, "Contract, 12 pages"],
  ]);

  // Withdraw: the rest comes home. 1,000 wrapped, 50 paid out, nothing lost.
  await withdrawAllowance(owner, publicClient, { allowance: cfg.allowance, id });
  assert.equal((await state()).balance, 0n);
  assert.equal(await balanceOf(me), startedWith - 50n * UNIT);

  // The payee's own scan agrees with the agent's account of it.
  const { found } = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: payee, fromBlock: 0n, toBlock: await publicClient.getBlockNumber() });
  assert.deepEqual(await Promise.all(found.map((f) => balanceOf(f.account))), [40n * UNIT, 0n, 10n * UNIT, 0n]);
  // The seeded allowances were not touched by any of this.
  assert.equal((await readAllowance(publicClient, { allowance: cfg.allowance, id: BigInt(research.id), read })).balance, 457_500_000n);
});
