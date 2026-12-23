"use client";
// "Pending transfers" on /bridge: every unfinished transfer of the connected wallet, wherever it was
// sent from - the providers' own records (LI.FI incl. Layerswap / Across / Mayan fills, Relay), this
// browser's history, and CCTP burns not yet minted - with plain status text, the links to check it,
// and the next step: Finish (a CCTP mint, in History), Track (follow it here), or the provider page
// when the provider still owes the payout. Re-checks every 20 s while anything is open.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { useHub } from "@/lib/client/wallets/useWallets";
import { fetchPendingTransfers } from "@/lib/client/assetBridge";
import { useBridgeHistory, recordBridge, setBridgeState } from "@/lib/client/bridgeHistory";
import { loadTransfers, laneById } from "@/lib/client/cctpBridge";
import { isTerminal } from "@/lib/cctp";
import { isFinal, STATE_LABEL, type BridgeState } from "@/lib/bridge/txStatus";
import type { PendingTransfer } from "@/lib/bridge/pending";
import { assetChainById } from "@/lib/assets";
import { timeAgo } from "@/lib/format";

const REFRESH_MS = 20_000;
const chainName = (id: number) => (id === 792703809 || id === 1151111081099710 ? "Solana" : laneById(id)?.name ?? assetChainById(id)?.name ?? `chain ${id}`);

/** What the user should understand, in one line, per state. */
const SAY: Record<BridgeState, string> = {
  confirming: "Waiting for the source transaction to confirm.",
  delivering: "Sent. The bridge is delivering it.",
  stuck: "Taking much longer than usual. The bridge still owes this payout; check its status page.",
  failed: "Failed. Check the status page for where the funds went.",
  refunded: "Refunded on the source chain.",
  done: "Delivered.",
};

interface Row { key: string; title: string; state: BridgeState; note?: string; at: number; links: { label: string; href: string }[]; action?: { label: string; run: () => void } }

