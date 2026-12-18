"use client";
// The medallions' motion, kept to two tiny pieces so no logo needs client code of its own:
//
//  <MedalMotion />  mounted once (site layout). ONE delegated pointer listener: the nearest
//                   [data-tilt] host (or openable .card-link card, which leans toward the pointer
//                   and catches a glare there) under the pointer gets `--px` / `--py` (-0.5..0.5, where the
//                   pointer is across it) and [data-tilting]; CSS turns those into a perspective
//                   tilt and a moving specular band on every .medal--tilt inside it. Writes are
//                   batched to one per frame, the host's rect is read once per hover (and again
//                   after a scroll), and nothing runs with prefers-reduced-motion. A tap tilts
//                   toward the tap point and springs back.
//  useAmbient(ref)  for a container with looping motion (the hub wall's wave, live glows): sets
//                   [data-inview] only while it is on screen, the tab is visible and motion is
//                   allowed. The CSS loops run only under [data-ambient][data-inview], so they
//                   are paused off-screen and in a hidden tab, and never start for reduced motion.
//  useMagnetic(ref) per-element magnets for a logo grid (the hub's wall, the Launch flow's network
//                   step, the /chains directory): each [data-magnet] cell near the pointer tilts,
//                   rises and leans toward it with a distance falloff, on its own spring. See below.
import { useEffect, type RefObject } from "react";

/** What MedalMotion treats as a tilt host. */
const TILT_HOST = "[data-tilt], .card-link";

const REDUCE = "(prefers-reduced-motion: reduce)";
const clamp = (v: number) => (v < -0.5 ? -0.5 : v > 0.5 ? 0.5 : v);

export function MedalMotion() {
  useEffect(() => {
    const reduce = window.matchMedia(REDUCE);
    let host: HTMLElement | null = null;
    let rect: DOMRect | null = null;
    let px = 0, py = 0, raf = 0;
    let springBack: ReturnType<typeof setTimeout> | undefined;

    const write = () => {
      raf = 0;
      if (!host) return;
      host.style.setProperty("--px", px.toFixed(3));
      host.style.setProperty("--py", py.toFixed(3));
    };
    const release = () => {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      if (host) {
        host.removeAttribute("data-tilting");
        host.style.removeProperty("--px");
        host.style.removeProperty("--py");
      }
      host = null; rect = null;
    };
    const track = (e: PointerEvent) => {
      if (reduce.matches) return;
      const el = (e.target instanceof Element ? e.target.closest(TILT_HOST) : null) as HTMLElement | null;
      if (el !== host) {
        release();
        if (!el) return;
        host = el;
        host.setAttribute("data-tilting", "");
      }
      if (!host) return;
      if (!rect) rect = host.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      px = clamp((e.clientX - rect.left) / rect.width - 0.5);
      py = clamp((e.clientY - rect.top) / rect.height - 0.5);
      if (!raf) raf = requestAnimationFrame(write);
    };
    const onMove = (e: PointerEvent) => { if (e.pointerType !== "touch") track(e); };
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      clearTimeout(springBack);
      track(e);
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      clearTimeout(springBack);
      springBack = setTimeout(release, 220);
    };
    const onOut = (e: PointerEvent) => {
      if (e.pointerType === "touch" || !host) return;
      const to = e.relatedTarget;
      if (!(to instanceof Node) || !host.contains(to)) release();
    };
    const onScroll = () => { rect = null; };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerdown", onDown, { passive: true });
    document.addEventListener("pointerup", onUp, { passive: true });
    document.addEventListener("pointercancel", onUp, { passive: true });
    document.addEventListener("pointerout", onOut, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      release();
      clearTimeout(springBack);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      document.removeEventListener("pointerout", onOut);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onScroll);
    };
  }, []);
  return null;
}

/** Gate a container's looping motion on "on screen, tab visible, motion allowed" (see above).
 *  The container also needs the `data-ambient` attribute. */
