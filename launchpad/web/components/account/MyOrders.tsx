"use client";
// The connected wallet's watched orders across every token (profile page). Owner-only: the list is
// fetched with the wallet's own session, never shown to visitors.
import { useEffect, useState } from "react";
import Link from "next/link";
import { useConditions, cancelCondition, refreshConditions, isExecutable, conditionErrorText, ensureConditionAuth, cachedConditionAuth } from "@/lib/client/conditions";
import { orderKindLabel, orderTrigger } from "@/lib/live/orders";
import type { ConditionOrder } from "@/lib/live/conditionTypes";
import { useToast } from "@/components/Toast";
import { timeAgo } from "@/lib/format";
import { PushToggle } from "./PushToggle";
import { executeHref } from "./OrderAlerts";
import { inkOrderPath } from "@/lib/inkpad/site";
import { getChain } from "@/lib/chains";
import { TokenConditions } from "@/components/orders/ConditionTicket";

const STATUS: Record<ConditionOrder["status"], string> = { armed: "Armed", triggered: "Triggered", done: "Done", cancelled: "Cancelled", expired: "Expired" };

export function MyOrders({ maker }: { maker: string }) {
  const l = useConditions(maker, 15000);
  const toast = useToast();
  const [authed, setAuthed] = useState(false);
  const [busy, setBusy] = useState("");
  useEffect(() => {
    const sync = () => setAuthed(!!cachedConditionAuth(maker));
    sync();
    window.addEventListener("unipad:condauth", sync);
    window.addEventListener("unipad:session", sync);
    return () => { window.removeEventListener("unipad:condauth", sync); window.removeEventListener("unipad:session", sync); };
  }, [maker]);
  async function cancel(o: ConditionOrder) {
    setBusy(o.id);
    try { await cancelCondition(maker, o.chain, o.id); refreshConditions(); }
    catch (e) { toast({ kind: "err", text: conditionErrorText(e) }); }
    finally { setBusy(""); }
  }
  const open = l.data?.open ?? [];
  const history = (l.data?.history ?? []).slice(0, 10);
  return (
    <section className="glass p-4" aria-label="Your watched orders">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label">Your orders</span>
        <PushToggle maker={maker} />
      </div>
      {!authed ? (
        <button type="button" className="btn-ghost btn-sm mt-3 w-full text-[12px]" onClick={() => void ensureConditionAuth(maker).then(refreshConditions).catch((e) => toast({ kind: "err", text: conditionErrorText(e) }))}>Sign to view your orders (free)</button>
      ) : (
        <div className="mt-3 space-y-1.5">
          {l.error && <p className="text-[12px] text-danger">{l.error}</p>}
          {!open.length && !history.length && <p className="hint">No stop-loss, take-profit or limit orders yet. Arm one from a token&apos;s trade panel → Advanced.</p>}
          {[...open, ...history].map((o) => (
            <div key={o.id} className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 text-[12px] ${isExecutable(o) ? "border-acc/40 bg-acc/[0.06]" : "border-white/[0.05] bg-white/[0.02]"}`}>
              <Link href={inkOrderPath(o.chain, o.token) ?? `/token/${o.token}?chain=${o.chain}`} className="min-w-0 flex-1">
                <span className={`font-semibold ${o.side === "buy" ? "text-acc" : "text-danger"}`}>{orderKindLabel(o)}</span> <b className="text-fg">${o.symbol}</b>
                <span className="num block truncate text-mut">{o.side === "buy" ? `${o.amount} ${getChain(o.chain).nativeSymbol || "USDC"}` : `${o.amount} ${o.symbol}`} · {orderTrigger(o)}</span>
              </Link>
              <span className="shrink-0 text-right text-mut">{STATUS[o.status]}<span className="block text-[11px]">{timeAgo(Math.floor(o.updatedAt / 1000))}</span></span>
              {isExecutable(o) && <Link href={executeHref(o)} className="btn-primary btn-sm shrink-0 text-[11px]">Sign now</Link>}
              {(o.status === "armed" || o.status === "triggered") && (
                <button type="button" className="btn-ghost btn-sm shrink-0 text-[11px]" disabled={busy === o.id} onClick={() => void cancel(o)}>Cancel</button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/** Token-page orders panel: this token's watched orders for the connected wallet + the alerts switch. */
export function TokenOrdersPanel({ maker, token, symbol }: { maker: string; token: string; symbol: string }) {
  return (
    <section className="glass space-y-2 p-3" aria-label="Your orders on this token">
      <TokenConditions maker={maker} token={token} symbol={symbol} />
      <div className="flex items-center justify-between gap-2 text-[11px] text-mut">
        <span>Arm stop-loss / take-profit / limit from the trade panel → Advanced.</span>
        <PushToggle maker={maker} />
      </div>
    </section>
  );
}
