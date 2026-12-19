// Starts the relayer from environment variables:
//   RPC_URL, CHAIN_ID, RELAYER_KEY (the gas wallet's private key), FACTORY, PORT (default 8787)
// The account creation code is read from the compiled contract so addresses match the factory.
import { readFileSync } from "node:fs";
import { createPublicClient, createWalletClient, defineChain, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createRelayer } from "./relayer.ts";

const need = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`missing environment variable ${name}`);
  return v;
};

const rpcUrl = need("RPC_URL");
const chain = defineChain({ id: Number(need("CHAIN_ID")), name: "chain", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } } });
const account = privateKeyToAccount(need("RELAYER_KEY") as Hex);
const artifact = JSON.parse(readFileSync(new URL("../../contracts/out/StealthAccount.sol/StealthAccount.json", import.meta.url), "utf8"));

const { server } = createRelayer({
  publicClient: createPublicClient({ chain, transport: http(rpcUrl) }),
  walletClient: createWalletClient({ chain, transport: http(rpcUrl), account }),
  account,
  chain,
  factory: need("FACTORY") as Address,
  accountCreationCode: artifact.bytecode.object as Hex,
});

const port = Number(process.env.PORT ?? 8787);
server.listen(port, () => console.log(`relayer ${account.address} listening on :${port}`));
