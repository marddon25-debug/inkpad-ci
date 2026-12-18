"use client";
// The WHOLE bridge history, every engine in one list: CCTP (from its live store), Relay and LI.FI
// (from lib/client/bridgeHistory). One row per transfer - what went where, how much, its status,
// when, and a link to the source tx. Read-only and self-refreshing; no wallet needed to view.
import { useEffect, useState } from "react";
import { formatUnits } from "viem";
import { useBridgeHistory, clearBridgeHistory, type BridgeStatus } from "@/lib/client/bridgeHistory";
import { loadTransfers, laneById, txUrl } from "@/lib/client/cctpBridge";
import { ExternalLink } from "@/components/icons";
import { timeAgo } from "@/lib/format";
import clsx from "clsx";
import { explorerTxUrl, fmtBridgeAmount, fmtEta, providerStatusUrl, STATE_LABEL, type BridgeState } from "@/lib/bridge/txStatus";

interface Row {
  id: string; at: number; engine: "cctp" | "relay" | "lifi" | "elysium";
  fromChain: string; fromSymbol: string; toChain: string; toSymbol: string;
  amount: string; status: BridgeStatus; txUrl?: string;
  /** Live state (Relay / LI.FI rows sent since 2026-10-28), its reason, and the extra links. */
  state?: BridgeState; note?: string; srcUrl?: string; dstUrl?: string; providerUrl?: string; via?: string;
}

const FAILED = new Set(["failed", "cancelled", "unknown", "not_arc"]);

/** CCTP transfers from their own store, mapped to the common row shape. */
function cctpRows(): Row[] {
  try {
    return loadTransfers().map((t) => {
      const status: BridgeStatus = t.phase === "minted" ? "done" : FAILED.has(t.phase) ? "failed" : "pending";
      const s = laneById(t.sourceChainId); const d = laneById(t.destinationChainId);
      return {
        id: `cctp:${t.id}`, at: t.createdAt, engine: "cctp",
        fromChain: s?.name ?? `chain ${t.sourceChainId}`, fromSymbol: "USDC",
        toChain: d?.name ?? `chain ${t.destinationChainId}`, toSymbol: "USDC",
        amount: t.amount && t.amount !== "0" ? Number(formatUnits(BigInt(t.amount), 6)).toLocaleString("en-US", { maximumFractionDigits: 4 }) : "-",
        status, txUrl: t.burnTx ? txUrl(s, t.burnTx) : undefined,
      };
    });
  } catch { return []; }
}

const PILL: Record<BridgeStatus, string> = {
  pending: "border-warn/30 bg-warn/10 text-warn",
  done: "border-up/30 bg-up/10 text-up",
  failed: "border-down/30 bg-down/10 text-down",
};
const LABEL: Record<BridgeStatus, string> = { pending: "Pending", done: "Done", failed: "Failed" };

export function BridgeHistory() {
  const relayLifi: Row[] = useBridgeHistory().map((e) => ({
    ...e,
    // Older entries stored the typed amount as is ("467.197242077070597615"): shown short here.
    amount: fmtBridgeAmount(e.amount, e.fromSymbol),
    via: [e.tool && `via ${e.tool}`, e.etaS ? `usually ${fmtEta(e.etaS)}` : ""].filter(Boolean).join(" · "),
    srcUrl: explorerTxUrl(e.srcChainId, e.srcHash),
    dstUrl: explorerTxUrl(e.dstChainId, e.outTx),
    providerUrl: e.engine === "relay" && e.requestId ? providerStatusUrl("relay", e.requestId) : e.engine === "lifi" && e.srcHash ? providerStatusUrl("lifi", e.srcHash) : e.txUrl,
  }));
  const [cctp, setCctp] = useState<Row[]>([]);
  useEffect(() => {
    const load = () => setCctp(cctpRows());
    load();
    const id = setInterval(load, 3000); // CCTP status is written by the Bridge tab's poller
    window.addEventListener("storage", load);
    return () => { clearInterval(id); window.removeEventListener("storage", load); };
  }, []);

  const rows: Row[] = [...cctp, ...relayLifi].sort((a, b) => b.at - a.at);

  if (rows.length === 0) {
    return <div className="glass p-6 text-center text-sm text-mut">No bridges yet. Your transfers, to and from any chain, will show here.</div>;
  }

  return (
    <div className="glass p-3">
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="label">Your bridges</span>
        <button type="button" onClick={() => { clearBridgeHistory(); setCctp(cctpRows()); }} className="tap text-[11px] text-mut transition hover:text-fg">clear</button>
      </div>
      <div className="space-y-1.5">
        {rows.map((r) => (
          <div key={r.id} className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-black/10 px-3 py-2.5">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5 text-[13px] font-semibold">
                <span className="truncate">{r.fromSymbol} <span className="font-normal text-mut">· {r.fromChain}</span></span>
                <span className="shrink-0 text-mut">→</span>
                <span className="truncate">{r.toSymbol} <span className="font-normal text-mut">· {r.toChain}</span></span>
              </div>
              <div className="mt-0.5 flex items-center gap-2 text-[11px] text-mut">
                <span className="font-mono text-fg">{r.amount} {r.fromSymbol}</span>
                <span>· {timeAgo(Math.floor(r.at / 1000))}</span>
                {r.srcUrl && <a href={r.srcUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-acc hover:underline">source tx <ExternalLink size={10} /></a>}
                {r.dstUrl && <a href={r.dstUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-acc hover:underline">delivery tx <ExternalLink size={10} /></a>}
                {(r.providerUrl ?? r.txUrl) && <a href={r.providerUrl ?? r.txUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-0.5 text-acc hover:underline">{r.engine === "cctp" ? "view" : "status"} <ExternalLink size={10} /></a>}
              </div>
              {r.via && <p className="mt-0.5 text-[11px] text-mut">{r.via}</p>}
              {r.note && r.status !== "done" && <p className="mt-0.5 text-[11px] text-mut">{r.note}</p>}
            </div>
            <span className={clsx("shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide", PILL[r.state === "stuck" ? "failed" : r.status])}>
              {r.status === "pending" && r.state !== "stuck" && <span className="mr-1 inline-block h-1.5 w-1.5 animate-pulseDot rounded-full bg-warn align-middle" />}{r.state ? STATE_LABEL[r.state] : LABEL[r.status]}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
