"use client";
// Portfolio: every open Starknet advanced order of the connected wallet, across all tokens, with Cancel, Edit and
// Cancel all (the same signed session as the token pages: one free signature per 30 min, no popup per cancel).
import { T } from "@/lib/i18n/client";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useSnOrders } from "@/lib/client/starknetConditions";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { SnOrderList } from "./SnOrderList";

export function SnOpenOrders() {
  const { conn, address } = useStarknetWallet();
  const o = useSnOrders(conn ?? null, address ?? undefined);
  if (!LIVE_ORDERS_ENABLED || !conn || !address) return null;
  return (
    <section className="mt-4 rounded-xl border border-white/[0.07] p-3" data-portfolio-orders aria-label="Advanced orders">
      {o.authed ? (
        <SnOrderList conn={conn} maker={address} open={o.open} history={o.history} localFired={o.localFired} onChanged={o.refresh} showToken historyMax={10} />
      ) : (
        <div className="flex items-center justify-between gap-3 text-[11px] text-mut">
          <span><T>Your advanced orders (limit, stop, TP / SL…) on every token.</T></span>
          <button type="button" onClick={() => void o.signIn().catch(() => {})} className="shrink-0 rounded-md border border-[#EC796B]/50 px-2 py-1 font-semibold text-[#EC796B] hover:bg-[#EC796B]/10"><T>Show my orders</T></button>
        </div>
      )}
    </section>
  );
}
