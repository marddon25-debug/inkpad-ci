import { NextResponse, type NextRequest } from "next/server";
import { tokenHrefFor } from "@/lib/client/tokenChainLookup";

// A token link without ?chain= (an old link, a pasted address, a share that dropped the query) used to open the page,
// hydrate it, fetch /api/discover in the browser and router.replace to the token's own network before reading
// anything: three round trips after hydration (measured 2026-11-02 on a phone: market cap at 4.0 s vs 2.3 s with
// ?chain=). The same lookup happens here instead, before any HTML, against the server's own cached feed, and
// redirects to that feed entry's `href`, which is exactly where the page's own lookup sends it
// (app/(site)/token/[address]/page.tsx). Not on the feed: resolved below (resolve). A slow or failed read falls through
// to the page, which does the same lookup itself.

type Entry = { address: string; coinType?: string; href: string };
let feed: { at: number; map: Map<string, string> } | null = null;
let inflight: Promise<Map<string, string> | null> | null = null;
const FRESH_MS = 30_000;

function load(req: NextRequest): Promise<Map<string, string> | null> {
  if (feed && Date.now() - feed.at < FRESH_MS) return Promise.resolve(feed.map);
  inflight ??= (async () => {
    // Loopback when the port is known (the Fly server sets PORT), else the request's own origin.
    const port = process.env.PORT;
    const origin = port ? `http://127.0.0.1:${port}` : req.nextUrl.origin;
    try {
      const r = await fetch(`${origin}${req.nextUrl.basePath}/api/discover`, { cache: "no-store", signal: AbortSignal.timeout(1_500) });
      if (!r.ok) return feed?.map ?? null;
      const d = (await r.json()) as { tokens?: Entry[] };
      const map = new Map<string, string>();
      for (const t of d.tokens ?? []) {
        if (t.href) map.set(t.address.toLowerCase(), t.href);
        if (t.href && t.coinType) map.set(t.coinType.toLowerCase(), t.href);
      }
      feed = { at: Date.now(), map };
      return map;
    } catch {
      return feed?.map ?? null;
    } finally {
      inflight = null;
    }
  })();
  return inflight;
}

// NOT on the feed (the feed hides the owner's own launches and lists a few dozen tokens: 2026-11-11, Arc UNIPAD opened
// as an Elysium token, "Token not found on any HYPE pool", in a browser last used on Elysium): the same resolver the
// page uses (lib/client/tokenChainLookup.ts: /api/token-info, every launch on every network, + the Elysium indexer for
// any Elysium launchpad's token), within the same 1.5 s. A hit is kept 10 min, a miss 30 s; a slow answer is not a
// miss, the page's own lookup takes over as before.
const resolved = new Map<string, { at: number; href: string | null }>();
const HIT_MS = 600_000, MISS_MS = 30_000;
async function resolve(req: NextRequest, address: string): Promise<string | null> {
  const k = address.toLowerCase();
  const memo = resolved.get(k);
  if (memo && Date.now() - memo.at < (memo.href ? HIT_MS : MISS_MS)) return memo.href;
  const port = process.env.PORT;
  const origin = port ? `http://127.0.0.1:${port}` : req.nextUrl.origin;
  const signal = AbortSignal.timeout(1_500);
  try {
    const href = await tokenHrefFor(address, (u) => fetch(`${origin}${u}`, { cache: "no-store", signal }).then((r) => (r.ok ? r.json() : null)), (p) => `${req.nextUrl.basePath}${p}`);
    if (signal.aborted) return null; // timed out: no verdict, nothing remembered
    resolved.set(k, { at: Date.now(), href });
    if (resolved.size > 5_000) resolved.delete(resolved.keys().next().value!);
    return href;
  } catch {
    return null;
  }
}

// Every token page passes its ?chain= upstream as x-token-chain: the layout uses it to put the trade boxes' code in the
// first load for every chain but Elysium (app/(site)/token/[address]/layout.tsx). A client-sent copy is dropped.
const CHAIN_HEADER = "x-token-chain";
function withChain(req: NextRequest, chain: string | null): NextResponse {
  const h = new Headers(req.headers);
  h.delete(CHAIN_HEADER);
  if (chain && /^[a-z0-9-]{1,40}$/.test(chain)) h.set(CHAIN_HEADER, chain);
  return NextResponse.next({ request: { headers: h } });
}

export async function proxy(req: NextRequest) {
  const chain = req.nextUrl.searchParams.get("chain");
  if (chain !== null) return withChain(req, chain);
  // (Router fetches arrive here too, without their rsc headers: their fetch follows the redirect to the same URL the
  // page's own lookup would have replaced to.)
  const raw = decodeURIComponent(req.nextUrl.pathname.split("/").pop() ?? "");
  const address = raw.toLowerCase();
  const href = (await load(req))?.get(address) ?? (/^0x[0-9a-f]{40}$/.test(address) ? await resolve(req, raw) : null);
  if (!href) return withChain(req, null);
  const to = new URL(`${req.nextUrl.basePath}${href}`, req.url);
  // Keep any other query the link carried (?ref=, utm…): the feed href only adds the chain.
  req.nextUrl.searchParams.forEach((v, k) => { if (!to.searchParams.has(k)) to.searchParams.set(k, v); });
  // Behind Fly the app sees http://; answer with the visitor's own scheme so there's no second hop to https.
  // (The Location must be absolute: Next's proxy adapter rejects a relative one.)
  const proto = req.headers.get("x-forwarded-proto")?.split(",")[0].trim();
  if (proto === "https" || proto === "http") to.protocol = `${proto}:`;
  return NextResponse.redirect(to, 307);
}

export const config = {
  matcher: ["/token/:address"],
};
