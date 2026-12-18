"use client";
// Site-wide in-app alert for watched orders: when one of the connected wallet's orders triggers (or a
// DCA round comes due) a banner offers a one-tap "Sign now" that opens the token page with the order's
// prefilled trade. Hidden tab + notifications allowed → an OS notification too. Signing always happens
// in the wallet; nothing executes from here.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { useConditions, isExecutable, requestExecute, type ConditionOrder } from "@/lib/client/conditions";
import { orderKindLabel } from "@/lib/live/orders";
import { localNotify } from "@/lib/client/push";
import { withBase } from "@/lib/basePath";
import { inkOrderPath } from "@/lib/inkpad/site";
import { Bell, Close } from "@/components/icons";

const SEEN_KEY = "unipad.alerts.seen";
const readSeen = (): Set<string> => {
  try { return new Set(JSON.parse(sessionStorage.getItem(SEEN_KEY) || "[]")); } catch { return new Set(); }
};
const writeSeen = (s: Set<string>) => {
  try { sessionStorage.setItem(SEEN_KEY, JSON.stringify([...s].slice(-200))); } catch { /* ignore */ }
};
const pageOf = (o: ConditionOrder) => (o.page === "terminal" ? "terminal" : "token");
// An Ink order opens on INK Launcher's own token page (lib/inkpad/site.ts), every other chain on the token page / terminal.
export const executeHref = (o: ConditionOrder) => {
  const ink = inkOrderPath(o.chain, o.token);
  return ink ? `${ink}?execute=${encodeURIComponent(o.id)}` : `/${pageOf(o)}/${o.token}?chain=${o.chain}&execute=${encodeURIComponent(o.id)}`;
};
// A DCA round re-alerts each round; a price trigger alerts once.
const alertKey = (o: ConditionOrder) => (o.kind === "dca" && o.dca ? `${o.id}#${o.dca.done}` : o.id);

export function OrderAlerts() {
  const { address } = useAccount();
  const l = useConditions(LIVE_ORDERS_ENABLED && address ? address : undefined, 15000);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(i); }, []);

  const ready = useMemo(() => (l.data?.open || []).filter((o) => isExecutable(o, now)), [l.data, now]);

  useEffect(() => {
    if (!ready.length) return;
    const seen = readSeen();
    let changed = false;
    for (const o of ready) {
      const k = alertKey(o);
      if (seen.has(k)) continue;
      seen.add(k);
      changed = true;
      if (typeof document !== "undefined" && document.hidden) {
        void localNotify(`${orderKindLabel(o)} hit · $${o.symbol}`, `${o.reason || "Order ready."} Tap to sign.`, withBase(executeHref(o)), o.id);
      }
    }
    if (changed) writeSeen(seen);
  }, [ready]);

  const show = ready.filter((o) => !dismissed.has(alertKey(o))).slice(0, 3);
  if (!LIVE_ORDERS_ENABLED || !show.length) return null;
  return (
    <div className="fixed inset-x-3 top-[72px] z-50 mx-auto flex max-w-[420px] flex-col gap-2 sm:left-auto sm:right-4 sm:mx-0" role="region" aria-label="Order alerts">
      {show.map((o) => (
        <div key={alertKey(o)} role="alert" className="flex items-start gap-3 rounded-xl border border-acc/40 px-3.5 py-3 text-sm shadow-[0_18px_40px_-20px_rgba(0,0,0,.9)] backdrop-blur-xl" style={{ background: "rgb(var(--surface-strong-rgb) / .97)" }}>
          <span className="mt-px grid h-6 w-6 shrink-0 place-items-center rounded-full bg-acc/15 text-acc"><Bell size={13} /></span>
          <span className="min-w-0 flex-1 leading-snug">
            <b className="text-fg">{orderKindLabel(o)} · ${o.symbol}</b>
            <span className="block text-[12px] text-mut">{o.reason || (o.kind === "dca" ? "DCA round due." : "Trigger crossed.")}</span>
            <Link href={executeHref(o)} className="btn-primary btn-sm mt-2 inline-flex" onClick={(e) => {
                setDismissed((s) => new Set(s).add(alertKey(o)));
                // Already on this token's page: the URL param would not re-run its effect, so open the ticket directly.
                if (window.location.pathname.toLowerCase().endsWith(`/${pageOf(o)}/${o.token}`)) {
                  e.preventDefault();
                  requestExecute(o);
                  document.getElementById("trade")?.scrollIntoView({ behavior: "smooth", block: "start" });
                }
              }}>Sign now</Link>
          </span>
          <button type="button" aria-label="Dismiss" onClick={() => setDismissed((s) => new Set(s).add(alertKey(o)))} className="-mr-1 grid h-7 w-7 shrink-0 place-items-center rounded-lg text-mut hover:bg-white/[0.06] hover:text-white"><Close size={12} /></button>
        </div>
      ))}
    </div>
  );
}
