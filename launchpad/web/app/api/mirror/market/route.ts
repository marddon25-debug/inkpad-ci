import { NextResponse } from "next/server";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { CHART_RANGES, stockChart, stockQuotes, type ChartRange } from "@/lib/server/stockMarket";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET /api/mirror/market?symbols=TSLA,NVDA        -> { quotes: { TSLA: { last, change, changePct, prevClose, ext } } }
// GET /api/mirror/market?chart=NVDA&range=1D      -> { bars: [{ t, c }] }
export async function GET(req: Request) {
  try {
    if (!rateLimit(`mirror-market:${callerIp(req)}`, 120, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const u = new URL(req.url).searchParams;
    const chart = u.get("chart");
    if (chart) {
      const range = (CHART_RANGES as string[]).includes(u.get("range") ?? "") ? (u.get("range") as ChartRange) : "1D";
      if (!/^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(chart)) return NextResponse.json({ error: "Bad symbol." }, { status: 400 });
      return NextResponse.json({ bars: await stockChart(chart, range) }, { headers: { "cache-control": "no-store" } });
    }
    const syms = (u.get("symbols") ?? "").split(",").map((s) => s.trim()).filter((s) => /^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(s)).slice(0, 60);
    const m = await stockQuotes(syms);
    return NextResponse.json({ quotes: Object.fromEntries(syms.map((s) => [s.toUpperCase(), m.get(s.toUpperCase()) ?? null])) }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return apiFail("mirror-market", e, {});
  }
}
