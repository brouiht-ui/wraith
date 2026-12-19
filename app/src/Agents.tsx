import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { live, onWallet, walletState } from "./lib.ts";
import { AGENT_GAS, agentsAvailable, changeLimit, createAgent, fundAgent, loadAgents, pauseAgent, payAsAgent, payees, toolServerConfig, withdrawAgent, type Agent } from "./agents.ts";
import { OUTPUTS, bnb, cfg, short, usd, type Money } from "./lib.ts";
import { Redacted, Status, idle, parseUsd, reason, type Job } from "./ui.tsx";

type Data = Awaited<ReturnType<typeof loadAgents>>;
const when = (time: bigint) => new Date(Number(time) * 1000).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export default function Agents({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [data, setData] = useState<Data>();
  const [error, setError] = useState<string>();

  const wallet = useSyncExternalStore(onWallet, walletState);
  const refresh = useCallback(async () => {
    if (!agentsAvailable) return;
    try { setData(await loadAgents()); setError(undefined); }
    catch (e) { setError(live && /Zama/.test(reason(e)) ? reason(e) : "Could not read agent wallets from the chain. This page will try again."); }
  }, [wallet]);
  useEffect(() => { refresh(); const t = setInterval(refresh, live ? 20000 : 5000); return () => clearInterval(t); }, [refresh]);
  const changed = useCallback(() => { refresh(); onDone(); }, [refresh, onDone]);
  const all = useMemo(() => [...(data?.mine ?? []), ...(data?.examples ?? [])], [data]);

  return (
    <>
      <div className="chapter" id="agent-desk"><h2>Agents</h2><a href="#agents">How it works ↓</a></div>
      {!agentsAvailable ? (
        <p className="status failed" role="alert">The local chain that is running was started before agent wallets existed. Restart it with "npm run demo:chain" and reload this page.</p>
      ) : (
        <section className="grid" aria-label="Agent wallets">
          <div className="col"><NewAgent money={money} onDone={changed} /></div>
          <div className="col wide">
            <div className="panel" id="my-agents">
              <div className="head"><h2>Your agents</h2><span className="total">{data ? `${data.mine.length} open` : ""}</span></div>
              {error && <p className="status failed" role="alert">{error}</p>}
              {!data ? !error && <p className="quiet">Reading agent wallets…</p>
                : data.locked ? <p className="quiet"><strong>{wallet.connected ? "Your agents' amounts are encrypted." : "Connect your wallet first."}</strong> {wallet.connected ? "Use Sign to read under Your dollars, and your agents will appear here." : "Then sign the read permit under Your dollars to see your agents."}</p>
                : data.mine.length === 0 ? <p className="quiet"><strong>You have no agents yet.</strong> An agent wallet is a budget of private dollars an AI agent can spend, up to a daily limit only you and the agent can read. Create one on the left.</p>
                : <ol className="payments">{data.mine.map((a) => <AgentRow key={a.id.toString()} a={a} all={all} money={money} onDone={changed} />)}</ol>}
            </div>
            {data && data.examples.length > 0 && (
              <div className="panel" id="example-agents">
                <div className="head"><h2>Example agents</h2><span className="total">seeded by the demo</span></div>
                <ol className="payments">{data.examples.map((a) => <AgentRow key={a.id.toString()} a={a} all={all} money={money} onDone={changed} />)}</ol>
                <p className="foot">These belong to the demo contact Mara. You can read them because the local test node shows every amount, and the demo ships their keys. On a real network only Mara and each agent could.</p>
              </div>
            )}
          </div>
        </section>
      )}
    </>
  );
}

function NewAgent({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [name, setName] = useState("Booking agent");
  const [funds, setFunds] = useState("300");
  const [limit, setLimit] = useState("50");
  const [reviewing, setReviewing] = useState(false);
  const [job, setJob] = useState<Job>(idle);
  const f = useMemo(() => parseUsd(funds), [funds]);
  const l = useMemo(() => parseUsd(limit), [limit]);
  const problem = name.trim() === "" ? "Give the agent a name." : !f || f <= 0n ? "Enter starting funds." : !l || l <= 0n ? "Enter a daily limit."
    : money?.privateUsd !== undefined && f > money.privateUsd ? (money.privateUsd === 0n ? "Make some dollars private first, under Your dollars." : `You have $${usd(money.privateUsd)} private.`)
    : money && money.gas < AGENT_GAS ? "Your wallet does not hold enough BNB to give the agent fee money." : undefined;
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => { set(e.target.value); setReviewing(false); };

  const go = async () => {
    setReviewing(false);
    setJob({ state: "working", note: "Creating the agent's keys…" });
    try {
      await createAgent({ name: name.trim(), funds: f!, dailyLimit: l! }, (note) => setJob({ state: "working", note }));
      setJob({ state: "done", note: `${name.trim()} can now spend up to $${usd(l!)} a day from $${usd(f!)}.` });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel" id="new-agent">
      <div className="head"><h2>New agent</h2></div>
      <label htmlFor="agent-name">Name</label>
      <input id="agent-name" value={name} maxLength={40} onChange={edit(setName)} />
      <label htmlFor="agent-funds">Starting funds (private dollars)</label>
      <input id="agent-funds" inputMode="decimal" value={funds} onChange={edit(setFunds)} />
      <label htmlFor="agent-limit">Daily limit (private dollars)</label>
      <input id="agent-limit" inputMode="decimal" value={limit} onChange={edit(setLimit)} />
      {!reviewing ? (
        <button className="primary" disabled={!!problem || !money || job.state === "working"} onClick={() => { setJob(idle); setReviewing(true); }}>Review agent</button>
      ) : (
        <div className="review">
          <dl className="facts">
            <div><dt>You fund</dt><dd>${usd(f!)} from your private dollars</dd></div>
            <div><dt>It can spend</dt><dd>up to ${usd(l!)} in any one day</dd></div>
            <div><dt>Over the limit</dt><dd>the payment goes through as zeros, so nobody watching can tell</dd></div>
            <div><dt>Chain shows</dt><dd>your wallet opened an allowance for a new address, funds <Redacted width={5} />, limit <Redacted width={5} /></dd></div>
            <div><dt>Fee money</dt><dd>{bnb(AGENT_GAS)} BNB from your wallet to the agent, in public</dd></div>
          </dl>
          <p className="explain">The agent's keys are created in this browser and stay here. You can pause it or take the money back at any time.</p>
          <div className="row"><button className="primary" onClick={go}>Create {name.trim()}</button><button onClick={() => setReviewing(false)}>Back</button></div>
        </div>
      )}
      {problem && <p className="hint">{problem}</p>}
      <Status job={job} />
    </div>
  );
}

type Mode = "closed" | "fund" | "limit" | "withdraw" | "pay";

function AgentRow({ a, all, money, onDone }: { a: Agent; all: Agent[]; money?: Money; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("closed");
  const [amount, setAmount] = useState("");
  const [purpose, setPurpose] = useState("Market data, 40 calls");
  const targets = useMemo(() => payees(a, all), [a, all]);
  const [to, setTo] = useState("");
  const [job, setJob] = useState<Job>(idle);
  const [asPublic, setAsPublic] = useState(false);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const target = targets.find((t) => t.address === to) ?? targets[0];
  const busy = job.state === "working";

  const start = (m: Mode, preset: string) => { setMode(m); setAmount(preset); setJob(idle); };
  const run = async (note: string, work: () => Promise<string>) => {
    setJob({ state: "working", note });
    try { const done = await work(); setJob({ state: "done", note: done }); setMode("closed"); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  const problem = mode === "withdraw" ? undefined
    : !parsed || parsed <= 0n ? "Enter an amount."
    : mode === "fund" && money?.privateUsd !== undefined && parsed > money.privateUsd ? `You have $${usd(money.privateUsd)} private.`
    : mode === "pay" && !target ? "There is nobody to pay yet."
    : mode === "pay" && purpose.trim() === "" ? "Say what the payment is for."
    : undefined;

  const confirm = () => {
    if (mode === "fund") return run("Adding funds…", async () => { await fundAgent(a.id, parsed!); return `Added $${usd(parsed!)} to ${a.name}.`; });
    if (mode === "limit") return run("Changing the daily limit…", async () => { await changeLimit(a.id, parsed!); return `${a.name} can now spend up to $${usd(parsed!)} a day.`; });
    if (mode === "withdraw") return run("Taking the money back…", async () => { await withdrawAgent(a.id); return `Everything ${a.name} held is back in your private dollars.`; });
    return run(`${a.name} is paying ${target!.name}…`, async () => {
      const r = await payAsAgent(a, target!, parsed!, purpose.trim());
      return r.blocked ? `Blocked. ${a.name} asked to send $${usd(parsed!)}, which is over its daily limit or balance. The transaction went through and moved nothing.`
        : `${a.name} paid ${target!.name} $${usd(parsed!)}. It went out as ${OUTPUTS} outputs; one carries the payment.`;
    });
  };
  const togglePause = () => run(a.paused ? "Resuming…" : "Pausing…", async () => { await pauseAgent(a.id, !a.paused); return a.paused ? `${a.name} can pay again.` : `${a.name} is paused. It cannot pay until you resume it.`; });
  const download = () => {
    const text = toolServerConfig(a, all);
    if (!text) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.download = "agent.local.json";
    link.click();
    URL.revokeObjectURL(link.href);
  };

  return (
    <li className="payment agent">
      <div className="line">
        <span className="agentName">{a.name}</span>
        <span className="meta">{a.paused ? <span className="stamp">paused</span> : "active"} · spent ${usd(a.spentToday)} of ${usd(a.dailyLimit)} today · {a.activity.length} {a.activity.length === 1 ? "payment" : "payments"}</span>
        <span className="acts"><button aria-expanded={open} onClick={() => { setOpen(!open); setMode("closed"); }}>{open ? "Close" : "Open"}</button></span>
      </div>
      {open && (
        <div className="review">
          <dl className="facts">
            <div><dt>Balance</dt><dd>${usd(a.balance)} <small>private dollars left</small></dd></div>
            <div><dt>Daily limit</dt><dd>${usd(a.dailyLimit)}</dd></div>
            <div><dt>Spent today</dt><dd>${usd(a.spentToday)} of ${usd(a.dailyLimit)} <small>${usd(a.leftToday)} is the most it can pay right now</small></dd></div>
            <div><dt>Fee money</dt><dd>{bnb(a.gas)} BNB <small>the agent pays its own network fees and stipends</small></dd></div>
            <div><dt>Owner</dt><dd>{a.ownerName}</dd></div>
            <div><dt>Signs with</dt><dd>{short(a.agent)} <small>public</small></dd></div>
          </dl>

          {mode === "closed" && (
            <div className="row">
              {a.mine && <><button disabled={busy} onClick={() => start("fund", "100")}>Add funds</button>
                <button disabled={busy} onClick={() => start("limit", "")}>Change limit</button>
                <button disabled={busy} onClick={togglePause}>{a.paused ? "Resume" : "Pause"}</button>
                <button disabled={busy} onClick={() => start("withdraw", "")}>Take money back</button></>}
              {a.hasKeys && <><button disabled={busy || a.paused} onClick={() => start("pay", "12.50")}>Test payment</button>
                {!live && <button onClick={download}>Download agent config</button>}</>}
            </div>
          )}
          {a.hasKeys && mode === "closed" && !live && <p className="hint">The config file lets the agent tool server use this wallet. It contains the agent's keys, so treat it like a password.</p>}

          {mode !== "closed" && (
            <div className="review">
              {mode === "pay" && <>
                <p className="explain">This makes one payment with the agent's own key, exactly as the agent would through its tools.</p>
                <label htmlFor={`pay-to-${a.id}`}>Pay</label>
                <select id={`pay-to-${a.id}`} value={target?.address ?? ""} onChange={(e) => setTo(e.target.value)}>
                  {targets.map((t) => <option key={t.address} value={t.address}>{t.name}</option>)}
                </select>
                <label htmlFor={`pay-for-${a.id}`}>For</label>
                <input id={`pay-for-${a.id}`} value={purpose} maxLength={80} onChange={(e) => setPurpose(e.target.value)} />
              </>}
              {mode !== "withdraw" && <>
                <label htmlFor={`amt-${a.id}`}>{mode === "limit" ? "New daily limit" : "Amount"} (private dollars)</label>
                <input id={`amt-${a.id}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </>}
              {mode === "pay" && parsed !== undefined && parsed > a.leftToday && <p className="hint">That is more than the ${usd(a.leftToday)} this agent can pay right now. You can still send it to see a blocked payment: it will move nothing, and still cost the agent its fees.</p>}
              {mode === "withdraw" && <p className="explain">All ${usd(a.balance)} goes back to your private dollars. The agent keeps its address and its fee money, and can be funded again later.</p>}
              {mode === "limit" && <p className="explain">The new limit is encrypted. The chain shows only that the limit changed.</p>}
              {problem && amount !== "" && <p className="hint">{problem}</p>}
              <div className="row">
                <button className="primary" disabled={!!problem || busy} onClick={confirm}>
                  {mode === "fund" ? "Add" : mode === "limit" ? "Set limit to" : mode === "withdraw" ? `Take back $${usd(a.balance)}` : "Pay"} {mode !== "withdraw" && parsed && !problem ? `$${usd(parsed)}` : ""}
                </button>
                <button disabled={busy} onClick={() => setMode("closed")}>Cancel</button>
              </div>
            </div>
          )}
          <Status job={job} />

          <div className="agentLog">
            <div className="viewSwitch" role="group" aria-label="View payments as">
              <button aria-pressed={!asPublic} onClick={() => setAsPublic(false)}>What the owner sees</button>
              <button aria-pressed={asPublic} onClick={() => setAsPublic(true)}>What the chain shows</button>
            </div>
            {a.activity.length === 0 ? <p className="quiet"><strong>No payments yet.</strong> {a.hasKeys ? "Use Test payment to make one." : "They appear here when the agent pays."}</p> : (
              <div className="tableWrap" tabIndex={0} role="region" aria-label={`${a.name} payments`}><table className="record">
                <thead><tr><th>When</th><th>Paid to</th><th>For</th><th>Amount</th><th>Result</th></tr></thead>
                <tbody>
                  {a.activity.map((p) => (
                    <tr key={p.txHash}>
                      <td>{when(p.time)}</td>
                      <td>{asPublic ? <Redacted width={8} /> : p.note?.to ?? "not recorded"}</td>
                      <td>{asPublic ? <Redacted width={12} /> : p.note?.purpose ?? "not recorded"}</td>
                      <td>{asPublic ? <Redacted width={6} /> : `$${usd(p.requested)}`}</td>
                      <td>{asPublic ? <Redacted width={7} /> : p.blocked ? <span className="stamp">blocked</span> : "sent"}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
            <p className="foot">{asPublic
              ? `An outsider sees the agent's address paying ${OUTPUTS} fresh accounts at these times. Not the amount, not who was paid, not whether the limit stopped it.`
              : "Amounts come from the chain and cannot be faked by the agent. Names and reasons are the agent's own notes, sealed so only its owner can read them. A blocked payment moved nothing."}</p>
          </div>
        </div>
      )}
      {!open && <Status job={job} />}
    </li>
  );
}
