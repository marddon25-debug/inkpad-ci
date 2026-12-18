"use client";
// This browser's free fast-exit orders for one asset (lib/client/fastExit.ts), each with its state read from both
// chains: waiting (a countdown), paid on HyperEVM (shown only once HyperEVM says so), or not paid -> refunded on
// Elysium, then the free canonical withdrawal or Relay.
import { useCallback, useEffect, useState } from "react";
import { formatUnits } from "viem";
import { cancelCost, cancelFastExit, forgetOrder, markOrder, myOrders, orderAsset, orderStatus, reclaimFastExit, type MyOrder, type OrderStatus } from "@/lib/client/fastExit";
import { FAST_EXIT_PAIRS, type FastAsset } from "@/lib/bridge/fastExit";
import { exitDelayText } from "@/lib/bridge/elysium";
import { useElysiumExitDelay } from "@/lib/client/elysiumExitDelay";
import { fmtBridgeAmount } from "@/lib/bridge/txStatus";
import { useLiveTick } from "@/lib/client/useLiveTick";

const gas = (w: bigint) => fmtBridgeAmount(formatUnits(w, 18), "HYPE");

export function FastExitOrders({ symbol, refresh, onWithdrawSlow }: { symbol: FastAsset; refresh: number; onWithdrawSlow: (amountRaw: bigint) => void }) {
  const hype = (w: bigint) => fmtBridgeAmount(formatUnits(w, FAST_EXIT_PAIRS[symbol].decimals), symbol);
  const exitWait = exitDelayText(useElysiumExitDelay());
  const [orders, setOrders] = useState<MyOrder[]>([]);
  const [st, setSt] = useState<Record<string, OrderStatus>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState("");
  const [cost, setCost] = useState<bigint | null>(null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const tick = useLiveTick();

  const load = useCallback(async () => {
    const mine = myOrders().filter((o) => !o.withdrawn && orderAsset(o) === symbol);
    setOrders(mine);
    const next: Record<string, OrderStatus> = {};
    await Promise.all(mine.map(async (o) => { const s = await orderStatus(o).catch(() => null); if (s) next[o.id] = s; }));
    setSt(next);
  }, [symbol]);
  useEffect(() => { void load(); }, [load, refresh, tick]);
  // poll while something is still moving
  const moving = orders.some((o) => ["waiting", "partly-paid", "unmatched"].includes(st[o.id]?.phase ?? "waiting"));
  useEffect(() => {
    if (!moving) return;
    const i = setInterval(() => { setNow(Math.floor(Date.now() / 1000)); void load(); }, 5_000);
    const c = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1_000);
    return () => { clearInterval(i); clearInterval(c); };
  }, [moving, load]);
  useEffect(() => {
    if (!orders.some((o) => st[o.id]?.phase === "unmatched")) return;
    let dead = false;
    cancelCost(1).then((c) => { if (!dead) setCost(c); }).catch(() => {});
    return () => { dead = true; };
  }, [orders, st]);

  async function act(id: string, f: () => Promise<unknown>) {
    setBusy(id); setErr("");
    try { await f(); await load(); } catch (e: any) { setErr(e?.shortMessage ?? e?.message ?? "Failed"); } finally { setBusy(null); }
  }

  if (!orders.length) return null;
  return (
    <div className="space-y-1.5">
      <div className="label">Free fast exits</div>
      {orders.map((o) => {
        const s = st[o.id];
        const amt = BigInt(o.amount);
        const left = Math.max(0, o.deadline - now);
        const line = !s ? "Reading…"
          : s.phase === "waiting" ? `Waiting to be paid on HyperEVM · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left`
          : s.phase === "partly-paid" ? `${hype(s.paid)} of ${hype(amt)} ${symbol} paid on HyperEVM · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")} left`
          : s.phase === "paid" ? `Paid on HyperEVM: ${hype(s.paid)} ${symbol}, no fee`
          : s.phase === "unmatched" ? `${s.paid > 0n ? `${hype(s.paid)} ${symbol} paid. ` : ""}Nobody paid ${hype(amt - s.paid)} ${symbol} in time: it comes back to you on Elysium about a minute after the order is cancelled (UniPad does that for you).`
          : s.phase === "refunded" ? `${s.paid > 0n ? `${hype(s.paid)} ${symbol} paid on HyperEVM. ` : ""}${hype(s.refunded)} ${symbol} back in your Elysium wallet.`
          : "Not cancelled after 2 days: take it back on Elysium yourself.";
        return (
          <div key={o.id} className="space-y-1.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2.5 py-2 text-[11px]">
            <div className="flex items-start gap-2">
              <span className="min-w-0 flex-1 text-fg"><b>{hype(amt)} {symbol}</b> · {line}</span>
              {(s?.phase === "paid" || s?.phase === "refunded") && (
                <button type="button" onClick={() => { forgetOrder(o.id, symbol); void load(); }} className="tap shrink-0 text-mut hover:text-fg" aria-label="Dismiss">✕</button>
              )}
            </div>
            {s?.phase === "unmatched" && (
              <button type="button" disabled={busy === o.id} onClick={() => void act(o.id, () => cancelFastExit([o]))}
                className="tap rounded-md border border-white/15 px-2 py-0.5 text-mut hover:text-fg">
                {busy === o.id ? "Cancelling…" : `Cancel now myself${cost !== null ? ` (≤ ${gas(cost)} HYPE gas on HyperEVM)` : ""}`}
              </button>
            )}
            {s?.phase === "refunded" && s.refunded > 0n && (
              <div className="flex flex-wrap gap-1.5">
                <button type="button" onClick={() => { markOrder(o.id, { withdrawn: true }, symbol); onWithdrawSlow(s.refunded); }}
                  className="tap rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">Withdraw free (~{exitWait}, gas only)</button>
                <span className="self-center text-mut">or pick Instant above (Relay&apos;s own fee, quoted live; UniPad adds none)</span>
              </div>
            )}
            {s?.phase === "reclaimable" && (
              <button type="button" disabled={busy === o.id} onClick={() => void act(o.id, () => reclaimFastExit(o))}
                className="tap rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">{busy === o.id ? "Reclaiming…" : "Reclaim on Elysium"}</button>
            )}
            {s && s.owed > 0n && <p className="text-warn">{hype(s.owed)} {symbol} is held for your address on the fast-exit contract (your wallet refused the refund): withdraw it with withdrawOwed.</p>}
          </div>
        );
      })}
      {err && <p className="text-[11px] text-warn">{err}</p>}
    </div>
  );
}
