import XProfile from "./XProfile.tsx";
import { t, tl } from "./i18n.tsx";
import { useState } from "react";
import "./project.css";

const eventUrl = "https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon";
const repo = "https://github.com/brouiht-ui/wraith";
const steps = [
  ["wallet", "Publish a receiving key", "Publish your wallet's receiving key so others can pay you by address."],
  ["received", "Check your inbox", "Compare the payment your browser found with the four entries in the public record."],
  ["funds", "Make tUSD private", "Choose an amount to wrap into confidential tUSD. This conversion is public."],
  ["send", "Send a payment", "Pick a contact and review the amount, operator access and BNB stipends before sending."],
  ["record", "Inspect the outputs", "Find four entries in the same block. Return to Received to spend through the relayer."],
] as const;

const agentPoints = [
  ["contracts/src/AgentAllowance.sol", "A sealed allowance", "Fund an agent with private dollars. The chain cannot read its balance or what it pays."],
  ["contracts/test/AgentAllowance.t.sol", "A hidden daily limit", "The limit is checked on encrypted numbers. A payment over it sends zero instead of failing, so nobody can tell a limit was hit."],
  ["sdk/src/agent.ts", "The owner sees everything", "Read every payment your agent made, pause it at any time, and take the money back."],
  ["agent/README.md", "Agents pay agents", "An agent pays another for data or API calls. Each payment lands in a fresh account among three decoys."],
] as const;

const views = ["Public", "Recipient", "Sender"] as const;
type View = typeof views[number];
const notes: Record<View, string> = {
  Public: "The sending wallet, four fresh addresses, timing and equal BNB stipends remain visible.",
  Recipient: "Your device recognizes the account you control. You can check its balance. Other accounts stay covered.",
  Sender: "You chose the recipient and amount. The sender’s app shuffles one payment and three encrypted zeros.",
};

function OutputExample() {
  const [view, setView] = useState<View>("Public");
  return <section className="specimen" aria-label={t("Illustrative payment")}>
    <div className="specimenTitle"><span>{t("Payment 0041")}</span><span>{t("Example")}</span></div>
    <div className="viewSwitch" role="group" aria-label={t("View payment as")}>
      {views.map(v => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{t(v)}</button>)}
    </div>
    <table className="exampleTable">
      <thead><tr><th>{t("Output")}</th><th>{t("Destination")}</th><th>tUSD</th></tr></thead>
      <tbody>{[1,2,3,4].map(n => {
        const paid = n === 3;
        const show = view === "Sender" || (paid && view === "Recipient");
        return <tr key={n} className={show && paid ? "paid" : undefined}>
          <td>0{n}</td>
          <td>{show ? paid ? view === "Recipient" ? t("You") : "Idris" : t("Decoy") : <span className="cover" role="img" aria-label={t("Unknown recipient")}/>}</td>
          <td>{show ? <span className="exampleAmount">{paid ? "120.00" : "0.00"}</span> : <span className="cover" role="img" aria-label={t("Encrypted amount")}/>}</td>
        </tr>;
      })}</tbody>
    </table>
    <p aria-live="polite">{t(notes[view])}</p>
  </section>;
}

