// Everything the UI needs from the chain. Keys are derived and matched in the browser;
// the only things sent out are ordinary transactions, log queries that look the same for
// every user, and signed actions handed to the relayer.
import { createPublicClient, createWalletClient, custom, encodeFunctionData, fallback, formatEther, formatUnits, getAbiItem, getAddress, hexToBytes, http, keccak256, parseAbi, toHex, defineChain, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { announcerAbi, accountAbi, registryAbi, signExecute, type Call } from "../../sdk/src/account.ts";
import { encryptAmounts, readLocal } from "../../sdk/src/fhe-local.ts";
import { createTestnetFhe, type TestnetFhe } from "../../sdk/src/fhe-testnet.ts";
import { NOTE_ACCOUNT, NOTE_MAX_BYTES, noteBytes, readNotes, sealNote, type ReceivedNote } from "../../sdk/src/note.ts";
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
// The local demo's file holds throwaway private keys, so it must not travel with the public site.
// `import.meta.env.VITE_NETWORK` is replaced by its value when the site is built, which leaves a
// condition the bundler can decide: a mainnet build keeps only the first branch and its one file.
const picked: Partial<Config> | undefined = import.meta.env.VITE_NETWORK === "mainnet"
  ? ((await import("./deployment.mainnet.json")).default as unknown as Partial<Config>)
  : await (import.meta.glob(["./deployment.*.json", "!./deployment.mainnet.json"], { import: "default" }) as Record<string, () => Promise<Partial<Config>>>)[`./deployment.${env.VITE_NETWORK ?? "local"}.json`]?.();
if (!picked) throw new Error(`No deployment file for network "${env.VITE_NETWORK ?? "local"}".`);

/**
 * An error whose text is ours. It keeps the English key and its values, so the screen can put it
 * in the reader's language when it is shown, also after the language is switched.
 */
export class Told extends Error {
  readonly key: string;
  readonly vars: (string | number)[];
  constructor(key: string, vars: (string | number)[] = []) {
    super(t(key, ...vars));
    this.name = "Told";
    this.key = key;
    this.vars = vars;
  }
}
export const told = (key: string, ...vars: (string | number)[]) => new Told(key, vars);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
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

/** `chainOk` is false while the connected wallet sits on another network: reads still work, sending does not. */
export type WalletState = { address: Address; connected: boolean; unlocked: boolean; chainOk: boolean };
let state: WalletState = { address: walletAddress, connected: !!devAccount, unlocked: !live, chainOk: true };
const listeners = new Set<() => void>();
export const walletState = () => state;
export const onWallet = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const setState = (next: Partial<WalletState>) => { state = { ...state, ...next }; listeners.forEach((fn) => fn()); };

// A browser can hold several wallets, and they fight over `window.ethereum`. Each one also
// announces itself (EIP-6963), which lets the visitor pick. `window.ethereum` stays the fallback
// for wallets that do not announce.
export type WalletOption = { id: string; name: string };
type Announced = { info: { uuid: string; name: string; rdns?: string }; provider: Eth };
const announced = new Map<string, Announced>();
let options: WalletOption[] = [];
const optionListeners = new Set<() => void>();
/** The wallets this browser announced. Empty when there is only an unannounced `window.ethereum`, or none. */
export const wallets = () => options;
export const onWallets = (fn: () => void) => { optionListeners.add(fn); return () => { optionListeners.delete(fn); }; };
if (typeof window !== "undefined" && live && !devAccount) {
  window.addEventListener("eip6963:announceProvider", (e) => {
    const d = (e as CustomEvent<Announced>).detail;
    if (!d?.info?.uuid || !d.info.name || typeof d.provider?.request !== "function") return;
    // A wallet announces again every time it is asked; keep one entry per wallet.
    const id = d.info.rdns || d.info.uuid;
    announced.set(id, d);
    options = [...announced].map(([key, a]) => ({ id: key, name: a.info.name }));
    optionListeners.forEach((fn) => fn());
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}
// Which wallet was picked last, so a return visit reconnects to the same one.
const WALLET_KEY = "wraith.wallet";
const stored = (key: string) => { try { return localStorage.getItem(key); } catch { return null; } };
const store = (key: string, value: string) => { try { localStorage.setItem(key, value); } catch { /* private mode: lasts for this visit */ } };
const provider = (id?: string): Eth | undefined => {
  const named = id ? announced.get(id)?.provider : undefined;
  if (named) return named;
  return announced.size === 1 ? [...announced.values()][0]!.provider : injected() ?? [...announced.values()][0]?.provider;
};

/** The wallet in use. Events from any other wallet in the browser are ignored. */
let active: Eth | undefined;

function use(address: Address | undefined, eth: Eth) {
  // Some wallets repeat the event for the account already in use; do not throw away its read permit.
  if (active === eth && address && state.connected && address === state.address) return;
  active = eth;
  fhe = undefined;
  walletAddress = address ?? NOBODY;
  if (address) walletClient = createWalletClient({ chain, transport: custom(eth), account: address }) as WalletClient<Transport, Chain, Account>;
  setState({ address: walletAddress, connected: !!address, unlocked: false, ...(address ? {} : { chainOk: true }) });
}

// Wallets do not agree on how to report an error: the code may sit on the error, inside
// `data.originalError` (MetaMask mobile, some WalletConnect bridges) or on its cause.
const codesOf = (e: unknown) => {
  const x = e as { code?: unknown; data?: { originalError?: { code?: unknown } }; cause?: { code?: unknown } } | undefined;
  return [x?.code, x?.data?.originalError?.code, x?.cause?.code];
};
const textOf = (e: unknown) => {
  const x = e as { message?: unknown; data?: { originalError?: { message?: unknown } } } | undefined;
  return `${x?.message ?? ""} ${x?.data?.originalError?.message ?? ""}`;
};
const declined = (e: unknown) => codesOf(e).includes(4001) || /user rejected|user denied|user cancel|rejected the request/i.test(textOf(e));
const unknownChain = (e: unknown) => codesOf(e).includes(4902) || /unrecognized chain|unknown chain|not been added|wallet_addEthereumChain|chain .*not (found|supported|configured)/i.test(textOf(e));

const chainIdOf = async (eth: Eth) => Number((await eth.request({ method: "eth_chainId" })) as string);
async function onRightNetwork(eth: Eth) {
  try {
    await moveToNetwork(eth);
    if (eth === active && !state.chainOk) setState({ chainOk: true });
  } catch (e) {
    // Only when the wallet really is elsewhere: a failed question about its network proves nothing.
    if (eth === active && e instanceof Told && state.chainOk) setState({ chainOk: false });
    throw e;
  }
}
async function moveToNetwork(eth: Eth) {
  const id = toHex(cfg.chainId);
  if ((await chainIdOf(eth)) !== cfg.chainId) {
    try {
      await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: id }] });
    } catch (e) {
      // Said no: stop. Does not know the network: offer to add it. Anything else is a wallet that
      // failed without saying why, and for those adding the network is still the step that works.
      if (declined(e) && !unknownChain(e)) throw told("Switch your wallet to {0} to continue.", cfg.network);
      try {
        await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: id, chainName: cfg.chainId === 56 ? "BNB Smart Chain" : "BNB Smart Chain Testnet", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: [cfg.chainId === 56 ? "https://bsc-dataseed.bnbchain.org" : "https://data-seed-prebsc-1-s1.bnbchain.org:8545"], blockExplorerUrls: explorer ? [explorer] : [] }] });
      } catch {
        throw told("Switch your wallet to {0} to continue.", cfg.network);
      }
    }
    // Some wallets add a network without moving to it, and some answer before they have moved.
    let now = await chainIdOf(eth);
    for (let i = 0; i < 4 && now !== cfg.chainId; i++) { await sleep(250); now = await chainIdOf(eth); }
    if (now !== cfg.chainId) throw told("Switch your wallet to {0} to continue.", cfg.network);
  }
}

