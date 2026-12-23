// What every window over the page needs while it is open: the page behind it stands still, Tab stays inside, Escape and a
// phone's back gesture close it, it can be pulled down by its top, and the focus goes back to where it was.
// Used by the wallet window (InkWalletSheet) and the trade box on phones (InkTradeDock). No imports.

type Watcher = { onclose: (() => void) | null; oncancel: ((e: Event) => void) | null; destroy(): void };
const open: HTMLElement[] = []; // the last one is on top: it alone answers the keyboard
let was = ""; // how the page scrolled before the first of them
const PANEL = ".popover-panel"; // a list or a few settings, open inside a window
const STOPS = "a[href], button:not(:disabled), input:not(:disabled), summary", FOLDED = "details:not([open]) > :not(summary)"; // (what a closed fold holds has a place on the page, and Tab passes it by)

export function holdWindow(el: HTMLElement, close: () => void): () => void {
  const before = document.activeElement as HTMLElement | null;
  if (!open.length) was = document.body.style.overflow;
  open.push(el);
  el.focus({ preventScroll: true });
  document.body.style.overflow = "hidden";
  const key = (e: KeyboardEvent) => {
    if (open[open.length - 1] !== el) return;
    if (e.key === "Escape") { if (el.querySelector(PANEL)) e.preventDefault(); else close(); return; } // (a small panel open in it goes first, by its own hand; the browser's watcher below then stays out of it)
    if (e.key !== "Tab") return;
    const all = [...el.querySelectorAll<HTMLElement>(STOPS)].filter((x) => x.offsetParent !== null && !x.closest(FOLDED));
    if (!all.length) return;
    const first = all[0], last = all[all.length - 1], at = document.activeElement;
    if (!el.contains(at) || at === el || at === (e.shiftKey ? first : last)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  };
  document.addEventListener("keydown", key);
  // Chrome on a phone: its back gesture closes the window instead of leaving the page
  let watcher: Watcher | null = null;
  try {
    const W = (window as unknown as { CloseWatcher?: new () => Watcher }).CloseWatcher;
    if (W) {
      watcher = new W(); watcher.onclose = close;
      watcher.oncancel = (e) => { const p = el.querySelector(PANEL); if (p) { e.preventDefault(); p.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); } };
    }
  } catch { /* its own button still closes it */ }
  return () => {
    open.splice(open.indexOf(el), 1);
    if (watcher) { watcher.onclose = watcher.oncancel = null; watcher.destroy(); }
    document.removeEventListener("keydown", key);
    if (!open.length) document.body.style.overflow = was;
    if (before?.isConnected) before.focus({ preventScroll: true });
  };
}

/** A list that opens under its row, in the page: how tall it may be, so that it ends above `foot` (a phone's bar, or the
 *  window's own edge), and how far the page has to move up where there is too little room for it. */
export function listRoom(under: number, foot: number): { tall: number; up: number } {
  const room = Math.round(foot - under - 14);
  return { tall: Math.max(264, Math.min(352, room)), up: Math.max(0, 264 - room) };
}

/** Pulled down by `grip`, `panel` follows the finger, the mouse or the pen; let go far enough or fast enough, it closes. */
export function mountPull(grip: HTMLElement, panel: HTMLElement, close: () => void): () => void {
  let from: { y: number; t: number } | null = null, d = 0;
  const start = (y: number, t: number) => { from = { y, t }; d = 0; };
  const move = (y: number) => { if (!from) return; d = Math.max(0, y - from.y); panel.style.transition = "none"; panel.style.translate = `0 ${d}px`; };
  const end = (e: Event) => {
    if (!from) return;
    const fast = d > 24 && d / Math.max(1, e.timeStamp - from.t) > 0.55;
    from = null; panel.style.transition = "";
    if (d > 90 || fast) close(); else panel.style.translate = "";
  };
  const off = new AbortController(), soft = { passive: true, signal: off.signal }, on = { signal: off.signal };
  grip.addEventListener("touchstart", (e) => { if (e.touches.length === 1) start(e.touches[0].clientY, e.timeStamp); }, soft);
  grip.addEventListener("touchmove", (e) => move(e.touches[0].clientY), soft);
  grip.addEventListener("touchend", end, on); grip.addEventListener("touchcancel", end, on);
  // (a mouse or a pen: only where the panel stands on the foot of the screen, and not on the button in its top)
  grip.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch" || e.button !== 0 || (e.target as Element).closest("button,a") || window.innerHeight - panel.getBoundingClientRect().bottom > 40) return;
    try { grip.setPointerCapture(e.pointerId); } catch { /* it still follows while over the top */ }
    start(e.clientY, e.timeStamp);
  }, on);
  grip.addEventListener("pointermove", (e) => { if (e.pointerType !== "touch") move(e.clientY); }, soft);
  for (const n of ["pointerup", "pointercancel"] as const) grip.addEventListener(n, (e) => { if (e.pointerType !== "touch") end(e); }, on);
  return () => { off.abort(); panel.style.translate = ""; };
}
