// Movements that never end rest while nobody can see them. Most of them run beside the page's work, but the ink that runs
// through a heading is painted anew all the time, and a phone's processor would stay awake for headings far down the page.
// They are heard by the event every movement of a stylesheet sends as it starts, so parts of a page that come later are known
// as well. No imports. Tested in scripts/inkpad-motion.test.mjs.

/** The endless ones of the site's own stylesheets. (The background's drift is always in view, and what the bridge and the
 *  wallet window move is on screen for moments only.) */
export const ENDLESS: ReadonlySet<string> = new Set(["lq-run", "lq-bead", "lq-bob", "lq-ride", "lq-swing", "lq-ping", "lq-rush", "lq-ring", "ink-marquee", "inkLiveRing"]);

export function mountRest(root: HTMLElement): () => void {
  if (typeof IntersectionObserver !== "function") return () => {};
  const io = new IntersectionObserver((seen) => {
    for (const { target, isIntersecting } of seen) {
      if (isIntersecting) target.removeAttribute("data-rest"); else if (target.isConnected) target.setAttribute("data-rest", ""); else io.unobserve(target);
    }
  }, { rootMargin: "120px" });
  const start = (e: AnimationEvent) => { if (ENDLESS.has(e.animationName) && e.target instanceof Element) io.observe(e.target); };
  root.addEventListener("animationstart", start);
  // (those that began before this was here)
  for (const a of root.getAnimations?.({ subtree: true }) ?? []) { const el = (a.effect as KeyframeEffect | null)?.target; if (el && ENDLESS.has((a as CSSAnimation).animationName)) io.observe(el); }
  return () => { root.removeEventListener("animationstart", start); io.disconnect(); };
}
