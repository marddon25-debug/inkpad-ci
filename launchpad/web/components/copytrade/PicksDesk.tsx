"use client";
// /copytrade/picks - the owner's watched wallets as a live dashboard: each wallet's stats from the
// server's all-traders board (lib/server/copytrade/leaderboard.ts, refreshed every minute here),
// its profiles, and Watch / Copy. Copy only opens /copytrade with the wallet filled in; nothing is
// followed until the owner presses Follow there. Owner-only: the stats come through the same
// signed route as /copytrade/traders.
import { useCallback, useEffect, useMemo, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { copyEngine } from "@/lib/client/copytrade/engine";
import { loadOwnerSig, signOwner, type OwnerSig } from "@/lib/client/copytrade/ownerSig";
import { useCopyEngineView } from "@/components/copytrade/CopyTrade";
import { ProfileLinks } from "@/components/copytrade/Plays";
import { ConsistencyCell, type Consistency } from "@/components/copytrade/TopTraders";

interface WindowStats { trips: number; pnlSol: number; volumeSol: number; hitRate: number | null; share2x: number | null; avgHoldS: number | null; avgBuySol: number | null; buys: number; roiOnSpent: number | null }
interface WalletStats { seen: boolean; last: number | null; open: number; "24h": WindowStats | null; "7d": WindowStats | null }
type Cons = WindowStats & Consistency & { score: number; pass: boolean; why: string; trips: number };
interface WalletHistory { status: "queued" | "backfilling" | "ready"; covered: { fromDay: string | null; txs: number; capped: boolean } | null; "7d": Cons | null; "30d": Cons | null }
interface PicksResp { at: number; live: { since: string; coverage: number } | null; stats: Record<string, WalletStats>; history?: Record<string, WalletHistory> }

const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const pct = (r: number | null | undefined) => (r === null || r === undefined ? "-" : `${r >= 0 ? "+" : ""}${Math.round(r * 100)}%`);
const hold = (s: number | null) => (s === null ? "-" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const ago = (t: number | null) => { if (!t) return "-"; const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 172_800 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86_400)}d ago`; };
type SortKey = "pnlSol" | "roiOnSpent" | "hitRate" | "share2x" | "trips" | "last";

export function PicksDesk() {
  const v = useCopyEngineView();
  const e = copyEngine();
  const { address, isConnected } = useAccount();
  const [sig, setSig] = useState<OwnerSig | null>(null);
  const [data, setData] = useState<PicksResp | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [win, setWin] = useState<"24h" | "7d" | "30d">("7d");
  const [sort, setSort] = useState<SortKey>("pnlSol");
  const [addr, setAddr] = useState("");
  const wallets = v.watch.wallets;
  const key = wallets.map((w) => w.wallet).join(",");

  useEffect(() => { setSig(loadOwnerSig(address)); }, [address]);
  const load = useCallback(async (s: OwnerSig) => {
    if (!key) return;
    const r = await fetch(withBase("/api/copytrade/traders"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...s, chain: "arc-mainnet", picks: key.split(",") }) });
    const j = await r.json();
    if (!r.ok) { if (r.status === 403) setSig(null); throw new Error(j?.error ?? `HTTP ${r.status}`); }
    setData(j as PicksResp);
  }, [key]);
  // Live: refresh every minute (the board re-ranks every minute on the server).
  useEffect(() => {
    if (!sig) return;
    void load(sig).catch((x) => setErr((x as Error).message));
    return visiblePoll(() => void load(sig).catch(() => {}), 60_000);
  }, [sig, load]);
  async function open() {
    if (!address) return;
    setBusy(true); setErr("");
    try { setSig(await signOwner(address)); }
    catch (x) { setErr((x as { shortMessage?: string })?.shortMessage ?? (x as Error).message ?? "Failed"); }
    finally { setBusy(false); }
  }
  async function devLoad() {
    const r = await fetch(withBase(`/api/copytrade/traders?picks=${key}`));
    setData((await r.json()) as PicksResp);
  }

  const groups = useMemo(() => {
    const val = (w: string) => {
      const s = data?.stats[w];
      if (sort === "last") return s?.last ?? -Infinity;
      const ws = win !== "24h" && data?.history?.[w]?.[win] ? data.history[w][win] : win === "30d" ? null : s?.[win];
      const x = sort === "trips" ? ws?.trips : ws?.[sort];
      return x ?? -Infinity;
    };
    const names = [...new Set(wallets.map((w) => w.group ?? ""))];
    return names.map((g) => ({ g, rows: wallets.filter((w) => (w.group ?? "") === g).sort((a, b) => val(b.wallet) - val(a.wallet)) }));
  }, [wallets, data, win, sort]);

  const th = (k: SortKey, label: string) => (
    <th className="py-1 pr-3 font-normal"><button className={clsx("hover:text-white", sort === k && "text-white")} onClick={() => setSort(k)}>{label}{sort === k ? " ↓" : ""}</button></th>
  );

  return (
    <div className="mx-auto w-full max-w-7xl px-4 py-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="page-title">My picks</h1>
          <p className="hint mt-1">Wallets you watch, with live pump.fun stats.</p>
        </div>
        <div className="flex gap-2">
          <Link className="btn btn-ghost btn-sm" href="/copytrade/traders">Find traders</Link>
          <Link className="btn btn-ghost btn-sm" href="/copytrade">Copytrade</Link>
        </div>
      </div>

      {!data && (
        <section className="glass mb-5 p-5">
          <p className="text-[14px] text-white">Owner only.</p>
          <p className="hint mt-1">Sign once with the platform owner&apos;s wallet; the page then refreshes every minute for 12 hours. Nothing is sent on chain.</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {isConnected && <span className="font-mono text-[12px] text-mut">connected {address?.slice(0, 6)}…{address?.slice(-4)}</span>}
            {process.env.NODE_ENV === "development" && <button className="btn btn-ghost btn-sm" onClick={() => void devLoad()}>Load (dev)</button>}
            {isConnected ? <button className="btn btn-primary btn-sm" disabled={busy || !!sig} onClick={() => void open()}>{sig ? "Loading…" : busy ? "Waiting for signature…" : "Sign to open"}</button> : <ConnectWallet />}
          </div>
          {err && <p className="mt-2 text-[12px] text-danger">{err}</p>}
        </section>
      )}

      {data && (
        <section className="glass mb-5 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex gap-1" role="group" aria-label="Window">
              {(["7d", "30d", "24h"] as const).map((w) => <button key={w} className={clsx("btn btn-sm", w === win ? "btn-violet" : "btn-ghost")} onClick={() => setWin(w)}>{w === "24h" ? "Last 24 h" : w === "7d" ? "Last 7 days" : "Last 30 days"}</button>)}
            </div>
            <span className="text-[12px] text-mut">
              updated {ago(data.at)}{data.live ? ` · board since ${data.live.since.slice(0, 16).replace("T", " ")} UTC · ~${Math.round(data.live.coverage * 100)}% of slots seen` : ""}
            </span>
          </div>
          <form className="mt-3 flex flex-wrap gap-2" onSubmit={(x) => { x.preventDefault(); try { setErr(""); e.addWatch(addr, "", { group: "Leaderboard picks" }); setAddr(""); } catch (y) { setErr((y as Error).message); } }}>
            <input className="input min-w-[260px] flex-1 font-mono" value={addr} onChange={(x) => setAddr(x.target.value)} placeholder="Add a wallet or pump.fun profile link" aria-label="Wallet to add" />
            <button className="btn btn-ghost btn-sm" disabled={!addr.trim()}>Watch</button>
          </form>
          {err && <p className="mt-2 text-[12px] text-danger">{err}</p>}
          {groups.map(({ g, rows }) => (
            <div key={g || "mine"} className="mt-5">
              <h2 className="font-display text-base font-semibold text-white">{g || "Your wallets"} <span className="text-mut">({rows.length})</span></h2>
              <div className="mt-2 overflow-x-auto">
                <table className="w-full min-w-[1300px] text-[13px]">
                  <thead className="text-left text-mut">
                    <tr>
                      <th className="py-1 pr-3 font-normal">Wallet</th>
                      {th("trips", "Trips")}{th("pnlSol", "P&L (SOL)")}{th("roiOnSpent", "ROI")}{th("hitRate", "Hit")}{th("share2x", "2x+")}
                      <th className="py-1 pr-3 font-normal">Avg hold</th><th className="py-1 pr-3 font-normal">Avg buy</th><th className="py-1 pr-3 font-normal">Open</th>
                      {th("last", "Last trade")}
                      <th className="py-1 pr-3 font-normal">Consistency (daily P&amp;L)</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((w) => {
                      const st = data.stats[w.wallet];
                      const hs = data.history?.[w.wallet];
                      const cons = win === "24h" ? null : hs?.[win] ?? null;
                      // 7 / 30 days come from the backfilled history when ready; 24 h from the live board.
                      const s: WindowStats | null = cons ?? (win === "30d" ? null : st?.[win] ?? null);
                      const copying = v.targets.some((t) => t.wallet === w.wallet);
                      return (
                        <tr key={w.wallet} className="border-t border-white/5 align-top">
                          <td className="py-2 pr-3" title={w.stats}>
                            <div className="text-white">{w.label || short(w.wallet)}</div>
                            <div className="font-mono text-[11px] text-mut">{short(w.wallet)}</div>
                            <ProfileLinks wallet={w.wallet} />
                          </td>
                          {s ? (
                            <>
                              <td className="pr-3 font-mono">{s.trips}</td>
                              <td className={clsx("pr-3 font-mono", s.pnlSol >= 0 ? "text-up" : "text-danger")}>{s.pnlSol >= 0 ? "+" : ""}{s.pnlSol.toFixed(2)}<div className="text-[11px] text-mut">vol {s.volumeSol.toFixed(0)}</div></td>
                              <td className={clsx("pr-3 font-mono", (s.roiOnSpent ?? 0) >= 0 ? "text-up" : "text-danger")}>{pct(s.roiOnSpent)}</td>
                              <td className="pr-3 font-mono">{s.hitRate === null ? "-" : `${Math.round(s.hitRate * 100)}%`}</td>
                              <td className="pr-3 font-mono">{s.share2x === null ? "-" : `${Math.round(s.share2x * 100)}%`}</td>
                              <td className="pr-3 font-mono">{hold(s.avgHoldS)}</td>
                              <td className="pr-3 font-mono">{s.avgBuySol === null ? "-" : `${s.avgBuySol.toFixed(2)} SOL`}</td>
                            </>
                          ) : (
                            <td colSpan={7} className="pr-3 text-[12px] text-mut">{win === "30d" ? (hs?.status === "ready" ? "no trades in 30 days" : "history not read yet") : st?.seen ? `no trades in the last ${win === "24h" ? "24 h" : "7 days"} seen` : "not seen by the live board yet"}{w.stats ? <div className="mt-1 max-w-[520px]">{w.stats}</div> : null}</td>
                          )}
                          <td className="pr-3 font-mono">{st?.seen ? st.open : "-"}</td>
                          <td className="pr-3 font-mono text-[12px]">{ago(st?.last ?? null)}</td>
                          <td className="pr-3">
                            {cons ? (
                              <>
                                <ConsistencyCell c={cons} />
                                <span className={clsx("chip mt-1", cons.pass ? "chip-ok" : "chip-warn")} title={cons.why}>{cons.pass ? "consistent" : cons.why.startsWith("new") || cons.why.startsWith("not enough") ? "not enough history" : "not consistent"}</span>
                                <div className="mt-0.5 max-w-[260px] text-[11px] text-mut">{cons.why}{hs?.covered?.capped ? ` · read ${hs.covered.txs} trades (busy wallet: newest only)` : ""}</div>
                              </>
                            ) : <span className="text-[12px] text-mut">{win === "24h" ? "switch to 7 / 30 days" : !hs ? "queued for history" : hs.status === "ready" ? "-" : hs.status === "backfilling" ? "reading history from chain…" : "queued for history"}</span>}
                          </td>
                          <td className="py-1 text-right">
                            <button className="btn btn-ghost btn-sm mb-1 mr-1" title="Stop watching (no more alerts on their buys)" onClick={() => e.removeWatch(w.wallet)}>Unwatch</button>
                            {copying ? <span className="chip chip-mut">copying</span> : <Link className="btn btn-primary btn-sm" href={`/copytrade?follow=${w.wallet}&label=${encodeURIComponent(w.label || short(w.wallet))}#follow`}>Copy</Link>}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))}
          <p className="hint mt-4">Stats come from every pump.fun trade the server saw since the board started (bonding curve + PumpSwap, SOL pairs): a round trip counts once the wallet sells what it bought; a sell whose buy happened before the board started books no P&amp;L. Past results say nothing certain about the next trade.</p>
        </section>
      )}
    </div>
  );
}
