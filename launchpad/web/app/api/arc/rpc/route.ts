import { ARC_READ_DEFAULT_RPC, ArcRpcError, createArcRpcProxy } from "@/lib/server/arcRpcProxy";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { safeArcBroadcastUrl } from "@/lib/server/arcBroadcast";
import { rateLimit } from "@/lib/server/comments";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
// ONE proxy per process: built per request, its 1 s head cache never hit, so every browser read cost three
// upstream calls (chainId + latest block + the read). Shared, identical reads from every viewer are also
// coalesced and kept for ~one Arc block (readCacheMs), so 10k viewers of a page cost one upstream read per block.
const G = globalThis as { __unipadArcRpcProxy?: ReturnType<typeof createArcRpcProxy> };
const client = () => (G.__unipadArcRpcProxy ??= createArcRpcProxy({
  readCacheMs: Number(process.env.ARC_RPC_READ_CACHE_MS ?? 400),
  url: process.env.ARC_READ_RPC_URL?.trim() || process.env.SERVER_RPC_ARC_MAINNET?.trim() || ARC_READ_DEFAULT_RPC,
  // Always-on: if the primary is down or throttled, the same read goes to the next provider.
  fallbackUrls: ["https://arc.gateway.tenderly.co", ARC_READ_DEFAULT_RPC, "https://rpc.mainnet.arc.io", "https://arc-mainnet.drpc.org"],
  // A dRPC broadcast URL is dropped, not used: it accepts sends and never broadcasts them.
  broadcastUrl: safeArcBroadcastUrl(process.env.ARC_BROADCAST_RPC_URL),
}));
function failure(error: unknown, id: unknown = null) {
  const e = error instanceof ArcRpcError ? error : new ArcRpcError("Arc RPC request failed.", -32603, 503);
  return Response.json({ jsonrpc: "2.0", id: typeof id === "string" || Number.isSafeInteger(id) ? id : null,
    error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } }, { status: e.status, headers });
}
function checkRequest(req: Request) {
  // Same-origin by HOST, not by the origin Next reconstructs from req.url: behind a proxy that
  // drops the scheme (or a dev server bound to 127.0.0.1 while the page says localhost) the
  // two disagree and every same-origin POST was refused as cross-origin.
  const origin = req.headers.get("origin");
  if (origin) {
    let host = "";
    try { host = new URL(origin).host; } catch { throw new ArcRpcError("Cross-origin RPC requests are unavailable.", -32600, 403); }
    const self = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? new URL(req.url).host;
    const site = (process.env.NEXT_PUBLIC_SITE_URL ?? "").trim();
    let siteHost = ""; try { siteHost = site ? new URL(site).host : ""; } catch { siteHost = ""; }
    if (host !== self && host !== siteHost) throw new ArcRpcError("Cross-origin RPC requests are unavailable.", -32600, 403);
  } else if (req.headers.get("sec-fetch-site") !== "same-origin") {
    // No Origin: a browser always sends one on a POST, so this is a script using our keyed upstream as a
    // free RPC (audit 2026-10-24). Same-origin browser requests (Sec-Fetch-Site) still pass.
    throw new ArcRpcError("This RPC serves this site's pages only.", -32600, 403);
  }
  // 60/min was far too low: the token page fires many wagmi reads on load and polls balances,
  // allowances and quotes every few seconds, so a single viewer doing a trade or bundle tripped
  // this cap and fell through to Arc's flaky PUBLIC endpoints - where a simultaneous throttle
  // surfaced to the wallet as "Requested resource not available". The proxy forwards to the
  // server's KEYED upstream, which absorbs far more, so give a real browsing session room.
  if (!rateLimit(`arc-rpc:${callerIp(req)}`, 600)) throw new ArcRpcError("Too many Arc RPC requests. Retry later.", -32005, 429);
}
export async function GET(req: Request) {
  try { checkRequest(req); return Response.json(await client().health(), { headers }); }
  catch (error) { return failure(error); }
}
export async function POST(req: Request) {
  let id: unknown = null;
  try {
    checkRequest(req);
    if (!/^application\/json(?:;|$)/i.test(req.headers.get("content-type") ?? "")) throw new ArcRpcError("Use application/json.", -32600, 415);
    let body;
    // 256 KB: the wallet client batches up to 64 KB of call DATA into one Multicall3 read, which is ~128 KB once
    // hex-encoded in JSON; a 64 KB cap 413'd those batches and every read in them failed (audit 2026-11-02 r3 UI-4)
    try { body = await readJsonCapped(req, 262_144); }
    catch (error) { throw new ArcRpcError("Invalid or oversized JSON request.", -32700, (error as { status?: number }).status === 413 ? 413 : 400); }
    // JSON-RPC batch (reads only, at most 100 items, each counted against the per-IP budget): a 300-wallet bundle
    // read its nonces / balances one request each, ~300-900 requests that ran past the 600/min limit mid-bundle.
    if (Array.isArray(body)) {
      if (!body.length || body.length > 100) throw new ArcRpcError("Send 1-100 requests in a batch.", -32600, 400);
      const ip = callerIp(req);
      for (let i = 1; i < body.length; i++) if (!rateLimit(`arc-rpc:${ip}`, 600)) throw new ArcRpcError("Too many Arc RPC requests. Retry later.", -32005, 429);
      const out = await Promise.all(body.map(async (item: { id?: unknown; method?: unknown }) => {
        try {
          if (item?.method === "eth_sendRawTransaction") throw new ArcRpcError("Send transactions one at a time, not in a batch.", -32600, 400);
          return await client().request(item);
        } catch (error) {
          const e = error instanceof ArcRpcError ? error : new ArcRpcError("Arc RPC request failed.", -32603, 503);
          return { jsonrpc: "2.0", id: typeof item?.id === "string" || Number.isSafeInteger(item?.id) ? item.id : null, error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } };
        }
      }));
      return Response.json(out, { headers });
    }
    id = body?.id;
    return Response.json(await client().request(body), { headers });
  } catch (error) { return failure(error, id); }
}
