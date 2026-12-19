// Everything the UI needs from the chain. Keys are derived and matched in the browser;
// the only things sent out are ordinary transactions, log queries that look the same for
// every user, and signed actions handed to the relayer.
import { createPublicClient, createWalletClient, encodeFunctionData, formatEther, getAbiItem, hexToBytes, http, keccak256, toHex, defineChain, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { announcerAbi, accountAbi, registryAbi, signExecute, stealthAddress, toWire, type Call } from "../../sdk/src/account.ts";
import { scan, type Found } from "../../sdk/src/scanner.ts";
import { deriveStealthPublicKey, generateRecipient, sealMemo, type RecipientKeys } from "../../sdk/src/stealth.ts";
import deployment from "./deployment.local.json";

export const cfg = deployment as {
  network: string; chainId: number; rpcUrl: string; relayerUrl: string;
  announcer: Address; factory: Address; registry: Address; accountCreationCode: Hex; startBlock: number;
  privateAmounts: boolean; devWalletKey?: Hex; contacts: { name: string; address: Address }[];
};

const chain = defineChain({ id: cfg.chainId, name: cfg.network, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } } });
export const publicClient = createPublicClient({ chain, transport: http(cfg.rpcUrl), cacheTime: 0, pollingInterval: 250 });

// On the local demo chain the "main wallet" is a throwaway key written by the demo script.
const mainAccount = privateKeyToAccount(cfg.devWalletKey!);
const walletClient = createWalletClient({ chain, transport: http(cfg.rpcUrl), account: mainAccount });
export const walletAddress = mainAccount.address;

const GWEI = 10n ** 9n;
const mined = (hash: Hex) => publicClient.waitForTransactionReceipt({ hash });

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

/** Fetch someone's published receiving key and check it against the hash the registry stores. */
export async function lookupMeta(owner: Address): Promise<Uint8Array> {
  const stored = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [owner] });
  if (/^0x0+$/.test(stored)) throw new Error("That address has not published a receiving key yet.");
  const logs = await publicClient.getLogs({ address: cfg.registry, event: getAbiItem({ abi: registryAbi, name: "Registered" }), args: { owner }, fromBlock: BigInt(cfg.startBlock) });
  const match = logs.reverse().find((l) => l.args.metaAddress && keccak256(l.args.metaAddress) === stored);
  if (!match) throw new Error("Could not find that address's receiving key in the chain history.");
  return hexToBytes(match.args.metaAddress!);
}

// ---------------------------------------------------------------- sending

function outputFor(meta: Uint8Array, amount: bigint) {
  const d = deriveStealthPublicKey(meta);
  const to = stealthAddress(cfg.factory, cfg.accountCreationCode, d.publicKey);
  const announce = { address: cfg.announcer, abi: announcerAbi, functionName: "announce", args: [to, toHex(d.announcement.viewTag, { size: 1 }), toHex(d.announcement.ciphertext), toHex(sealMemo(amount / GWEI, d.memoKey))] } as const;
  return { to, announce };
}

/** Pay from the main wallet to a fresh one-time account only the recipient can find. */
export async function sendFromWallet(recipient: Address, amount: bigint) {
  const { to, announce } = outputFor(await lookupMeta(recipient), amount);
  await mined(await walletClient.writeContract(announce));
  const receipt = await mined(await walletClient.sendTransaction({ to, value: amount }));
  return { oneTimeAccount: to, txHash: receipt.transactionHash };
}

// ---------------------------------------------------------------- inbox

export type Payment = Found & { balance: bigint; spent: boolean };

export async function loadInbox(me: RecipientKeys) {
  const head = await publicClient.getBlockNumber();
  const result = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: BigInt(cfg.startBlock), toBlock: head });
  const payments: Payment[] = await Promise.all(
    result.found.map(async (f) => {
      const [balance, code] = await Promise.all([publicClient.getBalance({ address: f.account }), publicClient.getCode({ address: f.account })]);
      return { ...f, balance, spent: !!code };
    }),
  );
  return { payments: payments.reverse(), seen: result.seen, spoofed: result.spoofed };
}

// ---------------------------------------------------------------- spending

export async function relayerFee(): Promise<bigint> {
  const r = await fetch(cfg.relayerUrl + "/info");
  if (!r.ok) throw new Error("The relayer is not reachable.");
  return BigInt((await r.json()).suggestedFee);
}

/**
 * Move funds out of a one-time account. The account's key signs here in the browser; the
 * relayer submits the transaction and is repaid `fee` by the account. The main wallet is
 * not involved, so nothing on-chain ties this account to it.
 */
export async function spend(p: Payment, target: { kind: "person"; address: Address } | { kind: "address"; address: Address }, amount: bigint, fee: bigint) {
  let calls: Call[];
  let destination: Address;
  if (target.kind === "person") {
    const { to, announce } = outputFor(await lookupMeta(target.address), amount);
    destination = to;
    calls = [{ to: cfg.announcer, value: 0n, data: encodeFunctionData(announce) }, { to, value: amount, data: "0x" }];
  } else {
    destination = target.address;
    calls = [{ to: target.address, value: amount, data: "0x" }];
  }
  const nonce = p.spent ? await publicClient.readContract({ address: p.account, abi: accountAbi, functionName: "nonce" }) : 0n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 900);
  const signed = signExecute(p.key, { chainId: cfg.chainId, account: p.account, nonce, deadline, fee, calls });
  const r = await fetch(cfg.relayerUrl + "/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(toWire(signed)) });
  const body = (await r.json()) as { txHash?: Hex; error?: string };
  if (!r.ok || !body.txHash) throw new Error(body.error ?? "The relayer refused the request.");
  const receipt = await mined(body.txHash);
  if (receipt.status !== "success") throw new Error("The transaction was mined but reverted.");
  return { destination, txHash: body.txHash, submittedBy: receipt.from };
}

// ---------------------------------------------------------------- public record

export type PublicRow = { block: bigint; announcer: Address; oneTimeAccount: Address; balance: bigint };

/** What anyone watching the chain sees: who announced, and a fresh account nobody can attribute. */
export async function loadPublicRecord(): Promise<PublicRow[]> {
  const logs = await publicClient.getLogs({ address: cfg.announcer, event: getAbiItem({ abi: announcerAbi, name: "Announcement" }), fromBlock: BigInt(cfg.startBlock) });
  const rows = await Promise.all(
    logs.slice(-12).map(async (l) => ({ block: l.blockNumber!, announcer: l.args.caller!, oneTimeAccount: l.args.stealthAccount!, balance: await publicClient.getBalance({ address: l.args.stealthAccount! }) })),
  );
  return rows.reverse();
}

/** Less than this is leftover rounding, not a balance worth showing actions for. */
export const DUST = 10n ** 12n;
export const walletBalance = () => publicClient.getBalance({ address: walletAddress });
export const short = (a: string) => a.slice(0, 6) + "…" + a.slice(-4);
export const bnb = (wei: bigint) => {
  const s = formatEther(wei);
  const [i, f = ""] = s.split(".");
  const frac = f.slice(0, 6).replace(/0+$/, "");
  return frac ? `${i}.${frac}` : i!;
};
export const contactName = (a: Address) => cfg.contacts.find((c) => c.address.toLowerCase() === a.toLowerCase())?.name;
