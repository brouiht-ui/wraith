// Write a wallet config for one of the agents the local demo seeds.
//
//   node agent/scripts/make-config.ts "<agent name>" [deployment.json] [out.json]
//
// Defaults: app/src/deployment.local.json in, agent/agent.local.json out. The file written
// holds the agent's keys. Keep it out of git.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Deployment = {
  rpcUrl: string; chainId: number; announcer: string; factory: string; registry: string; accountCreationCode: string;
  privateUsd: string; startBlock?: number; allowance?: string;
  contacts?: { name: string; address: string }[];
  agents?: { name: string; id: string; address: string; key: string; seedHex: string; noteKey?: string; owner?: string }[];
};

const [name, inArg, outArg] = process.argv.slice(2);
const inPath = inArg ?? fileURLToPath(new URL("../../app/src/deployment.local.json", import.meta.url));
const outPath = outArg ?? fileURLToPath(new URL("../agent.local.json", import.meta.url));

const fail = (message: string): never => { console.error(message); process.exit(1); };

let d: Deployment;
try { d = JSON.parse(readFileSync(inPath, "utf8")); } catch { d = fail(`Could not read a deployment file at ${inPath}. Start the local demo first: npm run demo:chain`); }
if (!d.allowance || !d.agents?.length) fail(`The deployment file at ${inPath} has no agents in it. Restart the local demo so it writes them.`);
const agents = d.agents!;
const known = agents.map((a) => `"${a.name}"`).join(", ");
if (!name) fail(`Usage: node agent/scripts/make-config.ts "<agent name>" [deployment.json] [out.json]\nAgents in ${inPath}: ${known}`);
const agent = agents.find((a) => a.name.toLowerCase() === name!.toLowerCase()) ?? fail(`No agent called "${name}". Agents in ${inPath}: ${known}`);

// Everyone this agent can pay by name: the demo's contacts and the other agents.
const names: Record<string, string> = {};
for (const c of d.contacts ?? []) names[c.name] = c.address;
for (const a of agents) if (a !== agent) names[a.name] = a.address;

const config = {
  rpcUrl: d.rpcUrl, chainId: d.chainId,
  allowance: d.allowance, allowanceId: agent.id,
  agentKey: agent.key, seedHex: agent.seedHex, noteKey: agent.noteKey,
  factory: d.factory, accountCreationCode: d.accountCreationCode, announcer: d.announcer, registry: d.registry,
  token: d.privateUsd, startBlock: d.startBlock ?? 0, names,
};
writeFileSync(outPath, JSON.stringify(config, null, 2) + "\n");
// Names only. The keys stay in the file.
console.log(`Wrote the wallet config for "${agent.name}" to ${outPath}. It can pay: ${Object.keys(names).join(", ") || "nobody by name yet"}.`);
