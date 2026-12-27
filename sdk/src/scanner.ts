// Finds a recipient's payments by reading announcements. All matching happens locally:
// the only thing the RPC node sees is a request for every announcement in a block range,
// which is the same request for every user.
import { getAbiItem, hexToBytes, keccak256, stringToBytes, type Address, type Hex, type PublicClient } from "viem";
import { announcerAbi, stealthAddress } from "./account.ts";
import { openMemo, recoverStealthKey, type RecipientKeys, type StealthKey } from "./stealth.ts";

// Kept here, not imported, because note.ts imports this file. note.test.ts checks the two agree.
export const NOTE_MARKER = "0x" + keccak256(stringToBytes("wraith/v1/note")).slice(-40);

export type Found = {
  account: Address;
  key: StealthKey;
  /** Amount the sender claims to have paid, if a readable memo was attached. Unverified. */
  claimedAmount?: bigint;
  blockNumber: bigint;
  txHash: Hex;
};

/**
 * Where a scan stopped, so the next one only reads what is new. It names the recipient's own
 * one-time accounts: keep it on the device, next to the keys, and never send it anywhere.
 */
export type ScanCursor = {
  /** First block the next scan should read. */
  nextBlock: bigint;
  /** Accounts already reported (lower case), so an announcement published again later is not a second payment. */
  accounts: string[];
};

export type ScanResult = {
  found: Found[]; seen: number; tagMatches: number; spoofed: number;
  /** Pass this to the next scan as `cursor` to continue from here. */
  cursor: ScanCursor;
};

const event = getAbiItem({ abi: announcerAbi, name: "Announcement" });

// ------------------------------------------------------------------ ranges

export type RangeOptions = {
  /** Blocks per request to start with. Default 2000. */
  chunk?: bigint;
  /** How often one request is tried again after a failure that is not about the range. Default 3. */
  retries?: number;
  /** First pause before trying again; doubles each time. Default 250 ms. */
  backoffMs?: number;
};

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Public nodes cap how many blocks or results one log request may cover, each in its own words. */
function isRangeError(e: unknown): boolean {
  const err = e as { code?: number; status?: number; message?: string; details?: string; shortMessage?: string; cause?: unknown };
  const text = `${err?.shortMessage ?? ""} ${err?.details ?? ""} ${err?.message ?? ""}`.toLowerCase();
  // Being asked to slow down is not about the range; asking for less would not help.
  if (err?.status === 429 || /rate limit|too many requests|request limit/.test(text)) return false;
  if (err?.status === 413) return true;
  if (/block range|range.{0,20}(too|exceed|limit)|limit.{0,24}(range|blocks|logs|results)|too many (results|logs|blocks)|more than [\d,]+ (results|logs|blocks)|response size|too large|query timeout/.test(text)) return true;
  return err?.cause !== undefined && err.cause !== e && isRangeError(err.cause);
}

/**
 * Reads a block range in pieces. `get` fetches one piece. A node that says the piece is too
 * big gets half as much from then on; any other failure is tried again after a pause that
 * doubles, and only then given up on. Used for every history read, because asking a public
 * node for "everything since the start" in one request is the first thing it refuses.
 */
export async function fetchRange<T>(get: (fromBlock: bigint, toBlock: bigint) => Promise<T[]>, range: { fromBlock: bigint; toBlock: bigint } & RangeOptions): Promise<T[]> {
  const out: T[] = [];
  const retries = range.retries ?? 3;
  let size = range.chunk && range.chunk > 0n ? range.chunk : 2000n;
  let failures = 0;
  for (let from = range.fromBlock; from <= range.toBlock; ) {
    const to = from + size - 1n < range.toBlock ? from + size - 1n : range.toBlock;
    try {
      out.push(...(await get(from, to)));
    } catch (e) {
      if (isRangeError(e) && to > from) {
        size = (to - from + 1n) / 2n;
        continue;
      }
      if (failures >= retries) throw e;
      await pause((range.backoffMs ?? 250) * 2 ** failures++);
      continue;
    }
    failures = 0;
    from = to + 1n;
  }
  return out;
}

// -------------------------------------------------------------------- scan

/**
 * @param p.cursor  where an earlier scan stopped. The scan then starts at `cursor.nextBlock`
 *                  (or `fromBlock`, whichever is later) and reports only accounts that are new.
 */
export async function scan(
  client: PublicClient,
  p: { announcer: Address; factory: Address; accountCreationCode: Hex; recipient: RecipientKeys; fromBlock: bigint; toBlock: bigint; chunk?: bigint; cursor?: ScanCursor } & Omit<RangeOptions, "chunk">,
): Promise<ScanResult> {
  // Anyone can publish an announcement again. One account is one payment, however often it is named.
  const counted = new Set<string>(p.cursor?.accounts.map((a) => a.toLowerCase()));
  const start = p.cursor && p.cursor.nextBlock > p.fromBlock ? p.cursor.nextBlock : p.fromBlock;
  const out: ScanResult = { found: [], seen: 0, tagMatches: 0, spoofed: 0, cursor: { nextBlock: start, accounts: [...counted] } };
  if (start > p.toBlock) return out;
  const logs = await fetchRange((fromBlock, toBlock) => client.getLogs({ address: p.announcer, event, fromBlock, toBlock }), { fromBlock: start, toBlock: p.toBlock, chunk: p.chunk, retries: p.retries, backoffMs: p.backoffMs });
  for (const log of logs) {
    out.seen++;
    const { stealthAccount, viewTag, ciphertext, memo } = log.args;
    if (!stealthAccount || !viewTag || !ciphertext) continue;
    // A private note, not a payment (see note.ts).
    if (stealthAccount.toLowerCase() === NOTE_MARKER) continue;
    const ct = hexToBytes(ciphertext);
    if (ct.length !== 1088) continue;
    const key = recoverStealthKey(p.recipient, { ciphertext: ct, viewTag: parseInt(viewTag.slice(2), 16) });
    if (!key) continue;
    out.tagMatches++;
    // The announcement names an account. Trust it only if it is the account our own
    // recovered key controls; anything else is a 1-in-256 tag collision or a spoof.
    if (stealthAddress(p.factory, p.accountCreationCode, key.publicKey).toLowerCase() !== stealthAccount.toLowerCase()) {
      out.spoofed++;
      continue;
    }
    if (counted.has(stealthAccount.toLowerCase())) continue;
    counted.add(stealthAccount.toLowerCase());
    const claimedAmount = memo && key.memoKey ? openMemo(hexToBytes(memo), key.memoKey) : undefined;
    out.found.push({ account: stealthAccount, key, claimedAmount, blockNumber: log.blockNumber!, txHash: log.transactionHash! });
  }
  out.cursor = { nextBlock: p.toBlock + 1n, accounts: [...counted] };
  return out;
}
