// INK Launcher's Discover board: the pure part (search, order, headline counts, the card's price line). Every figure it
// handles was read from the chain or from landed trades by the app's own feed (/api/tokens); nothing here invents one.
// An unknown stays unknown (null), and the page prints it as "-". Tested in scripts/inkpad-site.test.mjs.

export type InkSort = "new" | "top" | "volume" | "progress";
export const INK_SORTS: readonly { k: InkSort; label: string }[] = [
  { k: "new", label: "New" },
  { k: "top", label: "Top" },
  { k: "volume", label: "Trending" },
];

export interface InkRow {
  address: string;
  name: string;
  symbol: string;
  mcapUsd: number;
  mcapBase: number;
  createdAt: number;
  progressBps: number;
  graduated: boolean;
  mode: string;
  stats?: { volume24hUsd: number | null; holders: number | null; createdAt: number | null } | null;
}

const fin = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n);
/** Launch time, unix seconds: the feed's own stamp, else the stats' one; 0 when neither read. */
export const inkCreated = (t: Pick<InkRow, "createdAt" | "stats">): number => (fin(t.createdAt) && t.createdAt > 0 ? t.createdAt : fin(t.stats?.createdAt) && (t.stats?.createdAt as number) > 0 ? (t.stats?.createdAt as number) : 0);

/** A known value before an unknown one, larger first. */
function knownDesc(a: number | null | undefined, b: number | null | undefined): number {
  const ka = fin(a);
  const kb = fin(b);
  if (ka && kb) return (b as number) - (a as number);
  return ka ? -1 : kb ? 1 : 0;
}

/** The rows a search keeps: a name or ticker that contains the text, or an address that starts with it (a name may start
 *  with 0x too). A whole address, alone or inside a link, is that one token. */
export function inkFilter<T extends Pick<InkRow, "address" | "name" | "symbol">>(rows: readonly T[], query: string): T[] {
  const q = query.trim().toLowerCase().replace(/^\$/, "");
  if (!q) return [...rows];
  const whole = /0x([0-9a-f]{40})(?![0-9a-f])/.exec(q) ?? /(?:^|[^0-9a-z])([0-9a-f]{40})(?![0-9a-z])/.exec(q);
  const one = whole ? rows.filter((t) => t.address.toLowerCase() === `0x${whole[1]}`) : [];
  if (one.length) return one;
  // (without its 0x an address is only taken for one from six characters on: short words are written with the same letters)
  const start = /^0x[0-9a-f]{2,40}$/.test(q) ? q : /^[0-9a-f]{6,40}$/.test(q) ? `0x${q}` : "";
  return rows.filter((t) => (t.name ?? "").toLowerCase().includes(q) || (t.symbol ?? "").toLowerCase().includes(q) || (!!start && t.address.toLowerCase().startsWith(start)));
}

/** The board's order. Ties (and every unknown) fall back to newest first, then the address, so rows never jump. */
export function inkSort<T extends InkRow>(rows: readonly T[], sort: InkSort): T[] {
  const tie = (a: T, b: T) => inkCreated(b) - inkCreated(a) || a.address.toLowerCase().localeCompare(b.address.toLowerCase());
  const live = (t: T) => (t.mode === "CURVE" && !t.graduated ? t.progressBps : null);
  return [...rows].sort((a, b) => {
    if (sort === "top") return knownDesc(a.mcapUsd > 0 ? a.mcapUsd : null, b.mcapUsd > 0 ? b.mcapUsd : null) || (b.mcapBase || 0) - (a.mcapBase || 0) || tie(a, b);
    if (sort === "volume") return knownDesc(a.stats?.volume24hUsd, b.stats?.volume24hUsd) || tie(a, b);
    if (sort === "progress") return knownDesc(live(a), live(b)) || tie(a, b);
    return tie(a, b);
  });
}

/** Platform-wide counts. NOT shown on the page today: INK Launcher's hero carries no platform totals, the same rule
 *  STARKPad's follows (owner 2026-12-08, "no need to show the numbers at all, since we just started"). Kept, tested,
 *  for the day the owner asks for a totals bar. */
