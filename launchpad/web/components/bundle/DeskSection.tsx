"use client";
// One section of the bundle desk (owner 2026-12-12: "flexible to edit and fix things"): a card with a header that
// collapses it (the body is not mounted while collapsed, so a closed card reads nothing), a count beside its title,
// a grip to drag it anywhere (components/bundle/DeskGrid.tsx) that also opens its Move menu, up / down, its own actions (a column chooser), and, for tables and charts, a height the user
// drags (or sets with the arrow keys; double-click puts it back). Everything is remembered on this browser
// (lib/client/deskLayout.ts). The height reaches the body as the CSS variable --desk-h (and as a number for charts).
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { CaretDown, CaretUp } from "@/components/icons";
import { useDeskLayout } from "@/lib/client/deskLayout";
import { useDeskDrag } from "@/components/bundle/DeskGrid";
import { DEFAULT_H, clampH, moveCmd, moveOptions, setHeight, toggleClosed, type DeskLayout, type MoveCmd, type SectionId } from "@/lib/starknet/deskLayout";

const iconBtn = "inline-grid h-11 w-11 place-items-center rounded-lg text-mut transition hover:bg-white/[0.05] hover:text-fg disabled:opacity-30 disabled:hover:bg-transparent sm:h-8 sm:w-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc";

