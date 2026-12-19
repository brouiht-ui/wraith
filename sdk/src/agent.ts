// Agent allowances: a private budget an owner hands to an AI agent, with a daily limit.
// The owner funds it and names the address the agent signs with; the agent pays one-time
// accounts out of it, hidden among decoys exactly like a wallet send. Balance, limit, spent
// and every amount are encrypted on chain. A payment over the limit is not rejected: it goes
// out carrying encrypted zeros, so only the owner and the agent can tell it was blocked.
import { bytesToHex, hexToBytes, parseAbi, parseEventLogs, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import { buildSend, type Encrypt } from "./send.ts";
import { wrapperAbi } from "./token.ts";

export const allowanceAbi = parseAbi([
  "struct Output { address stealthAccount; bytes1 viewTag; bytes ciphertext; bytes memo; bytes32 amount; }",
  "function allowances(uint256 id) view returns (address owner, address agent, bool paused, uint64 periodStart, bytes32 balance, bytes32 dailyLimit, bytes32 spent)",
  "function count() view returns (uint256)",
  "function create(address agent, bytes32 funds, bytes32 dailyLimit, bytes inputProof) payable returns (uint256 id)",
  "function fund(uint256 id, bytes32 amount, bytes inputProof)",
  "function setDailyLimit(uint256 id, bytes32 dailyLimit, bytes inputProof)",
  "function setPaused(uint256 id, bool paused)",
  "function withdraw(uint256 id)",
  "function pay(uint256 id, Output[] outputs, bytes inputProof, uint256 stipendEach, bytes note) payable",
  "event Created(uint256 indexed id, address indexed owner, address indexed agent)",
  "event Funded(uint256 indexed id, bytes32 added)",
  "event LimitChanged(uint256 indexed id)",
  "event Paused(uint256 indexed id, bool paused)",
  "event Withdrawn(uint256 indexed id, bytes32 amount)",
  "event Paid(uint256 indexed id, bytes32 requested, bytes32 sent, uint256 outputs, uint256 stipendEach, bytes note)",
  "error NotOwner()",
  "error NotAgent()",
  "error IsPaused()",
  "error BadOutputCount(uint256 n)",
  "error WrongStipendTotal(uint256 sent, uint256 expected)",
  "error StipendFailed(uint256 index)",
  "error GasTopUpFailed()",
  "error ZeroAgent()",
]);

/** Decrypts one handle. On the local chain this is readLocal from fhe-local.ts. */
export type Read = (handle: Hex) => Promise<bigint>;

export type AllowanceState = { id: bigint; owner: Address; agent: Address; paused: boolean; periodStart: bigint; balance: bigint; dailyLimit: bigint; spent: bigint };

/** What the agent tells its owner about a payment. Encrypted off-chain; the chain carries only the sealed bytes. */
export type PaymentNote = { to: string; purpose: string };

export type AllowancePayment = { txHash: Hex; block: bigint; time: bigint; requested: bigint; sent: bigint; blocked: boolean; outputs: number; stipendEach: bigint; note?: PaymentNote };

const FOREVER = 2 ** 48 - 1;
const MAX_OUTPUTS = 8;
const NONCE_LEN = 12;
const NOTE_BLOCK = 128; // notes are padded to a multiple of this, so their length says little

// ------------------------------------------------------------------ notes

/** A fresh key shared by an owner and their agent, used only to seal payment notes. */
export function newNoteKey(): Hex {
  return bytesToHex(globalThis.crypto.getRandomValues(new Uint8Array(32)));
}

const aesKey = (noteKey: Hex, use: KeyUsage) => globalThis.crypto.subtle.importKey("raw", hexToBytes(noteKey) as BufferSource, "AES-GCM", false, [use]);

/** AES-256-GCM. The result is the 12-byte nonce followed by the ciphertext. */
export async function sealNote(noteKey: Hex, note: PaymentNote): Promise<Hex> {
  const text = new TextEncoder().encode(JSON.stringify({ to: note.to, purpose: note.purpose }));
  const body = new Uint8Array(Math.ceil(text.length / NOTE_BLOCK) * NOTE_BLOCK).fill(0x20); // trailing spaces, ignored on open
  body.set(text);
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_LEN));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, await aesKey(noteKey, "encrypt"), body));
  const out = new Uint8Array(NONCE_LEN + ct.length);
  out.set(nonce);
  out.set(ct, NONCE_LEN);
  return bytesToHex(out);
}

