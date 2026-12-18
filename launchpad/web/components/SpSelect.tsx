"use client";
// A modern dropdown in place of a native <select> (owner 2026-12-07: "those pop up needs to be shown in modern .. and
// everything needs to be with logos"): a rounded button (icon, label, caret) that opens a popover listbox with an icon
// or logo per option; on phones (< 640 px) a bottom sheet. WAI-ARIA listbox: arrows / Home / End / PageUp / PageDown /
// a typed letter move (lib/spSelectNav.ts), Enter or Space picks, Escape or Tab closes, focus returns to the button.
// Portalled (a glass parent's backdrop-filter would trap a fixed popover), placed under the button, flipped up when
// there is no room below; closes on page scroll / resize.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import { navIndex, typeahead } from "@/lib/spSelectNav";

export interface SpOption<V extends string | number> { v: V; label: string; icon?: ReactNode; hint?: string }

const PHONE = "(max-width: 639px)";

export function SpSelect<V extends string | number>({ label, value, options, onChange, prefix, className, compact, title }: {
  /** the accessible name ("Status", "Sort") */
  label: string;
  value: V;
  options: readonly SpOption<V>[];
  onChange: (v: V) => void;
  /** shown before the current label on the button ("Status:") */
  prefix?: string;
  className?: string;
  /** a chip-sized button (chart toolbars) */
  compact?: boolean;
  title?: string;
}) {
  const id = useId();
  const btn = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [sheet, setSheet] = useState(false);
  const [pos, setPos] = useState<{ left: number; top?: number; bottom?: number; minWidth: number } | null>(null);
  const cur = options.findIndex((o) => o.v === value);
  const sel = cur >= 0 ? options[cur] : null;

  const place = useCallback(() => {
    const r = btn.current?.getBoundingClientRect();
    if (!r) return;
    const h = Math.min(320, options.length * 40 + 12);
    const below = window.innerHeight - r.bottom;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - Math.max(r.width, 200) - 8));
    setPos(below < h + 12 && r.top > below ? { left, bottom: window.innerHeight - r.top + 6, minWidth: r.width } : { left, top: r.bottom + 6, minWidth: r.width });
  }, [options.length]);

  const show = (at: number) => {
    setSheet(typeof window !== "undefined" && window.matchMedia(PHONE).matches);
    place();
    setActive(at);
    setOpen(true);
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) btn.current?.focus();
  };
  const pick = (i: number) => {
    const o = options[i];
    if (o && o.v !== value) onChange(o.v);
    close();
  };

  useLayoutEffect(() => { if (open) list.current?.focus({ preventScroll: true }); }, [open]);
  useEffect(() => {
    if (!open) return;
    const off = () => setOpen(false);
    const out = (e: PointerEvent) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setOpen(false); };
    if (!sheet) { window.addEventListener("scroll", off, { passive: true }); window.addEventListener("resize", off); }
    document.addEventListener("pointerdown", out);
    return () => { window.removeEventListener("scroll", off); window.removeEventListener("resize", off); document.removeEventListener("pointerdown", out); };
  }, [open, sheet]);
  // the active option stays in view
  useEffect(() => { if (open && active >= 0) document.getElementById(`${id}-o${active}`)?.scrollIntoView({ block: "nearest" }); }, [open, active, id]);

  const onBtnKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); show(cur >= 0 ? cur : e.key === "ArrowDown" ? 0 : options.length - 1); }
  };
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); close(); return; }
    if (e.key === "Tab") { setOpen(false); return; }
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (active >= 0) pick(active); return; }
    const n = navIndex(e.key, active, options.length);
    if (n !== null) { e.preventDefault(); setActive(n); return; }
    if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) setActive(typeahead(options.map((o) => o.label), e.key, active));
  };

  const items = (
    <ul ref={list} id={`${id}-list`} role="listbox" aria-label={label} tabIndex={-1} onKeyDown={onListKey}
      aria-activedescendant={active >= 0 ? `${id}-o${active}` : undefined}
      className={clsx("overflow-y-auto overscroll-contain outline-none", sheet ? "max-h-[60vh] px-2 pb-[max(env(safe-area-inset-bottom),12px)]" : "max-h-80 p-1.5")}>
      {options.map((o, i) => (
        <li key={String(o.v)} id={`${id}-o${i}`} role="option" aria-selected={o.v === value}
          onPointerMove={() => setActive(i)} onClick={() => pick(i)}
          className={clsx("flex cursor-pointer select-none items-center gap-2.5 rounded-xl px-3 font-semibold",
            sheet ? "min-h-12 text-[15px]" : "min-h-10 text-[13px]",
            i === active ? "bg-white/[0.08] text-fg" : "text-fg/85",
            o.v === value && "text-[#EC796B]")}>
          {o.icon ? <span className="grid w-5 shrink-0 place-items-center" aria-hidden>{o.icon}</span> : null}
          <span className="min-w-0 flex-1 truncate">{o.label}</span>
          {o.hint ? <span className="num shrink-0 text-[11px] text-mut">{o.hint}</span> : null}
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden className={clsx("shrink-0", o.v === value ? "opacity-100" : "opacity-0")}><path d="M3.5 8.5l3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
        </li>
      ))}
    </ul>
  );

  return (
    <>
      <button ref={btn} type="button" aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? `${id}-list` : undefined}
        aria-label={`${label}: ${sel?.label ?? "-"}`} title={title}
        onClick={() => (open ? close(false) : show(cur))} onKeyDown={onBtnKey} data-sp-select
        className={clsx("inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.03] font-semibold text-fg transition hover:border-white/20 hover:bg-white/[0.06]",
          compact ? "h-7 px-2 text-[11.5px]" : "min-h-[36px] px-3 text-xs [@media(pointer:coarse)]:min-h-[44px]",
          open && "border-[#EC796B]/50", className)}>
        {sel?.icon ? <span className="grid shrink-0 place-items-center" aria-hidden>{sel.icon}</span> : null}
        <span className="min-w-0 truncate">{prefix ? <span className="text-mut">{prefix} </span> : null}{sel?.label ?? "-"}</span>
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden className={clsx("shrink-0 text-mut transition-transform", open && "rotate-180")}><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {open && typeof document !== "undefined" && createPortal(
        sheet ? (
          <div className="fixed inset-0 z-[60] bg-black/60" data-sp-sheet>
            <div className="absolute inset-x-0 bottom-0 rounded-t-3xl border-t border-white/10 bg-[#0d0d48] pt-2 shadow-2xl">
              <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-white/20" aria-hidden />
              <div className="px-5 pb-2 text-[13px] font-bold text-mut">{label}</div>
              {items}
            </div>
          </div>
        ) : pos ? (
          <div className="fixed z-[60] min-w-[200px] rounded-2xl border border-white/10 bg-[#0d0d48]/98 shadow-[0_12px_40px_rgba(0,0,0,0.55)] backdrop-blur"
            style={{ left: pos.left, top: pos.top, bottom: pos.bottom, minWidth: Math.max(200, pos.minWidth) }} data-sp-popover>
            {items}
          </div>
        ) : null,
        document.body,
      )}
    </>
  );
}
