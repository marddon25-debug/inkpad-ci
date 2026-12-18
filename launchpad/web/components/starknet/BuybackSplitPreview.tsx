"use client";
// STARKPad v7 fee split preview (holders + buyback-and-burn), shown on the launch form only with
// NEXT_PUBLIC_STARKPAD_BUYBACK=1. Informational until the v7 contracts are deployed (lib/starknet/v7.json).
import { BUYBACK_GUARDS, DEFAULT_SPLIT, splitBps } from "@/lib/starknet/v7";

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 ? 2 : 0)}%`;

/** holdersBps / buybackBps: the launch's choice (bps of the base); the contracts' default split when not given.
 *  marketingBps: the fee split's marketing-wallet bucket (lib/starknet/feeSplit.ts), taken out of the creator's part. */
export function BuybackSplitPreview({ baseBps, platformBps, taxBps, holdersBps = DEFAULT_SPLIT.holdersBps, buybackBps = DEFAULT_SPLIT.buybackBps, marketingBps = 0 }: { baseBps: number; platformBps: number; taxBps: number; holdersBps?: number; buybackBps?: number; marketingBps?: number }) {
  const s = splitBps(baseBps, holdersBps, buybackBps);
  const marketing = Math.min(s.creator, Math.floor((baseBps * marketingBps) / 10000));
  const total = baseBps + platformBps + taxBps;
  const rows: [string, number, string][] = [
    ["Holder rewards", s.holders, "paid in the pair's coin, streamed over 24 h"],
    ["Buyback & burn", s.buyback, "buys this token in its own pool, sends it to 0xdead"],
    ...(marketing > 0 ? [["Marketing wallet", marketing, "paid to the marketing wallet you set"] as [string, number, string]] : []),
    ["Creator", s.creator - marketing + taxBps, taxBps ? "incl. the creator tax" : ""],
    ["STARKPad", platformBps, "platform fee, on chain"],
  ];
  return (
    <div className="mt-3 rounded-xl border border-white/[0.08] p-3" data-buyback-split>
      <span className="text-[10.5px] uppercase tracking-wide text-mut">Every trade pays {pct(total)}, split on chain</span>
      <ul className="mt-2 space-y-1 text-xs">
        {rows.map(([k, v, note]) => (
          <li key={k} className="flex items-baseline justify-between gap-2">
            <span className="text-fg">{k}{note ? <span className="ml-1 text-[10.5px] text-mut">{note}</span> : null}</span>
            <span className="num font-semibold text-fg">{pct(v)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[10.5px] text-mut">
        Buybacks run at most every {BUYBACK_GUARDS.minIntervalSec / 60} min, move the price at most {BUYBACK_GUARDS.maxImpactPricePct}% per run and skip while the price is more than {BUYBACK_GUARDS.bandPricePct.toFixed(0)}% above the last run. Nobody, STARKPad included, can redirect the holder or buyback share; the split is locked forever at launch. Wallets holding 0.1%+ of $STARKPAD can buy in a short early window before the public launch.
      </p>
    </div>
  );
}
