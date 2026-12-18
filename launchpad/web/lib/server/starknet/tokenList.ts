import "server-only";
import { hiddenLaunches } from "./launchStage";
import { onlyListed } from "../../starknet/launchStage";
import { createHash } from "node:crypto";
import { withBase } from "../../basePath";
import { proxyable } from "../../logoSrc";
import { STARKPAD_ORIGIN } from "../../site";
import { EKUBO } from "../../starknet/constants";
import { CURVE, CURVE_TOKEN_DECIMALS, CURVE_V2, CURVE_V3, CURVE_V4 } from "../../starknet/curvePad";
import type { PoolKey } from "../../starknet/ekubo";
import { V2 } from "../../starknet/v2";
import { STARKPAD_TOKEN, V7 } from "../../starknet/v7";
import { parseRouteBConfig } from "../../starknet/stockRouteB";
import { stocksPublic } from "../../starknet/stockRouteBSafety";
import ROUTE_B_JSON from "../../starknet/stockRouteB.json";
import { kvMutate, kvRead } from "../kv";
import { curveIndex, graduatedPoolKey, type CurveIndexEntry } from "./curve";
import { getCurveProfile } from "./curveProfile";
import { allLaunches, hasStoredLogo, type StarknetLaunch } from "./launches";
import { snBackground, snRpc, StarknetRpcError } from "./rpc";

/**
 * STARKPad's public token list (GET /api/starknet/tokenlist; live at https://starkpad.fun/launchpad/api/starknet/tokenlist):
 * every STARKPad launch (the launch registry, lib/server/starknet/launches.ts, and the curve pads' Created events,
 * lib/server/starknet/curve.ts) plus the platform token $STARKPAD, in the Uniswap token-list layout, so aggregators
 * (AVNU, and the wallets that read AVNU) can index them with their logos. Only STARKPad's own launches: never another
 * launchpad's token, never another launchpad's name.
 *
 * Starknet differs from the Uniswap JSON schema (which is EVM-only) in three places, on purpose:
 *  - chainId is the hex string "0x534e5f4d41494e" (the felt of the short string "SN_MAIN", starknet.js
 *    constants.StarknetChainId.SN_MAIN). As a JSON number it would be 23448594291968334, above 2^53: a JavaScript
 *    reader would round it, so the conventional hex string is used.
 *  - addresses are 0x + 64 lowercase hex (Starknet felts; no checksum).
 *  - extension values may be longer than 42 characters (addresses, transaction hashes).
 *
 * Cheap by construction: the list is built in the BACKGROUND (snBackground: the shared Starknet RPC lane's background
 * budget) at most every REFRESH_MS per server, from the store's registry and the curve index's incremental scan. A
 * request only reads the built copy; a stale copy keeps being served while a refresh runs or after one fails. The
 * last list is also kept in the store (STATE_KEY), so a restart serves it at once. Only a server that has never built
 * one (and finds none stored) waits for its first build.
 */

export const SN_MAIN_CHAIN_ID = "0x534e5f4d41494e";
export const TOKEN_LIST_NAME = "STARKPad";
/** StarkPadToken (and every listed native launch) has 18 decimals; curve tokens 6 (CURVE_TOKEN_DECIMALS). */
export const NATIVE_DECIMALS = 18;
/** At most one rebuild per server this often. */
export const REFRESH_MS = 5 * 60_000;
/** Nothing built yet (a cold server whose first build failed): the next try comes sooner than REFRESH_MS. */
const EMPTY_RETRY_MS = 60_000;
/** A build that never settles must not pin the slot (the 2026-12-07 board outage): it is dropped after this. */
const BUILD_MS = 90_000;
/** A cold server's request waits this long for the first build, then answers 503. */
const COLD_WAIT_MS = 20_000;
const STATE_KEY = "starknet:tokenlist:v1";
/** Never in the output (owner rule): STARKPAD itself was created elsewhere, and only STARKPad's own launches belong here. */
const FORBIDDEN = /launchy/i;
/** $STARKPAD (lib/starknet/v7.ts STARKPAD_TOKEN): name, symbol and decimals as the token returns them (read 2026-12-10). */
const PLATFORM = { name: "STARKPad", symbol: "STARKPAD", decimals: 18, logoPath: "/starkpad-512.png" } as const;

