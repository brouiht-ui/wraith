// Everything the UI needs from the chain. Keys are derived and matched in the browser;
// the only things sent out are ordinary transactions, log queries that look the same for
// every user, and signed actions handed to the relayer.
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, formatUnits, getAbiItem, hexToBytes, http, keccak256, toHex, defineChain, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { announcerAbi, accountAbi, registryAbi, signExecute, type Call } from "../../sdk/src/account.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { relay, suggestedFee } from "../../sdk/src/relay.ts";
import { scan, type Found } from "../../sdk/src/scanner.ts";
import { buildSend, outputFor } from "../../sdk/src/send.ts";
import { generateRecipient, type RecipientKeys } from "../../sdk/src/stealth.ts";
import { erc20Abi, routerAbi, wrapperAbi } from "../../sdk/src/token.ts";
import deployment from "./deployment.local.json";

export const cfg = deployment as {
  network: string; chainId: number; rpcUrl: string; relayerUrl: string;
  announcer: Address; factory: Address; registry: Address; accountCreationCode: Hex; startBlock: number;
  usd: Address; privateUsd: Address; router: Address; fheMode: "local-stand-in";
  devWalletKey?: Hex; contacts: { name: string; address: Address }[];
};

export const chain = defineChain({ id: cfg.chainId, name: cfg.network, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
export const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl), cacheTime: 0, pollingInterval: 250 });

// On the local demo chain the "main wallet" is a throwaway key written by the demo script.
const mainAccount = privateKeyToAccount(cfg.devWalletKey!);
export const walletClient = createWalletClient({ chain, transport: http(cfg.rpcUrl), account: mainAccount });
export const walletAddress = mainAccount.address;

/** Outputs per send: one real, the rest zero-value decoys. */
export const OUTPUTS = 4;
export const mined = async (hash: Hex) => {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
  return receipt;
};

// The one place amounts are encrypted and read. On this chain it is Zama's local stand-in;
// on BNB testnet these two functions are replaced by Zama's relayer SDK.
export const encrypt = (x: { contract: Address; user: Address; values: bigint[] }) => encryptAmounts(publicClient, x);
/** Read the number behind an encrypted handle. Local stand-in: anyone can. On testnet only those the contract allowed. */
export const read = (handle: Hex) => readLocal(publicClient, handle);
const privateBalanceOf = async (account: Address) =>
  readLocal(publicClient, await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [account] }));

// ---------------------------------------------------------------- identity

const SEED_KEY = "wraith.seed.v1";
/** The private seed never leaves this browser. Losing it loses access to every payment. */
export function loadIdentity(): RecipientKeys {
  let hex = localStorage.getItem(SEED_KEY) as Hex | null;
  if (!hex) {
    hex = toHex(crypto.getRandomValues(new Uint8Array(32)));
    localStorage.setItem(SEED_KEY, hex);
  }
  return generateRecipient(hexToBytes(hex));
}
export const exportSeed = () => localStorage.getItem(SEED_KEY) ?? "";
export const fingerprint = (meta: Uint8Array) => keccak256(meta).slice(2, 14).match(/.{4}/g)!.join(" ");

// ---------------------------------------------------------------- registry

export async function isRegistered(me: RecipientKeys) {
  const stored = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [walletAddress] });
  return stored === keccak256(me.metaAddress);
}

export async function register(me: RecipientKeys) {
  await mined(await walletClient.writeContract({ address: cfg.registry, abi: registryAbi, functionName: "register", args: [toHex(me.metaAddress)] }));
}

/** Everyone's current receiving key, each checked against the hash the registry stores. */
export async function directory(): Promise<Map<string, Uint8Array>> {
  const logs = await publicClient.getLogs({ address: cfg.registry, event: getAbiItem({ abi: registryAbi, name: "Registered" }), fromBlock: BigInt(cfg.startBlock) });
  const latest = new Map<string, Hex>();
  for (const l of logs) if (l.args.owner && l.args.metaAddress) latest.set(l.args.owner.toLowerCase(), l.args.metaAddress);
  return new Map([...latest].map(([owner, meta]) => [owner, hexToBytes(meta)]));
}

