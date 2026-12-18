// Qubyt (qubyt.fun): a Starknet launchpad whose tokens trade on Ekubo from their first block (no bonding curve, no
// migration: the launcher opens a single-sided Ekubo position with the LP locked, and at its target market cap it
// "graduates" by adding more LP to the same pool). Research 2026-12-06, read from its public app bundle and API:
//   launcher           0x07a8463abb62b8dbd2c9852ec82c9711122897eaf2b55800e22a63db03c81c06  (event Launched, keys[1] = token)
//   QBYT pair launcher 0x015ad1a0a686ec1d86706be04c615f4abfe31d8f926052b6909a911006977be3  (tokens quoted in QBYT)
//   fee router         0x0705a670b682eb377b39e4a33f7d6641e705c202e09d82f1251502b72ab7388d
//   deploy block       19067974; trades are Ekubo core Swapped events on each token's pool
//   public API         https://qubyt.fun/api/v1/markets (?limit, all tokens) and /api/v1/swaps (latest swaps)
// Pure (no imports, no fetch): the server reader and the tests share it.

export const QUBYT_ORIGIN = "https://qubyt.fun";
export const QUBYT_LAUNCHERS = [
  "0x07a8463abb62b8dbd2c9852ec82c9711122897eaf2b55800e22a63db03c81c06",
  "0x015ad1a0a686ec1d86706be04c615f4abfe31d8f926052b6909a911006977be3",
] as const;
/** Qubyt's own platform token: listed on STARKPad since 2026-12-13 (owner: "add this to our launchpad starkpad as well").
 *  Only this address: any other token named or ticked like it is a look-alike and never listed. */
export const QBYT_TOKEN = "0x044e0672fd5e50de73696693d3d9eebf3a06490d8b0012b6f0203c0d5325eccc";
/** Quote assets STARKPad's market reader and swap can price (Qubyt also pairs against QBYT: those are skipped). */
export const QUBYT_QUOTES: ReadonlySet<string> = new Set(["STRK", "ETH", "USDC", "USDT", "strkBTC", "ZEC"]);
const STARKPAD = 0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779n;

export interface QubytLinks { website?: string; twitter?: string; telegram?: string }
/** Same shape as lib/server/starknet/external.ts ExternalToken (kept import-free here). */
export interface QubytToken {
  token: string; name: string; symbol: string; logo: string; source: "qubyt"; url: string;
  quoteSymbol: string; mcapUsd: number | null; volume24hUsd: number | null; change24hPct: number | null;
  holders: number | null; trades24h: number | null; createdAt: number; lastTradeAt: number | null;
  spark: [number, number][]; ch5m: number | null; ch1h: number | null; ch6h: number | null; links: QubytLinks;
  /** Where it launched, kept through the board API (which drops `source`): the board tags the row "Qubyt". */
  pad: "qubyt";
  /** The launcher that made it (its creator fees are claimed there) and the creator the API reports (the creator page
   *  lists by it; the claim card re-reads the creator from the launcher, which can change it) */
  launcher: string; creator: string;
}

interface Item {
  token?: unknown; name?: unknown; symbol?: unknown; image?: unknown; metadataUri?: unknown; createdAt?: unknown; launcher?: unknown;
  quote?: { symbol?: unknown; decimals?: unknown }; priceQuote?: unknown; mcapUsd?: unknown; volume24hUsd?: unknown; change24hPct?: unknown;
  trades24h?: unknown; holders?: unknown; creator?: unknown;
}
interface Swap { token?: unknown; timestamp?: unknown; priceQuote?: unknown; quote?: { decimals?: unknown } }

const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f<>]/g, "").slice(0, n);
const big = (x: unknown): bigint | null => { try { return typeof x === "string" || typeof x === "number" ? BigInt(x) : null; } catch { return null; } };
const sn = (x: unknown): string => { const b = big(x); return b !== null && b > 0n && b < 2n ** 251n ? "0x" + b.toString(16).padStart(64, "0") : ""; };
const same = (a: string, b: string) => big(a) !== null && big(a) === big(b);