/** Undefined if the bytes were not sealed with this key, or are not a note at all. */
export async function openNote(noteKey: Hex, sealed: Hex): Promise<PaymentNote | undefined> {
  try {
    const bytes = hexToBytes(sealed);
    if (bytes.length <= NONCE_LEN) return undefined;
    const plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, NONCE_LEN) }, await aesKey(noteKey, "decrypt"), bytes.slice(NONCE_LEN));
    const note = JSON.parse(new TextDecoder().decode(plain)) as Partial<PaymentNote> | null;
    if (!note || typeof note.to !== "string" || typeof note.purpose !== "string") return undefined;
    return { to: note.to, purpose: note.purpose };
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- reading

export async function readAllowance(client: PublicClient, a: { allowance: Address; id: bigint; read: Read }): Promise<AllowanceState> {
  const [owner, agent, paused, periodStart, balance, dailyLimit, spent] = await client.readContract({ address: a.allowance, abi: allowanceAbi, functionName: "allowances", args: [a.id] });
  if (/^0x0+$/.test(owner)) throw new Error(`There is no allowance ${a.id}.`);
  const [b, l, s] = await Promise.all([a.read(balance), a.read(dailyLimit), a.read(spent)]);
  return { id: a.id, owner, agent, paused, periodStart, balance: b, dailyLimit: l, spent: s };
}

/** Allowances by owner and/or agent, oldest first. Who owns what is public; the numbers are not. */
export async function listAllowances(client: PublicClient, a: { allowance: Address; owner?: Address; agent?: Address; fromBlock?: bigint }): Promise<{ id: bigint; owner: Address; agent: Address }[]> {
  const logs = await client.getContractEvents({ address: a.allowance, abi: allowanceAbi, eventName: "Created", args: { owner: a.owner, agent: a.agent }, fromBlock: a.fromBlock ?? 0n, strict: true });
  return logs.map((l) => ({ id: l.args.id, owner: l.args.owner, agent: l.args.agent }));
}

/** Every payment the agent made or tried, newest first. `read` must be allowed to decrypt for the owner. */
export async function allowanceActivity(client: PublicClient, a: { allowance: Address; id: bigint; read: Read; noteKey?: Hex; fromBlock?: bigint }): Promise<AllowancePayment[]> {
  const logs = await client.getContractEvents({ address: a.allowance, abi: allowanceAbi, eventName: "Paid", args: { id: a.id }, fromBlock: a.fromBlock ?? 0n, strict: true });
  const times = new Map<bigint, bigint>();
  await Promise.all([...new Set(logs.map((l) => l.blockNumber))].map(async (n) => times.set(n, (await client.getBlock({ blockNumber: n })).timestamp)));
  const newestFirst = [...logs].sort((x, y) => (x.blockNumber === y.blockNumber ? y.logIndex - x.logIndex : x.blockNumber < y.blockNumber ? 1 : -1));
  return Promise.all(newestFirst.map(async (l) => {
    const [requested, sent, note] = await Promise.all([a.read(l.args.requested), a.read(l.args.sent), a.noteKey ? openNote(a.noteKey, l.args.note) : undefined]);
    return { txHash: l.transactionHash, block: l.blockNumber, time: times.get(l.blockNumber)!, requested, sent, blocked: sent < requested, outputs: Number(l.args.outputs), stipendEach: l.args.stipendEach, note };
  }));
}

// ------------------------------------------------------------------ owner

function signer(wallet: WalletClient) {
  if (!wallet.account) throw new Error("This wallet client has no account to sign with.");
  return wallet.account;
}

