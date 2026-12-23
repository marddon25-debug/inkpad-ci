// Movements that never end rest while nobody can see them. Most of them run beside the page's work, but the ink that runs
// through a heading is painted anew all the time, and a phone's processor would stay awake for headings far down the page.
// They are heard by the event every movement of a stylesheet sends as it starts, so parts of a page that come later are known
// as well. No imports. Tested in scripts/inkpad-motion.test.mjs.

/** The endless ones of the site's own stylesheets. (What the bridge and the wallet window move is on screen for moments
 *  only.) */
export const ENDLESS: ReadonlySet<string> = new Set(["lq-run", "lq-bead", "lq-bob", "lq-ride", "lq-swing", "lq-ping", "lq-rush", "lq-ring", "ink-marquee"]);

/** Those that are painted, not moved (letters with ink running through them): one wave, and then a rest of so long. The
 *  terminal is open for hours beside other work: there it is four times as long. */
export const WAVES: ReadonlySet<string> = new Set(["lq-run"]), CALM_MS = 9_000;
export const calmOn = (page: string | null): number => (page === "terminal" ? 4 : 1) * CALM_MS;
/** The first of them waits until the page has come and so long has passed, or this many times as long when it never says so
 *  (one picture that does not arrive holds "load" back for good). `data-ink-awake` on the page's root lets them run. */
export const AWAKE_MS = 1_200, AT_LAST = 5;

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
    calm.set(el, setTimeout(() => { calm.delete(el); if (seen.has(el)) el.removeAttribute("data-rest"); }, calmOn(root.getAttribute("data-page"))));
  };
  const start = (e: AnimationEvent) => { if (ENDLESS.has(e.animationName) && e.target instanceof Element) io.observe(e.target); };
  const doc = root.ownerDocument, late: ReturnType<typeof setTimeout>[] = [];
  const awake = () => doc.documentElement.setAttribute("data-ink-awake", ""), soon = () => { late.push(setTimeout(awake, AWAKE_MS)); };
  if (doc.readyState === "complete") soon(); else { doc.defaultView?.addEventListener("load", soon, { once: true }); late.push(setTimeout(awake, AT_LAST * AWAKE_MS)); }
  root.addEventListener("animationstart", start);
  root.addEventListener("animationiteration", wave);
  // (those that began before this was here)
  for (const a of root.getAnimations?.({ subtree: true }) ?? []) { const el = (a.effect as KeyframeEffect | null)?.target; if (el && ENDLESS.has((a as CSSAnimation).animationName)) io.observe(el); }
  return () => { root.removeEventListener("animationstart", start); root.removeEventListener("animationiteration", wave); doc.defaultView?.removeEventListener("load", soon); for (const t of [...late, ...calm.values()]) clearTimeout(t); calm.clear(); io.disconnect(); };
}