const watched = new Set<Eth>();
function watch(eth: Eth) {
  if (watched.has(eth)) return;
  watched.add(eth);
  eth.on?.("accountsChanged", ((accounts: string[]) => { if (eth === active) use(accounts[0] ? getAddress(accounts[0]) : undefined, eth); }) as never);
  // The wallet can be moved to another network at any time, from its own window.
  eth.on?.("chainChanged", ((id: string) => { if (eth === active && state.connected) setState({ chainOk: Number(id) === cfg.chainId }); }) as never);
}

/**
 * Ask a browser wallet for an account and move it to the right network. `id` picks one of
 * `wallets()`; left out, it is the only announced wallet or whatever sits at `window.ethereum`.
 */
export async function connect(id?: string) {
  if (devAccount) return;
  const eth = provider(id);
  if (!eth) throw told("No browser wallet found. Install MetaMask, or open this page inside a wallet app.");
  const accounts = (await eth.request({ method: "eth_requestAccounts" })) as string[];
  if (!accounts[0]) throw told("The wallet did not share an account.");
  if (id) store(WALLET_KEY, id);
  watch(eth);
  // Connected first: balances are read from public nodes whatever network the wallet is on. If the
  // switch is refused the page says so and offers it again, instead of looking as if nothing happened.
  use(getAddress(accounts[0]), eth);
  await onRightNetwork(eth);
}

