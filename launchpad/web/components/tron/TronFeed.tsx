"use client";
// Latest launches on the UniPad Tron pad, newest first, with curve progress. Built from the
// pad's events (Launched, CurveConfigured, CurveTrade, Graduated) in the browser: TronGrid is
// CORS-open and its keyless budget is per IP, so each visitor spends their own.
import { useEffect, useState } from "react";
import Link from "next/link";
import { tronExplorerUrl, type TronConfig } from "@/lib/chains";
import { shortTron } from "@/lib/tron/address";
import { readFeed, padStartMs, type FeedItem } from "@/lib/tron/events";
import { gridFor } from "@/lib/tron/grid";
import { readPadInfo } from "@/lib/tron/pad";
import { ProgressBar } from "@/components/ui";
import { usd, useNativeUsd } from "@/components/dev/devUi";
import { fmtPrice, timeAgo } from "@/lib/format";
import { visibleInterval } from "@/lib/client/visibleInterval";

export function TronFeed({ cfg, tick = 0, limit = 30 }: { cfg: TronConfig; tick?: number; limit?: number }) {
  const [state, setState] = useState<{ items?: FeedItem[]; complete?: boolean; error?: string } | null>(null);
  const px = useNativeUsd("TRX")?.usd ?? 0;

  useEffect(() => {
    let live = true;
    const grid = gridFor(cfg.fullHost);
    const read = async () => {
      try {
        const info = await readPadInfo(grid, cfg.pad);
        const since = await padStartMs(grid, cfg.fromBlock);
        const r = await readFeed(grid, cfg.pad, { sinceMs: since, defaultVirtualBase: info.defaultVirtualBase });
        if (live) setState({ items: r.items, complete: r.complete });
      } catch (e) {
        if (live) setState((p) => ({ items: p?.items, complete: p?.complete, error: e instanceof Error ? e.message : String(e) }));
      }
    };
    void read();
    const t = visibleInterval(read, 60_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg.fullHost, cfg.pad, cfg.fromBlock, tick]);

  const items = state?.items?.slice(0, limit) ?? null;
  return (
    <section className="glass space-y-3 p-4" aria-labelledby="tron-feed">
      <div className="flex items-center justify-between">
        <h2 id="tron-feed" className="font-medium">Latest launches on {cfg.label}</h2>
        <a className="tap text-xs text-acc hover:underline" href={tronExplorerUrl(cfg, "address", cfg.pad)} target="_blank" rel="noreferrer">Pad ↗</a>
      </div>
      {!state ? <p className="text-sm text-mut">Reading the pad&apos;s launches…</p>
        : !items || items.length === 0 ? <p className="text-sm text-mut">{state.error ? `Couldn't read launches (${state.error}).` : "No launches yet. Be the first."}</p>
          : (
            <ul className="divide-y divide-line">
              {items.map((it) => (
                <li key={it.token} className="py-2.5">
                  <Link href={`/token/${it.token}?chain=${cfg.key}`} className="block space-y-1.5 rounded-lg px-1 transition hover:bg-white/[0.03]">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="min-w-0 truncate"><span className="font-semibold">{it.name}</span> <span className="text-mut">${it.symbol}</span></span>
                      <span className="shrink-0 text-xs text-mut tabular-nums">
                        {fmtPrice(it.priceTrx)} TRX{px > 0 ? ` · mcap ${usd(it.mcapTrx * px)}` : ` · mcap ${Math.round(it.mcapTrx).toLocaleString("en-US")} TRX`}
                      </span>
                    </div>
                    <ProgressBar bps={it.progressBps} />
                    <div className="flex justify-between text-[11px] text-mut">
                      <span>{it.graduated ? "Graduated to SunSwap" : `${(it.progressBps / 100).toFixed(1)}% to graduation`} · {it.trades} trade{it.trades === 1 ? "" : "s"}</span>
                      <span>by <span className="font-mono">{shortTron(it.creator)}</span> · {timeAgo(it.timestamp)}</span>
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
      {state?.error && items && items.length > 0 && <p className="text-[11px] text-mut">Couldn&apos;t refresh ({state.error}); showing the last read.</p>}
      {state && state.complete === false && <p className="text-[11px] text-mut">Showing the most recent part of the history.</p>}
      <p className="text-[10px] text-mut">Confirmed events only: a launch or trade appears about a minute after it lands.</p>
    </section>
  );
}
