import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { live, onWallet, walletState } from "./lib.ts";
import { AGENT_GAS, agentsAvailable, changeLimit, createAgent, fundAgent, loadAgents, pauseAgent, payAsAgent, payees, toolServerConfig, withdrawAgent, type Agent } from "./agents.ts";
import { OUTPUTS, bnb, cfg, short, usd, type Money } from "./lib.ts";
import { Redacted, Status, idle, parseUsd, reason, type Job } from "./ui.tsx";
import { locale, t } from "./i18n.tsx";

type Data = Awaited<ReturnType<typeof loadAgents>>;
const when = (time: bigint) => new Date(Number(time) * 1000).toLocaleString(locale(), { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });

export default function Agents({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [data, setData] = useState<Data>();
  const [error, setError] = useState<string>();

  const wallet = useSyncExternalStore(onWallet, walletState);
  const refresh = useCallback(async () => {
    if (!agentsAvailable) return;
    try { setData(await loadAgents()); setError(undefined); }
    catch (e) { setError(live && /Zama/.test(reason(e)) ? reason(e) : t("Could not read agent wallets from the chain. This page will try again.")); }
  }, [wallet]);
  useEffect(() => { refresh(); const timer = setInterval(refresh, live ? 20000 : 5000); return () => clearInterval(timer); }, [refresh]);
  const changed = useCallback(() => { refresh(); onDone(); }, [refresh, onDone]);
  const all = useMemo(() => [...(data?.mine ?? []), ...(data?.examples ?? [])], [data]);

  return (
    <>
      <div className="chapter" id="agent-desk"><h2>{t("Agents")}</h2><a href="#agents">{t("How it works ↓")}</a></div>
      {!agentsAvailable ? (
        <p className="status failed" role="alert">{t("The local chain that is running was started before agent wallets existed. Restart it with \"npm run demo:chain\" and reload this page.")}</p>
      ) : (
        <section className="grid" aria-label={t("Agent wallets")}>
          <div className="col"><NewAgent money={money} onDone={changed} /></div>
          <div className="col wide">
            <div className="panel" id="my-agents">
              <div className="head"><h2>{t("Your agents")}</h2><span className="total">{data ? t("{0} open", data.mine.length) : ""}</span></div>
              {error && <p className="status failed" role="alert">{error}</p>}
              {!data ? !error && <p className="quiet">{t("Reading agent wallets…")}</p>
                : data.locked ? <p className="quiet"><strong>{wallet.connected ? t("Your agents' amounts are encrypted.") : t("Connect your wallet first.")}</strong> {wallet.connected ? t("Use Sign to read under Your dollars, and your agents will appear here.") : t("Then sign the read permit under Your dollars to see your agents.")}</p>
                : data.mine.length === 0 ? <p className="quiet"><strong>{t("You have no agents yet.")}</strong> {t("An agent wallet is a budget of private dollars an AI agent can spend, up to a daily limit only you and the agent can read. Create one on the left.")}</p>
                : <ol className="payments">{data.mine.map((a) => <AgentRow key={a.id.toString()} a={a} all={all} money={money} onDone={changed} />)}</ol>}
            </div>
            {data && data.examples.length > 0 && (
              <div className="panel" id="example-agents">
                <div className="head"><h2>{t("Example agents")}</h2><span className="total">{t("seeded by the demo")}</span></div>
                <ol className="payments">{data.examples.map((a) => <AgentRow key={a.id.toString()} a={a} all={all} money={money} onDone={changed} />)}</ol>
                <p className="foot">{t("These belong to the demo contact Mara. You can read them because the local test node shows every amount, and the demo ships their keys. On a real network only Mara and each agent could.")}</p>
              </div>
            )}
          </div>
        </section>
      )}
    </>
  );
}

function NewAgent({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [name, setName] = useState(() => t("Booking agent"));
  const [funds, setFunds] = useState("300");
  const [limit, setLimit] = useState("50");
  const [reviewing, setReviewing] = useState(false);
  const [job, setJob] = useState<Job>(idle);
  const f = useMemo(() => parseUsd(funds), [funds]);
  const l = useMemo(() => parseUsd(limit), [limit]);
  const problem = name.trim() === "" ? t("Give the agent a name.") : !f || f <= 0n ? t("Enter starting funds.") : !l || l <= 0n ? t("Enter a daily limit.")
    : money?.privateUsd !== undefined && f > money.privateUsd ? (money.privateUsd === 0n ? t("Make some dollars private first, under Your dollars.") : t("You have ${0} private.", usd(money.privateUsd)))
    : money && money.gas < AGENT_GAS ? t("Your wallet does not hold enough BNB to give the agent fee money.") : undefined;
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => { set(e.target.value); setReviewing(false); };

  const go = async () => {
    setReviewing(false);
    setJob({ state: "working", note: t("Creating the agent's keys…") });
    try {
      await createAgent({ name: name.trim(), funds: f!, dailyLimit: l! }, (note) => setJob({ state: "working", note }));
      setJob({ state: "done", note: t("{0} can now spend up to ${1} a day from ${2}.", name.trim(), usd(l!), usd(f!)) });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel" id="new-agent">
      <div className="head"><h2>{t("New agent")}</h2></div>
      <label htmlFor="agent-name">{t("Name")}</label>
      <input id="agent-name" value={name} maxLength={40} onChange={edit(setName)} />
      <label htmlFor="agent-funds">{t("Starting funds (private dollars)")}</label>
      <input id="agent-funds" inputMode="decimal" value={funds} onChange={edit(setFunds)} />
      <label htmlFor="agent-limit">{t("Daily limit (private dollars)")}</label>
      <input id="agent-limit" inputMode="decimal" value={limit} onChange={edit(setLimit)} />
      {!reviewing ? (
        <button className="primary" disabled={!!problem || !money || job.state === "working"} onClick={() => { setJob(idle); setReviewing(true); }}>{t("Review agent")}</button>
      ) : (
        <div className="review">
          <dl className="facts">
            <div><dt>{t("You fund")}</dt><dd>{t("${0} from your private dollars", usd(f!))}</dd></div>
            <div><dt>{t("It can spend")}</dt><dd>{t("up to ${0} in any one day", usd(l!))}</dd></div>
            <div><dt>{t("Over the limit")}</dt><dd>{t("the payment goes through as zeros, so nobody watching can tell")}</dd></div>
            <div><dt>{t("Chain shows")}</dt><dd>{t("your wallet opened an allowance for a new address, funds")} <Redacted width={5} />{t(", limit")} <Redacted width={5} /></dd></div>
            <div><dt>{t("Fee money")}</dt><dd>{t("{0} BNB from your wallet to the agent, in public", bnb(AGENT_GAS))}</dd></div>
          </dl>
          <p className="explain">{t("The agent's keys are created in this browser and stay here. You can pause it or take the money back at any time.")}</p>
          <div className="row"><button className="primary" onClick={go}>{t("Create {0}", name.trim())}</button><button onClick={() => setReviewing(false)}>{t("Back")}</button></div>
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
  const [purpose, setPurpose] = useState(() => t("Market data, 40 calls"));
  const targets = useMemo(() => payees(a, all), [a, all]);
  const [to, setTo] = useState("");
  const [job, setJob] = useState<Job>(idle);
  const [asPublic, setAsPublic] = useState(false);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const target = targets.find((p) => p.address === to) ?? targets[0];
  const busy = job.state === "working";

  const start = (m: Mode, preset: string) => { setMode(m); setAmount(preset); setJob(idle); };
  const run = async (note: string, work: () => Promise<string>) => {
    setJob({ state: "working", note });
    try { const done = await work(); setJob({ state: "done", note: done }); setMode("closed"); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  const problem = mode === "withdraw" ? undefined
    : !parsed || parsed <= 0n ? t("Enter an amount.")
    : mode === "fund" && money?.privateUsd !== undefined && parsed > money.privateUsd ? t("You have ${0} private.", usd(money.privateUsd))
    : mode === "pay" && !target ? t("There is nobody to pay yet.")
    : mode === "pay" && purpose.trim() === "" ? t("Say what the payment is for.")
    : undefined;

  const confirm = () => {
    if (mode === "fund") return run(t("Adding funds…"), async () => { await fundAgent(a.id, parsed!); return t("Added ${0} to {1}.", usd(parsed!), a.name); });
    if (mode === "limit") return run(t("Changing the daily limit…"), async () => { await changeLimit(a.id, parsed!); return t("{0} can now spend up to ${1} a day.", a.name, usd(parsed!)); });
    if (mode === "withdraw") return run(t("Taking the money back…"), async () => { await withdrawAgent(a.id); return t("Everything {0} held is back in your private dollars.", a.name); });
    return run(t("{0} is paying {1}…", a.name, target!.name), async () => {
      const r = await payAsAgent(a, target!, parsed!, purpose.trim());
      return r.blocked ? t("Blocked. {0} asked to send ${1}, which is over its daily limit or balance. The transaction went through and moved nothing.", a.name, usd(parsed!))
        : t("{0} paid {1} ${2}. It went out as {3} outputs; one carries the payment.", a.name, target!.name, usd(parsed!), OUTPUTS);
    });
  };
  const togglePause = () => run(a.paused ? t("Resuming…") : t("Pausing…"), async () => { await pauseAgent(a.id, !a.paused); return a.paused ? t("{0} can pay again.", a.name) : t("{0} is paused. It cannot pay until you resume it.", a.name); });
  const download = () => {
    const text = toolServerConfig(a, all);
    if (!text) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.download = "agent.local.json";
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const showAmount = mode !== "withdraw" && parsed && !problem;
  const confirmLabel = mode === "withdraw" ? t("Take back ${0}", usd(a.balance))
    : mode === "fund" ? (showAmount ? t("Add ${0}", usd(parsed)) : t("Add"))
    : mode === "limit" ? (showAmount ? t("Set limit to ${0}", usd(parsed)) : t("Set limit to"))
    : showAmount ? t("Pay ${0}", usd(parsed)) : t("Pay");

  return (
    <li className="payment agent">
      <div className="line">
        <span className="agentName">{a.name}</span>
        <span className="meta">{a.paused ? <span className="stamp">{t("paused")}</span> : t("active")} · {t(a.activity.length === 1 ? "spent ${0} of ${1} today · {2} payment" : "spent ${0} of ${1} today · {2} payments", usd(a.spentToday), usd(a.dailyLimit), a.activity.length)}</span>
        <span className="acts"><button aria-expanded={open} onClick={() => { setOpen(!open); setMode("closed"); }}>{open ? t("Close") : t("Open")}</button></span>
      </div>
      {open && (
        <div className="review">
          <dl className="facts">
            <div><dt>{t("Balance")}</dt><dd>${usd(a.balance)} <small>{t("private dollars left")}</small></dd></div>
            <div><dt>{t("Daily limit")}</dt><dd>${usd(a.dailyLimit)}</dd></div>
            <div><dt>{t("Spent today")}</dt><dd>{t("${0} of ${1}", usd(a.spentToday), usd(a.dailyLimit))} <small>{t("${0} is the most it can pay right now", usd(a.leftToday))}</small></dd></div>
            <div><dt>{t("Fee money")}</dt><dd>{bnb(a.gas)} BNB <small>{t("the agent pays its own network fees and stipends")}</small></dd></div>
            <div><dt>{t("Owner")}</dt><dd>{a.mine ? t("you") : a.ownerName}</dd></div>
            <div><dt>{t("Signs with")}</dt><dd>{short(a.agent)} <small>{t("public")}</small></dd></div>
          </dl>

          {mode === "closed" && (
            <div className="row">
              {a.mine && <><button disabled={busy} onClick={() => start("fund", "100")}>{t("Add funds")}</button>
                <button disabled={busy} onClick={() => start("limit", "")}>{t("Change limit")}</button>
                <button disabled={busy} onClick={togglePause}>{a.paused ? t("Resume") : t("Pause")}</button>
                <button disabled={busy} onClick={() => start("withdraw", "")}>{t("Take money back")}</button></>}
              {a.hasKeys && <><button disabled={busy || a.paused} onClick={() => start("pay", "12.50")}>{t("Make a payment")}</button>
                {!live && <button onClick={download}>{t("Download agent config")}</button>}</>}
            </div>
          )}
          {a.hasKeys && mode === "closed" && !live && <p className="hint">{t("The config file lets the agent tool server use this wallet. It contains the agent's keys, so treat it like a password.")}</p>}

          {mode !== "closed" && (
            <div className="review">
              {mode === "pay" && <>
                <p className="explain">{t("This makes one payment with the agent's own key, exactly as the agent would through its tools.")}</p>
                <label htmlFor={`pay-to-${a.id}`}>{t("Pay")}</label>
                <select id={`pay-to-${a.id}`} value={target?.address ?? ""} onChange={(e) => setTo(e.target.value)}>
                  {targets.map((p) => <option key={p.address} value={p.address}>{p.name}</option>)}
                </select>
                <label htmlFor={`pay-for-${a.id}`}>{t("For")}</label>
                <input id={`pay-for-${a.id}`} value={purpose} maxLength={80} onChange={(e) => setPurpose(e.target.value)} />
              </>}
              {mode !== "withdraw" && <>
                <label htmlFor={`amt-${a.id}`}>{mode === "limit" ? t("New daily limit (private dollars)") : t("Amount (private dollars)")}</label>
                <input id={`amt-${a.id}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </>}
              {mode === "pay" && parsed !== undefined && parsed > a.leftToday && <p className="hint">{t("That is more than the ${0} this agent can pay right now. You can still send it to see a blocked payment: it will move nothing, and still cost the agent its fees.", usd(a.leftToday))}</p>}
              {mode === "withdraw" && <p className="explain">{t("All ${0} goes back to your private dollars. The agent keeps its address and its fee money, and can be funded again later.", usd(a.balance))}</p>}
              {mode === "limit" && <p className="explain">{t("The new limit is encrypted. The chain shows only that the limit changed.")}</p>}
              {problem && amount !== "" && <p className="hint">{problem}</p>}
              <div className="row">
                <button className="primary" disabled={!!problem || busy} onClick={confirm}>{confirmLabel}</button>
                <button disabled={busy} onClick={() => setMode("closed")}>{t("Cancel")}</button>
              </div>
            </div>
          )}
          <Status job={job} />

          <div className="agentLog">
            <div className="viewSwitch" role="group" aria-label={t("View payments as")}>
              <button aria-pressed={!asPublic} onClick={() => setAsPublic(false)}>{t("What the owner sees")}</button>
              <button aria-pressed={asPublic} onClick={() => setAsPublic(true)}>{t("What the chain shows")}</button>
            </div>
            {a.activity.length === 0 ? <p className="quiet"><strong>{t("No payments yet.")}</strong> {a.hasKeys ? t("Use Make a payment to send the first one.") : t("They appear here when the agent pays.")}</p> : (
              <div className="tableWrap" tabIndex={0} role="region" aria-label={t("{0} payments", a.name)}><table className="record">
                <thead><tr><th>{t("When")}</th><th>{t("Paid to")}</th><th>{t("For")}</th><th>{t("Amount")}</th><th>{t("Result")}</th></tr></thead>
                <tbody>
                  {a.activity.map((p) => (
                    <tr key={p.txHash}>
                      <td>{when(p.time)}</td>
                      <td>{asPublic ? <Redacted width={8} /> : p.note?.to ?? t("not recorded")}</td>
                      <td>{asPublic ? <Redacted width={12} /> : p.note?.purpose ?? t("not recorded")}</td>
                      <td>{asPublic ? <Redacted width={6} /> : `$${usd(p.requested)}`}</td>
                      <td>{asPublic ? <Redacted width={7} /> : p.blocked ? <span className="stamp">{t("blocked")}</span> : t("sent")}</td>
                    </tr>
                  ))}
                </tbody>
              </table></div>
            )}
            <p className="foot">{asPublic
              ? t("An outsider sees the agent's address paying {0} fresh accounts at these times. Not the amount, not who was paid, not whether the limit stopped it.", OUTPUTS)
              : t("Amounts come from the chain and cannot be faked by the agent. Names and reasons are the agent's own notes, sealed so only its owner can read them. A blocked payment moved nothing.")}</p>
          </div>
        </div>
      )}
      {!open && <Status job={job} />}
    </li>
  );
}
