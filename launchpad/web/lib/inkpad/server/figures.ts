import "server-only";
// The figures beside an Ink token's price: liquidity, holders and the last 24 hours, for the token's own page and for the
// board alike. Nothing is asked for them that is not read anyway: the token as the list has it (launches.ts) and the pad's
// history (padReader.ts). (Before: up to eleven rounds of questions for one page and a market read for every token of the
// board, each kept in three stores on top of each other, so that a trade stood in them half a minute to a minute late.)
import { getAddress } from "viem";
import { INKPAD } from "../site";
import { INK_DAY_S, inkSpan, type InkSpan } from "../board";
import { inkBoardStat, inkNoHolder, type InkBoardStat } from "../boardStats";
import { within } from "../../within";
import { isUnread, UNREAD_HOLDERS, UNREAD_LIQUIDITY, UNREAD_QUOTE_USD, UNREAD_TRADES } from "../../unread";
import { clientsFor } from "../../server/client";
import { behind } from "../../server/behind";
import { amountsForLiquidity, v4VenueOf } from "../../server/padV4Venue";
import { platformAddresses } from "../../server/padWiring";
import { platformHolderAddresses } from "../../server/platformHolders";
import { getToken, getTrades, tradesUnread, type TokenSummary, type Trade } from "../../server/read";
import type { MarketData } from "../../server/marketdata";
import { inkHeldNow, inkHolders, inkPlatformHolders, type InkHolders } from "./heldBy";
import { inkLocked } from "./launches";
import { inkReadAhead } from "./padReader";

const KEY = INKPAD.chainKey, SUPPLY = 1_000_000_000, DEAD = "0x000000000000000000000000000000000000dead";
/** How long an answer waits for a part of it, which then reads "-" and is asked for again within seconds. */
const WAIT_MS = 3_000;
/** How long the last whole answer stands in for one with a part missing. */
const KEEP_MS = 120_000;

/** What holds tokens without being an investor: the pads and all that belongs to them, the pool manager with every pool's
 *  tokens in it, the platform's own wallets. Throws while one of them is not known: it would stand there as a holder. */
async function plumbing(): Promise<ReadonlySet<string>> {
  const c = clientsFor(KEY);
  const [pads, own, cut, v4] = await Promise.all([platformAddresses(c), platformHolderAddresses(KEY), inkPlatformHolders(), v4VenueOf(c)]);
  const venues = v4 ? [v4, ...(v4.before ?? [])].flatMap((v) => [v.pm, v.venue, v.hook]) : [];
  return new Set([c.addr.launchpad, c.addr.router, c.addr.locker, c.addr.weth, DEAD, ...pads, ...own, ...cut, ...venues].filter(Boolean).map((a) => a.toLowerCase()));
}
/** The pair coin in dollars, 0 when it is not known. */
const rateOf = (t: TokenSummary) => (t.priceBase > 0 ? t.priceUsd / t.priceBase : 0);

/** The token's tape, or null when the chain did not answer for it (an old one in its place is not the last 24 hours). */
async function tapeOf(address: string): Promise<Trade[] | null> {
  const rows = await getTrades(KEY, address);
  return tradesUnread(KEY, address) ? null : rows;
}
const dayOf = (rows: readonly Trade[], now: number): InkSpan => inkSpan(rows, now - INK_DAY_S, Infinity);

/** What lies in the token's market, in its pair coin: on the curve what was paid in and as much again in tokens, in a pool
 *  the two sides of its liquidity at the present price. Null when it was not read. */
function liquidityOf(t: TokenSummary): number | null {
  if (t.mode === "CURVE" && !t.graduated) return t.realBase * 2;
  const at = inkLocked(t.address);
  if (!at) return null;
  if (at.released) return 0;
  const decimals = clientsFor(KEY).quotes.find((q) => q.address.toLowerCase() === t.quote.toLowerCase())?.decimals ?? 18;
  const isT0 = BigInt(t.address) < BigInt(t.quote), raw = t.priceBase * 10 ** (decimals - 18);
  if (!(raw > 0)) return null;
  const { a0, a1 } = amountsForLiquidity(Number(at.liquidity), Math.sqrt(isT0 ? raw : 1 / raw) * 2 ** 96, at.lower, at.upper);
  return (isT0 ? a1 : a0) / 10 ** decimals + ((isT0 ? a0 : a1) / 1e18) * t.priceBase;
}

const whole = new Map<string, { at: number; m: MarketData }>();

