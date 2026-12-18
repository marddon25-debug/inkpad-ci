import { NextResponse } from "next/server";
import { Address } from "@ton/core";
import { callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { curveProgress, kCutFor, marketCapTon, spotPrice, tonChain, tonLive, type TonConfig, type TonCurveState } from "@/lib/ton/core";
import { readCurveState, readFactoryConfig, readJettonBalance, readLaunches, readHolders, readMeta, readTrades } from "@/lib/server/ton";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// The UniPad TON pad, read through toncenter (lib/server/ton.ts). bigint fields go out as strings.
//   GET ?op=markets&chain=ton-testnet[&limit=24]       newest launches with live curve state
//   GET ?op=market&chain=…&curve=<addr>                 one curve's state + metadata
//   GET ?op=trades&chain=…&curve=<addr>                 its newest TradeEvents
//   GET ?op=holders&chain=…&minter=<addr>              top 20 holders
//   GET ?op=config&chain=…                              factory fees, bounds, launch count
//   GET ?op=balance&chain=…&minter=<addr>&owner=<addr>  a holder's jetton balance
const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const json = (v: unknown) => new NextResponse(JSON.stringify(v, big), { headers: { "content-type": "application/json", "cache-control": "no-store" } });

const view = (s: TonCurveState, c: TonConfig) => ({ ...s, price: spotPrice(s), mcapTon: marketCapTon(s), progress: curveProgress(s, kCutFor(c.curveVersion, s.platformSupply)) });

function addr(q: URLSearchParams, k: string): string {
  const v = q.get(k) ?? "";
  try { Address.parse(v); return v; } catch { throw Object.assign(new Error(`bad ${k}`), { status: 400 }); }
}

export async function GET(req: Request) {
  if (!rateLimit(`ton:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  try {
    const q = new URL(req.url).searchParams;
    const cfg = tonChain(q.get("chain"));
    if (!cfg || !tonLive(cfg)) return NextResponse.json({ error: "The UniPad TON pad is not live on that network." }, { status: 404 });
    const op = q.get("op");
    if (op === "markets") {
      const limit = Math.min(48, Math.max(1, Number(q.get("limit")) || 24));
      const refs = (await readLaunches(cfg)).slice(0, limit);
      const rows = [];
      for (const r of refs) {
        const s = await readCurveState(cfg, r.curve).catch(() => null);
        if (!s) continue;
        const meta = await readMeta(s.uri).catch(() => null);
        rows.push({ ...view(s, cfg), image: meta?.image ?? null });
      }
      return json({ chain: cfg.key, factory: cfg.factory, launches: rows });
    }
    if (op === "market") {
      const s = await readCurveState(cfg, addr(q, "curve"));
      if (!s) return NextResponse.json({ error: "No UniPad curve at that address." }, { status: 404 });
      const meta = await readMeta(s.uri).catch(() => null);
      return json({ ...view(s, cfg), image: meta?.image ?? null, description: meta?.description ?? null });
    }
    if (op === "holders") return json({ holders: await readHolders(cfg, addr(q, "minter")) });
    if (op === "config") return json(await readFactoryConfig(cfg));
    if (op === "trades") return json({ trades: await readTrades(cfg, addr(q, "curve")) });
    if (op === "balance") return json(await readJettonBalance(cfg, addr(q, "minter"), addr(q, "owner")));
    return NextResponse.json({ error: "unknown op" }, { status: 400 });
  } catch (e) {
    const status = (e as { status?: number })?.status;
    if (status === 400) return NextResponse.json({ error: (e as Error).message }, { status });
    return apiFail("ton", e);
  }
}
