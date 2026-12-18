"use client";
// APTOS MARKETS, LIVE IN THE BROWSER (see lib/move/aptosLive.ts). While the token page is visible the tab reads the
// market's Market resource every second (every 500 ms while an order is armed): one cheap REST read, spent from the
// VISITOR's own per-IP Aptos budget, not the server's (every 2 s when the market is quiet). When its `trades` counter moves:
//   - the new transactions' exact Trade rows go straight onto the chart and the tape (postOptimisticTrades; the
//     server tape's copy of the same transaction replaces them), and the server is asked for a fresh read;
//   - the holders card re-reads (APTOS_HOLDERS_KICK) about a second later.
// Own trades: drawn at broadcast (aptosShowPending), replaced by the committed rows (aptosShowCommitted), taken back
// on a revert (aptosDropPending).
import { useEffect, useRef, useState } from "react";
import { dropOptimisticTx, kickTrades, postOptimisticTrades, type OptimisticTrade } from "@/lib/client/liveTrades";
import type { AptosCommitted, AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import { aptosCommittedTrades, aptosMarketResource, aptosMarketState, aptosPendingTrade, aptosSpot, aptosTradeRowsFromTx, aptosVersionsAfter, type AptosMarketState } from "@/lib/move/aptosLive";
import { aptosTradeToTrade, type MoveTrade } from "@/lib/move/moveTrades";

/** Fired after a market traded: Aptos holder lists re-read. detail: { token } */
export const APTOS_HOLDERS_KICK = "unipad:aptos-holders-kick";
const kickHolders = (token: string) => typeof window !== "undefined" && window.dispatchEvent(new CustomEvent(APTOS_HOLDERS_KICK, { detail: { token: token.toLowerCase() } }));

const asOpt = (t: MoveTrade) => t as unknown as OptimisticTrade; // same shape; venue may be "curve"

export function aptosShowPending(cfg: AptosLaunchpadConfig, token: string, p: { side: "buy" | "sell"; native: bigint; tokens: bigint; trader: string; hash: string; graduated: boolean }): void {
  const row = aptosPendingTrade({ ...p, decimals: cfg.decimals, nativeDecimals: cfg.nativeDecimals });
  if (row) postOptimisticTrades(token, [asOpt(row)]);
}
export function aptosShowCommitted(cfg: AptosLaunchpadConfig, token: string, tx: AptosCommitted): void {
  const rows = aptosCommittedTrades(cfg, token, tx);
  if (rows.length) { dropOptimisticTx(token, tx.hash); postOptimisticTrades(token, rows.map(asOpt)); }
  kickTrades();
  setTimeout(() => kickHolders(token), 1_000);
}
export function aptosDropPending(token: string, hash: string): void { dropOptimisticTx(token, hash); }

export interface AptosLiveOptions { indexerUrl: string; fast?: boolean }

/** The market's live state (null until read) + its spot price; draws other wallets' trades as they land. */
export function useAptosLive(cfg: AptosLaunchpadConfig, token: string, opts: AptosLiveOptions): { state: AptosMarketState | null; spot: number; readMs: number } {
  const [state, setState] = useState<AptosMarketState | null>(null);
  const [readMs, setReadMs] = useState(0);
  const fastRef = useRef(!!opts.fast);
  fastRef.current = !!opts.fast;
  const rpc = cfg.rpcUrl.replace(/\/$/, "");
  const path = aptosMarketResource(cfg, token);
  useEffect(() => {
    let dead = false, timer: ReturnType<typeof setTimeout> | null = null, fails = 0;
    let lastTrades: bigint | null = null, lastVersion = 0n, busy = false, lastChange = Date.now();
    const seen = new Set<string>();
    // New rows after `lastVersion`. The indexer trails the chain by ~1 s, so a counter that moved with nothing new
    // to show yet is asked again (every 400 ms, up to ~5 s).
    const pullNew = async (want: number) => {
      let got = 0;
      for (let attempt = 0; attempt < 12 && got < want && !dead; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, 400));
        const versions = await aptosVersionsAfter(opts.indexerUrl, token, lastVersion).catch(() => [] as string[]);
        const fresh = versions.filter((v) => !seen.has(v));
        const rows: MoveTrade[] = [];
        await Promise.all(fresh.map(async (v) => {
          const r = await fetch(`${rpc}/transactions/by_version/${v}`, { cache: "no-store", signal: AbortSignal.timeout(6000) }).catch(() => null);
          const tx = r?.ok ? await r.json().catch(() => null) : null;
          if (!tx) return;
          seen.add(v);
          for (const row of aptosTradeRowsFromTx(cfg, token, tx)) { const t = aptosTradeToTrade(row, cfg.decimals, cfg.nativeDecimals); if (t) rows.push(t); }
        }));
        for (const v of versions) if (BigInt(v) > lastVersion && seen.has(v)) lastVersion = BigInt(v);
        if (rows.length) { postOptimisticTrades(token, rows.map(asOpt)); got += rows.length; }
      }
    };
    const tick = async () => {
      if (dead) return;
      if (!document.hidden && !busy) {
        busy = true;
        const t0 = performance.now();
        try {
          const r = await fetch(`${rpc}${path}`, { cache: "no-store", signal: AbortSignal.timeout(5000) });
          const s = r.ok ? aptosMarketState((await r.json())?.data) : null;
          if (!s) throw new Error(String(r.status));
          fails = 0;
          // Re-render only when the market changed (a read every second must not re-render the page every second).
          if (!dead) setState((p) => (p && p.trades === s.trades && p.vN === s.vN && p.vT === s.vT && p.graduated === s.graduated && p.poolNative === s.poolNative ? p : s));
          if (!dead && (lastTrades === null || s.trades !== lastTrades)) setReadMs(Math.round(performance.now() - t0));
          if (lastTrades === null) {
            lastTrades = s.trades;
            // Baseline: the newest transaction that touched the token (the page's tape already shows it and older).
            const head = await aptosVersionsAfter(opts.indexerUrl, token, 0n, fetch, 1).catch(() => [] as string[]);
            if (head[0]) { lastVersion = BigInt(head[0]); seen.add(head[0]); }
          } else if (s.trades !== lastTrades) {
            const moved = Number(s.trades - lastTrades);
            lastChange = Date.now();
            lastTrades = s.trades;
            kickTrades();
            setTimeout(() => kickHolders(token), 1_000);
            void pullNew(Math.max(1, moved));
          }
        } catch { fails++; }
        busy = false;
      }
      // Each read spends the VISITOR's Aptos Labs budget (40k compute units / 5 min per IP, shared with everything
      // else they run): 1 s while the market is trading (a change in the last 2 min), 2 s when quiet, 500 ms while an
      // order is armed; x2 back-off on errors (429), up to 15 s.
      const every = fastRef.current ? 500 : Date.now() - lastChange < 120_000 ? 1_000 : 2_000;
      timer = setTimeout(tick, fails ? Math.min(15_000, every * 2 ** fails) : every);
    };
    void tick();
    return () => { dead = true; if (timer) clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cfg identity is module + RPC
  }, [rpc, path, token, opts.indexerUrl]);
  const spot = state ? aptosSpot(state, cfg.decimals, cfg.nativeDecimals) : 0;
  return { state, spot, readMs };
}
