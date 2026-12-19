import XProfile from "./XProfile.tsx";
import { useState } from "react";
import "./project.css";

const eventUrl = "https://www.hackquest.io/hackathons/BNB-Privacy-Hackathon";
const repo = "https://github.com/brouiht-ui/wraith";
const steps = [
  ["wallet", "Publish a receiving key", "Register the demo wallet to receive a welcome payment of 250 test dollars."],
  ["received", "Check your inbox", "Compare the payment your browser found with the four entries in the public record."],
  ["funds", "Convert test dollars", "Choose an amount to wrap into confidential tUSD. This conversion is public."],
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
  return <section className="specimen" aria-label="Illustrative payment">
    <div className="specimenTitle"><span>Payment 0041</span><span>Example</span></div>
    <div className="viewSwitch" role="group" aria-label="View payment as">
      {views.map(v => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{v}</button>)}
    </div>
    <table className="exampleTable">
      <thead><tr><th>Output</th><th>Destination</th><th>tUSD</th></tr></thead>
      <tbody>{[1,2,3,4].map(n => {
        const paid = n === 3;
        const show = view === "Sender" || (paid && view === "Recipient");
        return <tr key={n} className={show && paid ? "paid" : undefined}>
          <td>0{n}</td>
          <td>{show ? paid ? view === "Recipient" ? "You" : "Idris" : "Decoy" : <span className="cover" role="img" aria-label="Unknown recipient"/>}</td>
          <td>{show ? <span className="exampleAmount">{paid ? "120.00" : "0.00"}</span> : <span className="cover" role="img" aria-label="Encrypted amount"/>}</td>
        </tr>;
      })}</tbody>
    </table>
    <p aria-live="polite">{notes[view]}</p>
    <small>Illustration of the intended privacy model. The local test node can read all four amounts.</small>
  </section>;
}

