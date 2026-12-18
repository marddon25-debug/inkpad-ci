import { mirrorDeployments } from "@/lib/mirrors";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/**
 * GET /api/stock-logo/TSLA.png - a Uni stock's logo as a square PNG on UniPad's own domain: the URL wallets
 * (wallet_watchAsset), token lists and listing sites get. A stable https PNG works where an SVG or data: URI
 * doesn't (MetaMask mobile, Trust, CoinGecko). Only tickers of listed Uni stocks are served (not an open proxy).
 */
const TTL_MS = 24 * 3600_000;
const g = globalThis as unknown as { __stockLogo?: Map<string, { at: number; bytes: Uint8Array }> };
const cache = (g.__stockLogo ??= new Map());
const listed = () => new Set(mirrorDeployments().flatMap((d) => d.stocks.map((s) => s.symbol.toUpperCase())));

export async function GET(req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const m = /^([A-Za-z][A-Za-z0-9-]{0,9})\.png$/.exec(file);
  const t = m?.[1].toUpperCase() ?? "";
  if (!t || !listed().has(t)) return new Response("Not found", { status: 404 });
  let hit = cache.get(t);
  if (!hit || Date.now() - hit.at > TTL_MS) {
    if (!rateLimit(`stock-logo:${callerIp(req)}`, 60, 60_000)) return new Response("Too many requests", { status: 429 });
    const r = await fetch(`https://financialmodelingprep.com/image-stock/${t}.png`, { cache: "no-store", signal: AbortSignal.timeout(8000) }).catch(() => null);
    const bytes = r?.ok ? new Uint8Array(await r.arrayBuffer()) : null;
    // PNG magic number, <= 512 KB
    if (!bytes || bytes.length > 512 * 1024 || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
      if (hit) return png(hit.bytes);
      return new Response("Not found", { status: 404 });
    }
    hit = { at: Date.now(), bytes };
    cache.set(t, hit);
  }
  return png(hit.bytes);
}

const png = (bytes: Uint8Array) => new Response(bytes as unknown as BodyInit, {
  headers: { "content-type": "image/png", "cache-control": "public, max-age=86400, s-maxage=86400", "access-control-allow-origin": "*", "x-content-type-options": "nosniff" },
});