/** Pick up a wallet that already approved this site, without a prompt. */
export async function reconnect() {
  if (!live || devAccount) return;
  const eth = provider(stored(WALLET_KEY) ?? undefined);
  if (!eth) return;
  try {
    const accounts = (await eth.request({ method: "eth_accounts" })) as string[];
    if (!accounts[0]) return;
    watch(eth);
    use(getAddress(accounts[0]), eth);
    setState({ chainOk: (await chainIdOf(eth)) === cfg.chainId });
  } catch { /* stay disconnected */ }
}
/** Before a transaction: the wallet may have wandered to another network since connecting. Asks it to come back. */
export const ensureNetwork = async () => { if (live && !devAccount && active) await onRightNetwork(active); };
const onChain = ensureNetwork;

/** Outputs per send: one real, the rest zero-value decoys. */
export const OUTPUTS = 4;
/**
 * Wait for a transaction and fail only if it really failed. A public node that drops one request
 * is not the transaction failing, so those are asked again until the time is up. Telling someone
 * "failed" about a transaction that then goes through leaves them half way (an approval made and
 * nothing converted) or sending twice.
 */
export const mined = async (hash: Hex) => {
  const patience = live ? 180_000 : 60_000;
  const deadline = Date.now() + patience;
  for (;;) {
    try {
      const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: Math.max(deadline - Date.now(), 1000) });
      if (receipt.status !== "success") throw told("The transaction was mined but reverted.");
      return receipt;
    } catch (e) {
      if (e instanceof Told) throw e;
      if (Date.now() >= deadline || (e as Error).name === "WaitForTransactionReceiptTimeoutError") {
        throw told("This transaction is not confirmed after {0} minutes. It may still go through: check your wallet's activity before trying again.", Math.round(patience / 60_000));
      }
      await sleep(live ? 1500 : 250);
    }
  }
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
  if (/API Key|status: (401|403|404|503)|Failed to fetch FHE encryption key|JSON parsing failed/i.test(text)) throw told(NO_KEY);
  throw e;
};
export const encrypt = (x: { contract: Address; user: Address; values: bigint[] }) => (live ? zama().encrypt(x).catch(zamaError) : encryptAmounts(publicClient, x));
/** Read the number behind an encrypted handle. Local stand-in: anyone can. On a public network only those the contract allowed. */
export const read = (handle: Hex) => (live ? zama().read(handle).catch(zamaError) : readLocal(publicClient, handle));
/** Sign the permit that lets this wallet read its own amounts. One wallet prompt; lasts a day or until the page reloads. */
export async function unlock() {
  if (!live || state.unlocked) return;
  const who = walletAddress;
  await zama().permit().catch(zamaError);
  // The permit belongs to the account that signed it. If the wallet moved on meanwhile, it unlocks nothing.
  if (who === walletAddress) setState({ unlocked: true });
}
const balanceHandle = (account: Address) => publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [account] });
const privateBalanceOf = async (account: Address) => read(await balanceHandle(account));
const isZero = (handle: Hex) => /^0x0+$/.test(handle);

