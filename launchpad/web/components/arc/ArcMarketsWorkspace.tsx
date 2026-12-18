"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { ArrowRight, Lock } from "@/components/icons";
import { ChainLogo } from "@/components/ChainLogo";
import { withBase } from "@/lib/basePath";
import { parseArcCandidateMarketsResponse } from "@/lib/arcCandidateMarketsResponse";
import type { ArcCandidateMarketsResult, ArcCandidateMarket, ArcCandidateClaimSnapshot } from "@/lib/server/arcCandidateMarkets";
import styles from "@/app/(site)/create/create.module.css";

function compact(value: string, decimals = 8) {
  if (!/^-?\d+(?:\.\d+)?$/.test(value) || value.length > 200) return "-";
  const [whole, fraction = ""] = value.split(".");
  const kept = fraction.slice(0, decimals).replace(/0+$/, "");
  const truncated = /[1-9]/.test(fraction.slice(decimals));
  return `${truncated ? "≈ " : ""}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${kept ? `.${kept}` : ""}`;
}
function short(address: string) { return `${address.slice(0, 8)}…${address.slice(-6)}`; }

export function ArcMarketsWorkspace() {
  const [result, setResult] = useState<ArcCandidateMarketsResult | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    fetch(withBase("/api/arc/markets"), { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Arc market data is unavailable. Try again shortly.");
        const text = await response.text();
        if (text.length > 2_000_000) throw new Error("The market snapshot is too large. A narrower index window is required.");
        const data = parseArcCandidateMarketsResponse(JSON.parse(text));
        if (!controller.signal.aborted) { setResult(data); setError(""); }
      })
      .catch(() => { if (!controller.signal.aborted) setError("Arc market data could not be verified. No cached balances are being shown."); })
      .finally(() => { clearTimeout(timer); if (!controller.signal.aborted) setLoading(false); });
    // An intentional cancellation must not replace a newer request's state.
    const expiry = setTimeout(() => { if (controller.signal.aborted) { setError("The Arc read timed out. Refresh to try again."); setLoading(false); } }, 30_050);
    return () => { clearTimeout(timer); clearTimeout(expiry); controller.abort(); };
  }, [revision]);

  const markets = !loading && !error && result?.status === "verified-read-only" ? result.markets : [];
  const market = markets.find((item) => item.token === selected) ?? markets[0];
  const unavailable = result?.status === "unavailable";
  function refresh() { setLoading(true); setResult(null); setError(""); setRevision((value) => value + 1); }

  return (
    <div className={styles.studio}>
      <header className={styles.header}>
        <div><p className={styles.eyebrow}>Arc / Markets & claims</p><h1>Every market. Clear records.</h1><p className="mt-2 text-sm text-mut">Own launches, gross pool trades and backed fee balances.</p></div>
        <div className={styles.network}><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={24} /> Arc · 5042 <Lock size={13} /></div>
      </header>
      <nav aria-label="Arc workspace" className={styles.sectionNav}><Link href="/arc/launch">Prepare</Link><Link href="/arc/markets" aria-current="page">Markets & claims</Link><Link href="/arc" className={styles.reviewLink}>Release status <ArrowRight size={14} /></Link></nav>
      <section className={`${styles.panel} mb-5`}>
        <div className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="text-sm font-medium">Own-registry snapshot</h2><p className="mt-1 text-xs text-mut">Read-only · no wallet connection required</p></div><button type="button" onClick={refresh} disabled={loading} className="rounded-lg border border-white/10 px-4 py-2 text-xs disabled:opacity-40">{loading ? "Checking…" : "Refresh snapshot"}</button></div>
        {result?.status === "verified-read-only" && !loading && !error && <p className="mt-4 break-all text-xs text-mut">Pinned block {result.pinnedBlock.number} · {short(result.pinnedBlock.hash)} · window {result.window.fromBlock}-{result.window.toBlock}. Windowed data, not full trading history or a finality guarantee.</p>}
      </section>
      {loading ? <div role="status" className={`${styles.panel} py-16 text-center text-sm text-mut`}>Checking Arc deployment and registry status…</div>
        : error || unavailable ? <div role="alert" className={`${styles.panel} py-14 text-center`}><h2 className="text-lg font-medium">Snapshot unavailable</h2><p className="mx-auto mt-3 max-w-xl text-sm leading-relaxed text-mut">{error || (result?.status === "unavailable" ? result.error.message : "")}</p><p className="mt-3 text-xs text-mut">No unverified markets or claim balances are substituted.</p></div>
        : markets.length === 0 ? <div className={`${styles.panel} py-16 text-center`}><div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-white/10 bg-white/[0.03]"><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={30} /></div><h2 className="mt-6 font-display text-2xl font-semibold tracking-tight">Your Arc markets will live here.</h2><p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-mut">{result?.status === "not-deployed" ? "Our Arc factory is not deployed. There are no verified own markets or claim balances to show yet." : "No own launch was found in this verified creation window."}</p><div className="mt-6 flex flex-wrap justify-center gap-3"><Link href="/arc/launch" className="btn-primary !text-sm">Prepare a launch <ArrowRight size={14} /></Link><Link href="/arc" className="inline-flex items-center gap-2 rounded-xl border border-white/10 px-4 py-3 text-sm">View remaining checks</Link></div><p className="mt-6 text-xs text-mut">Third-party tokens and rehearsal fixtures are not shown as live markets.</p></div>
        : <div className="grid items-start gap-5 lg:grid-cols-[minmax(220px,0.7fr)_minmax(0,2fr)]">
          <section className={styles.panel} aria-label="Own Arc markets"><h2 className="mb-4 text-sm font-medium">Markets in this window</h2><div className="space-y-2">{markets.map((item) => <button type="button" key={item.token} onClick={() => setSelected(item.token)} aria-pressed={market?.token === item.token} className={`w-full rounded-xl border p-3 text-left ${market?.token === item.token ? "border-[rgb(var(--ui-rgb)/0.4)] bg-[rgb(var(--ui-rgb)/0.06)]" : "border-white/[0.08]"}`}><span className="block break-words text-sm font-medium">{item.name}</span><span className="mt-1 block text-xs text-mut">{item.symbol} · {short(item.token)}</span></button>)}</div></section>
          {market && <MarketDetails market={market} />}
        </div>}
    </div>
  );
}

