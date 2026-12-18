"use client";
import { Users } from "./icons";
import { InfoTip } from "./ui";
import { fmtAge, fmtCompact, shortAddr } from "@/lib/format";
import { AddrName } from "@/components/AddrName";
import { isUnread, UNREAD_HOLDERS } from "@/lib/unread";
import type { MarketData } from "@/lib/server/marketdata";

/** The same sentence the page header puts on its own "-", so hovering either one answers the
 *  same question the same way. */
const UNREAD_TITLE = `Not read: ${UNREAD_HOLDERS}. Not a measurement of zero.`;

// Holder analytics: count, average wallet age (an investor-protection signal - a launch
// bought entirely by brand-new wallets is a bundle/snipe tell), and how concentrated the
// supply is. Data from Blockscout (keyless).
// `labels`: lowercase address -> tag (e.g. an Arc launch's allocation wallets and vault), so a
// wallet that was handed supply at launch is never read as a buyer.
export function HoldersPanel({ market, explorer, labels }: { market: MarketData; explorer?: string; labels?: Record<string, string> }) {
  // THE INDEX ITSELF DID NOT ANSWER, which is not the same as a token nobody holds. This panel
  // already rendered "-" for it - by guarding on the falsy VALUE, which meant it also said "-"
  // about a token that genuinely has no holders, and said nothing at all about which of the two
  // it was looking at. The header on the same page did not even do that: it called
  // `fmtCompact(0)` and printed "0". `market.unread` is what makes the two agree, and what lets
  // this panel say why. See lib/unread.ts.
  const blind = isUnread(market, UNREAD_HOLDERS);
  const young = !blind && market.youngHolderPct >= 50 && market.sampledHolders > 1;
  const ageColor = market.avgHolderAgeDays > 0 && market.avgHolderAgeDays < 7 ? "text-warn" : "text-fg";
  const link = (a: string) => (explorer ? `${explorer}/address/${a}` : undefined);

  const top = market.topHolders;
  const topSum = top.reduce((s, h) => s + h.pct, 0);
  const rest = Math.max(0, 100 - topSum);
  // concentration bar: each top wallet as its own slice, fading out, then the float
  const seg = (i: number) => `rgb(var(--acc-rgb) / ${(0.95 - i * 0.13).toFixed(2)})`;

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between">
        <span className="label flex items-center gap-1.5">
          <Users size={12} /> Holders
        </span>
        <span className={`num text-sm font-bold ${blind ? "text-mut" : "text-fg"}`} title={blind ? UNREAD_TITLE : undefined}>
          {blind || !market.holders ? "-" : fmtCompact(market.holders)}
        </span>
      </div>

      {/* The reason, once, at the top - so the three "-" below are read as one unanswered
          question rather than three findings about this token. */}
      {blind && (
        <p className="mt-2 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2 py-1.5 text-[11px] leading-snug text-mut">
          {market.holdersNote ?? <>Not read: {UNREAD_HOLDERS}. Nothing here is a measurement, and none of it means zero holders.</>}
        </p>
      )}

      <div className="mt-3 grid grid-cols-2 gap-2">
        <div className="tile">
          <div className="label flex items-center gap-1">
            Avg wallet age
            <InfoTip text="Time since each top holder's first on-chain tx. Pools and contracts excluded." />
          </div>
          <div className={`num text-sm font-semibold ${blind ? "text-mut" : ageColor}`} title={blind ? UNREAD_TITLE : undefined}>
            {blind || !market.avgHolderAgeDays ? "-" : fmtAge(market.avgHolderAgeDays)}
          </div>
        </div>
        <div className="tile">
          <div className="label">Top holder</div>
          <div className={`num text-sm font-semibold ${blind ? "text-mut" : "text-fg"}`} title={blind ? UNREAD_TITLE : undefined}>
            {!blind && market.topHolderPct > 0 ? `${market.topHolderPct.toFixed(1)}%` : "-"}
          </div>
        </div>
      </div>

      {young && (
        <p className="mt-2 rounded-lg border border-warn/30 bg-warn/10 px-2 py-1.5 text-[11px] leading-snug text-warn">
          {market.youngHolderPct.toFixed(0)}% of top holders are under 7d old - a bundling or sniping tell.
        </p>
      )}

      {top.length > 0 && (
        <div className="mt-3">
          {/* supply concentration at a glance: top wallets vs the float */}
          <div className="mb-2 flex items-center justify-between text-[11px]">
            <span className="text-mut">
              Top {top.length} hold <b className="num text-fg">{topSum.toFixed(1)}%</b>
            </span>
            <span className="text-mut">share · age</span>
          </div>
          <div className="flex h-2 w-full overflow-hidden rounded-full bg-white/[0.06]">
            {top.map((h, i) => (
              <span key={h.address} title={`${shortAddr(h.address)} ${h.pct.toFixed(2)}%`} style={{ width: `${h.pct}%`, background: seg(i) }} className="h-full" />
            ))}
            <span style={{ width: `${rest}%` }} title={`float ${rest.toFixed(1)}%`} className="h-full bg-white/[0.06]" />
          </div>

          <ul className="mt-2 space-y-1">
            {top.map((h, i) => (
              <li key={h.address} className="flex items-center gap-2 font-mono text-[11px]">
                <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: seg(i) }} />
                {link(h.address) ? (
                  <a href={link(h.address)} target="_blank" rel="noreferrer" className="text-mut transition hover:text-acc">
                    <AddrName address={h.address} />
                  </a>
                ) : (
                  <span className="text-mut"><AddrName address={h.address} /></span>
                )}
                {labels?.[h.address.toLowerCase()] && <span className="rounded border border-warn/40 px-1 text-[10px] text-warn">{labels[h.address.toLowerCase()]}</span>}
                <span className="ml-auto tabular-nums text-fg">{h.pct.toFixed(2)}%</span>
                <span className="w-8 text-right tabular-nums text-mut">{h.ageDays ? fmtAge(h.ageDays) : "-"}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
