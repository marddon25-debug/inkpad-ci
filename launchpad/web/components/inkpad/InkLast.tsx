"use client";
// The last page there is: it stands in the place of everything when the outermost frame broke (app/global-error.tsx), or when
// INK's own crash page could not be drawn either (app/error.tsx). Nothing is said about the wallet that is not known here.
import { useEffect } from "react";
import { withBase } from "@/lib/basePath";
import { inkHideSecrets } from "@/lib/inkpad/secrets";
import { GLASS, InkPlain, MILK } from "./InkPlain";

export function InkLast({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => { // (for the server's log, as InkCrash.tsx)
    try {
      const text = inkHideSecrets(["site broke:", error?.name, error?.message, error?.digest].filter(Boolean).join(" ")).slice(0, 600);
      navigator.sendBeacon?.(withBase("/api/client-error"), new Blob([JSON.stringify({ path: window.location.pathname, text })], { type: "application/json" }));
    } catch { /* the page matters more */ }
  }, [error]);
  return (
    <div role="alert" data-ink-last>
      <InkPlain title="This page stopped." note="Sent something? Check your wallet first">
        {/* (loaded whole: what failed here stays failed until then) */}
        <button type="button" data-ink-last-again onClick={() => window.location.reload()} style={MILK}>Load it again</button>
        <a href={withBase("/ink")} style={GLASS}>Discover tokens</a>
      </InkPlain>
    </div>
  );
}