// ---------------------------------------------------------------- identity

// One receiving key per wallet. A key shared by two wallets would be published under both
// addresses, and anyone reading the registry could then tell the two wallets have one owner.
//
// Earlier versions kept a single seed for the whole browser under "wraith.seed.v1". That seed is
// left where it is and still opens for every wallet that already published it (the registry on
// chain says which), so payments made to it stay reachable. A wallet that never published it gets
// a seed of its own under "wraith.seed.v2.<address>"; nothing could have been paid to that wallet
// through the old seed, because senders find a key only through the registry.
const SEED_KEY = "wraith.seed.v1";
const LEGACY_OWNERS = "wraith.seed.v1.owners";
const seedKeyFor = (owner: Address) => `wraith.seed.v2.${owner.toLowerCase()}`;
const legacyOwners = (): string[] => { try { return JSON.parse(stored(LEGACY_OWNERS) ?? "[]") as string[]; } catch { return []; } };
const derived = new Map<string, RecipientKeys>();
const keysFrom = (seed: Hex) => { let k = derived.get(seed); if (!k) derived.set(seed, (k = generateRecipient(hexToBytes(seed)))); return k; };
/** The key each wallet was last given here, so a key is never published from another wallet by mistake. */
const identities = new Map<string, RecipientKeys>();

const seedOf = (owner: Address): Hex | undefined => {
  const own = stored(seedKeyFor(owner)) as Hex | null;
  if (own) return own;
  return legacyOwners().includes(owner.toLowerCase()) ? (stored(SEED_KEY) as Hex | null) ?? undefined : undefined;
};

/**
 * The receiving key of one wallet. The private seed never leaves this browser, and losing it loses
 * access to every payment. Reads the registry once per wallet when an older shared seed is
 * present, so it can fail while the chain is unreachable: call it again.
 */
export async function loadIdentity(owner: Address = walletAddress): Promise<RecipientKeys> {
  let seed = seedOf(owner);
  const legacy = stored(SEED_KEY) as Hex | null;
  if (!seed && legacy) {
    const published = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [owner] });
    if (published === keccak256(keysFrom(legacy).metaAddress)) {
      store(LEGACY_OWNERS, JSON.stringify([...new Set([...legacyOwners(), owner.toLowerCase()])]));
      seed = legacy;
    }
  }
  if (!seed) {
    seed = toHex(crypto.getRandomValues(new Uint8Array(32)));
    // A key that cannot be kept must not be handed out: the next visit would make a different one
    // and whatever was paid to this one would be out of reach.
    try { localStorage.setItem(seedKeyFor(owner), seed); } catch { throw told("This browser is not letting the page store your receiving key. Leave private browsing, or allow site data, and reload."); }
  }
  const keys = keysFrom(seed);
  identities.set(owner.toLowerCase(), keys);
  return keys;
}
export const exportSeed = (owner: Address = walletAddress) => seedOf(owner) ?? "";
export const fingerprint = (meta: Uint8Array) => keccak256(meta).slice(2, 14).match(/.{4}/g)!.join(" ");

// ---------------------------------------------------------------- registry

/** "this": the key in this browser is the published one. "other": the wallet published a different key, from another browser or an earlier seed. */
export type KeyStatus = "none" | "this" | "other";
export async function keyStatus(me: RecipientKeys, owner: Address = walletAddress): Promise<KeyStatus> {
  const published = await publicClient.readContract({ address: cfg.registry, abi: registryAbi, functionName: "metaHashOf", args: [owner] });
  return isZero(published) ? "none" : published === keccak256(me.metaAddress) ? "this" : "other";
}
export async function isRegistered(me: RecipientKeys) {
  return (await keyStatus(me)) === "this";
}

export async function register(me: RecipientKeys) {
  // The key shown may belong to the account the wallet has just left. Publishing it from this one would link the two.
  if (identities.get(walletAddress.toLowerCase()) !== me) throw told("Your wallet changed account. Wait for this account's receiving key to appear, then publish.");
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
  if (isZero(stored)) throw told("That address has not published a receiving key yet.");
  const meta = dir.get(owner.toLowerCase());
  if (!meta || keccak256(meta) !== stored) throw told("Could not find that address's receiving key in the chain history.");
  return meta;
}

