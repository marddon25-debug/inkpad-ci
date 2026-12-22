// How everything on INK answers a finger. What is pressed gives under it at once and springs back when it is let go; a link
// that was pressed breathes until its page is there. Played as the browser's own animations of `scale` and `opacity`, which
// run beside the page's work: a press is seen even while the next page is being put together. They sit on top of an
// element's own transform (a card that leans to the pointer) and leave nothing behind. No imports.

const PRESSED = 'a[href],button,summary,[role="button"],[role="tab"],[role="switch"],label[class*="cursor-pointer"]';
/** A quick tap is over in 40 ms: what it pressed stays down long enough to be seen. */
const SEEN_MS = 110;
/** Cards and rows wait a moment, so that a finger that only came to scroll moves nothing. */
const SCROLL_MS = 60;

/** The give of a box this large: a pill flattens like a drop, a round button shrinks, a card gives a few pixels. */
export function give(w: number, h: number): string {
  if (h > 72) return (1 - Math.min(0.04, 6 / Math.max(w, h, 1))).toFixed(3);
  if (w <= 64) return "0.9";
  return `${(1 + Math.min(0.02, 3 / w)).toFixed(3)} ${(1 - Math.min(0.09, 4 / Math.max(h, 1))).toFixed(3)}`;
}

export function mountPress(root: Document | HTMLElement = document): () => void {
  const calm = window.matchMedia("(prefers-reduced-motion: reduce)");
  let now: { el: HTMLElement; a: Animation; at: number; fade: boolean } | null = null;
  const up = (seen: boolean) => {
    if (!now) return;
    const { el, a, at, fade } = now; now = null;
    window.setTimeout(() => {
      if (!el.isConnected) { a.cancel(); return; }
      const c = getComputedStyle(el), from = fade ? c.opacity : c.scale;
      a.cancel();
      if (fade) el.animate([{ opacity: from }, {}], { duration: 200, easing: "ease-out" });
      else if (from !== "none") el.animate([{ scale: from }, { scale: "0.994 1.022", offset: 0.4 }, { scale: "1" }], { duration: 380, easing: "cubic-bezier(0.25, 0.8, 0.35, 1)" });
    }, seen ? Math.max(0, SEEN_MS - (performance.now() - at)) : 0);
  };
  const down = (e: Event) => {
    const p = e as PointerEvent, el = (p.target as Element | null)?.closest?.<HTMLElement>(PRESSED);
    up(false);
    if (p.button > 0 || p.isPrimary === false || !el?.animate || el.matches(':disabled,[aria-disabled="true"],.ink-tab')) return; // (the bottom bar has its own answer)
    const r = el.getBoundingClientRect(), fade = calm.matches || getComputedStyle(el).display === "inline";
    const a = el.animate(fade ? { opacity: 0.6 } : { scale: give(r.width, r.height) }, { duration: 80, delay: p.pointerType === "touch" && r.height > 72 ? SCROLL_MS : 0, easing: "ease-out", fill: "forwards" });
    now = { el, a, at: performance.now(), fade };
  };
  const end = () => up(true), off = () => up(false), none = () => { /* iOS: without a listener here :active never shows */ };
  root.addEventListener("pointerdown", down, { passive: true });
  root.addEventListener("touchstart", none, { passive: true });
  window.addEventListener("pointerup", end, { passive: true });
  window.addEventListener("pointercancel", off, { passive: true });
  window.addEventListener("blur", off);
  return () => {
    off();
    root.removeEventListener("pointerdown", down); root.removeEventListener("touchstart", none);
    window.removeEventListener("pointerup", end); window.removeEventListener("pointercancel", off); window.removeEventListener("blur", off);
  };
}

/** A pressed link breathes until its page is there; one whose page is there at once shows nothing of it. */
export function breathe(el: HTMLElement): () => void {
  const a = el.animate?.([{ opacity: 1 }, { opacity: 0.5 }], { duration: 600, delay: 200, iterations: Infinity, direction: "alternate", easing: "ease-in-out" });
  return () => a?.cancel();
}