export interface TokenListVersion { major: number; minor: number; patch: number }
export interface TokenListPool { core: string; fee: string; tickSpacing: number; extension: string; quote: string }
export interface TokenListEntry {
  chainId: string;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  logoURI?: string;
  extensions: {
    launchpad: "starkpad";
    /** pool = a native launch (Ekubo pool from the start), curve = a bonding-curve launch, platform = $STARKPAD,
     *  stock = a route B tokenized stock on Starknet (S-*), backed 1:1 by the Robinhood Chain token in `underlying`. */
    type: "pool" | "curve" | "platform" | "stock";
    /** stock: the Robinhood Chain (4663) token it is backed by. */
    underlying?: string;
    /** The Ekubo pool key (native launches; curve launches once graduated). fee: Ekubo's 0.128 fixed-point fee, decimal. */
    pool?: TokenListPool;
    /** Curve launches: the pad that sells it (quote views, Trade events). */
    curvePad?: string;
    createdAt?: string;
    creator?: string;
    txHash?: string;
    /** The creator's signed profile (lib/starknet/profile.ts), present only when set: https links and the description
     *  (whitespace collapsed, at most 280 characters). Added 2026-12-11 (STARKPAD_PUMPFUN_METADATA_PLAN.md step 1) in
     *  the keys token-list readers already know; at most MAX_EXTENSION_KEYS keys in all (the rest stays on the
     *  per-token endpoint, /api/starknet/token-meta/{address}). */
    website?: string;
    twitter?: string;
    telegram?: string;
    description?: string;
  };
}
/** A token's public links and description, as the per-token endpoint serves them in full. */
export interface TokenLinks { website?: string; twitter?: string; telegram?: string; description?: string }
export interface TokenList {
  name: string;
  timestamp: string;
  version: TokenListVersion;
  logoURI: string;
  keywords: string[];
  tokens: TokenListEntry[];
}

// ── pure parts (exported for scripts/starknet-tokenlist.test.mjs) ─────────────────────────────────────────────────

/** The Uniswap token-list schema allows at most 10 keys in a token's `extensions`. */
export const MAX_EXTENSION_KEYS = 10;
/** Order the profile's keys are added to an entry while there is room. */
const EXTRA_KEYS = ["website", "twitter", "telegram", "description"] as const;
const httpsLink = (v: unknown): string | undefined => {
  const s = String(v ?? "").trim();
  if (!s || s.length > 200) return undefined;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && !u.username && !u.password && !u.port ? u.toString() : undefined;
  } catch { return undefined; }
};

/** A profile's public links and description (only https links; the description collapsed and capped at 280); a value
 *  that names another launchpad is dropped (the list's body must never carry it: a build would refuse it). */
export function profileExtras(p: { website?: unknown; x?: unknown; telegram?: unknown; description?: unknown } | null | undefined): TokenLinks {
  if (!p) return {};
  const out: TokenLinks = {};
  const set = (k: keyof TokenLinks, v: string | undefined) => { if (v && !FORBIDDEN.test(v)) out[k] = v; };
  set("website", httpsLink(p.website));
  set("twitter", httpsLink(p.x));
  set("telegram", httpsLink(p.telegram));
  set("description", clean(String(p.description ?? "").replace(/\p{Cc}/gu, " "), 280) || undefined);
  return out;
}

/** The profile's keys added to an entry's extensions while it has fewer than MAX_EXTENSION_KEYS (none set = the entry
 *  exactly as before). */
export function withExtras(e: TokenListEntry | null, x: TokenLinks | null | undefined): TokenListEntry | null {
  if (!e || !x) return e;
  const ext: TokenListEntry["extensions"] = { ...e.extensions };
  let n = Object.keys(ext).length;
  for (const k of EXTRA_KEYS) if (x[k] && !(k in ext) && n < MAX_EXTENSION_KEYS) { ext[k] = x[k]; n++; }
  return n === Object.keys(e.extensions).length ? e : { ...e, extensions: ext };
}

/** The profile keys an entry carries (a stored list read back after a restart). */
export function extrasOf(e: TokenListEntry): TokenLinks {
  const out: TokenLinks = {};
  for (const k of EXTRA_KEYS) if (typeof e.extensions[k] === "string") out[k] = e.extensions[k];
  return out;
}

