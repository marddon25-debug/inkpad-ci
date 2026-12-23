"use client";
// The token's live price and Buy / Sell, always in reach while the trade box is off screen (on a wide screen that is only
// when its column is too tall to stay beside the trades).
// A tap opens the trade box on that side (the shared TradePanel listens for "trade:side"). It never sends a trade.
// On a phone, upright or on its side, the box comes up from the foot of the screen, under the thumb, and stands on the
// number pad while an amount is typed. It is the page's own box, moved, not a second one: what is typed in it stays.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Close } from "@/components/icons";
import { holdWindow, mountPull } from "@/lib/inkpad/motion/window";
import { InkFace } from "./InkToken";
import { InkChange } from "./inkBits";

const calm = () => typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
/** Screens where the box is a sheet: narrow ones, and phones on their side. */
const SHEET = "(max-width: 767px), (max-height: 559px)";
const box = () => document.getElementById("ink-trade");

/** The top of the sheet: what is being traded, its live price, and the way out. Not shown while the box is in the page. */
export function InkSheetTop({ address, symbol, logo, price, change }: { address: string; symbol: string; logo?: string; price: string; change: number | null }) {
  return (
    <div className="ink-sheet-top" data-ink-sheet-top>
      <i className="ink-sheet-grip" aria-hidden />
      <InkFace address={address} symbol={symbol} logo={logo} size={40} alt="" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-semibold leading-[18px] text-fg/80"><bdi dir="ltr">${symbol || "-"}</bdi></div>
        <div className="flex items-baseline gap-1.5"><span className="lq-num truncate text-[19px] leading-6">{price}</span>{change !== null ? <InkChange pct={change} className="!bg-transparent !px-0 !py-0 !text-[12px]" /> : null}</div>
      </div>
      <button type="button" aria-label="Close" className="ink-sheet-x" data-ink-sheet-x><Close size={16} /></button>
    </div>
  );
}

export function InkTradeDock({ symbol, price, change, landed }: { symbol: string; price: string; change: number | null; /** counts this visitor's landed trades here */ landed: number }) {
  const [away, setAway] = useState(false), [sheet, setSheet] = useState(false);
  const shut = useRef<() => void>(() => {}), from = useRef<"buy" | "sell" | null>(null);
  useEffect(() => {
    const el = box();
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver((es) => setAway((es[es.length - 1]?.intersectionRatio ?? 0) < 0.35), { threshold: [0, 0.35] });
    io.observe(el);
    return () => io.disconnect();
  }, []);

  useLayoutEffect(() => {
    const el = box(), slot = el?.parentElement, root = document.documentElement;
    if (!sheet || !el || !slot) return;
    slot.style.height = `${slot.offsetHeight}px`; // (the page keeps the box's place)
    el.dataset.sheet = "on"; root.setAttribute("data-ink-sheet", "");
    el.tabIndex = -1; el.scrollTop = 0;
    el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", `Trade $${symbol}`);
    let out = 0;
    const gone = () => setSheet(false);
    const close = () => {
      if (out) return;
      const at = document.activeElement as HTMLElement | null;
      if (at !== el && el.contains(at)) at?.blur(); // (a phone puts its number pad away and brings its bars back)
      if (calm()) return gone();
      el.dataset.sheet = root.dataset.inkSheet = "out";
      out = window.setTimeout(gone, 210);
    };
    shut.current = close;
    const fits = window.matchMedia(SHEET), turned = () => { if (!fits.matches) gone(); };
    const top = el.querySelector<HTMLElement>("[data-ink-sheet-top]"), x = el.querySelector<HTMLElement>("[data-ink-sheet-x]");
    const free = holdWindow(el, close), pull = top ? mountPull(top, el, close) : () => {};
    // what became of the trade is written under its button: on a short screen the sheet moves up to show it
    const told = new MutationObserver((ms) => { if (ms.some((m) => [...m.addedNodes].some((n) => (n as Element).matches?.('[role="status"]')))) el.scrollTo({ top: el.scrollHeight, behavior: calm() ? "auto" : "smooth" }); });
    const panel = el.querySelector("#trade-panel");
    if (panel) told.observe(panel, { childList: true });
    x?.addEventListener("click", close); fits.addEventListener("change", turned);
    return () => {
      window.clearTimeout(out); told.disconnect(); pull(); x?.removeEventListener("click", close); fits.removeEventListener("change", turned);
      delete el.dataset.sheet; root.removeAttribute("data-ink-sheet"); slot.style.height = "";
      for (const a of ["role", "aria-modal", "aria-label", "tabindex"]) el.removeAttribute(a);
      free();
    };
  }, [sheet, symbol]);

  // the tab bar, the page's foot and the pop-ups make room for it
  const there = sheet ? "sheet" : away ? "dock" : null;
  useLayoutEffect(() => {
    if (!there) return;
    const root = document.documentElement;
    root.setAttribute("data-ink-docked", there);
    return () => root.removeAttribute("data-ink-docked");
  }, [there]);

  // closed, the focus goes back to the button that opened the sheet: it left the page meanwhile, and comes back with the dock (on a phone once the number pad has gone)
  useEffect(() => {
    if (sheet || !from.current) return;
    const back = () => {
      const at = document.activeElement;
      if (at === document.body || box()?.contains(at)) document.querySelector<HTMLElement>(`.ink-dock-${from.current}`)?.focus({ preventScroll: true });
    };
    back();
    const t = window.setTimeout(() => { back(); from.current = null; }, 260);
    return () => window.clearTimeout(t);
  }, [sheet, away]);

  // a trade that landed: a moment to read it, then the chart and the new row; a touch in the sheet keeps it open
  const seen = useRef(landed);
  useEffect(() => {
    if (landed === seen.current) return;
    seen.current = landed;
    const el = box();
    if (!el?.dataset.sheet) return;
    const t = window.setTimeout(() => shut.current(), 1_500), stay = () => window.clearTimeout(t);
    el.addEventListener("pointerdown", stay, { once: true });
    return () => { stay(); el.removeEventListener("pointerdown", stay); };
  }, [landed]);

  const open = (side: "buy" | "sell") => {
    window.dispatchEvent(new CustomEvent("trade:side", { detail: side }));
    if (window.matchMedia(SHEET).matches) { from.current = side; setSheet(true); }
    else box()?.scrollIntoView({ behavior: calm() ? "auto" : "smooth", block: "center" });
  };
  if (sheet) return <div className="ink-sheet-veil" data-ink-sheet-veil onClick={() => shut.current()} aria-hidden />;
  if (!away) return null;
  return (
    <div className="ink-dock fixed inset-x-0 z-30 flex items-center gap-2.5 px-3 py-2" data-ink-dock>
      <div className="min-w-0 flex-1">
        {/* (the change stands beside the ticker: beside the price it would cut the price on a 360 px phone) */}
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-semibold leading-4 text-mut"><bdi dir="ltr" className="min-w-0 truncate">${symbol || "-"}</bdi>{change !== null ? <InkChange pct={change} className="shrink-0 !bg-transparent !px-0 !py-0 !text-[11px]" /> : null}</div>
        <div key={price} className="lq-num lq-roll truncate text-[19px] leading-6">{price}</div>
      </div>
      <button type="button" onClick={() => open("buy")} className="ink-dock-buy min-h-[44px] w-[88px] rounded-xl text-[14px] font-bold">Buy</button>
      <button type="button" onClick={() => open("sell")} className="ink-dock-sell min-h-[44px] w-[88px] rounded-xl text-[14px] font-bold">Sell</button>
    </div>
  );
}
