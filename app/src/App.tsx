import { PixelIntro, Statement } from "./PixelMotion.tsx";
import Project from "./Project.tsx";
import Agents from "./Agents.tsx";
import { Redacted, Status, dollar, idle, parseUsd, reason, type Job } from "./ui.tsx";
import LedgerHero, { Landing } from "./LedgerHero.tsx";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { formatUnits, isAddress, parseUnits, type Address } from "viem";
import { locale, setLang, t, tl, useLang } from "./i18n.tsx";
import type { RecipientKeys } from "../../sdk/src/stealth.ts";
import { FAUCET_AMOUNT, OUTPUTS, USD_DECIMALS, bnb, cfg, connect, contactName, ensureNetwork, exportSeed, fingerprint, getTestDollars, keyStatus, live, loadIdentity, loadInbox, loadMoney, loadNotes, loadPublicRecord, makePrivate, NOTE_MAX_BYTES, noteBytes, onWallet, onWallets, privateBalance, reconnect, register, sendNote, sendPrivate, sentNotes, short, spend, stipendPerOutput, unlock, usd, walletAddress, walletState, wallets, type InNote, type KeyStatus, type Money, type Payment, type PublicRow } from "./lib.ts";

/** Sign the permit that lets this wallet read its own amounts, reporting into a status line. */
const useUnlock = () => {
  const [job, setJob] = useState<Job>(idle);
  const go = async () => {
    setJob({ state: "working", note: () => t("Asking your wallet to sign a read permit…") });
    try { await unlock(); setJob(idle); return true; } catch (e) { setJob({ state: "failed", note: () => reason(e) }); return false; }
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

type Inbox = Awaited<ReturnType<typeof loadInbox>>;
/** What the page knows about one wallet. Kept with the address it belongs to, so it can never be shown for another. */
type Books = { owner: Address; key?: KeyStatus; money?: Money; inbox?: Inbox; notes?: { notes: InNote[]; seen: number } };
const skip = Promise.resolve(undefined);
/** How many refreshes in a row may fail before the page says the chain is unreachable. */
const MISSES = 3;

export default function App() {
  const lang = useLang();
  const [paused, setPaused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [identity, setIdentity] = useState<{ owner: Address; keys: RecipientKeys }>();
  const [keyProblem, setKeyProblem] = useState<unknown>();
  const [books, setBooks] = useState<Books>();
  const [record, setRecord] = useState<PublicRow[]>();
  const [offline, setOffline] = useState(false);
  const wallet = useSyncExternalStore(onWallet, walletState);
  const unlocking = useUnlock();
  useEffect(() => { reconnect(); }, []);

  // Everything below is for the account the wallet is on now. After a switch, what was loaded for
  // the previous account stops matching and is not shown.
  const owner = wallet.connected ? wallet.address : undefined;
  const me = identity && identity.owner === owner ? identity.keys : undefined;
  const mineNow = books && books.owner === owner ? books : undefined;
  const money = mineNow?.money, inbox = mineNow?.inbox, registered = mineNow?.key, notes = mineNow?.notes;
  const myNotes = useMemo(() => new Set((notes?.notes ?? []).map((n) => `${n.txHash}-${n.logIndex}`)), [notes]);
  useEffect(() => { setRevealed(false); }, [owner]);

  // Each wallet has its own receiving key. Deriving it takes a moment, so the page paints first.
  // Finding the key can need one read from the chain; if that fails it is tried again.
  useEffect(() => {
    if (!owner) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const keys = await loadIdentity(owner);
        if (!stop) { setIdentity({ owner, keys }); setKeyProblem(undefined); }
      } catch (e) {
        if (!stop) { setKeyProblem(e); timer = setTimeout(load, 5000); }
      }
    };
    setKeyProblem(undefined);
    timer = setTimeout(load, 30);
    return () => { stop = true; clearTimeout(timer); };
  }, [owner]);

  const started = useRef(0), landed = useRef(0), misses = useRef(0);
  const refresh = useCallback(async () => {
    const n = ++started.current;
    // Each read stands alone: one that fails leaves its last good answer on screen and does not
    // take the others down with it.
    const [rec, m, key, box, got] = await Promise.allSettled([
      loadPublicRecord(),
      owner ? loadMoney(owner) : skip,
      owner && me ? keyStatus(me, owner) : skip,
      owner && me ? loadInbox(me) : skip,
      owner && me ? loadNotes(me) : skip,
    ]);
    // Dropped: an answer for an account the wallet has since left, and one overtaken by a newer refresh.
    const now = walletState();
    if ((now.connected ? now.address : undefined) !== owner || n < landed.current) return;
    landed.current = n;
    if (rec.status === "fulfilled") setRecord(rec.value);
    if (owner) setBooks((old) => ({
      ...(old?.owner === owner ? old : { owner }),
      ...(m.status === "fulfilled" && m.value ? { money: m.value } : {}),
      ...(key.status === "fulfilled" && key.value ? { key: key.value } : {}),
      ...(box.status === "fulfilled" && box.value ? { inbox: box.value } : {}),
      ...(got.status === "fulfilled" && got.value ? { notes: got.value } : {}),
    }));
    // Public nodes drop the odd request. Only several failed refreshes in a row mean the chain is out of reach.
    misses.current = [rec, m, key, box, got].some((r) => r.status === "rejected") ? misses.current + 1 : 0;
    setOffline(misses.current >= MISSES);
  }, [me, owner, wallet.unlocked]);
  useEffect(() => {
    let stop = false, running = false;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      running = true;
      // A tab nobody is looking at does not spend the public nodes' request allowance.
      if (!document.hidden) await refresh();
      running = false;
      // After a miss the next try comes sooner, so a dropped request is put right in seconds.
      if (!stop) timer = setTimeout(loop, misses.current > 0 && misses.current < MISSES ? 3000 : live ? 20000 : 4000);
    };
    const wake = () => { if (!document.hidden && !running && !stop) { clearTimeout(timer); void loop(); } };
    void loop();
    document.addEventListener("visibilitychange", wake);
    return () => { stop = true; clearTimeout(timer); document.removeEventListener("visibilitychange", wake); };
  }, [refresh]);

  const mine = useMemo(() => new Map([...(inbox?.payments ?? []), ...(inbox?.cover ?? [])].map((p) => [p.account.toLowerCase(), p])), [inbox]);
  const held = (inbox?.payments ?? []).reduce((s, p) => s + p.balance, 0n);
  const unspent = (inbox?.payments ?? []).filter((p) => p.balance > 0n).length;
  // On a public network the amounts in the inbox are what senders wrote, not balances this page could read.
  const claimed = (inbox?.payments ?? []).some((p) => p.unverified);
  const submitter = (r: PublicRow) => r.via === "agent" ? t("an agent payment") : r.via === "relayed" ? t("a relayer")
    : contactName(r.sender) ?? (r.sender.toLowerCase() === walletAddress.toLowerCase() ? t("your wallet") : short(r.sender));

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
      <Landing paused={paused} toggle={() => setPaused(!paused)} network={offline ? t("Offline") : cfg.network} />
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
            <span>{claimed ? t("Received, as senders state") : t("Received")} <b>{inbox ? revealed ? dollar(held) : "••••" : "…"}</b></span>
          </div>
          <div className="actions">
            {live && !wallet.connected ? <a href="#wallet">{t("Connect wallet")}</a> : <a href="#funds">{t("Add funds")}</a>}
            <a href="#send">{t("Send payment")}</a>
          </div>
          <Status job={unlocking.job} />
        </div>
      </section>
      {!live && <details className="notice">
        <summary>{t("Local demo · Test funds only. The local node can read amounts.")}</summary>
        <p>{t("Encryption and signature verification use local test infrastructure. The ledger previews how amounts and recipients appear to a public observer. Addresses and timing remain visible.")}</p>
      </details>}
      {offline && <p className="status failed" role="alert">{live ? t("Cannot reach {0} right now. This page will keep trying.", cfg.network) : t('Cannot reach {0}. Start it with "npm run demo:chain" and this page will reconnect.', cfg.network)}</p>}

      <div className="chapter" id="ledger"><h2>{t("Ledger")}</h2><a href="#record">{t("Public record ↓")}</a></div>
      <main className="grid">
        <section className="col">
          <Identity me={me} keyProblem={keyProblem} registered={registered} money={money} onDone={refresh} />
          <Funds money={money} onDone={refresh} />
          <Send disabled={!me} money={money} onDone={refresh} />
          <SendNote money={money} onDone={refresh} />
        </section>

        <section className="col wide">
          <div className="panel" id="received">
            <div className="head">
              <h2>{t("Received")}</h2>
              <span className="total">{inbox ? claimed ? t("{0} not verified", unspent) : t("{0} unspent", unspent) : ""}</span>
            </div>
            {!inbox ? <p className="quiet">{live && !wallet.connected ? t("Connect your wallet to look for payments addressed to you.") : t("Reading announcements…")}</p>
              : inbox.payments.length === 0 ? (
                <p className="quiet">
                  <strong>{t("No incoming payments yet. ")}</strong>{registered ? t("Your browser checks for new payments automatically.") : t("Publish your receiving key to start receiving payments.")}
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

          <Notes owner={owner} received={notes} registered={registered} />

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
                    // A note moves no money and names no account: the chain shows only that this wallet sent one.
                    if (r.note) return (
                      <tr key={r.id}>
                        <td>{r.block.toString()}</td>
                        <td>{submitter(r)}</td>
                        <td>{t("private note")}</td>
                        <td>{t("none")}</td>
                        <td>{myNotes.has(r.id) ? <Redacted reveal={<span className="stamp">{t("you")}</span>} width={6} /> : <Redacted width={6} />}</td>
                      </tr>
                    );
                    return (
                      <tr key={r.id} className={sameSend ? "same" : undefined}>
                        <td>{r.block.toString()}</td>
                        <td>{submitter(r)}</td>
                        <td>{short(r.oneTimeAccount)}</td>
                        <td>{own ? <Redacted reveal={own.nothingArrived ? t("nothing arrived") : own.unverified && own.balance > 0n ? t("sender says ${0}", usd(own.balance)) : own.balance > 0n || own.used ? `$${usd(own.balance)}` : t("$0.00 decoy")} /> : <Redacted />}</td>
                        <td>{own ? <Redacted reveal={<span className="stamp">{t("you")}</span>} width={6} /> : <Redacted width={6} />}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table></div>
            )}
            <p className="foot">{t("Wallet sends and agent payments create {0} outputs. Relayed spends use a single output. Select a red-underlined bar to reveal your own entry.", OUTPUTS)}</p>
          </div>
        </section>
      </main>
      <Agents money={money} onDone={refresh} />
      <Project />
    </div>
  );
}

