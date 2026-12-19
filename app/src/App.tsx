import { PixelIntro, Statement } from "./PixelMotion.tsx";
import Project from "./Project.tsx";
import Agents from "./Agents.tsx";
import { Redacted, Status, dollar, idle, parseUsd, reason, type Job } from "./ui.tsx";
import LedgerHero, { Landing } from "./LedgerHero.tsx";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatUnits, isAddress, parseUnits, type Address } from "viem";
import { setLang, t, tl, useLang } from "./i18n.tsx";
import type { RecipientKeys } from "../../sdk/src/stealth.ts";
import { FAUCET_AMOUNT, OUTPUTS, USD_DECIMALS, bnb, cfg, connect, contactName, exportSeed, fingerprint, getTestDollars, isRegistered, live, loadIdentity, loadInbox, loadMoney, loadPublicRecord, makePrivate, onWallet, reconnect, register, sendPrivate, short, spend, stipendPerOutput, unlock, usd, walletAddress, walletState, type Money, type Payment, type PublicRow } from "./lib.ts";

/** Sign the permit that lets this wallet read its own amounts, reporting into a status line. */
const useUnlock = () => {
  const [job, setJob] = useState<Job>(idle);
  const go = async () => {
    setJob({ state: "working", note: t("Asking your wallet to sign a read permit…") });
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
        <option value="other">{t("Someone else…")}</option>
      </select>
      {!known && <input aria-label={t("Recipient wallet address")} placeholder={t("0x… wallet address")} value={value} onChange={(e) => onChange(e.target.value.trim())} spellCheck={false} />}
    </div>
  );
}

