"use client";
// In the place of a page that broke while it was drawn (app/(inkpad)/ink/error.tsx): the header, the tab bar and the look stay.
//
// Mostly a part of the page is gone, with the version of the site this page is from (lib/inkpad/parts.ts). React keeps such a part
// as failed for good, so the page is not drawn again but loaded anew: by itself while nobody has touched it yet, as soon as the
// server answers. A page that has been used is left alone, for the wallet may be open or a row of sends under way. And nothing is
// said about the wallet that is not known here.
import { useEffect, useRef, useState } from "react";
import { withBase } from "@/lib/basePath";
import { justLoaded, noteLoading, partMissing, untilBack } from "@/lib/inkpad/parts";
import { InkPageHead } from "./InkPageHead";
import { InkpadTheme } from "./InkpadTheme";

type Broken = Error & { digest?: string };
const store = () => window.sessionStorage;
/** Whether anything has been pressed or typed since the page was loaded. (A browser that does not tell: as if.) */
const touched = () => navigator.userActivation?.hasBeenActive ?? true;

/** For the server's log, as every error a visitor is shown (components/Toast.tsx). */
function report(e: Broken) {
  try {
    const text = ["page broke:", e?.name, e?.message, e?.digest].filter(Boolean).join(" ").slice(0, 600);
    navigator.sendBeacon?.(withBase("/api/client-error"), new Blob([JSON.stringify({ path: window.location.pathname, text })], { type: "application/json" }));
  } catch { /* the page matters more */ }
}

/** `bare`: the frame of the site broke as well, so this stands without it. */
export function InkCrash({ error, bare = false }: { error: Broken; bare?: boolean }) {
  const missing = partMissing(error), left = useRef(false);
  const [waits, setWaits] = useState(false), [used, setUsed] = useState(false);
  const anew = async () => {
    if (waits) return window.location.reload(); // (pressed once more: whatever comes)
    setWaits(true);
    if (await untilBack(() => left.current)) window.location.reload();
  };
  useEffect(() => {
    left.current = false;
    setUsed(touched());
    report(error);
    if (missing && !touched() && !justLoaded(store) && noteLoading(store)) void anew();
    return () => { left.current = true; };
  }, [error]);

  const page = (
    <div className="mx-auto max-w-3xl" role="alert" data-ink-crash={missing ? "missing" : "broken"}>
      <InkPageHead icon={bare ? undefined : "page"} title="This page" accent={missing ? "did not load." : "stopped."} chips={used ? ["Sent something? Check your wallet first"] : undefined}>
        <div className="mt-5 flex flex-wrap gap-2.5">
          <button type="button" onClick={anew} className="btn-primary min-h-[46px] px-5 text-[14.5px]" data-ink-crash-again>
            {waits ? <><span aria-hidden className="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-current border-t-transparent" /> Waiting for the connection…</> : "Load it again"}
          </button>
          {/* (loaded whole, like the button's: what failed here stays failed until then) */}
          <a href={withBase(bare ? "/ink" : "/ink/portfolio")} className="btn-ghost min-h-[46px] px-5 text-[14.5px]">{bare ? "Discover tokens" : "Portfolio"}</a>
        </div>
      </InkPageHead>
    </div>
  );
  return !bare ? page : <div className="ink-shell lq"><InkpadTheme /><main id="main-content" className="mx-auto min-h-[100svh] max-w-7xl px-3 py-5 sm:px-4 sm:py-7">{page}</main></div>;
}