export function useAmbient(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduce = window.matchMedia(REDUCE);
    let visible = false;
    const sync = () => {
      const on = visible && !document.hidden && !reduce.matches;
      if (on) el.setAttribute("data-inview", "");
      else el.removeAttribute("data-inview");
    };
    const io = typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => { visible = entries.some((x) => x.isIntersecting); sync(); }, { rootMargin: "64px" })
      : null;
    if (io) io.observe(el); else { visible = true; sync(); }
    document.addEventListener("visibilitychange", sync);
    reduce.addEventListener?.("change", sync);
    return () => {
      io?.disconnect();
      document.removeEventListener("visibilitychange", sync);
      reduce.removeEventListener?.("change", sync);
      el.removeAttribute("data-inview");
    };
  }, [ref]);
}

/**
 * MAGNETS: every `[data-magnet]` cell inside `ref` moves on its own as the pointer approaches.
 *
 * Per cell, from its distance d to the pointer: a falloff f = smoothstep(1 - d / radius), so cells
 * beyond `radius` stay calm and the nearest moves most. The target is a lean toward the pointer
 * (translate, capped), a tilt that turns the face toward it, and a rise (lift + slight scale).
 * Each of the five channels runs on its own critically-softened spring, integrated once per
 * animation frame, so cells arrive and settle at their own pace instead of moving as one plane.
 *
 * Cheap by construction: the cell is only MEASURED (one getBoundingClientRect per cell, again only
 * after a scroll or resize) and its first child (`.magnet-body`) is the only thing written, and
 * only `transform`. The frame loop runs only while something is still moving and stops at rest;
 * the pointer listener does nothing while the grid is off screen or the tab is hidden; nothing at
 * all runs with prefers-reduced-motion. On touch, the tapped cell (and its neighbours, by the same
 * falloff) react and spring back after the finger lifts.
 */