// ---------------------------------------------------------------- your money

/**
 * `privateUsd` is undefined until the wallet has signed the permit to read it (see unlock), and
 * also when it signed but the amount could not be read: `privateProblem` then says why.
 */
export type Money = { gas: bigint; publicUsd: bigint; privateUsd?: bigint; privateProblem?: unknown };

export async function loadMoney(owner: Address = walletAddress): Promise<Money> {
  let privateProblem: unknown;
  const [gas, publicUsd, privateUsd] = await Promise.all([
    publicClient.getBalance({ address: owner }),
    publicClient.readContract({ address: cfg.usd, abi: erc20Abi, functionName: "balanceOf", args: [owner] }),
    state.unlocked ? privateBalanceOf(owner).catch((e: unknown) => { privateProblem = e; return undefined; }) : undefined,
  ]);
  return { gas, publicUsd, privateUsd, ...(privateProblem !== undefined ? { privateProblem } : {}) };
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
  // An approval left by an attempt that stopped half way is used, not asked for and paid for again.
  const approved = await publicClient.readContract({ address: cfg.usd, abi: parseAbi(["function allowance(address owner, address spender) view returns (uint256)"]), functionName: "allowance", args: [walletAddress, cfg.privateUsd] }).catch(() => 0n);
  if (approved < amount) await mined(await walletClient.writeContract({ address: cfg.usd, abi: erc20Abi, functionName: "approve", args: [cfg.privateUsd, amount] }));
  await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "wrap", args: [walletAddress, amount] }));
}

// ---------------------------------------------------------------- sending

/** BNB handed to each output so its owner can pay a relayer later. Same for every output, real or decoy. */
export async function stipendPerOutput(): Promise<bigint> {
  // No relayer runs on the public network yet, so there is no quote to ask for. A small fixed amount.
  if (live) return 10n ** 13n;
  return (await suggestedFee(cfg.relayerUrl)) * 8n;
}

/** This wallet's private balance, read now. Asks for the read permit if it is not signed yet, and throws when the amount cannot be read. */
export async function privateBalance(): Promise<bigint> {
  await unlock();
  return privateBalanceOf(walletAddress);
}

/**
 * Pay private dollars to one person. The payment goes out as OUTPUTS fresh one-time accounts:
 * one holds the money, the others hold an encrypted zero and belong to other registered users.
 *
 * An encrypted transfer the sender cannot cover does not revert: it moves an encrypted zero and
 * the transaction succeeds. So the balance is read first and a short one is refused here, and it
 * is read again afterwards. `moved` is what left the balance, or undefined when that could not
 * be read; only a caller that sees `moved === amount` may say the money was sent.
 */
