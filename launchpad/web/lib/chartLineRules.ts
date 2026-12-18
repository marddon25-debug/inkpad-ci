// ORDER LINES ON THE CHART: the pure rules (no DOM, no React), shared by components/chart/OrderLineTools.tsx,
// components/PriceChart.tsx and the order forms that publish lines (lib/client/chartLines.ts).
//   - which gestures the chart itself takes (a phone's chart never captures the wheel / page scroll)
//   - the guard: a stop-loss sits below and a take-profit above the current price of a long position
//   - the drag readout: price, % from the current price, estimated profit or loss for the position
//   - which line a press picks, and what a typed price means
// Prices are USD per token throughout; the chart scales them to the unit it shows.

/** The touch handle's hit height (px): the smallest target a finger hits reliably. */
export const HANDLE_PX = 44;
/** A press that moved less than this (px) is a tap (opens the exact-price box), not a drag. */
export const TAP_SLOP_PX = 4;
/** How near (px) a mouse press must be to a line to pick it up straight off the plot. */
export const MOUSE_REACH_PX = 7;

/** below / above: where the trigger must sit against the current price. sl = below, tp = above (a long position). */
export type LineGuard = "sl" | "tp" | "below" | "above";

/** The position a line would close, for the estimated profit or loss. */
export interface LinePos {
  /** whole tokens this line sells when it fires */
  tokens: number;
  /** what those tokens cost (USD), when known; without it the estimate compares with their value now */
  costUsd?: number;
}

export interface ChartGestures {
  handleScroll: { mouseWheel: boolean; pressedMouseMove: boolean; horzTouchDrag: boolean; vertTouchDrag: boolean };
  handleScale: { mouseWheel: boolean; pinch: boolean; axisPressedMouseMove: boolean; axisDoubleClickReset: boolean };
}
/**
 * What the chart takes for itself. A vertical finger drag always scrolls the PAGE (vertTouchDrag off). On a touch-first
 * device (`coarse`: a phone or tablet) the wheel is left to the page too: the chart fills most of a phone screen, and a
 * chart that swallows every scroll gesture over it traps the visitor above the tape. Pinch and a sideways drag still
 * zoom and pan there.
 */