/** 0x + 64 lowercase hex, or "" (not a felt). `zero`: 0 allowed (an empty pool extension). */
export function hex64(v: unknown, zero = false): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if ((!zero && n === 0n) || n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

/** An absolute URL on STARKPad's public site (the app's base path included: /launchpad on the live site). */
export const publicUrl = (path: string): string => STARKPAD_ORIGIN + withBase(path);

const clean = (s: unknown, max: number) => String(s ?? "").replace(/\p{Cc}/gu, "").replace(/\s+/g, " ").trim().slice(0, max).trim();
const iso = (ms: number) => (Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined);
/** A curve Created event's time is in seconds; a registry record's in ms. */
const toMs = (t: number) => (t > 0 && t < 1e12 ? t * 1000 : t);

function poolOf(p: { fee: unknown; tickSpacing: unknown; extension: unknown }, quote: unknown): TokenListPool | undefined {
  const fee = (() => { try { return BigInt(String(p.fee)).toString(); } catch { return ""; } })();
  const core = hex64(EKUBO.core), extension = hex64(p.extension, true), q = hex64(quote), tickSpacing = Number(p.tickSpacing);
  return fee && core && extension && q && Number.isSafeInteger(tickSpacing) && tickSpacing > 0 ? { core, fee, tickSpacing, extension, quote: q } : undefined;
}

/** A logo the list may point at: STARKPad's own upload URL, or a link on a host the logo proxy serves. */
const logoOk = (u: string | undefined) => !!u && (u.startsWith(STARKPAD_ORIGIN + "/") || proxyable(u)) && !FORBIDDEN.test(u);

/** A native launch's entry (null: unusable record). Its logo: the upload STARKPad serves (?image=), or a known-host link. */
export function launchEntry(l: Pick<StarknetLaunch, "token" | "name" | "symbol" | "creator" | "quote" | "pool" | "txHash" | "createdAt" | "profile">): TokenListEntry | null {
  const address = hex64(l.token);
  if (!address) return null;
  const link = l.profile?.image && /^https:\/\//.test(l.profile.image) ? l.profile.image : undefined;
  const logoURI = hasStoredLogo(l) ? publicUrl(`/api/starknet/launches?image=${address}`) : logoOk(link) ? link : undefined;
  const pool = poolOf(l.pool, l.quote);
  return withExtras({
    chainId: SN_MAIN_CHAIN_ID, address, name: clean(l.name, 60), symbol: clean(l.symbol, 20), decimals: NATIVE_DECIMALS, ...(logoURI ? { logoURI } : {}),
    extensions: { launchpad: "starkpad", type: "pool", ...(pool ? { pool } : {}), ...(iso(l.createdAt) ? { createdAt: iso(l.createdAt) } : {}), ...(hex64(l.creator) ? { creator: hex64(l.creator) } : {}), ...(hex64(l.txHash) ? { txHash: hex64(l.txHash) } : {}) },
  }, profileExtras(l.profile));
}

/** A curve launch's entry: 6 decimals; its graduated pool once it has one. */
export function curveEntry(c: Pick<CurveIndexEntry, "token" | "name" | "symbol" | "creator" | "createdAt" | "pad" | "quote" | "txHash">, logo?: string, graduated?: PoolKey | null, extras?: TokenLinks | null): TokenListEntry | null {
  const address = hex64(c.token);
  if (!address) return null;
  const pad = hex64(c.pad || CURVE.pad);
  const pool = graduated ? poolOf(graduated, c.quote || CURVE.quote) : undefined;
  const at = iso(toMs(c.createdAt));
  return withExtras({
    chainId: SN_MAIN_CHAIN_ID, address, name: clean(c.name, 60), symbol: clean(c.symbol, 20), decimals: CURVE_TOKEN_DECIMALS, ...(logoOk(logo) ? { logoURI: logo } : {}),
    extensions: { launchpad: "starkpad", type: "curve", ...(pool ? { pool } : {}), ...(pad ? { curvePad: pad } : {}), ...(at ? { createdAt: at } : {}), ...(hex64(c.creator) ? { creator: hex64(c.creator) } : {}), ...(hex64(c.txHash) ? { txHash: hex64(c.txHash) } : {}) },
  }, extras);
}

/** $STARKPAD, the platform token. */
export function platformEntry(): TokenListEntry {
  return { chainId: SN_MAIN_CHAIN_ID, address: hex64(STARKPAD_TOKEN), name: PLATFORM.name, symbol: PLATFORM.symbol, decimals: PLATFORM.decimals, logoURI: publicUrl(PLATFORM.logoPath), extensions: { launchpad: "starkpad", type: "platform" } };
}

/** The list's tokens: no unnamed or forbidden-name entries, no logo naming another launchpad, one entry per address
 *  (the first wins), $STARKPAD first, then newest first (address as the tie-break: a stable order, a stable hash). */
export function assembleTokens(entries: (TokenListEntry | null | undefined)[]): TokenListEntry[] {
  const seen = new Set<string>();
  const out: TokenListEntry[] = [];
  for (const e of entries) {
    if (!e || !e.address || !e.name || !e.symbol || seen.has(e.address)) continue;
    if (FORBIDDEN.test(e.name) || FORBIDDEN.test(e.symbol)) continue;
    seen.add(e.address);
    const { logoURI, extensions, ...rest } = e;
    out.push({ ...rest, ...(logoURI && !FORBIDDEN.test(logoURI) ? { logoURI } : {}), extensions });
  }
  const rank = (t: TokenListEntry) => (t.extensions.type === "platform" ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || (b.extensions.createdAt ?? "").localeCompare(a.extensions.createdAt ?? "") || a.address.localeCompare(b.address));
}

/** USDG on Robinhood Chain (S-USDG's backing). */
const USDG_RH = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
/** Who each route B ticker is (for the description). ETFs name the fund. */
export const STOCK_ISSUERS: Record<string, string> = {
  AAPL: "Apple Inc.", COIN: "Coinbase Global", COST: "Costco Wholesale", CRCL: "Circle Internet Group", GOOGL: "Alphabet Inc. (Class A)",
  META: "Meta Platforms", MSFT: "Microsoft", MSTR: "Strategy Inc.", MU: "Micron Technology", NVDA: "NVIDIA", PLTR: "Palantir Technologies",
  QQQ: "the Invesco QQQ ETF", SGOV: "the iShares 0-3 Month Treasury Bond ETF", SPY: "the SPDR S&P 500 ETF Trust", TSLA: "Tesla", TSM: "Taiwan Semiconductor Manufacturing (ADR)",
  // wave 3 (2026-12-15): used once their routes are deployed and in the config
  SLV: "the iShares Silver Trust", GLD: "the SPDR Gold Trust", ANT: "Anthropic, PBC (Class A)",
};
/** Route B's tokenized stocks (S-*) with logo and description, from the deployed config (lib/starknet/stockRouteB.json):
 *  none until the route is deployed and the web config written. A token list is the only place this can live: the S-
 *  token class (Hyperlane's synthetic ERC-20) has name, symbol and decimals, and no URI (checked 2026-12-13).
 *  Logos: 512 px PNGs of each company's (or ETF issuer's) mark on STARKPad's own domain, public/logos/stocks/{TICKER}.png
 *  (vector source beside it as .svg). */
export function stockEntries(json: unknown = ROUTE_B_JSON, listed: boolean = stocksPublic(process.env.NEXT_PUBLIC_STARKNET_STOCKS_B, process.env.STOCK_ROUTE_B_STAGE)): TokenListEntry[] {
  // not public yet (phase A, 2026-12-14: the deployed json ships, the flag is off, the stage is owner): no S- token in
  // the CORS'd list wallets and aggregators read. A listed one dropped later is a token taken off (nextVersion: major).
  if (!listed) return [];
  const r = parseRouteBConfig(json);
  if (!("config" in r)) return [];
  const c = r.config;
  const out: TokenListEntry[] = [];
  const entry = (sToken: string, name: string, symbol: string, decimals: number, logoPath: string, underlying: string, ticker: string, who: string): TokenListEntry => ({
    chainId: SN_MAIN_CHAIN_ID, address: hex64(sToken), name, symbol, decimals, logoURI: publicUrl(logoPath),
    extensions: {
      launchpad: "starkpad", type: "stock", underlying,
      website: publicUrl("/starknet"),
      description: `${symbol}: ${who} (${ticker}) on Starknet. Backed 1:1 by the ${ticker} token on Robinhood Chain, locked in STARKPad's stock route; burn ${symbol} to release it.`,
    },
  });
  out.push(entry(c.usdg.sToken, "S-Global Dollar", "S-USDG", 6, "/logos/tokens/usdg.svg", USDG_RH, "USDG", "Global Dollar"));
  for (const [ticker, s] of Object.entries(c.stocks)) {
    if (s.closed || !STOCK_ISSUERS[ticker]) continue;
    out.push(entry(s.sToken, s.name, s.symbol, s.decimals, `/logos/stocks/${ticker}.png`, s.token, ticker, STOCK_ISSUERS[ticker]));
  }
  return out;
}

/** Tokens a refresh couldn't re-read this time keep their last entry: every native launch when the registry was
 *  unread (`nativeUnread`) or only the chain's read-back answered (`chainSource`, which carries no logos either), the
 *  ones whose record didn't load (`missing`), and every curve launch (a pad's launch never goes away: an empty or failed
 *  curve read is a read problem). A native launch absent from a registry that answered was taken off it: dropped. */
export function carryForward(fresh: TokenListEntry[], prev: TokenListEntry[] | null | undefined, o: { nativeUnread: boolean; chainSource: boolean; missing: Iterable<string> }): TokenListEntry[] {
  if (!prev?.length) return fresh;
  const prevBy = new Map(prev.map((t) => [t.address, t]));
  const missing = new Set([...o.missing].map((a) => hex64(a)).filter(Boolean));
  const out = fresh.map((t) => {
    const p = prevBy.get(t.address);
    const u = o.chainSource && t.extensions.type === "pool" && !t.logoURI && p?.logoURI ? { ...t, logoURI: p.logoURI } : t;
    // (the chain's read-back carries no profile either: the last links and description stay)
    return o.chainSource && u.extensions.type === "pool" && p && !Object.keys(extrasOf(u)).length ? withExtras(u, extrasOf(p))! : u;
  });
  const have = new Set(out.map((t) => t.address));
  for (const p of prev) {
    if (have.has(p.address)) continue;
    const keep = p.extensions.type === "curve" || (p.extensions.type === "pool" && (o.nativeUnread || o.chainSource || missing.has(p.address)));
    if (keep) out.push(p);
  }
  return out;
}

/** The next version (token-list semver): a token taken off = major, a token added = minor, anything else = patch. */
export function nextVersion(prev: { version: TokenListVersion; tokens: TokenListEntry[] } | null | undefined, tokens: TokenListEntry[]): TokenListVersion {
  if (!prev?.version) return { major: 1, minor: 0, patch: 0 };
  const before = new Set(prev.tokens.map((t) => t.address)), now = new Set(tokens.map((t) => t.address));
  const v = prev.version;
  if ([...before].some((a) => !now.has(a))) return { major: v.major + 1, minor: 0, patch: 0 };
  if ([...now].some((a) => !before.has(a))) return { major: v.major, minor: v.minor + 1, patch: 0 };
  return { major: v.major, minor: v.minor, patch: v.patch + 1 };
}

export const tokensHash = (tokens: TokenListEntry[]) => createHash("sha256").update(JSON.stringify(tokens)).digest("hex");

export function makeList(tokens: TokenListEntry[], version: TokenListVersion, timestamp: string): TokenList {
  return { name: TOKEN_LIST_NAME, timestamp, version, logoURI: publicUrl(PLATFORM.logoPath), keywords: ["starkpad", "starknet", "launchpad"], tokens };
}

// ── the background build ────────────────────────────────────────────────────────────────────────────────────────

interface Stored { hash: string; version: TokenListVersion; timestamp: string; tokens: TokenListEntry[] }
/** `extras`: each token's links and description in full (the list's entry may hold fewer: MAX_EXTENSION_KEYS). */
interface Snapshot { builtAt: number; hash: string; list: TokenList; body: string; extras?: Map<string, TokenLinks> }
const S: { memo: Snapshot | null; job: Promise<Snapshot> | null; lastTry: number; seed: Promise<void> | null; pools: Map<string, PoolKey>; classes: Map<string, { ok: boolean; at: number }> } = { memo: null, job: null, lastTry: 0, seed: null, pools: new Map(), classes: new Map() };

/** Test hooks: forget everything this server built or seeded; make the built list (and the last try) `ms` older. */
export function resetTokenListForTests() { S.memo = null; S.job = null; S.lastTry = 0; S.seed = null; S.pools.clear(); S.classes.clear(); }
export function backdateTokenListForTests(ms: number) { if (S.memo) S.memo.builtAt -= ms; S.lastTry -= ms; }

async function eachLimit<T>(items: T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await f(items[i++]); }));
}

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error("token list build timed out")), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
}

