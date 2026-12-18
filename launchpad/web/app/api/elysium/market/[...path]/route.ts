// /api/elysium/market/*: the Elysium all-launchpad market (every token, every venue) from the ElysPad indexer
// (pushapp/elysium, Fly app elyspad-api), fetched same-site so the page needs no new CSP host. Read-only GETs on an
// allow-list of paths; token logos (/img/<address>) pass through as images.
import { NextResponse } from "next/server";
import { filterListForHost } from "@/lib/elysium/brandHidden";
import { UpstreamCache } from "@/lib/elysium/upstreamCache";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// ELYSPAD_API: server-only override (e.g. a staging indexer); never reaches the browser.
const UPSTREAM = () => (/^https:\/\/\S+$/.test(process.env.ELYSPAD_API?.trim() ?? "") ? process.env.ELYSPAD_API!.trim().replace(/\/$/, "") : "https://elyspad-api.fly.dev");
const ADDR = "0x[0-9a-fA-F]{40}";
const ALLOWED: [RegExp, (m: RegExpMatchArray) => string, number][] = [
  [/^tokens$/, () => "/api/tokens", 3],
  [/^config$/, () => "/api/config", 5],
  [/^boxa-score$/, () => "/api/boxa-score", 30],
  [new RegExp(`^token/(${ADDR})$`), (m) => `/api/token/${m[1]}`, 3],
  [new RegExp(`^candles/(${ADDR})$`), (m) => `/api/candles/${m[1]}`, 10],
  [new RegExp(`^trades/(${ADDR})$`), (m) => `/api/trades/${m[1]}`, 1],
  [new RegExp(`^history/(${ADDR})$`), (m) => `/api/history/${m[1]}`, 0],
  [new RegExp(`^img/(${ADDR})$`), (m) => `/img/${m[1].toLowerCase()}`, 86400],
];
const IMAGE = /^image\/(png|jpe?g|webp|gif|avif|svg\+xml)$/;
// one indexer read per URL per max-age for ALL visitors, and the last good answer through an indexer hiccup
// (lib/elysium/upstreamCache.ts; 2026-11-08: every visitor's poll reached elyspad-api and tipped it into CPU throttling)
const G = globalThis as { __elysiumMarketCache?: UpstreamCache };
const SHARED = (G.__elysiumMarketCache ??= new UpstreamCache(1500));
const STALE_MS = 120_000;

export async function GET(req: Request, ctx: { params: Promise<{ path: string[] }> }) {
  const sub = (await ctx.params).path.join("/");
  for (const [re, to, maxAge] of ALLOWED) {
    const m = sub.match(re);
    if (!m) continue;
    const qs = new URL(req.url).search;
    try {
      const target = UPSTREAM() + to(m) + (qs.length < 300 ? qs : "");
      if (!sub.startsWith("img/")) {
        const c = await SHARED.get(target, maxAge * 1000, STALE_MS, async () => {
          const r = await fetch(target, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
          return { status: r.status, body: await r.text() };
        }, Date.now, { swr: req.headers.get("x-elysium-seed") === "1" });
        let body = c.body;
        // The token list as THIS host shows it ($ELYSPAD stays off unipad.club, lib/elysium/brandHidden.ts).
        if (sub === "tokens" && c.status === 200) {
          try { body = JSON.stringify(filterListForHost(JSON.parse(body), req.headers.get("x-forwarded-host") ?? req.headers.get("host"))); } catch { /* not JSON: pass through */ }
        }
        return new NextResponse(body, { status: c.status, headers: { "Content-Type": "application/json", "Cache-Control": c.stale ? "no-store" : `public, max-age=${maxAge}`, Vary: "Host", "X-Content-Type-Options": "nosniff", ...(c.stale ? { "X-Elysium-Stale": String(Math.round((Date.now() - c.at) / 1000)), "X-Elysium-At": String(c.at) } : {}) } });
      }
      const r = await fetch(target, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
      const type = (r.headers.get("content-type") || "").split(";")[0];
      if (!r.ok || !IMAGE.test(type)) return new NextResponse(null, { status: 404, headers: { "Cache-Control": "public, max-age=600" } });
      // An SVG logo is someone else's file: no scripts, no fetches, ever.
      // The indexer's max-age when shorter: a logo still being fetched comes back as the ticker mark for 60 s only.
      const up = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1]);
      const age = Number.isFinite(up) && up >= 0 && up < maxAge ? up : maxAge;
      return new NextResponse(r.body, { headers: { "Content-Type": type, "Cache-Control": `public, max-age=${age}`, "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "X-Content-Type-Options": "nosniff" } });
    } catch {
      return NextResponse.json({ error: "The Elysium market is unavailable right now." }, { status: 502, headers: { "Cache-Control": "no-store" } });
    }
  }
  return NextResponse.json({ error: "Not found" }, { status: 404 });
}