export function DeskSection({ id, title, count, meta, actions, resizable = false, children, bodyClass = "" }: {
  id: SectionId; title: string; count?: number | string | null; meta?: ReactNode; actions?: ReactNode; resizable?: boolean;
  children?: ReactNode | ((h: number) => ReactNode); bodyClass?: string;
}) {
  const [l, set] = useDeskLayout();
  const drag = useDeskDrag();
  const can = moveOptions(l, id);
  // a move: through the grid (announced, focus kept) when there is one, else straight to the store
  const move = (f: (x: DeskLayout) => DeskLayout) => (drag ? drag.apply(id, f) : set(f));
  const open = !l.closed.includes(id);
  const saved = l.heights[id] ?? DEFAULT_H[id] ?? 480;
  // the height while dragging (saved on release)
  const [sizing, setSizing] = useState<number | null>(null);
  const h = sizing ?? saved;
  const start = useRef<{ y: number; h: number } | null>(null);
  useEffect(() => { if (sizing === null) start.current = null; }, [sizing]);
  const hid = `desk-sec-${id}`;
  const body = typeof children === "function" ? (children as (h: number) => ReactNode)(h) : children;

  return (
    <section className="glass min-w-0" aria-labelledby={hid} data-desk-section={id} {...{ [`data-desk-${id}`]: "" }}>
      <header className="flex items-center gap-1 px-2 py-1 sm:px-3">
        <button type="button" onClick={() => set((x) => toggleClosed(x, id))} aria-expanded={open} aria-controls={`${hid}-body`}
          className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 text-left focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc sm:min-h-9">
          <CaretDown size={14} className={`shrink-0 text-mut transition-transform motion-reduce:transition-none ${open ? "" : "-rotate-90"}`} />
          <h2 id={hid} className="truncate font-display text-sm font-bold">{title}</h2>
          {count !== undefined && count !== null && <span className="num shrink-0 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px] font-semibold text-mut" data-desk-section-count>{count}</span>}
          {meta ? <span className="hidden min-w-0 truncate text-[11px] font-normal text-mut sm:inline">{meta}</span> : null}
          <span className="ml-auto shrink-0 text-[11px] font-normal text-mut">{open ? "Hide" : "Show"}</span>
        </button>
        {open && actions}
        {/* quick up / down from 640 px (the Move menu has them too, on every width) */}
        <span className="hidden sm:contents">
        <button type="button" className={iconBtn} disabled={!can.up} onClick={() => move((x) => moveCmd(x, id, "up"))} aria-label={`Move ${title} up`} title="Move up"><CaretUp size={14} /></button>
        <button type="button" className={iconBtn} disabled={!can.down} onClick={() => move((x) => moveCmd(x, id, "down"))} aria-label={`Move ${title} down`} title="Move down"><CaretDown size={14} /></button>
        </span>
        <MoveMenu id={id} title={title} can={can} onMove={(c) => move((x) => moveCmd(x, id, c))} />
      </header>
      {open && (
        <div id={`${hid}-body`} className={`px-3 pb-3 sm:px-4 sm:pb-4 ${bodyClass}`} style={resizable ? ({ "--desk-h": `${h}px` } as CSSProperties) : undefined}>
          {body}
          {resizable && (
            <div role="separator" aria-orientation="horizontal" aria-label={`Resize ${title}`} aria-valuenow={h} aria-valuemin={160} aria-valuemax={2400} tabIndex={0}
              title="Drag to resize (arrow keys too); double-click to reset"
              className="group mt-2 flex h-5 cursor-ns-resize touch-none items-center justify-center rounded focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc"
              onPointerDown={(e) => { (e.target as HTMLElement).setPointerCapture?.(e.pointerId); start.current = { y: e.clientY, h }; setSizing(h); }}
              onPointerMove={(e) => { if (start.current) setSizing(clampH(start.current.h + e.clientY - start.current.y)); }}
              onPointerUp={() => { if (sizing !== null) set((x) => setHeight(x, id, sizing)); setSizing(null); }}
              onPointerCancel={() => setSizing(null)}
              onDoubleClick={() => set((x) => setHeight(x, id, null))}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp" || e.key === "ArrowDown") { e.preventDefault(); set((x) => setHeight(x, id, h + (e.key === "ArrowDown" ? 40 : -40))); }
                else if (e.key === "Home" || e.key === "Escape") { e.preventDefault(); set((x) => setHeight(x, id, null)); }
              }}
              data-desk-resize>
              <span className="h-1 w-12 rounded-full bg-white/10 transition group-hover:bg-acc/60" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

const MOVES: { cmd: MoveCmd; label: string }[] = [
  { cmd: "up", label: "Up" }, { cmd: "down", label: "Down" }, { cmd: "first", label: "To top" }, { cmd: "last", label: "To bottom" },
  { cmd: "left", label: "To left column" }, { cmd: "right", label: "To right column" },
  { cmd: "top", label: "Full width, top" }, { cmd: "bottom", label: "Full width, bottom" },
];
const Grip = () => (
  <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden fill="currentColor">
    {[6, 12, 18].map((y) => [9, 15].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.7" />))}
  </svg>
);

/** The section's grip: drag it (mouse, touch, pen) to drop the section anywhere, or click / Enter for the Move menu. */
function MoveMenu({ id, title, can, onMove }: { id: SectionId; title: string; can: Record<MoveCmd, boolean>; onMove: (c: MoveCmd) => void }) {
  const drag = useDeskDrag();
  const ref = useRef<HTMLDetailsElement>(null);
  // a touch drag ends in a click on the grip: that one must not open the menu
  const swallow = useRef(false);
  const close = () => { if (ref.current) ref.current.open = false; };
  return (
    <details ref={ref} className="relative" data-desk-move-menu
      onKeyDown={(e) => { if (e.key === "Escape" && ref.current?.open) { e.preventDefault(); close(); ref.current?.querySelector<HTMLElement>("summary")?.focus(); } }}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) close(); }}>
      <summary className={`${iconBtn} cursor-grab touch-none list-none active:cursor-grabbing [&::-webkit-details-marker]:hidden`} aria-label={`Move ${title}: drag, or open the Move menu`} title="Drag to move, or click for the Move menu"
        draggable={!!drag} data-desk-move
        onDragStart={(e) => { if (!drag) return; close(); drag.nativeStart(id, e); }}
        onDragEnd={() => drag?.nativeEnd()}
        onPointerDown={(e) => drag?.pointerStart(id, e)}
        onPointerMove={(e) => { if (drag?.pointerMove(e)) close(); }}
        onPointerUp={(e) => { if (drag?.pointerEnd(e)) swallow.current = true; }}
        onPointerCancel={(e) => drag?.pointerEnd(e, true)}
        onClick={(e) => { if (swallow.current) { swallow.current = false; e.preventDefault(); } }}>
        <Grip />
      </summary>
      <div role="menu" aria-label={`Move ${title}`} className="absolute right-0 z-30 mt-1 w-52 rounded-xl border border-white/10 bg-[#070727] p-1.5 text-[12px] shadow-2xl">
        {MOVES.map(({ cmd, label }, i) => (
          <div key={cmd}>
            {(i === 4 || i === 6) && <div className="my-1 border-t border-white/[0.07]" role="separator" />}
            <button type="button" role="menuitem" disabled={!can[cmd]} onClick={() => { close(); onMove(cmd); }}
              className="flex min-h-11 w-full items-center rounded-md px-2 text-left hover:bg-white/[0.05] disabled:opacity-35 disabled:hover:bg-transparent focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc sm:min-h-8" data-desk-move-to={cmd}>
              {label}
            </button>
          </div>
        ))}
      </div>
    </details>
  );
}

/** A small "Columns" menu: show / hide each column of a table (remembered with the layout). */
export function ColumnChooser<C extends string>({ label, all, names, hidden, onToggle }: { label: string; all: readonly C[]; names: Record<C, string>; hidden: readonly C[]; onToggle: (c: C) => void }) {
  return (
    <details className="relative" data-desk-columns>
      <summary className="inline-flex min-h-11 cursor-pointer list-none items-center rounded-lg px-2 text-[11px] font-semibold text-mut hover:bg-white/[0.05] hover:text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc sm:min-h-8 [&::-webkit-details-marker]:hidden">
        Columns{hidden.length ? ` (${all.length - hidden.length}/${all.length})` : ""}
      </summary>
      <fieldset className="absolute right-0 z-30 mt-1 w-52 space-y-0.5 rounded-xl border border-white/10 bg-[#070727] p-2 text-[12px] shadow-2xl">
        <legend className="sr-only">{label}</legend>
        {all.map((c) => (
          <label key={c} className="flex min-h-9 cursor-pointer items-center gap-2 rounded-md px-2 hover:bg-white/[0.05]">
            <input type="checkbox" checked={!hidden.includes(c)} onChange={() => onToggle(c)} className="h-4 w-4 accent-[#EC796B]" />
            {names[c]}
          </label>
        ))}
      </fieldset>
    </details>
  );
}

/** A loading placeholder of table rows (no jump when the data lands). */
export function RowsSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="space-y-1.5" aria-hidden data-desk-skeleton>
      {Array.from({ length: rows }, (_, i) => <div key={i} className="skeleton h-7 rounded-md" style={{ opacity: 1 - i * 0.08 }} />)}
    </div>
  );
}

/** An inline error with a retry (never a toast alone). */
export function InlineError({ text, onRetry, busy }: { text: string; onRetry: () => void; busy?: boolean }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-down/30 bg-down/[0.06] px-3 py-2 text-[12px]" data-desk-error>
      <span className="text-down">{text}</span>
      <button type="button" onClick={onRetry} disabled={busy} className="ml-auto inline-flex min-h-11 items-center rounded-lg border border-white/10 px-3 font-semibold text-fg hover:border-white/20 disabled:opacity-40 sm:min-h-8">{busy ? "Retrying…" : "Retry"}</button>
    </div>
  );
}
