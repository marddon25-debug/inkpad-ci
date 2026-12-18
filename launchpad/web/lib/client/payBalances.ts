"use client";
// The "Pay with" picker's other-chain balances (EVM + Solana), read in the background: the first read waits until
// the page settled (idle, at most 1.5 s), then every 30 s while visible. The terminal never waits on it; the server
// batches and caches the reads (app/api/starknet/pay-balances).
import { useEffect, useMemo, useState } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";

export interface PayBalRow { key: string; raw: string | null; decimals: number; priceUsd?: number }
export interface PayBalances { at: number; rows: PayBalRow[]; unread: string[] }

export const PAY_BAL_EVERY_MS = 30_000;

export function payBalancesUrl(evm?: string | null, sol?: string | null): string | null {
  const e = evm && /^0x[0-9a-fA-F]{40}$/.test(evm) ? evm : "";
  const s = sol && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sol) ? sol : "";
  if (!e && !s) return null;
  return withBase(`/api/starknet/pay-balances?${[e && `evm=${e}`, s && `sol=${s}`].filter(Boolean).join("&")}`);
}

export function usePayBalances(evm?: string | null, sol?: string | null): { data: PayBalances | null; byKey: Map<string, PayBalRow>; loading: boolean } {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (id: number) => void };
    if (w.requestIdleCallback) { const id = w.requestIdleCallback(() => setReady(true), { timeout: 1_500 }); return () => w.cancelIdleCallback?.(id); }
    const t = setTimeout(() => setReady(true), 800);
    return () => clearTimeout(t);
  }, []);
  const q = usePoll<PayBalances>(ready ? payBalancesUrl(evm, sol) : null, { every: PAY_BAL_EVERY_MS });
  const byKey = useMemo(() => new Map((q.data?.rows ?? []).map((r) => [r.key, r])), [q.data]);
  return { data: q.data, byKey, loading: q.loading };
}
