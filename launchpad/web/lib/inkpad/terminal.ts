// The terminal's token list: every token on Ink, those launched here among them. Pure, tested in
// scripts/inkpad-market.test.mjs. Where the others come from: lib/inkpad/server/market.ts.
import type { TokenSummary } from "@/components/TokenCard";
import { inkCreated, inkWindows, type InkWindow } from "./board";
import { lineOf, pictureOf, searchTokens, sortMarket, type MarketRow, type MarketSort } from "./market";

export const INK_TERMINAL_SORTS: readonly { k: MarketSort; label: string }[] = [
  { k: "volume", label: "Volume" },
  { k: "new", label: "New" },
  { k: "top", label: "Market cap" },
];

/** A token address from the page's ?t= (lower-cased), or "" when it is not one. */
export const inkTerminalPick = (raw: string | null | undefined): string => (/^0x[0-9a-fA-F]{40}$/.test(String(raw ?? "").trim()) ? String(raw).trim().toLowerCase() : "");

/** One line of the list. `own`: launched here. */
export interface InkTermRow extends MarketRow { own: boolean }
type Own = Pick<TokenSummary, "address" | "name" | "symbol" | "logo" | "priceUsd" | "mcapUsd" | "mcapBase" | "priceBase" | "quoteSymbol" | "createdAt" | "spark"> & { stats?: unknown };
type Stat = { volume24hUsd?: number | null; changePct?: number | null; createdAt?: number | null };
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A token launched here, in the same shape as the others. Its own figures come first, what is known of it from its pool
 *  fills the gaps. `eth`: dollars for one ETH, for when the token's own dollars did not read. */
export function ownRow(t: Own, m: MarketRow | undefined, eth: number | null): InkTermRow {
  const st = (t.stats ?? null) as Stat | null, inEth = /^W?ETH$/.test(t.quoteSymbol ?? "") && eth ? eth : 0;
  const usd = (own: number, base: number) => (own > 0 ? own : base > 0 && inEth ? base * inEth : null);
  const paint = t.spark ?? [], born = inkCreated({ createdAt: t.createdAt, stats: st ? { volume24hUsd: null, holders: null, createdAt: st.createdAt ?? null } : null });
  return {
    address: t.address, symbol: t.symbol, name: t.name, own: true, price: usd(t.priceUsd, t.priceBase) ?? m?.price ?? null, cap: usd(t.mcapUsd, t.mcapBase) ?? m?.cap ?? null,
    change: num(st?.changePct) ?? m?.change ?? null, volume: num(st?.volume24hUsd) ?? m?.volume ?? null, depth: m?.depth ?? null, born: born || m?.born || null, image: t.logo || m?.image || null,
    line: lineOf(paint) || m?.line || "",
  };
}

/** The day's volumes of tokens the server's list came without: by its own small-letter address. */
export type Volumes = ReadonlyMap<string, { volume: number; image: string | null }>;
/** More than a tenth of the list without a volume: the service that counts them turned the server away (it shares its address
 *  with others). A few always have none. */
export const unCounted = (rows: readonly MarketRow[] | null): boolean => !!rows && rows.length > 0 && rows.filter((r) => r.volume === null).length * 10 > rows.length;
/** The list with the gaps filled. What the server did say stands. */
export const withVolumes = (rows: readonly MarketRow[], of: Volumes): MarketRow[] => rows.map((r) => { const d = r.volume === null ? of.get(r.address.toLowerCase()) : undefined; return d ? { ...r, volume: d.volume, image: r.image ?? d.image } : r; });
/** What DexScreener's answer holds of them. */
export function volumesIn(said: unknown): [string, { volume: number; image: string | null }][] {
  return (Array.isArray(said) ? said : []).flatMap((p: { baseToken?: { address?: string }; volume?: { h24?: number }; info?: { imageUrl?: string } }) => {
    const a = p?.baseToken?.address, v = p?.volume?.h24;
    return typeof a === "string" && typeof v === "number" && Number.isFinite(v) ? [[a.toLowerCase(), { volume: v, image: pictureOf(p.info?.imageUrl) }] as [string, { volume: number; image: string | null }]] : [];
  });
}

/** Both lists as one. null = neither has been read. */
export function termRows(own: readonly Own[] | null, market: readonly MarketRow[] | null, eth: number | null): InkTermRow[] | null {
  if (!own && !market) return null;
  const by = new Map((market ?? []).map((m) => [m.address.toLowerCase(), m] as const)), mine = (own ?? []).map((t) => ownRow(t, by.get(t.address.toLowerCase()), eth));
  const has = new Set(mine.map((r) => r.address.toLowerCase()));
  return [...mine, ...(market ?? []).filter((m) => !has.has(m.address.toLowerCase())).map((m) => ({ ...m, own: false }))];
}

/** A coin that stands for a dollar: changed all day long, and traded by nobody for its own sake. */
export const isDollar = (r: Pick<MarketRow, "symbol" | "price">): boolean => r.price !== null && Math.abs(r.price - 1) < 0.05 && /usd|dai|gho|frax/i.test(r.symbol.replace(/\u20ae/g, "T"));

/** The list in its order. By volume and by market cap the dollars stand after everything else: they are money, not a token
 *  somebody opens a chart for. Only what cannot be sold again stands behind them. */
export function termSort(rows: readonly InkTermRow[], sort: MarketSort, own = false): InkTermRow[] {
  const list = sortMarket(own ? rows.filter((r) => r.own) : rows, sort);
  const last = (r: InkTermRow) => (r.back !== undefined ? 2 : isDollar(r) ? 1 : 0);
  return sort === "new" ? list : [0, 1, 2].flatMap((n) => list.filter((r) => last(r) === n));
}

