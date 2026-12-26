// Hands every visitor the stored event history of the site's contracts (see ../lib/history.mts).
// It answers within a couple of seconds whatever the public node does: if the last few blocks
// cannot be added in that time, the stored copy goes out as it is.
import { stored, update, type State } from "../lib/history.mts";

const FRESH_MS = 3000;
const WAIT_MS = 2500;

export default async (req: Request) => {
  if (req.method !== "GET") return new Response("", { status: 405 });
  let state = await stored();
  if (Date.now() - state.checkedAt > FRESH_MS) {
    const copy: State = { ...state, logs: [...state.logs] };
    state = await Promise.race([update(copy, WAIT_MS), new Promise<State>((r) => setTimeout(() => r(state), WAIT_MS + 500))]);
  }
  return new Response(JSON.stringify({ upTo: state.next - 1, logs: state.logs }), {
    headers: { "content-type": "application/json", "cache-control": "public, max-age=2", "access-control-allow-origin": "*" },
  });
};

export const config = { path: "/logs" };
