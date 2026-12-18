import type { Metadata } from "next";
import { headers } from "next/headers";
import { TradeChunksPreload } from "@/components/TradeChunksPreload";
import { PollSeed } from "@/lib/client/poll";
import { ElysSeedProvider } from "./TokenPageClient";
import { elysSeedFor, seedFor } from "./seed";
import { ARC_KEY } from "@/lib/arcOnly";
import { tokenInfoAnyChain, tokenInfoList, tokenPageUrl, type TokenInfo } from "@/lib/server/tokenInfo";

// The token page is a client component; this layout gives each token its own title, description and canonical
// URL (chain included), so search results name the token instead of the site. Arc launches come from the cached
// Arc token list (the one /api/token-info serves: findToken alone misses the v4 launchers); anything else falls
// back to the any-chain lookup. A preview is never worth a slow first byte: no answer in 1.2 s, the generic metadata.
const one = (s: string) => s.replace(/\s+/g, " ").trim();

async function lookup(address: string): Promise<TokenInfo | null> {
  const a = address.toLowerCase();
  const arc = (await tokenInfoList(ARC_KEY).catch(() => [] as TokenInfo[])).find((t) => t.address.toLowerCase() === a);
  return arc ?? (await tokenInfoAnyChain(address).catch(() => null));
}

export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return {};
  const t = await Promise.race([lookup(address), new Promise<null>((r) => setTimeout(() => r(null), 1200))]);
  if (!t) return {};
  const name = one(t.name).slice(0, 48);
  const sym = one(t.symbol).slice(0, 16);
  const title = `${name || sym}${sym && name ? ` ($${sym})` : ""} on ${t.chainName}`;
  const description = t.description
    ? one(t.description).slice(0, 160)
    : `${name || sym} on ${t.chainName}: price, chart, holders and trades, and buy or sell on UniPad.`;
  const url = tokenPageUrl(t.chain, t.address);
  return { title: { absolute: `${title} | UniPad` }, description, alternates: { canonical: url }, openGraph: { title, description, type: "website", url } };
}

// THE FIRST SCREEN, IN THE FIRST BYTES. On a DIRECT load (a document request) this layout awaits the page's seed
// (./seed.ts: the token summary, market and opening candles from this server's own caches, 350 ms cap each, the
// Elysium indexer's last good read) ABOVE loading.tsx's boundary, and the page below is synchronous, so the boundary
// never suspends: the header, price and stat tiles go out in the document's first flush, ahead of the RSC payload.
// v440-v442 awaited it in an async page under the boundary: the skeleton flushed first and the header came last,
// behind ~500 KB of payload (UNIPAD/AMC price 1.0 s -> 4.5-5.6 s on a throttled phone, 2026-11-11).
// An IN-APP TAP is an RSC request (Next sets `rsc: 1`): no seed and no wait, so the navigation answers at once and the
// page shows its own skeleton until its reads land, as before.
// The wrappers render on both paths (an empty seed on a tap), so the tree's shape never changes between them.
export default async function TokenLayout({ children, params }: { children: React.ReactNode; params: Promise<{ address: string }> }) {
  const h = await headers();
  const chain = h.get("x-token-chain") ?? "";
  const direct = h.get("rsc") !== "1";
  const address = (await params).address;
  const [seed, elysSeed] = direct ? await Promise.all([seedFor(address, chain, h), elysSeedFor(address, chain, h)]) : [{}, undefined];
  return (
    <>
      {chain !== "elysium-mainnet" && <TradeChunksPreload />}
      <PollSeed seed={seed}><ElysSeedProvider value={elysSeed}>{children}</ElysSeedProvider></PollSeed>
    </>
  );
}
