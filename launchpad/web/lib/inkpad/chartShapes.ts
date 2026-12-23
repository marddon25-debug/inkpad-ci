// The sizes INK's chart is drawn in (chart.ts), apart from the drawing itself so they can be tested without a chart.

/** A bar's width in screen points: as wide as its place allows, never a block when there are only a few of them. */
export function inkBarWidth(spacing: number, widest = 13): number {
  if (!(spacing > 0)) return 1;
  if (spacing < 2) return 1;
  if (spacing < 5) return Math.max(1, spacing - 1.2);
  return Math.min(widest, spacing * 0.72);
}

/** A trade drop's radius: by the trade's size (0.6 to 2.6, lib/chartTrades.ts markerSize), never wider than the bars let it. */
export function inkDropSize(size: number, spacing: number): number {
  const want = Math.min(7, Math.max(2.6, 1.6 + (Number.isFinite(size) ? size : 0) * 1.8));
  return Math.min(want, Math.max(1.6, spacing * 0.46)); // (a busy hour's drops stand beside each other and never hide the bars)
}

/** Where a tag of length `long` starts so that its middle is at `at` and all of it stays on an axis of length `room`. */
export function inkPlace(at: number, long: number, room: number): number {
  return Math.max(2, Math.min(at - long / 2, room - long - 2));
}

/** The moment under the pointer: day and time, in the reader's own clock. */
export function inkClock(sec: number, seconds = false, locale?: string, timeZone?: string): string {
  return new Date(sec * 1000).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" as const } : {}), ...(timeZone ? { timeZone } : {}) });
}

/** A short amount without idle zeros: 790.00K reads 790K, 12.50M reads 12.5M. */
export function inkShort(text: string): string {
  return text.replace(/(\.\d*?)0+(?=[A-Za-z]*$)/, "$1").replace(/\.(?=[A-Za-z]*$)/, "");
}

/** How much of its row a trade fills in the trade list: by its size against the largest one shown (a root, so small trades still show). */
export function inkRowFill(value: number, largest: number): number {
  if (!(value > 0) || !(largest > 0)) return 0;
  return Math.round(Math.min(1, Math.sqrt(value / largest)) * 1000) / 10;
}
