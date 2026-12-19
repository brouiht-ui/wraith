import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { formatEther, isAddress, parseEther, type Address } from "viem";
import type { RecipientKeys } from "../../sdk/src/stealth.ts";
import { DUST, bnb, cfg, contactName, exportSeed, fingerprint, isRegistered, loadIdentity, loadInbox, loadPublicRecord, register, relayerFee, sendFromWallet, short, spend, walletAddress, walletBalance, type Payment, type PublicRow } from "./lib.ts";

type Job = { state: "idle" } | { state: "working"; note: string } | { state: "done"; note: ReactNode } | { state: "failed"; note: string };
const idle: Job = { state: "idle" };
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
  const [balance, setBalance] = useState<bigint>();
  const [inbox, setInbox] = useState<{ payments: Payment[]; seen: number; spoofed: number }>();
  const [record, setRecord] = useState<PublicRow[]>();
  const [loadError, setLoadError] = useState<string>();

  // Deriving the receiving key takes a moment; let the page paint first.
  useEffect(() => { const t = setTimeout(() => setMe(loadIdentity()), 30); return () => clearTimeout(t); }, []);

  const refresh = useCallback(async () => {
    if (!me) return;
    try {
      const [reg, bal, box, rec] = await Promise.all([isRegistered(me), walletBalance(), loadInbox(me), loadPublicRecord()]);
      setRegistered(reg); setBalance(bal); setInbox(box); setRecord(rec); setLoadError(undefined);
    } catch {
      setLoadError(`Cannot reach ${cfg.network}. Start it with "npm run demo:chain" and this page will reconnect.`);
    }
  }, [me]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 4000); return () => clearInterval(t); }, [refresh]);

  const mine = useMemo(() => new Map((inbox?.payments ?? []).map((p) => [p.account.toLowerCase(), p])), [inbox]);
  const held = (inbox?.payments ?? []).reduce((s, p) => s + (p.balance > DUST ? p.balance : 0n), 0n);

  return (
    <div className="page">
      <header className="mast">
        <div>
          <h1>Private balance</h1>
          <p className="lede">Get paid at accounts nobody can tie to you. Spend from them without your wallet ever appearing.</p>
        </div>
        <dl className="net">
          <div><dt>Network</dt><dd>{cfg.network}</dd></div>
          <div><dt>Amounts</dt><dd>{cfg.privateAmounts ? "encrypted" : "visible on this chain"}</dd></div>
        </dl>
      </header>

      {!cfg.privateAmounts && (
        <p className="notice">
          This is the local demo. It hides <b>who</b> is paid and <b>who</b> spends. Amounts are plain BNB here and anyone can read them; hiding amounts needs the encrypted-token contracts on BNB testnet, which this screen does not use yet.
        </p>
      )}
      {loadError && <p className="status failed" role="alert">{loadError}</p>}

      <main className="grid">
        <section className="col">
          <Identity me={me} registered={registered} balance={balance} onDone={refresh} />
          <Send disabled={!me} balance={balance} onDone={refresh} />
        </section>

        <section className="col wide">
          <div className="panel">
            <div className="head">
              <h2>Received</h2>
              <span className="total">{inbox ? `${bnb(held)} BNB across ${inbox.payments.filter((p) => p.balance > DUST).length} unspent` : ""}</span>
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
            {inbox && <p className="foot">Checked {inbox.seen} announcements on this device. {inbox.spoofed > 0 && `${inbox.spoofed} forged ones ignored. `}The node only ever sees a request for all of them.</p>}
          </div>

          <div className="panel">
            <div className="head"><h2>What the chain shows</h2><span className="total">last {record?.length ?? 0} payments, everyone's</span></div>
            {!record ? <p className="quiet">Loading…</p> : record.length === 0 ? <p className="quiet">No payments have been announced yet.</p> : (
              <table className="record">
                <thead><tr><th>Block</th><th>Paid by</th><th>One-time account</th><th>Holds</th><th>Belongs to</th></tr></thead>
                <tbody>
                  {record.map((r) => {
                    const own = mine.get(r.oneTimeAccount.toLowerCase());
                    return (
                      <tr key={r.oneTimeAccount + r.block}>
                        <td>{r.block.toString()}</td>
                        <td>{contactName(r.announcer) ?? (r.announcer === walletAddress ? "your wallet" : short(r.announcer))}</td>
                        <td>{short(r.oneTimeAccount)}</td>
                        <td>{bnb(r.balance)}</td>
                        <td>{own ? <Redacted reveal={<span className="stamp">you</span>} /> : <Redacted />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            <p className="foot">Black bars are things no observer can work out. You can lift the ones that are yours.</p>
          </div>
        </section>
      </main>
    </div>
  );
}

function Identity({ me, registered, balance, onDone }: { me?: RecipientKeys; registered?: boolean; balance?: bigint; onDone: () => void }) {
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
        <div><dt>Main wallet</dt><dd>{short(walletAddress)} · {balance === undefined ? "…" : `${bnb(balance)} BNB`}</dd></div>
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

function Send({ disabled, balance, onDone }: { disabled: boolean; balance?: bigint; onDone: () => void }) {
  const [to, setTo] = useState<string>(cfg.contacts[0]?.address ?? "");
  const [amount, setAmount] = useState("0.1");
  const [review, setReview] = useState(false);
  const [job, setJob] = useState<Job>(idle);
  const parsed = useMemo(() => { try { return parseEther(amount); } catch { return undefined; } }, [amount]);
  const problem = !isAddress(to) ? "Enter a wallet address." : !parsed || parsed <= 0n ? "Enter an amount." : balance !== undefined && parsed >= balance ? "That is more than your wallet holds." : undefined;
  const name = isAddress(to) ? contactName(to) ?? short(to) : "";

  const go = async () => {
    setReview(false);
    setJob({ state: "working", note: "Deriving a one-time account and sending…" });
    try {
      const r = await sendFromWallet(to as Address, parsed!);
      setJob({ state: "done", note: <>Sent {bnb(parsed!)} BNB to {name} at one-time account {short(r.oneTimeAccount)}. Only {name} can tell it is theirs.</> });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel">
      <div className="head"><h2>Pay someone</h2></div>
      <label htmlFor="send-to">To</label>
      <RecipientPicker id="send-to" value={to} onChange={(v) => { setTo(v); setReview(false); }} />
      <label htmlFor="send-amount">Amount (BNB)</label>
      <input id="send-amount" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); setReview(false); }} />
      {!review ? (
        <button className="primary" disabled={disabled || !!problem || job.state === "working"} onClick={() => setReview(true)}>Review payment</button>
      ) : (
        <div className="review">
          <dl className="facts">
            <div><dt>You send</dt><dd>{bnb(parsed!)} BNB from {short(walletAddress)}</dd></div>
            <div><dt>It lands at</dt><dd>a new one-time account</dd></div>
            <div><dt>Chain shows</dt><dd>your wallet, the amount, recipient <Redacted width={6} /></dd></div>
            <div><dt>Cost</dt><dd>two network transactions, paid by your wallet</dd></div>
          </dl>
          <p className="explain">This cannot be undone.</p>
          <div className="row"><button className="primary" onClick={go}>Send {bnb(parsed!)} BNB</button><button onClick={() => setReview(false)}>Back</button></div>
        </div>
      )}
      {problem && amount !== "" && to !== "" && <p className="hint">{problem}</p>}
      <Status job={job} />
    </div>
  );
}

function PaymentRow({ n, p, onDone }: { n: number; p: Payment; onDone: () => void }) {
  const [mode, setMode] = useState<"closed" | "person" | "address">("closed");
  const [to, setTo] = useState<string>(cfg.contacts[1]?.address ?? "");
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState<bigint>();
  const [job, setJob] = useState<Job>(idle);
  const empty = p.balance <= DUST;
  const claimed = p.claimedAmount !== undefined ? p.claimedAmount * 10n ** 9n : undefined;

  const open = async (m: "person" | "address") => {
    setMode(m); setJob(idle);
    if (m === "address") setTo(walletAddress);
    else setTo(cfg.contacts[1]?.address ?? "");
    try { const f = await relayerFee(); setFee(f); setAmount(formatEther(p.balance > f ? p.balance - f : 0n)); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const parsed = useMemo(() => { try { return parseEther(amount); } catch { return undefined; } }, [amount]);
  const max = fee !== undefined && p.balance > fee ? p.balance - fee : 0n;
  const problem = fee === undefined ? "Asking the relayer for its fee…" : !isAddress(to) ? "Enter a wallet address." : !parsed || parsed <= 0n ? "Enter an amount." : parsed > max ? `The most this account can send after the fee is ${bnb(max)} BNB.` : undefined;

  const go = async () => {
    setJob({ state: "working", note: "Signing with this account's one-time key and handing to the relayer…" });
    try {
      const r = await spend(p, { kind: mode as "person" | "address", address: to as Address }, parsed!, fee!);
      setJob({ state: "done", note: <>Done. The transaction was submitted by the relayer ({short(r.submittedBy)}), not by your wallet.</> });
      setMode("closed"); onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <li className={empty ? "payment empty" : "payment"}>
      <div className="line">
        <span className="no">No. {n}</span>
        <span className="amt">{bnb(empty ? (claimed ?? 0n) : p.balance)} <small>BNB</small></span>
        <span className="meta">
          {empty ? "spent" : p.spent ? "partly spent" : "unspent"}
          {claimed !== undefined && claimed !== p.balance && !empty && !p.spent && ` · sender said ${bnb(claimed)}`}
        </span>
        {!empty && mode === "closed" && (
          <span className="acts"><button onClick={() => open("person")}>Pay someone</button><button onClick={() => open("address")}>Withdraw</button></span>
        )}
      </div>
      {mode !== "closed" && (
        <div className="review">
          {mode === "person" ? (
            <><label htmlFor={`to-${n}`}>To</label><RecipientPicker id={`to-${n}`} value={to} onChange={setTo} /></>
          ) : (
            <><label htmlFor={`to-${n}`}>To address</label><input id={`to-${n}`} value={to} onChange={(e) => setTo(e.target.value.trim())} spellCheck={false} />
              {to.toLowerCase() === walletAddress.toLowerCase() && <p className="hint">Withdrawing to your own wallet shows publicly that this account paid you.</p>}</>
          )}
          <label htmlFor={`amt-${n}`}>Amount (BNB)</label>
          <input id={`amt-${n}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <dl className="facts">
            <div><dt>Relayer fee</dt><dd>{fee === undefined ? "…" : `${bnb(fee)} BNB, taken from this account`}</dd></div>
            <div><dt>Signed by</dt><dd>this account's one-time key, in your browser</dd></div>
            <div><dt>Chain shows</dt><dd>the relayer submitting, owner <Redacted width={6} /></dd></div>
          </dl>
          {problem && <p className="hint">{problem}</p>}
          <div className="row">
            <button className="primary" disabled={!!problem || job.state === "working"} onClick={go}>{mode === "person" ? "Pay" : "Withdraw"} {parsed && !problem ? `${bnb(parsed)} BNB` : ""}</button>
            <button onClick={() => setMode("closed")}>Cancel</button>
          </div>
        </div>
      )}
      <Status job={job} />
      <details className="where"><summary>Account details</summary><code>{p.account}</code></details>
    </li>
  );
}
