// Everything the UI needs from the chain. Keys are derived and matched in the browser;
// the only things sent out are ordinary transactions, log queries that look the same for
// every user, and signed actions handed to the relayer.
import { createPublicClient, createWalletClient, custom, encodeFunctionData, fallback, formatEther, formatUnits, getAbiItem, getAddress, hexToBytes, http, keccak256, parseAbi, toHex, defineChain, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { announcerAbi, accountAbi, registryAbi, signExecute, type Call } from "../../sdk/src/account.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { createTestnetFhe, type TestnetFhe } from "../../sdk/src/fhe-testnet.ts";
import { relay, suggestedFee } from "../../sdk/src/relay.ts";
import { scan, type Found } from "../../sdk/src/scanner.ts";
import { buildSend, outputFor } from "../../sdk/src/send.ts";
import { generateRecipient, usableMetaAddress, type RecipientKeys } from "../../sdk/src/stealth.ts";
import { erc20Abi, routerAbi, wrapperAbi } from "../../sdk/src/token.ts";
import { t } from "./i18n.tsx";

type Config = {
  network: string; chainId: number; rpcUrl: string; relayerUrl: string;
  announcer: Address; factory: Address; registry: Address; accountCreationCode: Hex; startBlock: number;
  usd: Address; privateUsd: Address; router: Address; allowance?: Address; fheMode: "local-stand-in" | "zama";
  devWalletKey?: Hex; contacts: { name: string; address: Address }[];
};

// Which deployment this build talks to: VITE_NETWORK=mainnet | testnet | local (default).
const env = import.meta.env as Record<string, string | undefined>;
// Loaded on demand, so a mainnet build never carries the local demo's file.
const files = import.meta.glob("./deployment.*.json", { import: "default" }) as Record<string, () => Promise<Partial<Config>>>;
const picked = await files[`./deployment.${env.VITE_NETWORK ?? "local"}.json`]?.();
if (!picked) throw new Error(`No deployment file for network "${env.VITE_NETWORK ?? "local"}".`);
/** True on a public network: a real wallet signs, and amounts are encrypted by Zama's network. */
export const live = picked.chainId !== 31337;
const PUBLIC_RPC: Record<number, string> = { 56: "https://bsc.api.pocket.network", 97: "https://bsc-testnet-rpc.publicnode.com" };
export const cfg = {
  relayerUrl: "", contacts: [], fheMode: live ? "zama" : "local-stand-in",
  ...picked,
  rpcUrl: env.VITE_RPC_URL ?? picked.rpcUrl ?? PUBLIC_RPC[picked.chainId!]!,
} as Config;
export const explorer = cfg.chainId === 56 ? "https://bscscan.com" : cfg.chainId === 97 ? "https://testnet.bscscan.com" : undefined;

export const chain = defineChain({ id: cfg.chainId, name: cfg.network, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [cfg.rpcUrl] } }, ...(explorer ? { blockExplorers: { default: { name: "BscScan", url: explorer } } } : {}) });

// One public node limits how many requests each visitor may send. Reads go to the next node
// when one refuses.
const NODES: Record<number, string[]> = { 56: ["https://bsc-dataseed.bnbchain.org", "https://bsc-rpc.publicnode.com"] };
export const rpc: Transport = live && !env.VITE_RPC_URL
  ? fallback([http(cfg.rpcUrl, { retryCount: 1 }), ...(NODES[cfg.chainId] ?? []).map((url) => http(url, { retryCount: 1 }))])
  : http(cfg.rpcUrl);

type RawLog = { address: string; topics: string[]; blockNumber: Hex };
type LogFilter = { address?: string | string[]; topics?: (string | string[] | null)[]; fromBlock?: string; toBlock?: string; blockHash?: string };
const INDEXED = [cfg.registry, cfg.announcer, cfg.allowance].filter(Boolean).map((a) => a!.toLowerCase());

