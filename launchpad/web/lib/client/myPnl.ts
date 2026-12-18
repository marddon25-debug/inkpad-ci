"use client";
// The connected wallet's own P&L (/api/pnl, owner-only: it answers to the signed-in session).
// One request per 30 s while the tab is visible; nothing at all until the wallet has signed in.
import { useCallback, useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { sessionHeaders, useSession } from "@/lib/client/account";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { pnlTotals, type PnlTotals } from "@/lib/pnl";
import type { OwnPosition } from "@/lib/server/profiles";
import { otherLaunchpadsNote } from "@/lib/elysiumWalletTrades";

export type MyPnl =
  | { state: "off" } // no wallet / accounts disabled
  | { state: "signin"; signIn: () => Promise<unknown>; busy: boolean }
  | { state: "loading" }
  | { state: "error"; error: string }
  | { state: "ready"; positions: OwnPosition[]; totals: PnlTotals; at: number; partialChains: string[]; otherNote: string };



export function useMyPnl(enabled = true): MyPnl {
  const s = useSession();
  const [data, setData] = useState<Extract<MyPnl, { state: "ready" | "error" | "loading" }>>({ state: "loading" });

  const load = useCallback(async () => {
    if (!s.address || !s.signedIn) return;
    try {
      const r = await fetch(withBase("/api/pnl"), { headers: sessionHeaders(s.address) });
      if (r.status === 404) { setData({ state: "error", error: "off" }); return; }
      const d = await r.json();
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      const positions = (d.positions ?? []) as OwnPosition[];
      setData({
        state: "ready", positions, at: d.at, totals: pnlTotals(positions),
        partialChains: (d.chains ?? []).filter((c: { ok: boolean; truncated: boolean }) => !c.ok || c.truncated).map((c: { chain: string }) => c.chain),
        otherNote: otherLaunchpadsNote(d.chains ?? []),
      });
    } catch (e) {
      setData((cur) => (cur.state === "ready" ? cur : { state: "error", error: String((e as Error)?.message || e) }));
    }
  }, [s.address, s.signedIn]);

  useEffect(() => {
    if (!enabled || !s.signedIn) return;
    void load();
    const t = visibleInterval(load, 30_000);
    return () => clearInterval(t);
  }, [enabled, s.signedIn, load]);

  if (!enabled || !s.address) return { state: "off" };
  if (!s.signedIn) return { state: "signin", signIn: s.signIn, busy: s.busy };
  if (data.state === "error" && data.error === "off") return { state: "off" };
  return data;
}
