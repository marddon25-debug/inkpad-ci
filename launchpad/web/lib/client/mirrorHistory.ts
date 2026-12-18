"use client";
// The trader's own Uni-stock trades on this device (owner 2026-10-31: "show transactions history, and the process of
// stuck transactions"). Kept per wallet in localStorage: a convenience record, never the source of truth. A trade
// that hasn't settled is re-checked against the server (route-deliver / route-sell are idempotent and re-run the
// delivery or sale), so a stuck one moves on its own or with the Retry button.
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";

export type TradeStatus = "done" | "pending" | "chainlink" | "refunded" | "failed";
export interface TradeRecord {
  id: string;
  side: "buy" | "sell";
  symbol: string; // UniTSLA
  token: string;
  amount: string; // display: "10 USDC" / "0.0231 UniTSLA"
  status: TradeStatus;
  at: number;
  payTx?: string; // buy: the Arc payment; sell: the Arc burn
  rhTx?: string;
  arcTx?: string;
  requestId?: string;
  note?: string;
}

const KEY = (user: string) => `unipad:mirror-trades:${user.toLowerCase()}`;
const listeners = new Set<() => void>();

function read(user: string): TradeRecord[] {
  try { return JSON.parse(localStorage.getItem(KEY(user)) ?? "[]") as TradeRecord[]; } catch { return []; }
}
function write(user: string, list: TradeRecord[]) {
  try { localStorage.setItem(KEY(user), JSON.stringify(list.slice(0, 100))); } catch { /* storage blocked: history only lives this session */ }
  listeners.forEach((f) => f());
}

export function recordTrade(user: string, t: TradeRecord) {
  const list = read(user).filter((x) => x.id !== t.id);
  write(user, [t, ...list]);
}
export function updateTrade(user: string, id: string, patch: Partial<TradeRecord>) {
  write(user, read(user).map((x) => (x.id === id ? { ...x, ...patch } : x)));
}

/** Drop a record from this browser's list (the chain is unaffected). */
export function removeTrade(user: string, id: string) {
  write(user, read(user).filter((x) => x.id !== id));
}

export function useTradeHistory(user: string | undefined): TradeRecord[] {
  const [list, setList] = useState<TradeRecord[]>([]);
  useEffect(() => {
    if (!user) { setList([]); return; }
    const f = () => setList(read(user));
    f();
    listeners.add(f);
    window.addEventListener("storage", f);
    return () => { listeners.delete(f); window.removeEventListener("storage", f); };
  }, [user]);
  return list;
}

/** Re-run a trade that hasn't settled: the server delivers the buy / runs the sale if it can, idempotently. */
export async function recheckTrade(user: string, t: TradeRecord): Promise<TradeRecord> {
  let patch: Partial<TradeRecord> = {};
  try {
    if (t.side === "buy" && (t.requestId || t.rhTx)) {
      const r = await fetch(withBase("/api/mirror/route-deliver"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(t.requestId ? { requestId: t.requestId } : { rhTx: t.rhTx }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.status) return t; // refused or busy: unchanged, checked again next time
      const st = j.status as string | undefined;
      patch = { status: st === "delivered" ? "done" : st === "refunded" ? "refunded" : st === "ccip" ? "chainlink" : "pending", rhTx: j.rhTx ?? t.rhTx, arcTx: j.arcTx ?? t.arcTx, note: j.note ?? j.error };
    } else if (t.side === "sell" && t.payTx) {
      const r = await fetch(withBase("/api/mirror/route-sell"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ arcTx: t.payTx }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.status) return t; // refused or busy: unchanged, checked again next time
      const st = j.status as string | undefined;
      patch = { status: st === "sold" ? "done" : st === "ccip" ? "chainlink" : st === "failed" ? "failed" : "pending", rhTx: j.rhTx ?? t.rhTx, note: j.note ?? j.error };
    }
  } catch { /* network: left as it was, checked again next time */ }
  updateTrade(user, t.id, patch);
  return { ...t, ...patch };
}
