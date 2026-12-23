"use client";
// ORDER LINES ON THE CHART, the part a finger can use (PriceChart draws the lines themselves and keeps the mouse's
// press-on-the-line drag). For every draggable line this layer adds:
//   - a handle at the left edge with a 44 px tall hit area (touch-action: none, pointer capture), so dragging it with a
//     finger, a pen or a mouse never scrolls or zooms the page or the chart
//   - a readout while it moves: the price, the % from the current price, the estimated profit or loss for the position
//   - on release (or a tap on the handle, to type an exact price) a Save / Cancel chip. A line marked `confirm` is only
//     OFFERED here: its owner's onMove runs on Save, never on the drag alone
//   - the guard message (a stop-loss below, a take-profit above the current price) with Save switched off
// and the "+ SL" / "+ TP" buttons the order form publishes (lib/client/chartLines.ts). Rules: lib/chartLineRules.ts.
// Positions are written as transforms (no layout), the readout straight to the DOM (no React render per pointer move).
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import type { IChartApi, IPriceLine, ISeriesApi } from "lightweight-charts";
import { HANDLE_PX, TAP_SLOP_PX, clampY, guardLine, lineReadout, parsePriceInput, priceInputValue, readoutText, type LineGuard, type LinePos } from "@/lib/chartLineRules";
import type { ChartLineTool } from "@/lib/client/chartLines";

export interface LineMeta { id: string; title: string; line: IPriceLine; drag: boolean; cancel: boolean; confirm?: boolean; guard?: LineGuard; pos?: LinePos; color?: string }
/** What PriceChart's own mouse drag (a press on the line itself) reports to this layer. */
export interface OrderLineToolsApi {
  /** the line is moving: show the readout at `price` (the chart's unit) */
  readout: (id: string, price: number) => void;
  endReadout: () => void;
  /** dropped at `price`: a `confirm` line gets the Save / Cancel chip (true); any other is the caller's to commit (false) */
  offer: (id: string, price: number, from: number) => boolean;
  /** dragged off the chart: a `confirm` line asks before it is removed (true) */
  offerRemove: (id: string) => boolean;
}

type Series = ISeriesApi<"Candlestick"> | ISeriesApi<"Area">;
type Row = { id: string; title: string; y: number; color: string; confirm: boolean };
type Pend = { id: string; title: string; price: number; from: number; mode: "move" | "remove"; canRemove: boolean };

const short = (title: string) => title.replace(/\s*\(open\)\s*$/i, "").split(" ").slice(0, 2).join(" ");
const btn = "inline-flex min-h-[32px] items-center justify-center rounded-lg px-3 text-[12px] font-bold [@media(pointer:coarse)]:min-h-[44px] [@media(pointer:coarse)]:px-4 [@media(pointer:coarse)]:text-[13px]";

