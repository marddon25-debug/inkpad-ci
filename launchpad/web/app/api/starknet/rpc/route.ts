import { NextResponse } from "next/server";
import { snRpc, StarknetRpcError } from "@/lib/server/starknet/rpc";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { notFromThisSite } from "@/lib/server/sameSite";
import { classifyRpcMethod, RPC_PROXY_LIMITS, RPC_PROXY_MAX_BODY, runRpcProxyCall } from "@/lib/server/starknet/rpcProxy";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// A narrow Starknet JSON-RPC relay for the browser's own signer (bundle buys from wallets the user
// imported into this page: their keys never leave the browser; only already-SIGNED transactions
// and reads pass here). Allowlisted methods only (lib/server/starknet/rpcProxy.ts), single requests,
// rate-limited per IP (all / heavy reads / broadcasts), and run in the door's own small lane so it
// never takes more than a few of the server's shared RPC slots (audit 2026-12-07 MED-1).
const busy = (id: unknown) => NextResponse.json({ jsonrpc: "2.0", id, error: { code: 429, message: "slow down" } }, { status: 429 });

export async function POST(req: Request) {
  const refused = notFromThisSite(req);
  if (refused) return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: refused } }, { status: 403 });
  const ip = callerIp(req);
  if (!rateLimit(`sn:rpc:${ip}`, RPC_PROXY_LIMITS.all, 60_000)) return busy(null);
  let body: { id?: unknown; method?: unknown; params?: unknown };
  try {
    body = (await readJsonCapped(req, RPC_PROXY_MAX_BODY)) ?? {};
  } catch (e) {
    const big = (e as { status?: number })?.status === 413;
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: big ? -32600 : -32700, message: big ? "request too large" : "parse error" } }, { status: big ? 413 : 400 });
  }
  if (Array.isArray(body)) return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "batches are not relayed" } }, { status: 400 });
  const id = typeof body.id === "number" || typeof body.id === "string" ? body.id : null;
  const method = String(body.method ?? "");
  const kind = classifyRpcMethod(method);
  if (!kind) return NextResponse.json({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not allowed: ${method.slice(0, 60)}` } });
  if (kind === "heavy" && !rateLimit(`sn:rpc:heavy:${ip}`, RPC_PROXY_LIMITS.heavy, 60_000)) return busy(id);
  if (kind === "broadcast" && !rateLimit(`sn:rpc:send:${ip}`, RPC_PROXY_LIMITS.broadcast, 60_000)) return busy(id);
  try {
    // per-IP lane first (RPC_PROXY_PER_IP), then the shared lane (broadcasts: their own): one caller can't fill it
    const r = await runRpcProxyCall(ip, kind, () => snRpc(method, body.params ?? [], { timeoutMs: kind === "broadcast" ? 30_000 : 10_000 }));
    if (!r.ok) return NextResponse.json({ jsonrpc: "2.0", id, error: { code: -32005, message: "busy - try again" } }, { status: 503, headers: { "retry-after": "2" } });
    return NextResponse.json({ jsonrpc: "2.0", id, result: r.v }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof StarknetRpcError) return NextResponse.json({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message, data: e.data } });
    return NextResponse.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "couldn't reach Starknet - try again" } }, { status: 503 });
  }
}
