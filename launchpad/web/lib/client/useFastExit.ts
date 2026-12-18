"use client";
// What the server says about the zero-fee fast exit right now (GET /api/elysium/fastexit): which pairs are deployed and
// what UniPad's own reserve can pay. One request per 10 s shared by every card on the page. Until it answers, and
// whenever it fails, everything reads as off: the page then offers only what it can stand behind.
import { useEffect, useState } from "react";
import { FAST_EXIT_OFF, type FastExitStatus } from "@/lib/bridge/fastExit";

const TTL_MS = 10_000;
let last: { at: number; v: FastExitStatus } = { at: 0, v: FAST_EXIT_OFF };
let flight: Promise<FastExitStatus> | null = null;
const subs = new Set<(v: FastExitStatus) => void>();

export function fetchFastExitStatus(force = false): Promise<FastExitStatus> {
  if (!force && Date.now() - last.at < TTL_MS) return Promise.resolve(last.v);
  flight ??= fetch(`${process.env.NEXT_PUBLIC_BASE_PATH ?? ""}/api/elysium/fastexit`, { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((j: { status?: FastExitStatus } | null) => (j?.status?.HYPE && j.status.USDC ? j.status : FAST_EXIT_OFF))
    .catch(() => FAST_EXIT_OFF)
    .then((v) => { last = { at: Date.now(), v }; flight = null; subs.forEach((f) => f(v)); return v; });
  return flight;
}

/** The fast exit's live status, refreshed every 10 s while `enabled`. */
export function useFastExitStatus(enabled = true): FastExitStatus {
  const [v, setV] = useState<FastExitStatus>(last.v);
  useEffect(() => {
    if (!enabled) return;
    subs.add(setV);
    void fetchFastExitStatus();
    const t = setInterval(() => void fetchFastExitStatus(), TTL_MS);
    return () => { subs.delete(setV); clearInterval(t); };
  }, [enabled]);
  return v;
}