export function PendingTransfers({ onOpenHistory }: { onOpenHistory?: () => void }) {
  const hub = useHub();
  const wallet = hub.conns.evm?.address ?? null;
  const local = useBridgeHistory();
  const [remote, setRemote] = useState<PendingTransfer[]>([]);
  const [cctpOpen, setCctpOpen] = useState(0);
  const [tick, setTick] = useState(0);
  const [missed, setMissed] = useState(false); // a provider gave no answer: asked again, more slowly

  useEffect(() => { setRemote([]); }, [wallet]); // another account: what is open belongs to the one before
  useEffect(() => {
    let dead = false;
    try { setCctpOpen(loadTransfers().filter((t) => !isTerminal(t.phase) && t.phase !== "minted").length); } catch { /* blocked storage */ }
    if (wallet) void fetchPendingTransfers(wallet).then((r) => {
      if (dead) return;
      setMissed(!r.checked.lifi || !r.checked.relay);
      // Of a provider that did not answer the rows stay: not read is not "nothing open".
      setRemote((was) => [...r.pending, ...was.filter((p) => !r.checked[p.provider] && !r.pending.some((n) => n.id === p.id || (!!p.srcHash && n.srcHash?.toLowerCase() === p.srcHash.toLowerCase())))]);
    });
    return () => { dead = true; };
  }, [wallet, tick]);

  const localOpen = useMemo(() => local.filter((e) => e.state && !isFinal(e.state)), [local]);
  const anyOpen = remote.some((p) => !isFinal(p.state)) || localOpen.length > 0 || cctpOpen > 0;
  const every = anyOpen ? REFRESH_MS : wallet && missed ? 3 * REFRESH_MS : 0;
  useEffect(() => {
    if (!every) return;
    const id = setInterval(() => { if (document.visibilityState === "visible") setTick((n) => n + 1); }, every);
    return () => clearInterval(id);
  }, [every]);

  const rows: Row[] = useMemo(() => {
    const out: Row[] = [];
    const tracked = new Set(local.map((e) => (e.srcHash ?? "").toLowerCase()).filter(Boolean));
    for (const p of remote) {
      const isTracked = !!p.srcHash && tracked.has(p.srcHash.toLowerCase());
      out.push({
        key: p.id, state: p.state, note: p.note, at: p.at, links: p.links,
        title: `${p.amount} ${p.fromSymbol} · ${chainName(p.fromChainId)} → ${p.toSymbol} · ${chainName(p.toChainId)} · via ${p.tool}`,
        action: !isTracked && !isFinal(p.state) ? { label: "Track here", run: () => {
          // Follow it in this browser too: the watcher re-reads the provider every 5 s and History shows it.
          recordBridge({ id: p.id, engine: p.provider, fromChain: chainName(p.fromChainId), fromSymbol: p.fromSymbol, toChain: chainName(p.toChainId), toSymbol: p.toSymbol,
            amount: p.amount, status: "pending", txUrl: p.links[0]?.href, srcChainId: p.fromChainId, dstChainId: p.toChainId, srcHash: p.srcHash, requestId: p.requestId, at: p.at * 1000, tool: p.tool });
          setBridgeState(p.id, p.state === "stuck" ? "stuck" : "delivering", { phase: "delivery" });
        } } : undefined,
      });
    }
    const remoteHashes = new Set(remote.map((p) => (p.srcHash ?? "").toLowerCase()));
    for (const e of localOpen) {
      if (e.srcHash && remoteHashes.has(e.srcHash.toLowerCase())) continue;
      out.push({ key: e.id, state: e.state!, note: e.note, at: Math.floor(e.at / 1000), links: e.txUrl ? [{ label: "status", href: e.txUrl }] : [],
        title: `${e.amount} ${e.fromSymbol} · ${e.fromChain} → ${e.toSymbol} · ${e.toChain}` });
    }
    return out.sort((a, b) => b.at - a.at);
  }, [remote, local, localOpen]);

  if (!rows.length && !cctpOpen) return null;
  return (
    <div className="glass space-y-2 p-3" aria-label="Pending transfers">
      <div className="flex items-center justify-between">
        <span className="label">Pending transfers</span>
        <button type="button" onClick={() => setTick((n) => n + 1)} className="tap text-[11px] text-mut hover:text-fg">refresh</button>
      </div>
      {cctpOpen > 0 && (
        <div className="flex items-center gap-2 rounded-lg border border-acc/25 bg-acc/[0.05] px-2.5 py-2 text-[11px]">
          <span className="min-w-0 flex-1 text-fg">{cctpOpen} Circle transfer{cctpOpen === 1 ? "" : "s"} not finished yet.</span>
          {onOpenHistory && <button type="button" onClick={onOpenHistory} className="tap shrink-0 rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">Finish</button>}
        </div>
      )}
      {rows.map((r) => (
        <div key={r.key} className={clsx("space-y-1 rounded-lg border px-2.5 py-2 text-[11px]",
          r.state === "stuck" || r.state === "failed" ? "border-down/40 bg-down/[0.06]" : r.state === "refunded" ? "border-down/25 bg-down/[0.04]" : "border-warn/30 bg-warn/[0.05]")}>
          <div className="flex items-center gap-2">
            <b className={clsx("shrink-0 uppercase tracking-wide", r.state === "stuck" || r.state === "failed" || r.state === "refunded" ? "text-down" : "text-warn")}>{STATE_LABEL[r.state]}</b>
            <span className="min-w-0 flex-1 truncate text-fg">{r.title}</span>
            <span className="shrink-0 text-mut">{timeAgo(r.at)}</span>
          </div>
          <p className="text-mut">{SAY[r.state]}{r.note && r.note !== SAY[r.state] ? ` ${r.note}` : ""}</p>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {r.links.map((l) => <a key={l.href + l.label} href={l.href} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{l.label} ↗</a>)}
            {r.action && <button type="button" onClick={r.action.run} className="tap ml-auto rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">{r.action.label}</button>}
          </div>
        </div>
      ))}
    </div>
  );
}
