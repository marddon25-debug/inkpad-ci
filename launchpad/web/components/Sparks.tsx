"use client";
import { useEffect, useRef } from "react";

// Signature 0xvault.fun motif: a faint field of embers drifting upward, tinted with the
// active chain's accent (reads --acc-rgb, so it recolors per chain). Subtle + cheap;
// stays in sync with the OS reduced-motion setting live.
export function Sparks() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const mq = window.matchMedia?.("(prefers-reduced-motion: reduce)");

    let w = 0, h = 0, raf = 0, resizeRaf = 0, last = 0, frame = 0;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // resolution-independent density, lighter on HiDPI where the glow costs most
    const N = Math.min(36, Math.max(8, Math.round((window.innerWidth * window.innerHeight) / 60000 / dpr)));
    type P = { x: number; y: number; r: number; v: number; a: number; tw: number };
    let ps: P[] = [];

    const accent = () => getComputedStyle(document.documentElement).getPropertyValue("--acc-rgb").trim() || "59 130 246";
    let rgb = accent();

    // The glow used to be a per-particle ctx.shadowBlur, which is the single most
    // expensive 2D op there is - N blurred fills every frame. Bake it into one sprite
    // instead and just blit that; identical look, a fraction of the cost.
    const SPRITE = 48;
    let sprite: HTMLCanvasElement | null = null;
    const makeSprite = () => {
      const px = Math.ceil(SPRITE * dpr);
      const s = document.createElement("canvas");
      s.width = px;
      s.height = px;
      const c = s.getContext("2d");
      if (!c) return;
      const grd = c.createRadialGradient(px / 2, px / 2, 0, px / 2, px / 2, px / 2);
      grd.addColorStop(0, `rgb(${rgb} / 1)`);
      grd.addColorStop(0.18, `rgb(${rgb} / 0.85)`);
      grd.addColorStop(0.45, `rgb(${rgb} / 0.22)`);
      grd.addColorStop(1, `rgb(${rgb} / 0)`);
      c.fillStyle = grd;
      c.fillRect(0, 0, px, px);
      sprite = s;
    };

    const reset = (p: P, seed = false) => {
      p.x = Math.random() * w;
      p.y = seed ? Math.random() * h : h + 10;
      p.r = 0.6 + Math.random() * 1.8;
      p.v = 0.15 + Math.random() * 0.5;
      p.a = 0.15 + Math.random() * 0.4;
      p.tw = Math.random() * Math.PI * 2;
    };

    const resize = () => {
      const nw = canvas.clientWidth, nh = canvas.clientHeight;
      if (nw === w && nh === h) return; // skip no-op resizes (mobile address-bar/keyboard)
      const first = ps.length === 0;
      w = nw; h = nh;
      canvas.width = w * dpr;
      canvas.height = h * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (first) {
        ps = Array.from({ length: N }, () => {
          const p = { x: 0, y: 0, r: 0, v: 0, a: 0, tw: 0 };
          reset(p, true);
          return p;
        });
      } else {
        // keep the existing field on a resize - re-seeding restarted the whole drift
        for (const p of ps) if (p.x > w) p.x = Math.random() * w;
      }
    };

    const paint = (dt: number) => {
      ctx.clearRect(0, 0, w, h);
      if (!sprite) makeSprite();
      if (!sprite) return;
      for (const p of ps) {
        p.y -= p.v * dt;
        p.tw += 0.01 * dt;
        p.x += Math.sin(p.tw) * 0.25 * dt;
        if (p.y < -10) reset(p);
        const d = p.r * 7; // ember + its baked glow
        ctx.globalAlpha = p.a * (0.6 + 0.4 * Math.sin(p.tw * 3));
        ctx.drawImage(sprite, p.x - d / 2, p.y - d / 2, d, d);
      }
      ctx.globalAlpha = 1;
    };

    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      const gap = now - last;
      if (gap < 32) return; // ambient decoration - 30fps is plenty, and half the work
      last = now;
      if ((frame++ & 31) === 0) {
        const a = accent(); // refresh accent on chain switch
        if (a !== rgb) {
          rgb = a;
          makeSprite();
        }
      }
      paint(Math.min(4, gap / 16.67)); // time-based, so the drift speed is frame-rate independent
    };

    const onResize = () => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => {
        resize();
        if (mq?.matches) paint(0); // static field: repaint it at the new size
      });
    };
    const start = () => {
      if (raf) return;
      resize();
      // Reduced motion: draw the field once and leave it. A blank backdrop loses the
      // motif; a still one keeps it without animating anything.
      if (mq?.matches) {
        paint(0);
        return;
      }
      last = performance.now();
      raf = requestAnimationFrame(draw);
    };
    const stop = () => {
      cancelAnimationFrame(raf);
      raf = 0;
      ctx.clearRect(0, 0, w, h);
    };
    const onMotion = () => {
      stop();
      start();
    };

    start();
    window.addEventListener("resize", onResize);
    mq?.addEventListener?.("change", onMotion);
    return () => {
      stop();
      cancelAnimationFrame(resizeRaf);
      window.removeEventListener("resize", onResize);
      mq?.removeEventListener?.("change", onMotion);
    };
  }, []);

  return <canvas ref={ref} className="pointer-events-none fixed inset-0 -z-[1] h-full w-full" aria-hidden="true" />;
}
