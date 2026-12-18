"use client";
// THE BUNDLE DESK'S MOVABLE SECTIONS (owner 2026-12-12: "make sections dynamic, like i can move them to places and so
// on .."). Four places (lib/starknet/deskLayout.ts): a full-width band on top, the left and right columns (side by
// side from 1400 px, left then right below that) and a full-width band at the bottom. Any section goes anywhere:
// - drag its grip (the dotted handle in its header) and drop it above or below any section, or on a place's "Drop here"
//   zone (an empty column or band included). Mouse: native HTML5 drag; touch and pen: pointer events (the grip does not
//   scroll the page; dragging near the top or bottom edge scrolls it).
// - or open the grip's Move menu (keyboard: Tab to it, Enter): Up, Down, To top, To bottom, To left column, To right
//   column, Full width top / bottom. Each move is announced (aria-live) and saved on this browser.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type DragEvent, type PointerEvent, type ReactNode } from "react";
import { useDeskLayout } from "@/lib/client/deskLayout";
import { PLACES, PLACE_NAMES, SECTION_NAMES, locate, moveTo, type DeskLayout, type Place, type SectionId } from "@/lib/starknet/deskLayout";

type Target = { place: Place; index: number };
interface DragCtx {
  /** the section being dragged (null = none) */
  dragging: SectionId | null;
  /** mouse: HTML5 drag from the grip */
  nativeStart: (id: SectionId, e: DragEvent) => void;
  nativeEnd: () => void;
  /** touch / pen: pointer drag from the grip (returns true once the pointer has moved far enough to be a drag) */
  pointerStart: (id: SectionId, e: PointerEvent) => void;
  pointerMove: (e: PointerEvent) => boolean;
  pointerEnd: (e: PointerEvent, cancel?: boolean) => boolean;
  /** a move from the Move menu: applied, announced, focus kept on the moved section's grip */
  apply: (id: SectionId, f: (l: DeskLayout) => DeskLayout) => void;
}
const Ctx = createContext<DragCtx | null>(null);
export const useDeskDrag = () => useContext(Ctx);

/** Where a drop at (x, y) puts the section: before / after the section under the pointer, else the end of the place. */
function targetAt(x: number, y: number, l: DeskLayout): Target | null {
  if (typeof document === "undefined") return null;
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  const slot = el?.closest<HTMLElement>("[data-desk-slot]");
  const box = el?.closest<HTMLElement>("[data-desk-place]");
  const place = (slot?.dataset.deskPlaceOf ?? box?.dataset.deskPlace) as Place | undefined;
  if (!place || !(PLACES as readonly string[]).includes(place)) return null;
  if (slot) {
    const i = Number(slot.dataset.deskSlot), r = slot.getBoundingClientRect();
    return { place, index: y > r.top + r.height / 2 ? i + 1 : i };
  }
  if (el?.closest("[data-desk-head]")) return { place, index: 0 };
  return { place, index: l.order[place].length };
}