export const OrderLineTools = forwardRef<OrderLineToolsApi, {
  chartRef: React.MutableRefObject<IChartApi | null>;
  priceRef: React.MutableRefObject<Series | null>;
  boxRef: React.RefObject<HTMLDivElement | null>;
  metaRef: React.MutableRefObject<LineMeta[]>;
  /** chart unit per USD (market cap / quote asset applied) */
  multRef: React.MutableRefObject<number>;
  /** the newest price on the chart, in the chart's unit (0 = unknown) */
  nowRef: React.MutableRefObject<() => number>;
  /** a chart-unit price as the axis prints it */
  label: (price: number) => string;
  /** "market cap" / "price": what the exact-price box is asking for */
  unit: string;
  /** switch the chart's own pan / zoom off for the length of a drag */
  free: (on: boolean) => void;
  onMove: (id: string, priceUsd: number) => void | boolean | Promise<void | boolean>;
  onCancel: (id: string) => void;
  tools?: ChartLineTool[];
  onAdd?: (key: string) => void;
}>(function OrderLineTools({ chartRef, priceRef, boxRef, metaRef, multRef, nowRef, label, unit, free, onMove, onCancel, tools, onAdd }, ref) {
  const [rows, setRows] = useState<Row[]>([]);
  const [pend, setPend] = useState<Pend | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const pendRef = useRef<Pend | null>(null);
  pendRef.current = pend;
  const handles = useRef(new Map<string, HTMLButtonElement>());
  const outRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const dragRef = useRef<{ id: string; pid: number; y0: number; moved: boolean; from: number; m: LineMeta } | null>(null);
  const labelRef = useRef(label);
  labelRef.current = label;
  const cb = useRef({ onMove, onCancel, free });
  cb.current = { onMove, onCancel, free };

  const metaOf = (id: string) => metaRef.current.find((m) => m.id === id);
  const plotH = () => {
    const box = boxRef.current, c = chartRef.current;
    let axis = 26;
    try { axis = c?.timeScale().height() ?? 26; } catch { /* chart gone */ }
    return Math.max(40, (box?.clientHeight ?? 300) - axis);
  };
  const guardMsg = (m: LineMeta | undefined, price: number) => {
    const k = multRef.current > 0 ? multRef.current : 1;
    return guardLine(m?.guard, price / k, nowRef.current() / k, (usd) => labelRef.current(usd * k));
  };

  // ── the readout: written straight to its node while a line moves ──
  const showReadout = (id: string, price: number) => {
    const el = outRef.current, s = priceRef.current, m = metaOf(id);
    if (!el || !s || !m) return;
    const k = multRef.current > 0 ? multRef.current : 1;
    const y = s.priceToCoordinate(price);
    if (y == null) { el.style.opacity = "0"; return; }
    const bad = guardMsg(m, price);
    el.textContent = `${short(m.title)} ${readoutText(labelRef.current(price), lineReadout(price / k, nowRef.current() / k, m.pos))}`;
    el.dataset.bad = bad ? "1" : "";
    el.style.borderColor = bad ? "#EF4444" : m.color ?? "rgba(255,255,255,.25)";
    el.style.transform = `translate(0, ${Math.round(Math.max(4, Math.min(plotH() - 30, y - 34)))}px)`;
    el.style.opacity = "1";
    const h = handles.current.get(id);
    if (h) h.style.transform = `translate(0, ${Math.round(y - HANDLE_PX / 2)}px)`;
  };
  const hideReadout = () => { if (outRef.current) outRef.current.style.opacity = "0"; };

  const offer = (id: string, price: number, from: number): boolean => {
    const m = metaOf(id);
    if (!m?.confirm) return false;
    setPend({ id, title: m.title, price, from, mode: "move", canRemove: m.cancel });
    setText(priceInputValue(price));
    return true;
  };
  const offerRemove = (id: string): boolean => {
    const m = metaOf(id);
    if (!m?.confirm || !m.cancel) return false;
    const p = Number(m.line.options().price);
    setPend({ id, title: m.title, price: p, from: p, mode: "remove", canRemove: true });
    return true;
  };
  useImperativeHandle(ref, () => ({ readout: showReadout, endReadout: hideReadout, offer, offerRemove }));

  // ── where the handles sit: re-read as the chart pans, zooms and rescales (its own loop, so the chart never renders for it) ──
  useEffect(() => {
    const read = () => {
      const s = priceRef.current;
      const next: Row[] = [];
      const p = pendRef.current;
      const lines = metaRef.current.filter((m) => m.drag);
      // (the chart's height is asked for only when there is a line to place: each question lays the whole page out anew)
      if (s && lines.length) {
        const h = plotH();
        for (const m of lines) {
          // an offered price outlives a redraw of the lines (a poll re-creates them at the stored price)
          if (p && p.id === m.id && p.mode === "move" && Number(m.line.options().price) !== p.price && !dragRef.current) { try { m.line.applyOptions({ price: p.price }); } catch { /* line gone */ } }
          const y = s.priceToCoordinate(m.line.options().price);
          if (y != null && y >= 0 && y <= h) next.push({ id: m.id, title: m.title, y: Math.round(y), color: m.color ?? "#9aa3b5", confirm: !!m.confirm });
        }
      }
      if (p && !metaRef.current.some((m) => m.id === p.id)) setPend(null); // the line went away (filled, cancelled elsewhere)
      if (!dragRef.current) setRows((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    read();
    const t = setInterval(read, 150);
    return () => clearInterval(t);
  }, [chartRef, priceRef, metaRef]); // eslint-disable-line react-hooks/exhaustive-deps

  // ── dragging a handle: pointer events (mouse, touch, pen), captured by the handle ──
  const down = (e: React.PointerEvent<HTMLButtonElement>, id: string) => {
    if (e.button !== 0 || busy) return;
    const m = metaOf(id);
    if (!m) return;
    dragRef.current = { id, pid: e.pointerId, y0: e.clientY, moved: false, from: Number(m.line.options().price), m };
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    cb.current.free(false);
    e.preventDefault();
    e.stopPropagation();
  };
  const move = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current, box = boxRef.current, s = priceRef.current;
    if (!d || e.pointerId !== d.pid || !box || !s) return;
    e.preventDefault();
    if (!d.moved && Math.abs(e.clientY - d.y0) < TAP_SLOP_PX) return;
    d.moved = true;
    const y = clampY(e.clientY - box.getBoundingClientRect().top, plotH());
    const p = Number(s.coordinateToPrice(y));
    if (!(p > 0)) return;
    try { d.m.line.applyOptions({ price: p }); } catch { return; }
    showReadout(d.id, p);
  };
  const up = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.pid) return;
    dragRef.current = null;
    try { e.currentTarget.releasePointerCapture(d.pid); } catch { /* released */ }
    cb.current.free(true);
    hideReadout();
    const back = () => { try { d.m.line.applyOptions({ price: d.from }); } catch { /* line gone */ } };
    // the browser took the gesture back (pointercancel): nothing moved
    if (e.type === "pointercancel") return back();
    const p = Number(d.m.line.options().price);
    if (!d.moved) { if (!offer(d.id, d.from, d.from)) return; requestAnimationFrame(() => inputRef.current?.focus()); return; }
    if (!(p > 0)) return back();
    if (offer(d.id, p, d.from)) return;
    // a line with no confirm step (a form's draft trigger): the form's input takes the price, nothing is stored
    if (multRef.current > 0) void cb.current.onMove(d.id, p / multRef.current);
  };
  const key = (e: React.KeyboardEvent<HTMLButtonElement>, id: string) => {
    const m = metaOf(id);
    if (!m) return;
    const cur = pendRef.current?.id === id ? pendRef.current.price : Number(m.line.options().price);
    const step = e.shiftKey ? 0.02 : 0.005;
    const next = e.key === "ArrowUp" ? cur * (1 + step) : e.key === "ArrowDown" ? cur * (1 - step) : e.key === "Enter" || e.key === " " ? cur : 0;
    if (!(next > 0)) return;
    e.preventDefault();
    if (!m.confirm) { if (next !== cur && multRef.current > 0) void cb.current.onMove(id, next / multRef.current); return; }
    try { m.line.applyOptions({ price: next }); } catch { /* line gone */ }
    setPend({ id, title: m.title, price: next, from: pendRef.current?.id === id ? pendRef.current.from : cur, mode: "move", canRemove: m.cancel });
    setText(priceInputValue(next));
  };

  // ── the chip ──
  const close = (revert: boolean) => {
    const p = pendRef.current;
    if (p && revert) { try { metaOf(p.id)?.line.applyOptions({ price: p.from }); } catch { /* line gone */ } }
    setPend(null);
    setBusy(false);
  };
  const typed = (v: string) => {
    setText(v);
    const p = pendRef.current, n = parsePriceInput(v);
    if (!p || n === null) return;
    try { metaOf(p.id)?.line.applyOptions({ price: n }); } catch { /* line gone */ }
    setPend({ ...p, price: n });
  };
  const save = async () => {
    const p = pendRef.current;
    if (!p || busy) return;
    if (p.mode === "remove") { cb.current.onCancel(p.id); return close(false); }
    if (guardMsg(metaOf(p.id), p.price) || !(multRef.current > 0)) return;
    setBusy(true);
    let ok: void | boolean = false;
    try { ok = await cb.current.onMove(p.id, p.price / multRef.current); } catch { ok = false; }
    close(ok === false); // not saved: the line goes back where it was
  };
  useEffect(() => {
    if (!pend) return;
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") close(true); };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [!!pend]); // eslint-disable-line react-hooks/exhaustive-deps

  const pm = pend ? metaOf(pend.id) : undefined;
  const typedBad = pend?.mode === "move" && parsePriceInput(text) === null ? "Enter a price above zero." : null;
  const err = pend && pend.mode === "move" ? typedBad ?? guardMsg(pm, pend.price) : null;
  const k = multRef.current > 0 ? multRef.current : 1;
  const chipY = (() => {
    if (!pend) return 0;
    const y = priceRef.current?.priceToCoordinate(pend.price) ?? null, h = plotH();
    const at = y == null ? h / 2 : y;
    return Math.round(at + 150 > h ? Math.max(4, at - 150) : at + 14);
  })();

  return (
    <>
      {!!tools?.length && onAdd && (
        <div className="absolute left-2 top-2 z-[7] flex gap-1.5" data-line-tools>
          {tools.map((t) => (
            <button key={t.key} type="button" title={t.title} onClick={() => onAdd(t.key)} data-line-add={t.key}
              className={`${btn} border bg-black/60 !px-2.5 backdrop-blur hover:bg-black/80`} style={{ borderColor: `${t.color}99`, color: t.color }}>{t.label}</button>
          ))}
        </div>
      )}
      {rows.map((r) => (
        <button key={r.id} type="button" ref={(el) => { if (el) handles.current.set(r.id, el); else handles.current.delete(r.id); }} data-line-handle={r.id}
          aria-label={`${r.title}: drag to move${r.confirm ? ", or press Enter to type a price" : ""}`} title={`Drag to move ${r.title}`}
          onPointerDown={(e) => down(e, r.id)} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={(e) => key(e, r.id)}
          onClick={(e) => e.preventDefault()} onContextMenu={(e) => e.preventDefault()}
          className="absolute left-0 top-0 z-[6] flex cursor-ns-resize touch-none select-none items-center pl-1 pr-3 will-change-transform"
          style={{ height: HANDLE_PX, minWidth: HANDLE_PX, transform: `translate(0, ${r.y - HANDLE_PX / 2}px)`, WebkitTouchCallout: "none" }}>
          <span className="pointer-events-none flex h-[22px] items-center gap-1 rounded-md border bg-black/75 px-1.5 text-[10px] font-bold leading-none text-white shadow" style={{ borderColor: r.color }}>
            <svg width="8" height="10" viewBox="0 0 8 10" aria-hidden="true"><path d="M1 3h6M1 7h6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
            {short(r.title)}
          </span>
        </button>
      ))}
      <div ref={outRef} aria-hidden data-line-readout
        className="num pointer-events-none absolute left-[72px] top-0 z-[8] max-w-[calc(100%-140px)] truncate rounded-md border bg-black/85 px-2 py-1 text-[11px] font-semibold text-white opacity-0 shadow-lg will-change-transform data-[bad='1']:text-[#fca5a5]" />
      {pend && (
        <div role="dialog" aria-label={`${pend.title}: ${pend.mode === "remove" ? "remove" : "save"}?`} data-line-chip={pend.id} data-line-chip-mode={pend.mode}
          className="absolute left-1/2 top-0 z-[9] w-[min(320px,calc(100%-16px))] rounded-xl border border-white/15 bg-[#170a36]/95 p-2.5 text-[12px] shadow-[0_14px_40px_-10px_rgba(0,0,0,.85)] backdrop-blur"
          style={{ transform: `translate(-50%, ${chipY}px)` }}>
          {pend.mode === "remove" ? (
            <p className="mb-2 font-semibold text-fg">Remove {short(pend.title)}?</p>
          ) : (
            <>
              <label className="mb-2 flex items-center gap-2 font-semibold text-fg">
                <span className="shrink-0" style={{ color: pm?.color }}>{short(pend.title)}</span>
                <input ref={inputRef} inputMode="decimal" autoComplete="off" enterKeyHint="done" aria-label={`${pend.title} ${unit}`} aria-invalid={!!err} value={text}
                  onChange={(e) => typed(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") void save(); }}
                  onFocus={(e) => { if (window.matchMedia?.("(pointer: coarse)").matches) { const el = e.currentTarget; setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 250); } }}
                  className="num min-w-0 flex-1 rounded-lg border border-white/15 bg-black/40 px-2 py-1.5 text-[16px] text-fg outline-none focus:border-white/40 [@media(pointer:fine)]:text-[13px]" />
              </label>
              <p className="num mb-2 text-[11px] text-mut" data-line-chip-readout>{readoutText(label(pend.price), lineReadout(pend.price / k, nowRef.current() / k, pm?.pos))}</p>
              {err && <p role="alert" className="mb-2 text-[11.5px] leading-snug text-[#fca5a5]" data-line-guard>{err}</p>}
            </>
          )}
          <div className="flex items-center gap-2">
            <button type="button" disabled={busy || !!err} onClick={() => void save()} data-line-save
              className={`${btn} flex-1 text-[#3c0fb4] disabled:opacity-40`} style={{ background: pend.mode === "remove" ? "#EF4444" : "linear-gradient(180deg,#ffffff,#d9c8ff)", color: pend.mode === "remove" ? "#fff" : undefined }}>
              {busy ? "Saving…" : pend.mode === "remove" ? "Remove" : "Save"}
            </button>
            <button type="button" disabled={busy} onClick={() => close(true)} data-line-cancel-move className={`${btn} flex-1 border border-white/15 text-fg hover:bg-white/[0.06]`}>{pend.mode === "remove" ? "Keep" : "Cancel"}</button>
            {pend.mode === "move" && pend.canRemove && (
              <button type="button" disabled={busy} onClick={() => setPend({ ...pend, mode: "remove" })} data-line-remove className={`${btn} border border-white/10 !px-2.5 text-mut hover:text-[#fca5a5]`}>Remove</button>
            )}
          </div>
          <p className="mt-1.5 text-[10.5px] text-mut">{pend.mode === "remove" ? "The line stays until you confirm." : "Nothing is saved until you press Save."}</p>
        </div>
      )}
    </>
  );
});