/** The curve launches' entries; a logo or pool read that failed keeps the last one. `full`: each one's profile links
 *  and description as read this time (absent: unread, the last copy stays). */
async function curveEntries(list: CurveIndexEntry[], prevBy: Map<string, TokenListEntry>, full: Map<string, TokenLinks>, prevExtras?: Map<string, TokenLinks>): Promise<TokenListEntry[]> {
  const out: TokenListEntry[] = [];
  await eachLimit(list, 4, async (c) => {
    const address = hex64(c.token);
    if (!address) return;
    const prev = prevBy.get(address);
    // (a profile is never deleted, only replaced: none at all = the store didn't answer, or never set; the last logo stays)
    let logo: string | undefined;
    let extras: TokenLinks | undefined;
    try {
      const p = await getCurveProfile(address, (t, v) => publicUrl(`/api/starknet/curve?profileImg=${t}&v=${v}`));
      logo = p ? p.image || undefined : prev?.logoURI;
      if (p) full.set(address, (extras = profileExtras(p)));
    } catch { logo = prev?.logoURI; }
    extras ??= prevExtras?.get(address) ?? (prev ? extrasOf(prev) : undefined);
    let pool: PoolKey | null = S.pools.get(address) ?? null;
    if (!pool) {
      try {
        pool = await graduatedPoolKey(address, c.pad || CURVE.pad);
        if (pool) S.pools.set(address, pool); // a graduated pool never changes
      } catch {
        const pp = prev?.extensions.pool;
        pool = pp ? { token0: "", token1: "", fee: BigInt(pp.fee), tickSpacing: pp.tickSpacing, extension: pp.extension } : null;
      }
    }
    const e = curveEntry(c, logo, pool, extras);
    if (e) out.push(e);
  });
  return out;
}

