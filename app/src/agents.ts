// Agent wallets: budgets an owner gives an AI agent, read from and written to the
// AgentAllowance contract. The owner here is the main wallet. For agents created in this
// browser the agent's own keys are kept in localStorage too, so the page can stand in for the
// agent ("test payment") and hand its config to the tool server.
import { createWalletClient, hexToBytes, parseEther, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { registryAbi } from "../../sdk/src/account.ts";
import { agentPay, allowanceActivity, createAllowance, fundAllowance, listAllowances, newNoteKey, readAllowance, setDailyLimit, setPaused, withdrawAllowance, type AllowancePayment, type AllowanceState } from "../../sdk/src/agent.ts";
import { generateRecipient, usableMetaAddress } from "../../sdk/src/stealth.ts";
import { t } from "./i18n.tsx";
import { OUTPUTS, cfg, chain, directory, encrypt, live, lookupMeta, mined, publicClient, read, rpc, stipendPerOutput, walletAddress, walletClient, walletState } from "./lib.ts";

type Keys = { name: string; key: Hex; seedHex: Hex; noteKey: Hex };
type Seeded = Keys & { id: string; address: Address; owner: string };
const extra = cfg as typeof cfg & { allowance?: Address; agents?: Seeded[] };

/** False when the running chain predates agent wallets (restart the demo chain). */
export const agentsAvailable = !!extra.allowance;
const allowance = extra.allowance as Address;
const DAY = 86_400n;
/** BNB handed to a new agent so it can pay network fees and stipends. */
export const AGENT_GAS = parseEther(live ? "0.001" : "0.5");

// Keys of agents created here, by agent address. Tied to this deployment so a restarted chain starts clean.
const STORE = `wraith.agents.v1.${allowance}`;
const loadStore = (): Record<string, Keys> => JSON.parse(localStorage.getItem(STORE) ?? "{}");
const saveKeys = (address: Address, k: Keys) => localStorage.setItem(STORE, JSON.stringify({ ...loadStore(), [address.toLowerCase()]: k }));

export type Agent = AllowanceState & {
  name: string;
  /** Owned by the main wallet, so owner actions are available. */
  mine: boolean;
  ownerName: string;
  /** This browser holds the agent's keys. */
  hasKeys: boolean;
  spentToday: bigint;
  /** The most one payment can be right now. */
  leftToday: bigint;
  /** BNB the agent holds for fees. */
  gas: bigint;
  activity: AllowancePayment[];
};

const keysOf = (agent: Address): Keys | undefined =>
  loadStore()[agent.toLowerCase()] ?? extra.agents?.find((a) => a.address.toLowerCase() === agent.toLowerCase());

async function view(id: bigint, ownerName: string): Promise<Agent> {
  const state = await readAllowance(publicClient, { allowance, id, read });
  const keys = keysOf(state.agent);
  const [activity, gas, block] = await Promise.all([
    allowanceActivity(publicClient, { allowance, id, read, noteKey: keys?.noteKey, fromBlock: BigInt(cfg.startBlock) }),
    publicClient.getBalance({ address: state.agent }),
    publicClient.getBlock(),
  ]);
  // The contract only resets "spent" on the next payment; a day with none still shows yesterday's.
  const spentToday = block.timestamp >= state.periodStart + DAY ? 0n : state.spent;
  const room = state.dailyLimit > spentToday ? state.dailyLimit - spentToday : 0n;
  const mine = state.owner.toLowerCase() === walletAddress.toLowerCase();
  return { ...state, name: keys?.name ?? t("Agent {0}", id.toString()), mine, ownerName: mine ? t("you") : ownerName, hasKeys: !!keys, spentToday, leftToday: room < state.balance ? room : state.balance, gas, activity };
}

/** Agents the main wallet owns, then the examples the demo chain seeded. */
export async function loadAgents(): Promise<{ mine: Agent[]; examples: Agent[]; locked?: boolean }> {
  // On a public network the amounts can only be read after the wallet signs its read permit.
  if (live && !walletState().unlocked) return { mine: [], examples: [], locked: true };
  const owned = await listAllowances(publicClient, { allowance, owner: walletAddress, fromBlock: BigInt(cfg.startBlock) });
  const [mine, examples] = await Promise.all([
    Promise.all(owned.map((a) => view(a.id, t("you")))),
    Promise.all((extra.agents ?? []).map((a) => view(BigInt(a.id), a.owner))),
  ]);
  return { mine: mine.reverse(), examples };
}

/**
 * Open an allowance for a brand-new agent. Its signing key, receiving seed and note key are
 * made here and stay in this browser. Funding moves private dollars out of the main wallet;
 * the amount is encrypted, but the fact that this wallet opened an allowance is public.
 */
export async function createAgent(input: { name: string; funds: bigint; dailyLimit: bigint }, step: (note: string) => void) {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  const seedHex = toHex(crypto.getRandomValues(new Uint8Array(32)));
  saveKeys(account.address, { name: input.name, key, seedHex, noteKey: newNoteKey() });

  step(t("Opening the allowance and funding it…"));
  const { id } = await createAllowance(walletClient, publicClient, { allowance, token: cfg.privateUsd, encrypt, agent: account.address, funds: input.funds, dailyLimit: input.dailyLimit, gas: AGENT_GAS });

  // So other agents and people can pay it by address.
  step(t("Publishing the agent's receiving key…"));
  const meta = generateRecipient(hexToBytes(seedHex)).metaAddress;
  await mined(await agentWallet(key).writeContract({ address: cfg.registry, abi: registryAbi, functionName: "register", args: [toHex(meta)] }));
  return id;
}

const agentWallet = (key: Hex) => createWalletClient({ chain, transport: rpc, account: privateKeyToAccount(key) });

export const fundAgent = (id: bigint, amount: bigint) => fundAllowance(walletClient, publicClient, { allowance, token: cfg.privateUsd, encrypt, id, amount });
export const changeLimit = (id: bigint, dailyLimit: bigint) => setDailyLimit(walletClient, publicClient, { allowance, encrypt, id, dailyLimit });
export const pauseAgent = (id: bigint, paused: boolean) => setPaused(walletClient, publicClient, { allowance, id, paused });
export const withdrawAgent = (id: bigint) => withdrawAllowance(walletClient, publicClient, { allowance, id });

/** Who an agent can pay by name: the demo contacts and every other agent with a published key. */
export function payees(self: Agent, all: Agent[]): { name: string; address: Address }[] {
  const others = all.filter((a) => a.agent.toLowerCase() !== self.agent.toLowerCase() && a.hasKeys).map((a) => ({ name: a.name, address: a.agent }));
  return [...others, ...cfg.contacts, ...(live ? [{ name: t("Your wallet"), address: walletAddress }] : [])];
}

/**
 * Stand in for the agent and make one payment with its key: one real output and three decoys.
 * A payment over the daily limit or the balance goes through as zeros; `blocked` says so.
 */
export async function payAsAgent(agent: Agent, to: { name: string; address: Address }, amount: bigint, purpose: string) {
  const keys = keysOf(agent.agent);
  if (!keys) throw new Error(t("This browser does not hold that agent's key."));
  const dir = await directory();
  const recipient = await lookupMeta(to.address, dir);
  const others = [...dir].filter(([owner]) => owner !== to.address.toLowerCase()).map(([, m]) => m).filter(usableMetaAddress);
  if (others.length === 0) { if (!live) throw new Error(t("There is nobody else registered to act as cover yet.")); others.push(recipient); }
  const decoys = Array.from({ length: OUTPUTS - 1 }, () => others[crypto.getRandomValues(new Uint32Array(1))[0]! % others.length]!);
  const stipendEach = await stipendPerOutput();
  if (agent.gas < stipendEach * BigInt(OUTPUTS)) throw new Error(t("The agent does not hold enough BNB for the four stipends."));
  return agentPay(agentWallet(keys.key), publicClient, {
    allowance, id: agent.id, encrypt, read, factory: cfg.factory, accountCreationCode: cfg.accountCreationCode,
    recipient, amount, decoys, stipendEach, noteKey: keys.noteKey, note: { to: to.name, purpose },
  });
}

/** The file the agent tool server reads (see agent/README.md). It contains the agent's keys. */
export function toolServerConfig(agent: Agent, all: Agent[]): string | undefined {
  const keys = keysOf(agent.agent);
  if (!keys) return undefined;
  return JSON.stringify({
    rpcUrl: cfg.rpcUrl, chainId: cfg.chainId, allowance, allowanceId: agent.id.toString(),
    agentKey: keys.key, seedHex: keys.seedHex, noteKey: keys.noteKey,
    factory: cfg.factory, accountCreationCode: cfg.accountCreationCode, announcer: cfg.announcer, registry: cfg.registry,
    token: cfg.privateUsd, startBlock: cfg.startBlock,
    names: Object.fromEntries(payees(agent, all).map((p) => [p.name, p.address])),
  }, null, 2);
}
