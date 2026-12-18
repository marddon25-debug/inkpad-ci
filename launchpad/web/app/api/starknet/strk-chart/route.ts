import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { coalesced } from "@/lib/server/loadShed";
import { STRK_CACHE_MS, STRK_TFS, STRK_TIMEOUT_MS, readStrkChart, strkAnswer, strkLastGood, type StrkChart, type StrkTf } from "@/lib/strkKlines";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?tf=1m|5m|15m|1h|4h|1d -> STRK/USD candles + the 24 h change for the bundle desk's STRK chart and its price alerts
// (lib/strkKlines.ts). One Binance read per timeframe for every viewer (coalesced: 5 s for 1m / 5m, else 15 s, so the
// last candle is live), 8 s timeout and one retry (2026-12-12: 5 s timeouts measured on live while the same URL answered
// in 1.6 s elsewhere). A failed refresh serves the last good read of that timeframe, marked stale with its age
// (strkAnswer); only with nothing ever read does it answer 503. A failed read is never cached.
const HOST = "https://data-api.binance.vision/api/v3";
const g = globalThis as unknown as { __strkLastGood?: ReturnType<typeof strkLastGood> };
const lastGood = (g.__strkLastGood ??= strkLastGood());

export async function GET(req: Request) {
  if (!rateLimit(`sn:strkchart:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
  const tfIn = new URL(req.url).searchParams.get("tf") ?? "1h";
  if (!(tfIn in STRK_TFS)) return NextResponse.json({ error: "bad tf" }, { status: 400 });
  const tf = tfIn as StrkTf;
  const ttl = STRK_CACHE_MS[tf];
  const get = (path: string) => fetch(`${HOST}${path}`, { cache: "no-store", signal: AbortSignal.timeout(STRK_TIMEOUT_MS) }).then((r) => { if (!r.ok) throw new Error(`binance ${r.status}`); return r.json(); });
  const r = await strkAnswer(tf, async () => JSON.parse(await coalesced(`strkchart:${tf}`, ttl, () => readStrkChart(tf, get))) as StrkChart, lastGood);
  if (!r.fresh && r.status !== 200) console.warn("[strk chart] no STRK read yet for", tf);
  return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": r.fresh ? `public, max-age=0, s-maxage=${ttl / 1000}, stale-while-revalidate=60` : "public, max-age=0, s-maxage=3" } });
}