export async function lookupMeta(owner: Address, dir: Map<string, Uint8Array>): Promise<Uint8Array> {
  const stored = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [owner] });
  if (/^0x0+$/.test(stored)) throw new Error("That address has not published a receiving key yet.");
  const meta = dir.get(owner.toLowerCase());
  if (!meta || keccak256(meta) !== stored) throw new Error("Could not find that address's receiving key in the chain history.");
  return meta;
}

// ---------------------------------------------------------------- your money

export type Money = { gas: bigint; publicUsd: bigint; privateUsd: bigint };

export async function loadMoney(): Promise<Money> {
  const [gas, publicUsd, privateUsd] = await Promise.all([
    publicClient.getBalance({ address: walletAddress }),
    publicClient.readContract({ address: cfg.usd, abi: erc20Abi, functionName: "balanceOf", args: [walletAddress] }),
    privateBalanceOf(walletAddress),
  ]);
  return { gas, publicUsd, privateUsd };
}

/** Swap public dollars for the encrypted kind, one for one. The amount moved in is public; what happens to it after is not. */
export async function makePrivate(amount: bigint) {
  await mined(await walletClient.writeContract({ address: cfg.usd, abi: erc20Abi, functionName: "approve", args: [cfg.privateUsd, amount] }));
  await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "wrap", args: [walletAddress, amount] }));
}

// ---------------------------------------------------------------- sending

/** BNB handed to each output so its owner can pay a relayer later. Same for every output, real or decoy. */
export async function stipendPerOutput(): Promise<bigint> {
  return (await suggestedFee(cfg.relayerUrl)) * 8n;
}

/**
 * Pay private dollars to one person. The payment goes out as OUTPUTS fresh one-time accounts:
 * one holds the money, the others hold an encrypted zero and belong to other registered users.
 */
export async function sendPrivate(recipient: Address, amount: bigint, stipend: bigint) {
  const dir = await directory();
  const meta = await lookupMeta(recipient, dir);
  const others = [...dir].filter(([owner]) => owner !== recipient.toLowerCase()).map(([, m]) => m);
  if (others.length === 0) throw new Error("There is nobody else registered to act as cover yet.");
  const decoys = Array.from({ length: OUTPUTS - 1 }, () => others[crypto.getRandomValues(new Uint32Array(1))[0]! % others.length]!);

  const allowed = await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "isOperator", args: [walletAddress, cfg.router] });
  if (!allowed) await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "setOperator", args: [cfg.router, 2 ** 48 - 1] }));

  const send = await buildSend({ encrypt, router: cfg.router, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, sender: walletAddress, recipient: meta, amount, decoys });
  const receipt = await mined(await walletClient.writeContract({ address: cfg.router, abi: routerAbi, functionName: "send", args: [cfg.privateUsd, send.outputs, send.inputProof, stipend], value: stipend * BigInt(OUTPUTS) }));
  return { oneTimeAccount: send.realAccount, txHash: receipt.transactionHash };
}

// ---------------------------------------------------------------- inbox

/** `balance` is private dollars; `gas` is the BNB stipend that pays the relayer. */
export type Payment = Found & { balance: bigint; gas: bigint; used: boolean };

export async function loadInbox(me: RecipientKeys) {
  const head = await publicClient.getBlockNumber();
  const result = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: BigInt(cfg.startBlock), toBlock: head });
  const all: Payment[] = await Promise.all(
    result.found.map(async (f) => {
      const [balance, gas, code] = await Promise.all([privateBalanceOf(f.account), publicClient.getBalance({ address: f.account }), publicClient.getCode({ address: f.account })]);
      return { ...f, balance, gas, used: !!code };
    }),
  );
  // A decoy addressed to me: the sender's note says zero and the account never held anything.
  const isCover = (p: Payment) => p.balance === 0n && !p.used && (p.claimedAmount ?? 0n) === 0n;
  return { payments: all.filter((p) => !isCover(p)).reverse(), cover: all.filter(isCover), seen: result.seen, spoofed: result.spoofed };
}

