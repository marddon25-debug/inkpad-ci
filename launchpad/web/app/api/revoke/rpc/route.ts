// POST ?chain=robinhood  { one JSON-RPC call } -> the chain's answer. The revoke page's same-origin log door for
// chains whose public RPC a browser cannot read reliably (lib/revoke/rpcProxy.ts says why and what passes).
// Read-only, this site's pages only, a per-visitor budget, a small body cap, and nothing is ever cached: an upstream
// error is passed on as an error, so the page retries it instead of reading a stored failure.
import { callerIp, readTextCapped } from "@/lib/server/apiError";
import { notFromThisSite } from "@/lib/server/sameSite";
import { PROXY_CHAINS, PROXY_MAX_BODY, proxyRefusal } from "@/lib/revoke/rpcProxy";

export const dynamic = "force-dynamic";
// no Data Cache for the upstream POST (see app/api/approvals/route.ts)
export const fetchCache = "force-no-store";

const NO_STORE = { "cache-control": "no-store" };
const fail = (status: number, id: unknown, code: number, message: string) => Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status, headers: NO_STORE });

// One scan is 241 calls, five in flight: a burst of 300, refilled at 10 a second, lets a visitor scan and rescan
// while a script hammering the door runs dry.
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string): boolean {
  const now = Date.now(), b = buckets.get(ip) ?? { tokens: 300, at: now };
  b.tokens = Math.min(300, b.tokens + ((now - b.at) / 1000) * 10); b.at = now;
  if (b.tokens < 1) { buckets.set(ip, b); return false; }
  b.tokens -= 1; buckets.set(ip, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.at > 60_000) buckets.delete(k);
  return true;
}

// at most two upstream calls in flight, whoever asks
let inFlight = 0;
const waiting: Array<() => void> = [];
async function slot(): Promise<() => void> {
  if (inFlight >= 2) await new Promise<void>((r) => waiting.push(r));
  inFlight++;
  return () => { inFlight--; waiting.shift()?.(); };
}

export async function POST(req: Request) {
  const refused = notFromThisSite(req);
  if (refused) return fail(403, null, -32600, refused);
  if (!allow(callerIp(req))) return fail(429, null, 429, "Too many requests from this browser; slowing down.");
  const raw = await readTextCapped(req, PROXY_MAX_BODY).catch(() => null);
  if (raw === null) return fail(413, null, -32600, "Request too large.");
  let body: { id?: unknown; method?: string; params?: unknown };
  try { body = JSON.parse(raw); } catch { return fail(400, null, -32700, "Parse error."); }
  const chainKey = new URL(req.url).searchParams.get("chain") ?? "";
  const why = proxyRefusal(chainKey, body);
  if (why) return fail(400, body?.id, -32601, why);
  const upstream = PROXY_CHAINS[chainKey].url;
  // The upstream takes about 5 calls a second from this server for ALL visitors, so calls go up two at a time and a
  // 429 is waited out here (0.7 s, 1.4 s, 2.1 s) before the page is told to come back.
  let busy = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 700 * attempt));
    const release = await slot();
    try {
      const r = await fetch(upstream, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: body.id ?? 1, method: body.method, params: body.params ?? [] }), signal: AbortSignal.timeout(20_000) });
      const text = await r.text();
      busy = r.status === 429;
      if (r.ok && text.trimStart().startsWith("{")) return new Response(text, { status: 200, headers: { "content-type": "application/json", ...NO_STORE } });
    } catch { busy = false; } finally { release(); }
  }
  if (busy) return fail(429, body.id, 429, "Robinhood Chain is busy: too many requests. Try again.");
  return fail(502, body.id, -32000, "Robinhood Chain did not answer. Try again.");
}
