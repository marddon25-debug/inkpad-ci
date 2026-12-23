"use client";
// "Pay with", the row over the amount: ETH on Ink, or a coin the wallet holds on another chain (Relay brings it over, one
// confirmation there; useInkPayFrom.ts quotes it and follows it). Each coin with what is held of it, the
// money first. Shown only while there is something to choose: a wallet is connected and Relay said that it serves Ink.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { CaretDown, Check } from "@/components/icons";
import { payerFor } from "@/lib/client/relay";
import { fmtWei } from "@/lib/format";
import { byMoney, type Funds } from "@/lib/inkpad/funds";
import { listRoom } from "@/lib/inkpad/motion/window";
import { INKPAD } from "@/lib/inkpad/site";
import { originKey, type RelayOrigin } from "@/lib/relayBuy";
import { INK_ORIGINS, MORE_ORIGINS } from "./useInkFunds";
import { useInkRows } from "./useInkRows";

const Logo = ({ o, size = 18 }: { o: RelayOrigin; size?: number }) => <ChainLogo bare provider chainKey={`relay:${o.chainId}`} chainId={o.chainId} label={o.chain} size={size} />;

export function InkPayWith({ value, onChange, own, coin, funds, ethUsd, onOpen }: {
  /** "direct" = ETH on Ink, else the originKey of a coin on another chain */
  value: string; onChange: (v: string) => void;
  /** what is held on Ink, as text ("-" = not read) */
  own: string; coin: string; funds: Funds; ethUsd: number; onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null), list = useRef<HTMLDivElement>(null);
  useInkRows(ref, open, () => setOpen(false));
  // the list ends inside the box that came up from the foot of a phone; in the page, above the phone's bar or the foot of the window
  useLayoutEffect(() => {
    const el = ref.current, ul = list.current, sheet = el?.closest('[data-sheet="on"]');
    if (!open || !el || !ul) return;
    const under = el.getBoundingClientRect().bottom;
    if (sheet) { ul.style.maxHeight = `${Math.round(Math.max(150, Math.min(352, sheet.getBoundingClientRect().bottom - under - 14)))}px`; return; }
    const bar = document.querySelector("[data-ink-tabbar]")?.getBoundingClientRect(), { tall, up } = listRoom(under, bar?.height ? bar.top : window.innerHeight);
    ul.style.maxHeight = `${tall}px`;
    if (up && bar?.height) window.scrollBy({ top: up, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    onOpen();
    const off = (e: Event) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("pointerdown", off); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", off); document.removeEventListener("keydown", key); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  const near = byMoney(INK_ORIGINS.filter((o) => payerFor(o)), funds, ethUsd), more = MORE_ORIGINS.filter((o) => payerFor(o));
  const cur = value === "direct" ? null : [...near, ...more].find((o) => originKey(o) === value) ?? null;
  const pick = (v: string) => { onChange(v); setOpen(false); };
  const row = (v: string, logo: React.ReactNode, name: string, held?: string) => (
    <button key={v} type="button" role="option" aria-selected={value === v} onClick={() => pick(v)} data-pay={v}
      className={clsx("flex min-h-[44px] w-full items-center gap-2.5 rounded-xl px-2.5 text-left transition hover:bg-white/[0.06]", value === v && "bg-white/[0.08]")}>
      {logo}<span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-white">{name}</span>
      {held ? <span className="num shrink-0 text-[13px] text-mut">{held}</span> : null}
      <Check size={14} className={clsx("shrink-0 text-acc", value !== v && "invisible")} />
    </button>
  );
  const heldOf = (o: RelayOrigin) => { const h = funds.get(originKey(o)); return h === undefined ? "-" : h === 0n ? "0" : fmtWei(h, o.decimals); };
  return (
    <div ref={ref} className="relative mb-2" data-pay-source={value}>
      <button type="button" onClick={() => setOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={open}
        className="flex min-h-[44px] w-full items-center gap-2 rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 text-left text-[13px] transition hover:border-white/20">
        <span className="text-mut">Pay with</span>
        <span className="flex min-w-0 flex-1 items-center justify-end gap-1.5 font-semibold text-white">
          {cur ? <Logo o={cur} size={16} /> : <ChainLogo bare chainKey={INKPAD.chainKey} label={INKPAD.chainLabel} size={16} />}
          <span className="truncate">{cur ? `${cur.symbol} on ${cur.chain}` : `${coin} on ${INKPAD.chainLabel}`}</span>
        </span>
        <CaretDown size={12} className={clsx("shrink-0 text-mut transition", open && "rotate-180")} />
      </button>
      {open && (
        <div ref={list} role="listbox" aria-label="Pay with" className="popover-panel absolute inset-x-0 top-full z-30 mt-1 overflow-y-auto overscroll-contain p-1.5">
          {row("direct", <ChainLogo bare chainKey={INKPAD.chainKey} label={INKPAD.chainLabel} size={18} />, `${coin} on ${INKPAD.chainLabel}`, own)}
          {near.map((o) => row(originKey(o), <Logo o={o} />, `${o.symbol} on ${o.chain}`, heldOf(o)))}
          {more.length ? <div className="label px-2.5 pb-1 pt-3">More chains</div> : null}
          {more.map((o) => row(originKey(o), <Logo o={o} />, `${o.symbol} on ${o.chain}`))}
        </div>
      )}
    </div>
  );
}
