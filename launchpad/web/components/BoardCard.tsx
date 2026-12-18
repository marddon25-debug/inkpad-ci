"use client";
import { memo } from "react";
import Link from "next/link";
import { ChainLogo } from "./ChainLogo";
import { networkOf } from "@/lib/networks";
import clsx from "clsx";
import { Avatar, ProgressBar } from "./ui";
import { Sparkline } from "./Sparkline";
import { CaretUp, CaretDown } from "./icons";
import { readUsd } from "@/lib/usd";
import { getSector } from "@/lib/sectors";
import { fmtCount, fmtShortAge, fmtSignedPct, RISK_WORD, type BoardCard as Card, type RiskLevel } from "@/lib/client/board";

/**
 * One dense lifecycle card: enough to triage without opening anything.
 *
 * Every region has a RESERVED height - the tiles always render four cells, the buy/sell
 * bar always occupies its line, the flag strip is a fixed two rows, and the curve progress
 * row is decided by the lane (which never changes on a poll). So the background refresh
 * repaints numbers in place and never reflows a column somebody is reading.
 *
 * Unknown renders as "-", never as 0: before the market-data pass lands, "$0 volume" and
 * "we have not measured it yet" are different claims and only one of them is true.
 */

const SPARK_W = 92;
const SPARK_H = 26;
const MAX_FLAGS = 4;

// These live HERE, not beside the rest of the board's client helpers, because Tailwind
// scans ./app and ./components only: a class name written in lib/ never reaches the
// stylesheet, so the dot would render ringless and the chips untinted.
const RISK_DOT: Record<RiskLevel, string> = {
  ok: "bg-up ring-up/30",
  warn: "bg-warn ring-warn/30",
  bad: "bg-danger ring-danger/40",
  unknown: "bg-white/30 ring-white/10",
};

/** Flag severity to the app's four chip tones. */
const FLAG_CHIP: Record<RiskLevel, string> = {
  ok: "chip-ok",
  warn: "chip-warn",
  bad: "chip-bad",
  unknown: "chip-mut",
};

function Tile({ label, value, tone, title, children }: { label: string; value: string; tone?: string; title?: string; children?: React.ReactNode }) {
  return (
    <div className="min-w-0" title={title}>
      <div className="label text-[10px] tracking-[0.08em]">{label}</div>
      <div className={clsx("num mt-0.5 truncate text-xs font-semibold", tone ?? "text-fg")}>{value}</div>
      {children}
    </div>
  );
}

/** Buy/sell split for the 24h trades tile. Always occupies its line, so a card whose
 *  metrics arrive late does not grow by 6px under the cursor. */
function FlowBar({ buys, sells, known }: { buys: number; sells: number; known: boolean }) {
  const total = buys + sells;
  if (!known || total <= 0) return <div className="mt-1 h-1 rounded-full bg-white/[0.06]" />;
  return (
    <div className="mt-1 flex h-1 overflow-hidden rounded-full bg-white/[0.06]" title={`${buys} buys / ${sells} sells in 24h`}>
      <span className="bg-up" style={{ width: `${(buys / total) * 100}%` }} />
      <span className="flex-1 bg-down" />
    </div>
  );
}

