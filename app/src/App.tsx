import { PixelIntro, Statement } from "./PixelMotion.tsx";
import Project from "./Project.tsx";
import Agents from "./Agents.tsx";
import { Redacted, Status, dollar, idle, parseUsd, reason, type Job } from "./ui.tsx";
import LedgerHero, { Landing } from "./LedgerHero.tsx";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatUnits, isAddress, parseUnits, type Address } from "viem";
import type { RecipientKeys } from "../../sdk/src/stealth.ts";
import { FAUCET_AMOUNT, OUTPUTS, USD_DECIMALS, bnb, cfg, connect, contactName, exportSeed, fingerprint, getTestDollars, isRegistered, live, loadIdentity, loadInbox, loadMoney, loadPublicRecord, makePrivate, onWallet, reconnect, register, sendPrivate, short, spend, stipendPerOutput, unlock, usd, walletAddress, walletState, type Money, type Payment, type PublicRow } from "./lib.ts";

/** Sign the permit that lets this wallet read its own amounts, reporting into a status line. */
const useUnlock = () => {
  const [job, setJob] = useState<Job>(idle);
  const go = async () => {
    setJob({ state: "working", note: "Asking your wallet to sign a read permit…" });
    try { await unlock(); setJob(idle); return true; } catch (e) { setJob({ state: "failed", note: reason(e) }); return false; }
  };
  return { job, go };
};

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
  const [paused, setPaused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [me, setMe] = useState<RecipientKeys>();
  const [registered, setRegistered] = useState<boolean>();
  const [money, setMoney] = useState<Money>();
  const [inbox, setInbox] = useState<Awaited<ReturnType<typeof loadInbox>>>();
  const [record, setRecord] = useState<PublicRow[]>();
  const [loadError, setLoadError] = useState<string>();
  const wallet = useSyncExternalStore(onWallet, walletState);
  const unlocking = useUnlock();
  useEffect(() => { reconnect(); }, []);

  // Deriving the receiving key takes a moment; let the page paint first.
  useEffect(() => { const t = setTimeout(() => setMe(loadIdentity()), 30); return () => clearTimeout(t); }, []);

  const refresh = useCallback(async () => {
    if (!me) return;
    try {
      if (!wallet.connected) {
        setRegistered(undefined); setMoney(undefined); setInbox(undefined);
        setRecord(await loadPublicRecord()); setLoadError(undefined);
        return;
      }
      const [reg, m, box, rec] = await Promise.all([isRegistered(me), loadMoney(), loadInbox(me), loadPublicRecord()]);
      setRegistered(reg); setMoney(m); setInbox(box); setRecord(rec); setLoadError(undefined);
    } catch {
      setLoadError(live ? `Cannot reach ${cfg.network} right now. This page will keep trying.` : `Cannot reach ${cfg.network}. Start it with "npm run demo:chain" and this page will reconnect.`);
    }
  }, [me, wallet]);
  useEffect(() => { refresh(); const t = setInterval(refresh, live ? 20000 : 4000); return () => clearInterval(t); }, [refresh]);

  const mine = useMemo(() => new Map([...(inbox?.payments ?? []), ...(inbox?.cover ?? [])].map((p) => [p.account.toLowerCase(), p])), [inbox]);
  const held = (inbox?.payments ?? []).reduce((s, p) => s + p.balance, 0n);
  const unspent = (inbox?.payments ?? []).filter((p) => p.balance > 0n).length;

  return (
    <div className="page" id="top" data-paused={paused}>
      <PixelIntro />
      <LedgerHero paused={paused} />
      <TopLine />
      <header className="mast">
        <a className="brand" href="#top"><span className="mark" aria-hidden="true" />Wraith</a>
        <nav aria-label="Ledger"><a href="#ledger">Ledger</a><a href="#project">Project</a><a href="#agent-desk">Agents</a><a href="#privacy">Docs</a><a href="#submission">Hackathon</a><a href="https://github.com/brouiht-ui/wraith" target="_blank" rel="noreferrer">GitHub ↗</a><a href="#balance">Open wallet ↗</a></nav>
      </header>
      <Landing paused={paused} toggle={() => setPaused(!paused)} network={loadError ? "Offline" : cfg.network} />
      <Statement paused={paused} />
      <section className="overview" id="balance" aria-label="Balance overview">
        <div className="walletTitle"><span>01 / {live ? cfg.network : "Local demo"}</span><h2>Wallet<span>.</span></h2><a href="#walkthrough">View instructions ↗</a></div>
        <div className="balance">
          <div className="eyebrow">Private wallet balance</div>
          <div className="amountLine">
            <button type="button" className="balanceToggle" disabled={!money}
              aria-label={revealed ? "Hide balance" : "Reveal balance"} aria-expanded={revealed}
              onClick={async () => { if (revealed) return setRevealed(false); if (await unlocking.go()) { setRevealed(true); refresh(); } }}>
              {money?.privateUsd !== undefined && revealed ? <span className="digits">{dollar(money.privateUsd)}</span> :
                <span className="masked" aria-hidden="true" />}
              <small>tUSD</small>
              <span className="toggleLabel">{revealed ? "Hide" : "Show"}</span>
            </button>
          </div>
          <div className="lede">
            <span>Public <b>{money ? dollar(money.publicUsd) : "…"}</b></span>
            <span>Received <b>{inbox ? revealed ? dollar(held) : "••••" : "…"}</b></span>
          </div>
          <div className="actions">
            {live && !wallet.connected ? <a href="#wallet">Connect wallet</a> : <a href="#funds">Add funds</a>}
            <a href="#send">Send payment</a>
          </div>
          <Status job={unlocking.job} />
        </div>
      </section>
      {live ? <details className="notice">
        <summary>{cfg.network} · Play money only. These contracts are unaudited.</summary>
        <p>The dollars here are stand-ins anyone can mint, worth nothing. Network fees are real BNB. Do not send real assets to these contracts. Amounts are encrypted by Zama's network; addresses and timing remain visible. Spending from a one-time account opens once the post-quantum signature check is live on this network.</p>
      </details> : <details className="notice">
        <summary>Local demo · Test funds only. The local node can read amounts.</summary>
        <p>Encryption and signature verification use local test infrastructure. The ledger previews how amounts and recipients appear to a public observer. Addresses and timing remain visible.</p>
      </details>}
      {loadError && <p className="status failed" role="alert">{loadError}</p>}

      <div className="chapter" id="ledger"><h2>Ledger</h2><a href="#record">Public record ↓</a></div>
      <main className="grid">
        <section className="col">
          <Identity me={me} registered={registered} money={money} onDone={refresh} />
          <Funds money={money} onDone={refresh} />
          <Send disabled={!me} money={money} onDone={refresh} />
        </section>

        <section className="col wide">
          <div className="panel" id="received">
            <div className="head">
              <h2>Received</h2>
              <span className="total">{inbox ? `${unspent} unspent` : ""}</span>
            </div>
            {!inbox ? <p className="quiet">{live && !wallet.connected ? "Connect your wallet to look for payments addressed to you." : "Reading announcements…"}</p>
              : inbox.payments.length === 0 ? (
                <p className="quiet">
                  <strong>No incoming payments yet.</strong> {registered ? "Your browser checks for new payments automatically." : "Publish your receiving key to get a test payment."}
                </p>
              ) : (
                <ol className="payments">
                  {inbox.payments.map((p, i) => <PaymentRow key={p.account} n={inbox.payments.length - i} p={p} onDone={refresh} />)}
                </ol>
              )}
            {inbox && (
              <p className="foot">
                Scanned {inbox.seen} announcements on this device. {inbox.cover.length > 0 && `${inbox.cover.length === 1 ? "1 was an empty decoy" : `${inbox.cover.length} were empty decoys`} addressed to you as cover for someone's payment. `}
                {inbox.spoofed > 0 && `${inbox.spoofed} unmatched ${inbox.spoofed === 1 ? "entry" : "entries"} ignored. `}
              </p>
            )}
          </div>

          <div className="panel" id="record">
            <div className="head"><h2>Public record</h2><span className="total">{record?.length ?? 0} recent outputs</span></div>
            {!record ? <p className="quiet">Loading…</p> : record.length === 0 ? <div className="sample">
                <div className="eyebrow">Example · One payment, four outputs</div>
                {Array.from({ length: OUTPUTS }, (_, i) => <div className="sampleRow" key={i}>
                  <span>0{i + 1}</span><span>One-time account</span><Redacted width={8} /><Redacted width={5} />
                </div>)}
                <p className="quiet">Live entries will replace this example after the first payment.</p>
              </div> : (
              <div className="tableWrap" tabIndex={0} role="region" aria-label="Payment outputs"><table className="record">
                <thead><tr><th>Block</th><th>Sender</th><th>Account</th><th>Amount</th><th>Owner</th></tr></thead>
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
              </table></div>
            )}
            <p className="foot">Wallet sends create {OUTPUTS} outputs. Relayed spends use a single output. Select a red-underlined bar to reveal your own entry.</p>
          </div>
        </section>
      </main>
      <Agents money={money} onDone={refresh} />
      <Project />
    </div>
  );
}

