"use client";
// Big-buy toasts (owner 2026-12-07: "for buys over 500 usd, it needs to be shown as notifications, but once at a time..
// and only about starkpad tokens"). On STARKPad pages only: each landed $500+ buy of $STARKPAD or a STARKPad launch
// (server-picked, legs merged per tx first: lib/starknet/bigBuys.ts) arrives on the tab's one price stream (`bigbuy`)
// and shows for ~4 s, one at a time (lib/starknet/bigBuyQueue.ts: past 5 waiting the oldest goes; a transaction is never
// shown twice in the session). Phones: bottom center, above the token page's Buy / Sell bar (globals.css).
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { TokenAvatar } from "@/components/TokenAvatar";
import { shortAddr } from "@/lib/format";
import { useSnBigBuys } from "@/lib/client/snLivePrices";
import { advance, emptyQueue, enqueue, TOAST_MS, type ToastQueue } from "@/lib/starknet/bigBuyQueue";
import type { BigBuyEvent } from "@/lib/starknet/priceBus";
import { useStarkpadActive } from "./StarkpadTheme";

const SEEN_KEY = "sp-bigbuy-seen";
const readSeen = (): string[] => { try { const v = JSON.parse(sessionStorage.getItem(SEEN_KEY) || "[]"); return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; } };
const usd0 = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

export function BigBuyToasts() {
  const on = useStarkpadActive();
  const [q, setQ] = useState<ToastQueue | null>(null);
  useEffect(() => { if (on) setQ((x) => x ?? emptyQueue(readSeen())); }, [on]);
  const onBuy = useCallback((b: BigBuyEvent) => setQ((x) => enqueue(x ?? emptyQueue(readSeen()), b)), []);
  useSnBigBuys(on, onBuy);
  // the seen set outlives a reload (session): a tx is never shown twice
  useEffect(() => { if (q) try { sessionStorage.setItem(SEEN_KEY, JSON.stringify(q.seen)); } catch { /* private mode */ } }, [q?.seen]); // eslint-disable-line react-hooks/exhaustive-deps
  const b = q?.showing ?? null;
  useEffect(() => {
    if (!b) return;
    const t = setTimeout(() => setQ((x) => (x ? advance(x) : x)), TOAST_MS);
    return () => clearTimeout(t);
  }, [b]);
  if (!on || !b) return null;
  const sym = b.symbol ? `$${b.symbol}` : shortAddr(b.token);
  return (
    <div data-sp-bigbuy role="status" aria-live="polite"
      className="pointer-events-none fixed inset-x-0 bottom-[max(env(safe-area-inset-bottom),16px)] z-50 flex justify-center px-3 sm:inset-x-auto sm:right-5 sm:bottom-5">
      <div key={b.txHash} data-sp-flash="big"
        className="pointer-events-auto flex w-full max-w-sm items-center gap-3 rounded-xl border border-up/40 bg-[#0c0c3a]/95 py-2.5 pl-3 pr-1.5 shadow-[0_8px_32px_rgba(0,0,0,0.5)] backdrop-blur">
        <TokenAvatar src={b.logo || undefined} symbol={b.symbol} address={b.token} size={36} square />
        <div className="min-w-0 flex-1 leading-snug">
          <div className="truncate text-[14px] font-bold"><span className="num text-up">{usd0(b.valueUsd)} buy</span> · <bdi dir="ltr">{sym}</bdi></div>
          <div className="num truncate text-[12px] text-mut">{shortAddr(b.trader)}</div>
        </div>
        <Link prefetch={false} href={`/terminal/${b.token}?chain=starknet`} onClick={() => setQ((x) => (x ? advance(x) : x))}
          className="inline-flex h-10 shrink-0 items-center rounded-lg bg-up/15 px-3 text-[13px] font-bold text-up hover:bg-up/25">View</Link>
        <button type="button" aria-label="Close" onClick={() => setQ((x) => (x ? advance(x) : x))}
          className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-mut hover:bg-white/[0.06] hover:text-white">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
        </button>
      </div>
    </div>
  );
}