function Body({ c, baseSymbol }: { c: Card; baseSymbol?: string }) {
  const m = c.metrics;
  const onCurve = c.mode === "CURVE" && !c.graduated;
  const riskWord = RISK_WORD[c.risk];
  const sector = getSector(c.sector);

  // Direction: the measured 24h change once it exists, otherwise the shape of the trend
  // line - and the number is only shown for the former, because the sparkline's window is
  // "every trade we have", which is not a claim worth putting a percentage on.
  const spark = c.spark.length > 1 ? c.spark : [c.priceBase, c.priceBase];
  const change = m ? m.priceChange24hPct : null;
  const rising = change !== null ? change >= 0 : spark[spark.length - 1] >= spark[0];
  const flat = change !== null ? Math.abs(change) < 0.05 : Math.abs(spark[spark.length - 1] - spark[0]) < Number.EPSILON;

  const flags = c.flags.slice(0, MAX_FLAGS);
  const hidden = c.flags.length - flags.length;

  // The headline market cap and the price are both `<quote units> * <the quote asset's USD
  // price>`. With that reference refused they are multiples of a fixed constant, and one of
  // these cards printed "$600.00" - the constant itself. `c.unread` is what says so; lib/usd.ts
  // is the one place that decides what to print. `-` stays reserved for a real zero.
  const unit = c.quoteSymbol || baseSymbol;
  const mcap = readUsd({ data: c, usd: c.mcapUsd, base: c.mcapBase, quoteSymbol: unit, emptyText: "-" });
  const price = readUsd({ data: c, usd: c.priceUsd, base: c.priceBase, quoteSymbol: unit, kind: "price", emptyText: "-" });
  // The 24h tile is the same product again. It reads "-" until the background pass covers the
  // token (`m === null` is UNKNOWN, not zero) and then obeys the same rule as the headline -
  // one card must not answer the same question two ways three lines apart.
  const vol = readUsd({ data: m ? c : null, usd: m?.volume24hUsd ?? 0, base: m?.volume24hBase ?? 0, quoteSymbol: unit, pendingText: "-" });
  const liq = readUsd({ data: m ? c : null, usd: m?.liquidityUsd ?? 0, base: m?.liquidityBase ?? 0, quoteSymbol: unit, pendingText: "-" });

  return (
    <Link href={c.href ?? `/token/${c.address}`} className="group block" title={c.name}>
      <article className="glass card-link p-3">
        {/* identity + headline number */}
        <div className="flex items-start gap-2.5">
          <span className="relative shrink-0">
            <Avatar address={c.address} symbol={c.symbol} size={36} logo={c.logo} />
            {c.chain && (
              <span className="absolute -bottom-1 -right-1 grid place-items-center rounded-full bg-ink p-[2px]" title={networkOf(c.chain)?.label ?? c.chain}>
                <ChainLogo bare chainKey={c.chain} color={networkOf(c.chain)?.color} label={networkOf(c.chain)?.label} size={14} />
              </span>
            )}
          </span>
          <div className="min-w-0 flex-1">
            <div className="truncate font-display text-sm font-bold leading-tight">{c.name}</div>
            <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[11px]">
              <span className="num shrink-0 font-semibold text-mut">${c.symbol}</span>
              <span className="shrink-0 text-white/20">·</span>
              <span className="truncate text-mut" title={sector.blurb}>
                {sector.label}
              </span>
              <span role="img" className={clsx("ml-auto h-1.5 w-1.5 shrink-0 rounded-full ring-2", RISK_DOT[c.risk])} title={riskTitle(c)} aria-label={`Risk: ${riskWord}`} />
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="num text-sm font-bold leading-tight" title={mcap.title || undefined}>
              {mcap.text}
            </div>
            <div className="mt-0.5 h-[18px]">
              {change === null ? (
                <span className="chip-mut" title="24h change lands with the market-data pass">
                  24h -
                </span>
              ) : flat ? (
                <span className="chip-mut">flat</span>
              ) : (
                <span className={clsx("chip", rising ? "border-up/30 bg-up/10 text-up" : "border-down/30 bg-down/10 text-down")}>
                  {rising ? <CaretUp size={10} /> : <CaretDown size={10} />} {fmtSignedPct(change)}
                </span>
              )}
            </div>
            <div className="mt-1 opacity-90">
              <Sparkline data={spark} up={rising} neutral={flat} width={SPARK_W} height={SPARK_H} />
            </div>
          </div>
        </div>

        {/* the numbers, four fixed cells */}
        <div className="mt-2 grid grid-cols-4 gap-2">
          <Tile label="vol 24h" value={vol.text} title={m ? `24h volume ${vol.text}, liquidity ${liq.text}${vol.title ? `. ${vol.title}` : ""}` : "No market data yet"}>
            <div className="mt-1 h-1" />
          </Tile>
          <Tile label="trades" value={m ? fmtCount(m.txns24h) : "-"} title={m ? `${m.buys24h} buys / ${m.sells24h} sells in 24h` : "No market data yet"}>
            <FlowBar buys={m?.buys24h ?? 0} sells={m?.sells24h ?? 0} known={!!m} />
          </Tile>
          <Tile
            label="holders"
            value={m && !m.holdersUnread ? fmtCount(m.holders) : "-"}
            title={m && m.sampledHolders > 0 ? `${m.sampledHolders} top holders sampled, ${m.youngHolderPct.toFixed(0)}% under 7 days old` : "Holder count from the chain explorer"}
          >
            <div className="mt-1 h-1" />
          </Tile>
          <Tile label="age" value={fmtShortAge(c.createdAt)} title={ageTitle(c)}>
            <div className="mt-1 h-1" />
          </Tile>
        </div>

        {/* safety strip - same thresholds the scan page uses, two reserved rows */}
        <div className="mt-2 flex h-[42px] flex-wrap content-start items-start gap-1 overflow-hidden">
          {flags.map((f) => (
            <span key={f.key} className={FLAG_CHIP[f.level]} title={f.note}>
              {f.label}
            </span>
          ))}
          {hidden > 0 && (
            <span className="chip-mut" title={c.flags.slice(MAX_FLAGS).map((f) => f.label).join(", ")}>
              +{hidden}
            </span>
          )}
        </div>

        {/* curve progress - the lane decides this row, so it never appears mid-poll */}
        {onCurve ? (
          <div className="mt-1.5">
            <div className="mb-1 flex items-center justify-between text-[11px]">
              <span className="text-mut">to graduation</span>
              <span className="num font-semibold text-acc2">{(c.progressBps / 100).toFixed(0)}%</span>
            </div>
            <ProgressBar bps={c.progressBps} />
          </div>
        ) : (
          <div className="mt-1.5 flex items-center justify-between text-[11px]">
            <span className="text-mut">price</span>
            <span className="num font-semibold" title={price.title || undefined}>
              {price.text}
            </span>
          </div>
        )}
      </article>
    </Link>
  );
}