const say = (l: DeskLayout, id: SectionId) => {
  const { place, index, size } = locate(l, id);
  return `${SECTION_NAMES[id]} moved to the ${PLACE_NAMES[place]}, position ${index + 1} of ${size}.`;
};
const focusGrip = (id: SectionId) => requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-desk-section="${id}"] [data-desk-move]`)?.focus());

/** The desk's places. `render(id)` draws a section (null = not available now, e.g. the wallet cards before an unlock);
 *  `head` sits at the top of the left column (summary, progress, run errors). */
export function DeskGrid({ render, head, wide }: { render: (id: SectionId) => ReactNode; head?: ReactNode; wide: boolean }) {
  const [l, set] = useDeskLayout();
  const lRef = useRef(l);
  lRef.current = l;
  const [dragging, setDragging] = useState<SectionId | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [msg, setMsg] = useState("");
  const tRef = useRef<Target | null>(null);
  const ptr = useRef<{ id: SectionId; x: number; y: number; on: boolean } | null>(null);
  const scroll = useRef(0);

  const point = useCallback((t: Target | null) => {
    const p = tRef.current;
    if (p?.place === t?.place && p?.index === t?.index) return;
    tRef.current = t;
    setTarget(t);
  }, []);
  const stop = useCallback(() => { setDragging(null); point(null); ptr.current = null; cancelAnimationFrame(scroll.current); }, [point]);
  const drop = useCallback((id: SectionId) => {
    const t = tRef.current;
    stop();
    if (!t) return;
    const cur = lRef.current, next = moveTo(cur, id, t.place, t.index);
    if (next === cur) return;
    set(() => next);
    setMsg(say(next, id));
  }, [set, stop]);

  // touch drag near the top / bottom edge scrolls the page
  const edgeScroll = useCallback((y: number) => {
    cancelAnimationFrame(scroll.current);
    const h = window.innerHeight, dy = y < 70 ? -14 : y > h - 70 ? 14 : 0;
    if (!dy) return;
    const step = () => { if (!ptr.current?.on) return; window.scrollBy(0, dy); scroll.current = requestAnimationFrame(step); };
    scroll.current = requestAnimationFrame(step);
  }, []);
  useEffect(() => () => cancelAnimationFrame(scroll.current), []);
  // Escape cancels a drag
  useEffect(() => {
    if (!dragging) return;
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") stop(); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [dragging, stop]);

  const ctx = useMemo<DragCtx>(() => ({
    dragging,
    nativeStart: (id, e) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", SECTION_NAMES[id]);
      const sec = (e.currentTarget as HTMLElement).closest<HTMLElement>("[data-desk-section]");
      if (sec) e.dataTransfer.setDragImage(sec, 24, 20);
      // after the browser took its drag image (a DOM change inside dragstart can cancel the drag)
      setTimeout(() => setDragging(id), 0);
    },
    nativeEnd: stop,
    pointerStart: (id, e) => {
      if (e.pointerType === "mouse") return;
      ptr.current = { id, x: e.clientX, y: e.clientY, on: false };
      (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    },
    pointerMove: (e) => {
      const p = ptr.current;
      if (!p) return false;
      if (!p.on) {
        if (Math.hypot(e.clientX - p.x, e.clientY - p.y) < 8) return false;
        p.on = true;
        setDragging(p.id);
      }
      point(targetAt(e.clientX, e.clientY, lRef.current));
      edgeScroll(e.clientY);
      return true;
    },
    pointerEnd: (e, cancel) => {
      const p = ptr.current;
      if (!p) return false;
      const was = p.on;
      if (!was || cancel) { stop(); return was; }
      point(targetAt(e.clientX, e.clientY, lRef.current));
      drop(p.id);
      return true;
    },
    apply: (id, f) => {
      const cur = lRef.current, next = f(cur);
      if (next === cur) return;
      set(() => next);
      setMsg(say(next, id));
      focusGrip(id);
    },
  }), [dragging, stop, point, drop, edgeScroll, set]);

  const onDragOver = (e: DragEvent) => {
    if (!dragging) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    point(targetAt(e.clientX, e.clientY, lRef.current));
  };
  const onDrop = (e: DragEvent) => { if (!dragging) return; e.preventDefault(); drop(dragging); };

  const bar = <span aria-hidden className="pointer-events-none absolute inset-x-1 -top-[7px] z-20 h-[3px] rounded-full bg-acc shadow-[0_0_12px_rgba(236,121,107,0.8)]" data-desk-drop-bar />;
  // each section drawn once; a place with nothing to show takes no room (its drop zone appears while dragging)
  const drawn = {} as Record<Place, ReactNode[]>;
  for (const p of PLACES) drawn[p] = l.order[p].map((id) => render(id));
  const has = (p: Place) => drawn[p].some((n) => n !== null && n !== undefined && n !== false);
  const twoCols = wide && (!!dragging || ((has("left") || !!head) && has("right")));
  const list = (place: Place, extra = "") => {
    const ids = l.order[place];
    const nodes = ids.map((id, i) => {
      const node = drawn[place][i];
      if (node === null || node === undefined || node === false) return null;
      return (
        <div key={id} className={`relative min-w-0 ${dragging === id ? "opacity-40" : ""}`} data-desk-slot={i} data-desk-place-of={place}>
          {dragging && target?.place === place && target.index === i && bar}
          {node}
        </div>
      );
    });
    const end = dragging && target?.place === place && target.index >= ids.length;
    const empty = !has(place);
    if (empty && !dragging && !(place === "left" && head)) return null;
    return (
      <div className={`min-w-0 space-y-3 ${extra}`} data-desk-place={place} aria-label={PLACE_NAMES[place]} role="group">
        {place === "left" && head ? <div className="space-y-3" data-desk-head>{head}</div> : null}
        {nodes}
        {dragging && (
          <div className={`grid min-h-14 place-items-center rounded-xl border-2 border-dashed text-[11px] font-semibold transition ${end ? "border-acc bg-acc/10 text-acc" : "border-white/10 text-mut"}`} data-desk-drop-zone={place}>
            {empty ? `Drop here: ${PLACE_NAMES[place]}` : `Drop at the end of the ${PLACE_NAMES[place]}`}
          </div>
        )}
      </div>
    );
  };

  return (
    <Ctx.Provider value={ctx}>
      <div className="space-y-3" onDragOver={onDragOver} onDrop={onDrop} data-desk-places data-dragging={dragging ? "" : undefined}>
        {list("top")}
        {/* two columns from 1400 px, left then right below that */}
        <div className={`grid grid-cols-[minmax(0,1fr)] gap-3 ${twoCols ? "min-[1400px]:grid-cols-[minmax(600px,38%)_minmax(0,1fr)] min-[1400px]:items-start" : ""}`} data-desk-grid>
          {list("left")}
          {list("right")}
        </div>
        {list("bottom")}
      </div>
      <p className="sr-only" aria-live="polite" role="status" data-desk-move-status>{msg}</p>
    </Ctx.Provider>
  );
}
