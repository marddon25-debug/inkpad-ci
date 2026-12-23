// Movements that never end rest while nobody can see them. Most of them run beside the page's work, but the ink that runs
// through a heading is painted anew all the time, and a phone's processor would stay awake for headings far down the page.
// They are heard by the event every movement of a stylesheet sends as it starts, so parts of a page that come later are known
// as well. No imports. Tested in scripts/inkpad-motion.test.mjs.

/** The endless ones of the site's own stylesheets. (What the bridge and the wallet window move is on screen for moments
 *  only.) */
export const ENDLESS: ReadonlySet<string> = new Set(["lq-run", "lq-bead", "lq-bob", "lq-ride", "lq-swing", "lq-ping", "lq-rush", "lq-ring", "ink-marquee"]);

/** Those that are painted, not moved (letters with ink running through them): one wave, and then a rest of so long. */
export const WAVES: ReadonlySet<string> = new Set(["lq-run"]), CALM_MS = 9_000;

export function mountRest(root: HTMLElement): () => void {
  if (typeof IntersectionObserver !== "function") return () => {};
  const seen = new WeakSet<Element>(), calm = new Map<Element, ReturnType<typeof setTimeout>>();
  const io = new IntersectionObserver((all) => {
    for (const { target, isIntersecting } of all) {
      if (isIntersecting) { seen.add(target); if (!calm.has(target)) target.removeAttribute("data-rest"); continue; }
      seen.delete(target);
      if (target.isConnected) target.setAttribute("data-rest", ""); else io.unobserve(target);
    }
  }, { rootMargin: "120px" });
  const wave = (e: AnimationEvent) => {
    const el = e.target;
    if (!WAVES.has(e.animationName) || !(el instanceof Element) || calm.has(el)) return;
    el.setAttribute("data-rest", "");
    calm.set(el, setTimeout(() => { calm.delete(el); if (seen.has(el)) el.removeAttribute("data-rest"); }, CALM_MS));
  };
  const start = (e: AnimationEvent) => { if (ENDLESS.has(e.animationName) && e.target instanceof Element) io.observe(e.target); };
  root.addEventListener("animationstart", start);
  root.addEventListener("animationiteration", wave);
  // (those that began before this was here)
  for (const a of root.getAnimations?.({ subtree: true }) ?? []) { const el = (a.effect as KeyframeEffect | null)?.target; if (el && ENDLESS.has((a as CSSAnimation).animationName)) io.observe(el); }
  return () => { root.removeEventListener("animationstart", start); root.removeEventListener("animationiteration", wave); for (const t of calm.values()) clearTimeout(t); calm.clear(); io.disconnect(); };
}
