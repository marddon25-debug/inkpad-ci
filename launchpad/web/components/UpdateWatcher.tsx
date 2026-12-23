"use client";
// A page left open across a deploy keeps running the OLD code - bundles once went out wallet by wallet from a tab opened
// before the one-transaction engine shipped. This compares the page's build stamp with the server's (/api/health) every
// minute and when the tab comes back: a page you weren't looking at reloads itself on return; one you're using shows a
// small "Update ready" bar (never a reload mid-trade).
// INK Launcher: who comes back may come from the wallet's app, with a trade on its way or a form half filled. There a page
// that has been used is never loaded anew by itself; the new version comes with the next page that is opened, once nothing
// can still be running (proof: scripts/inkpad-numbers.test.mjs).
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { useSiteName } from "@/components/starknet/brand";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { TRADE_STEP, stepNow } from "@/lib/inkpad/tradeStep";

const MINE = process.env.NEXT_PUBLIC_BUILD_STAMP ?? "";
/** So long after the last press, key or question to the wallet something begun on the page may still be running (sending to
 *  many wallets, a bridge being followed). */
const RUNS_MS = 15 * 60_000;

/** What has been done on this page, for the one question whether it may be loaded anew. */
function watchUse() {
  let last = 0;
  const typed = new Set<HTMLInputElement>();
  const used = () => { last = Date.now(); };
  const onInput = (e: Event) => { used(); for (const el of typed) if (!el.isConnected) typed.delete(el); typed.add(e.target as HTMLInputElement); };
  const onClick = (e: Event) => { if ((e.target as Element | null)?.closest?.("button, [role=button], label, input, select, textarea")) used(); };
  document.addEventListener("input", onInput, true);
  document.addEventListener("change", onInput, true);
  document.addEventListener("click", onClick, true);
  window.addEventListener(TRADE_STEP, used);
  return {
    running: () => Date.now() - last < RUNS_MS || /ask|switch/.test(stepNow().stage) || !!document.querySelector("[aria-modal=true]"),
    /** A field somebody has filled in and that still stands there (a picture or a tick has no text to look at). */
    filled: () => [...typed].some((el) => el.isConnected && (el.value !== "" || /file|checkbox|radio/.test(el.type))),
    stop() {
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("change", onInput, true);
      document.removeEventListener("click", onClick, true);
      window.removeEventListener(TRADE_STEP, used);
    },
  };
}

export function UpdateWatcher() {
  const [ready, setReady] = useState(false);
  const site = useSiteName(); // STARKPad on its own site, never UniPad's name there
  useEffect(() => {
    if (!MINE) return;
    let stale = false;
    let dead = false;
    const use = INKPAD_SITE ? watchUse() : null;
    const check = async () => {
      try {
        // (one address for everybody, kept by the CDN for half a minute: a new release starts with an empty one)
        const d = await (await fetch(withBase("/api/health"), { cache: "no-store" })).json();
        if (!dead && d?.build && d.build !== MINE) { stale = true; setReady(true); }
      } catch { /* offline: check again later */ }
    };
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      if (stale && use && (use.running() || use.filled())) return; // (the bar stands there)
      if (stale) { window.location.reload(); return; } // came back to an outdated page: refresh before anything is clicked
      void check();
    };
    // INK Launcher: a link to another page is opened whole, not inside the outdated one (Next leaves a click alone that has
    // been taken).
    const onLink = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.<HTMLAnchorElement>("a[href]");
      if (!stale || !a || a.origin !== window.location.origin || a.pathname === window.location.pathname || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || use!.running()) return;
      e.preventDefault();
      window.location.assign(a.href);
    };
    if (use) document.addEventListener("click", onLink, true);
    const id = setInterval(() => { if (document.visibilityState === "visible") void check(); }, 60_000);
    document.addEventListener("visibilitychange", onVis);
    void check();
    return () => { dead = true; clearInterval(id); document.removeEventListener("visibilitychange", onVis); document.removeEventListener("click", onLink, true); use?.stop(); };
  }, []);
  if (!ready) return null;
  return (
    <div role="status" className="fixed inset-x-0 bottom-3 z-[60] mx-auto flex w-fit max-w-[calc(100%-24px)] items-center gap-3 rounded-full border border-acc/40 bg-[var(--bg)]/95 px-4 py-2 text-[12px] shadow-lg backdrop-blur">
      <span className="text-fg">A new version of {site} is live.</span>
      <button type="button" onClick={() => window.location.reload()} className="font-semibold text-acc hover:underline">Reload</button>
    </div>
  );
}