// ---------------------------------------------------------------- spending

/**
 * Move private dollars out of a one-time account. The account's key signs here in the browser;
 * the relayer submits the transaction and is repaid from the account's BNB stipend. The main
 * wallet is not involved, so nothing on-chain ties this account to it.
 */
export async function spend(p: Payment, target: { kind: "person" | "address"; address: Address }, amount: bigint) {
  const enc = await encrypt({ contract: cfg.privateUsd, user: p.account, values: [amount] });
  const transfer = getAbiItem({ abi: wrapperAbi, name: "confidentialTransfer", args: ["0x0000000000000000000000000000000000000000", "0x", "0x"] });
  const move = (to: Address): Call => ({ to: cfg.privateUsd, value: 0n, data: encodeFunctionData({ abi: [transfer], args: [to, enc.handles[0]!, enc.inputProof] }) });

  let destination = target.address;
  let callsFor: (fee: bigint) => Call[] = () => [move(target.address)];
  if (target.kind === "person") {
    const o = outputFor(cfg.factory, cfg.accountCreationCode, await lookupMeta(target.address, await directory()), amount);
    destination = o.stealthAccount;
    const announce: Call = { to: cfg.announcer, value: 0n, data: encodeFunctionData({ abi: announcerAbi, functionName: "announce", args: [o.stealthAccount, o.viewTag, o.ciphertext, o.memo] }) };
    // Pass the rest of the stipend along, so the next owner can pay a relayer too.
    callsFor = (fee) => [announce, move(o.stealthAccount), { to: o.stealthAccount, value: p.gas - fee, data: "0x" }];
  }

  const nonce = p.used ? await publicClient.readContract({ address: p.account, abi: accountAbi, functionName: "nonce" }) : 0n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const relayed = await relay(cfg.relayerUrl, (fee) => signExecute(p.key, { chainId: cfg.chainId, account: p.account, nonce, deadline, fee, calls: callsFor(fee) }), { fee: await suggestedFee(cfg.relayerUrl), maxFee: p.gas });
  const receipt = await mined(relayed.txHash);
  return { destination, txHash: relayed.txHash, submittedBy: receipt.from, fee: relayed.fee };
}

// ---------------------------------------------------------------- public record

export type PublicRow = { block: bigint; txHash: Hex; sender: Address; viaRelayer: boolean; oneTimeAccount: Address };

/** What anyone watching the chain sees: who submitted, and fresh accounts nobody can attribute. */
export async function loadPublicRecord(): Promise<PublicRow[]> {
  const logs = (await publicClient.getLogs({ address: cfg.announcer, event: getAbiItem({ abi: announcerAbi, name: "Announcement" }), fromBlock: BigInt(cfg.startBlock) })).slice(-12);
  const senders = new Map<Hex, Address>();
  await Promise.all([...new Set(logs.map((l) => l.transactionHash!))].map(async (hash) => senders.set(hash, (await publicClient.getTransaction({ hash })).from)));
  return logs.map((l) => ({ block: l.blockNumber!, txHash: l.transactionHash!, sender: senders.get(l.transactionHash!)!, viaRelayer: l.args.caller!.toLowerCase() !== cfg.router.toLowerCase(), oneTimeAccount: l.args.stealthAccount! })).reverse();
}

// ---------------------------------------------------------------- formatting

export const USD_DECIMALS = 6;
export const short = (a: string) => a.slice(0, 6) + "…" + a.slice(-4);
export const bnb = (wei: bigint) => {
  const [i, f = ""] = formatEther(wei).split(".");
  const frac = f.slice(0, 5).replace(/0+$/, "");
  return frac ? `${i}.${frac}` : i!;
};
export const usd = (units: bigint) => {
  const [i, f = ""] = formatUnits(units, USD_DECIMALS).split(".");
  return `${Number(i).toLocaleString("en-US")}.${(f + "00").slice(0, 2)}`;
};
export const contactName = (a: Address) => cfg.contacts.find((c) => c.address.toLowerCase() === a.toLowerCase())?.name;