export function useMagnetic(ref: RefObject<HTMLElement | null>, opts: { radius?: number; tilt?: number; rise?: number; lean?: number; scale?: number } = {}) {
  const { radius = 170, tilt = 24, rise = 7, lean = 7, scale = 0.12 } = opts;
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const reduce = window.matchMedia(REDUCE);
    type Cell = { el: HTMLElement; body: HTMLElement; cx: number; cy: number; x: Float32Array; v: Float32Array; t: Float32Array; near: boolean; moving: boolean; css: string };
    // channels: 0 rotateX, 1 rotateY, 2 translateX, 3 translateY, 4 lift (0..1)
    const cells = new Map<HTMLElement, Cell>();
    let measured = false, visible = false, raf = 0, last = 0, releaseT: ReturnType<typeof setTimeout> | undefined;
    let px = -1e5, py = -1e5;

    const collect = () => {
      const seen = new Set<HTMLElement>();
      for (const el of root.querySelectorAll<HTMLElement>("[data-magnet]")) {
        seen.add(el);
        if (cells.has(el)) continue;
        const body = (el.firstElementChild as HTMLElement | null) ?? el;
        cells.set(el, { el, body, cx: 0, cy: 0, x: new Float32Array(5), v: new Float32Array(5), t: new Float32Array(5), near: false, moving: false, css: "" });
      }
      for (const [el, c] of cells) if (!seen.has(el)) { c.body.style.transform = ""; cells.delete(el); }
    };
    const measure = () => {
      collect();
      for (const c of cells.values()) {
        const r = c.el.getBoundingClientRect();
        c.cx = r.left + r.width / 2;
        c.cy = r.top + r.height / 2;
      }
      measured = true;
    };
    const aim = () => {
      if (!measured) measure();
      let wake = false;
      for (const c of cells.values()) {
        const dx = px - c.cx, dy = py - c.cy;
        const d = Math.hypot(dx, dy);
        let f = d < radius ? 1 - d / radius : 0;
        f = f * f * (3 - 2 * f);
        const nx = Math.max(-1, Math.min(1, dx / (radius * 0.45)));
        const ny = Math.max(-1, Math.min(1, dy / (radius * 0.45)));
        c.t[0] = -ny * tilt * f;
        c.t[1] = nx * tilt * f;
        c.t[2] = nx * lean * f;
        c.t[3] = ny * lean * f;
        c.t[4] = f;
        const near = f > 0.42;
        if (near !== c.near) { c.near = near; if (near) c.el.setAttribute("data-near", ""); else c.el.removeAttribute("data-near"); }
        // a calm cell at rest with a calm target needs no frame at all
        if (c.moving || f > 0 || c.x[4] !== 0) { c.moving = true; wake = true; }
      }
      if (wake && !raf) { last = 0; root.setAttribute("data-magnet-live", ""); raf = requestAnimationFrame(step); }
    };
    const K = 210, C = 19; // spring stiffness / damping (slightly under critical: a soft settle)
    const step = (now: number) => {
      raf = 0;
      const dt = last ? Math.min(0.034, (now - last) / 1000) : 1 / 60;
      last = now;
      let any = false;
      for (const c of cells.values()) {
        if (!c.moving) continue;
        let still = true;
        for (let i = 0; i < 5; i++) {
          const a = K * (c.t[i] - c.x[i]) - C * c.v[i];
          c.v[i] += a * dt;
          c.x[i] += c.v[i] * dt;
          const eps = i === 4 ? 0.002 : 0.02;
          if (Math.abs(c.t[i] - c.x[i]) > eps || Math.abs(c.v[i]) > eps) still = false;
        }
        if (still) {
          for (let i = 0; i < 5; i++) { c.x[i] = c.t[i]; c.v[i] = 0; }
          c.moving = false;
        } else any = true;
        const [rx, ry, tx, ty, z] = c.x;
        const css = z < 0.001 && Math.abs(rx) < 0.01 && Math.abs(ry) < 0.01
          ? ""
          : `perspective(320px) translate3d(${tx.toFixed(2)}px, ${(ty - rise * z).toFixed(2)}px, 0) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg) scale(${(1 + scale * z).toFixed(4)})`;
        if (css !== c.css) { c.css = css; c.body.style.transform = css; }
      }
      if (any) raf = requestAnimationFrame(step);
      else root.removeAttribute("data-magnet-live");
    };
    const release = () => { px = -1e5; py = -1e5; aim(); };

    const onMove = (e: PointerEvent) => {
      if (!visible || reduce.matches || e.pointerType === "touch") return;
      px = e.clientX; py = e.clientY;
      aim();
    };
    const onDown = (e: PointerEvent) => {
      if (!visible || reduce.matches || e.pointerType !== "touch") return;
      if (!(e.target instanceof Node) || !root.contains(e.target)) return;
      clearTimeout(releaseT);
      measured = false;
      px = e.clientX; py = e.clientY;
      aim();
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerType !== "touch") return;
      clearTimeout(releaseT);
      releaseT = setTimeout(release, 380);
    };
    const onLeave = (e: PointerEvent) => { if (!e.relatedTarget && e.pointerType !== "touch") release(); };
    const onScroll = () => { measured = false; if (px > -1e4) aim(); };
    const onResize = () => { measured = false; };

    const io = typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          visible = entries.some((x) => x.isIntersecting);
          if (!visible) release();
          else measured = false;
        }, { rootMargin: "120px" })
      : null;
    if (io) io.observe(root); else visible = true;
    const onVis = () => { if (document.hidden) release(); };

    document.addEventListener("pointermove", onMove, { passive: true });
    document.addEventListener("pointerdown", onDown, { passive: true });
    document.addEventListener("pointerup", onUp, { passive: true });
    document.addEventListener("pointercancel", onUp, { passive: true });
    document.documentElement.addEventListener("pointerleave", onLeave, { passive: true });
    window.addEventListener("scroll", onScroll, { passive: true, capture: true });
    window.addEventListener("resize", onResize, { passive: true });
    document.addEventListener("visibilitychange", onVis);
    const onReduce = () => { if (reduce.matches) release(); };
    reduce.addEventListener?.("change", onReduce);
    return () => {
      io?.disconnect();
      clearTimeout(releaseT);
      if (raf) cancelAnimationFrame(raf);
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("scroll", onScroll, { capture: true });
      window.removeEventListener("resize", onResize);
      document.removeEventListener("visibilitychange", onVis);
      reduce.removeEventListener?.("change", onReduce);
      root.removeAttribute("data-magnet-live");
      for (const c of cells.values()) { c.body.style.transform = ""; c.el.removeAttribute("data-near"); }
    };
  }, [ref, radius, tilt, rise, lean, scale]);
}
