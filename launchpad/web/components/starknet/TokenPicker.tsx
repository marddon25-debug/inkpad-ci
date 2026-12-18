"use client";
import { Close } from "@/components/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { TokenAvatar } from "@/components/TokenAvatar";
import { fmtAmount } from "@/lib/format";

export interface PickTok { address: string; symbol: string; name: string; decimals: number; logo: string; priceUsd?: number; bridgeable?: boolean }

/** A token's logo with the shared fallback (generated avatar, never a blank or broken image). */
export const TokenLogo = ({ src, symbol = "", size = 20, address, chain }: { src?: string; symbol?: string; size?: number; address?: string; chain?: string }) => (
  <TokenAvatar src={src} symbol={symbol} address={address} chain={chain} size={size} />
);

/**
 * A token button that opens a searchable list with logos (Uniswap-style): quick picks on top,
 * then the list; search runs server-side across the full token list (name, symbol or address).
 */
/** Balance maps are keyed by the 64-digit felt; lists can carry short forms (and EVM lists 40-hex). */
const balKey = (a: string) => {
  try {
    return /^0x[0-9a-fA-F]{1,64}$/.test(a) ? "0x" + BigInt(a).toString(16).padStart(64, "0") : a.toLowerCase();
  } catch {
    return a.toLowerCase();
  }
};

export function TokenPicker({ list, value, onChange, search, quick = [], balances, className, label, title, chain }: {
  /** the list's chain, for native coins' logos (default Starknet) */ chain?: string;
  list: PickTok[];
  value: PickTok | null;
  onChange: (t: PickTok) => void;
  search?: (q: string) => Promise<PickTok[]>;
  quick?: string[];
  balances?: Record<string, number>;
  className?: string;
  /** The button's own content (a chip such as "Other"), instead of the token. */
  label?: React.ReactNode;
  title?: string;
}) {
  const [open, setOpenRaw] = useState(false);
  // Closing hands focus back to the button that opened it (a keyboard user was left on <body>).
  const trigger = useRef<HTMLButtonElement>(null);
  const setOpen = (v: boolean) => {
    setOpenRaw(v);
    if (!v) requestAnimationFrame(() => trigger.current?.focus());
  };
  const [q, setQ] = useState("");
  const [found, setFound] = useState<PickTok[] | null>(null);
  // The latest `search` without re-arming the debounce: callers pass a new function on every
  // render, and a busy page (balances, quotes) re-renders often enough to cancel it for ever.
  const searchRef = useRef(search);
  searchRef.current = search;
  useEffect(() => {
    const term = q.trim();
    if (!term || !searchRef.current) return setFound(null);
    let live = true;
    const t = setTimeout(() => searchRef.current?.(term).then((r) => live && setFound(r)).catch(() => live && setFound([])), 280);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [open]);
  const shown = useMemo(() => (found ?? list).slice(0, 150), [found, list]);
  const quickToks = quick.map((s) => list.find((t) => t.symbol === s)).filter((t): t is PickTok => !!t);
  const bal = (t: PickTok) => balances?.[balKey(t.address)] ?? balances?.[t.address.toLowerCase()];
  return (
    <>
      {label !== undefined ? (
        <button ref={trigger} type="button" onClick={() => setOpen(true)} title={title} aria-haspopup="dialog" className={className}>{label}</button>
      ) : (
        <button ref={trigger} type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-label={value ? `Token: ${value.symbol}, change` : "Select token"} className={clsx("flex shrink-0 items-center gap-1.5 rounded-full border border-white/[0.1] bg-white/[0.06] py-1.5 pl-1.5 pr-3 text-sm font-semibold transition hover:bg-white/[0.1]", className)}>
          {value ? <><TokenLogo src={value.logo} symbol={value.symbol} address={value.address} chain={chain} size={24} /> {value.symbol}</> : <span className="pl-1.5">Select token</span>}
          <span className="text-[10px] text-mut" aria-hidden>▾</span>
        </button>
      )}
      {/* Portalled: a parent with backdrop-filter (the glass cards) would otherwise trap this
          fixed overlay inside itself and clip it. */}
      {open && typeof document !== "undefined" && createPortal(
        <div className="fixed inset-0 z-50 grid place-items-center bg-black/75 p-4" onClick={() => setOpen(false)} role="dialog" aria-modal aria-label="Select a token">
          <div className="flex max-h-[80vh] w-full max-w-md flex-col overflow-hidden rounded-3xl border border-white/10 bg-[var(--panel)] shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="p-4 pb-2">
              <div className="mb-3 flex items-center justify-between">
                <span className="font-semibold">Select a token</span>
                <button type="button" onClick={() => setOpen(false)} className="grid h-8 w-8 place-items-center rounded-lg text-mut hover:bg-white/[0.06] hover:text-fg" aria-label="Close"><Close size={15} /></button>
              </div>
              <input autoFocus className="input" placeholder="Search name or paste address" aria-label="Search tokens" value={q} onChange={(e) => setQ(e.target.value)} />
              {quickToks.length > 0 && !q && (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {quickToks.map((t) => (
                    <button key={t.address} type="button" onClick={() => { onChange(t); setOpen(false); }} className={clsx("flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-semibold", value?.address === t.address ? "border-acc/60 text-acc" : "border-white/[0.1] hover:border-white/30")}>
                      <TokenLogo src={t.logo} symbol={t.symbol} address={t.address} chain={chain} size={16} /> {t.symbol}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="min-h-0 flex-1 overflow-auto border-t border-white/[0.06] px-2 py-2">
              {shown.map((t) => (
                <button key={t.address + t.symbol} type="button" onClick={() => { onChange(t); setOpen(false); setQ(""); }} className={clsx("flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-white/[0.06]", value?.address === t.address && "bg-white/[0.05]")}>
                  <TokenLogo src={t.logo} symbol={t.symbol} address={t.address} chain={chain} size={32} />
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-semibold">{t.symbol}</span>
                    <span className="block truncate text-[11px] text-mut">{t.name}</span>
                  </span>
                  {bal(t) !== undefined && bal(t)! > 0 && <span className="num text-xs text-mut">{fmtAmount(bal(t)!)}</span>}
                  {t.bridgeable && <span className="text-[10px] text-acc">verified</span>}
                </button>
              ))}
              {!shown.length && <p className="px-3 py-6 text-center text-sm text-mut">No token found.</p>}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
