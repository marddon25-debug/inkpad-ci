"use client";
// Renders its children only once their spot is near the viewport (600 px ahead by default), so a below-the-fold
// panel's code AND its data requests wait until the visitor scrolls towards it. On the token page these panels were
// loaded and fetching on every visit (2026-11-11: 1.0-1.2 MB of JS and 40-110 requests before the price showed on a
// throttled phone). Without IntersectionObserver (old browsers, some bots) the children render at once, as before.
import { useEffect, useRef, useState, type ReactNode } from "react";

export function WhenVisible({ children, minHeight = 120, rootMargin = "600px" }: { children: ReactNode; minHeight?: number; rootMargin?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (shown) return;
    if (typeof IntersectionObserver === "undefined") { setShown(true); return; }
    const el = ref.current;
    if (!el) return;
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { setShown(true); io.disconnect(); } }, { rootMargin });
    io.observe(el);
    return () => io.disconnect();
  }, [shown, rootMargin]);
  if (shown) return <>{children}</>;
  return <div ref={ref} style={{ minHeight }} aria-hidden />;
}
