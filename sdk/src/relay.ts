// Hand a signed action to the relayer. The fee is part of what is signed, so if the relayer
// says it is too low the action is signed again at the fee it asked for, capped by `maxFee`.
import type { Hex } from "viem";
import { toWire, type SignedExecute } from "./account.ts";

export async function suggestedFee(relayerUrl: string): Promise<bigint> {
  const r = await fetch(relayerUrl + "/info");
  if (!r.ok) throw new Error("The relayer is not reachable.");
  return BigInt(((await r.json()) as { suggestedFee: string }).suggestedFee);
}

export async function relay(relayerUrl: string, sign: (fee: bigint) => SignedExecute, opts: { fee: bigint; maxFee: bigint }): Promise<{ txHash: Hex; fee: bigint }> {
  let fee = opts.fee;
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(relayerUrl + "/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(toWire(sign(fee))) });
    const body = (await r.json()) as { txHash?: Hex; error?: string; required?: string };
    if (r.ok && body.txHash) return { txHash: body.txHash, fee };
    if (r.status === 402 && body.required && attempt === 0) {
      const asked = (BigInt(body.required) * 105n) / 100n; // gas price can drift between quote and retry
      if (asked > opts.maxFee) throw new Error("The relayer's fee is more than this account can pay.");
      fee = asked;
      continue;
    }
    throw new Error(body.error ?? "The relayer refused the request.");
  }
}