/** Token contract address. Empty until there is one; the slot then shows it and copies on click. */
const CA = "0x4Da9edC0554Fd2413327e3547d5E7D9d13877777";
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

function Identity({ me, keyProblem, registered, money, onDone }: { me?: RecipientKeys; keyProblem?: unknown; registered?: KeyStatus; money?: Money; onDone: () => void }) {
  const [job, setJob] = useState<Job>(idle);
  const [showSeed, setShowSeed] = useState(false);
  const wallet = useSyncExternalStore(onWallet, walletState);
  const choices = useSyncExternalStore(onWallets, wallets);
  const join = async (id?: string) => {
    setJob({ state: "working", note: () => t("Waiting for your wallet…") });
    try { await connect(id); setJob(idle); } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  const move = async () => {
    setJob({ state: "working", note: () => t("Waiting for your wallet…") });
    try { await ensureNetwork(); setJob(idle); } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  const publish = async () => {
    if (!me) return;
    setJob({ state: "working", note: () => t("Publishing your receiving key…") });
    try { await register(me); setJob({ state: "done", note: () => t("Receiving key published.") }); onDone(); }
    catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  const busy = job.state === "working";
  return (
    <div className="panel" id="wallet">
      <div className="head"><h2>{t("Wallet")}</h2></div>
      <dl className="facts">
        <div><dt>{t("Main wallet")}</dt><dd>{wallet.connected ? <>{short(wallet.address)} · {money ? t("{0} BNB for fees", bnb(money.gas)) : "…"}</> : t("not connected")}</dd></div>
        <div><dt>{t("Receiving key")}</dt><dd>{!wallet.connected ? t("connect to see") : me ? fingerprint(me.metaAddress) : keyProblem !== undefined ? t("waiting for the chain…") : t("preparing…")}</dd></div>
        <div><dt>{t("Published")}</dt><dd>{!wallet.connected ? t("connect to check") : registered === undefined ? t("checking…") : registered === "this" ? t("yes") : registered === "other" ? t("a different key") : t("not yet")}</dd></div>
      </dl>
      {!wallet.connected && (
        <>
          <p className="explain">{t("Connect a browser wallet on {0}. Network fees are paid in BNB.", cfg.network)}</p>
          {choices.length > 1
            ? <div className="row">{choices.map((w) => <button key={w.id} onClick={() => join(w.id)} disabled={busy}>{w.name}</button>)}</div>
            : <button className="primary" onClick={() => join()} disabled={busy}>{t("Connect wallet")}</button>}
        </>
      )}
      {wallet.connected && !wallet.chainOk && (
        <>
          <p className="hint">{t("Your wallet is on another network. Balances still load, but nothing can be sent until it is on {0}.", cfg.network)}</p>
          <button onClick={move} disabled={busy}>{t("Switch to {0}", cfg.network)}</button>
        </>
      )}
      {wallet.connected && keyProblem !== undefined && !me && <p className="hint">{reason(keyProblem)}</p>}
      {registered === "none" && (
        <>
          <p className="explain">{t("Publishing links your receiving key to your wallet so others can pay you by address.")}</p>
          <button className="primary" onClick={publish} disabled={!me || busy}>{t("Publish receiving key")}</button>
        </>
      )}
      {registered === "other" && (
        <>
          <p className="explain">{t("This wallet has already published a different receiving key, from another browser or an earlier seed. Payments go to that key and this browser cannot open them. Publishing the key shown here replaces it for new payments only; earlier ones stay with the old seed.")}</p>
          <button onClick={publish} disabled={!me || busy}>{t("Publish this key instead")}</button>
        </>
      )}
      <Status job={job} />
      {wallet.connected && me && <details className="seed" onToggle={(e) => setShowSeed((e.target as HTMLDetailsElement).open)}>
        <summary>{t("Back up your private seed")}</summary>
        <p className="explain">{t("This seed lives only in this browser and belongs to this wallet alone. Anyone who has it can spend everything you receive, and without it your payments are gone.")}</p>
        {showSeed && <code className="seedval">{exportSeed(wallet.address)}</code>}
      </details>}
    </div>
  );
}

function Funds({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [amount, setAmount] = useState("1000");
  const [job, setJob] = useState<Job>(idle);
  const unlocking = useUnlock();
  const wallet = useSyncExternalStore(onWallet, walletState);
  const parsed = useMemo(() => parseUsd(amount), [amount]);
  // Without BNB every button here would open the wallet only for it to refuse.
  const stuck = live && !wallet.connected ? t("Connect your wallet first, under Wallet.") : live && money && money.gas === 0n ? t("Your wallet holds no BNB. Each step here pays a small network fee in BNB.") : undefined;
  const problem = !parsed || parsed <= 0n ? t("Enter an amount.") : money && parsed > money.publicUsd ? (live && money.publicUsd === 0n ? t("Get tUSD first.") : t("Your wallet holds {0} in public dollars.", usd(money.publicUsd))) : undefined;
  const tap = async () => {
    setJob({ state: "working", note: () => t("Minting tUSD to your wallet…") });
    try { await getTestDollars(); setJob({ state: "done", note: () => t("{0} tUSD added. It is public until you make it private.", usd(FAUCET_AMOUNT)) }); onDone(); }
    catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  const go = async () => {
    const moved = parsed!;
    setJob({ state: "working", note: () => t("Converting. Your wallet may ask twice: once to approve, once to convert…") });
    try { await makePrivate(moved); setJob({ state: "done", note: () => t("${0} is now private. You can now send it.", usd(moved)) }); onDone(); }
    catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  return (
    <div className="panel" id="funds">
      <div className="head"><h2>{t("Your dollars")}</h2></div>
      <dl className="facts">
        <div><dt>{t("Public")}</dt><dd>{money ? `$${usd(money.publicUsd)}` : "…"} <small>{t("anyone can read this")}</small></dd></div>
        <div><dt>{t("Private")}</dt><dd>{!money ? "…" : money.privateUsd !== undefined ? <><Redacted reveal={`${usd(money.privateUsd)}`} /> <small>{t("tap to reveal")}</small></>
          : wallet.unlocked && money.privateProblem !== undefined ? <><Redacted /> <button onClick={onDone}>{t("Try again")}</button></>
          : <><Redacted /> <button disabled={unlocking.job.state === "working"} onClick={async () => { if (await unlocking.go()) onDone(); }}>{t("Sign to read")}</button></>}</dd></div>
      </dl>
      {/* The permit was signed but the amount did not come back: say why, instead of a button that does nothing. */}
      {wallet.unlocked && money?.privateUsd === undefined && money?.privateProblem !== undefined && <p className="hint">{reason(money.privateProblem)}</p>}
      <Status job={unlocking.job} />
      {stuck && <p className="hint">{stuck}</p>}
      {live && <><button disabled={!money || job.state === "working"} onClick={tap}>{t("Get {0} tUSD", usd(FAUCET_AMOUNT))}</button>
        <p className="explain">{t("tUSD can be minted freely from this page.")}</p></>}
      <label htmlFor="wrap-amount">{t("Make private (tUSD)")}</label>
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
  const fees = stipend === undefined ? undefined : stipend * BigInt(OUTPUTS);
  const problem = !isAddress(to) ? t("Enter a wallet address.") : !parsed || parsed <= 0n ? t("Enter an amount.")
    : money && fees !== undefined && money.gas <= fees ? t("Your wallet holds {0} BNB. This payment hands out {1} BNB in fee money and pays a network fee on top.", bnb(money.gas), bnb(fees))
    : money?.privateUsd !== undefined && parsed > money.privateUsd ? (money.privateUsd === 0n ? t("Make some dollars private first.") : t("You have {0} private.", usd(money.privateUsd))) : undefined;
  const name = isAddress(to) ? contactName(to) ?? short(to) : "";
  const reset = () => setStipend(undefined);

  // A payment the balance cannot cover still goes through on chain and moves nothing. So the
  // balance has to be readable before anything is sent: this asks for the read permit if it is
  // not signed yet, reads the balance now, and stops here when it is short or cannot be read.
  const review = async () => {
    const want = parsed!;
    setJob({ state: "working", note: () => t("Reading your private balance…") });
    try {
      const have = await privateBalance();
      if (have < want) return setJob({ state: "failed", note: () => have === 0n ? t("Make some dollars private first.") : t("You have {0} private.", usd(have)) });
      setStipend(await stipendPerOutput());
      setJob(idle);
    } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  const go = async () => {
    const each = stipend!, sent = parsed!, who = name;
    reset();
    setJob({ state: "working", note: () => t("Building {0} one-time accounts and sending…", OUTPUTS) });
    try {
      const r = await sendPrivate(to as Address, sent, each, () => setJob({ state: "working", note: () => t("Mined. Checking that the amount left your private balance…") }));
      // Only what was read back is stated. The chain accepts a transfer that moved nothing.
      if (r.moved === sent) setJob({ state: "done", note: () => t("Sent ${0} to {1}: your private balance went down by that amount. It went out as {2} outputs; one carries the payment.", usd(sent), who, OUTPUTS) });
      else if (r.moved === 0n) setJob({ state: "failed", note: () => t("The transaction was mined but no dollars moved: your private balance is unchanged. The fee money was spent. Check your balance and try again.") });
      else setJob({ state: "done", note: () => t("The transaction was mined, but this page could not confirm that ${0} left your private balance. Read your balance before sending again.", usd(sent)) });
      onDone();
    } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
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
          <p className="explain">{t("The first send grants the router ongoing operator access to your tUSD. The send is final and decoy stipends are spent.")}</p>
          <div className="row"><button className="primary" disabled={!!problem} onClick={go}>{t("Send ${0}", usd(parsed!))}</button><button onClick={reset}>{t("Back")}</button></div>
        </div>
      )}
      {problem && amount !== "" && to !== "" && <p className="hint">{problem}</p>}
      <Status job={job} />
    </div>
  );
}

function SendNote({ money, onDone }: { money?: Money; onDone: () => void }) {
  const [to, setTo] = useState<string>(cfg.contacts[0]?.address ?? "");
  const [text, setText] = useState("");
  const [job, setJob] = useState<Job>(idle);
  const wallet = useSyncExternalStore(onWallet, walletState);
  const size = useMemo(() => noteBytes(text), [text]);
  const stuck = live && !wallet.connected ? t("Connect your wallet first, under Wallet.") : live && money && money.gas === 0n ? t("Your wallet holds no BNB. Sending a note pays a small network fee in BNB.") : undefined;
  const problem = !isAddress(to) ? t("Enter a wallet address.") : text.trim() === "" ? t("Write a note.") : size > NOTE_MAX_BYTES ? t("That note is too long.") : undefined;
  const go = async () => {
    const who = contactName(to as Address) ?? short(to);
    setJob({ state: "working", note: () => t("Sealing the note in your browser and sending…") });
    try {
      await sendNote(to as Address, text);
      setText("");
      setJob({ state: "done", note: () => t("Note sent to {0}. Only their receiving key can open it.", who) });
      onDone();
    } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };
  return (
    <div className="panel" id="note">
      <div className="head"><h2>{t("Send a private note")}</h2></div>
      <p className="explain first">{t("A short text only the recipient can read, sealed with post-quantum encryption in your browser. No money moves.")}</p>
      <label htmlFor="note-to">{t("Recipient")}</label>
      <RecipientPicker id="note-to" value={to} onChange={setTo} />
      <label htmlFor="note-text">{t("Note")}</label>
      <textarea id="note-text" rows={4} value={text} onChange={(e) => setText(e.target.value)} placeholder={t("Write a note…")} />
      <p className="count" data-over={size > NOTE_MAX_BYTES}>{t("{0} of {1} bytes", size, NOTE_MAX_BYTES)}</p>
      <button className="primary" disabled={!!problem || !!stuck || job.state === "working"} onClick={go}>{t("Send note")}</button>
      {stuck && <p className="hint">{stuck}</p>}
      {!stuck && problem && text !== "" && to !== "" && <p className="hint">{problem}</p>}
      <p className="explain">{t("The chain shows that your wallet sent a note, and when. It does not show who it is for or what it says. The recipient must have published a receiving key.")}</p>
      <Status job={job} />
    </div>
  );
}

function Notes({ owner, received, registered }: { owner?: Address; received?: { notes: InNote[]; seen: number }; registered?: KeyStatus }) {
  const sent = owner ? sentNotes(owner) : [];
  const when = (at?: number) => (at ? new Date(at).toLocaleString(locale(), { dateStyle: "medium", timeStyle: "short" }) : "");
  return (
    <div className="panel" id="notes">
      <div className="head"><h2>{t("Private notes")}</h2><span className="total">{received ? t("{0} received", received.notes.length) : ""}</span></div>
      {!owner ? <p className="quiet">{t("Connect your wallet to read notes addressed to you.")}</p>
        : !received ? <p className="quiet">{t("Reading notes…")}</p>
        : received.notes.length === 0 ? <p className="quiet"><strong>{t("No notes yet. ")}</strong>{registered === "this" ? t("Anyone can send you one by your wallet address.") : registered === "other" ? t("Notes go to the key this wallet published elsewhere, and this browser cannot open them.") : t("Publish your receiving key so others can send you notes.")}</p>
        : <ol className="notes">{received.notes.map((n) => (
            <li key={`${n.txHash}-${n.logIndex}`}><div className="line"><span className="stamp">{t("from")}</span><span className="who">{contactName(n.from) ?? short(n.from)}</span><span className="meta">{when(n.at)}</span></div><p>{n.text}</p></li>
          ))}</ol>}
      {sent.length > 0 && <details className="where"><summary>{t("Notes you sent ({0})", sent.length)}</summary>
        <ol className="notes">{sent.map((n) => (
          <li key={n.txHash}><div className="line"><span className="stamp">{t("to")}</span><span className="who">{contactName(n.to) ?? short(n.to)}</span><span className="meta">{when(n.at)}</span></div><p>{n.text}</p></li>
        ))}</ol>
        <p className="foot">{t("Only the recipient can open a note on chain, so your copies are kept in this browser alone.")}</p>
      </details>}
      {received && <p className="foot">{t("Checked {0} notes on this device. The ones shown are those your key could open.", received.seen)}</p>}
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
    setJob({ state: "working", note: () => t("Signing with this account's one-time key and handing to the relayer…") });
    try {
      const r = await spend(p, { kind: mode as "person" | "address", address: to as Address }, parsed!);
      setJob({ state: "done", note: () => t("Done. The relayer ({0}) submitted it and kept {1} BNB of this account's fee money. Your wallet does not appear.", short(r.submittedBy), bnb(r.fee)) });
      setMode("closed"); onDone();
    } catch (e) { setJob({ state: "failed", note: () => reason(e) }); }
  };

  return (
    <li className={empty ? "payment empty" : "payment"}>
      <div className="line">
        <span className="no">{t("No. {0}", n)}</span>
        <span className="amt" title={p.unverified ? t("The sender's claim. Not a balance this page has read.") : undefined}><small>$</small>{usd(shown)}</span>
        <span className="meta">
          {p.nothingArrived ? t("announced, but nothing arrived") : empty ? t("spent") : p.unverified ? t("sender's claim, not verified") : p.used ? t("partly spent") : t("unspent")}
          {!p.unverified && !empty && !p.used && p.claimedAmount !== undefined && p.claimedAmount !== p.balance && t(" · sender's note said {0}", usd(p.claimedAmount))}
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
      {p.unverified && !empty && <p className="hint">{t("The amount is what the sender wrote in the note. The account is one only your seed controls, but this page cannot read its real balance, or move it on, until the post-quantum signature check is live on this network. A payment the sender could not cover looks the same until then.")}</p>}
      <details className="where"><summary>{t("Account details")}</summary>
<code>{p.account}</code></details>
    </li>
  );
}
