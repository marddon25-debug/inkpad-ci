"use client";
// A page left open across a deploy keeps running the OLD code - bundles once went out wallet by wallet from a tab opened
// before the one-transaction engine shipped. This compares the page's build stamp with the server's (/api/health) every
// minute and when the tab comes back: a page you weren't looking at reloads itself on return; one you're using shows a
// small "Update ready" bar (never a reload mid-trade).
import { useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { useSiteName } from "@/components/starknet/brand";

const MINE = process.env.NEXT_PUBLIC_BUILD_STAMP ?? "";

export function UpdateWatcher() {
  const [ready, setReady] = useState(false);
  const site = useSiteName(); // STARKPad on its own site, never UniPad's name there
  useEffect(() => {
    if (!MINE) return;
    let stale = false;
    let dead = false;
    const check = async () => {
      try {
        // (one address for everybody, kept by the CDN for half a minute: a new release starts with an empty one)
        const d = await (await fetch(withBase("/api/health"), { cache: "no-store" })).json();
        if (!dead && d?.build && d.build !== MINE) { stale = true; setReady(true); }
      } catch { /* offline: check again later */ }
    };
    const onVis = () => {
      if (document.visibilityState !== "visible") return;
      if (stale) { window.location.reload(); return; } // came back to an outdated page: refresh before anything is clicked
      void check();
    };
    const id = setInterval(() => { if (document.visibilityState === "visible") void check(); }, 60_000);
    document.addEventListener("visibilitychange", onVis);
    void check();
    return () => { dead = true; clearInterval(id); document.removeEventListener("visibilitychange", onVis); };
  }, []);
  if (!ready) return null;
  return (
    <div role="status" className="fixed inset-x-0 bottom-3 z-[60] mx-auto flex w-fit max-w-[calc(100%-24px)] items-center gap-3 rounded-full border border-acc/40 bg-[var(--bg)]/95 px-4 py-2 text-[12px] shadow-lg backdrop-blur">
      <span className="text-fg">A new version of {site} is live.</span>
      <button type="button" onClick={() => window.location.reload()} className="font-semibold text-acc hover:underline">Reload</button>
    </div>
  );
}