export interface InkBoardStats {
  launches: number;
  graduated: number;
  /** 24 h volume in USD summed over the rows whose volume was read; null when none was. */
  volume24hUsd: number | null;
  /** Some rows' volume did not read: the sum is a floor, printed with a "+". */
  volumePartial: boolean;
}
export function inkBoardStats(rows: readonly InkRow[]): InkBoardStats {
  let sum = 0;
  let read = 0;
  for (const t of rows) {
    const v = t.stats?.volume24hUsd;
    if (fin(v) && v >= 0) { sum += v; read++; }
  }
  return {
    launches: rows.length,
    graduated: rows.filter((t) => t.graduated).length,
    volume24hUsd: read > 0 ? sum : null,
    volumePartial: read > 0 && read < rows.length,
  };
}

/** A curve's progress as a whole percent 0..100, from the pad's own basis points; null off the curve. */
export function inkProgressPct(t: Pick<InkRow, "mode" | "graduated" | "progressBps">): number | null {
  if (t.mode !== "CURVE" || t.graduated) return null;
  if (!fin(t.progressBps)) return null;
  return Math.max(0, Math.min(100, Math.floor(t.progressBps / 100)));
}

/** The card's price line as an SVG path in a w x h box: recorded prices only, oldest first. Null with fewer than two
 *  finite points (the card then draws a flat rule, never a made-up line). */
export function inkSparkPath(pts: readonly number[] | null | undefined, w: number, h: number): { line: string; area: string; up: boolean } | null {
  const p = (pts ?? []).filter((v) => fin(v) && v > 0);
  if (p.length < 2 || !(w > 0) || !(h > 0)) return null;
  const lo = Math.min(...p);
  const hi = Math.max(...p);
  const span = hi - lo;
  const x = (i: number) => (i / (p.length - 1)) * w;
  // a flat series sits on the middle line; otherwise 1px of room top and bottom
  const y = (v: number) => (span > 0 ? 1 + (1 - (v - lo) / span) * (h - 2) : h / 2);
  const r = (n: number) => Math.round(n * 100) / 100;
  const line = p.map((v, i) => `${i ? "L" : "M"}${r(x(i))} ${r(y(v))}`).join("");
  return { line, area: `${line}L${r(w)} ${r(h)}L0 ${r(h)}Z`, up: p[p.length - 1] >= p[0] };
}

/** A token's change over the prices recorded for its card line (oldest first), in percent. Null when fewer than two
 *  usable prices were recorded: the page prints nothing then, never a made-up 0%. */
export function inkChangePct(pts: readonly number[] | null | undefined): number | null {
  const v = (pts ?? []).filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0);
  if (v.length < 2) return null;
  return ((v[v.length - 1] - v[0]) / v[0]) * 100;
}

type InkFill = { time: number; side?: string; priceBase?: number; baseAmount: number; tokenAmount?: number };
// the pool's price right after the trade, as the chart counts it. The average a trade was filled at stands well off that
// on a large one (a sale of half the supply read +31% here while the board said +17%).
const priceLeft = (t: InkFill): number => (t.priceBase && t.priceBase > 0 ? t.priceBase : t.tokenAmount && t.tokenAmount > 0 && t.baseAmount > 0 ? t.baseAmount / t.tokenAmount : 0);

export interface InkSpan { buys: number; sells: number; /** in the pair coin */ volumeBase: number; /** in percent; null when it is not known */ changePct: number | null; /** the list does not go back that far: more happened than was counted */ cut?: true }
/** What a token's landed trades, oldest first, say about the time from `from` to `until`: the one sum behind the board, the
 *  token's page and its market read. The move is measured against the price at `from`, the one the last trade before it
 *  left; a token that had not traded yet has none and is measured from its first trade. No trade since: the price has not
 *  moved. `whole`: the list goes back to the token's first trade. */