function MarketDetails({ market }: { market: ArcCandidateMarket }) {
  return <div className="min-w-0 space-y-5">
    <section className={styles.panel}><div className="flex flex-wrap items-center justify-between gap-3"><div><p className="text-xs text-mut">{market.symbol} / USDC</p><h2 className="mt-1 break-words font-display text-2xl font-semibold">{market.name}</h2></div><span className="chip text-warn">Read-only</span></div><dl className="mt-6 grid grid-cols-2 gap-5 sm:grid-cols-3"><Metric label="Spot USDC / token" value={compact(market.pool.spotPrice.quotePerToken, 18)} /><Metric label="Window gross volume" value={`${compact(market.swaps.grossVolume.quoteRaw === "0" ? "0" : rawUsdc(market.swaps.grossVolume.quoteRaw), 6)} USDC`} /><Metric label="Pool trades" value={String(market.swaps.eventCount)} /></dl><p className="mt-5 text-xs leading-relaxed text-mut">Spot price is not an executable quote. Pool volumes are before hook taxes. Router addresses are not identified as user wallets.</p><details className="mt-4 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-xs text-mut">Verified identities</summary><dl className={`${styles.previewFacts} !mt-2 !border-0`}><Pair label="Token" value={market.token} /><Pair label="Market" value={market.market} /><Pair label="Pool ID" value={market.poolId} /><Pair label="Fee vault" value={market.vault} /><Pair label="Retained position liquidity" value={market.pool.permanentPositionLiquidityRaw} /></dl></details></section>
    <section className={styles.panel}><h2 className="text-lg font-semibold">Fee claims</h2><p className="mt-2 text-xs leading-relaxed text-mut">Fixed-recipient balances, not the connected wallet’s funds. Issuer restrictions can prevent a payout.</p><div className="mt-5 grid gap-4 sm:grid-cols-2"><Claims label={market.symbol} snapshot={market.claims.token} /><Claims label="USDC" snapshot={market.claims.quote} /></div><div className="mt-5 flex items-start gap-2 rounded-xl border border-warn/15 bg-warn/[0.04] p-3 text-xs leading-relaxed text-mut"><Lock size={14} className="mt-0.5 shrink-0 text-warn" />Claims, trading and fee-collection transaction controls remain disabled until the Arc release is approved.</div></section>
    <section className={`${styles.panel} overflow-hidden`}><h2 className="text-lg font-semibold">Recent pool trades</h2><p className="mt-1 text-xs text-mut">Gross amounts · up to 50 trades in this verified window</p><div className="mt-4 overflow-x-auto" role="region" aria-label="Arc pool trades" tabIndex={0}><table className="w-full min-w-[560px] text-left text-xs"><thead className="border-b border-white/10 text-mut"><tr><th className="py-3 font-medium">Side</th><th className="px-3 font-medium">Gross token</th><th className="px-3 font-medium">Gross USDC</th><th className="px-3 font-medium">Router</th><th className="pl-3 font-medium">Block</th></tr></thead><tbody className="divide-y divide-white/[0.06]">{market.swaps.swaps.slice(-50).reverse().map((swap) => <tr key={swap.eventId}><td className={`py-3 capitalize ${swap.side === "buy" ? "text-up" : "text-down"}`}>{swap.side}</td><td className="px-3 tabular-nums" title={swap.grossTokenAmount}>{compact(swap.grossTokenAmount)}</td><td className="px-3 tabular-nums">{compact(swap.grossQuoteAmount, 6)}</td><td className="px-3 font-mono">{short(swap.senderRouter)}</td><td className="pl-3 tabular-nums">{swap.blockNumber}</td></tr>)}</tbody></table></div>{market.swaps.eventCount === 0 && <p className="py-6 text-center text-xs text-mut">No trades in this window.</p>}</section>
  </div>;
}