// ── on chain, as a STARKPad token ─────────────────────────────────────────────────────────────────────────────────
// A public feed names only contracts the CHAIN has, deployed from a STARKPad token class. (2026-12-10: a development
// store, filled by launches on a local mainnet fork, held 153 records whose addresses and transactions mainnet never
// had; they looked like 179 launches.) One getClassHashAt per token per server (a match is kept for good, a miss
// re-read hourly), in the background lane like the rest of the build.
const NATIVE_CLASSES = [V2.tokenClass, ...(V7 ? [V7.tokenClass] : [])];
const CURVE_CLASSES = [CURVE.tokenClass, CURVE_V2?.tokenClass, CURVE_V3?.tokenClass, CURVE_V4?.tokenClass].filter((c): c is string => !!c);
const MISS_RECHECK_MS = 60 * 60_000;
/** true = deployed from one of `classes` (null: any class, v1 launches' generic preset); false = not deployed / another
 *  class; null = no answer this time. */
async function onChainAs(address: string, classes: string[] | null): Promise<boolean | null> {
  const hit = S.classes.get(address);
  if (hit && (hit.ok || Date.now() - hit.at < MISS_RECHECK_MS)) return hit.ok;
  try {
    const cls = await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: address });
    const ok = !classes || classes.some((c) => { try { return BigInt(c) === BigInt(cls); } catch { return false; } });
    S.classes.set(address, { ok, at: Date.now() });
    return ok;
  } catch (e) {
    if (e instanceof StarknetRpcError && e.code === 20) { S.classes.set(address, { ok: false, at: Date.now() }); return false; } // contract not found
    return null;
  }
}
/** The entries the chain confirms; an unanswered check keeps an entry the last list had (it was confirmed then).
 *  `confirmed`: how many the chain confirmed this time. */
