// Small pieces shared by the wallet and agent screens.
import { useState, type ReactNode } from "react";
import { parseUnits } from "viem";
import { USD_DECIMALS, usd } from "./lib.ts";
import { t } from "./i18n.tsx";

export type Job = { state: "idle" } | { state: "working"; note: string } | { state: "done"; note: ReactNode } | { state: "failed"; note: string };
export const dollar = (amount: bigint) => "$" + usd(amount);
export const idle: Job = { state: "idle" };
export const parseUsd = (text: string) => { try { return parseUnits(text.replace(/,/g, ""), USD_DECIMALS); } catch { return undefined; } };
export const reason = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? t("Something went wrong.");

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
  return <p className={`status ${job.state}`} role={job.state === "failed" ? "alert" : "status"}>{job.note}</p>;
}
