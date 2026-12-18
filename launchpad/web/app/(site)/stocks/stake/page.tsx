"use client";
// /stocks/stake - Stake to earn (owner 2026-11-01: "both dividends and staking pool, for all users"). Every Uni stock in
// one table: the real stock's dividend yield (a Uni token keeps it, staked or not, through its multiplier) plus the
// USDC staking APR per lock, and what is staked. Pick a row to stake it on the right; no wallet needed to look.
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { formatUnits } from "viem";
import { useReadContracts } from "wagmi";
import { mirrorDeployments, type MirrorStock } from "@/lib/mirrors";
import { MirrorLogo, fmtUsd, useMirrorBoard } from "@/components/mirrors/MirrorBits";
import { useDayQuotes } from "@/components/mirrors/MirrorMarket";
import { MirrorStake } from "@/components/mirrors/MirrorStake";
import { STAKING, poolApr, stakingAbi, stakingLive, type PoolRow } from "@/lib/client/staking";

const pct = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? "-" : `${(x * 100).toFixed(x >= 1 ? 0 : x > 0 && x < 0.001 ? 2 : 1)}%`);

export default function StakeToEarnPage() {
  const dep = mirrorDeployments()[0] ?? null;
  const stocks = useMemo(() => dep?.stocks ?? [], [dep]);
  const { byToken } = useMirrorBoard(dep?.chainId ?? null);
  const quote = useDayQuotes(stocks.map((s) => s.symbol));
  const live = stakingLive(dep?.chainId);
  const [selected, setSelected] = useState<MirrorStock | null>(stocks[0] ?? null);
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 30_000); return () => clearInterval(t); }, []);
  // /stocks/stake?a=TSLA opens on that stock
  useEffect(() => {
    const want = new URLSearchParams(window.location.search).get("a")?.toUpperCase();
    const hit = want ? stocks.find((x) => x.symbol.toUpperCase() === want || x.mirrorSymbol.toUpperCase() === want) : null;
    if (hit) setSelected(hit);
  }, [stocks]);

  const pools = useReadContracts({
    contracts: stocks.map((s) => ({ address: STAKING.address, abi: stakingAbi, chainId: STAKING.chainId, functionName: "pools" as const, args: [s.token] })),
    query: { enabled: live && stocks.length > 0, refetchInterval: 20_000 },
  });
  const priceOf = (s: MirrorStock) => byToken.get(s.token.toLowerCase())?.priceUsd ?? quote(s.symbol)?.last ?? null;
  const rows = stocks.map((s, i) => {
    const p = pools.data?.[i]?.result as PoolRow | undefined;
    const px = priceOf(s);
    const div = quote(s.symbol)?.divYield ?? null;
    const best = live ? poolApr(p, 2, px, s.decimals, now) : null;
    const low = live ? poolApr(p, 0, px, s.decimals, now) : null;
    const stakedUsd = p && px ? Number(formatUnits(p[6], s.decimals)) * px : null;
    return { s, p, px, div, low, best, total: best == null && div == null ? null : (best ?? 0) + (div ?? 0), stakedUsd };
  });
  const tvl = rows.reduce((a, r) => a + (r.stakedUsd ?? 0), 0);
  const perDay = rows.reduce((a, r) => a + (r.p && Number(r.p[2]) > now ? (Number(r.p[4]) / 1e24) * 86_400 : 0), 0);

  if (!dep || !selected) return <div className="mx-auto max-w-[1320px] py-20 text-center text-mut">Uni stocks are not live on this network yet.</div>;

  return (
    <div className="mx-auto w-full max-w-[1320px]">
      <div className="mb-5 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-display text-[26px] font-semibold tracking-tight text-white">Stake to earn</h1>
          <p className="mt-1 max-w-xl text-[13px] text-mut">
            Lock a Uni stock, keep its dividends and earn USDC. Longer locks earn more.
          </p>
        </div>
        <div className="flex gap-3">
          <div className="rounded-2xl border border-white/[0.06] bg-white/[0.02] px-4 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-mut">Total staked</div>
            <div className="font-mono text-[15px] font-semibold text-white">{live ? fmtUsd(tvl) : "-"}</div>
          </div>
          <div className="rounded-2xl border border-white/[0.06] bg-white/[0.02] px-4 py-2.5">
            <div className="text-[10px] font-semibold uppercase tracking-[0.14em] text-mut">USDC rewards</div>
            <div className="font-mono text-[15px] font-semibold text-emerald-300">{live && perDay > 0 ? `${fmtUsd(perDay)}/day` : "-"}</div>
          </div>
        </div>
      </div>

      {!live && (
        <div className="mb-4 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] p-3 text-[12px] text-amber-100">
          Staking opens soon. Until then, holding a Uni stock already earns its dividends.
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_400px]">
        <div className="glass overflow-hidden p-2">
          <table className="w-full text-[12px]">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-[0.12em] text-mut">
                <th className="px-2.5 py-2 font-semibold">Stock</th>
                <th className="px-2 py-2 text-right font-semibold">Dividends</th>
                <th className="hidden px-2 py-2 text-right font-semibold sm:table-cell">USDC APR</th>
                <th className="px-2 py-2 text-right font-semibold">Total</th>
                <th className="hidden px-2.5 py-2 text-right font-semibold md:table-cell">Staked</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const on = r.s.token === selected.token;
                return (
                  <tr key={r.s.token} onClick={() => { setSelected(r.s); if (window.innerWidth < 1024) document.getElementById("stake")?.scrollIntoView({ behavior: "smooth" }); }}
                    className={clsx("cursor-pointer border-t border-white/[0.04] transition", on ? "bg-white/[0.06]" : "hover:bg-white/[0.03]")}>
                    <td className="px-2.5 py-2">
                      <span className="flex items-center gap-2.5">
                        <MirrorLogo a={r.s} size={28} brand />
                        <span className="min-w-0">
                          <span className="block font-semibold text-white">{r.s.mirrorSymbol}</span>
                          <span className="block truncate text-[11px] text-mut">{r.s.name}</span>
                        </span>
                      </span>
                    </td>
                    <td className="px-2 py-2 text-right font-mono tabular-nums text-white">{pct(r.div)}</td>
                    <td className="hidden px-2 py-2 text-right font-mono tabular-nums text-white sm:table-cell">
                      {r.best == null ? "-" : r.best === 0 ? "0%" : `${pct(r.low)} to ${pct(r.best)}`}
                    </td>
                    <td className="px-2 py-2 text-right font-mono font-semibold tabular-nums text-emerald-300">{r.total == null ? "-" : `up to ${pct(r.total)}`}</td>
                    <td className="hidden px-2.5 py-2 text-right font-mono tabular-nums text-mut md:table-cell">{live ? fmtUsd(r.stakedUsd) : "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="px-2.5 pb-1.5 pt-2.5 text-[11px] text-mut">
            APR moves with how much is staked.
          </p>
        </div>

        <div className="lg:sticky lg:top-4 lg:self-start">
          {live ? (
            <MirrorStake dep={dep} selected={selected} priceOf={priceOf} divYield={quote(selected.symbol)?.divYield} buyHref={`/stocks/arc?a=${selected.symbol}`} />
          ) : (
            <div className="glass p-5 text-[13px] text-mut">
              Want {selected.mirrorSymbol} now? <Link href={`/stocks/arc?a=${selected.symbol}`} className="font-semibold text-emerald-300">Buy it on Arc</Link>; its dividends start at once.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