/** What a search finds: the list's own matches at once, and `more` (every token there is, asked of the server) as it comes. */
export function termSearch(rows: readonly InkTermRow[], more: readonly MarketRow[] | null, q: string, own = false): InkTermRow[] {
  const has = new Set(rows.map((r) => r.address.toLowerCase()));
  const all = [...rows, ...(more ?? []).filter((m) => !has.has(m.address.toLowerCase())).map((m) => ({ ...m, own: false }))];
  // (one launched here is found by its ticker even while nobody has put any money into it)
  return searchTokens(own ? all.filter((r) => r.own) : all, q, (r) => (r.back !== undefined ? 0 : Math.max(r.depth ?? 0, r.own ? 1_000 : 0)), 40);
}

/** The first rows of the list, and always the token that is open: when it stands further down, or is not in the list at all,
 *  it is put on top. */
export function termShown(rows: readonly InkTermRow[], many: number, open: string, openRow: InkTermRow | null): { top: InkTermRow | null; rows: InkTermRow[] } {
  const shown = rows.slice(0, many);
  return { top: open && openRow && !shown.some((r) => r.address.toLowerCase() === open) ? openRow : null, rows: shown };
}

// ------------------------------------------------------------------------------------ the look-back windows of any token

/** The trades as the chart and the windows count them. A trade in one of the token's other pools has its size and its place
 *  in time, but what the token costs is what its main pool says, as that stood at the moment. */
export function mainPriced<T extends { pool?: string; priceBase: number }>(rows: readonly T[], main: string | undefined): readonly T[] {
  if (!main || !rows.some((r) => r.pool && r.pool !== main)) return rows;
  let last = rows.find((r) => !r.pool || r.pool === main)?.priceBase ?? 0;
  return rows.map((r) => { if (!r.pool || r.pool === main) { last = r.priceBase; return r; } return last > 0 ? { ...r, priceBase: last } : r; });
}
/** How old something is, short: "12m", "5h", "3d", "2mo". */
export const ageOf = (seconds: number): string => (!(seconds >= 0) ? "-" : seconds < 3_600 ? `${Math.max(1, Math.floor(seconds / 60))}m` : seconds < 86_400 ? `${Math.floor(seconds / 3_600)}h` : seconds < 60 * 86_400 ? `${Math.floor(seconds / 86_400)}d` : seconds < 730 * 86_400 ? `${Math.floor(seconds / 2_629_800)}mo` : `${Number((seconds / 31_557_600).toFixed(1))}y`);

/** What DexScreener says about a token's main pool, as far as the page uses it. */
export interface DexSaid {
  volume?: { h24?: number }; liquidity?: { usd?: number }; txns?: Partial<Record<"m5" | "h1" | "h6" | "h24", { buys?: number; sells?: number }>>; priceChange?: Partial<Record<"m5" | "h1" | "h6" | "h24", number>>;
}
export interface DexPair extends DexSaid { url?: string; pairAddress?: string; baseToken?: { address?: string }; quoteToken?: { address?: string }; info?: { websites?: { url?: string }[]; socials?: { type?: string; url?: string }[] } }
/** Its answer about all pairs of a token as one: what was traded in all of them together, everything else as the pair with
 *  the most trade says it. (Where the token is what the other one is paid with, a purchase of that one is a sale of it.) */
export function saidOf(said: unknown, token: string): DexPair | null {
  const t = token.toLowerCase(), all = (Array.isArray(said) ? said : []) as DexPair[], n = (v: unknown) => num(v) ?? 0, is = (c?: { address?: string }) => c?.address?.toLowerCase() === t;
  const own = all.filter((p) => is(p?.baseToken)).sort((x, y) => n(y.volume?.h24) - n(x.volume?.h24)), main = own[0];
  if (!main) return null;
  const both = all.filter((p) => is(p?.baseToken) || is(p?.quoteToken)), txns: DexSaid["txns"] = {};
  for (const w of ["m5", "h1", "h6", "h24"] as const) txns[w] = both.reduce((s, p) => { const x = p.txns?.[w], [buys, sells] = is(p.baseToken) ? [n(x?.buys), n(x?.sells)] : [n(x?.sells), n(x?.buys)]; return { buys: s.buys + buys, sells: s.sells + sells }; }, { buys: 0, sells: 0 });
  return { ...main, info: main.info ?? own.find((p) => p.info)?.info, txns, volume: { h24: both.reduce((s, p) => s + n(p.volume?.h24), 0) }, liquidity: { usd: both.reduce((s, p) => Math.max(s, n(p.liquidity?.usd)), 0) || main.liquidity?.usd } };
}
const WINDOW = { "5M": ["m5", 300], "1H": ["h1", 3_600], "6H": ["h6", 21_600], "24H": ["h24", 86_400] } as const;
/** Each window out of the trades on the page where they go back far enough, else as DexScreener has it, else marked as cut
 *  short. `day`: the change over 24 hours that the page's header shows. */
export function anyWindows(rows: Parameters<typeof inkWindows>[0], o: { now: number; /** the second the trades go back to */ since: number; said: DexSaid | null; day: number | null }): InkWindow[] {
  return inkWindows(rows, o.now).map((w) => {
    const [key, sec] = WINDOW[w.k as keyof typeof WINDOW], t = o.said?.txns?.[key], whole = o.since > 0 && o.since <= o.now - sec;
    const x: InkWindow = whole ? { k: w.k, buys: w.buys, sells: w.sells, changePct: w.changePct } : t ? { k: w.k, buys: t.buys ?? 0, sells: t.sells ?? 0, changePct: num(o.said?.priceChange?.[key]) } : { ...w, changePct: null, cut: true };
    return w.k === "24H" && o.day !== null ? { ...x, changePct: o.day } : x;
  });
}