/**
 * The site keeps the event history of its own contracts on its server (netlify/functions/logs.mts),
 * so a visitor makes one request instead of scanning the chain. Answers a query from that copy,
 * or returns undefined when the copy cannot be used and the chain has to be asked directly.
 */
let indexed: { at: number; logs: Promise<RawLog[]> } | undefined;
async function fromIndex(f: LogFilter): Promise<RawLog[] | undefined> {
  const wanted = (Array.isArray(f.address) ? f.address : f.address ? [f.address] : []).map((a) => a.toLowerCase());
  if (!live || !wanted.length || !wanted.every((a) => INDEXED.includes(a)) || BigInt(f.fromBlock!) < BigInt(cfg.startBlock)) return undefined;
  if (!indexed || Date.now() - indexed.at > 3000) {
    indexed = { at: Date.now(), logs: fetch("/logs").then(async (r) => ((await r.json()) as { logs: RawLog[] }).logs) };
  }
  let logs: RawLog[];
  try {
    logs = await indexed.logs;
    if (!Array.isArray(logs)) throw new Error("no index");
  } catch {
    indexed = undefined;
    return undefined;
  }
  const from = BigInt(f.fromBlock!), to = f.toBlock?.startsWith("0x") ? BigInt(f.toBlock) : undefined;
  return logs.filter((l) => {
    const block = BigInt(l.blockNumber);
    if (block < from || (to !== undefined && block > to) || !wanted.includes(l.address.toLowerCase())) return false;
    return (f.topics ?? []).every((want, i) => want == null || (Array.isArray(want) ? want : [want]).some((w) => w.toLowerCase() === l.topics[i]?.toLowerCase()));
  });
}

/**
 * Public nodes answer event queries only a few thousand blocks at a time. Where the site's own
 * copy of the history cannot answer, this splits a long range into pieces, and remembers what it
 * already fetched so each refresh only asks for new blocks.
 */
function pagedLogs(inner: Transport, span = 5000n, parallel = 4): Transport {
  return (opts) => {
    const t = inner(opts);
    type Log = { blockNumber: Hex };
    const seen = new Map<string, Promise<{ next: bigint; logs: Log[] }>>();
    const request = (async (args: { method: string; params?: unknown[] }) => {
      const f = args.params?.[0] as LogFilter | undefined;
      if (args.method !== "eth_getLogs" || !f || f.blockHash || !f.fromBlock?.startsWith("0x")) return t.request(args as never);
      const answer = await fromIndex(f);
      if (answer) return answer;
      // Two blocks behind the tip, so a node that is slightly behind can still answer.
      const to = f.toBlock?.startsWith("0x") ? BigInt(f.toBlock) : BigInt((await t.request({ method: "eth_blockNumber" })) as Hex) - 2n;
      const key = JSON.stringify([f.address, f.topics, f.fromBlock]);
      const before = seen.get(key) ?? Promise.resolve({ next: BigInt(f.fromBlock), logs: [] as Log[] });
      // The public endpoint spreads requests over nodes with different range limits (some as low as
      // 500 blocks) and the odd one fails outright. Wait and ask again, then halve the range, before giving up.
      const fetchRange = async (from: bigint, upTo: bigint, tries = 2): Promise<Log[]> => {
        try {
          return (await t.request({ method: "eth_getLogs", params: [{ ...f, fromBlock: toHex(from), toBlock: toHex(upTo) }] } as never)) as Log[];
        } catch (e) {
          if (tries > 0) {
            await new Promise((r) => setTimeout(r, 400 * (3 - tries)));
            return fetchRange(from, upTo, tries - 1);
          }
          if (upTo - from < 400n) throw e;
          const mid = from + (upTo - from) / 2n;
          return [...(await fetchRange(from, mid)), ...(await fetchRange(mid + 1n, upTo))];
        }
      };
      const after = before.then(async (c) => {
        const ranges: [bigint, bigint][] = [];
        for (let from = c.next; from <= to; from += span) ranges.push([from, from + span - 1n < to ? from + span - 1n : to]);
        const logs = [...c.logs];
        for (let i = 0; i < ranges.length; i += parallel) {
          const part = await Promise.all(ranges.slice(i, i + parallel).map(([from, upTo]) => fetchRange(from, upTo)));
          logs.push(...part.flat());
        }
        return { next: to >= c.next ? to + 1n : c.next, logs };
      });
      seen.set(key, after.catch(() => before));
      return (await after).logs.filter((l) => BigInt(l.blockNumber) <= to);
    }) as typeof t.request;
    return { ...t, request };
  };
}
export const publicClient = createPublicClient({ chain, transport: live ? pagedLogs(rpc) : rpc, cacheTime: 0, pollingInterval: live ? 3000 : 250 }) as PublicClient;

