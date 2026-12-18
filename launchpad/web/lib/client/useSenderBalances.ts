"use client";
// Live balances for a bulk bridge's sender wallets (connected wallet, pasted keys, bundle wallets):
// read at once when the set changes, then on the shared live tick (lib/client/useLiveTick.ts: 2.5 s
// while visible, at once on focus / after a send), throttled by set size so 100 wallets don't hammer
// the balance route. A failed read keeps the last good figures.
import { useEffect, useRef, useState } from "react";
import { useLiveTick } from "./useLiveTick";

export interface SenderBalances { bals: Map<string, bigint>; total: bigint; empty: number; at: number; loading: boolean }

const everyFor = (n: number) => (n <= 3 ? 2_500 : n <= 20 ? 5_000 : 15_000);

export function useSenderBalances(addresses: string[], read: (addrs: string[]) => Promise<bigint[]>, scope: string): SenderBalances {
  const tick = useLiveTick();
  const setKey = `${scope}|${addresses.join(",")}`;
  const [state, setState] = useState<SenderBalances>({ bals: new Map(), total: 0n, empty: 0, at: 0, loading: false });
  const readRef = useRef(read);
  readRef.current = read;
  const last = useRef({ key: "", at: 0, busy: false });

  useEffect(() => {
    const fresh = last.current.key !== setKey;
    if (fresh) { last.current = { key: setKey, at: 0, busy: false }; setState({ bals: new Map(), total: 0n, empty: 0, at: 0, loading: addresses.length > 0 }); }
    if (!addresses.length || last.current.busy) return;
    if (!fresh && Date.now() - last.current.at < everyFor(addresses.length)) return;
    last.current.busy = true;
    const key = setKey;
    readRef.current(addresses)
      .then((vals) => {
        if (last.current.key !== key) return;
        const bals = new Map(addresses.map((a, i) => [a, vals[i] ?? 0n]));
        setState({ bals, total: vals.reduce((s, v) => s + (v ?? 0n), 0n), empty: vals.filter((v) => !v).length, at: Date.now(), loading: false });
      })
      .catch(() => { if (last.current.key === key) setState((s) => ({ ...s, loading: false })); })
      .finally(() => { if (last.current.key === key) { last.current.busy = false; last.current.at = Date.now(); } });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [setKey, tick]);

  return state;
}