/** A logo: their own IPFS gateway path (`/ipfs/<cid>`) as an absolute qubyt.fun URL, else nothing (a letter mark). */
export function qubytLogo(image: unknown): string {
  const s = String(image ?? "");
  const m = /^\/ipfs\/([A-Za-z0-9]{46,100})$/.exec(s);
  return m ? `${QUBYT_ORIGIN}/ipfs/${m[1]}` : "";
}

const httpsUrl = (u: unknown, host?: RegExp): string | undefined => {
  try {
    const x = new URL(String(u ?? ""));
    if (x.protocol !== "https:" || x.username || x.password || (host && !host.test(x.hostname))) return undefined;
    return x.href.slice(0, 200);
  } catch { return undefined; }
};
/** website / X / Telegram from the token's on-chain metadata (a base64 data: URI). Only https, X and t.me hosts. */
export function qubytLinks(metadataUri: unknown): QubytLinks {
  const s = String(metadataUri ?? "");
  const m = /^data:application\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/=]{1,8000})$/i.exec(s);
  if (!m) return {};
  let j: Record<string, unknown> | null = null;
  try { j = JSON.parse(Buffer.from(m[1], "base64").toString("utf8")); } catch { return {}; }
  if (!j || typeof j !== "object") return {};
  const out: QubytLinks = {};
  const w = httpsUrl(j.website); if (w) out.website = w;
  const t = httpsUrl(j.twitter, /^(www\.)?(x|twitter)\.com$/i); if (t) out.twitter = t;
  const g = httpsUrl(j.telegram, /^(www\.)?t\.me$/i); if (g) out.telegram = g;
  return out;
}

/** A price in the quote token per whole token, from the API's quote-wei string. */
const quotePrice = (priceQuote: unknown, decimals: unknown): number | null => {
  const p = big(priceQuote); const d = num(decimals);
  if (p === null || p <= 0n || d === null || d < 0 || d > 36) return null;
  const v = Number(p) / 10 ** d;
  return Number.isFinite(v) && v > 0 ? v : null;
};

function changeOver(hist: readonly [number, number][], secs: number, nowSec: number): number | null {
  if (!hist.length) return null;
  const last = hist[hist.length - 1][1];
  let ref: number | null = null;
  for (const [t, p] of hist) { if (t <= nowSec - secs) ref = p; else break; }
  return ref === null || !(ref > 0) || !(last > 0) ? null : (last / ref - 1) * 100;
}

/**
 * Qubyt's markets + its latest swaps -> STARKPad's external-token rows. Every value read, never invented: the spark is
 * real swap prices (with their own timestamps) plus the current price now; 5m/1h/6h change only where a swap is old
 * enough, else null ("-"). Skipped: QBYT look-alikes (the real QBYT is listed), pairs STARKPad can't price (QBYT), unknown launchers, anything
 * claiming $STARKPAD's address or name (it is never anyone else's, and never sits beside it in Trending).
 */
