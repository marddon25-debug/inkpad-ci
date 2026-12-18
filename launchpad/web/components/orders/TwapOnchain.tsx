"use client";
// The tab-closed TWAP in the TWAP ticket (lib/client/twapOnchain.ts): start (approve + allow + one signature), and the
// list of this wallet's orders for the token with each slice shown only after its success receipt (the keeper records
// it from the receipt; the chain's own slice count drives progress). Cancel and Cancel all are the maker's transactions.
import { useCallback, useEffect, useState } from "react";
import { parseUnits, type Address } from "viem";
import { getChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { limitPriceFrom, limitPriceToNumber, sliceWindow, TWAP_EXEC_CHAIN, TWAP_EXEC_MIN_INTERVAL_S, TWAP_KEEPER_FEE_BPS, fromJson } from "@/lib/twapExecutor";
import { cancelAllOnchainTwaps, cancelOnchainTwap, listOnchainTwaps, placeOnchainTwap, twapOnchainRoute, type TwapOnchainItem } from "@/lib/client/twapOnchain";
import { Lock } from "@/components/icons";

type Route = Awaited<ReturnType<typeof twapOnchainRoute>>;
const fmtN = (n: number, d = 6) => (Number.isFinite(n) ? n.toLocaleString("en-US", { maximumSignificantDigits: d }) : "-");
const errText = (e: unknown) => {
  const m = String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  return /User rejected|denied/i.test(m) ? "Cancelled in the wallet. Nothing was signed." : m.slice(0, 160);
};
/** The default all-fees limit when the maker leaves it empty: a pad round trip costs ~10% (measured on Arc), so a buy
 *  limit 6% over the live price and a sell limit 6% under it leave room for one side's fees without a wide sandwich. */
export const ONCHAIN_DEFAULT_BAND = 0.06;

export function useTwapOnchainRoute(token: string, on: boolean): Route | null {
  const [r, setR] = useState<Route | null>(null);
  useEffect(() => { if (!on) return; let live = true; setR(null); void twapOnchainRoute(token).then((x) => { if (live) setR(x); }); return () => { live = false; }; }, [token, on]);
  return r;
}

export function TwapOnchainStart({ route, token, symbol, side, total, slices, durationMs, limit, price, onPlaced }: {
  route: Route | null; token: string; symbol: string; side: "buy" | "sell"; total: string; slices: number; durationMs: number; limit: string; price: number; onPlaced: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  if (!route) return <p className="text-[12px] text-mut" role="status">Checking this token's route…</p>;
  if ("why" in route) return <p className="rounded-xl border border-white/[0.06] bg-black/20 p-2.5 text-[12px] text-mut" role="note">Tab-closed TWAP isn't available for this token: {route.why}.</p>;
  const sell = side === "sell";
  const intervalS = Math.floor(durationMs / 1000 / Math.max(1, slices));
  const px = Number(limit) > 0 ? Number(limit) : price > 0 ? price * (sell ? 1 - ONCHAIN_DEFAULT_BAND : 1 + ONCHAIN_DEFAULT_BAND) : 0;
  let err: string | null = null;
  let totalIn = 0n, limitPrice = 0n;
  try {
    if (Number(total) > 0) totalIn = parseUnits(total, sell ? route.tokenDecimals : route.quoteDecimals);
    if (px > 0) limitPrice = limitPriceFrom(px, route.tokenDecimals, route.quoteDecimals, sell);
  } catch (e) { err = (e as Error).message; }
  if (!err && intervalS < TWAP_EXEC_MIN_INTERVAL_S) err = `Slices must be at least ${TWAP_EXEC_MIN_INTERVAL_S} s apart: fewer slices or a longer duration.`;
  if (!err && !(px > 0)) err = "Enter a price limit: tab-closed slices need one.";
  const can = !busy && !err && totalIn > 0n && limitPrice > 0n;
  async function go() {
    if (!can || "why" in route!) return;
    setBusy("Preparing…");
    try {
      await placeOnchainTwap({ token: token as Address, venue: route!.venue, quote: route!.quote, sell, totalIn, slices, intervalS, limitPrice }, setBusy);
      toast({ kind: "ok", text: `Tab-closed TWAP signed · ${slices} slices. It runs even with this tab closed.` });
      onPlaced();
    } catch (e) { toast({ kind: "err", text: errText(e) }); }
    finally { setBusy(null); }
  }
  return (
    <div className="space-y-2">
      <div className="space-y-1 rounded-xl border border-acc/30 bg-black/20 p-3 text-[12px]" aria-label="Tab-closed TWAP terms">
        {[
          ["Runs", "with this tab closed, by UniPad's keeper"],
          [sell ? "Never below" : "Never above", `$${fmtN(px)} per ${symbol}, after every fee`],
          ["Keeper fee", `${TWAP_KEEPER_FEE_BPS / 100}% of each slice (pays its gas)`],
          ["Your funds", "stay in your wallet; each slice pulls only its own share"],
        ].map(([k, v]) => <div key={k} className="flex justify-between gap-2"><span className="text-mut">{k}</span><b className="text-right">{v}</b></div>)}
        <p className="pt-1 text-[11px] text-mut">
          You approve once and sign once. The contract checks every slice on chain: its turn, its time window, its size and your price limit.
          The limit is your worst acceptable price, not a target: a slice may fill anywhere up to it, so keep it tight. A slice that can't fill inside
          its window is skipped, never run late. Cancel any time from your wallet.
        </p>
      </div>
      {err && Number(total) > 0 && <p className="text-[12px] text-warn" role="alert">{err}</p>}
      <button type="button" className={`btn-lg w-full ${sell ? "btn-danger" : "btn-primary"}`} disabled={!can} onClick={() => void go()}>
        {busy ?? `Sign tab-closed TWAP · ${slices} slices`}
      </button>
    </div>
  );
}

export function TwapOnchainList({ maker, token, symbol, refreshKey }: { maker: string; token: string; symbol: string; refreshKey: number }) {
  const toast = useToast();
  const cfg = getChain(TWAP_EXEC_CHAIN);
  const [items, setItems] = useState<TwapOnchainItem[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(() => { void listOnchainTwaps(maker).then(setItems).catch(() => {}); }, [maker]);
  useEffect(() => { load(); const i = setInterval(load, 10_000); return () => clearInterval(i); }, [load, refreshKey]);
  const mine = items.filter((r) => r.order.token.toLowerCase() === token.toLowerCase()).slice(0, 8);
  if (!mine.length) return null;
  const now = Math.floor(Date.now() / 1000);
  const run = async (key: string, f: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try { await f(); toast({ kind: "ok", text: ok }); load(); } catch (e) { toast({ kind: "err", text: errText(e) }); } finally { setBusy(null); }
  };
  const anyOpen = mine.some((r) => r.state === "open");
  return (
    <div className="space-y-2" aria-label="Tab-closed TWAPs">
      {mine.map((r) => {
        const o = fromJson(r.order);
        const done = r.filledOnChain ?? r.fills.length + r.skipped.length;
        const next = done < o.slices ? sliceWindow(o, done) : null;
        const open = r.state === "open";
        return (
          <div key={r.hash} className="rounded-xl border border-acc/25 bg-black/20 p-3 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <b className="inline-flex items-center gap-1 text-white"><Lock size={13} className="text-acc" aria-hidden />TWAP {o.sell ? "sell" : "buy"} · {done}/{o.slices} slices{r.skipped.length ? ` · ${r.skipped.length} skipped` : ""}</b>
              <span className="text-mut">{!open ? r.state : next ? (now < next.open ? `next in ${Math.max(0, next.open - now)} s` : "slice due") : "finishing"}</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full bg-acc" style={{ width: `${(100 * done) / o.slices}%` }} /></div>
            <p className="mt-1 text-mut">limit ${fmtN(limitPriceToNumber(o.limitPrice, 18, 6))} per {symbol} (all fees){r.lastError && (open || r.state === "stopped") ? ` · ${open ? "last try: " : ""}${r.lastError}` : ""}</p>
            {r.state === "stopped" && <p className="mt-1 text-[11px] text-warn">Stopped: its slices could not fill inside their windows. Cancel it to void the signature, then place a new one.</p>}
            {(open || r.state === "stopped") && <button type="button" className="btn-ghost btn-sm mt-2 text-[11px]" disabled={!!busy} onClick={() => void run(r.hash, () => cancelOnchainTwap(r), "TWAP cancelled on chain. Slices already filled stay filled.")}>{busy === r.hash ? "Cancelling…" : "Cancel"}</button>}
            {!!r.fills.length && (
              <ul className="mt-2 space-y-0.5 text-[11px]">
                {[...r.fills].sort((a, b) => b.i - a.i).slice(0, 10).map((f) => (
                  <li key={f.hash} className="flex justify-between gap-2"><span className="text-mut">#{f.i + 1} · {o.sell ? `$${fmtN(Number(f.amountOut) / 1e6)} received` : `${fmtN(Number(f.amountOut) / 1e18)} ${symbol}`}</span>
                    {cfg.explorer ? <a className="text-acc hover:underline" href={`${cfg.explorer}/tx/${f.hash}`} target="_blank" rel="noreferrer">tx</a> : <span className="num">{f.hash.slice(0, 10)}…</span>}</li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {anyOpen && (
        <button type="button" className="btn-ghost btn-sm w-full text-[11px]" disabled={!!busy}
          onClick={() => { const o = fromJson(mine[0].order); void run("all", () => cancelAllOnchainTwaps(o.token, o.quote), "Every order you signed is void and the TWAP contract's allowance is revoked."); }}>
          {busy === "all" ? "Cancelling all…" : "Cancel all and revoke the allowance"}
        </button>
      )}
    </div>
  );
}
