"use client";
// How long leaving Elysium through its own bridge takes right now (GET /api/elysium/exit-delay: the rollup's challenge
// period, read from the chain by the server; lib/bridge/elysium.ts says why it is never a constant). One request per
// 5 minutes shared by every card on the page. null until it answers and whenever it can't be read: show "-" then.
import { useEffect, useState } from "react";
import type { ExitDelay } from "@/lib/bridge/elysium";

const TTL_MS = 5 * 60_000;
let last: { at: number; v: ExitDelay | null } = { at: 0, v: null };
let flight: Promise<ExitDelay | null> | null = null;
const subs = new Set<(v: ExitDelay | null) => void>();

export function fetchElysiumExitDelay(): Promise<ExitDelay | null> {
  if (Date.now() - last.at < TTL_MS) return Promise.resolve(last.v);
  flight ??= fetch(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/elysium/exit-delay`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { delay?: ExitDelay | null } | null) => (j?.delay && j.delay.etaS > 0 ? j.delay : null))
    .catch(() => null)
    .then((v) => {
      // an unread answer is asked again in 30 s rather than kept for the whole TTL
      last = { at: v ? Date.now() : Date.now() - TTL_MS + 30_000, v };
      flight = null;
      subs.forEach((f) => f(v));
      return v;
    });
  return flight;
}

export function useElysiumExitDelay(enabled = true): ExitDelay | null {
  const [v, setV] = useState<ExitDelay | null>(last.v);
  useEffect(() => {
    if (!enabled) return;
    subs.add(setV);
    void fetchElysiumExitDelay();
    const t = setInterval(() => void fetchElysiumExitDelay(), 60_000);
    return () => { subs.delete(setV); clearInterval(t); };
  }, [enabled]);
  return v;
}