export function parseQubyt(items: readonly unknown[], swaps: readonly unknown[], nowSec = Math.floor(Date.now() / 1000)): QubytToken[] {
  const byToken = new Map<string, Swap[]>();
  for (const s of swaps as Swap[]) {
    const t = sn(s?.token);
    if (t) (byToken.get(t) ?? byToken.set(t, []).get(t)!).push(s);
  }
  const out: QubytToken[] = [];
  const seen = new Set<string>();
  for (const it of items as Item[]) {
    const token = sn(it?.token);
    if (!token || seen.has(token)) continue;
    const name = clean(it.name, 64), symbol = clean(it.symbol, 16);
    if (big(token) === STARKPAD || /stark\s*pad/i.test(name) || /stark\s*pad/i.test(symbol)) continue;
    if (!same(token, QBYT_TOKEN) && (/qubyt|qbyt/i.test(name) || /^qbyt$/i.test(symbol))) continue;
    const launcher = QUBYT_LAUNCHERS.find((l) => same(l, String(it.launcher ?? "")));
    if (!launcher) continue;
    const quoteSymbol = clean(it.quote?.symbol, 12);
    if (!QUBYT_QUOTES.has(quoteSymbol)) continue;
    const createdSec = num(it.createdAt);
    if (!createdSec || createdSec > nowSec + 600) continue;
    seen.add(token);
    const qDec = it.quote?.decimals;
    const now = quotePrice(it.priceQuote, qDec);
    const pts = (byToken.get(token) ?? [])
      .map((s) => [num(s.timestamp), quotePrice(s.priceQuote, s.quote?.decimals ?? qDec)] as const)
      .filter((p): p is [number, number] => p[0] !== null && p[1] !== null && p[0] <= nowSec + 60)
      .sort((a, b) => a[0] - b[0]);
    const lastTradeAt = pts.length ? pts[pts.length - 1][0] : null;
    const hist: [number, number][] = now !== null ? [...pts, [Math.max(nowSec, lastTradeAt ?? 0), now]] : pts;
    out.push({
      token, name, symbol, logo: qubytLogo(it.image), source: "qubyt", url: `${QUBYT_ORIGIN}/token/${token}`,
      quoteSymbol, mcapUsd: num(it.mcapUsd), volume24hUsd: num(it.volume24hUsd), change24hPct: num(it.change24hPct),
      holders: num(it.holders), trades24h: num(it.trades24h), createdAt: createdSec * 1000, lastTradeAt,
      spark: hist.slice(-40), ch5m: changeOver(hist, 300, nowSec), ch1h: changeOver(hist, 3600, nowSec), ch6h: changeOver(hist, 21600, nowSec),
      links: qubytLinks(it.metadataUri), pad: "qubyt", launcher, creator: sn(it.creator),
    });
  }
  return out;
}

/** Next poll delay after a refused/failed read: Retry-After if given (capped), else doubling from 5 min to 1 h. */
export function qubytBackoffMs(failures: number, retryAfterSec?: number | null): number {
  const base = 5 * 60_000, max = 60 * 60_000;
  if (retryAfterSec && retryAfterSec > 0) return Math.min(max, Math.max(base, retryAfterSec * 1000));
  return Math.min(max, base * 2 ** Math.max(0, failures));
}

/** Qubyt's creator-fee claim, as its own app builds it: launcher.claim_creator_fees(token, account), paid to `account`
 *  (the launcher checks it is the token's creator). One call, like Launchy's withdraw_creator_fees. */
export function qubytClaimCall(launcher: string, token: string, account: string): { contract_address: string; entry_point: string; calldata: string[] } {
  const f = (x: string) => "0x" + BigInt(x).toString(16);
  return { contract_address: f(launcher), entry_point: "claim_creator_fees", calldata: [f(token), f(account)] };
}
/** launcher.collect_fees(token): permissionless (Qubyt's app shows "Collect fees" to anyone). It moves the pool's
 *  fees into the launcher's split; the creator's share is only owed (and claimable) after it. Sent first, in the same
 *  transaction as the claim, so one signature pays everything waiting. */
export function qubytCollectCall(launcher: string, token: string): { contract_address: string; entry_point: string; calldata: string[] } {
  const f = (x: string) => "0x" + BigInt(x).toString(16);
  return { contract_address: f(launcher), entry_point: "collect_fees", calldata: [f(token)] };
}
/** The creator from launcher.get_launch(token) (LaunchInfo: token, creator, ...); "" when the answer is not that token's. */
export function qubytCreatorOf(getLaunch: readonly string[], token: string): string {
  if (getLaunch.length < 2 || !same(getLaunch[0], token)) return "";
  return sn(getLaunch[1]);
}
