// GET /api/og/<address> - the token's social card at a STABLE URL. Next 16 serves the page's own card
// (app/(site)/token/[address]/opengraph-image.tsx) under a build-hashed path, so the hard-coded
// /token/<address>/opengraph-image link in /api/token-info and the "Share card" button 404'd (audit 2026-11-02 r3
// UI-1). Same renderer, same 5-minute cache.
import Image from "@/app/(site)/token/[address]/opengraph-image";

export const revalidate = 300;

export async function GET(_req: Request, ctx: { params: Promise<{ address: string }> }) {
  const res = await Image({ params: ctx.params });
  res.headers.set("cache-control", "public, max-age=300, s-maxage=300");
  return res;
}
