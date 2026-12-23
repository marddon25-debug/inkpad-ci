"use client";
// The app fee's LIVE rate in the browser. The owner sets APP_FEE_BPS on the server; this fetches
// it ONCE per session from /api/fee-model?app=1 and writes it into lib/appFee.ts's live binding,
// which every trading path reads. Any failure (offline, bad JSON, a value out of range) leaves the
// default 0.3% in force: the fetch can only ever change the rate to a parsed, capped value.
import { useSyncExternalStore } from "react";
import { APP_FEE_DEFAULT_BPS, bpsLabel, getAppFeeBps, parseAppFeeBps, setAppFeeBps, subscribeAppFee } from "@/lib/appFee";
import { withBase } from "@/lib/basePath";

const SESSION_KEY = "appFeeBps:v1";
let loading: Promise<number> | null = null;

/** Pure: the rate a /api/fee-model?app=1 body carries, or the default for anything else. */
export function appFeeFromResponse(body: unknown): number {
  if (!body || typeof body !== "object") return APP_FEE_DEFAULT_BPS;
  return parseAppFeeBps((body as { appFeeBps?: unknown }).appFeeBps);
}

/** Load the live rate once per session (memoised; also cached in sessionStorage so a reload in
 *  the same tab does not ask again). Resolves to the rate in force. Never rejects. */
export function loadAppFeeBps(fetcher: typeof fetch = fetch): Promise<number> {
  if (loading) return loading;
  loading = (async () => {
    try {
      const cached = sessionStorage.getItem(SESSION_KEY);
      if (cached !== null) return setAppFeeBps(cached);
    } catch { /* storage blocked: fetch below */ }
    try {
      const r = await fetcher(withBase("/api/fee-model?app=1"), { cache: "no-store" });
      if (!r.ok) return getAppFeeBps();
      const body = await r.json();
      const bps = setAppFeeBps(appFeeFromResponse(body));
      try { sessionStorage.setItem(SESSION_KEY, String(bps)); } catch { /* fine */ }
      return bps;
    } catch {
      return getAppFeeBps();
    }
  })();
  return loading;
}

/** The live app fee for a component: re-renders when the session's rate arrives. */
export function useAppFeeBps(): { bps: number; label: string } {
  if (typeof window !== "undefined" && !loading) void loadAppFeeBps();
  const bps = useSyncExternalStore(subscribeAppFee, getAppFeeBps, () => APP_FEE_DEFAULT_BPS);
  return { bps, label: bpsLabel(bps) };
}