async function mined(client: PublicClient, hash: Hex, what: string) {
  const receipt = await client.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${what} reverted (${hash}).`);
  return receipt;
}

/** The allowance contract pulls the owner's tokens, so it has to be an operator for them. */
async function ensureOperator(wallet: WalletClient, client: PublicClient, token: Address, allowance: Address) {
  const account = signer(wallet);
  if (await client.readContract({ address: token, abi: wrapperAbi, functionName: "isOperator", args: [account.address, allowance] })) return;
  await mined(client, await wallet.writeContract({ account, chain: wallet.chain, address: token, abi: wrapperAbi, functionName: "setOperator", args: [allowance, FOREVER] }), "Approving the allowance contract");
}

/** @param a.gas BNB forwarded to the agent so it can pay for its own transactions and stipends */
export async function createAllowance(
  wallet: WalletClient, client: PublicClient,
  a: { allowance: Address; token: Address; encrypt: Encrypt; agent: Address; funds: bigint; dailyLimit: bigint; gas?: bigint },
): Promise<{ id: bigint; txHash: Hex }> {
  const account = signer(wallet);
  await ensureOperator(wallet, client, a.token, a.allowance);
  const { handles, inputProof } = await a.encrypt({ contract: a.allowance, user: account.address, values: [a.funds, a.dailyLimit] });
  const txHash = await wallet.writeContract({ account, chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "create", args: [a.agent, handles[0]!, handles[1]!, inputProof], value: a.gas ?? 0n });
  const receipt = await mined(client, txHash, "Creating the allowance");
  const created = parseEventLogs({ abi: allowanceAbi, eventName: "Created", logs: receipt.logs }).find((l) => l.address.toLowerCase() === a.allowance.toLowerCase());
  if (!created) throw new Error("The allowance was not created.");
  return { id: created.args.id, txHash };
}

export async function fundAllowance(wallet: WalletClient, client: PublicClient, a: { allowance: Address; token: Address; encrypt: Encrypt; id: bigint; amount: bigint }): Promise<Hex> {
  const account = signer(wallet);
  await ensureOperator(wallet, client, a.token, a.allowance);
  const { handles, inputProof } = await a.encrypt({ contract: a.allowance, user: account.address, values: [a.amount] });
  const txHash = await wallet.writeContract({ account, chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "fund", args: [a.id, handles[0]!, inputProof] });
  await mined(client, txHash, "Funding the allowance");
  return txHash;
}

export async function setDailyLimit(wallet: WalletClient, client: PublicClient, a: { allowance: Address; encrypt: Encrypt; id: bigint; dailyLimit: bigint }): Promise<Hex> {
  const account = signer(wallet);
  const { handles, inputProof } = await a.encrypt({ contract: a.allowance, user: account.address, values: [a.dailyLimit] });
  const txHash = await wallet.writeContract({ account, chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "setDailyLimit", args: [a.id, handles[0]!, inputProof] });
  await mined(client, txHash, "Changing the daily limit");
  return txHash;
}

/** The owner's emergency brake. Public on chain. */
export async function setPaused(wallet: WalletClient, client: PublicClient, a: { allowance: Address; id: bigint; paused: boolean }): Promise<Hex> {
  const txHash = await wallet.writeContract({ account: signer(wallet), chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "setPaused", args: [a.id, a.paused] });
  await mined(client, txHash, a.paused ? "Pausing the agent" : "Resuming the agent");
  return txHash;
}

/** Take everything that is left back to the owner. */
export async function withdrawAllowance(wallet: WalletClient, client: PublicClient, a: { allowance: Address; id: bigint }): Promise<Hex> {
  const txHash = await wallet.writeContract({ account: signer(wallet), chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "withdraw", args: [a.id] });
  await mined(client, txHash, "Withdrawing the allowance");
  return txHash;
}

// ------------------------------------------------------------------ agent

/**
 * Pay `recipient` out of the allowance, hidden among `decoys`. Signed by the agent's own key.
 * A payment over the daily limit or the balance still goes through and still costs gas, but
 * carries zeros: `blocked` is true and `sent` is 0.
 * @param a.recipient  the payee's published receiving key
 * @param a.decoys     receiving keys of other users; each gets a zero-value one-time account
 * @param a.note       sealed with `noteKey` for the owner; both or neither
 */
export async function agentPay(
  wallet: WalletClient, client: PublicClient,
  a: {
    allowance: Address; id: bigint; encrypt: Encrypt; read: Read; factory: Address; accountCreationCode: Hex;
    recipient: Uint8Array; amount: bigint; decoys: Uint8Array[]; stipendEach: bigint; noteKey?: Hex; note?: PaymentNote;
  },
): Promise<{ txHash: Hex; requested: bigint; sent: bigint; blocked: boolean; realAccount: Address }> {
  const account = signer(wallet);
  if (a.decoys.length + 1 > MAX_OUTPUTS) throw new Error(`At most ${MAX_OUTPUTS - 1} decoys per payment.`);
  if (a.note && !a.noteKey) throw new Error("A note needs the note key to seal it.");
  const send = await buildSend({ encrypt: a.encrypt, router: a.allowance, factory: a.factory, accountCreationCode: a.accountCreationCode, sender: account.address, recipient: a.recipient, amount: a.amount, decoys: a.decoys });
  const note = a.note && a.noteKey ? await sealNote(a.noteKey, a.note) : "0x";
  const txHash = await wallet.writeContract({
    account, chain: wallet.chain, address: a.allowance, abi: allowanceAbi, functionName: "pay",
    args: [a.id, send.outputs, send.inputProof, a.stipendEach, note], value: a.stipendEach * BigInt(send.outputs.length),
  });
  const receipt = await mined(client, txHash, "The payment");
  const paid = parseEventLogs({ abi: allowanceAbi, eventName: "Paid", logs: receipt.logs }).find((l) => l.address.toLowerCase() === a.allowance.toLowerCase());
  if (!paid) throw new Error("The payment left no record.");
  // The agent may decrypt `sent` but not `requested`; it knows what it asked for.
  const sent = await a.read(paid.args.sent);
  return { txHash, requested: a.amount, sent, blocked: sent < a.amount, realAccount: send.realAccount };
}