// ---------------------------------------------------------------- wallet
// Local demo chain: a throwaway key written by the demo script. Public network: the visitor's
// own browser wallet. VITE_DEV_KEY forces a pasted key, for rehearsing against a fork.

type Eth = { request: (a: { method: string; params?: unknown[] }) => Promise<unknown>; on?: (event: string, fn: (x: never) => void) => void };
const injected = () => (window as unknown as { ethereum?: Eth }).ethereum;
const NOBODY: Address = "0x0000000000000000000000000000000000000000";
const devKey = (env.VITE_DEV_KEY ?? (live ? undefined : cfg.devWalletKey)) as Hex | undefined;
const devAccount = devKey ? privateKeyToAccount(devKey) : undefined;

export let walletAddress: Address = devAccount?.address ?? NOBODY;
export let walletClient = createWalletClient({ chain, transport: rpc, account: devAccount ?? NOBODY }) as WalletClient<Transport, Chain, Account>;

export type WalletState = { address: Address; connected: boolean; unlocked: boolean };
let state: WalletState = { address: walletAddress, connected: !!devAccount, unlocked: !live };
const listeners = new Set<() => void>();
export const walletState = () => state;
export const onWallet = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const setState = (next: Partial<WalletState>) => { state = { ...state, ...next }; listeners.forEach((fn) => fn()); };

function use(address: Address | undefined, eth: Eth) {
  fhe = undefined;
  walletAddress = address ?? NOBODY;
  if (address) walletClient = createWalletClient({ chain, transport: custom(eth), account: address }) as WalletClient<Transport, Chain, Account>;
  setState({ address: walletAddress, connected: !!address, unlocked: false });
}

async function onRightNetwork(eth: Eth) {
  const id = toHex(cfg.chainId);
  if (((await eth.request({ method: "eth_chainId" })) as string).toLowerCase() === id) return;
  try {
    await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] });
  } catch (e) {
    if ((e as { code?: number }).code !== 4902) throw new Error(t("Switch your wallet to {0} to continue.", cfg.network));
    await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, chainName: cfg.chainId === 56 ? "BNB Smart Chain" : "BNB Smart Chain Testnet", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: [cfg.chainId === 56 ? "https://bsc-dataseed.bnbchain.org" : "https://data-seed-prebsc-1-s1.bnbchain.org:8545"], blockExplorerUrls: explorer ? [explorer] : [] }] });
  }
}

let watching = false;
function watch(eth: Eth) {
  if (watching) return;
  watching = true;
  eth.on?.("accountsChanged", ((accounts: string[]) => use(accounts[0] ? getAddress(accounts[0]) : undefined, eth)) as never);
}

/** Ask the browser wallet for an account and move it to the right network. */
export async function connect() {
  const eth = injected();
  if (!eth) throw new Error(t("No browser wallet found. Install MetaMask, or open this page inside a wallet app."));
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw new Error(t("The wallet did not share an account."));
  await onRightNetwork(eth);
  watch(eth);
  use(getAddress(accounts[0]), eth);
}

