"use client";
// Latest launches on the UniPad Stellar pad, newest first, with curve progress and market cap
// (live pad views via /api/stellar/markets).
import { useEffect, useState } from "react";
import Link from "next/link";
import { stellarExplorerUrl, type StellarConfig } from "@/lib/chains";
import { ProgressBar } from "@/components/ui";
import { usd, useNativeUsd, liveUsd } from "@/components/dev/devUi";
import { fmtPrice, timeAgo } from "@/lib/format";
import { withBase, siteAsset } from "@/lib/basePath";
import { visibleInterval } from "@/lib/client/visibleInterval";

interface FeedMarket {
  market: { id: number; token: string; graduated: boolean; trades: number; createdAt: number; creator: string };
  meta: { name: string; symbol: string; icon: string };
  derived: { priceXlm: number; mcapXlm: number; progressBps: number };
}

export function StellarFeed({ cfg, limit = 50 }: { cfg: StellarConfig; limit?: number }) {
  const [st, setSt] = useState<{ count?: number; markets?: FeedMarket[]; error?: string } | null>(null);
  const px = liveUsd(useNativeUsd("XLM")); // 0 unless a LIVE price answered (never the fixed anchor)
  useEffect(() => {
    let live = true;
    setSt(null);
    const read = () => fetch(withBase(`/api/stellar/markets?chain=${cfg.key}&limit=${limit}`), { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        if (live) setSt({ count: j.count, markets: j.markets });
      })
      .catch((e) => { if (live) setSt((p) => ({ ...p, error: e instanceof Error ? e.message : String(e) })); });
    void read();
    const t = visibleInterval(read, 30_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg.key, limit]);

  return (
    <section className="glass space-y-3 p-4" aria-labelledby="stl-feed" data-testid="stl-feed">
      <div className="flex items-center justify-between">
        <h2 id="stl-feed" className="font-medium">Latest launches on {cfg.label}{st?.count !== undefined ? ` · ${st.count}` : ""}</h2>
        <a className="tap text-xs text-acc hover:underline" href={stellarExplorerUrl(cfg, "contract", cfg.padId)} target="_blank" rel="noreferrer">Pad ↗</a>
      </div>
      {!st ? <p className="text-sm text-mut">Reading the pad&apos;s launches…</p>
        : !st.markets ? <p className="text-sm text-mut">Couldn&apos;t read launches ({st.error}).</p>
          : st.markets.length === 0 ? <p className="text-sm text-mut">No launches yet. Be the first.</p> : (
            <ul className="divide-y divide-line">
              {st.markets.map((it) => (
                <li key={it.market.token} className="py-2.5">
                  <Link href={`/token/${it.market.token}?chain=${cfg.key}`} className="flex items-center gap-3 rounded-lg px-1 transition hover:bg-white/[0.03]">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    {/^https:\/\//.test(it.meta.icon) ? <img src={siteAsset(it.meta.icon)} alt="" className="h-9 w-9 shrink-0 rounded-lg object-cover" onError={(e) => (e.currentTarget.style.visibility = "hidden")} /> : <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-acc/15 text-xs font-bold text-acc">{it.meta.symbol.slice(0, 2)}</span>}
                    <span className="min-w-0 flex-1 space-y-1.5">
                      <span className="flex items-center justify-between gap-2 text-sm">
                        <span className="min-w-0 truncate"><span className="font-semibold">{it.meta.name}</span> <span className="text-mut">${it.meta.symbol}</span></span>
                        <span className="shrink-0 text-xs text-mut tabular-nums">
                          {it.market.graduated ? "Soroswap" : `${fmtPrice(it.derived.priceXlm)} XLM`} · mcap {px > 0 ? usd(it.derived.mcapXlm * px) : `${Math.round(it.derived.mcapXlm).toLocaleString("en-US")} XLM`}
                        </span>
                      </span>
                      <ProgressBar bps={it.derived.progressBps} />
                      <span className="flex justify-between text-[11px] text-mut">
                        <span>{it.market.graduated ? "Graduated · LP locked forever" : `${(it.derived.progressBps / 100).toFixed(1)}% to graduation`} · {it.market.trades} trade{it.market.trades === 1 ? "" : "s"}</span>
                        <span>#{it.market.id} · {timeAgo(Number(it.market.createdAt))}</span>
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
      {st?.markets && st.error && <p className="text-[11px] text-mut">Couldn&apos;t refresh ({st.error}); showing the last read.</p>}
    </section>
  );
}
