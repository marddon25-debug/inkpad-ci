"use client";
// The live state of ONE sent transfer, under the engine card that sent it: where it is (confirming
// -> delivering -> delivered, or failed / refunded / stuck), why, and the links to check it - the
// source tx on its explorer, the destination tx once filled, and the provider's own status page -
// plus "Try again" when it didn't make it. Reads the bridge history, which lib/client/bridgeWatcher
// keeps current, so it is right even after a refresh.
import clsx from "clsx";
import { useBridgeHistory } from "@/lib/client/bridgeHistory";
import { explorerTxUrl, fmtEta, isFinal, providerStatusUrl, STATE_LABEL, type BridgeState } from "@/lib/bridge/txStatus";
import { bridgeExplorer } from "@/lib/bridge/pending";

const TONE: Record<BridgeState, string> = {
  confirming: "border-warn/30 bg-warn/[0.06]", delivering: "border-warn/30 bg-warn/[0.06]",
  done: "border-up/30 bg-up/[0.06]", failed: "border-down/40 bg-down/[0.07]", refunded: "border-down/30 bg-down/[0.05]", stuck: "border-down/40 bg-down/[0.07]",
};
const SAY: Record<BridgeState, string> = {
  confirming: "Sent - waiting for it to confirm on the source chain…",
  delivering: "Confirmed. The bridge is delivering…",
  done: "Delivered.",
  failed: "This transfer failed.",
  refunded: "Refunded on the source chain.",
  stuck: "This is taking too long.",
};

export function BridgeTxStatus({ id, onRetry, onDismiss }: { id: string | null; onRetry?: () => void; onDismiss?: () => void }) {
  const list = useBridgeHistory();
  const e = id ? list.find((x) => x.id === id) : undefined;
  if (!e?.state) return null;
  const src = explorerTxUrl(e.srcChainId, e.srcHash);
  const dst = explorerTxUrl(e.dstChainId, e.outTx);
  const provider = e.engine === "relay" && e.requestId ? providerStatusUrl("relay", e.requestId) : e.engine === "lifi" && e.srcHash ? providerStatusUrl("lifi", e.srcHash) : undefined;
  const bad = e.state === "failed" || e.state === "refunded" || e.state === "stuck";
  return (
    <div className={clsx("space-y-1.5 rounded-lg border p-2.5 text-[11px]", TONE[e.state])} role="status" aria-live="polite">
      <div className="flex items-center gap-2">
        {!isFinal(e.state) && e.state !== "stuck" && <span className="inline-block h-1.5 w-1.5 shrink-0 animate-pulseDot rounded-full bg-warn" />}
        <b className={clsx("uppercase tracking-wide", bad ? "text-down" : e.state === "done" ? "text-up" : "text-warn")}>{STATE_LABEL[e.state]}</b>
        <span className="min-w-0 flex-1 text-fg">{SAY[e.state]}</span>
        {onDismiss && isFinal(e.state) && <button type="button" onClick={onDismiss} className="text-mut hover:text-fg" aria-label="Dismiss">✕</button>}
      </div>
      {(e.tool || e.etaS) && <p className="text-mut">{[e.tool && `via ${e.tool}`, e.etaS ? `usually ${fmtEta(e.etaS)}` : ""].filter(Boolean).join(" · ")}</p>}
      {e.note && <p className="text-mut">{e.note}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {e.srcHash && <span className="font-mono text-mut">{e.srcHash.slice(0, 10)}…{e.srcHash.slice(-6)}</span>}
        {src && <a href={src} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">source tx ↗</a>}
        {dst && <a href={dst} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">delivery tx ↗</a>}
        {provider && <a href={provider} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{e.engine === "relay" ? "Relay" : "LI.FI"} status ↗</a>}
        {(() => { const x = e.tool ? bridgeExplorer(e.tool, e.srcHash) : null; return x && x.href !== provider ? <a href={x.href} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{x.label} ↗</a> : null; })()}
        {bad && onRetry && <button type="button" onClick={onRetry} className="ml-auto rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">Try again</button>}
      </div>
    </div>
  );
}
