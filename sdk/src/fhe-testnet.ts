// BNB TESTNET (chain 97). The real counterpart of fhe-local.ts: amounts are encrypted in this
// process with Zama's public key, the proof is checked and countersigned by Zama's coprocessors
// through their relayer, and a value is only ever read back by an account the contract allowed,
// after that account signs a permit (EIP-712) that Zama's key network checks before it answers.
//
// Zama's SDK and its WASM are loaded on first use, so importing this file costs nothing and the
// local demo and the tests never touch them.
import { createPublicClient, getAddress, hashTypedData, http, pad, parseAbi, type Address, type Hex, type PublicClient, type TypedDataDefinition } from "viem";
import type { Encrypt } from "./send.ts";

/**
 * Zama's contracts on BNB testnet. `acl`, `executor` and `kmsVerifier` are the three addresses
 * `ZamaMultiChainConfig` compiles into our contracts for chain 97 (ZamaConfig.sol); the rest is
 * what the SDK needs on top. Same values as `bscTestnet` in @fhevm/sdk/chains and as
 * https://docs.zama.org/protocol/addresses/testnet/core
 */
export const ZAMA_BSC_TESTNET = {
  chainId: 97,
  acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
  executor: "0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08",
  kmsVerifier: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
  inputVerifier: "0xDd378841F0125656b97818d9d371e1027Df4c424",
  protocolConfig: "0xC320dd3d4e15D8E4c20dff42fE09Aa936A88b3ED",
  hcuLimit: "0x7bDfa66E82659de3e47C6bc69E97B82f7142441E",
  relayerUrl: "https://relayer.testnet.zama.org",
  gatewayChainId: 10901,
} as const;

/** Zama's contracts on BNB Chain mainnet (chain 56), same sources. Its key lives on Ethereum mainnet. */
export const ZAMA_BSC = {
  chainId: 56,
  acl: "0xf54F39596A0CADd7b6f3611053e710CC334f5bc9",
  executor: "0x2bD8708Aab9DE5D65f52E351893878e4D6a0db25",
  kmsVerifier: "0x38956e8Cf7Fd93C1EC70740b14Ba81CB75cFa06F",
  relayerUrl: "https://relayer.mainnet.zama.org",
  gatewayChainId: 261131,
} as const;
export const ETHEREUM_RPC = "https://ethereum-rpc.publicnode.com";

export const BSC_TESTNET_RPC = "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
/** Zama publishes its encryption key on Ethereum; on testnet that is Sepolia. Only read, to check the key the relayer serves. */
export const SEPOLIA_RPC = "https://ethereum-sepolia-rpc.publicnode.com";

/** What gets signed to read amounts: the EIP-712 data, its digest, and which permit format it is. */
export type PermitRequest = { typedData: TypedDataDefinition; digest: Hex; version: 1 | 2 };

/** A wallet client with an account, or a local account: anything that can sign EIP-712 with a normal key. */
type Eip712Signer = { signTypedData: (args: never) => Promise<Hex> };
type AccountSigner = Eip712Signer & { address: Address };
type WalletSigner = Eip712Signer & { account?: { address: Address } | undefined };

/**
 * Who reads. Three shapes:
 *  - a viem account (`privateKeyToAccount(...)`),
 *  - a viem wallet client that has an account (browser wallet),
 *  - `{ address, signPermit }` for anything else. `signPermit` gets the permit and returns the bytes that
 *    make `isValidSignature(digest, bytes)` on `address` return the ERC-1271 magic value. That is
 *    the door for one-time stealth accounts: bytes = publicKey || ML-DSA signature over
 *    `erc1271Hash(chainId, address, digest)`. An ordinary 65-byte signature works here too.
 */
export type PermitSigner = AccountSigner | WalletSigner | { address: Address; signPermit: (request: PermitRequest) => Promise<Hex> };

