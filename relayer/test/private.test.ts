// The encrypted-token path on the local demo chain: a newcomer registers, is paid 250 private
// dollars hidden among three decoys, finds the payment, and spends part of it through the relayer.
//
// Two stand-ins, both local-only: the 0x71 signature check (see MockMLDSA.sol) and Zama's
// network (see sdk/src/fhe-local.ts). Amounts are therefore readable on this node; what this
// proves is that the contracts, proofs, scanning and relaying fit together.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createWalletClient, encodeFunctionData, getAbiItem, hexToBytes, http, toHex, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { announcerAbi, registryAbi, signExecute } from "../../sdk/src/account.ts";
import { relay, suggestedFee } from "../../sdk/src/relay.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { scan } from "../../sdk/src/scanner.ts";
import { generateRecipient } from "../../sdk/src/stealth.ts";
import { routerAbi, wrapperAbi } from "../../sdk/src/token.ts";

const CHAIN_PORT = 8589, RELAY_PORT = 8588;
const rpc = `http://127.0.0.1:${CHAIN_PORT}`;
const chain = { ...foundry, rpcUrls: { default: { http: [rpc] } } };
const out = join(mkdtempSync(join(tmpdir(), "wraith-")), "deployment.json");
const UNIT = 10n ** 6n;
const publicClient = createPublicClient({ chain, transport: http(rpc), cacheTime: 0, pollingInterval: 100 });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let demo: ChildProcess;
let cfg: { announcer: Address; factory: Address; registry: Address; accountCreationCode: Hex; privateUsd: Address; router: Address; relayerUrl: string; devWalletKey: Hex };

before(async () => {
  demo = spawn(process.execPath, [new URL("../scripts/local-demo.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")], {
    env: { ...process.env, CHAIN_PORT: String(CHAIN_PORT), RELAY_PORT: String(RELAY_PORT), OUT_FILE: out }, stdio: "ignore",
  });
  for (let i = 0; !existsSync(out); i++) {
    if (i > 600) throw new Error("demo chain did not come up");
    await wait(100);
  }
  cfg = JSON.parse(readFileSync(out, "utf8"));
});
after(() => {
  if (!demo?.pid) return;
  // The demo stops its chain when asked politely, which Windows cannot do: take the pair down together.
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(demo.pid), "/T", "/F"], { stdio: "ignore" });
  else demo.kill();
});

test("a private payment hidden among decoys is found, read and spent", async () => {
  const me = generateRecipient(crypto.getRandomValues(new Uint8Array(32)));
  const wallet = createWalletClient({ chain, transport: http(rpc), account: privateKeyToAccount(cfg.devWalletKey) });
  await publicClient.waitForTransactionReceipt({ hash: await wallet.writeContract({ address: cfg.registry, abi: registryAbi, functionName: "register", args: [toHex(me.metaAddress)] }) });

  // The demo chain answers a new registration with a welcome payment.
  let sent: Awaited<ReturnType<typeof publicClient.getLogs>> = [];
  for (let i = 0; i < 100 && !sent.length; i++) {
    await wait(200);
    sent = await publicClient.getLogs({ address: cfg.router, event: getAbiItem({ abi: routerAbi, name: "Sent" }), fromBlock: 0n });
  }
  assert.equal(sent.length, 1, "welcome payment sent");

  // Public view: four announcements in that one transaction, four fresh accounts, same stipend each.
  const announced = (await publicClient.getLogs({ address: cfg.announcer, event: getAbiItem({ abi: announcerAbi, name: "Announcement" }), fromBlock: 0n })).filter((l) => l.transactionHash === sent[0]!.transactionHash);
  assert.equal(announced.length, 4);
  const stipends = await Promise.all(announced.map((l) => publicClient.getBalance({ address: l.args.stealthAccount! })));
  assert.equal(new Set(stipends.map(String)).size, 1, "every output carries the same stipend");
  const handles = await Promise.all(announced.map((l) => publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [l.args.stealthAccount!] })));
  assert.equal(new Set(handles).size, 4, "four distinct balance handles, none of them empty");
  assert.ok(handles.every((h) => !/^0x0+$/.test(h)), "decoys hold an encrypted zero, not nothing");

  // Mine is exactly one of the four.
  const found = (await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: 0n, toBlock: await publicClient.getBlockNumber() })).found;
  assert.equal(found.length, 1);
  const mine = found[0]!;
  assert.equal(mine.claimedAmount, 250n * UNIT, "memo carries the amount");
  const balanceOf = async (a: Address) => readLocal(publicClient, await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [a] }));
  assert.equal(await balanceOf(mine.account), 250n * UNIT);
  const others = announced.map((l) => l.args.stealthAccount!).filter((a) => a.toLowerCase() !== mine.account.toLowerCase());
  for (const a of others) assert.equal(await balanceOf(a), 0n, "decoy holds zero");

  // Spend 100 onward. The one-time key signs; the relayer submits and is repaid from the stipend.
  const to = privateKeyToAccount(toHex(crypto.getRandomValues(new Uint8Array(32)))).address;
  const enc = await encryptAmounts(publicClient, { contract: cfg.privateUsd, user: mine.account, values: [100n * UNIT] });
  const transfer = getAbiItem({ abi: wrapperAbi, name: "confidentialTransfer", args: ["0x0000000000000000000000000000000000000000", "0x", "0x"] });
  const calls = [{ to: cfg.privateUsd, value: 0n, data: encodeFunctionData({ abi: [transfer], args: [to, enc.handles[0]!, enc.inputProof] }) }];
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const stipend = await publicClient.getBalance({ address: mine.account });
  // The first quote is a guess; the relayer names its price and the action is signed again.
  const relayed = await relay(cfg.relayerUrl, (fee) => signExecute(mine.key, { chainId: chain.id, account: mine.account, nonce: 0n, deadline, fee, calls }), { fee: await suggestedFee(cfg.relayerUrl), maxFee: stipend });
  assert.ok(relayed.fee < stipend, "the stipend covers the relayer");
  const receipt = await publicClient.waitForTransactionReceipt({ hash: relayed.txHash });
  assert.equal(receipt.status, "success");
  assert.notEqual(receipt.from.toLowerCase(), wallet.account.address.toLowerCase(), "my wallet never touched it");
  assert.equal(await balanceOf(to), 100n * UNIT);
  assert.equal(await balanceOf(mine.account), 150n * UNIT);
  console.log(`      relayed private transfer: gas ${receipt.gasUsed}, fee ${relayed.fee} wei of a ${stipend} wei stipend`);
});