/** A token's market as its page shows it. */
export async function inkMarket(address: string): Promise<MarketData> {
  const key = address.toLowerCase(), soon = <T>(p: Promise<T>): Promise<T | null> => { p.catch(() => {}); return within(p, WAIT_MS).catch(() => { behind(p); return null; }); };
  // (all at once: what a server that has just started must find out first is none of the others' business)
  const around = plumbing(), tape = tapeOf(address);
  around.catch(() => {}); tape.catch(() => {});
  const t = await within(getToken(KEY, address), 9_000).catch(() => null);
  const [held, rows] = t ? await Promise.all([soon<InkHolders | null>(around.then((skip) => inkHolders(address, inkNoHolder(skip, t), 12))), soon(tape)]) : [null, null];
  const priceBase = t?.priceBase ?? 0, quoteUsd = t ? rateOf(t) : 0, day = rows && dayOf(rows, Math.floor(Date.now() / 1000)), liq = t ? liquidityOf(t) : null;
  const pct = (raw: bigint) => (Number(raw / 10n ** 12n) / 1e6 / SUPPLY) * 100;
  const unread = [
    ...(held ? [] : [UNREAD_HOLDERS]), ...(liq === null ? [UNREAD_LIQUIDITY] : []), ...(day && day.changePct !== null ? [] : [UNREAD_TRADES]),
    ...(t && (!(quoteUsd > 0) || isUnread(t, UNREAD_QUOTE_USD)) ? [UNREAD_QUOTE_USD] : []),
  ];
  const m: MarketData = {
    priceBase, priceUsd: priceBase * quoteUsd, quoteUsd, quoteSymbol: t?.quoteSymbol ?? clientsFor(KEY).baseSymbol,
    mcapUsd: priceBase * SUPPLY * quoteUsd, mcapBase: priceBase * SUPPLY,
    liquidityUsd: (liq ?? 0) * quoteUsd, liquidityBase: liq ?? 0,
    holders: held?.count ?? 0, topHolderPct: held?.top[0] ? pct(held.top[0].raw) : 0, topHolders: (held?.top ?? []).map((h) => ({ address: getAddress(h.address), pct: pct(h.raw), ageDays: 0 })),
    avgHolderAgeDays: 0, youngHolderPct: 0, sampledHolders: 0,
    volume24hBase: day?.volumeBase ?? 0, volume24hUsd: (day?.volumeBase ?? 0) * quoteUsd,
    txns24h: day ? day.buys + day.sells : 0, buys24h: day?.buys ?? 0, sells24h: day?.sells ?? 0, priceChange24hPct: day?.changePct ?? 0,
    unread,
  };
  if (!unread.length) {
    if (whole.size > 500) whole.clear();
    whole.set(key, { at: Date.now(), m });
    return m;
  }
  const had = whole.get(key);
  return had && Date.now() - had.at < KEEP_MS ? had.m : m;
}

/** Everybody who holds the token, for the Bundler's data (lib/inkpad/holderBook.ts): whole tokens, largest first. Null when
 *  it is not the pad's; throws when the chain did not answer. */
export async function inkHeldBy(t: TokenSummary, most = 2_000): Promise<{ n: number; count: number; cut?: true; born: number; creator: string; rows: [string, number][] } | null> {
  inkReadAhead(); // (while the platform's own addresses are found out)
  const skip = await within(plumbing(), 15_000), held = await within(inkHeldNow(t.address, inkNoHolder(skip, t), most), 15_000);
  if (!held) return null;
  return { n: held.n, count: held.count, ...(held.count > held.rows.length ? { cut: true as const } : {}), born: held.born, creator: t.creator.toLowerCase(), rows: held.rows.map(([a, raw]) => [a, Number(raw / 10n ** 12n) / 1e6]) };
}

/** What the board's cards show beyond the token list. A figure that did not read is null. */
export async function inkBoard(list: Promise<readonly TokenSummary[]>): Promise<{ stats: Record<string, InkBoardStat>; part: boolean }> {
  const around = within(plumbing(), WAIT_MS).catch(() => null);
  inkReadAhead();
  const [tokens, skip] = await Promise.all([list, around]), now = Math.floor(Date.now() / 1000);
  const stats: Record<string, InkBoardStat> = {};
  await Promise.all(tokens.map(async (t) => {
    const [held, rows] = await Promise.all([skip ? inkHolders(t.address, inkNoHolder(skip, t), 0).catch(() => null) : null, tapeOf(t.address).catch(() => null)]);
    const day = rows && dayOf(rows, now), usd = rateOf(t);
    stats[t.address.toLowerCase()] = inkBoardStat({
      volume24hUsd: (day?.volumeBase ?? 0) * usd, holders: held?.count ?? 0, priceChange24hPct: day?.changePct ?? NaN, tradesUnread: !day, holdersUnread: !held,
      // (there were trades, but what the coin they were paid in is worth did not read)
      usdUnread: !!day && day.buys + day.sells > 0 && (!(usd > 0) || isUnread(t, UNREAD_QUOTE_USD)),
    }, t.createdAt || held?.born || null);
  }));
  return { stats, part: Object.values(stats).some((s) => s.volume24hUsd === null || s.changePct === null || s.holders === null) };
}
