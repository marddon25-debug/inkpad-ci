"use client";
// The live cost of Instant (Relay) out of Elysium, for the exit picker (lib/bridge/elysiumExit.ts says why one reference
// quote is honest). One quote per token per minute, shared by every card on the page; a failed quote shows "-".
import { useEffect, useState } from "react";
import { quoteTransfer } from "@/lib/client/relay";
import { RELAY_ORIGINS } from "@/lib/relayBuy";
import { ELYSIUM_EXIT_REF, QUOTE_ONLY_USER, exitCostPct, type ElysiumExitSymbol } from "@/lib/bridge/elysiumExit";
import { ELYSIUM_ID, HYPEREVM_ID } from "@/lib/bridge/elysium";

const TTL_MS = 60_000;
const cache = new Map<ElysiumExitSymbol, { pct: number | null; at: number; p?: Promise<number | null> }>();

function quotePct(symbol: ElysiumExitSymbol, user: string): Promise<number | null> {
  const hit = cache.get(symbol);
  if (hit?.p) return hit.p;
  if (hit && Date.now() - hit.at < TTL_MS) return Promise.resolve(hit.pct);
  const origin = RELAY_ORIGINS.find((o) => o.chainId === ELYSIUM_ID && o.symbol === symbol);
  const dest = RELAY_ORIGINS.find((o) => o.chainId === HYPEREVM_ID && o.symbol === symbol);
  if (!origin || !dest) return Promise.resolve(null);
  const amount = ELYSIUM_EXIT_REF[symbol];
  const p = quoteTransfer({ origin, dest, user, recipient: user, amount })
    .then((q) => exitCostPct(amount, BigInt(q.out.amount)))
    .catch(() => null)
    .then((pct) => { cache.set(symbol, { pct, at: Date.now() }); return pct; });
  cache.set(symbol, { pct: hit?.pct ?? null, at: hit?.at ?? 0, p });
  return p;
}

/** Relay's live cost (percent) to leave Elysium with `symbol`, refreshed every minute while `enabled`; null while unknown. */
export function useElysiumInstantCost(symbol: ElysiumExitSymbol | null, user: string | null, enabled: boolean): number | null {
  const [pct, setPct] = useState<number | null>(() => (symbol ? cache.get(symbol)?.pct ?? null : null));
  useEffect(() => {
    if (!enabled || !symbol) return;
    let live = true;
    setPct(cache.get(symbol)?.pct ?? null);
    const run = () => { void quotePct(symbol, user ?? QUOTE_ONLY_USER).then((v) => { if (live) setPct(v); }); };
    run();
    const id = setInterval(run, TTL_MS);
    return () => { live = false; clearInterval(id); };
  }, [symbol, user, enabled]);
  return enabled ? pct : null;
}
