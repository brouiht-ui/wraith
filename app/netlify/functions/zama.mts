// Zama's mainnet relayer only answers requests that carry an API key, and a key cannot live in
// a web page. The site sends its relayer traffic to /zama/*, and this function forwards it with
// the key from the ZAMA_API_KEY environment variable. Without the variable it says so.
declare const Netlify: { env: { get(name: string): string | undefined } };
const RELAYER = "https://relayer.mainnet.zama.org";

export default async (req: Request) => {
  const key = Netlify.env.get("ZAMA_API_KEY");
  const json = { "content-type": "application/json" };
  if (!key) return new Response(JSON.stringify({ error: "Zama API Key is not configured on this site" }), { status: 503, headers: json });
  const url = new URL(req.url);
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
  const answer = await fetch(RELAYER + url.pathname.replace(/^\/zama/, "") + url.search, {
    method: req.method,
    headers: { "content-type": req.headers.get("content-type") ?? "application/json", "x-api-key": key },
    body,
  });
  return new Response(answer.body, { status: answer.status, headers: { "content-type": answer.headers.get("content-type") ?? "application/json" } });
};

export const config = { path: "/zama/*" };