/** Pick up a wallet that already approved this site, without a prompt. */
export async function reconnect() {
  const eth = live && !devAccount ? injected() : undefined;
  if (!eth) return;
  try {
    const accounts = (await eth.request({ method: "eth_accounts" })) as string[];
    if (accounts[0]) { watch(eth); use(getAddress(accounts[0]), eth); }
  } catch { /* stay disconnected */ }
}
/** Before a transaction: the wallet may have wandered to another network since connecting. */
const onChain = async () => { const eth = !devAccount ? injected() : undefined; if (live && eth) await onRightNetwork(eth); };

/** Outputs per send: one real, the rest zero-value decoys. */
export const OUTPUTS = 4;
export const mined = async (hash: Hex) => {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(t("The transaction was mined but reverted."));
  return receipt;
};

// The one place amounts are encrypted and read. On the local chain it is Zama's stand-in. On a
// public network it is Zama's real network: amounts are encrypted in this browser, and a value is
// read back only by an account the contract allowed, after that account signs a permit.
let fhe: TestnetFhe | undefined;
const zama = () => (fhe ??= createTestnetFhe({
  client: publicClient,
  signer: devAccount ?? walletClient,
  contracts: [cfg.privateUsd, ...(cfg.allowance ? [cfg.allowance] : [])],
  // Zama's mainnet relayer wants an API key, which cannot live in a web page. The site's own /zama path adds it.
  ...(env.VITE_ZAMA_RELAYER || cfg.chainId === 56 ? { relayerUrl: env.VITE_ZAMA_RELAYER ?? `${location.origin}/zama` } : {}),
}));
const NO_KEY = "Encrypted amounts are not switched on here yet. The site is waiting for its Zama mainnet API key.";
const zamaError = (e: unknown): never => {
  const text = e instanceof Error ? `${e.name} ${e.message}` : String(e);
  if (/API Key|status: (401|403|404|503)|Failed to fetch FHE encryption key|JSON parsing failed/i.test(text)) throw new Error(t(NO_KEY));
  throw e;
};
export const encrypt = (x: { contract: Address; user: Address; values: bigint[] }) => (live ? zama().encrypt(x).catch(zamaError) : encryptAmounts(publicClient, x));
/** Read the number behind an encrypted handle. Local stand-in: anyone can. On a public network only those the contract allowed. */
export const read = (handle: Hex) => (live ? zama().read(handle).catch(zamaError) : readLocal(publicClient, handle));
/** Sign the permit that lets this wallet read its own amounts. One wallet prompt; lasts a day or until the page reloads. */
export async function unlock() {
  if (!live || state.unlocked) return;
  await zama().permit().catch(zamaError);
  setState({ unlocked: true });
}
const balanceHandle = (account: Address) => publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [account] });
const privateBalanceOf = async (account: Address) => read(await balanceHandle(account));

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
  await onChain();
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
  if (/^0x0+$/.test(stored)) throw new Error(t("That address has not published a receiving key yet."));
  const meta = dir.get(owner.toLowerCase());
  if (!meta || keccak256(meta) !== stored) throw new Error(t("Could not find that address's receiving key in the chain history."));
  return meta;
}

// ---------------------------------------------------------------- your money

/** `privateUsd` is undefined until the wallet has signed the permit to read it (see unlock). */
export type Money = { gas: bigint; publicUsd: bigint; privateUsd?: bigint };

export async function loadMoney(): Promise<Money> {
  const [gas, publicUsd, privateUsd] = await Promise.all([
    publicClient.getBalance({ address: walletAddress }),
    publicClient.readContract({ address: cfg.usd, abi: erc20Abi, functionName: "balanceOf", args: [walletAddress] }),
    state.unlocked ? privateBalanceOf(walletAddress).catch(() => undefined) : undefined,
  ]);
  return { gas, publicUsd, privateUsd };
}