async function confirmOnChain(entries: TokenListEntry[], classesOf: (t: TokenListEntry) => string[] | null, prevBy: Map<string, TokenListEntry>): Promise<{ kept: TokenListEntry[]; confirmed: number }> {
  const verdict = new Map<string, boolean | null>();
  await eachLimit(entries, 4, async (t) => { verdict.set(t.address, await onChainAs(t.address, classesOf(t))); });
  const kept = entries.filter((t) => verdict.get(t.address) === true || (verdict.get(t.address) === null && prevBy.has(t.address)));
  return { kept, confirmed: entries.filter((t) => verdict.get(t.address) === true).length };
}

/** The new version and its time: unchanged content keeps both; a change is versioned once, in the store (a CAS, so
 *  servers sharing it agree), else in memory only. */
async function settle(tokens: TokenListEntry[], hash: string, prev: Snapshot | null): Promise<{ version: TokenListVersion; timestamp: string }> {
  if (prev && prev.hash === hash) return { version: prev.list.version, timestamp: prev.list.timestamp };
  const local = () => ({ version: nextVersion(prev ? { version: prev.list.version, tokens: prev.list.tokens } : null, tokens), timestamp: new Date().toISOString() });
  try {
    return await kvMutate<Stored | null, { version: TokenListVersion; timestamp: string }>(STATE_KEY, () => null, (cur) => {
      if (cur && cur.hash === hash && cur.version) return { result: { version: cur.version, timestamp: cur.timestamp } };
      const version = nextVersion(cur?.version ? cur : prev ? { version: prev.list.version, tokens: prev.list.tokens } : null, tokens);
      const timestamp = new Date().toISOString();
      return { next: { hash, version, timestamp, tokens }, result: { version, timestamp } };
    });
  } catch {
    return local();
  }
}

