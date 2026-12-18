import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { STARKNET_L1 } from "@/lib/starknet/l1/flag";
import {
  describeL1Error, healthUrl, httpTransport, isHex32, L1Client, L1ParseError, L1RpcError, L1_MAX_BATCH,
  normalizeHex32, parseHealth, parseL1Query, type L1BlockId,
} from "@/lib/starknet/l1/rpc";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/starknet/l1?m=<read>: the Starknet L1 explorer prototype's reads of one node (STARKNET_L1_RPC_URL, a
// starknet-l1 node's ".../v0", server-side). DARK: 404 unless NEXT_PUBLIC_STARKNET_L1=1. Reads only: nothing here
// submits a transaction. The browser never calls the node itself (STARKPad's CSP allows connect-src 'self').
//   m=network | tip | health
//   m=block&id=<height|hash|latest>[&bodies=1]
//   m=blocks[&from=<height>][&n=<1..50>]   newest first, with bodies, plus the tip
//   m=account&address=<0x..64>
//   m=tx&hash=<0x..64>                     status, and the body from the including block
//   m=find&q=<height|0x..64>               what a search names: block, tx or account

const cache = new Map<string, { at: number; ttl: number; v: unknown }>();
const CACHE_MAX = 500;

async function cached<T>(key: string, ttlMs: number, read: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.v as T;
  const v = await read();
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: Date.now(), ttl: ttlMs, v });
  return v;
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });

function nodeUrl(): string | null {
  const u = process.env.STARKNET_L1_RPC_URL ?? "";
  return /^https?:\/\/[^\s]+$/.test(u) ? u : null;
}

function blockId(raw: string | null): L1BlockId | null {
  if (raw == null || raw === "latest") return "latest";
  if (/^[0-9]{1,15}$/.test(raw)) return Number(raw);
  return normalizeHex32(raw);
}

export async function GET(req: Request) {
  if (!STARKNET_L1) return NextResponse.json({ error: "not found" }, { status: 404 });
  if (!rateLimit(`sn:l1:${callerIp(req)}`, 240, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const url = nodeUrl();
  if (!url) return NextResponse.json({ error: "No Starknet L1 node is configured", code: "NO_NODE" }, { status: 503 });
  const client = new L1Client(httpTransport(url, { timeoutMs: 8_000 }));
  const q = new URL(req.url).searchParams;
  const m = q.get("m") ?? "";
  const ok = (data: unknown) => NextResponse.json({ data }, { headers: { "cache-control": "no-store" } });
  try {
    switch (m) {
      case "network":
        return ok(await cached("network", 30_000, () => client.network()));
      case "tip":
        return ok(await cached("tip", 2_000, () => client.tip()));
      case "health":
        return ok(await cached("health", 2_000, async () => {
          const r = await fetch(healthUrl(url), { cache: "no-store", signal: AbortSignal.timeout(5_000) });
          return parseHealth(r.status, await r.json());
        }));
      case "block": {
        const id = blockId(q.get("id"));
        if (id == null) return bad("id must be a height, a block hash or latest");
        const bodies = q.get("bodies") === "1";
        // a block read by hash never changes; by height or "latest" it can (reorgs)
        return ok(await cached(`block:${id}:${bodies}`, typeof id === "string" && isHex32(id) ? 120_000 : 2_000, () => client.block(id, bodies)));
      }
      case "blocks": {
        const n = Math.min(Math.max(Number(q.get("n") ?? 20) || 20, 1), L1_MAX_BATCH);
        const tip = await cached("tip", 2_000, () => client.tip());
        const fromRaw = q.get("from");
        const from = fromRaw != null && /^[0-9]{1,15}$/.test(fromRaw) ? Math.min(Number(fromRaw), tip.height) : tip.height;
        const blocks = await cached(`blocks:${tip.hash}:${from}:${n}`, 2_000, () => client.recentBlocks(from, n));
        return ok({ tip, from, blocks });
      }
      case "account": {
        const address = normalizeHex32(q.get("address"));
        if (!address) return bad("address must be 0x and 64 hex digits");
        return ok(await cached(`account:${address}`, 2_000, () => client.account(address)));
      }
      case "tx": {
        const hash = normalizeHex32(q.get("hash"));
        if (!hash) return bad("hash must be 0x and 64 hex digits");
        return ok(await cached(`tx:${hash}`, 2_000, () => client.transaction(hash)));
      }
      case "find": {
        const parsed = parseL1Query(q.get("q") ?? "");
        if (!parsed) return bad("enter a height, a block or transaction hash, or an address");
        if (parsed.kind === "height") return ok({ kind: "block", value: String(parsed.height) });
        return ok(await cached(`find:${parsed.value}`, 2_000, () => client.find(parsed.value)));
      }
      default:
        return bad("unknown read");
    }
  } catch (e) {
    const code = e instanceof L1RpcError ? e.kind : e instanceof L1ParseError ? "PARSE" : "UNREACHABLE";
    return NextResponse.json({ error: describeL1Error(e), code }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