export type TestnetFheOptions = {
  /** Who reads amounts back. Leave out for an instance that only encrypts. */
  signer?: PermitSigner;
  /**
   * Our contracts that hold amounts the signer may read (private dollar token, allowance…): at
   * most 10. The permit is limited to them, and `read` looks among them for the one a handle
   * belongs to.
   */
  contracts?: Address[];
  /** BNB testnet RPC, or a client already connected to it. */
  rpcUrl?: string;
  client?: PublicClient;
  /** Sepolia RPC, or a client already connected to it (see SEPOLIA_RPC). */
  sepoliaRpcUrl?: string;
  sepoliaClient?: PublicClient;
  /** Use this relayer address instead of Zama's own. Mainnet's relayer wants an API key, so a page goes through a proxy that adds it. */
  relayerUrl?: string;
  /** How long a signed permit lasts. Default one day; it is re-signed when it runs out. */
  permitSeconds?: number;
  /**
   * Permit format. "unified" (default) is checked with ERC-1271 when the signer is a contract.
   * "legacy" is the older format: ordinary keys only, whole days only.
   */
  permitFormat?: "unified" | "legacy";
  /** Reads asked for within this many milliseconds go to Zama in one request. Default 15. */
  batchMs?: number;
  /** Force one thread. Left out, the SDK uses several where it can (Node; a cross-origin isolated page) and one elsewhere. */
  singleThread?: boolean;
  /** Where to fetch Zama's WASM from, when it is hosted next to the app. Left out, a browser uses the copy embedded in the SDK. */
  locateFile?: (file: string) => URL;
  log?: (message: string) => void;
};

export type Permit = { version: 1 | 2; signature: Hex; signer: Address; contracts: Address[]; startTimestamp: number; durationSeconds: number };

export type TestnetFhe = {
  encrypt: Encrypt;
  /** Decrypt one handle as the signer. `contract` says which of our contracts holds it; left out, it is looked up among `contracts`. */
  read: (handle: Hex, contract?: Address) => Promise<bigint>;
  /** The permit in use, signing one first if needed. Call it up front to choose when a wallet prompt appears. */
  permit: () => Promise<Permit>;
  /** Load the SDK and its WASM now instead of on first use. */
  ready: () => Promise<void>;
};

const ZERO_HANDLE = pad("0x", { size: 32 });
const EUINT64_BITS = 64;
/** Zama's limit per bundle of inputs and per decryption request. */
const MAX_BITS = 2048;
const MAX_CONTRACTS = 10;
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);

const errorText = (e: unknown) => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));

/** Zama's SDK, loaded once per process. Its runtime settings are process-wide and fixed by the first caller. */
type Sdk = { viem: typeof import("@fhevm/sdk/viem"); chains: typeof import("@fhevm/sdk/chains"); base: typeof import("@fhevm/sdk/actions/base") };
let sdkLoading: Promise<Sdk> | undefined;
function loadSdk(o: TestnetFheOptions): Promise<Sdk> {
  sdkLoading ??= (async () => {
    const [viem, chains, base] = await Promise.all([import("@fhevm/sdk/viem"), import("@fhevm/sdk/chains"), import("@fhevm/sdk/actions/base")]);
    if (!viem.hasFhevmRuntimeConfig()) {
      const log = o.log;
      viem.setFhevmRuntimeConfig({
        ...(o.singleThread !== undefined ? { singleThread: o.singleThread } : {}),
        ...(o.locateFile ? { locateFile: o.locateFile } : {}),
        ...(log ? { logger: { debug: undefined, warn: (m: string) => log(m), error: (m: string, cause: unknown) => log(`${m} ${errorText(cause)}`) } } : {}),
      });
    }
    return { viem, chains, base };
  })();
  sdkLoading.catch(() => { sdkLoading = undefined; });
  return sdkLoading;
}