async function build(prev: Snapshot | null): Promise<Snapshot> {
  return snBackground(async () => {
    const prevTokens = prev?.list.tokens ?? null;
    const prevBy = new Map((prevTokens ?? []).map((t) => [t.address, t]));
    // staged access (flag-dark): launches not yet open to everyone stay off the public token list
    const [nat0, cur, hidden] = await Promise.allSettled([allLaunches(), curveIndex(), hiddenLaunches()]);
    const nat = nat0.status === "fulfilled" && hidden.status === "fulfilled" && hidden.value.size ? { ...nat0, value: { ...nat0.value, launches: onlyListed(nat0.value.launches, hidden.value) } } : nat0;
    if (cur.status === "fulfilled" && hidden.status === "fulfilled" && hidden.value.size) cur.value = onlyListed(cur.value, hidden.value);
    // The first list needs the registry's launches: never $STARKPAD alone (or curve launches alone) passed off as
    // STARKPad's list because the registry didn't answer. Later refreshes keep the last entries instead (carryForward).
    if (!prevTokens && (nat.status === "rejected" || !nat.value.launches.length)) throw nat.status === "rejected" ? nat.reason : new Error("the launch registry answered empty: no list until it has launches");
    // v2 launches: StarkPadToken / StarkPadTokenV7; a v1 launch (the generic preset): any deployed contract
    const v1 = new Set(nat.status === "fulfilled" ? nat.value.launches.filter((l) => (l.version ?? 1) === 1).map((l) => hex64(l.token)) : []);
    const nativeAll = (nat.status === "fulfilled" ? nat.value.launches.map(launchEntry) : []).filter((t): t is TokenListEntry => !!t);
    const full = new Map<string, TokenLinks>();
    if (nat.status === "fulfilled" && nat.value.source === "store") for (const l of nat.value.launches) { const a = hex64(l.token); if (a) full.set(a, profileExtras(l.profile)); }
    const nativeOk = await confirmOnChain(nativeAll, (t) => (v1.has(t.address) ? null : NATIVE_CLASSES), prevBy);
    if (!prevTokens && !nativeOk.confirmed) throw new Error("couldn't confirm the registry's launches on chain: no list yet");
    const native = nativeOk.kept;
    const curve = cur.status === "fulfilled" ? (await confirmOnChain(await curveEntries(cur.value, prevBy, full, prev?.extras), () => CURVE_CLASSES, prevBy)).kept : [];
    const fresh = assembleTokens([platformEntry(), ...stockEntries(), ...native, ...curve]);
    // A registry that answered EMPTY while the last list had launches is a read problem (a fresh store, 2026-12-06), not
    // every launch delisted: those keep their entries.
    const hadNative = !!prevTokens?.some((t) => t.extensions.type === "pool");
    const tokens = assembleTokens(carryForward(fresh, prevTokens, {
      nativeUnread: nat.status === "rejected" || (hadNative && !nat.value.launches.length),
      chainSource: nat.status === "fulfilled" && nat.value.source === "chain",
      missing: nat.status === "fulfilled" ? nat.value.missing : [],
    }));
    // never versioned, stored or served: the last list stays
    if (FORBIDDEN.test(JSON.stringify(tokens))) throw new Error("token list: a forbidden name got through");
    const hash = tokensHash(tokens);
    const { version, timestamp } = await settle(tokens, hash, prev);
    const list = makeList(tokens, version, timestamp);
    const extras = new Map(tokens.map((t) => [t.address, full.get(t.address) ?? prev?.extras?.get(t.address) ?? extrasOf(t)] as const));
    return { builtAt: Date.now(), hash, list, body: JSON.stringify(list), extras };
  });
}

