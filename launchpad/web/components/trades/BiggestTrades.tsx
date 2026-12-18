"use client";
// "Biggest buys" (and sells) in the last 24 h / 6 h, from the token's own landed trades (lib/bigTrades.ts).
// Only trades with a known USD value rank; an unknown one is never shown as big.
import { useMemo, useState } from "react";
import clsx from "clsx";
import { biggestTrades } from "@/lib/bigTrades";
import { fmtCompact, fmtUsdCompact, shortAddr, timeAgo } from "@/lib/format";
import { ExternalLink } from "@/components/icons";

type Row = { time: number; side: "buy" | "sell"; tokenAmount: number; trader?: string; txHash?: string };

export function BiggestTrades<T extends Row>({ trades, usdOf, symbol, txUrl, addrUrl, className }: {
  trades: readonly T[];
  usdOf: (t: T) => number | null;
  symbol: string;
  txUrl?: (hash: string) => string | null | undefined;
  addrUrl?: (addr: string) => string | null | undefined;
  className?: string;
}) {
  const [win, setWin] = useState<24 | 6>(24);
  const [side, setSide] = useState<"buy" | "sell">("buy");
  // now, rounded to the minute: the list is stable between renders and still moves on
  const now = Math.floor(Date.now() / 60_000) * 60;
  const top = useMemo(() => biggestTrades(trades, side, win * 3600, now, usdOf, 8), [trades, side, win, now, usdOf]);
  const chip = (on: boolean) => clsx("rounded-md px-2 py-0.5", on ? "bg-white/10 text-fg" : "text-mut hover:text-fg");
  return (
    <section className={clsx("glass space-y-2 p-3", className)} aria-label={`Biggest ${side}s`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Biggest {side === "buy" ? "buys" : "sells"}</span>
        <div className="ml-auto flex rounded-lg border border-white/[0.08] p-0.5 text-[11px]">
          <button type="button" aria-pressed={side === "buy"} onClick={() => setSide("buy")} className={chip(side === "buy")}>Buys</button>
          <button type="button" aria-pressed={side === "sell"} onClick={() => setSide("sell")} className={chip(side === "sell")}>Sells</button>
        </div>
        <div className="flex rounded-lg border border-white/[0.08] p-0.5 text-[11px]">
          {([24, 6] as const).map((h) => <button key={h} type="button" aria-pressed={win === h} onClick={() => setWin(h)} className={chip(win === h)}>{h}h</button>)}
        </div>
      </div>
      {top.length === 0 ? (
        <p className="py-2 text-center text-[12px] text-mut">No {side}s with a known USD value in the last {win} hours.</p>
      ) : (
        <ol className="space-y-1">
          {top.map(({ t, usd }, i) => {
            const tx = t.txHash ? txUrl?.(t.txHash) : null;
            const who = t.trader ? addrUrl?.(t.trader) : null;
            return (
              <li key={`${t.txHash}:${i}`} className="flex items-center gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
                <span className="w-4 shrink-0 text-mut">{i + 1}</span>
                <span className={clsx("w-16 shrink-0 font-mono font-semibold", side === "buy" ? "text-up" : "text-down")}>{fmtUsdCompact(usd)}</span>
                <span className="min-w-0 flex-1 truncate font-mono text-mut">{fmtCompact(t.tokenAmount)} {symbol}</span>
                {t.trader ? (who ? <a href={who} target="_blank" rel="noreferrer" className="shrink-0 font-mono text-mut hover:text-acc">{shortAddr(t.trader)}</a> : <span className="shrink-0 font-mono text-mut">{shortAddr(t.trader)}</span>) : null}
                {tx ? <a href={tx} target="_blank" rel="noreferrer" className="shrink-0 whitespace-nowrap text-right text-mut hover:text-acc" title="View transaction">{timeAgo(t.time)}<ExternalLink size={11} className="ms-0.5 inline-block align-[-1px]" aria-hidden /></a> : <span className="shrink-0 whitespace-nowrap text-right text-mut">{timeAgo(t.time)}</span>}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