function rawUsdc(value: string) { const raw = BigInt(value); return `${raw / 1_000_000n}.${(raw % 1_000_000n).toString().padStart(6, "0")}`; }
function Metric({ label, value }: { label: string; value: string }) { return <div className="min-w-0"><dt className="text-xs text-mut">{label}</dt><dd className="mt-2 break-words text-base font-medium tabular-nums">{value}</dd></div>; }
function Pair({ label, value }: { label: string; value: string }) { return <div><dt>{label}</dt><dd className="break-all">{value}</dd></div>; }
function Claims({ label, snapshot }: { label: string; snapshot: ArcCandidateClaimSnapshot }) {
  return <div className="min-w-0 rounded-xl border border-white/[0.08] p-4"><h3 className="text-sm font-medium">{label}</h3><dl className={`${styles.previewFacts} !mt-3 !border-0 !pt-0`}><Pair label={snapshot.sameRecipient ? "Shared recipient" : "Creator"} value={compact(snapshot.creator.amount)} />{!snapshot.sameRecipient && <Pair label="Platform" value={compact(snapshot.platform.amount)} />}<Pair label="Total owed" value={compact(snapshot.totalLiabilityAmount)} /><Pair label="PM claim backing" value={compact(snapshot.backingAmount)} /></dl><p className="mt-3 break-all text-[11px] text-mut">Creator: {snapshot.creator.account}</p><p className="mt-1 break-all text-[11px] text-mut">Platform: {snapshot.platform.account}</p></div>;
}