export function inkSpan(trades: readonly InkFill[], from: number, until: number, whole = true): InkSpan {
  let buys = 0, sells = 0, volumeBase = 0, first = 0, last = 0, before = 0, i = trades.length;
  // from the newest one back, so that a busy token's older trades are not gone through each time
  for (; i > 0 && trades[i - 1].time >= from; i--) {
    const t = trades[i - 1], p = priceLeft(t);
    if (p > 0) { first = p; if (!last) last = p; }
    if (t.time > until) continue;
    if (t.side === "buy") buys++; else sells++;
    if (t.baseAmount > 0) volumeBase += t.baseAmount;
  }
  if (i === 0 && trades.length > 0 && !whole) return { buys, sells, volumeBase, changePct: null, cut: true };
  for (; i > 0 && !before; i--) before = priceLeft(trades[i - 1]);
  const ref = before || first, now = last || before;
  return { buys, sells, volumeBase, changePct: !trades.length ? 0 : ref > 0 ? (now / ref - 1) * 100 : null };
}
export const INK_DAY_S = 86_400;

/** As many trades as a token's page asks for: a list this long may have been cut at its old end. */
export const INK_TAPE_ROWS = 2_000;
/** Buys, sells and the price move of landed trades inside each look-back window. `trades` is oldest first. `day`: the last
 *  24 hours as the server counted them over every trade, sent when the list had to be cut. */
export interface InkWindow { k: string; buys: number; sells: number; changePct: number | null; cut?: true }
export function inkWindows(trades: readonly { time: number; side: string; priceBase?: number; baseAmount: number; tokenAmount: number }[], now: number, day?: Omit<InkWindow, "k"> | null): InkWindow[] {
  return ([["5M", 300], ["1H", 3600], ["6H", 21600], ["24H", INK_DAY_S]] as const).map(([k, sec]) => {
    const { volumeBase: _, ...w } = inkSpan(trades, now - sec, now + 60, trades.length < INK_TAPE_ROWS);
    return w.cut && k === "24H" && day ? { k, buys: day.buys, sells: day.sells, changePct: day.changePct } : { k, ...w };
  });
}

/** "Now" for the look-back windows: the device's clock, but never earlier than the newest landed trade. On a phone whose
 *  clock runs minutes behind, a trade made just now would otherwise lie in the future, and the windows count 0. */
export const inkNow = (clock: number, trades: readonly { time: number }[]): number => (clock > 0 ? Math.max(clock, trades[trades.length - 1]?.time ?? 0) : 0);

/** The quote-asset volume of the landed trades in the last 24 h (0 with none, or before `now` is known). The token
 *  page shows the larger of this and the market read's figure: that read is cached, so right after a trade it can
 *  still say 0 while the trade is already in the list. */
export function inkTapeVolume24h(trades: readonly { time: number; baseAmount: number }[], now: number): number {
  if (!(now > 0)) return 0;
  return trades.reduce((a, t) => (t.time >= now - 86_400 && t.time <= now + 60 && t.baseAmount > 0 ? a + t.baseAmount : a), 0);
}

/** The price a token page shows. A pool's price only moves by trades, and each listed trade carries the pool's own
 *  price right after it, so the newest one is the live price unless the token's own read is later. That read comes
 *  through caches (up to about a minute old) and does not say when it was made, so the trades tell its age: a read
 *  equal to what an EARLIER trade left is behind the list, and so may be any read while the newest trade is younger
 *  than the caches. Otherwise the token's own read counts, which also sees a trade the list does not have yet.
 *  `trades` is oldest first; 0 = nothing known. */
export const INK_READ_AGE_S = 90;
export function inkSpot(token: number | null | undefined, trades: readonly { time: number; priceBase: number }[], now: number): number {
  const own = typeof token === "number" && Number.isFinite(token) && token > 0 ? token : 0;
  const left = trades.filter((t) => t.priceBase > 0);
  const newest = left[left.length - 1];
  if (!newest) return own;
  if (!own) return newest.priceBase;
  const same = (p: number) => Math.abs(p - own) <= own * 1e-9;
  if (same(newest.priceBase)) return newest.priceBase;
  const behind = left.some((t) => same(t.priceBase)) || (now > 0 && now - newest.time <= INK_READ_AGE_S);
  return behind ? newest.priceBase : own;
}