/** Starts a rebuild unless one is running or the last try was too recent. Never awaited by a request with a list. */
export function refreshTokenList(force = false): Promise<Snapshot> | null {
  const now = Date.now();
  if (S.job) return S.job;
  if (!force && now - S.lastTry < (S.memo ? REFRESH_MS : EMPTY_RETRY_MS)) return null;
  S.lastTry = now;
  const prev = S.memo;
  const job = withDeadline(build(prev), BUILD_MS)
    .then((snap) => { S.memo = snap; return snap; })
    .finally(() => { if (S.job === job) S.job = null; });
  S.job = job;
  job.catch((e) => console.warn("[tokenlist] refresh failed", String((e as Error)?.message ?? e).slice(0, 200)));
  return job;
}

/** The last list kept in the store (once per server): a restart serves it at once and rebuilds behind it. */
function seedFromStore(): Promise<void> {
  S.seed ??= (async () => {
    const got = await kvRead<Stored | null>(STATE_KEY, null).catch(() => null);
    const v = got?.read ? got.v : null;
    if (S.memo || !v?.tokens?.length || !v.version || !v.timestamp) return;
    const list = makeList(v.tokens, v.version, v.timestamp);
    const body = JSON.stringify(list);
    if (FORBIDDEN.test(body)) return;
    S.memo = { builtAt: 0, hash: v.hash, list, body, extras: new Map(v.tokens.map((t) => [t.address, extrasOf(t)] as const)) }; // as old as can be: the first request rebuilds behind it
  })();
  return S.seed;
}

/**
 * What a request serves: the built list (fresh or stale) at once, starting a background rebuild when it is older than
 * REFRESH_MS. null = none built yet and the first build didn't finish in COLD_WAIT_MS (the route answers 503).
 */
export async function tokenListForRequest(): Promise<{ body: string; builtAt: number; stale: boolean } | null> {
  if (!S.memo) await seedFromStore();
  if (S.memo) {
    const stale = Date.now() - S.memo.builtAt >= REFRESH_MS;
    if (stale) refreshTokenList();
    return { body: S.memo.body, builtAt: S.memo.builtAt, stale };
  }
  const job = refreshTokenList() ?? S.job;
  if (job) await withDeadline(job, COLD_WAIT_MS).catch(() => null);
  const built = S.memo as Snapshot | null; // (set by the build awaited above)
  return built ? { body: built.body, builtAt: built.builtAt, stale: false } : null;
}

/**
 * One token of the served list (the per-token metadata and logo routes, lib/server/starknet/listingMeta.ts): its entry and
 * its links and description in full, from the same built copy the list serves (a request never reads the chain).
 * null = not on the list (not a STARKPad launch, or not yet: the list refreshes every REFRESH_MS); "unavailable" = no
 * list built yet.
 */
export async function tokenListEntry(address: string): Promise<{ entry: TokenListEntry; extras: TokenLinks } | null | "unavailable"> {
  const a = hex64(address);
  const got = await tokenListForRequest();
  const memo = S.memo as Snapshot | null;
  if (!got || !memo) return "unavailable";
  if (!a) return null;
  const entry = memo.list.tokens.find((t) => t.address === a);
  return entry ? { entry, extras: memo.extras?.get(a) ?? extrasOf(entry) } : null;
}
