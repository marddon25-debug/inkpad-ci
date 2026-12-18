"use client";
// Instant navigation (2026-11-11): a link the pointer rests on, a finger touches or the keyboard focuses is fetched
// before the click. router.prefetch() is a FULL prefetch, kept in the client cache for staleTimes.static (5 min by
// default) and used by the tap; Link's default "auto" prefetch of a dynamic route stops at the nearest loading.js and
// is not reused (node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/staleTimes.md).
// The token route seeds prefetch requests with its header data (app/(site)/token/[address]/layout.tsx), and a token
// link also primes the page's own summary + market polls, so the tapped page has its numbers on the first frame.
import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { prefetch as pollPrefetch } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";

type Router = ReturnType<typeof useRouter>;

const TOKEN_HREF = /^\/token\/(0x[0-9a-fA-F]{40})\?chain=([a-z0-9-]+)/;
// once per link per 30 s: a pointer sweeping across a grid of cards must not fan out
const WARM_EVERY_MS = 30_000;
const warmed = new Map<string, number>();

export function warmRoute(router: Router, href: string | null | undefined): void {
  if (!href || !href.startsWith("/") || href.startsWith("//")) return;
  const now = Date.now();
  if (now - (warmed.get(href) ?? 0) < WARM_EVERY_MS) return;
  warmed.set(href, now);
  if (warmed.size > 500) warmed.clear();
  try { router.prefetch(href); } catch { /* best effort */ }
  const m = TOKEN_HREF.exec(href);
  // NOT done (measured 2026-11-12): import()ing the token page's client module here to preload its chunks. Turbopack
  // gives that import its own chunk group: a hover fetched 20 files / 496 KB and the tap still fetched 45 different
  // files / 604 KB (no shared names). Extra download, no faster tap.
  // Elysium's other-launchpad tokens read the indexer, not these routes: their prefetch above is all they need
  if (m && m[2] !== "elysium-mainnet") {
    pollPrefetch(withBase(`/api/token/${m[1]}?chain=${m[2]}`), { persist: true });
    pollPrefetch(withBase(`/api/token/${m[1]}/market?chain=${m[2]}`), { persist: true });
  }
}

/** Handlers for a link: warm it on mouse hover, on touch (a finger lands ~100 ms before the click fires) and on focus. */
export function useWarmLink(href: string | null | undefined) {
  const router = useRouter();
  const warm = useCallback(() => warmRoute(router, href), [router, href]);
  return {
    onPointerEnter: (e: { pointerType?: string }) => { if (e.pointerType === "mouse") warm(); },
    onTouchStart: warm,
    onFocus: warm,
  };
}