/** Token contract address. Empty until there is one; the slot then shows it and copies on click. */
const CA = "";
function TopLine() {
  const [copied, setCopied] = useState(false);
  const copy = async () => { await navigator.clipboard.writeText(CA); setCopied(true); setTimeout(() => setCopied(false), 1500); };
  return (
    <div className="topline">
      <a className="topX" href="https://x.com/WraithBNB" target="_blank" rel="noopener noreferrer" aria-label="Follow @WraithBNB on X">X · @WraithBNB ↗</a>
      <a className="topEntry" href="https://www.hackquest.io/projects/WraithBNB-Vlbnv1" target="_blank" rel="noopener noreferrer" aria-label="See the Wraith submission to the BNB Chain Privacy Hackathon on HackQuest"><span>Submitted</span>BNB Privacy Hackathon ↗</a>
      <button className="topCA" disabled={!CA} onClick={copy} aria-label={CA ? "Copy contract address" : "Contract address, not live yet"}>
        <span>CA</span><b>{CA || "coming soon"}</b>{CA && <small>{copied ? "copied" : "copy"}</small>}
      </button>
    </div>
  );
}

function Identity({ me, registered, money, onDone }: { me?: RecipientKeys; registered?: boolean; money?: Money; onDone: () => void }) {
  const [job, setJob] = useState<Job>(idle);
  const [showSeed, setShowSeed] = useState(false);
  const wallet = useSyncExternalStore(onWallet, walletState);
  const join = async () => {
    setJob({ state: "working", note: "Waiting for your wallet…" });
    try { await connect(); setJob(idle); } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const publish = async () => {
    if (!me) return;
    setJob({ state: "working", note: "Publishing your receiving key…" });
    try { await register(me); setJob({ state: "done", note: "Receiving key published." }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel" id="wallet">
      <div className="head"><h2>Wallet</h2></div>
      <dl className="facts">
        <div><dt>Main wallet</dt><dd>{wallet.connected ? <>{short(walletAddress)} · {money ? `${bnb(money.gas)} BNB for fees` : "…"}</> : "not connected"}</dd></div>
        <div><dt>Receiving key</dt><dd>{me ? fingerprint(me.metaAddress) : "preparing…"}</dd></div>
        <div><dt>Published</dt><dd>{!wallet.connected ? "connect to check" : registered === undefined ? "checking…" : registered ? "yes" : "not yet"}</dd></div>
      </dl>
      {!wallet.connected && (
        <>
          <p className="explain">Connect a browser wallet on {cfg.network}. Network fees are paid in real BNB; the dollars are play money.</p>
          <button className="primary" onClick={join} disabled={job.state === "working"}>Connect wallet</button>
        </>
      )}
      {registered === false && (
        <>
          <p className="explain">Publishing links your receiving key to your wallet so others can pay you by address.</p>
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
  const unlocking = useUnlock();
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  const problem = !parsed || parsed <= 0n ? "Enter an amount." : money && parsed > money.publicUsd ? (live && money.publicUsd === 0n ? "Get test dollars first." : `Your wallet holds ${usd(money.publicUsd)} in public dollars.`) : undefined;
  const tap = async () => {
    setJob({ state: "working", note: "Minting test dollars to your wallet…" });
    try { await getTestDollars(); setJob({ state: "done", note: `${usd(FAUCET_AMOUNT)} test dollars added. They are public until you make them private.` }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const go = async () => {
    setJob({ state: "working", note: "Converting…" });
    try { await makePrivate(parsed!); setJob({ state: "done", note: `$${usd(parsed!)} is now private. You can now send test dollars.` }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel" id="funds">
      <div className="head"><h2>Your dollars</h2></div>
      <dl className="facts">
        <div><dt>Public</dt><dd>{money ? `$${usd(money.publicUsd)}` : "…"} <small>anyone can read this</small></dd></div>
        <div><dt>Private</dt><dd>{!money ? "…" : money.privateUsd !== undefined ? <><Redacted reveal={`${usd(money.privateUsd)}`} /> <small>tap to reveal</small></>
          : <><Redacted /> <button disabled={unlocking.job.state === "working"} onClick={async () => { if (await unlocking.go()) onDone(); }}>Sign to read</button></>}</dd></div>
      </dl>
      <Status job={unlocking.job} />
      {live && <><button disabled={!money || job.state === "working"} onClick={tap}>Get ${usd(FAUCET_AMOUNT)} test dollars</button>
        <p className="explain">Play money with an open tap. It has no value.</p></>}
      <label htmlFor="wrap-amount">Make private (test dollars)</label>
      <input id="wrap-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      <button className="primary" disabled={!!problem || !money || job.state === "working"} onClick={go}>Make {parsed && !problem ? `$${usd(parsed)}` : ""} private</button>
      {problem && amount !== "" && <p className="hint">{problem}</p>}
      <p className="explain">This approves the wrapper for the amount entered. The conversion amount is public.</p>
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
    : money?.privateUsd !== undefined && parsed > money.privateUsd ? (money.privateUsd === 0n ? "Make some dollars private first." : `You have ${usd(money.privateUsd)} private.`) : undefined;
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
      setJob({ state: "done", note: <>Sent ${usd(parsed!)} to {name}. It went out as {OUTPUTS} outputs; one carries the payment.</> });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel" id="send">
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
            <div><dt>It goes out as</dt><dd>{OUTPUTS} new one-time accounts: 1 real, {OUTPUTS - 1} empty decoys owned by other users{live && " (by the recipient, while nobody else has published a key)"}</dd></div>
            <div><dt>Chain shows</dt><dd>your wallet paid {OUTPUTS} accounts, amounts <Redacted width={5} />, recipient <Redacted width={6} /></dd></div>
            <div><dt>Fee money</dt><dd>{bnb(stipend * BigInt(OUTPUTS))} BNB, split evenly so each account can pay to move its funds later</dd></div>
          </dl>
          <p className="explain">The first send grants the router ongoing operator access to your test dollars. The send is final and decoy stipends are spent.</p>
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
          {p.unverified && !empty && " · amount from the sender's note"}
          {!empty && !p.used && p.claimedAmount !== undefined && p.claimedAmount !== p.balance && ` · sender's note said ${usd(p.claimedAmount)}`}
        </span>
        {!empty && mode === "closed" && !live && (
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
              <p className="hint">{to.toLowerCase() === walletAddress.toLowerCase() ? "Moving to your own wallet shows publicly that this account paid you. The local node can read the amount." : "It arrives as private dollars. The address is public and the local node can read the amount."}</p></>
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
      {live && !empty && <p className="hint">Held in a one-time account only your seed controls. Moving it on opens when the post-quantum signature check is live on this network.</p>}
      <details className="where"><summary>Account details</summary><code>{p.account}</code></details>
    </li>
  );
}
