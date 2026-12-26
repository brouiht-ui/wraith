// Starts the relayer from environment variables:
//   RPC_URL, CHAIN_ID, RELAYER_KEY (the gas wallet's private key), FACTORY, PORT (default 8787)
// Optional:
//   HOST          interface to listen on. Default: all of them, because a relayer is a public service.
//   CORS_ORIGINS  comma-separated web origins allowed to call it from a browser, or "*".
//                 Default: pages served from this machine only, so set it to the site's origin.
//   TRUST_PROXY   "1" when a proxy in front sets X-Forwarded-For, so limits count real callers.
// The account creation code is read from the compiled contract so addresses match the factory.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createRelayer, parseOrigins } from "./relayer.ts";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
};

const rpcUrl = need("RPC_URL");
const chain = defineChain({ id: Number(need("CHAIN_ID")), name: "chain", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const account = privateKeyToAccount(need("RELAYER_KEY") as Hex);
const artifact = JSON.parse(readFileSync(new URL("../../contracts/out/StealthAccount.sol/StealthAccount.json", import.meta.url), "utf8"));
const allowedOrigins = parseOrigins(process.env.CORS_ORIGINS);

const { server } = createRelayer({
  publicClient: createPublicClient({ chain, transport: http(rpcUrl) }),
  walletClient: createWalletClient({ chain, transport: http(rpcUrl), account }),
  account,
  chain,
  factory: need("FACTORY") as Address,
  accountCreationCode: artifact.bytecode.object as Hex,
  allowedOrigins,
  trustProxy: process.env.TRUST_PROXY === "1",
});

const port = Number(process.env.PORT ?? 8787);
const host = process.env.HOST || undefined;
server.listen(port, host, () => {
  console.log(`relayer ${account.address} listening on ${host ?? "all interfaces"}:${port}`);
  if (!allowedOrigins) console.log("CORS_ORIGINS is not set: only pages served from this machine can call the relayer from a browser.");
});
