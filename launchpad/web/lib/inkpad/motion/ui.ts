// What the pointer does to the page around the pictures: cards lean toward it and light up along the edge, a glass
// button fills with ink from the side it is entered, headline letters swell as it passes. One listener for a whole
// page, so rows and cards that arrive later need no wiring. Mouse only, and off for a reader who asked for less motion.
const calm = () => typeof matchMedia !== "function" || !matchMedia("(hover: hover) and (pointer: fine)").matches || matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Cards marked data-wet (value: how many degrees they lean) and buttons marked data-fill. */
export function mountWet(root: HTMLElement): () => void {
  if (calm()) return () => {};
  let on: HTMLElement | null = null;
  const off = () => { if (on) { on.style.setProperty("--lit", "0"); on.style.setProperty("--rx", "0deg"); on.style.setProperty("--ry", "0deg"); on = null; } };
  const move = (e: PointerEvent) => {
    const t = e.target as Element | null, el = (t?.closest?.("[data-wet]") as HTMLElement | null) ?? null;
    if (el !== on) off();
    if (!el) return;
    on = el;
    const r = el.getBoundingClientRect(), x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height, lean = Number(el.dataset.wet || 5);
    el.style.setProperty("--mx", `${(x * 100).toFixed(1)}%`); el.style.setProperty("--my", `${(y * 100).toFixed(1)}%`); el.style.setProperty("--lit", "1");
    el.style.setProperty("--rx", `${((0.5 - y) * lean).toFixed(2)}deg`); el.style.setProperty("--ry", `${((x - 0.5) * lean).toFixed(2)}deg`);
  };
  const enter = (e: PointerEvent) => {
    const b = (e.target as Element | null)?.closest?.("[data-fill]") as HTMLElement | null;
    if (!b || b.contains(e.relatedTarget as Node | null)) return;
    const r = b.getBoundingClientRect(); b.style.setProperty("--mx", `${e.clientX - r.left}px`); b.style.setProperty("--my", `${e.clientY - r.top}px`);
  };
  root.addEventListener("pointermove", move, { passive: true });
  root.addEventListener("pointerover", enter, { passive: true });
  root.addEventListener("pointerout", enter, { passive: true });
  root.addEventListener("pointerleave", off);
  return () => { off(); root.removeEventListener("pointermove", move); root.removeEventListener("pointerover", enter); root.removeEventListener("pointerout", enter); root.removeEventListener("pointerleave", off); };
}

/** The headline's letters stretch upward like wet ink when the pointer comes near (transform only: the words never
 *  move on the line, and nothing is laid out again). */
export function mountSwell(h: HTMLElement): () => void {
  if (calm()) return () => {};
  const letters = [...h.querySelectorAll<HTMLElement>("i[data-l]")];
  if (!letters.length) return () => {};
  let mid: { x: number; y: number }[] = [], raf = 0, px = -9999, py = -9999;
  const now = letters.map(() => 0);
  const measure = () => { const a = h.getBoundingClientRect(); mid = letters.map((l) => ({ x: l.offsetLeft + l.offsetWidth / 2 + ((l.offsetParent as HTMLElement | null)?.getBoundingClientRect().left ?? a.left) - a.left, y: l.offsetTop + l.offsetHeight / 2 + ((l.offsetParent as HTMLElement | null)?.getBoundingClientRect().top ?? a.top) - a.top })); };
  const tick = () => {
    raf = 0;
    if (!mid.length) measure(); // (the window has changed its size since the pointer moved)
    let busy = false;
    const size = h.getBoundingClientRect().height || 100;
    letters.forEach((l, i) => {
      const d = Math.hypot(mid[i].x - px, (mid[i].y - py) * 0.8) / (size * 1.25), goal = Math.exp(-d * d * 3.2);
      now[i] += (goal - now[i]) * 0.16;
      if (Math.abs(goal - now[i]) > 0.002) busy = true;
      l.style.transform = now[i] > 0.003 ? `translateY(${(-now[i] * 0.075).toFixed(3)}em) scale(${(1 + now[i] * 0.05).toFixed(3)},${(1 + now[i] * 0.24).toFixed(3)})` : "";
    });
    if (busy) raf = requestAnimationFrame(tick);
  };
  const move = (e: PointerEvent) => { if (!mid.length) measure(); const a = h.getBoundingClientRect(); px = e.clientX - a.left; py = e.clientY - a.top; if (Math.abs(py) < a.height * 3 && !raf) raf = requestAnimationFrame(tick); };
  const size = () => { mid = []; };
  // the entrance animation owns the letters until it has run
  const ready = setTimeout(() => { letters.forEach((l) => { l.style.animation = "none"; }); window.addEventListener("pointermove", move, { passive: true }); }, 1900);
  window.addEventListener("resize", size);
  return () => { clearTimeout(ready); cancelAnimationFrame(raf); window.removeEventListener("pointermove", move); window.removeEventListener("resize", size); };
}
