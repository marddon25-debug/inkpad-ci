import { NextResponse } from "next/server";
import { kvLoad, KV_ENABLED } from "@/lib/server/kv";
import { getDividends } from "@/lib/server/arcDividends";
import { keeperStatus } from "@/lib/server/dividendKeeper";
import { pairKeeperStatus } from "@/lib/server/pairBuyerKeeper";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// Every outside service the app depends on, checked live, for the owner's health panel. Public facts only
// (reachability, latency, block height) - no keys or URLs with keys. ok = working, slow = working but > 1.5 s,
// down = failed. Cached 15 s so the panel can poll without hammering the providers.
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

type Check = { id: string; group: string; label: string; status: "ok" | "slow" | "down"; ms: number; detail: string };
let cache: { at: number; body: unknown } | null = null;
let inflight: Promise<unknown> | null = null;

async function timed(id: string, group: string, label: string, fn: () => Promise<string>): Promise<Check> {
  const t0 = Date.now();
  try {
    const detail = await Promise.race([fn(), new Promise<string>((_, r) => setTimeout(() => r(new Error("timed out after 8 s")), 8_000))]);
    const ms = Date.now() - t0;
    return { id, group, label, status: ms > 1_500 ? "slow" : "ok", ms, detail };
  } catch (e) {
    return { id, group, label, status: "down", ms: Date.now() - t0, detail: e instanceof Error ? e.message.slice(0, 120) : "failed" };
  }
}
async function rpc(url: string, method: string, params: unknown[] = []): Promise<any> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), cache: "no-store" });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(String(j.error.message ?? "RPC error").slice(0, 100));
  return j.result;
}
async function get(url: string): Promise<Response> {
  const r = await fetch(url, { cache: "no-store", headers: { accept: "application/json" } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r;
}

async function build() {
  const heights: Record<string, number> = {};
  const arcRpc = (id: string, label: string, url: string) => timed(id, "Arc chain", label, async () => {
    const h = parseInt(await rpc(url, "eth_blockNumber"), 16);
    heights[id] = h;
    return `block ${h.toLocaleString("en-US")}`;
  });
  const checks = await Promise.all([
    // one-signature pair buys: the keeper that runs each buyer's intent needs gas (alert below 0.5 USDC)
    timed("pair-buyer-keeper", "Keepers", "Pair-buy keeper (gas)", async () => {
      const k = await pairKeeperStatus();
      if (!k.address) throw new Error("PAIR_BUYER_KEEPER_KEY not set");
      const usdc = k.balanceWei === null ? null : Number(k.balanceWei) / 1e18;
      if (k.low) throw new Error(`low gas: ${usdc === null ? "unread" : `${usdc.toFixed(3)} USDC`} at ${k.address} (top up ≥ 2 USDC)`);
      return `${usdc!.toFixed(3)} USDC${k.factory ? "" : " · factory not deployed yet"}`;
    }),
    arcRpc("rpc-tenderly", "Tenderly (main reads + history)", "https://arc.gateway.tenderly.co"),
    arcRpc("rpc-blockdaemon", "Blockdaemon (reads)", "https://rpc.blockdaemon.mainnet.arc.io"),
    arcRpc("rpc-drpc", "dRPC (trade simulator)", "https://arc-mainnet.drpc.org"),
    arcRpc("rpc-arc", "Arc public RPC", "https://rpc.mainnet.arc.io"),
    arcRpc("rpc-thirdweb", "thirdweb (backup)", "https://5042.rpc.thirdweb.com"),
    timed("arc-history", "Arc chain", "Full history (old logs)", async () => {
      const h = parseInt(await rpc("https://rpc.blockdaemon.mainnet.arc.io", "eth_blockNumber"), 16) - 200_000;
      const q = [{ address: "0x3600000000000000000000000000000000000000", fromBlock: `0x${h.toString(16)}`, toBlock: `0x${(h + 20).toString(16)}` }];
      // The app reads old logs from Arc's public node, falling back to thirdweb pages (lib/server/arcHistory.ts).
      try { await rpc("https://rpc.mainnet.arc.io", "eth_getLogs", q); return "Arc public node serves old logs"; }
      catch { await rpc("https://5042.rpc.thirdweb.com", "eth_getLogs", q); return "via thirdweb (Arc public node is rate-limiting)"; }
    }),
    timed("simulator", "Arc chain", "Trade simulator (eth_simulateV1)", async () => {
      await rpc("https://arc-mainnet.drpc.org", "eth_simulateV1", [{ blockStateCalls: [{ calls: [] }] }, "latest"]);
      return "bulk trades plan with it";
    }),
    timed("relay", "Bridges", "Relay (Solana + cross-chain)", async () => {
      const j = await (await get("https://api.relay.link/chains")).json();
      const arc = (j.chains ?? []).find((c: { id: number }) => c.id === 5042);
      return arc ? `Arc ${arc.disabled ? "DISABLED by Relay" : "enabled"}` : "Arc not listed";
    }),
    timed("lifi", "Bridges", "LI.FI (EVM routes)", async () => { await get("https://li.quest/v1/chains?chainTypes=EVM"); return "reachable"; }),
    timed("cctp", "Bridges", "Circle CCTP (USDC to Arc)", async () => { await get("https://iris-api.circle.com/v2/burn/USDC/fees/0/26"); return "fees readable"; }),
    timed("kv", "Platform", "Database (KV)", async () => { if (!KV_ENABLED) throw new Error("not configured"); await kvLoad("health:probe", null); return "reachable"; }),
    timed("dividends", "Platform", "Dividend index", async () => {
      const d = await getDividends();
      const n = d.tokens.reduce((s, t) => s + (t.holders?.length ?? 0), 0);
      if (d.tokens.some((t) => t.holders === null)) throw new Error("a holder list could not be read");
      return `${d.tokens.length} launch${d.tokens.length === 1 ? "" : "es"}, ${n} holders, built ${Math.round((Date.now() - d.builtAt) / 1000)}s ago`;
    }),
    timed("keeper", "Platform", "Auto-payout wallet", async () => {
      const k = await keeperStatus();
      if (!k.enabled) throw new Error("no keeper key set");
      if ((k.gasUsdc ?? 0) < 0.05) throw new Error(`low gas: ${(k.gasUsdc ?? 0).toFixed(3)} USDC`);
      if (k.lastError) throw new Error(k.lastError);
      return `${(k.gasUsdc ?? 0).toFixed(2)} USDC gas · ${k.lastRunAt ? `last run ${Math.round((Date.now() - k.lastRunAt) / 60_000)} min ago` : "first run pending"}`;
    }),
  ]);
  // An RPC that answers but trails the others by > 20 blocks is stale: flag it.
  const top = Math.max(0, ...Object.values(heights));
  for (const c of checks) if (heights[c.id] && top - heights[c.id] > 20) { c.status = "slow"; c.detail += ` · ${top - heights[c.id]} blocks behind`; }
  return {
    checks, at: Date.now(),
    server: { id: process.env.FLY_MACHINE_ID ?? "local", region: process.env.FLY_REGION ?? "local", uptimeMin: Math.round(process.uptime() / 60) },
  };
}

export async function GET(req: Request) {
  if (!rateLimit(`health-sources:${callerIp(req)}`, 30, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  // One shared check at a time: concurrent requests wait on the same build instead of each starting one.
  if (!cache || Date.now() - cache.at > 15_000) {
    inflight ??= build().then((body) => { cache = { at: Date.now(), body }; return body; }).finally(() => { inflight = null; });
    await inflight;
  }
  return NextResponse.json(cache!.body, { headers: { "cache-control": "no-store" } });
}