/** The stand-in dollars have an open tap: anyone can mint them. They are worth nothing. */
export const FAUCET_AMOUNT = 1_000_000_000n;
export async function getTestDollars() {
  await onChain();
  await mined(await walletClient.writeContract({ address: cfg.usd, abi: parseAbi(["function mint(address to, uint256 amount)"]), functionName: "mint", args: [walletAddress, FAUCET_AMOUNT] }));
}

/** Swap public dollars for the encrypted kind, one for one. The amount moved in is public; what happens to it after is not. */
export async function makePrivate(amount: bigint) {
  await onChain();
  await mined(await walletClient.writeContract({ address: cfg.usd, abi: erc20Abi, functionName: "approve", args: [cfg.privateUsd, amount] }));
  await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "wrap", args: [walletAddress, amount] }));
}

// ---------------------------------------------------------------- sending

/** BNB handed to each output so its owner can pay a relayer later. Same for every output, real or decoy. */
export async function stipendPerOutput(): Promise<bigint> {
  // No relayer runs on the public network yet, so there is no quote to ask for. A small fixed amount.
  if (live) return 10n ** 13n;
  return (await suggestedFee(cfg.relayerUrl)) * 8n;
}

/**
 * Pay private dollars to one person. The payment goes out as OUTPUTS fresh one-time accounts:
 * one holds the money, the others hold an encrypted zero and belong to other registered users.
 */
export async function sendPrivate(recipient: Address, amount: bigint, stipend: bigint) {
  const dir = await directory();
  const meta = await lookupMeta(recipient, dir);
  const others = [...dir].filter(([owner]) => owner !== recipient.toLowerCase()).map(([, m]) => m).filter(usableMetaAddress);
  // With nobody else registered the decoys go to the recipient too: the amounts stay hidden, the recipient is less so.
  if (others.length === 0) { if (!live) throw new Error(t("There is nobody else registered to act as cover yet.")); others.push(meta); }
  const decoys = Array.from({ length: OUTPUTS - 1 }, () => others[crypto.getRandomValues(new Uint32Array(1))[0]! % others.length]!);

  await onChain();
  const allowed = await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "isOperator", args: [walletAddress, cfg.router] });
  if (!allowed) await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "setOperator", args: [cfg.router, 2 ** 48 - 1] }));

  const send = await buildSend({ encrypt, router: cfg.router, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, sender: walletAddress, recipient: meta, amount, decoys });
  const receipt = await mined(await walletClient.writeContract({ address: cfg.router, abi: routerAbi, functionName: "send", args: [cfg.privateUsd, send.outputs, send.inputProof, stipend], value: stipend * BigInt(OUTPUTS) }));
  return { oneTimeAccount: send.realAccount, txHash: receipt.transactionHash };
}

// ---------------------------------------------------------------- inbox

/** `balance` is private dollars; `gas` is the BNB stipend that pays the relayer. `unverified`: the balance is only what the sender's note says. */
export type Payment = Found & { balance: bigint; gas: bigint; used: boolean; unverified?: boolean };

export async function loadInbox(me: RecipientKeys) {
  const head = await publicClient.getBlockNumber();
  const result = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: BigInt(cfg.startBlock), toBlock: head, ...(live ? { chunk: head } : {}) });
  const all: Payment[] = await Promise.all(
    result.found.map(async (f) => {
      // On a public network only the one-time account itself may read its balance, and it cannot sign
      // for that until the post-quantum check is live there. Until then: the sender's note, and whether anything is held at all.
      const [balance, gas, code] = await Promise.all([live ? balanceHandle(f.account).then((h) => (/^0x0+$/.test(h) ? 0n : f.claimedAmount ?? 0n)) : privateBalanceOf(f.account), publicClient.getBalance({ address: f.account }), publicClient.getCode({ address: f.account })]);
      return { ...f, balance, gas, used: !!code, ...(live ? { unverified: true } : {}) };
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
  if (live) throw new Error(t("Spending from a one-time account is not open on this network yet."));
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