export async function sendPrivate(recipient: Address, amount: bigint, stipend: bigint, onMined?: () => void) {
  const sender = walletAddress;
  const handleBefore = await balanceHandle(sender);
  if (live) await unlock();
  const before = await read(handleBefore);
  if (before < amount) throw before === 0n ? told("Make some dollars private first.") : told("You have ${0} private. That is less than the ${1} you are sending.", usd(before), usd(amount));
  const fees = stipend * BigInt(OUTPUTS);
  const gas = await publicClient.getBalance({ address: sender });
  if (gas <= fees) throw told("Your wallet holds {0} BNB. This payment hands out {1} BNB in fee money and pays a network fee on top.", bnb(gas), bnb(fees));

  const dir = await directory();
  const meta = await lookupMeta(recipient, dir);
  const others = [...dir].filter(([owner]) => owner !== recipient.toLowerCase()).map(([, m]) => m).filter(usableMetaAddress);
  // With nobody else registered the decoys go to the recipient too: the amounts stay hidden, the recipient is less so.
  if (others.length === 0) { if (!live) throw told("There is nobody else registered to act as cover yet."); others.push(meta); }
  const decoys = Array.from({ length: OUTPUTS - 1 }, () => others[crypto.getRandomValues(new Uint32Array(1))[0]! % others.length]!);

  await onChain();
  if (walletAddress !== sender) throw told("Your wallet changed account. Review the payment again.");
  const allowed = await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "isOperator", args: [sender, cfg.router] });
  if (!allowed) await mined(await walletClient.writeContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "setOperator", args: [cfg.router, 2 ** 48 - 1] }));

  const send = await buildSend({ encrypt, router: cfg.router, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, sender, recipient: meta, amount, decoys });
  const receipt = await mined(await walletClient.writeContract({ address: cfg.router, abi: routerAbi, functionName: "send", args: [cfg.privateUsd, send.outputs, send.inputProof, stipend], value: fees }));
  onMined?.();

  // Asked at the block of the receipt, so a node that has not caught up cannot answer with the old
  // balance. Zama may need a while before a new amount can be read; past the wait it stays unknown.
  const moved = await Promise.race([
    (async () => {
      const handleAfter = await publicClient.readContract({ address: cfg.privateUsd, abi: wrapperAbi, functionName: "confidentialBalanceOf", args: [sender], blockNumber: receipt.blockNumber });
      // Every transfer writes a new handle, even one that moved nothing. The same handle means a stale answer.
      if (handleAfter === handleBefore) return undefined;
      return before - (await read(handleAfter));
    })().catch(() => undefined),
    sleep(live ? 45_000 : 10_000).then(() => undefined),
  ]);
  return { oneTimeAccount: send.realAccount, txHash: receipt.transactionHash, moved };
}

// ---------------------------------------------------------------- inbox

/**
 * `balance` is private dollars; `gas` is the BNB stipend that pays the relayer.
 * `unverified`: the balance could not be read, and `balance` is only what the sender's note claims.
 * A sender who could not cover the payment still leaves a note with the full amount, so an
 * unverified balance must be shown as the sender's claim, never as money held.
 * `nothingArrived`: the account was announced but no transfer ever reached it.
 */
export type Payment = Found & { balance: bigint; gas: bigint; used: boolean; unverified?: boolean; nothingArrived?: boolean };

// A one-time account that has been deployed stays deployed, so that answer is asked for once.
const deployed = new Set<string>();
const isDeployed = async (account: Address) => {
  if (deployed.has(account)) return true;
  const code = await publicClient.getCode({ address: account });
  if (code && code !== "0x") deployed.add(account);
  return deployed.has(account);
};

