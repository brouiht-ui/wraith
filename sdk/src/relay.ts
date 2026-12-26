// Hand a signed action to the relayer. The fee is part of what is signed, so if the relayer
// says it is too low the action is signed again at the fee it asked for, capped by `maxFee`.
//
// The relayer is someone else's server. It can be down, slow, or sitting behind a proxy that
// answers with an error page, and each of those has to come back as a sentence a person can
// act on rather than as a parsing error.
import type { Hex } from "viem";
import { toWire, type SignedExecute } from "./account.ts";

export type RelayErrorKind =
  /** No answer at all: the connection could not be made, or broke. */
  | "unreachable"
  /** The request went out and no answer came back in time. The action may still go through. */
  | "timeout"
  /** The relayer answered and said no. */
  | "refused"
  /** The relayer wants a larger fee than the account can pay. */
  | "fee";

export class RelayError extends Error {
  kind: RelayErrorKind;
  /** HTTP status, when the relayer answered. */
  status?: number;
  /** Seconds the relayer asked the caller to wait, when it said. */
  retryAfter?: number;
  constructor(kind: RelayErrorKind, message: string, extra: { status?: number; retryAfter?: number } = {}) {
    super(message);
    this.name = "RelayError";
    this.kind = kind;
    this.status = extra.status;
    this.retryAfter = extra.retryAfter;
  }
}

export type RelayOptions = {
  /** How long to wait for the relayer's answer. Default 30 seconds. */
  timeoutMs?: number;
  /** Pause before the one retry after a failed connection. Default 500 ms. */
  retryDelayMs?: number;
  /** Stand-in for the global fetch, for tests. */
  fetch?: typeof fetch;
};

type Answer = { status: number; ok: boolean; body: { txHash?: Hex; error?: string; required?: string; retryAfter?: number; suggestedFee?: string } | undefined };

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One request, with one more try if the connection itself failed. A timeout is not retried:
 * by then the relayer may have the action and be working on it, and sending it again blind is
 * how an account ends up paying twice or a relayer ends up paying for a revert. The retry
 * sends the very same bytes, which a relayer recognises and answers the same way.
 */
async function ask(url: string, init: RequestInit | undefined, opts: RelayOptions): Promise<Answer> {
  const doFetch = opts.fetch ?? fetch;
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    try {
      r = await doFetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000) });
    } catch (e) {
      const name = (e as Error)?.name;
      if (name === "TimeoutError" || name === "AbortError") throw new RelayError("timeout", "The relayer did not answer in time. If an action was sent it may still go through; check before trying again.");
      if (attempt === 0) {
        await pause(opts.retryDelayMs ?? 500);
        continue;
      }
      throw new RelayError("unreachable", "The relayer is not reachable. Nothing was sent.");
    }
    const text = await r.text().catch(() => "");
    let body: Answer["body"];
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === "object") body = parsed as Answer["body"];
    } catch { /* an error page from a proxy, or nothing at all */ }
    return { status: r.status, ok: r.ok, body };
  }
}

const refused = (a: Answer) => new RelayError("refused", a.body?.error ? `The relayer refused the request: ${a.body.error}` : `The relayer refused the request or is not working (HTTP ${a.status}).`, { status: a.status, retryAfter: a.body?.retryAfter });

export async function suggestedFee(relayerUrl: string, opts: RelayOptions = {}): Promise<bigint> {
  const a = await ask(relayerUrl + "/info", undefined, opts);
  if (!a.ok || !a.body?.suggestedFee || !/^\d+$/.test(a.body.suggestedFee)) throw new RelayError(a.ok ? "refused" : "unreachable", "The relayer is not reachable.", { status: a.status });
  return BigInt(a.body.suggestedFee);
}

export async function relay(relayerUrl: string, sign: (fee: bigint) => SignedExecute, opts: { fee: bigint; maxFee: bigint } & RelayOptions): Promise<{ txHash: Hex; fee: bigint }> {
  let fee = opts.fee;
  for (let attempt = 0; ; attempt++) {
    // Signed once per fee. A retry inside `ask` must carry the same signature, not a fresh one.
    const body = JSON.stringify(toWire(sign(fee)));
    const a = await ask(relayerUrl + "/relay", { method: "POST", headers: { "content-type": "application/json" }, body }, opts);
    if (a.ok && a.body?.txHash) return { txHash: a.body.txHash, fee };
    if (a.status === 402 && a.body?.required && /^\d+$/.test(a.body.required) && attempt === 0) {
      const asked = (BigInt(a.body.required) * 105n) / 100n; // gas price can drift between quote and retry
      if (asked > opts.maxFee) throw new RelayError("fee", "The relayer's fee is more than this account can pay.", { status: 402 });
      fee = asked;
      continue;
    }
    throw refused(a);
  }
}