function riskTitle(c: Card): string {
  const worst = c.flags.filter((f) => f.key !== "kyc" && f.level !== "ok").map((f) => f.label);
  const head = `Risk: ${RISK_WORD[c.risk]}.`;
  return `${head}${worst.length ? ` ${worst.join(", ")}.` : ""} Worst flag on this card, identity aside.`;
}

function ageTitle(c: Card): string {
  const launched = c.createdAt > 0 ? `Launched ${fmtShortAge(c.createdAt)} ago.` : "Launch time unavailable on this network.";
  return c.graduatedAt > 0 ? `${launched} Graduated ${fmtShortAge(c.graduatedAt)} ago.` : launched;
}

/** The fields this card draws. usePoll hands back freshly parsed objects on every tick, so
 *  identity comparison would never hit and every card in every column would re-render. */
function same(a: { c: Card; baseSymbol?: string }, b: { c: Card; baseSymbol?: string }): boolean {
  if (a.baseSymbol !== b.baseSymbol) return false;
  const x = a.c;
  const y = b.c;
  if (
    x.address !== y.address ||
    x.chain !== y.chain ||
    x.href !== y.href ||
    x.name !== y.name ||
    x.symbol !== y.symbol ||
    x.logo !== y.logo ||
    x.sector !== y.sector ||
    x.mode !== y.mode ||
    x.graduated !== y.graduated ||
    x.lane !== y.lane ||
    x.priceUsd !== y.priceUsd ||
    x.priceBase !== y.priceBase ||
    x.mcapUsd !== y.mcapUsd ||
    x.mcapBase !== y.mcapBase ||
    // A poll where a read STARTED or STOPPED coming back changes what this card CLAIMS, and
    // every number beside it can be identical across that change - the USD figures are the
    // same product either way, only their standing differs.
    (x.unread ?? []).join("|") !== (y.unread ?? []).join("|") ||
    x.progressBps !== y.progressBps ||
    x.createdAt !== y.createdAt ||
    x.graduatedAt !== y.graduatedAt ||
    x.quoteSymbol !== y.quoteSymbol ||
    x.risk !== y.risk ||
    x.enriched !== y.enriched ||
    x.flags.length !== y.flags.length
  ) {
    return false;
  }
  for (let i = 0; i < x.flags.length; i++) {
    if (x.flags[i].key !== y.flags[i].key || x.flags[i].level !== y.flags[i].level || x.flags[i].label !== y.flags[i].label) return false;
  }
  const p = x.metrics;
  const q = y.metrics;
  if ((p === null) !== (q === null)) return false;
  if (p && q) {
    if (
      p.volume24hUsd !== q.volume24hUsd ||
      p.volume24hBase !== q.volume24hBase ||
      p.liquidityBase !== q.liquidityBase ||
      p.txns24h !== q.txns24h ||
      p.buys24h !== q.buys24h ||
      p.sells24h !== q.sells24h ||
      p.priceChange24hPct !== q.priceChange24hPct ||
      p.holders !== q.holders ||
      p.holdersUnread !== q.holdersUnread ||
      p.liquidityUsd !== q.liquidityUsd ||
      p.topHolderPct !== q.topHolderPct ||
      p.youngHolderPct !== q.youngHolderPct ||
      p.sampledHolders !== q.sampledHolders
    ) {
      return false;
    }
  }
  const sa = x.spark;
  const sb = y.spark;
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return false;
  return true;
}

export const BoardCard = memo(Body, same);

/** Loading card: the real card's geometry, so the columns do not resize when data lands. */
export function BoardCardSkeleton({ curve = false }: { curve?: boolean }) {
  const bar = "skeleton rounded-md";
  return (
    <div className="glass p-3">
      <div className="flex items-start gap-2.5">
        <div className="skeleton h-9 w-9 shrink-0 rounded-2xl" />
        <div className="min-w-0 flex-1">
          <div className={`${bar} h-4 w-2/3`} />
          <div className={`${bar} mt-1 h-3 w-1/2`} />
        </div>
        <div className="shrink-0 space-y-1">
          <div className={`${bar} ml-auto h-4 w-14`} />
          <div className={`${bar} ml-auto h-[18px] w-12`} />
          <div className={`${bar} h-[26px] w-[92px]`} />
        </div>
      </div>
      <div className="mt-2 grid grid-cols-4 gap-2">
        {Array.from({ length: 4 }, (_, i) => (
          <div key={i}>
            <div className={`${bar} h-2.5 w-10`} />
            <div className={`${bar} mt-0.5 h-3.5 w-12`} />
            <div className="mt-1 h-1" />
          </div>
        ))}
      </div>
      <div className="mt-2 flex h-[42px] gap-1">
        <div className={`${bar} h-[19px] w-20`} />
        <div className={`${bar} h-[19px] w-14`} />
      </div>
      <div className="mt-1.5">{curve ? <div className={`${bar} h-6 w-full`} /> : <div className={`${bar} h-4 w-full`} />}</div>
    </div>
  );
}