export async function loadInbox(me: RecipientKeys) {
  const head = await publicClient.getBlockNumber();
  const result = await scan(publicClient, { announcer: cfg.announcer, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, recipient: me, fromBlock: BigInt(cfg.startBlock), toBlock: head, ...(live ? { chunk: head } : {}) });
  const all: Payment[] = await Promise.all(
    result.found.map(async (f): Promise<Payment> => {
      const [gas, used] = await Promise.all([publicClient.getBalance({ address: f.account }), isDeployed(f.account)]);
      if (!live) return { ...f, balance: await privateBalanceOf(f.account), gas, used };
      // On a public network only the one-time account itself may read its balance, and it cannot sign
      // for that until the post-quantum check is live there. Until then: the sender's note, and whether anything was ever transferred.
      const touched = !isZero(await balanceHandle(f.account));
      return { ...f, balance: touched ? f.claimedAmount ?? 0n : 0n, gas, used, unverified: true, ...(!touched && !used ? { nothingArrived: true } : {}) };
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
  if (live) throw told("Spending from a one-time account is not open on this network yet.");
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

/**
 * `via` says who called the announcer: the send router (a wallet paying), the agent allowance
 * contract (an agent paying from its budget), a one-time account whose transaction someone else
 * submitted (a relayed spend), or an account announcing for itself.
 */
export type PublicRow = { block: bigint; txHash: Hex; sender: Address; caller: Address; via: "router" | "agent" | "relayed" | "direct"; viaRelayer: boolean; oneTimeAccount: Address; /** A private note, not a payment: no account, no money. */ note: boolean; id: string };

// Who submitted a mined transaction never changes, so each is asked for once and not on every refresh.
const submitters = new Map<Hex, Address>();
const same = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** What anyone watching the chain sees: who submitted, and fresh accounts nobody can attribute. */
export async function loadPublicRecord(): Promise<PublicRow[]> {
  const logs = (await publicClient.getLogs({ address: cfg.announcer, event: getAbiItem({ abi: announcerAbi, name: "Announcement" }), fromBlock: BigInt(cfg.startBlock) })).slice(-12);
  await Promise.all([...new Set(logs.map((l) => l.transactionHash!))].filter((hash) => !submitters.has(hash)).map(async (hash) => submitters.set(hash, (await publicClient.getTransaction({ hash })).from)));
  return logs.map((l) => {
    const sender = submitters.get(l.transactionHash!)!, caller = l.args.caller!;
    const via = same(caller, cfg.router) ? "router" : same(caller, cfg.allowance) ? "agent" : same(caller, sender) ? "direct" : "relayed";
    return { block: l.blockNumber!, txHash: l.transactionHash!, sender, caller, via, viaRelayer: via === "relayed", oneTimeAccount: l.args.stealthAccount!, note: same(l.args.stealthAccount, NOTE_ACCOUNT), id: `${l.transactionHash}-${l.logIndex}` } as const;
  }).reverse();
}

// ---------------------------------------------------------------- notes

export { NOTE_MAX_BYTES, noteBytes };
/** A note this wallet sent. Only the recipient can open what is on chain, so the sender's copy is kept in this browser. */
export type SentNote = { to: Address; text: string; txHash: Hex; at: number };
export type InNote = ReceivedNote & { at?: number };

const sentKey = (owner: Address) => `wraith.notes.sent.${cfg.chainId}.${owner.toLowerCase()}`;
export const sentNotes = (owner: Address = walletAddress): SentNote[] => { try { return JSON.parse(stored(sentKey(owner)) ?? "[]") as SentNote[]; } catch { return []; } };

/**
 * Send a short text only the owner of `recipient`'s receiving key can read. It is sealed in this
 * browser and published through the announcer; the chain shows that this wallet sent a note, not
 * to whom and not what it says.
 */
export async function sendNote(recipient: Address, text: string) {
  const sender = walletAddress;
  if (noteBytes(text) > NOTE_MAX_BYTES) throw told("That note is too long.");
  const meta = await lookupMeta(recipient, await directory());
  if (!usableMetaAddress(meta)) throw told("That address's receiving key cannot be used.");
  await onChain();
  if (walletAddress !== sender) throw told("Your wallet changed account. Check the note again.");
  const note = await sealNote(meta, text, { chainId: cfg.chainId, sender });
  const receipt = await mined(await walletClient.writeContract({ address: cfg.announcer, abi: announcerAbi, functionName: "announce", args: [note.stealthAccount, note.viewTag, note.ciphertext, note.memo] }));
  store(sentKey(sender), JSON.stringify([{ to: recipient, text, txHash: receipt.transactionHash, at: Date.now() } satisfies SentNote, ...sentNotes(sender)].slice(0, 200)));
  return { txHash: receipt.transactionHash };
}

// When a block was mined never changes.
const blockTimes = new Map<bigint, number>();
const timeOf = async (block: bigint) => {
  if (!blockTimes.has(block)) blockTimes.set(block, Number((await publicClient.getBlock({ blockNumber: block })).timestamp) * 1000);
  return blockTimes.get(block)!;
};

/** Every note addressed to these keys, newest first. Opened in this browser. */
export async function loadNotes(me: RecipientKeys): Promise<{ notes: InNote[]; seen: number }> {
  const head = await publicClient.getBlockNumber();
  const r = await readNotes(publicClient, { announcer: cfg.announcer, recipient: me, chainId: cfg.chainId, fromBlock: BigInt(cfg.startBlock), toBlock: head, ...(live ? { chunk: head } : {}) });
  const notes = await Promise.all(r.notes.map(async (n): Promise<InNote> => ({ ...n, at: await timeOf(n.blockNumber).catch(() => undefined) })));
  return { notes: notes.reverse(), seen: r.seen };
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
