import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// eth_simulateV1 for this site's bundle engine, run from the server. The browser used to call dRPC / publicnode
// directly: where a visitor's network can't reach them (DNS, a blocked host) every simulation failed and a bundle
// fell back to one wallet at a time. This endpoint speaks JSON-RPC for that ONE method, same-site only, plain calls
// only (no state or block overrides), and tries each simulating provider in turn.
const SIMULATORS = ["https://arc-mainnet.drpc.org", "https://arc-rpc.publicnode.com", "https://5042.rpc.thirdweb.com"];
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const HEX = /^0x[0-9a-fA-F]*$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;

function fail(id: unknown, code: number, message: string, status = 400) {
  return Response.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status, headers });
}
function sameSite(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return req.headers.get("sec-fetch-site") === "same-origin";
  try {
    const host = new URL(origin).host;
    const self = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
    return host === self || (!!site && host === new URL(site).host);
  } catch { return false; }
}
type Call = { from?: unknown; to?: unknown; data?: unknown; gas?: unknown; value?: unknown };
function validCall(c: Call): boolean {
  if (!c || typeof c !== "object") return false;
  const keys = Object.keys(c);
  if (keys.some((k) => !["from", "to", "data", "gas", "value"].includes(k))) return false;
  return (c.from === undefined || (typeof c.from === "string" && ADDR.test(c.from)))
    && (c.to === undefined || (typeof c.to === "string" && ADDR.test(c.to)))
    && (c.data === undefined || (typeof c.data === "string" && HEX.test(c.data)))
    && (c.gas === undefined || (typeof c.gas === "string" && HEX.test(c.gas)))
    && (c.value === undefined || (typeof c.value === "string" && HEX.test(c.value)));
}

export async function POST(req: Request) {
  let id: unknown = null;
  if (!sameSite(req)) return fail(null, -32600, "This endpoint serves this site's pages only.", 403);
  if (!rateLimit(`arc-sim:${callerIp(req)}`, 120)) return fail(null, -32005, "Too many simulations. Retry shortly.", 429);
  let body: { id?: unknown; method?: unknown; params?: unknown };
  try { body = (await readJsonCapped(req, 400_000)) as typeof body; } catch { return fail(null, -32700, "Invalid or oversized request.", 413); }
  id = body?.id;
  if (body?.method !== "eth_simulateV1" || !Array.isArray(body.params) || body.params.length < 1 || body.params.length > 2) return fail(id, -32601, "Only eth_simulateV1.");
  const [opts, tag] = body.params as [{ blockStateCalls?: unknown; validation?: unknown }, unknown];
  const blocks = opts?.blockStateCalls;
  if (!Array.isArray(blocks) || blocks.length < 1 || blocks.length > 4) return fail(id, -32602, "1-4 blocks.");
  let n = 0;
  for (const b of blocks as { calls?: unknown }[]) {
    if (!b || typeof b !== "object" || Object.keys(b).some((k) => k !== "calls") || !Array.isArray(b.calls)) return fail(id, -32602, "Plain calls only.");
    n += b.calls.length;
    if (!(b.calls as Call[]).every(validCall)) return fail(id, -32602, "Bad call.");
  }
  if (n < 1 || n > 160) return fail(id, -32602, "1-160 calls.");
  if (tag !== undefined && tag !== "latest" && tag !== "pending") return fail(id, -32602, "latest or pending.");
  const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_simulateV1", params: [{ blockStateCalls: blocks, ...(typeof opts.validation === "boolean" ? { validation: opts.validation } : {}) }, tag ?? "latest"] });
  for (const url of SIMULATORS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: payload, signal: AbortSignal.timeout(15_000) });
      const j = await r.json().catch(() => null);
      if (j && Array.isArray(j.result)) return Response.json({ jsonrpc: "2.0", id, result: j.result }, { headers });
    } catch { /* next simulator */ }
  }
  return fail(id, -32603, "No simulator answered.", 503);
}
