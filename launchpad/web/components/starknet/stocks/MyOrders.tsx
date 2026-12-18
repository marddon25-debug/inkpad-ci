"use client";
// "Your orders": the connected wallet's S- orders with their status, each opening its live timeline (and the rescue
// form when one applies). Owner rule: these are statuses, not trades; nothing here shows an amount as landed.
// The orders this browser signed are listed too (with a download), so recovery never depends on the server.
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { usePoll } from "@/lib/client/poll";
import { fmtDate } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { normalizeOrders, stocksOrdersUrl } from "@/lib/client/stocksApi";
import { downloadOrder, savedOrders, type SavedOrder } from "@/lib/client/stocksVerify";
import { rescueActionOf, stateInfo } from "./timeline";
import { PENDING_WORDS } from "./rescue";
import { OrderTracker } from "./StatusTimeline";
import type { SStock } from "./gate";

export function MyOrders({ stocks, empty = null }: { stocks: SStock[]; empty?: ReactNode }) {
  const { t } = useT();
  const { address } = useStarknetWallet();
  const p = usePoll<unknown>(address ? stocksOrdersUrl(address) : null, { every: 15_000, enabled: !!address });
  const orders = p.data ? normalizeOrders(p.data) : [];
  const [open, setOpen] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedOrder[]>([]);
  useEffect(() => {
    if (!address) { setSaved([]); return; }
    let me: bigint | null = null;
    try { me = BigInt(address); } catch { /* not an address */ }
    setSaved(savedOrders().filter((o) => { try { return BigInt(o.snUser) === me; } catch { return false; } }));
  }, [address, orders.length]);
  const sym = (ticker: string) => stocks.find((s) => s.ticker === ticker)?.symbol ?? (ticker === "USDG" ? "S-USDG" : `S-${ticker}`);
  if (!address || (!orders.length && !saved.length)) return <>{empty}</>;
  return (
    <div className="space-y-2 rounded-2xl border border-white/[0.07] p-3" data-testid="sn-stocks-b-orders">
      <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-mut">{t("Your orders")}</p>
      {orders.length > 0 && (
        <ul className="divide-y divide-white/[0.05]">
          {orders.slice(0, 12).map((o) => {
            const info = stateInfo(o.side, o.state, rescueActionOf(o));
            const on = open === o.hash;
            return (
              <li key={o.hash} className="py-1.5">
                <button type="button" onClick={() => setOpen(on ? null : o.hash)} aria-expanded={on} className="flex w-full items-center justify-between gap-2 text-left text-[12px]">
                  <span className="min-w-0 truncate"><span className={o.side === "buy" ? "text-up" : "text-down"}>{o.side === "buy" ? "Buy" : "Sell"}</span> {sym(o.ticker)} <span className="text-mut">· {fmtDate(o.created ?? null, { time: true })}</span></span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {o.rescuePending && <span className="rounded-full border border-violet-400/40 px-1.5 text-[10px] text-violet-200" data-testid="sn-stocks-b-order-rescue-pending" title={o.note || PENDING_WORDS}>Rescue pending</span>}
                    {o.state === "rescue_ls" && o.note && <span className="hidden max-w-[16rem] truncate text-[10px] text-mut sm:inline" data-testid="sn-stocks-b-order-note" title={o.note}>{o.note}</span>}
                    <span className={clsx(info.tone === "done" ? "text-emerald-300" : info.tone === "refund" || info.tone === "rescue" ? "text-sky-300" : info.tone === "wait" ? "text-amber-300" : "text-mut")}>{info.title}</span>
                  </span>
                </button>
                {on && <div className="mt-2"><OrderTracker hash={o.hash} symbol={sym(o.ticker)} /></div>}
              </li>
            );
          })}
        </ul>
      )}
      {saved.length > 0 && (
        <details className="text-[12px]">
          <summary className="cursor-pointer text-mut">Saved in this browser ({saved.length})</summary>
          <ul className="mt-1.5 space-y-1">
            {saved.slice(0, 20).map((o) => (
              <li key={o.hash} className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate">{o.side === "buy" ? "Buy" : "Sell"} {sym(o.ticker)} <span className="text-mut">· {fmtDate(o.at, { time: true })}</span></span>
                <button type="button" className="shrink-0 text-acc hover:underline" onClick={() => downloadOrder(o)}>Download</button>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
