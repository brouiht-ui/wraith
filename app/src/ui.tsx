// Small pieces shared by the wallet and agent screens.
import { useState, type ReactNode } from "react";
import { parseUnits } from "viem";
import { Told, USD_DECIMALS, cfg, usd } from "./lib.ts";
import { t } from "./i18n.tsx";

/**
 * A note is text, or a function that makes the text. The function form is read again each time the
 * line is drawn, so the note follows the language switch instead of staying in the old language.
 */
export type Note = ReactNode | (() => ReactNode);
export type Job = { state: "idle" } | { state: "working"; note: Note } | { state: "done"; note: Note } | { state: "failed"; note: Note };
export const dollar = (amount: bigint) => "$" + usd(amount);
export const idle: Job = { state: "idle" };
export const parseUsd = (text: string) => { try { return parseUnits(text.replace(/,/g, ""), USD_DECIMALS); } catch { return undefined; } };

type Thrown = { name?: unknown; code?: unknown; shortMessage?: unknown; message?: unknown; details?: unknown; cause?: unknown; data?: { originalError?: unknown } };
/**
 * Why something failed, in the reader's language. Our own errors carry their English key and are
 * translated here. The common failures of the wallet and of the network arrive as raw English
 * from the libraries, so those are recognised and given a plain sentence. Anything else is shown
 * as it came: a rough message is more use than none.
 */
export const reason = (e: unknown): string => {
  if (e instanceof Told) return t(e.key, ...e.vars);
  // The useful part is often a few layers down: viem wraps the wallet's error, some wallets wrap their own.
  const codes: unknown[] = [];
  let all = "";
  for (let x = e as Thrown | undefined, depth = 0; x && typeof x === "object" && depth < 6; depth++) {
    if (x instanceof Told) return t(x.key, ...x.vars);
    codes.push(x.code);
    all += ` ${String(x.name ?? "")} ${String(x.shortMessage ?? "")} ${String(x.message ?? "")} ${String(x.details ?? "")}`;
    x = (x.cause ?? x.data?.originalError) as Thrown | undefined;
  }
  const has = (...wanted: number[]) => codes.some((c) => wanted.includes(c as number));
  if (has(4001) || /user rejected|user denied|rejected the request|user cancel|request rejected/i.test(all)) return t("You declined the request in your wallet.");
  if (has(-32002) || /already pending|already processing/i.test(all)) return t("Your wallet already has a request waiting. Open the wallet and answer it first.");
  if (/ChainMismatch|does not match the target chain|chain mismatch|ChainNotConfigured/i.test(all)) return t("Your wallet is on another network. Switch it to {0} and try again.", cfg.network);
  if (/insufficient funds|InsufficientFunds|exceeds the balance of the account|gas required exceeds allowance/i.test(all)) return t("Your wallet does not hold enough BNB to pay the network fee.");
  if (/API Key|Failed to fetch FHE encryption key/i.test(all)) return t("Encrypted amounts are not switched on here yet. The site is waiting for its Zama mainnet API key.");
  if (has(429, -32005) || /rate limit|too many requests|status: 429/i.test(all)) return t("The network is limiting requests right now. Wait a moment and try again.");
  if (/HTTP request failed|HttpRequestError|Failed to fetch|NetworkError|Load failed|took too long|timed out|TimeoutError/i.test(all)) return t("The network did not answer. Check your connection and try again.");
  if (/nonce too low|replacement transaction underpriced|already known/i.test(all)) return t("Your wallet has another transaction waiting. Let it finish, then try again.");
  const x = e as Thrown | undefined;
  return (typeof x?.shortMessage === "string" && x.shortMessage) || (typeof x?.message === "string" && x.message) || t("Something went wrong.");
};

/** A black bar over something the chain cannot see. The owner can lift the ones that are theirs. */
export function Redacted({ reveal, width = 9 }: { reveal?: ReactNode; width?: number }) {
  const [lifted, setLifted] = useState(false);
  if (reveal === undefined) return <span className="bar" style={{ width: `${width}ch` }} aria-label={t("redacted in this view")} />;
  return lifted ? (
    <button className="lifted" onClick={() => setLifted(false)} title={t("Cover again")}>{reveal}</button>
  ) : (
    <button className="bar liftable" title={t("Reveal value")} style={{ width: `${width}ch` }} onClick={() => setLifted(true)} aria-label={t("Reveal hidden value")} />
  );
}

export function Status({ job }: { job: Job }) {
  if (job.state === "idle") return null;
  return <p className={`status ${job.state}`} role={job.state === "failed" ? "alert" : "status"}>{typeof job.note === "function" ? job.note() : job.note}</p>;
}