export default function App() {
  const lang = useLang();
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
  useEffect(() => { const timer = setTimeout(() => setMe(loadIdentity()), 30); return () => clearTimeout(timer); }, []);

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
      setLoadError(live ? t("Cannot reach {0} right now. This page will keep trying.", cfg.network) : t('Cannot reach {0}. Start it with "npm run demo:chain" and this page will reconnect.', cfg.network));
    }
  }, [me, wallet]);
  useEffect(() => { refresh(); const timer = setInterval(refresh, live ? 20000 : 4000); return () => clearInterval(timer); }, [refresh]);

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
        <nav aria-label={t("Ledger")}><a href="#ledger">{t("Ledger")}</a><a href="#project">{t("Project")}</a><a href="#agent-desk">{t("Agents")}</a><a href="#privacy">{t("Docs")}</a><a href="#submission">{t("Hackathon")}</a><a href="https://github.com/brouiht-ui/wraith" target="_blank" rel="noreferrer">GitHub ↗</a><a href="#balance">{t("Open wallet ↗")}</a>
          <button type="button" className="lang" onClick={() => setLang(lang === "zh" ? "en" : "zh")} aria-label={lang === "zh" ? "Switch to English" : "切换到简体中文"}><span aria-current={lang === "zh"}>中文</span><i>/</i><span aria-current={lang === "en"}>EN</span></button></nav>
      </header>
      <Landing paused={paused} toggle={() => setPaused(!paused)} network={loadError ? t("Offline") : cfg.network} />
      <Statement paused={paused} />
      <section className="overview" id="balance" aria-label={t("Balance overview")}>
        <div className="walletTitle"><span>01 / {live ? cfg.network : t("Local demo")}</span><h2>{t("Wallet")}<span>{t(".")}</span></h2><a href="#walkthrough">{t("View instructions ↗")}</a></div>
        <div className="balance">
          <div className="eyebrow">{t("Private wallet balance")}</div>
          <div className="amountLine">
            <button type="button" className="balanceToggle" disabled={!money}
              aria-label={revealed ? t("Hide balance") : t("Reveal balance")} aria-expanded={revealed}
              onClick={async () => { if (revealed) return setRevealed(false); if (await unlocking.go()) { setRevealed(true); refresh(); } }}>
              {money?.privateUsd !== undefined && revealed ? <span className="digits">{dollar(money.privateUsd)}</span> :
                <span className="masked" aria-hidden="true" />}
              <small>tUSD</small>
              <span className="toggleLabel">{revealed ? t("Hide") : t("Show")}</span>
            </button>
          </div>
          <div className="lede">
            <span>{t("Public")} <b>{money ? dollar(money.publicUsd) : "…"}</b></span>
            <span>{t("Received")} <b>{inbox ? revealed ? dollar(held) : "••••" : "…"}</b></span>
          </div>
          <div className="actions">
            {live && !wallet.connected ? <a href="#wallet">{t("Connect wallet")}</a> : <a href="#funds">{t("Add funds")}</a>}
            <a href="#send">{t("Send payment")}</a>
          </div>
          <Status job={unlocking.job} />
        </div>
      </section>
      {live ? <details className="notice">
        <summary>{t("{0} · Play money only. These contracts are unaudited.", cfg.network)}</summary>
        <p>{t("The dollars here are stand-ins anyone can mint, worth nothing. Network fees are real BNB. Do not send real assets to these contracts. Amounts are encrypted by Zama's network; addresses and timing remain visible. Spending from a one-time account opens once the post-quantum signature check is live on this network.")}</p>
      </details> : <details className="notice">
        <summary>{t("Local demo · Test funds only. The local node can read amounts.")}</summary>
        <p>{t("Encryption and signature verification use local test infrastructure. The ledger previews how amounts and recipients appear to a public observer. Addresses and timing remain visible.")}</p>
      </details>}
      {loadError && <p className="status failed" role="alert">{loadError}</p>}

      <div className="chapter" id="ledger"><h2>{t("Ledger")}</h2><a href="#record">{t("Public record ↓")}</a></div>
      <main className="grid">
        <section className="col">
          <Identity me={me} registered={registered} money={money} onDone={refresh} />
          <Funds money={money} onDone={refresh} />
          <Send disabled={!me} money={money} onDone={refresh} />
        </section>

        <section className="col wide">
          <div className="panel" id="received">
            <div className="head">
              <h2>{t("Received")}</h2>
              <span className="total">{inbox ? t("{0} unspent", unspent) : ""}</span>
            </div>
            {!inbox ? <p className="quiet">{live && !wallet.connected ? t("Connect your wallet to look for payments addressed to you.") : t("Reading announcements…")}</p>
              : inbox.payments.length === 0 ? (
                <p className="quiet">
                  <strong>{t("No incoming payments yet. ")}</strong>{registered ? t("Your browser checks for new payments automatically.") : t("Publish your receiving key to get a test payment.")}
                </p>
              ) : (
                <ol className="payments">
                  {inbox.payments.map((p, i) => <PaymentRow key={p.account} n={inbox.payments.length - i} p={p} onDone={refresh} />)}
                </ol>
              )}
            {inbox && (
              <p className="foot">
                {t("Scanned {0} announcements on this device. ", inbox.seen)}
                {inbox.cover.length > 0 && (inbox.cover.length === 1 ? t("1 was an empty decoy addressed to you as cover for someone's payment. ") : t("{0} were empty decoys addressed to you as cover for someone's payment. ", inbox.cover.length))}
                {inbox.spoofed > 0 && (inbox.spoofed === 1 ? t("{0} unmatched entry ignored. ", inbox.spoofed) : t("{0} unmatched entries ignored. ", inbox.spoofed))}
              </p>
            )}
          </div>

          <div className="panel" id="record">
            <div className="head"><h2>{t("Public record")}</h2><span className="total">{t("{0} recent outputs", record?.length ?? 0)}</span></div>
            {!record ? <p className="quiet">{t("Loading…")}</p> : record.length === 0 ? <div className="sample">
                <div className="eyebrow">{t("Example · One payment, four outputs")}</div>
                {Array.from({ length: OUTPUTS }, (_, i) => <div className="sampleRow" key={i}>
                  <span>0{i + 1}</span><span>{t("One-time account")}</span><Redacted width={8} /><Redacted width={5} />
                </div>)}
                <p className="quiet">{t("Live entries will replace this example after the first payment.")}</p>
              </div> : (
              <div className="tableWrap" tabIndex={0} role="region" aria-label={t("Payment outputs")}><table className="record">
                <thead><tr><th>{t("Block")}</th><th>{t("Sender")}</th><th>{t("Account")}</th><th>{t("Amount")}</th><th>{t("Owner")}</th></tr></thead>
                <tbody>
                  {record.map((r, i) => {
                    const own = mine.get(r.oneTimeAccount.toLowerCase());
                    const sameSend = i > 0 && record[i - 1]!.txHash === r.txHash;
                    return (
                      <tr key={r.oneTimeAccount} className={sameSend ? "same" : undefined}>
                        <td>{r.block.toString()}</td>
                        <td>{r.viaRelayer ? t("a relayer") : contactName(r.sender) ?? (r.sender.toLowerCase() === walletAddress.toLowerCase() ? t("your wallet") : short(r.sender))}</td>
                        <td>{short(r.oneTimeAccount)}</td>
                        <td>{own ? <Redacted reveal={own.balance > 0n || own.used ? `$${usd(own.balance)}` : t("$0.00 decoy")} /> : <Redacted />}</td>
                        <td>{own ? <Redacted reveal={<span className="stamp">{t("you")}</span>} width={6} /> : <Redacted width={6} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
            )}
            <p className="foot">{t("Wallet sends create {0} outputs. Relayed spends use a single output. Select a red-underlined bar to reveal your own entry.", OUTPUTS)}</p>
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
      <a className="topX" href="https://x.com/WraithBNB" target="_blank" rel="noopener noreferrer" aria-label={t("Follow @WraithBNB on X")}>X · @WraithBNB ↗</a>
      <a className="topEntry" href="https://www.hackquest.io/projects/WraithBNB-Vlbnv1" target="_blank" rel="noopener noreferrer" aria-label={t("See the Wraith submission to the BNB Chain Privacy Hackathon on HackQuest")}><span>{t("Submitted")}</span>{t("BNB Privacy Hackathon ↗")}</a>
      <button className="topCA" disabled={!CA} onClick={copy} aria-label={CA ? t("Copy contract address") : t("Contract address, not live yet")}>
        <span>CA</span><b>{CA || t("coming soon")}</b>{CA && <small>{copied ? t("copied") : t("copy")}</small>}
      </button>
    </div>
  );
}

function Identity({ me, registered, money, onDone }: { me?: RecipientKeys; registered?: boolean; money?: Money; onDone: () => void }) {
  const [job, setJob] = useState<Job>(idle);
  const [showSeed, setShowSeed] = useState(false);
  const wallet = useSyncExternalStore(onWallet, walletState);
  const join = async () => {
    setJob({ state: "working", note: t("Waiting for your wallet…") });
    try { await connect(); setJob(idle); } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const publish = async () => {
    if (!me) return;
    setJob({ state: "working", note: t("Publishing your receiving key…") });
    try { await register(me); setJob({ state: "done", note: t("Receiving key published.") }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel" id="wallet">
      <div className="head"><h2>{t("Wallet")}</h2></div>
      <dl className="facts">
        <div><dt>{t("Main wallet")}</dt><dd>{wallet.connected ? <>{short(walletAddress)} · {money ? t("{0} BNB for fees", bnb(money.gas)) : "…"}</> : t("not connected")}</dd></div>
        <div><dt>{t("Receiving key")}</dt><dd>{me ? fingerprint(me.metaAddress) : t("preparing…")}</dd></div>
        <div><dt>{t("Published")}</dt><dd>{!wallet.connected ? t("connect to check") : registered === undefined ? t("checking…") : registered ? t("yes") : t("not yet")}</dd></div>
      </dl>
      {!wallet.connected && (
        <>
          <p className="explain">{t("Connect a browser wallet on {0}. Network fees are paid in real BNB; the dollars are play money.", cfg.network)}</p>
          <button className="primary" onClick={join} disabled={job.state === "working"}>{t("Connect wallet")}</button>
        </>
      )}
      {registered === false && (
        <>
          <p className="explain">{t("Publishing links your receiving key to your wallet so others can pay you by address.")}</p>
          <button className="primary" onClick={publish} disabled={!me || job.state === "working"}>{t("Publish receiving key")}</button>
        </>
      )}
      <Status job={job} />
      <details className="seed" onToggle={(e) => setShowSeed((e.target as HTMLDetailsElement).open)}>
        <summary>{t("Back up your private seed")}</summary>
        <p className="explain">{t("This seed lives only in this browser. Anyone who has it can spend everything you receive, and without it your payments are gone.")}</p>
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
  const problem = !parsed || parsed <= 0n ? t("Enter an amount.") : money && parsed > money.publicUsd ? (live && money.publicUsd === 0n ? t("Get test dollars first.") : t("Your wallet holds {0} in public dollars.", usd(money.publicUsd))) : undefined;
  const tap = async () => {
    setJob({ state: "working", note: t("Minting test dollars to your wallet…") });
    try { await getTestDollars(); setJob({ state: "done", note: t("{0} test dollars added. They are public until you make them private.", usd(FAUCET_AMOUNT)) }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const go = async () => {
    setJob({ state: "working", note: t("Converting…") });
    try { await makePrivate(parsed!); setJob({ state: "done", note: t("${0} is now private. You can now send test dollars.", usd(parsed!)) }); onDone(); }
    catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  return (
    <div className="panel" id="funds">
      <div className="head"><h2>{t("Your dollars")}</h2></div>
      <dl className="facts">
        <div><dt>{t("Public")}</dt><dd>{money ? `$${usd(money.publicUsd)}` : "…"} <small>{t("anyone can read this")}</small></dd></div>
        <div><dt>{t("Private")}</dt><dd>{!money ? "…" : money.privateUsd !== undefined ? <><Redacted reveal={`${usd(money.privateUsd)}`} /> <small>{t("tap to reveal")}</small></>
          : <><Redacted /> <button disabled={unlocking.job.state === "working"} onClick={async () => { if (await unlocking.go()) onDone(); }}>{t("Sign to read")}</button></>}</dd></div>
      </dl>
      <Status job={unlocking.job} />
      {live && <><button disabled={!money || job.state === "working"} onClick={tap}>{t("Get ${0} test dollars", usd(FAUCET_AMOUNT))}</button>
        <p className="explain">{t("Play money with an open tap. It has no value.")}</p></>}
      <label htmlFor="wrap-amount">{t("Make private (test dollars)")}</label>
      <input id="wrap-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
      <button className="primary" disabled={!!problem || !money || job.state === "working"} onClick={go}>{parsed && !problem ? t("Make ${0} private", usd(parsed)) : t("Make private")}</button>
      {problem && amount !== "" && <p className="hint">{problem}</p>}
      <p className="explain">{t("This approves the wrapper for the amount entered. The conversion amount is public.")}</p>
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
  const problem = !isAddress(to) ? t("Enter a wallet address.") : !parsed || parsed <= 0n ? t("Enter an amount.")
    : money?.privateUsd !== undefined && parsed > money.privateUsd ? (money.privateUsd === 0n ? t("Make some dollars private first.") : t("You have {0} private.", usd(money.privateUsd))) : undefined;
  const name = isAddress(to) ? contactName(to) ?? short(to) : "";
  const reset = () => setStipend(undefined);

  const review = async () => {
    setJob(idle);
    try { setStipend(await stipendPerOutput()); } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };
  const go = async () => {
    const each = stipend!;
    reset();
    setJob({ state: "working", note: t("Building {0} one-time accounts and sending…", OUTPUTS) });
    try {
      await sendPrivate(to as Address, parsed!, each);
      setJob({ state: "done", note: t("Sent ${0} to {1}. It went out as {2} outputs; one carries the payment.", usd(parsed!), name, OUTPUTS) });
      onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <div className="panel" id="send">
      <div className="head"><h2>{t("Pay someone")}</h2></div>
      <label htmlFor="send-to">{t("To")}</label>
      <RecipientPicker id="send-to" value={to} onChange={(v) => { setTo(v); reset(); }} />
      <label htmlFor="send-amount">{t("Amount (private dollars)")}</label>
      <input id="send-amount" inputMode="decimal" value={amount} onChange={(e) => { setAmount(e.target.value); reset(); }} />
      {stipend === undefined ? (
        <button className="primary" disabled={disabled || !!problem || !money || job.state === "working"} onClick={review}>{t("Review payment")}</button>
      ) : (
        <div className="review">
          <dl className="facts">
            <div><dt>{t("You send")}</dt><dd>{t("${0} to {1}", usd(parsed!), name)}</dd></div>
            <div><dt>{t("It goes out as")}</dt><dd>{t("{0} new one-time accounts: 1 real, {1} empty decoys owned by other users", OUTPUTS, OUTPUTS - 1)}{live && t(" (by the recipient, while nobody else has published a key)")}</dd></div>
            <div><dt>{t("Chain shows")}</dt><dd>{t("your wallet paid {0} accounts, amounts ", OUTPUTS)}<Redacted width={5} />{t(", recipient ")}<Redacted width={6} /></dd></div>
            <div><dt>{t("Fee money")}</dt><dd>{t("{0} BNB, split evenly so each account can pay to move its funds later", bnb(stipend * BigInt(OUTPUTS)))}</dd></div>
          </dl>
          <p className="explain">{t("The first send grants the router ongoing operator access to your test dollars. The send is final and decoy stipends are spent.")}</p>
          <div className="row"><button className="primary" onClick={go}>{t("Send ${0}", usd(parsed!))}</button><button onClick={reset}>{t("Back")}</button></div>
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
  const problem = !isAddress(to) ? t("Enter a wallet address.") : !parsed || parsed <= 0n ? t("Enter an amount.") : parsed > p.balance ? t("This account holds ${0}.", usd(p.balance)) : p.gas === 0n ? t("This account has no fee money left to pay a relayer.") : undefined;

  const go = async () => {
    setJob({ state: "working", note: t("Signing with this account's one-time key and handing to the relayer…") });
    try {
      const r = await spend(p, { kind: mode as "person" | "address", address: to as Address }, parsed!);
      setJob({ state: "done", note: t("Done. The relayer ({0}) submitted it and kept {1} BNB of this account's fee money. Your wallet does not appear.", short(r.submittedBy), bnb(r.fee)) });
      setMode("closed"); onDone();
    } catch (e) { setJob({ state: "failed", note: reason(e) }); }
  };

  return (
    <li className={empty ? "payment empty" : "payment"}>
      <div className="line">
        <span className="no">{t("No. {0}", n)}</span>
        <span className="amt"><small>$</small>{usd(shown)}</span>
        <span className="meta">
          {empty ? t("spent") : p.used ? t("partly spent") : t("unspent")}
          {p.unverified && !empty && t(" · amount from the sender's note")}
          {!empty && !p.used && p.claimedAmount !== undefined && p.claimedAmount !== p.balance && t(" · sender's note said {0}", usd(p.claimedAmount))}
        </span>
        {!empty && mode === "closed" && !live && (
          <span className="acts"><button onClick={() => open("person")}>{t("Pay someone")}</button><button onClick={() => open("address")}>{t("Move to an address")}</button></span>
        )}
      </div>
      {mode !== "closed" && (
        <div className="review">
          {mode === "person" ? (
            <><label htmlFor={`to-${n}`}>{t("To")}</label><RecipientPicker id={`to-${n}`} value={to} onChange={setTo} />
              <p className="hint">{t("Paying onward from a received account goes to one new one-time account, without decoys. Decoys are only added when you pay from your wallet.")}</p></>
          ) : (
            <><label htmlFor={`to-${n}`}>{t("To address")}</label><input id={`to-${n}`} placeholder={t("0x… wallet address")} value={to} onChange={(e) => setTo(e.target.value.trim())} spellCheck={false} />
              <p className="hint">{to.toLowerCase() === walletAddress.toLowerCase() ? t("Moving to your own wallet shows publicly that this account paid you. The local node can read the amount.") : t("It arrives as private dollars. The address is public and the local node can read the amount.")}</p></>
          )}
          <label htmlFor={`amt-${n}`}>{t("Amount (private dollars)")}</label>
          <input id={`amt-${n}`} inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <dl className="facts">
            <div><dt>{t("Relayer fee")}</dt><dd>{t("quoted when you confirm, paid from this account's {0} BNB", bnb(p.gas))}</dd></div>
            <div><dt>{t("Signed by")}</dt><dd>{t("this account's one-time key, in your browser")}</dd></div>
            <div><dt>{t("Chain shows")}</dt><dd>{t("a relayer submitting, amount ")}<Redacted width={5} />{t(", owner ")}<Redacted width={6} /></dd></div>
          </dl>
          {problem && to !== "" && <p className="hint">{problem}</p>}
          <div className="row">
            <button className="primary" disabled={!!problem || job.state === "working"} onClick={go}>{parsed && !problem ? (mode === "person" ? t("Pay ${0}", usd(parsed)) : t("Move ${0}", usd(parsed))) : mode === "person" ? t("Pay") : t("Move")}</button>
            <button onClick={() => setMode("closed")}>{t("Cancel")}</button>
          </div>
        </div>
      )}
      <Status job={job} />
      {live && !empty && <p className="hint">{t("Held in a one-time account only your seed controls. Moving it on opens when the post-quantum signature check is live on this network.")}</p>}
      <details className="where"><summary>{t("Account details")}</summary>
<code>{p.account}</code></details>
    </li>
  );
}