export default function Project() {
  return <section className="project" id="project" aria-labelledby="project-title">
    <div className="briefLine"><span>BNB Privacy Hackathon</span><a href={eventUrl} target="_blank" rel="noreferrer">HackQuest ↗</a></div>
    <div className="intro">
      <div>
        <p className="track">Zama / Confidential Onchain Finance</p>
        <h2 id="project-title">Who sees<br/>what?</h2>
        <p>Paying a contractor on a public chain can expose their rate. Reusing an address can link their clients. Wraith is a prototype for BNB Chain. It lets people and AI agents send encrypted amounts to fresh accounts.</p>
        <p>Switch perspectives to see what each person knows about the same payment.</p>
        <a className="walkLink" href="#walkthrough">Try the local demo ↓</a>
      </div>
      <OutputExample />
    </div>
    <div className="briefRow" id="agents">
      <div><h3>Agent<br/> wallets<span>.</span></h3><p>Give your agent a budget nobody can see, and a limit it cannot break.</p></div>
      <div>
        <ol>{agentPoints.map(([path, title, copy]) => <li key={path}><a href={repo + "/blob/master/" + path} target="_blank" rel="noreferrer"><span>{title}<small>{copy}</small></span><span aria-hidden="true">↗</span></a></li>)}</ol>
        <small className="agentNote">The contract, SDK and agent tool server run on the local chain today. Create and watch one under Agents on this page. An agent’s signing address, the times it pays and its pause switch stay public.</small>
      </div>
    </div>
    <div className="briefRow" id="walkthrough">
      <h3>How it<br/> works<span>.</span></h3>
      <ol>{steps.map(([id, title, copy]) => <li key={id}><a href={"#" + id}><span>{title}<small>{copy}</small></span><span aria-hidden="true">↗</span></a></li>)}</ol>
    </div>
    <div className="briefRow" id="privacy">
      <h3>Privacy <br/>&amp; code<span>.</span></h3>
      <div>
        <details open><summary>What does Zama protect?</summary>
          <p>Fully homomorphic encryption lets the ERC-7984 token contract update balances and process transfers while amounts stay encrypted. This also lets a zero-value decoy follow the same transfer path as a payment.</p>
          <p>In the intended deployment, holders can decrypt their balances and transfer participants can read their own transfer amounts. The app must still validate smart-account decryption with Zama on BSC testnet.</p>
        </details>
        <details><summary>How does a one-time account work?</summary>
          <p>Our TypeScript SDK uses ML-KEM-768 to establish a shared secret. The recipient scans announcements locally, recovers a one-time key and signs with ML-DSA-65. A relayer submits the spend and collects its fee from the account’s BNB stipend.</p>
          <p>The local demo simulates BNB’s signature verifier. The custom key derivation is experimental and unaudited. We make no claim of end-to-end quantum security.</p>
        </details>
        <details><summary>How do agent wallets work?</summary>
          <p>An owner opens an allowance in the AgentAllowance contract, funds it with confidential tUSD and sets a daily limit. The balance, the limit and each amount are encrypted. The agent pays through the same four-output path as a wallet. If a payment would pass the limit or the balance, every output carries an encrypted zero.</p>
          <p>A small tool server gives an agent four tools: balance, pay, received and history. A blocked payment still costs the agent its network fee and stipends. The day is a fixed 24-hour window. Money an agent receives sits outside the owner’s limit.</p>
        </details>
        <details><summary>What can still be linked?</summary>
          <p>Wrapping reveals the amount. Publishing a receiving key associates it with a wallet. Decoy owners may repeat, and subsequent spending can suggest which output held funds. Onward payments have one output. Moving funds to a known address can expose a link.</p>
        </details>
        <details><summary>What remains before mainnet?</summary>
          <p>Deploy and verify the Solidity contracts on BSC testnet, replace the local test wallet and encryption helpers, and test native signature verification and balance decryption. Review the relayer, key recovery and spending patterns, then independently audit the contracts and cryptography.</p>
          <p>Batch swaps have local contract tests against a simulated market. This demo focuses on payments.</p>
        </details>
        <details><summary>How can I reproduce the demo?</summary>
          <p>Use Node 24 and Foundry. From the repository root, install the project dependencies, restore Solidity dependencies and build. Run the chain first, then start the app in another terminal. Use only disposable test keys.</p>
          <pre>{`npm install
cd contracts
forge soldeer install
forge build
cd ..
npm run demo:chain`}</pre>
          <pre>npm run demo:app</pre>
          <p>Run the SDK, contract and end-to-end suites with the commands below.</p>
          <pre>{`npm run test:sdk
npm run test:contracts
npm run test:e2e
npm test -w agent`}</pre>
        </details>
      </div>
    </div>
    <div className="briefRow" id="submission">
      <div><h3>Hackathon<span>.</span></h3><p>Deadline<br/><time dateTime="2027-01-15T23:59:00Z">15 Jan 2027 · 23:59 UTC</time></p></div>
      <div>
        <dl className="checklist">
          <div><dt>HackQuest registration</dt><dd><a href={eventUrl} target="_blank" rel="noreferrer">Confirm on HackQuest ↗</a></dd></div>
          <div><dt>Contract &amp; frontend code</dt><dd><a href={repo} target="_blank" rel="noreferrer">GitHub repo ↗</a></dd></div>
          <div><dt>Project documentation</dt><dd><a href="#privacy">Read technical notes ↑</a></dd></div>
          <div><dt>BSC testnet deployment</dt><dd>Pending</dd></div>
          <div><dt>App website</dt><dd><a href="https://wraith-bnb.netlify.app" target="_blank" rel="noreferrer">wraith-bnb.netlify.app ↗</a></dd></div>
          <div><dt>X profile</dt><dd><XProfile /></dd></div>
          <div><dt>Introductory X thread or article</dt><dd>Drafted</dd></div>
          <div><dt>Three-minute pitch video</dt><dd>Pending</dd></div>
        </dl>
        <p>Before submission, provide links to the hosted app, published X introduction and video. Demonstrate a complete payment on BSC testnet.</p>
      </div>
    </div>
    <footer className="endSheet">
      <a href="#top" className="typeSign">Wraith<span>.</span></a>
      <div><p>Private balances for people and AI agents on BNB Chain.<br/>Local prototype · Test funds only.</p>
        <div><b>Product</b><a href="#balance">Wallet</a><a href="#ledger">Ledger</a><a href="#agents">Agents</a><a href="#project">Project</a></div>
        <div><b>Resources</b><a href="#privacy">Documentation</a><a href="#walkthrough">Walkthrough</a><a href={eventUrl}>HackQuest ↗</a><a href={repo} target="_blank" rel="noreferrer">GitHub ↗</a>
          <XProfile /></div>
      </div>
      <a href="#top">Back to top ↑</a>
    </footer>
  </section>;
}
