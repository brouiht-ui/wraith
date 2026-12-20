// Finds a recipient's payments by reading announcements. All matching happens locally:
// the only thing the RPC node sees is a request for every announcement in a block range,
// which is the same request for every user.
import { getAbiItem, hexToBytes, type Address, type Hex, type PublicClient } from "viem";
import { announcerAbi, stealthAddress } from "./account.ts";
import { openMemo, recoverStealthKey, type RecipientKeys, type StealthKey } from "./stealth.ts";

export type Found = {
  account: Address;
  key: StealthKey;
  /** Amount the sender claims to have paid, if a readable memo was attached. Unverified. */
  claimedAmount?: bigint;
  blockNumber: bigint;
  txHash: Hex;
};

export type ScanResult = { found: Found[]; seen: number; tagMatches: number; spoofed: number };

const event = getAbiItem({ abi: announcerAbi, name: "Announcement" });

export async function scan(
  client: PublicClient,
  p: { announcer: Address; factory: Address; accountCreationCode: Hex; recipient: RecipientKeys; fromBlock: bigint; toBlock: bigint; chunk?: bigint },
): Promise<ScanResult> {
  const out: ScanResult = { found: [], seen: 0, tagMatches: 0, spoofed: 0 };
  const chunk = p.chunk ?? 2000n;
  // Anyone can publish an announcement again. One account is one payment, however often it is named.
  const counted = new Set<string>();
  for (let from = p.fromBlock; from <= p.toBlock; from += chunk) {
    const to = from + chunk - 1n < p.toBlock ? from + chunk - 1n : p.toBlock;
    const logs = await client.getLogs({ address: p.announcer, event, fromBlock: from, toBlock: to });
    for (const log of logs) {
      out.seen++;
      const { stealthAccount, viewTag, ciphertext, memo } = log.args;
      if (!stealthAccount || !viewTag || !ciphertext) continue;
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
  }
  return out;
}
