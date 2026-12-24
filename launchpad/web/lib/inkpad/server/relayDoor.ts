// Relay, asked from this server's own address.
//
// Without a key Relay answers one address about five binding quotes a minute (since 2026-12-11), and this address is the same
// for everybody who is on the site: six people at once, and the seventh was told that there is no route. So nobody waits for
// this address: a question it had no time for goes to the visitor's own browser, which asks with its own share, and this server
// reads and checks that answer like one it got itself (lib/server/relay.ts, app/api/ink-bridge). "/price" has room.
//
// RELAY_API_KEY (optional, never sent to a page) goes along when it is set. A key that Relay refuses is left out for ten minutes.
import { RELAY_API } from "../bridge/relay";

export type Door = "quote" | "price";
/** Relay's answer as it came; status 0: there was none. */
export interface Said { status: number; body: unknown }
/** After a "too often" it is not asked for this long, and after a refused key it is asked without one for this long. */
const REST_MS = 20_000, NO_KEY_MS = 600_000;
const until = { quote: 0, price: 0, key: 0 };

export async function askRelay(door: Door, question: unknown, ms = 15_000): Promise<Said> {
  if (Date.now() < until[door]) return { status: 429, body: null };
  const key = Date.now() < until.key ? "" : (process.env.RELAY_API_KEY ?? "").trim();
  const go = (k: string) => fetch(`${RELAY_API}/${door}`, { method: "POST", cache: "no-store", headers: { "content-type": "application/json", accept: "application/json", ...(k ? { "x-api-key": k } : {}) }, body: JSON.stringify(question), signal: AbortSignal.timeout(ms) });
  // (once more when the line broke, not after a wait)
  const ask = (k: string) => go(k).catch((e: { name?: string }) => (e?.name === "TimeoutError" ? null : go(k).catch(() => null)));
  let r = await ask(key);
  if (key && (r?.status === 401 || r?.status === 403)) {
    until.key = Date.now() + NO_KEY_MS;
    console.warn("[relay] the key was refused: asking without it for ten minutes");
    r = await ask("");
  }
  if (!r) return { status: 0, body: null };
  if (r.status === 429) until[door] = Date.now() + REST_MS;
  return { status: r.status, body: await r.json().catch(() => null) };
}
