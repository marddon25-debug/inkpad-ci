"use client";
// The moving pictures on INK Launcher's pages (owner 2026-12-22: "parts needs to be moving and cool"). Each one is in
// the page from the first paint as a still picture (public/ink-stills, drawn by the same code). The drawing engine
// (lib/inkpad/motion, a few KB) is loaded only when a picture is about to be seen and the page has settled, and takes
// over from the still at that same moment. It never starts for a reader who asked for less motion or to save data, nor
// on a machine with no graphics chip: there the still stays. ?motion=force starts it anyway (the browser tests).
import { useEffect, useRef } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import type { Scene } from "@/lib/inkpad/motion/goo";
import type { SceneName } from "@/lib/inkpad/motion/scenes";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { mountSwell, mountWet } from "@/lib/inkpad/motion/ui";

const loadEngine = () => Promise.all([import("@/lib/inkpad/motion/goo"), import("@/lib/inkpad/motion/scenes")]).then(([goo, scenes]) => ({ ...goo, ...scenes }));
export type InkEngine = Awaited<ReturnType<typeof loadEngine>>;
let engine: Promise<InkEngine> | null = null;
// (a load that failed, say a new release replaced the file, is asked again by the next picture)
const getEngine = () => (engine ??= loadEngine().catch((e) => { engine = null; throw e; }));

const loadSolids = () => Promise.all([import("@/lib/inkpad/motion/goo"), import("@/lib/inkpad/motion/solid")]).then(([goo, solid]) => ({ ...goo, ...solid }));
let solids: Promise<Awaited<ReturnType<typeof loadSolids>>> | null = null;
const getSolids = () => (solids ??= loadSolids().catch((e) => { solids = null; throw e; }));

const forced = () => /[?&]motion=force\b/.test(window.location.search);
const may = () => forced() || !(window.matchMedia("(prefers-reduced-motion: reduce)").matches || !!(navigator as { connection?: { saveData?: boolean } }).connection?.saveData);
/** Once the page has nothing more urgent to do. */
const settled = (run: () => void): (() => void) => {
  if (typeof window.requestIdleCallback === "function") { const id = window.requestIdleCallback(run, { timeout: 1200 }); return () => window.cancelIdleCallback(id); }
  const id = window.setTimeout(run, 200); return () => window.clearTimeout(id);
};

/** A picture by name (lib/inkpad/motion/scenes.ts). `make` plays the same engine with the page's own numbers; it is read
 *  once, so it should look its figures up through a ref. Children marked data-pin="…" ride on the picture's shapes. */
export function InkScene({ name, still, make, className, eager = false, children }: {
  name?: SceneName; still?: string; make?: (e: InkEngine) => Scene; className?: string; eager?: boolean; children?: React.ReactNode;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const making = useRef(make);
  making.current = make;
  useEffect(() => {
    const el = host.current, cv = el?.querySelector("canvas");
    if (!el || !cv) return;
    if (!may()) { el.dataset.live = "still"; return; }
    let stop: (() => void) | null = null, idle: (() => void) | null = null, dead = false;
    const start = () => void getEngine().then((e) => {
      const scene = making.current ? making.current(e) : name ? e.SCENES[name]() : null;
      if (dead || !scene) return;
      stop = e.mountGoo(cv, scene, { force: forced(), at: name ? e.STILL_AT[name] : 0, onLive: () => { el.dataset.live = "on"; }, onStill: () => { el.dataset.live = "still"; } });
    }).catch(() => { /* the still picture stays */ });
    const io = new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting)) { io.disconnect(); idle = settled(start); } }, { rootMargin: "300px" });
    io.observe(el);
    return () => { dead = true; io.disconnect(); idle?.(); stop?.(); };
  }, [name]);
  const pic = still ?? name;
  return (
    <span ref={host} aria-hidden className={clsx("lq-pic", className)} data-ink-scene={name ?? still ?? "own"}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {pic ? <img className="lq-still" src={withBase(`/ink-stills/${pic}.webp`)} alt="" decoding="async" loading={eager ? "eager" : "lazy"} draggable={false} /> : null}
      <canvas />
      {children}
    </span>
  );
}

/** One of INK Launcher's own solid icons (lib/inkpad/motion/solid.ts): its still from the first paint, then the living
 *  one, which sways and leans to the pointer while that is over the card the icon is on (the nearest data-wet), or over
 *  the icon itself. */