export function chartGestures(coarse: boolean): ChartGestures {
  return {
    handleScroll: { mouseWheel: !coarse, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
    handleScale: { mouseWheel: !coarse, pinch: true, axisPressedMouseMove: true, axisDoubleClickReset: true },
  };
}

const fmtNow = (n: number) => (n >= 1 ? n.toLocaleString("en-US", { maximumFractionDigits: 2 }) : Number(n.toPrecision(4)).toString());

/** Why `priceUsd` is not allowed for this line, or null when it is. `nowUsd` unknown (0) = nothing to compare: allowed. */
export function guardLine(guard: LineGuard | undefined, priceUsd: number, nowUsd: number, show: (usd: number) => string = (v) => `$${fmtNow(v)}`): string | null {
  if (!Number.isFinite(priceUsd) || !(priceUsd > 0)) return "Enter a price above zero.";
  if (!guard || !(nowUsd > 0)) return null;
  const below = guard === "sl" || guard === "below";
  if (below ? priceUsd < nowUsd : priceUsd > nowUsd) return null;
  const at = show(nowUsd);
  if (guard === "sl") return `A stop-loss must be below the current price (${at}) for a long position.`;
  if (guard === "tp") return `A take-profit must be above the current price (${at}) for a long position.`;
  return `This order's price must be ${below ? "below" : "above"} the current price (${at}).`;
}

export interface LineReadout {
  /** % from the current price (null when the current price is unknown) */
  pct: number | null;
  /** estimated profit (+) or loss (-) in USD if the line fires there (null when the position is unknown) */
  pnlUsd: number | null;
  /** what the estimate is measured against */
  basis: "cost" | "now" | null;
}
/** The numbers shown while a line is dragged. Unknown stays null (rendered "-"), never 0. */
export function lineReadout(priceUsd: number, nowUsd: number, pos?: LinePos | null): LineReadout {
  const ok = Number.isFinite(priceUsd) && priceUsd > 0;
  const pct = ok && nowUsd > 0 ? (priceUsd / nowUsd - 1) * 100 : null;
  if (!ok || !pos || !(pos.tokens > 0)) return { pct, pnlUsd: null, basis: null };
  if (pos.costUsd != null && pos.costUsd > 0) return { pct, pnlUsd: pos.tokens * priceUsd - pos.costUsd, basis: "cost" };
  if (nowUsd > 0) return { pct, pnlUsd: pos.tokens * (priceUsd - nowUsd), basis: "now" };
  return { pct, pnlUsd: null, basis: null };
}

const signed = (n: number, digits: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
/** "+12.4%" / "-3.10%"; unknown "-". */
export function fmtLinePct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return "-";
  const a = Math.abs(pct);
  return `${signed(pct, a >= 100 ? 0 : a >= 10 ? 1 : 2)}%`;
}
/** "+$12.40" / "-$0.0312"; unknown "-". */
export function fmtLinePnl(usd: number | null): string {
  if (usd === null || !Number.isFinite(usd)) return "-";
  const a = Math.abs(usd);
  const body = a >= 1000 ? a.toLocaleString("en-US", { maximumFractionDigits: 0 }) : a >= 1 ? a.toFixed(2) : a === 0 ? "0.00" : Number(a.toPrecision(3)).toString();
  return `${usd > 0 ? "+" : usd < 0 ? "-" : ""}$${body}`;
}
/** One line of text for the readout: "price · % from now · est. P/L". */
export function readoutText(priceLabel: string, r: LineReadout): string {
  const pnl = r.pnlUsd === null ? "" : ` · est. ${fmtLinePnl(r.pnlUsd)}${r.basis === "now" ? " vs now" : ""}`;
  return `${priceLabel} · ${fmtLinePct(r.pct)}${pnl}`;
}

/** The draggable line nearest `y` within `reach` px (ties: the first), or null. Lines off the plot (y null) never match. */
export function hitLine<T extends { y: number | null }>(lines: readonly T[], y: number, reach: number): T | null {
  let best: T | null = null, bd = reach;
  for (const l of lines) {
    if (l.y === null || !Number.isFinite(l.y)) continue;
    const d = Math.abs(l.y - y);
    if (d < bd) { bd = d; best = l; }
  }
  return best;
}

/** A typed price: "$1,234.5", "0.00042", "12k", "1.5m". Anything else (or <= 0) is null. */
export function parsePriceInput(raw: string): number | null {
  const m = /^\$?\s*(\d+(?:\.\d*)?|\.\d+)\s*([kmb])?$/i.exec(String(raw).replace(/,/g, "").trim());
  if (!m) return null;
  const n = Number(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] ?? "").toLowerCase() as "k" | "m" | "b"] ?? 1);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** The value put in the exact-price box for `v` (the chart's unit): plain digits, no grouping, no exponent. */
export function priceInputValue(v: number): string {
  if (!Number.isFinite(v) || !(v > 0)) return "";
  if (v >= 1000) return String(Math.round(v));
  const s = Number(v.toPrecision(5));
  return s < 1e-6 ? s.toFixed(12).replace(/0+$/, "") : String(s);
}

/** Where a new line starts when "+ SL" / "+ TP" is pressed: 20% under / 30% over the current price. */
export function defaultLinePrice(guard: "sl" | "tp", nowUsd: number): number {
  return nowUsd > 0 ? nowUsd * (guard === "sl" ? 0.8 : 1.3) : 0;
}

/** Keep a dragged y inside the plot (px), so a handle can't be lost past the edge. */
export function clampY(y: number, plotH: number, pad = 2): number {
  return Math.max(pad, Math.min(plotH - pad, y));
}
