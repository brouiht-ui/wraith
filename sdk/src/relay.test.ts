// The relay client against a stand-in relayer on this machine: what it does when the relayer
// is down, slow, answers with an error page, or asks for a bigger fee.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Hex } from "viem";
import type { SignedExecute } from "./account.ts";
import { relay, RelayError, suggestedFee } from "./relay.ts";

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;
let server: Server, url: string;
let handler: Handler = () => {};
const seen: { path: string; body: string }[] = [];
const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

// Every signature is different, as with the real scheme, so a re-sent request can be told from a re-signed one.
let signatures = 0;
const sign = (fee: bigint): SignedExecute => ({ calls: [], deadline: 1n, fee, publicKey: "0x01", signature: `0x${(++signatures).toString(16).padStart(4, "0")}` as Hex });
const TX = ("0x" + "ab".repeat(32)) as Hex;
const quick = { timeoutMs: 2000, retryDelayMs: 10 };

before(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => { seen.push({ path: req.url!, body }); handler(req, res, body); });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
const reset = (h: Handler) => { seen.length = 0; handler = h; };

test("an accepted action comes back with its transaction and the fee it was signed at", async () => {
  reset((_req, res) => json(res, 200, { txHash: TX }));
  assert.deepEqual(await relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), { txHash: TX, fee: 5n });
  assert.equal(seen.length, 1);
  assert.equal(JSON.parse(seen[0]!.body).fee, "5");
});

test("a fee that is too low is signed again once at what the relayer asked for, within the cap", async () => {
  reset((_req, res, body) => (JSON.parse(body).fee === "5" ? json(res, 402, { error: "fee too low", required: "40" }) : json(res, 200, { txHash: TX })));
  assert.deepEqual(await relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), { txHash: TX, fee: 42n });
  assert.equal(seen.length, 2);

  reset((_req, res) => json(res, 402, { error: "fee too low", required: "400" }));
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), (e: RelayError) => e.kind === "fee" && /more than this account can pay/.test(e.message));
  assert.equal(seen.length, 1, "nothing is signed above the cap");

  // A relayer that keeps asking is not followed around.
  reset((_req, res) => json(res, 402, { error: "fee too low: need more", required: "40" }));
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), /fee too low/);
  assert.equal(seen.length, 2);
});

test("an error page that is not JSON is reported as a refusal, not as a parsing error", async () => {
  reset((_req, res) => { res.writeHead(502, { "content-type": "text/html" }); res.end("<html><body>Bad Gateway</body></html>"); });
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), (e: unknown) => {
    assert.ok(e instanceof RelayError, "not a SyntaxError");
    assert.equal(e.kind, "refused");
    assert.equal(e.status, 502);
    assert.match(e.message, /relayer refused the request or is not working \(HTTP 502\)/);
    return true;
  });
  assert.equal(seen.length, 1, "an answer, however bad, is not retried");
  await assert.rejects(suggestedFee(url, quick), /relayer is not reachable/);

  // A page that says 200 but is not what a relayer says.
  reset((_req, res) => { res.writeHead(200); res.end("ok"); });
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), /HTTP 200/);
  await assert.rejects(suggestedFee(url, quick), RelayError);
});

test("the relayer's own reason and wait time are passed on", async () => {
  reset((_req, res) => json(res, 429, { error: "too many requests; slow down", retryAfter: 17 }));
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), (e: RelayError) => e.kind === "refused" && e.status === 429 && e.retryAfter === 17 && /too many requests/.test(e.message));
});

test("a connection that fails is tried once more with the very same signed bytes", async () => {
  let first = true;
  reset((req, res) => {
    if (first) { first = false; req.socket.destroy(); return; }
    json(res, 200, { txHash: TX });
  });
  const before = signatures;
  assert.deepEqual(await relay(url, sign, { fee: 5n, maxFee: 100n, ...quick }), { txHash: TX, fee: 5n });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.body, seen[1]!.body, "re-sent, not re-signed");
  assert.equal(signatures, before + 1);
});

test("a relayer that is not there fails after exactly two tries, with a plain sentence", async () => {
  let calls = 0;
  const dead: typeof fetch = async () => { calls++; throw new TypeError("fetch failed"); };
  await assert.rejects(relay("http://relayer.invalid", sign, { fee: 5n, maxFee: 100n, ...quick, fetch: dead }), (e: RelayError) => e.kind === "unreachable" && /not reachable\. Nothing was sent/.test(e.message));
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(suggestedFee("http://relayer.invalid", { ...quick, fetch: dead }), /not reachable/);
  assert.equal(calls, 2);
});

test("a relayer that goes quiet is not sent the action a second time", async () => {
  // It took the request and never answers: it may well be relaying it.
  reset(() => {});
  await assert.rejects(relay(url, sign, { fee: 5n, maxFee: 100n, timeoutMs: 200, retryDelayMs: 10 }), (e: RelayError) => e.kind === "timeout" && /did not answer in time/.test(e.message) && /may still go through/.test(e.message));
  assert.equal(seen.length, 1);
});

test("the suggested fee is read from /info", async () => {
  reset((_req, res) => json(res, 200, { suggestedFee: "123456789" }));
  assert.equal(await suggestedFee(url, quick), 123456789n);
  assert.equal(seen[0]!.path, "/info");
});
