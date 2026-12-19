import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { formatUnits, isAddress, parseUnits, type Address } from "viem";
import type { RecipientKeys } from "../../sdk/src/stealth.ts";
import { OUTPUTS, USD_DECIMALS, bnb, cfg, contactName, exportSeed, fingerprint, isRegistered, loadIdentity, loadInbox, loadMoney, loadPublicRecord, makePrivate, register, sendPrivate, short, spend, stipendPerOutput, usd, walletAddress, type Money, type Payment, type PublicRow } from "./lib.ts";

type Job = { state: "idle" } | { state: "working"; note: string } | { state: "done"; note: ReactNode } | { state: "failed"; note: string };
const idle: Job = { state: "idle" };
const parseUsd = (text: string) => { try { return parseUnits(text.replace(/,/g, ""), USD_DECIMALS); } catch { return undefined; } };
const reason = (e: unknown) => (e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? "Something went wrong.";

/** A black bar over something the chain cannot see. The owner can lift the ones that are theirs. */
function Redacted({ reveal, width = 9 }: { reveal?: ReactNode; width?: number }) {
  const [lifted, setLifted] = useState(false);
  if (reveal === undefined) return <span className="bar" style={{ width: `${width}ch` }} aria-label="hidden from the chain" />;
  return lifted ? (
    <button className="lifted" onClick={() => setLifted(false)} title="Cover again">{reveal}</button>
  ) : (
    <button className="bar liftable" style={{ width: `${width}ch` }} onClick={() => setLifted(true)} aria-label="Hidden from the chain. Lift to see what only you know." />
  );
}

function Status({ job }: { job: Job }) {
  if (job.state === "idle") return null;
  return <p className={`status ${job.state}`} role={job.state === "failed" ? "alert" : "status"}>{job.note}</p>;
}

function RecipientPicker({ value, onChange, id }: { value: string; onChange: (v: string) => void; id: string }) {
  const known = cfg.contacts.some((c) => c.address === value);
  return (
    <div className="picker">
      <select id={id} value={known ? value : "other"} onChange={(e) => onChange(e.target.value === "other" ? "" : e.target.value)}>
        {cfg.contacts.map((c) => <option key={c.address} value={c.address}>{c.name}</option>)}
        <option value="other">Someone else…</option>
      </select>
      {!known && <input aria-label="Recipient wallet address" placeholder="0x… wallet address" value={value} onChange={(e) => onChange(e.target.value.trim())} spellCheck={false} />}
    </div>
  );
}

export default function App() {
  const [me, setMe] = useState<RecipientKeys>();
  const [registered, setRegistered] = useState<boolean>();
  const [money, setMoney] = useState<Money>();
  const [inbox, setInbox] = useState<Awaited<ReturnType<typeof loadInbox>>>();
  const [record, setRecord] = useState<PublicRow[]>();
  const [loadError, setLoadError] = useState<string>();

  // Deriving the receiving key takes a moment; let the page paint first.
  useEffect(() => { const t = setTimeout(() => setMe(loadIdentity()), 30); return () => clearTimeout(t); }, []);

  const refresh = useCallback(async () => {
    if (!me) return;
    try {
      const [reg, m, box, rec] = await Promise.all([isRegistered(me), loadMoney(), loadInbox(me), loadPublicRecord()]);
      setRegistered(reg); setMoney(m); setInbox(box); setRecord(rec); setLoadError(undefined);
    } catch {
      setLoadError(`Cannot reach ${cfg.network}. Start it with "npm run demo:chain" and this page will reconnect.`);
    }
  }, [me]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 4000); return () => clearInterval(t); }, [refresh]);

  const mine = useMemo(() => new Map([...(inbox?.payments ?? []), ...(inbox?.cover ?? [])].map((p) => [p.account.toLowerCase(), p])), [inbox]);
  const held = (inbox?.payments ?? []).reduce((s, p) => s + p.balance, 0n);
  const unspent = (inbox?.payments ?? []).filter((p) => p.balance > 0n).length;

  return (
    <div className="page">
      <header className="mast">
        <div>
          <h1><img className="mark" src="/mark.png" alt="" width="48" height="48" />Private balance</h1>
          <p className="lede">Pay and get paid in dollars the chain cannot count, at accounts nobody can tie to you.</p>
        </div>
        <dl className="net">
          <div><dt>Network</dt><dd>{cfg.network}</dd></div>
          <div><dt>Amounts</dt><dd>stand-in encryption</dd></div>
        </dl>
      </header>

      <p className="notice">
        This is the local demo. The contracts, proofs and decoys are the real ones, but two pieces are stand-ins: Zama's network is replaced by its local test version, so <b>this node can read amounts</b>, and the post-quantum signature check is imitated until BNB testnet switches it on. The black bars below show what stays hidden once both are real.
      </p>
      {loadError && <p className="status failed" role="alert">{loadError}</p>}

      <main className="grid">
        <section className="col">
          <Identity me={me} registered={registered} money={money} onDone={refresh} />
          <Funds money={money} onDone={refresh} />
          <Send disabled={!me} money={money} onDone={refresh} />
        </section>

        <section className="col wide">
          <div className="panel">
            <div className="head">
              <h2>Received</h2>
              <span className="total">{inbox ? `$${usd(held)} across ${unspent} unspent` : ""}</span>
            </div>
            {!inbox ? <p className="quiet">Reading announcements…</p>
              : inbox.payments.length === 0 ? (
                <p className="quiet">
                  Nothing yet. {registered ? "Payments appear here a few seconds after someone sends one." : "Publish your receiving key first, and the demo will send you a welcome payment."}
                </p>
              ) : (
                <ol className="payments">
                  {inbox.payments.map((p, i) => <PaymentRow key={p.account} n={inbox.payments.length - i} p={p} onDone={refresh} />)}
                </ol>
              )}
            {inbox && (
              <p className="foot">
                Checked {inbox.seen} announcements on this device. {inbox.cover.length > 0 && `${inbox.cover.length === 1 ? "1 was an empty decoy" : `${inbox.cover.length} were empty decoys`} addressed to you as cover for someone's payment. `}
                {inbox.spoofed > 0 && `${inbox.spoofed} forged ones ignored. `}The node only ever sees a request for all of them.
              </p>
            )}
          </div>

          <div className="panel">
            <div className="head"><h2>What the chain shows</h2><span className="total">last {record?.length ?? 0} outputs, everyone's</span></div>
            {!record ? <p className="quiet">Loading…</p> : record.length === 0 ? <p className="quiet">No payments have been announced yet.</p> : (
              <table className="record">
                <thead><tr><th>Block</th><th>Submitted by</th><th>One-time account</th><th>Amount</th><th>Belongs to</th></tr></thead>
                <tbody>
                  {record.map((r, i) => {
                    const own = mine.get(r.oneTimeAccount.toLowerCase());
                    const sameSend = i > 0 && record[i - 1]!.txHash === r.txHash;
                    return (
                      <tr key={r.oneTimeAccount} className={sameSend ? "same" : undefined}>
                        <td>{r.block.toString()}</td>
                        <td>{r.viaRelayer ? "a relayer" : contactName(r.sender) ?? (r.sender.toLowerCase() === walletAddress.toLowerCase() ? "your wallet" : short(r.sender))}</td>
                        <td>{short(r.oneTimeAccount)}</td>
                        <td>{own ? <Redacted reveal={own.balance > 0n || own.used ? `$${usd(own.balance)}` : "$0.00 decoy"} /> : <Redacted />}</td>
                        <td>{own ? <Redacted reveal={<span className="stamp">you</span>} width={6} /> : <Redacted width={6} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <p className="foot">Each payment goes out as {OUTPUTS} outputs that look the same; one holds the money. Black bars are things no observer can work out. You can lift the ones that are yours.</p>
          </div>
        </section>
      </main>
    </div>
  );
}

function Identity({ me, registered, money, onDone }: { me?: RecipientKeys; registered?: boolean; money?: Money; onDone: () => void }) {
  const [job, setJob] = useState<Job>(idle);
  const [showSeed, setShowSeed] = useState(false);
  const publish = async () => {
    if (!me) return;
    setJob({ state: "working", note: "Publishing your receiving key…" });
    try { await register(me); setJob({ state: "done", note: "Published. Anyone can now pay you privately." }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel">
      <div className="head"><h2>You</h2></div>
      <dl className="facts">
        <div><dt>Main wallet</dt><dd>{short(walletAddress)} · {money ? `${bnb(money.gas)} BNB for fees` : "…"}</dd></div>
        <div><dt>Receiving key</dt><dd>{me ? fingerprint(me.metaAddress) : "preparing…"}</dd></div>
        <div><dt>Published</dt><dd>{registered === undefined ? "checking…" : registered ? "yes" : "not yet"}</dd></div>
      </dl>
      {registered === false && (
        <>
          <p className="explain">Publishing links your receiving key to your wallet address so people can pay you by address. It does not reveal any payment.</p>
          <button className="primary" onClick={publish} disabled={!me || job.state === "working"}>Publish receiving key</button>
        </>
      )}
      <Status job={job} />
      <details className="seed" onToggle={(e) => setShowSeed((e.target as HTMLDetailsElement).open)}>
        <summary>Back up your private seed</summary>
        <p className="explain">This seed lives only in this browser. Anyone who has it can spend everything you receive, and without it your payments are gone.</p>
        {showSeed && <code className="seedval">{exportSeed()}</code>}
      </details>
    </div>
  );
}

function Funds({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [amount, setAmount] = useState("1000");
  const [job, setJob] = useState<Job>(idle);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const problem = !parsed || parsed <= 0n ? "Enter an amount." : money && parsed > money.publicUsd ? `Your wallet holds $${usd(money.publicUsd)} in public dollars.` : undefined;
  const go = async () => {
    setJob({ state: "working", note: "Converting…" });
    try { await makePrivate(parsed!); setJob({ state: "done", note: `$${usd(parsed!)} is now private. From here on the chain cannot see how you split or send it.` }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel">
      <div className="head"><h2>Your dollars</h2></div>
      <dl className="facts">
        <div><dt>Public</dt><dd>{money ? `$${usd(money.publicUsd)}` : "…"} <small>anyone can read this</small></dd></div>
        <div><dt>Private</dt><dd>{money ? <Redacted reveal={`$${usd(money.privateUsd)}`} /> : "…"} <small>only you can</small></dd></div>
      </dl>
      <label htmlFor="wrap-amount">Make private (test dollars)</label>
      <input id="wrap-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      <button className="primary" disabled={!!problem || !money || job.state === "working"} onClick={go}>Make {parsed && !problem ? `$${usd(parsed)}` : ""} private</button>
      {problem && amount !== "" && <p className="hint">{problem}</p>}
      <p className="explain">The amount you convert is visible once, at this step. Converting a round amount and paying odd ones later keeps the two hard to match.</p>
      <Status job={job} />
    </div>
  );
}

function Send({ disabled, money, onDone }: { disabled: boolean; money?: Money; onDone: () => void }) {
  const [to, setTo] = useState<string>(cfg.contacts[0]?.address ?? "");
  const [amount, setAmount] = useState("120");
  const [stipend, setStipend] = useState<bigint>();
  const [job, setJob] = useState<Job>(idle);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const problem = !isAddress(to) ? "Enter a wallet address." : !parsed || parsed <= 0n ? "Enter an amount."
    : money && parsed > money.privateUsd ? (money.privateUsd === 0n ? "Make some dollars private first." : `You have $${usd(money.privateUsd)} private.`) : undefined;
  const name = isAddress(to) ? contactName(to) ?? short(to) : "";
  const reset = () => setStipend(undefined);

  const review = async () => {
    setJob(idle);
    try { setStipend(await stipendPerOutput()); } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const go = async () => {
    const each = stipend!;
    reset();
    setJob({ state: "working", note: `Building ${OUTPUTS} one-time accounts and sending…` });
    try {
      await sendPrivate(to as Address, parsed!, each);
      setJob({ state: "done", note: <>Sent ${usd(parsed!)} to {name}. It went out as {OUTPUTS} outputs; only {name} can tell which one is real.</> });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel">
      <div className="head"><h2>Pay someone</h2></div>
      <label htmlFor="send-to">To</label>
      <RecipientPicker id="send-to" value={to} onChange={(v) => { setTo(v); reset(); }} />
      <label htmlFor="send-amount">Amount (private dollars)</label>
      <input id="send-amount" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); reset(); }} />
      {stipend === undefined ? (
        <button className="primary" disabled={disabled || !!problem || !money || job.state === "working"} onClick={review}>Review payment</button>
      ) : (
        <div className="review">
          <dl className="facts">
            <div><dt>You send</dt><dd>${usd(parsed!)} to {name}</dd></div>
            <div><dt>It goes out as</dt><dd>{OUTPUTS} new one-time accounts: 1 real, {OUTPUTS - 1} empty decoys owned by other users</dd></div>
            <div><dt>Chain shows</dt><dd>your wallet paid {OUTPUTS} accounts, amounts <Redacted width={5} />, recipient <Redacted width={6} /></dd></div>
            <div><dt>Fee money</dt><dd>{bnb(stipend * BigInt(OUTPUTS))} BNB, split evenly so each account can pay to move its funds later</dd></div>
          </dl>
          <p className="explain">This cannot be undone. The fee money given to decoys is not returned.</p>
          <div className="row"><button className="primary" onClick={go}>Send ${usd(parsed!)}</button><button onClick={reset}>Back</button></div>
        </div>
      )}
      {problem && amount !== "" && to !== "" && <p className="hint">{problem}</p>}
      <Status job={job} />
    </div>
  );
}

function PaymentRow({ n, p, onDone }: { n: number; p: Payment; onDone: () => void }) {
  const [mode, setMode] = useState<"closed" | "person" | "address">("closed");
  const [to, setTo] = useState<string>("");
  const [amount, setAmount] = useState("");
  const [job, setJob] = useState<Job>(idle);
  const empty = p.balance === 0n;
  const shown = empty ? p.claimedAmount ?? 0n : p.balance;

  const open = (m: "person" | "address") => {
    setMode(m); setJob(idle);
    setTo(m === "person" ? cfg.contacts[1]?.address ?? "" : "");
    setAmount(formatUnits(p.balance, USD_DECIMALS));
  };
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const problem = !isAddress(to) ? "Enter a wallet address." : !parsed || parsed <= 0n ? "Enter an amount." : parsed > p.balance ? `This account holds $${usd(p.balance)}.` : p.gas === 0n ? "This account has no fee money left to pay a relayer." : undefined;

  const go = async () => {
    setJob({ state: "working", note: "Signing with this account's one-time key and handing to the relayer…" });
    try {
      const r = await spend(p, { kind: mode as "person" | "address", address: to as Address }, parsed!);
      setJob({ state: "done", note: <>Done. The relayer ({short(r.submittedBy)}) submitted it and kept {bnb(r.fee)} BNB of this account's fee money. Your wallet does not appear.</> });
      setMode("closed"); onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <li className={empty ? "payment empty" : "payment"}>
      <div className="line">
        <span className="no">No. {n}</span>
        <span className="amt"><small>$</small>{usd(shown)}</span>
        <span className="meta">
          {empty ? "spent" : p.used ? "partly spent" : "unspent"}
          {!empty && !p.used && p.claimedAmount !== undefined && p.claimedAmount !== p.balance && ` · sender's note said $${usd(p.claimedAmount)}`}
        </span>
        {!empty && mode === "closed" && (
          <span className="acts"><button onClick={() => open("person")}>Pay someone</button><button onClick={() => open("address")}>Move to an address</button></span>
        )}
      </div>
      {mode !== "closed" && (
        <div className="review">
          {mode === "person" ? (
            <><label htmlFor={`to-${n}`}>To</label><RecipientPicker id={`to-${n}`} value={to} onChange={setTo} />
              <p className="hint">Paying onward from a received account goes to one new one-time account, without decoys. Decoys are only added when you pay from your wallet.</p></>
          ) : (
            <><label htmlFor={`to-${n}`}>To address</label><input id={`to-${n}`} placeholder="0x… wallet address" value={to} onChange={(e) => setTo(e.target.value.trim())} spellCheck={false} />
              <p className="hint">{to.toLowerCase() === walletAddress.toLowerCase() ? "Moving to your own wallet shows publicly that this account paid you. The amount stays hidden." : "It arrives as private dollars. The address is public; the amount is not."}</p></>
          )}
          <label htmlFor={`amt-${n}`}>Amount (private dollars)</label>
          <input id={`amt-${n}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <dl className="facts">
            <div><dt>Relayer fee</dt><dd>quoted when you confirm, paid from this account's {bnb(p.gas)} BNB</dd></div>
            <div><dt>Signed by</dt><dd>this account's one-time key, in your browser</dd></div>
            <div><dt>Chain shows</dt><dd>a relayer submitting, amount <Redacted width={5} />, owner <Redacted width={6} /></dd></div>
          </dl>
          {problem && to !== "" && <p className="hint">{problem}</p>}
          <div className="row">
            <button className="primary" disabled={!!problem || job.state === "working"} onClick={go}>{mode === "person" ? "Pay" : "Move"} {parsed && !problem ? `$${usd(parsed)}` : ""}</button>
            <button onClick={() => setMode("closed")}>Cancel</button>
          </div>
        </div>
      )}
      <Status job={job} />
      <details className="where"><summary>Account details</summary><code>{p.account}</code></details>
    </li>
  );
}
