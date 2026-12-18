// The site's own Solana JSON-RPC door (/api/sol-rpc) for the browser tools. Public endpoints rate-limit a busy tab:
// measured 2026-11-01, publicnode answered 429 to getMultipleAccounts and caps it at 10 accounts, mainnet-beta 403s
// browser origins but serves servers (12 accounts per call, a 20-request burst all 200), Tatum's gateway allows
// ~4 of a 30-request burst. So the browser asks HERE, and this asks the first upstream that answers:
//   SOLANA_RPC_URL (comma list, ours, keys stay server-side) → mainnet-beta → publicnode → Tatum.
// Read and send methods only (no admin, no websockets); one JSON-RPC call per request; a small per-IP budget.
import { callerIp, readTextCapped } from "@/lib/server/apiError";
import { notFromThisSite } from "@/lib/server/sameSite";

export const dynamic = "force-dynamic";

const METHODS = new Set([
  "getAccountInfo", "getMultipleAccounts", "getBalance", "getLatestBlockhash", "getBlockHeight", "getSlot",
  "getSignatureStatuses", "getTransaction", "simulateTransaction", "sendTransaction", "getRecentPrioritizationFees",
  "getMinimumBalanceForRentExemption", "getTokenAccountBalance", "getFeeForMessage", "isBlockhashValid",
  // /revoke lists a wallet's token accounts to find SPL delegations (public Solana RPCs refuse browsers this call)
  "getTokenAccountsByOwner",
]);
const UPSTREAMS = () => [
  ...String(process.env.SOLANA_RPC_URL || "").split(",").map((u) => u.trim()).filter((u) => /^https:\/\//.test(u)),
  "https://api.mainnet-beta.solana.com",
  "https://solana-rpc.publicnode.com",
  "https://solana-mainnet.gateway.tatum.io",
];
/** publicnode refuses more than 10 accounts in one getMultipleAccounts: split there and join the answers. */
const SPLIT_AT: Record<string, number> = { "https://solana-rpc.publicnode.com": 10 };
const MAX_BODY = 96 * 1024;

// ~100 calls a second per visitor IP (burst 300), refilled continuously: a 200-wallet run sends ~10 transactions and
// then reads ONE batched status a second, a refresh is ~8 reads; the budget only stops abuse, never a real run
const buckets = new Map<string, { tokens: number; at: number }>();
function allow(ip: string): boolean {
  const now = Date.now(), b = buckets.get(ip) ?? { tokens: 300, at: now };
  b.tokens = Math.min(300, b.tokens + ((now - b.at) / 1000) * 100); b.at = now;
  if (b.tokens < 1) { buckets.set(ip, b); return false; }
  b.tokens -= 1; buckets.set(ip, b);
  if (buckets.size > 5000) for (const [k, v] of buckets) if (now - v.at > 60_000) buckets.delete(k);
  return true;
}

type Rpc = { jsonrpc: "2.0"; id: unknown; method: string; params?: unknown[] };
const busy = (status: number, text: string) => status === 429 || status === 403 || status >= 500 || /"code":\s*(429|403|-32005|-32429)|maximum of \d+ accounts|Too Many Requests/i.test(text);

async function ask(url: string, body: Rpc): Promise<{ status: number; text: string }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(9_000) });
  return { status: r.status, text: await r.text() };
}
async function askSplit(url: string, body: Rpc, at: number): Promise<{ status: number; text: string }> {
  const [keys, opts] = (body.params ?? []) as [string[], unknown];
  const parts = await Promise.all(Array.from({ length: Math.ceil(keys.length / at) }, (_, i) => ask(url, { ...body, params: [keys.slice(i * at, i * at + at), opts] })));
  const bad = parts.find((p) => p.status !== 200 || busy(p.status, p.text));
  if (bad) return bad;
  const js = parts.map((p) => JSON.parse(p.text) as { result?: { context: unknown; value: unknown[] }; error?: unknown });
  if (js.some((j) => j.error || !j.result)) return { status: 502, text: parts[0].text };
  return { status: 200, text: JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { context: js[0].result!.context, value: js.flatMap((j) => j.result!.value) } }) };
}

export async function POST(req: Request) {
  const refused = notFromThisSite(req);
  if (refused) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: refused } }, { status: 403 });
  // callerIp buckets IPv6 by /64 and never trusts a caller-typed X-Forwarded-For (a fresh budget per request before)
  const ip = callerIp(req);
  if (!allow(ip)) return Response.json({ jsonrpc: "2.0", id: null, error: { code: 429, message: "Too many requests from this browser; slowing down." } }, { status: 429 });
  const raw = await readTextCapped(req, MAX_BODY).catch(() => null);
  if (raw === null) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large." } }, { status: 413 });
  let body: Rpc;
  try { body = JSON.parse(raw); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } }, { status: 400 }); }
  if (!body || Array.isArray(body) || typeof body.method !== "string" || !METHODS.has(body.method)) {
    return Response.json({ jsonrpc: "2.0", id: (body as Rpc | null)?.id ?? null, error: { code: -32601, message: "Method not allowed here." } }, { status: 400 });
  }
  if (body.method === "getMultipleAccounts" && (!Array.isArray(body.params?.[0]) || (body.params![0] as unknown[]).length > 100)) {
    return Response.json({ jsonrpc: "2.0", id: body.id, error: { code: -32602, message: "At most 100 accounts per call." } }, { status: 400 });
  }
  let last = { status: 502, text: JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: "No Solana endpoint answered." } }) };
  // every upstream busy at once is a moment, not an outage: one more pass after a short pause before giving up
  for (const [pass, url] of [...UPSTREAMS().map((u) => [0, u] as const), ...UPSTREAMS().map((u) => [1, u] as const)]) {
    if (pass === 1 && url === UPSTREAMS()[0]) await new Promise((r) => setTimeout(r, 700 + Math.random() * 300));
    try {
      const split = SPLIT_AT[url];
      const res = body.method === "getMultipleAccounts" && split && (body.params![0] as unknown[]).length > split ? await askSplit(url, body, split) : await ask(url, body);
      // a real answer (including a real RPC error such as a failed simulation) goes straight back
      if (!busy(res.status, res.text)) return new Response(res.text, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
      last = res;
    } catch (e) { last = { status: 504, text: JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32000, message: e instanceof Error ? e.message : "upstream failed" } }) }; }
  }
  return new Response(last.text, { status: last.status === 200 ? 502 : last.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