export default function Project() {
  return <section className="project" id="project" aria-labelledby="project-title">
    <div className="briefLine"><span>{t("BNB Privacy Hackathon")}</span><a href={eventUrl} target="_blank" rel="noreferrer">HackQuest ↗</a></div>
    <div className="intro">
      <div>
        <p className="track">{t("Zama / Confidential Onchain Finance")}</p>
        <h2 id="project-title">{tl("Who sees\nwhat?")}</h2>
        <p>{t("Paying a contractor on a public chain can expose their rate. Reusing an address can link their clients. Wraith runs on BNB Chain. It lets people and AI agents send encrypted amounts to fresh accounts.")}</p>
        <p>{t("Switch perspectives to see what each person knows about the same payment.")}</p>
        <a className="walkLink" href="#walkthrough">{t("Try it ↓")}</a>
      </div>
      <OutputExample />
    </div>
    <div className="briefRow" id="agents">
      <div><h3>{tl("Agent\nwallets")}<span>{t(".")}</span></h3><p>{t("Give your agent a budget nobody can see, and a limit it cannot break.")}</p></div>
      <div>
        <ol>{agentPoints.map(([path, title, copy]) => <li key={path}><a href={repo + "/blob/master/" + path} target="_blank" rel="noreferrer"><span>{t(title)}<small>{t(copy)}</small></span><span aria-hidden="true">↗</span></a></li>)}</ol>
        <small className="agentNote">{t("The contract is live on BNB Chain. Create and watch an agent under Agents on this page. An agent’s signing address, the times it pays and its pause switch stay public.")}</small>
      </div>
    </div>
    <div className="briefRow" id="walkthrough">
      <h3>{tl("How it\nworks")}<span>{t(".")}</span></h3>
      <ol>{steps.map(([id, title, copy]) => <li key={id}><a href={"#" + id}><span>{t(title)}<small>{t(copy)}</small></span><span aria-hidden="true">↗</span></a></li>)}</ol>
    </div>
    <div className="briefRow" id="privacy">
      <h3>{tl("Privacy\n& code")}<span>{t(".")}</span></h3>
      <div>
        <details open><summary>{t("What does Zama protect?")}</summary>
          <p>{t("Fully homomorphic encryption lets the ERC-7984 token contract update balances and process transfers while amounts stay encrypted. This also lets a zero-value decoy follow the same transfer path as a payment.")}</p>
          <p>{t("Holders can decrypt their own balances, and the two sides of a transfer can read its amount. Everyone else sees ciphertext.")}</p>
        </details>
        <details><summary>{t("How does a one-time account work?")}</summary>
          <p>{t("Our TypeScript SDK uses ML-KEM-768 to establish a shared secret. The recipient scans announcements locally, recovers a one-time key and signs with ML-DSA-65. A relayer submits the spend and collects its fee from the account’s BNB stipend.")}</p>
          <p>{t("Spending from a one-time account opens when BNB Chain’s ML-DSA-65 signature check (BEP-736) is live on mainnet. The key derivation is our own design and has not been audited.")}</p>
        </details>
        <details><summary>{t("How do agent wallets work?")}</summary>
          <p>{t("An owner opens an allowance in the AgentAllowance contract, funds it with confidential tUSD and sets a daily limit. The balance, the limit and each amount are encrypted. The agent pays through the same four-output path as a wallet. If a payment would pass the limit or the balance, every output carries an encrypted zero.")}</p>
          <p>{t("A small tool server gives an agent four tools: balance, pay, received and history. A blocked payment still costs the agent its network fee and stipends. The day is a fixed 24-hour window. Money an agent receives sits outside the owner’s limit.")}</p>
        </details>
        <details><summary>{t("What can still be linked?")}</summary>
          <p>{t("Wrapping reveals the amount. Publishing a receiving key associates it with a wallet. Decoy owners may repeat, and subsequent spending can suggest which output held funds. Onward payments have one output. Moving funds to a known address can expose a link.")}</p>
        </details>
        <details><summary>{t("What comes next?")}</summary>
          <p>{t("Open spending from one-time accounts once BNB Chain’s signature check is live, host a public relayer, and commission an independent audit of the contracts and cryptography.")}</p>
          <p>{t("Batch swap contracts are deployed and tested at the contract level. This site focuses on payments.")}</p>
        </details>
        <details><summary>{t("How do I run it locally?")}</summary>
          <p>{t("Use Node 24 and Foundry. From the repository root, install the project dependencies, restore Solidity dependencies and build. Run the chain first, then start the app in another terminal.")}</p>
          <pre>{`npm install
cd contracts
forge soldeer install
forge build
cd ..
npm run demo:chain`}</pre>
          <pre>npm run demo:app</pre>
          <p>{t("Run the SDK, contract and end-to-end suites with the commands below.")}</p>
          <pre>{`npm run test:sdk
npm run test:contracts
npm run test:e2e
npm test -w agent`}</pre>
        </details>
      </div>
    </div>
    <div className="briefRow" id="submission">
      <div><h3>{t("Hackathon")}<span>{t(".")}</span></h3><p>{t("Deadline")}<br/><time dateTime="2027-01-15T23:59:00Z">{t("15 Jan 2027 · 23:59 UTC")}</time></p></div>
      <div>
        <dl className="checklist">
          <div><dt>{t("HackQuest registration")}</dt><dd><a href={eventUrl} target="_blank" rel="noreferrer">{t("Confirm on HackQuest ↗")}</a></dd></div>
          <div><dt>{t("Contract & frontend code")}</dt><dd><a href={repo} target="_blank" rel="noreferrer">{t("GitHub repo ↗")}</a></dd></div>
          <div><dt>{t("Project documentation")}</dt><dd><a href="#privacy">{t("Read technical notes ↑")}</a></dd></div>
          <div><dt>{t("BNB Chain mainnet deployment")}</dt><dd>{t("Live")}</dd></div>
          <div><dt>{t("App website")}</dt><dd><a href="https://wraithbnb.com" target="_blank" rel="noreferrer">wraithbnb.com ↗</a></dd></div>
          <div><dt>{t("X profile")}</dt><dd><XProfile /></dd></div>
          <div><dt>{t("Introductory X thread or article")}</dt><dd>{t("Drafted")}</dd></div>
          <div><dt>{t("Three-minute pitch video")}</dt><dd>{t("Pending")}</dd></div>
        </dl>
      </div>
    </div>
    <footer className="endSheet">
      <a href="#top" className="typeSign">Wraith<span>.</span></a>
      <div><p>{t("Private balances for people and AI agents on BNB Chain.")}</p>
        <div><b>{t("Product")}</b><a href="#balance">{t("Wallet")}</a><a href="#ledger">{t("Ledger")}</a><a href="#agents">{t("Agents")}</a><a href="#project">{t("Project")}</a></div>
        <div><b>{t("Resources")}</b><a href="#privacy">{t("Documentation")}</a><a href="#walkthrough">{t("Walkthrough")}</a><a href={eventUrl}>HackQuest ↗</a><a href={repo} target="_blank" rel="noreferrer">GitHub ↗</a>
          <XProfile /></div>
      </div>
      <a href="#top">{t("Back to top ↑")}</a>
    </footer>
  </section>;
}
