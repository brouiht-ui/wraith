import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { parseEther } from "viem";
import { live, onWallet, walletState } from "./lib.ts";
import { AGENT_GAS, MAX_AMOUNT, agentBackup, agentName, agentsAvailable, changeLimit, createAgent, finishSetup, fundAgent, loadAgents, pauseAgent, payAsAgent, payees, restoreAgent, toolServerConfig, topUpAgent, withdrawAgent, type Agent, type Loaded } from "./agents.ts";
import { OUTPUTS, bnb, short, usd, type Money } from "./lib.ts";
import { Redacted, Status, idle, parseUsd, reason, type Job } from "./ui.tsx";
import { locale, t, useLang } from "./i18n.tsx";
import "./agents.css";

const when = (time: bigint) => new Date(Number(time) * 1000).toLocaleString(locale(), { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
const parseBnb = (text: string) => { try { return text.trim() === "" ? undefined : parseEther(text.trim().replace(/,/g, "")); } catch { return undefined; } };

/** Hand the browser a file to save. The link is released a moment later: some browsers drop the download if it goes at once. */
function saveFile(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Copy text, falling back to the old selection trick where the clipboard API is not offered (plain http, some wallet browsers). */
async function copyText(text: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* try the fallback */ }
  const box = document.createElement("textarea");
  box.value = text;
  box.setAttribute("readonly", "");
  box.style.cssText = "position:fixed;opacity:0";
  document.body.append(box);
  box.select();
  let ok = false;
  try { ok = document.execCommand("copy"); } catch { /* not copied */ }
  box.remove();
  return ok;
}

export default function Agents({ money, onDone }: { money?: Money; onDone: () => void }) {
  // Kept with the account it was read for, so one wallet's agents are never shown under another.
  const [loaded, setLoaded] = useState<{ owner: string; data: Loaded }>();
  const [error, setError] = useState<string>();

  const wallet = useSyncExternalStore(onWallet, walletState);
  // Each load takes a number; only the newest one may write. A slow answer for the previous account is dropped.
  const newest = useRef(0);
  const loading = useRef(false);
  const refresh = useCallback(async () => {
    if (!agentsAvailable) return;
    const mine = ++newest.current;
    const owner = walletState().address;
    loading.current = true;
    try {
      const data = await loadAgents();
      if (mine !== newest.current) return;
      setLoaded({ owner, data });
      setError(undefined);
    } catch (e) {
      if (mine !== newest.current) return;
      setError(live && /Zama/.test(reason(e)) ? reason(e) : "unreadable");
    } finally {
      if (mine === newest.current) loading.current = false;
    }
  }, [wallet]);
  useEffect(() => {
    refresh();
    // A tick is skipped while a load is still out, so a slow node is not asked again before it has answered.
    const timer = setInterval(() => { if (!loading.current) refresh(); }, live ? 20000 : 5000);
    return () => { clearInterval(timer); newest.current++; loading.current = false; };
  }, [refresh]);
  const changed = useCallback(() => { refresh(); onDone(); }, [refresh, onDone]);
  const data = loaded?.owner === wallet.address ? loaded.data : undefined;
  const all = useMemo(() => [...(data?.mine ?? []), ...(data?.examples ?? [])], [data]);
  const errorText = error === "unreadable" ? t("Could not read agent wallets from the chain. This page will try again.") : error;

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
              {errorText && <p className="status failed" role="alert">{errorText}</p>}
              {!data ? !errorText && <p className="quiet">{t("Reading agent wallets…")}</p>
                : data.locked ? <p className="quiet"><strong>{wallet.connected ? t("Your agents' amounts are encrypted.") : t("Connect your wallet first.")}</strong> {wallet.connected ? t("Use Sign to read under Your dollars, and your agents will appear here.") : t("Then sign the read permit under Your dollars to see your agents.")}</p>
                : data.mine.length === 0 && data.unreadable === 0 ? <p className="quiet"><strong>{t("You have no agents yet.")}</strong> {t("An agent wallet is a budget of private dollars an AI agent can spend, up to a daily limit only you and the agent can read. Create one on the left.")}</p>
                : <ol className="payments">{data.mine.map((a) => <AgentRow key={a.id.toString()} a={a} all={all} money={money} onDone={changed} />)}</ol>}
              {data && data.unreadable > 0 && <p className="hint">{t(data.unreadable === 1 ? "{0} agent could not be read just now. This page will try again." : "{0} agents could not be read just now. This page will try again.", data.unreadable)}</p>}
              {data && !data.locked && <Restore mine={data.mine} onDone={changed} />}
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

/** Put an agent's key back from a backup file, for a new browser or after site data was cleared. */
function Restore({ mine, onDone }: { mine: Agent[]; onDone: () => void }) {
  const [job, setJob] = useState<Job>(idle);
  const picker = useRef<HTMLInputElement>(null);
  const picked = async (file?: File) => {
    if (!file) return;
    try {
      // A key file is under a kilobyte. Anything much larger is the wrong file, and not worth reading into memory.
      if (file.size > 200_000) throw new Error(t("That file is not an agent key file."));
      const { address, name } = restoreAgent(await file.text());
      const known = mine.find((a) => a.agent.toLowerCase() === address.toLowerCase());
      setJob({ state: "done", note: known
        ? t("Key restored. This browser can pay as {0} again.", name || agentName(known))
        : t("Key saved for {0}, but none of your agents signs with it. Connect the wallet that owns that agent to see it here.", short(address)) });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="restore">
      <div className="row">
        <button onClick={() => picker.current?.click()}>{t("Restore an agent from a key file")}</button>
        <input ref={picker} type="file" accept="application/json,.json" hidden aria-label={t("Agent key file")} onChange={(e) => { const file = e.target.files?.[0]; e.target.value = ""; picked(file); }} />
      </div>
      <p className="foot">{t("An agent's key is kept only in this browser's storage. Use Back up key on each agent, and restore the file here in a new browser or after clearing site data.")}</p>
      <Status job={job} />
    </div>
  );
}

function NewAgent({ money, onDone }: { money?: Money; onDone: () => void }) {
  // Undefined until typed in: the suggested name is then translated at render and follows the language.
  const [typedName, setName] = useState<string>();
  const name = typedName ?? t("Booking agent");
  const [funds, setFunds] = useState("300");
  const [limit, setLimit] = useState("50");
  const [reviewing, setReviewing] = useState(false);
  const [job, setJob] = useState<Job>(idle);
  const f = useMemo(() => parseUsd(funds), [funds]);
  const l = useMemo(() => parseUsd(limit), [limit]);
  const problem = name.trim() === "" ? t("Give the agent a name.") : !f || f <= 0n ? t("Enter starting funds.") : !l || l <= 0n ? t("Enter a daily limit.")
    : f > MAX_AMOUNT || l > MAX_AMOUNT ? t("That amount is too large.")
    : money?.privateUsd !== undefined && f > money.privateUsd ? (money.privateUsd === 0n ? t("Make some dollars private first, under Your dollars.") : t("You have ${0} private.", usd(money.privateUsd)))
    : money && money.gas < AGENT_GAS ? t("Your wallet does not hold enough BNB to give the agent fee money.") : undefined;
  const edit = (set: (v: string) => void) => (e: { target: { value: string } }) => { set(e.target.value); setReviewing(false); };

  const go = async () => {
    setReviewing(false);
    setJob({ state: "working", note: t("Creating the agent's keys…") });
    const called = name.trim();
    try {
      const made = await createAgent({ name: called, funds: f!, dailyLimit: l! }, (note) => setJob({ state: "working", note }));
      setJob(made.setupError === undefined
        ? { state: "done", note: t("{0} can now spend up to ${1} a day from ${2}.", called, usd(l!), usd(f!)) }
        // The agent exists and holds the money; only its receiving key is missing. Its row offers the retry.
        : { state: "failed", note: t("{0} was created and funded, but its receiving key was not published ({1}). Open it under Your agents and choose Finish setup.", called, reason(made.setupError)) });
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
          <p className="explain">{t("Two steps follow: your wallet opens and funds the allowance, then the agent publishes its receiving key. If the second step fails, the agent's row offers Finish setup.")}</p>
          <div className="row"><button className="primary" onClick={go}>{t("Create {0}", name.trim())}</button><button onClick={() => setReviewing(false)}>{t("Back")}</button></div>
        </div>
      )}
      {problem && <p className="hint">{problem}</p>}
      <Status job={job} />
    </div>
  );
}

type Mode = "closed" | "fund" | "limit" | "withdraw" | "pay" | "gas" | "backup";

function AgentRow({ a, all, money, onDone }: { a: Agent; all: Agent[]; money?: Money; onDone: () => void }) {
  const lang = useLang();
  const name = agentName(a);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<Mode>("closed");
  const [amount, setAmount] = useState("");
  // Undefined until typed in, so the suggested reason follows the language.
  const [typedPurpose, setPurpose] = useState<string>();
  const purpose = typedPurpose ?? t("Market data, 40 calls");
  // The names in this list are translated, so it is rebuilt when the language changes.
  const targets = useMemo(() => payees(a, all), [a, all, lang]);
  const [to, setTo] = useState("");
  const [job, setJob] = useState<Job>(idle);
  const [asPublic, setAsPublic] = useState(false);
  const [copied, setCopied] = useState(false);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const parsedBnb = useMemo(() => parseBnb(amount), [amount]);
  const target = targets.find((p) => p.address === to) ?? targets[0];
  const busy = job.state === "working";

  const start = (m: Mode, preset: string) => { setMode(m); setAmount(preset); setJob(idle); };
  const run = async (note: string, work: () => Promise<string>) => {
    setJob({ state: "working", note });
    try { const done = await work(); setJob({ state: "done", note: done }); setMode("closed"); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  const problem = mode === "withdraw" || mode === "backup" ? undefined
    : mode === "gas" ? (!parsedBnb || parsedBnb <= 0n ? t("Enter an amount.") : money && parsedBnb >= money.gas ? t("Your wallet holds {0} BNB, and needs some of it for the network fee.", bnb(money.gas)) : undefined)
    : !parsed || parsed <= 0n ? t("Enter an amount.")
    : parsed > MAX_AMOUNT ? t("That amount is too large.")
    : mode === "fund" && money?.privateUsd !== undefined && parsed > money.privateUsd ? t("You have ${0} private.", usd(money.privateUsd))
    : mode === "pay" && !target ? t("There is nobody to pay yet.")
    : mode === "pay" && purpose.trim() === "" ? t("Say what the payment is for.")
    : undefined;

  const confirm = () => {
    if (mode === "fund") return run(t("Adding funds…"), async () => { await fundAgent(a.id, parsed!); return t("Added ${0} to {1}.", usd(parsed!), name); });
    if (mode === "limit") return run(t("Changing the daily limit…"), async () => { await changeLimit(a.id, parsed!); return t("{0} can now spend up to ${1} a day.", name, usd(parsed!)); });
    if (mode === "withdraw") return run(t("Taking the money back…"), async () => { await withdrawAgent(a.id); return t("Everything {0} held is back in your private dollars.", name); });
    if (mode === "gas") return run(t("Sending BNB to {0}…", name), async () => { await topUpAgent(a.agent, parsedBnb!); return t("Sent {0} BNB to {1} for fees.", amount.trim(), name); });
    if (mode === "backup") {
      const backup = agentBackup(a);
      if (!backup) return setJob({ state: "failed", note: t("This browser does not hold that agent's key.") });
      saveFile(backup.file, backup.text);
      setJob({ state: "done", note: t("Key file for {0} downloaded. Keep it where only you can reach it.", name) });
      return setMode("closed");
    }
    return run(t("{0} is paying {1}…", name, target!.name), async () => {
      const r = await payAsAgent(a, target!, parsed!, purpose.trim());
      return r.blocked ? t("Blocked. {0} asked to send ${1}, which is over its daily limit or balance. The transaction went through and moved nothing.", name, usd(parsed!))
        : t("{0} paid {1} ${2}. It went out as {3} outputs; one carries the payment.", name, target!.name, usd(parsed!), OUTPUTS);
    });
  };
  const togglePause = () => run(a.paused ? t("Resuming…") : t("Pausing…"), async () => { await pauseAgent(a.id, !a.paused); return a.paused ? t("{0} can pay again.", name) : t("{0} is paused. It cannot pay until you resume it.", name); });
  const finish = () => run(t("Publishing the agent's receiving key…"), async () => { await finishSetup(a); return t("Setup finished. {0} can now be paid by address.", name); });
  const download = () => { const text = toolServerConfig(a, all); if (text) saveFile("agent.local.json", text); };
  const copy = async () => {
    if (!(await copyText(a.agent))) return setJob({ state: "failed", note: t("This browser would not copy the address.") });
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  // Enough for a handful of payments at today's prices, and never less than a new agent starts with.
  const topUpPreset = bnb(a.payCost !== undefined && a.payCost * 5n > AGENT_GAS ? a.payCost * 5n : AGENT_GAS);

  const showAmount = parsed && !problem;
  const confirmLabel = mode === "withdraw" ? t("Take back ${0}", usd(a.balance))
    : mode === "backup" ? t("Download key file")
    : mode === "gas" ? (parsedBnb && !problem ? t("Send {0} BNB", amount.trim()) : t("Send BNB"))
    : mode === "fund" ? (showAmount ? t("Add ${0}", usd(parsed)) : t("Add"))
    : mode === "limit" ? (showAmount ? t("Set limit to ${0}", usd(parsed)) : t("Set limit to"))
    : showAmount ? t("Pay ${0}", usd(parsed)) : t("Pay");

  return (
    <li className="payment agent">
      <div className="line">
        <span className="agentName">{name}</span>
        <span className="meta">
          {a.paused ? <span className="stamp">{t("paused")}</span> : t("active")}
          {a.needsSetup && <> · <span className="stamp">{t("setup not finished")}</span></>}
          {a.lowGas && <> · <span className="stamp">{t("low on BNB")}</span></>}
          {" · "}{t(a.activity.length === 1 ? "spent ${0} of ${1} today · {2} payment" : "spent ${0} of ${1} today · {2} payments", usd(a.spentToday), usd(a.dailyLimit), a.activity.length)}
        </span>
        <span className="acts"><button aria-expanded={open} onClick={() => { setOpen(!open); setMode("closed"); }}>{open ? t("Close") : t("Open")}</button></span>
      </div>
      {open && (
        <div className="review">
          {a.needsSetup && (
            <div className="setup">
              <p className="status failed" role="alert">{t("Setup is not finished. The allowance is open and funded, but the agent has not published its receiving key, so nobody can pay it by address yet. It can still make payments.")}</p>
              <div className="row"><button className="primary" disabled={busy} onClick={finish}>{t("Finish setup")}</button></div>
            </div>
          )}
          {!a.published && !a.hasKeys && a.mine && <p className="hint">{t("This agent has not published a receiving key, so nobody can pay it by address. Restore its key file in this browser to finish setup.")}</p>}
          <dl className="facts">
            <div><dt>{t("Balance")}</dt><dd>${usd(a.balance)} <small>{t("private dollars left")}</small></dd></div>
            <div><dt>{t("Daily limit")}</dt><dd>${usd(a.dailyLimit)}</dd></div>
            <div><dt>{t("Spent today")}</dt><dd>{t("${0} of ${1}", usd(a.spentToday), usd(a.dailyLimit))} <small>{t("${0} is the most it can pay right now", usd(a.leftToday))}</small></dd></div>
            <div><dt>{t("Fee money")}</dt><dd>{bnb(a.gas)} BNB <small>{t("the agent pays its own network fees and stipends")}</small>
              {a.lowGas && <small className="warn">{t("Too little for another payment, which costs about {0} BNB. Use Add BNB.", bnb(a.payCost ?? 0n))}</small>}</dd></div>
            <div><dt>{t("Owner")}</dt><dd>{a.mine ? t("you") : a.ownerName}</dd></div>
            <div><dt>{t("Signs with")}</dt><dd>{short(a.agent)} <small>{t("public")}</small>
              <button className="mini" onClick={copy} aria-label={t("Copy the agent's full address")}>{copied ? t("Copied") : t("Copy address")}</button></dd></div>
          </dl>

          {mode === "closed" && (
            <div className="row">
              {a.mine && <><button disabled={busy} onClick={() => start("fund", "100")}>{t("Add funds")}</button>
                <button disabled={busy} onClick={() => start("limit", "")}>{t("Change limit")}</button>
                <button disabled={busy} onClick={togglePause}>{a.paused ? t("Resume") : t("Pause")}</button>
                <button disabled={busy || a.balance === 0n} onClick={() => start("withdraw", "")}>{t("Take money back")}</button></>}
              <button disabled={busy} onClick={() => start("gas", topUpPreset)}>{t("Add BNB")}</button>
              {a.hasKeys && <><button disabled={busy || a.paused} onClick={() => start("pay", "12.50")}>{t("Make a payment")}</button>
                <button disabled={busy} onClick={() => start("backup", "")}>{t("Back up key")}</button>
                {!live && <button onClick={download}>{t("Download agent config")}</button>}</>}
            </div>
          )}
          {a.hasKeys && mode === "closed" && !live && <p className="hint">{t("The config file lets the agent tool server use this wallet. It contains the agent's keys, so treat it like a password.")}</p>}
          {!a.hasKeys && a.mine && mode === "closed" && <p className="hint">{t("This browser does not hold this agent's key, so it cannot make payments from here. Funding, the limit, pausing and taking money back need only your wallet.")}</p>}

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
              {mode !== "withdraw" && mode !== "backup" && <>
                <label htmlFor={`amt-${a.id}`}>{mode === "limit" ? t("New daily limit (private dollars)") : mode === "gas" ? t("Amount (BNB)") : t("Amount (private dollars)")}</label>
                <input id={`amt-${a.id}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </>}
              {mode === "pay" && parsed !== undefined && parsed > a.leftToday && <p className="hint">{t("That is more than the ${0} this agent can pay right now. You can still send it to see a blocked payment: it will move nothing, and still cost the agent its fees.", usd(a.leftToday))}</p>}
              {mode === "pay" && a.lowGas && <p className="hint warn">{t("This agent is low on BNB. The payment is checked against its balance before anything is sent.")}</p>}
              {mode === "withdraw" && <p className="explain">{t("All ${0} goes back to your private dollars. The agent keeps its address and its fee money, and can be funded again later.", usd(a.balance))}</p>}
              {mode === "limit" && <p className="explain">{t("The new limit is encrypted. The chain shows only that the limit changed.")}</p>}
              {mode === "gas" && <p className="explain">{t("This sends BNB from your wallet to the agent's address, in public. The agent spends it on network fees and on the stipend each output carries. This page cannot take it back.")}</p>}
              {mode === "backup" && <>
                <p className="explain">{t("The agent's key is kept only in this browser's storage. Clear the site data or change browser and it is gone, unless you keep this file.")}</p>
                <p className="hint warn">{t("Whoever holds this file can spend this agent's budget, up to its daily limit every day. Keep it like a password and never send it to anyone.")}</p>
                <p className="explain">{t("If the file is ever lost or seen by someone else, use Take money back. That needs only your wallet.")}</p>
              </>}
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
              <div className="tableWrap" tabIndex={0} role="region" aria-label={t("{0} payments", name)}><table className="record">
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
