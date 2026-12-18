// The shareable P&L card of a wallet's position in one token (owner 2026-12-14: "the pnl with logo and their
// referral link ... show them they can earn 20% on referrals from fees"). Pure text and link rules; the picture is
// drawn in the browser (components/starknet/PnlShareSheet.tsx). Figures come from lib/starknet/myPosition.ts
// (landed trades only); an unknown value is "-", never 0.
import { SN_REFERRAL_PCT } from "./referral";

export const PNL_CARD_W = 1200, PNL_CARD_H = 675;
/** The line above the card. */
export const PNL_REFERRAL_LINE = `Earn ${SN_REFERRAL_PCT}% of the trading fees your referrals pay. Your link is on the card.`;

/** The token's page with the sharer's referral code (captured site-wide by ReferralCapture; a full felt only). */
export function pnlShareLink(origin: string, basePath: string, token: string, refFelt: string): string {
  const page = `${origin.replace(/\/$/, "")}${basePath}/terminal/${token}?chain=starknet`;
  return /^0x[0-9a-f]{43,64}$/i.test(refFelt) ? `${page}&ref=${refFelt}` : page;
}
/** The link as printed on the card: no scheme, the long code shortened in the middle (the real link is shared beside it). */
export function pnlLinkLabel(link: string): string {
  const s = link.replace(/^https?:\/\//, "");
  const m = /^([^/]+).*[?&]ref=(0x[0-9a-f]+)$/i.exec(s);
  return m ? `${m[1]}  ·  ref ${m[2].slice(0, 6)}…${m[2].slice(-4)}` : s.split("/")[0];
}

export type PnlCardIn = { symbol: string; held: boolean; pnlUsd: number | null; pnlPct: number | null; valueUsd: number | null; avgCostUsd: number | null; priceUsd: number | null; realizedUsd: number | null };
export type PnlCardModel = { title: string; label: string; pct: string; usd: string; tone: "up" | "down" | "flat"; stats: { k: string; v: string }[] };

const usd = (n: number | null, sign = false): string => {
  if (n === null || !Number.isFinite(n)) return "-";
  const a = Math.abs(n), s = n < 0 ? "-" : sign && n > 0 ? "+" : "";
  const body = a >= 1_000_000 ? `${(a / 1_000_000).toFixed(2)}M` : a >= 10_000 ? `${(a / 1000).toFixed(1)}K` : a >= 1 ? a.toFixed(2) : a === 0 ? "0.00" : a.toFixed(Math.min(14, 2 - Math.floor(Math.log10(a)))); // (under $1: three significant digits, never 1.2e-7)
  return `${s}$${body}`;
};
const pct = (n: number | null): string => (n === null || !Number.isFinite(n) ? "-" : `${n > 0 ? "+" : ""}${Math.abs(n) >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(Math.abs(n) >= 100 ? 0 : 1)}%`);

export function pnlCardModel(i: PnlCardIn): PnlCardModel {
  const tone = i.pnlUsd === null || i.pnlUsd === 0 ? "flat" : i.pnlUsd > 0 ? "up" : "down";
  return {
    title: `$${i.symbol.replace(/^\$/, "").slice(0, 14)}`,
    label: i.held ? "Unrealized PnL" : "Total PnL",
    pct: pct(i.pnlPct),
    usd: usd(i.pnlUsd, true),
    tone,
    stats: [
      { k: "Avg cost", v: usd(i.avgCostUsd) },
      { k: "Price now", v: usd(i.priceUsd) },
      { k: i.held ? "Position" : "Realized", v: i.held ? usd(i.valueUsd) : usd(i.realizedUsd, true) },
    ],
  };
}
/** The words shared beside the picture: the figure the user chose to show, never a promise of a return. */
export const pnlShareText = (m: PnlCardModel): string => `${m.title} on STARKPad: ${m.pct === "-" ? m.usd : m.pct} ${m.label}`;