/** Use Zama's real stack on BNB testnet for the two things fhe-local.ts fakes: building encrypted inputs and reading values back. */
export function createTestnetFhe(o: TestnetFheOptions = {}): TestnetFhe {
  const contracts = [...new Set((o.contracts ?? []).map((c) => getAddress(c)))];
  if (contracts.length > MAX_CONTRACTS) throw new Error(`a permit covers at most ${MAX_CONTRACTS} contracts`);
  const permitFormat = o.permitFormat ?? "unified";
  const permitSeconds = o.permitSeconds ?? 86_400;
  const host = o.client ?? (createPublicClient({ transport: http(o.rpcUrl ?? BSC_TESTNET_RPC) }) as PublicClient);

  // ------------------------------------------------------------------ client
  let acl: Address = ZAMA_BSC_TESTNET.acl;
  const start = async () => {
    const sdk = await loadSdk(o);
    const chainId = await host.getChainId();
    if (chainId !== 97 && chainId !== 56) throw new Error(`Zama on BNB is chain 97 or 56; this RPC is chain ${chainId}`);
    const main = chainId === 56;
    acl = main ? ZAMA_BSC.acl : ZAMA_BSC_TESTNET.acl;
    // Zama's encryption key is published on Ethereum (Sepolia for testnet); it is only read, to check what the relayer serves.
    const l1 = o.sepoliaClient ?? (createPublicClient({ transport: http(o.sepoliaRpcUrl ?? (main ? ETHEREUM_RPC : SEPOLIA_RPC)) }) as PublicClient);
    const preset = main ? sdk.chains.bsc : sdk.chains.bscTestnet;
    const zamaChain = o.relayerUrl ? ({ ...preset, fhevm: { ...preset.fhevm, relayerUrl: o.relayerUrl } } as typeof preset) : preset;
    const fhe = sdk.viem.createFhevmClient({ publicClient: host, chain: zamaChain, options: { keyVerification: { chain: main ? sdk.chains.mainnet : sdk.chains.sepolia, client: l1 } } });
    await fhe.ready;
    return { sdk, fhe };
  };
  let started: ReturnType<typeof start> | undefined;
  const client = () => {
    started ??= start();
    started.catch(() => { started = undefined; });
    return started;
  };

  // ----------------------------------------------------------------- encrypt
  const encrypt: Encrypt = async ({ contract, user, values }) => {
    if (values.length === 0 || values.length * EUINT64_BITS > MAX_BITS) throw new Error(`between 1 and ${MAX_BITS / EUINT64_BITS} amounts per bundle`);
    const { fhe } = await client();
    const out = await fhe.encryptValues({ contractAddress: getAddress(contract), userAddress: getAddress(user), values: values.map((value) => ({ type: "uint64", value })) });
    return { handles: out.encryptedValues.map((h) => h as string as Hex), inputProof: out.inputProof as Hex };
  };

  // ------------------------------------------------------------------ permit
  const signerAddress = (): Address => {
    const s = o.signer;
    if (!s) throw new Error("reading an amount needs a signer: pass `signer` to createTestnetFhe");
    const address = "address" in s ? s.address : s.account?.address;
    if (!address) throw new Error("the wallet client given as signer has no account");
    return getAddress(address);
  };
  const signPermit = async (request: PermitRequest): Promise<Hex> => {
    const s = o.signer!;
    if ("signPermit" in s) return s.signPermit(request);
    const sign = s.signTypedData as (args: unknown) => Promise<Hex>;
    // A wallet client needs to be told which account; a local account is the account.
    return "address" in s ? sign.call(s, request.typedData) : sign.call(s, { ...request.typedData, account: s.account });
  };

  const newSession = async () => {
    const { sdk, fhe } = await client();
    const address = signerAddress();
    if (contracts.length === 0) throw new Error("reading an amount needs `contracts`: the contracts whose amounts the signer may read");
    const transportKeyPair = await fhe.generateTransportKeyPair();
    const startTimestamp = Math.floor(Date.now() / 1000);
    const version = permitFormat === "legacy" ? 1 : 2;
    // The legacy format counts in whole days.
    const durationSeconds = version === 1 ? Math.max(1, Math.ceil(permitSeconds / 86_400)) * 86_400 : permitSeconds;
    const common = { contractAddresses: contracts, startTimestamp, durationSeconds, transportKeyPair };
    const eip712 = version === 1
      ? await sdk.base.createUnsignedLegacyDecryptionPermitEip712(fhe, common)
      : await sdk.base.createUnsignedUnifiedDecryptionPermitEip712(fhe, { ...common, signerAddress: address });
    // viem derives EIP712Domain from `domain`; listing it again is harmless but not every wallet likes it.
    const { EIP712Domain: _domain, ...types } = eip712.types as Record<string, readonly { name: string; type: string }[]>;
    const typedData = { domain: eip712.domain, types, primaryType: eip712.primaryType ?? Object.keys(types)[0]!, message: eip712.message } as unknown as TypedDataDefinition;
    const signature = await signPermit({ typedData, digest: hashTypedData(typedData), version });
    // Checks the signature the way Zama will: ecrecover, else isValidSignature on the signer (ERC-1271).
    const signedPermit = await fhe.parseSignedDecryptionPermit({ serializedPermit: { version, eip712, signature, signerAddress: address }, transportKeyPair });
    const permit: Permit = { version, signature, signer: address, contracts, startTimestamp, durationSeconds };
    return { transportKeyPair, signedPermit, permit, expires: startTimestamp + durationSeconds };
  };
  let session: ReturnType<typeof newSession> | undefined;
  const currentSession = async () => {
    // Re-sign a minute early so a request never travels with a permit about to lapse.
    if (session && (await session.catch(() => undefined))?.expires! > Date.now() / 1000 + 60) return session;
    const s = (session = newSession());
    s.catch(() => { if (session === s) session = undefined; });
    return s;
  };

  // -------------------------------------------------------------------- read
  // A handle never changes value, so each is decrypted once. Reads asked for close together
  // (a balance, a limit and a spent figure, say) travel to Zama as one request.
  const known = new Map<Hex, Promise<bigint>>();
  const holders = new Map<Hex, Address>();
  type Waiting = { handle: Hex; contract: Address | undefined; resolve: (v: bigint) => void; reject: (e: unknown) => void };
  let queue: Waiting[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Which of our contracts was allowed on this handle. */
  const holderOf = async (handle: Hex): Promise<Address> => {
    const cached = holders.get(handle);
    if (cached) return cached;
    if (contracts.length === 1) return contracts[0]!;
    await client();
    const allowed = await Promise.all(contracts.map((c) => host.readContract({ address: acl, abi: aclAbi, functionName: "persistAllowed", args: [handle, c] })));
    const i = allowed.indexOf(true);
    if (i < 0) throw new Error(`none of the configured contracts is allowed on handle ${handle}`);
    holders.set(handle, contracts[i]!);
    return contracts[i]!;
  };

  const flush = async () => {
    timer = undefined;
    const all = queue;
    queue = [];
    // Zama answers at most 2048 bits per request: 32 amounts.
    for (let at = 0; at < all.length; at += MAX_BITS / EUINT64_BITS) {
      const batch = all.slice(at, at + MAX_BITS / EUINT64_BITS);
      try {
        const [{ fhe }, s] = await Promise.all([client(), currentSession()]);
        const pairs = await Promise.all(batch.map(async (w) => ({ encryptedValue: w.handle, contractAddress: w.contract ? getAddress(w.contract) : await holderOf(w.handle) })));
        const values = await fhe.decryptValuesFromPairs({ pairs, transportKeyPair: s.transportKeyPair, signedPermit: s.signedPermit });
        batch.forEach((w, i) => w.resolve(BigInt(values[i]!.value as bigint | number | boolean)));
      } catch (e) {
        if (batch.length === 1) { batch[0]!.reject(e); continue; }
        // One handle the signer may not read fails the whole request. Ask again one by one so the rest still resolve.
        await Promise.all(batch.map(async (w) => {
          try {
            const [{ fhe }, s] = await Promise.all([client(), currentSession()]);
            const v = await fhe.decryptValue({ encryptedValue: w.handle, contractAddress: w.contract ? getAddress(w.contract) : await holderOf(w.handle), transportKeyPair: s.transportKeyPair, signedPermit: s.signedPermit });
            w.resolve(BigInt(v.value as bigint | number | boolean));
          } catch (one) { w.reject(one); }
        }));
      }
    }
  };

  const read = (handle: Hex, contract?: Address): Promise<bigint> => {
    // A balance nobody has touched yet is the zero handle, as in fhe-local.ts.
    if (handle === ZERO_HANDLE) return Promise.resolve(0n);
    const key = handle.toLowerCase() as Hex;
    let p = known.get(key);
    if (!p) {
      p = new Promise<bigint>((resolve, reject) => {
        queue.push({ handle: key, contract, resolve, reject });
        timer ??= setTimeout(() => void flush(), o.batchMs ?? 15);
      });
      known.set(key, p);
      p.catch(() => known.delete(key)); // a refusal can turn into a yes later (allowed in a later transaction)
    }
    return p;
  };

  return { encrypt, read, permit: async () => (await currentSession()).permit, ready: async () => void (await client()) };
}
