// Token market stats, rendered: the pieces TokenCard and the token page header share, so a card
// and its page print the same figure the same way. Styling goes through the design system's own
// classes (chip-*, tile, label, num); this file only decides WHAT is said.
//
// Unknown is "–" with the reason in the tooltip, never 0 (lib/tokenStats.ts). A USD figure whose
// quote has no live USD reference prints in the quote's own units ("4.47 WBNB").
import clsx from "clsx";
import { TokenAvatar } from "./TokenAvatar";
import { fmtCompact, fmtUsdCompact } from "@/lib/format";
import { buyShare, type DevSold, type TokenStats } from "@/lib/tokenStats";

export const DASH = "-"; // (UI copy: a hyphen, never an en dash)

/** A money figure: USD when the reference read, else quote units, else "–" with the reason. */
export function money(
  s: TokenStats | null | undefined,
  usd: number | null | undefined,
  base: number | null | undefined,
  why: string | undefined,
  opts: { partial?: boolean } = {},
): { text: string; title: string; known: boolean } {
  if (!s) return { text: DASH, title: s === undefined ? "Market data is still being read for this token." : "Market data has not been read for this token yet.", known: false };
  const plus = opts.partial ? "+" : "";
  const lower = opts.partial ? " Only the newest trades were read, so this is a lower bound." : "";
  if (usd !== null && usd !== undefined && Number.isFinite(usd)) return { text: `${usd > 0 ? fmtUsdCompact(usd) : "$0"}${plus}`, title: `${s.source}.${lower}`, known: true };
  if (base !== null && base !== undefined && Number.isFinite(base)) {
    return {
      text: `${base > 0 ? fmtCompact(base) : "0"}${plus} ${s.quoteSymbol || s.pair.symbol}`,
      title: `No live USD price for ${s.quoteSymbol || s.pair.symbol}, so this is in ${s.quoteSymbol || s.pair.symbol}. ${s.source}.${lower}`,
      known: true,
    };
  }
  return { text: DASH, title: why || "Not available for this token.", known: false };
}

/** The LP pair asset's logo (WETH, USDC, STRK, a stock...). */
export function PairLogo({ s, size = 14 }: { s: TokenStats | null | undefined; size?: number }) {
  if (!s?.pair?.symbol) return null;
  return (
    <span title={`Paired with ${s.pair.symbol}`} className="inline-flex shrink-0">
      <TokenAvatar src={s.pair.logo} symbol={s.pair.symbol} address={s.pair.address || s.pair.symbol} size={size} />
    </span>
  );
}

/** Buys vs sells in the last 24h: counts and a green/red ratio bar. */
export function BuySellBar({ s, className }: { s: TokenStats | null | undefined; className?: string }) {
  const share = buyShare(s);
  const known = !!s && s.buys24h !== null && s.sells24h !== null;
  const title = !s
    ? "Market data is still being read for this token."
    : !known
      ? s.why.txns || "Trade history not available."
      : `${s.buys24h} buys and ${s.sells24h} sells in the last 24h${s.volumePartial ? " (newest trades only)" : ""}.`;
  return (
    <div className={clsx("min-w-0", className)} title={title}>
      <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
        <span className="font-mono text-up">{known ? `${s!.buys24h} buys` : `${DASH} buys`}</span>
        <span className="font-mono text-down">{known ? `${s!.sells24h} sells` : `${DASH} sells`}</span>
      </div>
      <div className="mt-1 flex h-1.5 overflow-hidden rounded-full bg-white/[0.07]" role="img" aria-label={title}>
        {share !== null && (
          <>
            <span className="h-full bg-up" style={{ width: `${(share * 100).toFixed(1)}%` }} />
            <span className="h-full bg-down" style={{ width: `${((1 - share) * 100).toFixed(1)}%` }} />
          </>
        )}
      </div>
    </div>
  );
}

const pct = (n: number) => (n >= 10 ? n.toFixed(0) : n >= 1 ? n.toFixed(1) : n.toFixed(2));

/** "Dev 3.2%" - the creator plus the wallets it funded in the launch tx. */
export function devHoldsChip(s: TokenStats | null | undefined, fallbackBps?: number): { text: string; title: string; cls: string } {
  const who = s ? (s.devWallets > 1 ? `The creator and ${s.devWallets - 1} wallet${s.devWallets === 2 ? "" : "s"} it funded in the launch transaction` : "The creator wallet") : "The creator wallet";
  const bps = s ? s.devHoldsBps : fallbackBps ?? null;
  if (bps === null || bps === undefined) return { text: `dev ${DASH}`, title: s?.why.devHolds || "Dev holdings are still being read.", cls: "chip-mut" };
  const p = bps / 100;
  return {
    text: `dev ${pct(p)}%`,
    title: `${who} hold${s && s.devWallets > 1 ? "" : "s"} ${pct(p)}% of the supply${s?.devLinkedUnread ? " (the launch transaction's other wallets could not be read, so this is the creator only)" : ""}.`,
    cls: p >= 10 ? "chip-bad" : p >= 5 ? "chip-warn" : "chip-mut",
  };
}

/** The red "Dev sold" flag, or null when the dev has not sold (or that is unknown). */
export function devSoldFlag(d: DevSold | null | undefined, quoteSymbol: string, devWallets: number): { text: string; title: string } | null {
  if (!d || !(d.tokens > 0)) return null;
  const when = d.lastAt ? new Date(d.lastAt * 1000).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "";
  return {
    text: `Dev sold ${pct(d.pctSupply)}%`,
    title:
      `${devWallets > 1 ? "The creator or a wallet it funded in the launch transaction" : "The creator"} sold ${fmtCompact(d.tokens)} tokens (${pct(d.pctSupply)}% of supply) ` +
      `in ${d.txs} sell${d.txs === 1 ? "" : "s"} for ${fmtCompact(d.base)} ${quoteSymbol}${when ? `, last on ${when}` : ""}. ` +
      "Tokens moved to a fresh wallet first and sold from there are not followed.",
  };
}

/** One labelled figure on the card (the design system's `tile`). */
export function StatTile({ label, value, title, icon, className }: { label: string; value: string; title: string; icon?: React.ReactNode; className?: string }) {
  return (
    <div className={clsx("tile min-w-0 !px-2", className)} title={title}>
      {/* tighter tracking: "LIQUIDITY" and a "$69.2K" value fit a third-width card tile (both were cut to "LIQUIDI…" / "$69.…") */}
      <div className="label truncate !text-[10px] !tracking-[0.04em]">{label}</div>
      <div className="mt-0.5 flex min-w-0 items-center gap-1 font-mono text-[12.5px] font-semibold tabular-nums text-white">
        {icon}
        <span className="truncate">{value}</span>
      </div>
    </div>
  );
}