export function InkSolid({ name, className, eager = false }: { name: SolidName; className?: string; eager?: boolean }) {
  const host = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = host.current, cv = el?.querySelector("canvas");
    if (!el || !cv) return;
    if (!may()) { el.dataset.live = "still"; return; }
    let stop: (() => void) | null = null, idle: (() => void) | null = null, dead = false;
    const start = () => void getSolids().then((e) => {
      if (dead) return;
      stop = e.mountSolid(cv, name, e.solidSource(name), e.SOLIDS[name], el.closest<HTMLElement>("[data-wet]") ?? el, { force: forced(), at: e.SOLID_AT, onLive: () => { el.dataset.live = "on"; }, onStill: () => { el.dataset.live = "still"; } });
    }).catch(() => { /* the still stays */ });
    const io = new IntersectionObserver((seen) => { if (seen.some((x) => x.isIntersecting)) { io.disconnect(); idle = settled(start); } }, { rootMargin: "200px" });
    io.observe(el);
    return () => { dead = true; io.disconnect(); idle?.(); stop?.(); };
  }, [name]);
  return (
    <span ref={host} aria-hidden className={clsx("lq-solid", className)} data-ink-scene={name}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img className="lq-still" src={withBase(`/ink-icons/${name}.webp`)} alt="" width={448} height={448} decoding="async" loading={eager ? "eager" : "lazy"} draggable={false} />
      <canvas />
    </span>
  );
}
/** The same icon small and still, for a row or a menu. */
export function InkIcon({ name, size = 40, className }: { name: SolidName; size?: number; className?: string }) {
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={withBase(`/ink-icons/${name}-s.webp`)} alt="" aria-hidden width={size} height={size} decoding="async" draggable={false} className={clsx("shrink-0 select-none", className)} />;
}

/** The home's first picture: the mark standing in its pool, with ink rising from it. `quiet` names the element the ink
 *  keeps clear of (the headline). The mark sits low in the picture, larger on a wide screen. */
export function InkSea({ quiet }: { quiet: string }) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current, cv = el?.querySelector("canvas");
    if (!el || !cv || !may()) return;
    let stop: (() => void) | null = null, dead = false;
    const idle = settled(() => void import("@/lib/inkpad/motion/hero").then(({ mountInkHero }) => {
      if (dead) return;
      const words = document.querySelector<HTMLElement>(quiet);
      stop = mountInkHero(cv, {
        force: forced(),
        mark: () => { const w = cv.clientWidth, h = cv.clientHeight, wide = w >= 900, r = wide ? Math.min(w * 0.15, h * 0.285 + Math.max(0, h - 780) * 0.1, 270) : Math.min(w * 0.335, h * 0.225); return { x: w / 2, y: h - r * (wide ? 0.8 : 0.86), r }; },
        quiet: () => { if (!words) return null; const a = words.getBoundingClientRect(), b = cv.getBoundingClientRect(); return { x: a.left - b.left + a.width * 0.04, y: a.top - b.top, w: a.width * 0.92, h: a.height }; },
        onLive: () => { el.dataset.live = "on"; },
        onStill: () => { el.dataset.live = "still"; },
      });
    }).catch(() => { /* the still mark stays */ }));
    return () => { dead = true; idle(); stop?.(); };
  }, [quiet]);
  return (
    <div ref={host} aria-hidden className="lq-hero-pic" data-ink-sea>
      {/* a frame of the moving picture itself: it shows from the first paint, and the drawing takes over at this very moment */}
      <picture>
        <source type="image/avif" srcSet={withBase("/ink-stills/hero.avif")} />
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img className="lq-hero-still" src={withBase("/ink-stills/hero.webp")} alt="" width={1187} height={775} decoding="async" fetchPriority="high" draggable={false} />
      </picture>
      <canvas />
    </div>
  );
}

/** What the pointer does to a page's cards and buttons (lib/inkpad/motion/ui.ts): once, for every INK page. */
export function InkTouch() {
  useEffect(() => { const root = document.querySelector<HTMLElement>(".ink-shell"); return root ? mountWet(root) : undefined; }, []);
  return null;
}

/** A headline whose letters fall in like drops and stretch as the pointer passes. Lines break only on phones; a word
 *  between tildes is the wet one. The words are plain text for a reader and for search. */
export function InkWords({ id, lines, className }: { id: string; lines: readonly string[]; className?: string }) {
  const h = useRef<HTMLHeadingElement>(null);
  useEffect(() => (h.current ? mountSwell(h.current) : undefined), []);
  let n = 0;
  return (
    <h1 ref={h} id={id} className={clsx("lq-h1", className)}>
      <span className="sr-only">{lines.join(" ").replace(/~/g, "")}</span>
      <span aria-hidden>
        {lines.map((line, l) => (
          <span key={line}>
            {l > 0 ? <><br />{" "}</> : null}
            {line.split(" ").map((word, w) => {
              const wet = word.startsWith("~");
              return <span key={`${word}${w}`}>{w > 0 ? " " : null}<span className="lq-letters">{[...word.replace(/~/g, "")].map((c, i) => <i key={i} data-l className={wet ? "lq-wet" : undefined} style={{ "--i": n++ } as React.CSSProperties}>{c}</i>)}</span></span>;
            })}
          </span>
        ))}
      </span>
    </h1>
  );
}
