import "server-only";
import { getAddress } from "viem";
import { mirrorDeployments } from "../mirrors";
import { stockLogoPngPath } from "../stockLogo";
import { BASE_PATH } from "../basePath";
import { CHAINS, quotesFor, requireChain, v2DexId, v2DexLabel, type LaunchpadChain } from "../chains";
import { clientsFor } from "./client";
import { getToken, getTokenLookup, listTokens, type TokenSummary } from "./read";
import { isUnread, UNREAD_ANTISNIPE, UNREAD_KYC, UNREAD_QUOTE_USD } from "../unread";
import { mapLimited, swrCache } from "./cache";
import { logGate } from "./logSweep";
import { checkVerified, lastOutcome } from "./verifyContract";
import { isMoveChain } from "./moveRead";
import { launchpadAbi } from "../generated/launchpad.abi";

/**
 * Crawler-facing token metadata.
 *
 * No aggregator (GMGN, DexScreener, DexTools, GeckoTerminal, Birdeye) accepts a
 * submission. They discover tokens from on-chain DEX activity on the mainnets they
 * support and then enrich from whatever public metadata they can reach. So the only
 * lever we actually have is: when they look, nothing is missing or malformed.
 *
 * This module is that surface. It is the single place that turns a TokenSummary into
 * the flat, boring, standard-shaped record a crawler expects, so /api/token-info,
 * /api/tokenlist, the OG card and the indexability panel can never disagree about what
 * a token "is".
 */

/** Every launch mints a fixed 1e9 supply of an 18-decimal token (LaunchToken). */
export const TOKEN_DECIMALS = 18;
export const TOTAL_SUPPLY_UNITS = 1_000_000_000;
export const TOTAL_SUPPLY_RAW = (BigInt(TOTAL_SUPPLY_UNITS) * 10n ** BigInt(TOKEN_DECIMALS)).toString();

const ZERO = "0x0000000000000000000000000000000000000000";

// ---------------------------------------------------------------------------
// Public origin
// ---------------------------------------------------------------------------

/**
 * The absolute origin this app is served from. Every URL a crawler sees has to be
 * absolute (a relative logoURI or sitemap entry is simply dropped), and none of the
 * existing config carried one, so it is resolved here once:
 *   NEXT_PUBLIC_SITE_URL  - set this in production, it is the only reliable answer
 *   VERCEL_PROJECT_PRODUCTION_URL / VERCEL_URL - the deployment's own hostname
 *   localhost - dev
 */
export function siteOrigin(): string {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (explicit) {
    const withScheme = /^https?:\/\//i.test(explicit) ? explicit : `https://${explicit}`;
    try {
      return new URL(withScheme).origin;
    } catch {
      /* malformed override - fall through rather than emit a broken absolute URL */
    }
  }
  const vercel = (process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || "").trim();
  if (vercel) return `https://${vercel.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}`;
  return `http://localhost:${process.env.PORT || 3100}`;
}

/** Absolute URL for an app path, honouring the configured basePath. */
export function siteUrl(path = "/"): string {
  const p = path.startsWith("/") ? path : `/${path}`;
  // The site root has to keep a path component ("https://host/", not "https://host") or a
  // sitemap <loc> reads as a bare origin. With a basePath the basePath IS the path.
  const tail = p === "/" ? (BASE_PATH ? "" : "/") : p;
  return `${siteOrigin()}${BASE_PATH}${tail}`;
}

/** Canonical, shareable page for one token. Carries the chain so the link is unambiguous. */
export function tokenPageUrl(chainKey: string, address: string): string {
  return `${siteUrl(`/token/${address}`)}?chain=${encodeURIComponent(chainKey)}`;
}

// ---------------------------------------------------------------------------
// Launch timestamps
// ---------------------------------------------------------------------------

/**
 * `getLaunch` does not expose a launch time and TokenSummary.createdAt is always 0, but
 * the `Launched` event carries one. Crawlers and sitemaps both want it, so it is scanned
 * ONCE per chain (one unfiltered sweep over the single launchpad address, bucketed by
 * token) and kept: a launch time is immutable, so a later scan can only ever add to it.
 *
 * Same transport preference as lib/server/read.ts: Blockscout serves keyless full-history
 * getLogs in one call; a failure trips the shared 60s breaker and falls back to windowed
 * scans over the public RPC. A scan that comes back short degrades to "unknown", never to
 * a wrong timestamp.
 */
const launchTimeAcc = new Map<string, Record<string, number>>();

async function scanLaunchTimes(chainKey: string): Promise<Record<string, number>> {
  const c = clientsFor(chainKey);
  const acc: Record<string, number> = { ...(launchTimeAcc.get(c.cfg.key) ?? {}) };
  const take = (logs: any[]) => {
    for (const l of logs) {
      const t = String(l?.args?.token ?? "").toLowerCase();
      const ts = Number(l?.args?.timestamp ?? 0);
      if (/^0x[0-9a-f]{40}$/.test(t) && Number.isFinite(ts) && ts > 0 && !acc[t]) acc[t] = ts;
    }
  };
  const params = { address: c.addr.launchpad, abi: launchpadAbi as any, eventName: "Launched" as any };
  const latest = await c.publicClient.getBlockNumber();

  const bsOk = c.blockscout && (!c.blockscoutDownUntil || Date.now() > c.blockscoutDownUntil);
  if (bsOk) {
    try {
      take((await c.logClient.getContractEvents({ ...params, fromBlock: c.fromBlock, toBlock: latest })) as any[]);
      c.blockscoutDownUntil = undefined;
      launchTimeAcc.set(c.cfg.key, acc);
      return acc;
    } catch {
      c.blockscoutDownUntil = Date.now() + 60_000; // trip the shared breaker, fall through
    }
  }

  // Bounded like getEventsChunked's sweeps: sparse windows return WITHOUT erroring, so an
  // error-only break lets this walk (latest - fromBlock)/logStep serial calls - hundreds on
  // a fast-head chain - and blow the serverless budget. Cap the windows and the wall clock;
  // a partial map degrades a launch date to "unknown", which the doc above already promises.
  const LT_WINDOW_CAP = 800;
  const LT_BUDGET_MS = 7_000;
  const t0 = Date.now();
  let windows = 0;
  const client = c.blockscout ? c.publicClient : c.logClient;
  for (let from = c.fromBlock; from <= latest; from += c.logStep + 1n) {
    if (++windows > LT_WINDOW_CAP || Date.now() - t0 > LT_BUDGET_MS) break;
    const to = from + c.logStep > latest ? latest : from + c.logStep;
    try {
      take((await logGate(c.cfg)(() => client.getContractEvents({ ...params, fromBlock: from, toBlock: to }))) as any[]);
    } catch {
      break; // public RPCs refuse archive getLogs - keep whatever was collected
    }
  }
  launchTimeAcc.set(c.cfg.key, acc);
  return acc;
}

/** token address (lowercase) -> unix seconds, per chain. */
export const launchTimes = swrCache(scanLaunchTimes, {
  fresh: 300_000,
  // A launch time never changes, so a "stale" map is still correct - the only thing a
  // refresh adds is newer launches. Never block on a re-scan once we have one.
  stale: 86_400_000,
  max: 40, // bounded by the chain count
  serveStaleOnError: true, // a missing launch date is better than a failed page
});

// ---------------------------------------------------------------------------
// The record itself
// ---------------------------------------------------------------------------

export interface TokenInfoSocials {
  website?: string;
  twitter?: string;
  telegram?: string;
  discord?: string;
}

export interface TokenInfo {
  /** EIP-55 checksummed. */
  address: string;
  chainId: number;
  /** Our chain key, e.g. "base-sepolia". */
  chain: string;
  chainName: string;
  /** False = a testnet. Aggregators do not index testnets, and saying so is the point. */
  mainnet: boolean;
  name: string;
  symbol: string;
  decimals: number;
  /** Raw base units as a decimal string - a uint256 does not survive JSON numbers. */
  totalSupply: string;
  totalSupplyFormatted: string;
  /** Creator-uploaded raster data URI, or "" when none was supplied. */
  logoURI: string;
  /** Always-available HTTP image (the OG card) for consumers that cannot take a data URI. */
  ogImage: string;
  description: string;
  website: string;
  socials: TokenInfoSocials;
  /**
   * Free-form labels. The LP ones are TENSED: a bonding curve that has not migrated holds
   * no LP position anywhere (the supply sits on the curve inside the launchpad), so
   * "lp-locked" / "lp-burned" would be claims about a pool that does not exist yet. Those
   * launches carry "lp-lock-at-grad" / "lp-burn-at-grad" instead, which the Uniswap token
   * list drops on purpose: its tag ids are capped at 10 word characters and a future-tense
   * promise is not representable in a format wallets render without any tense at all.
   */
  tags: string[];
  creator: string;
  pool: {
    address: string;
    /**
     * Machine-readable venue id: "uniswap-v3", "uniswap-v2" or "pancakeswap-v2".
     *
     * THIS IS DECODED, NOT READ. A consumer picks an ABI from it, and the two protocols
     * share no method: a v2 pair answers `getReserves()` and has no `slot0()`. It is
     * therefore derived from the launch's OWN `gradV2` flag - the same per-token fact
     * `LaunchToken._update` branches on - and never from the chain's default venue.
     */
    dex: string;
    dexLabel: string;
    /** Uniswap-v3 fee tier in hundredths of a bip. 0 on a v2 pair, which has no tiers: its
     *  swap fee is a constant baked into the pair's own code and is exposed nowhere. */
    feeTier: number;
    quote: { address: string; symbol: string; decimals: number };
    /** False while a bonding-curve token has not graduated: no swaps exist to crawl yet. */
    active: boolean;
  };
  /** Where trading happens RIGHT NOW. A pre-graduation curve is "bonding-curve" whatever
   *  venue it is bound for; `pool.dex` names that venue for the same launch. */
  tradingVenue: "bonding-curve" | "uniswap-v3" | "uniswap-v2" | "pancakeswap-v2";
  /**
   * What a trade costs, because a consumer that cannot read the page cannot be told in
   * prose. `feeOnTransfer` is the one that breaks software rather than budgets, and it is
   * true on BOTH live venues: `LaunchToken._update` levies the BUY leg (`from == pair`) on
   * every venue and gates only the SELL leg (`to == pair`) on `v2Venue`.
   *
   * The failure is different on each venue, which is why `feeOnTransferLegs` exists next to
   * the boolean rather than instead of it:
   *   v2 pair - both legs. A plain `swapExactTokensForTokens` sell credits the pair the net
   *     while it quoted off the gross, and the pair's own K check REVERTS.
   *   v3 pool - the buy leg only. `exactInputSingle` checks `amountOutMinimum` against the
   *     POOL-REPORTED gross, so the slippage guard PASSES at zero tolerance while the
   *     recipient is short by `currentBps`. Nothing reverts and nothing warns.
   * Measured in wei on a BNB Chain fork, both directions on both venues, by
   * `contracts/script/prove-feed-shape.mjs`.
   */
  tax: {
    /** The steady creator tax, in bps. Off the launch record, which is read or this token is
     *  not published at all. */
    baseBps: number;
    /**
     * What a trade pays right now: higher than `baseBps` while the anti-snipe launch tax is
     * still decaying. This is the number a quote has to clear.
     *
     * `null` = THE TOKEN DID NOT SAY. It used to fall back to `baseBps`, which is not a
     * conservative default here: `MAX_LAUNCH_TAX` is 3000 bps and a launch may sit there for
     * seven days, so an aggregator discounting an exact-in quote by 200 bps when the token is
     * withholding 3000 gets a fill it cannot explain and no error anywhere. A consumer that
     * cannot handle null must treat `baseBps` as a FLOOR and not as the rate - the same rule
     * `verified.source: null` already asks for on this record.
     */
    currentBps: number | null;
    /** True when the token withholds on ANY leg, i.e. whenever a plain router path is
     *  either shorted or reverted. Never a claim that both legs are safe. */
    feeOnTransfer: boolean;
    /**
     * WHICH legs the token levies, because the two cases have different remedies and
     * `true` alone under-informs a consumer that could route correctly if it knew.
     *   "none" - the bonding curve: `pair` is still address(0), the launchpad charges both
     *     legs of the curve itself, and an ordinary transfer is untaxed.
     *   "buy"  - a v3 pool: discount an exact-in quote by `currentBps`; the sell leg is
     *     exact and needs no special handling.
     *   "both" - a v2 pair: use the ...SupportingFeeOnTransferTokens entry points.
     */
    feeOnTransferLegs: "none" | "buy" | "both";
  };
  launchedAt: number | null;
  launchedAtIso: string | null;
  verified: {
    /** null = not checked on this path (list responses do not fan out to Sourcify). */
    source: boolean | null;
    match: string | null;
    url: string | null;
    /** null = the attestation registry did not answer. `false` is a statement about a
     *  creator; an unreachable store is not evidence for it. */
    creatorKyc: boolean | null;
  };
  /**
   * PRICE AND MARKET CAP IN DOLLARS, OR `null` WHEN WE DID NOT MEASURE THE DOLLAR.
   *
   * Both are `<price in the quote asset> * <the quote asset's USD price>`, and the second
   * half is a CoinGecko fetch that fails to a fixed constant: `lib/server/prices.ts` says in
   * as many words that its anchor is "a ROUND ORDER OF MAGNITUDE on purpose, not a quote".
   * Published as bare numbers, that constant arrived here as a market cap - measured, on one
   * fork, in one second: the token page correctly printed "MARKET CAP 45.872 WBNB" while this
   * endpoint published `marketCapUsd: 28991.92`, which is `45.872 * 600`, with nothing on the
   * record saying which of the two halves was a reading.
   *
   * THIS IS THE AGGREGATOR SURFACE. A crawler cannot read the caveats the page puts in a
   * tooltip, and it does not get a second chance to ask. So the same rule the two fields
   * below it already follow applies: a figure that rests on a read that did not come back is
   * `null`, which is a statement, and never a plausible number, which is not.
   *
   * A consumer that needs a figure regardless should read `pool.quote` and price the pair
   * itself - that half IS measured, and it is on this record.
   */
  priceUsd: number | null;
  marketCapUsd: number | null;
  /** Block explorer token page, "" when the chain has none configured. */
  explorer: string;
  /** Canonical page on this site. */
  url: string;
}

type SourceState = { source: boolean | null; match: string | null; url: string | null };

/** Cheap (persisted outcome only, no network) source-verification state. */
async function storedSource(chainKey: string, address: string): Promise<SourceState> {
  try {
    const rec = await lastOutcome(chainKey, address);
    if (!rec) return { source: null, match: null, url: null };
    const ok = rec.status === "verified" || rec.status === "already";
    return { source: ok, match: rec.match ?? null, url: ok ? (rec.url ?? null) : null };
  } catch {
    return { source: null, match: null, url: null };
  }
}

/** Live (Sourcify round trip) source-verification state, for single-token reads. */
async function liveSource(chainKey: string, address: string): Promise<SourceState> {
  try {
    const chk = await checkVerified(chainKey, address);
    if (chk.verified) return { source: true, match: chk.match, url: `https://sourcify.dev/#/lookup/${getAddress(address)}` };
    // "Sourcify is unreachable" is not "unverified" - fall back to whatever we persisted.
    if (!chk.available) return await storedSource(chainKey, address);
    const stored = await storedSource(chainKey, address);
    return stored.source ? stored : { source: false, match: null, url: null };
  } catch {
    return await storedSource(chainKey, address);
  }
}

function quoteFor(cfg: LaunchpadChain, addr: string) {
  const lc = (addr || "").toLowerCase();
  const hit = quotesFor(cfg).find((q) => q.address.toLowerCase() === lc);
  return hit ?? { address: addr || cfg.contracts.weth, symbol: cfg.baseSymbol, decimals: cfg.baseDecimals ?? 18 };
}

function buildInfo(cfg: LaunchpadChain, t: TokenSummary, launchedAt: number | null, src: SourceState): TokenInfo {
  const address = getAddress(t.address);
  const onCurve = t.mode === "CURVE" && !t.graduated;
  const pool = t.pool && t.pool.toLowerCase() !== ZERO ? getAddress(t.pool) : "";
  const q = quoteFor(cfg, t.quote);
  // WHICH PROTOCOL THIS LAUNCH'S POOL ADDRESS ACTUALLY IS. Per-token, not per-chain: a
  // chain with a graduator still runs V3LP launches straight into a v3 pool, and `gradV2`
  // is claimed at launch (Launchpad.sol:539), so it is already true through the whole
  // bonding phase - which is exactly when the pool address is published but not yet live.
  const v2Pair = t.gradV2 === true;
  const dex = v2Pair ? v2DexId(cfg) : "uniswap-v3";
  // WHICH LEGS THE TOKEN ITSELF WITHHOLDS ON. The venue decides how MANY legs are short,
  // never whether ANY are, and reading it off `gradV2` alone published `false` for a v3
  // launch that withholds on every buy.
  //
  // `LaunchToken._update` is the whole rule and it is asymmetric on purpose (LaunchToken.sol
  // :221 "BUY - from == p, on every venue", :237 "SELL - to == p, AND ONLY ON A V2 PAIR"):
  //   BUY  (`from == pair`) - levied on EVERY venue. A v3 pool is credited the gross it
  //     computed and the SHORTFALL is taken out of the leg leaving it, which the pool never
  //     checks, so it neither reverts nor notices.
  //   SELL (`to == pair`)  - levied only when `v2Venue`. On v3 it cannot be: the pool would
  //     be left short of the input it priced the swap off and would revert every sell.
  //
  // The tax is a TRANSFER tax exactly while `pair != address(0)`, and the only three writers
  // are `_setupV3LP` (a V3LP launch), `_graduate` and `_graduateV2` - so `pair` is zero for
  // precisely the launches that are still on the curve, where the launchpad charges both
  // legs itself and an ordinary transfer is untaxed. `onCurve` IS that condition, so it is
  // the guard rather than a defensive one that could fall back to under-warning.
  const feeOnTransferLegs: TokenInfo["tax"]["feeOnTransferLegs"] = onCurve ? "none" : v2Pair ? "both" : "buy";
  const feeOnTransfer = feeOnTransferLegs !== "none";
  // TENSE. A curve that has not migrated has no LP anywhere, so the disposition is a
  // promise rather than a fact and is labelled as one. See TokenInfo.tags.
  const lpTag = onCurve
    ? t.lpMode === "burn"
      ? "lp-burn-at-grad"
      : "lp-lock-at-grad"
    : t.lpMode === "burn"
      ? "lp-burned"
      : "lp-locked";
  // The USD reference is a fetch, not a chain read, and it fails to a constant rather than to
  // an error - so every dollar figure on this record can be a multiple of a guess while every
  // on-chain field beside it is perfect. `read.ts` sets this flag only when there IS a figure
  // to mistrust: a quote asset with no USD market at all answers 0, which is a real answer.
  const usdUnread = isUnread(t, UNREAD_QUOTE_USD);
  const tags = [t.sector, t.category, lpTag];
  if (feeOnTransfer) tags.push("fee-on-transfer");
  if (src.source) tags.push("verified-source");
  if (t.kyc) tags.push("kyc-creator");

  return {
    address,
    chainId: cfg.chainId,
    chain: cfg.key,
    chainName: cfg.label,
    mainnet: cfg.mainnet === true,
    name: t.name,
    symbol: t.symbol,
    decimals: TOKEN_DECIMALS,
    totalSupply: TOTAL_SUPPLY_RAW,
    totalSupplyFormatted: String(TOTAL_SUPPLY_UNITS),
    logoURI: t.logo,
    ogImage: siteUrl(`/api/og/${address}`), // stable: the page's own card path is build-hashed in Next 16
    description: t.description,
    website: t.socials?.website ?? t.utilityUrl ?? "",
    socials: { ...t.socials },
    tags: [...new Set(tags.filter(Boolean))],
    creator: getAddress(t.creator),
    pool: {
      address: pool,
      dex,
      dexLabel: v2Pair ? v2DexLabel(cfg) : cfg.dex,
      feeTier: v2Pair ? 0 : cfg.feeTier,
      quote: { address: getAddress(q.address), symbol: q.symbol, decimals: q.decimals },
      active: !onCurve && !!pool,
    },
    tradingVenue: onCurve ? "bonding-curve" : (dex as TokenInfo["tradingVenue"]),
    tax: {
      baseBps: t.taxBps,
      // null, not the base rate: see the field doc. `read.ts` publishes 0 with the read named
      // in `unread`, and 0 would read as "untaxed" to anything that skips the doc.
      currentBps: isUnread(t, UNREAD_ANTISNIPE) ? null : t.currentTaxBps,
      // The boolean answers "can a plain router path be trusted here", which on both live
      // venues is no. `feeOnTransferLegs` answers "which leg", which is the difference
      // between reverting and silently paying short, and therefore between two different
      // remedies. See the field docs on TokenInfo.tax.
      feeOnTransfer,
      feeOnTransferLegs,
    },
    launchedAt,
    launchedAtIso: launchedAt ? new Date(launchedAt * 1000).toISOString() : null,
    verified: { source: src.source, match: src.match, url: src.url, creatorKyc: isUnread(t, UNREAD_KYC) ? null : t.kyc },
    // null, not the product: see the field docs. Exactly the shape of the two lines above -
    // a read that did not come back is named, not rounded off into a number a machine cannot
    // tell from a measurement. `contracts/script/prove-feed-shape.mjs` enumerates every field
    // on this record whose name ends in "Usd" and requires each one to obey this, so a NEW
    // dollar field fails the rule rather than shipping silent.
    priceUsd: usdUnread ? null : t.priceUsd,
    marketCapUsd: usdUnread ? null : t.mcapUsd,
    explorer: cfg.explorer ? `${cfg.explorer}/token/${address}` : "",
    url: tokenPageUrl(cfg.key, address),
  };
}

async function computeInfo(key: string): Promise<TokenInfo | null> {
  const [chainKey, address] = key.split("|");
  const cfg = requireChain(chainKey);
  const found = await getTokenLookup(chainKey, address);
  // (a read that did not come back is not an unknown token: the last record is served, or the caller says "try again")
  if (found.state === "unread") throw new Error("the token did not read just now");
  const t = found.token;
  if (!t) return null;
  const [times, src] = await Promise.all([
    // .catch covers a rejection but not a hang; the budget covers both. The scan keeps
    // running and fills the swr cache, so the next request carries the date this one missed.
    withBudget(launchTimes(chainKey).catch(() => ({}) as Record<string, number>), CHAIN_BUDGET_MS, {} as Record<string, number>),
    liveSource(chainKey, address),
  ]);
  return buildInfo(cfg, t, times[t.address.toLowerCase()] ?? null, src);
}

/**
 * One token's crawler record. Publicly readable and cached hard: the endpoint is meant to
 * be hammered by machines, and every input is already public on-chain data.
 */
export const tokenInfo = swrCache(computeInfo, { fresh: 60_000, stale: 600_000, max: 500, serveStaleOnError: true });

/** `tokenInfo` for a chain + address, with the key shape kept in one place. */
export function tokenInfoFor(chainKey: string, address: string): Promise<TokenInfo | null> {
  return tokenInfo(`${requireChain(chainKey).key}|${address.toLowerCase()}`);
}

async function computeInfoList(chainKey: string): Promise<TokenInfo[]> {
  const cfg = requireChain(chainKey);
  const [tokens, times] = await Promise.all([
    listTokens(cfg.key),
    withBudget(launchTimes(cfg.key).catch(() => ({}) as Record<string, number>), CHAIN_BUDGET_MS, {} as Record<string, number>),
  ]);
  // The list path deliberately does NOT fan out to Sourcify (that would be one external
  // round trip per token on a public endpoint). It reports what we already persisted, and
  // `source: null` honestly means "not checked here" rather than "unverified".
  const srcs = await mapLimited(tokens, 8, (t) => storedSource(cfg.key, t.address));
  return tokens.map((t, i) => buildInfo(cfg, t, times[t.address.toLowerCase()] ?? null, srcs[i]));
}

/**
 * Every launched token on one chain, as crawler records.
 *
 * `stale` is a day on purpose. A crawler feed must never LOSE tokens it has already
 * published: with a short stale window a slow chain eventually falls past it, the next
 * read blocks on a full re-scan, the per-chain budget below cuts it off, and the response
 * silently drops that chain's tokens. A long window means a chain that has answered once
 * is served instantly forever after, and only a never-seen chain can be missing.
 */
export const tokenInfoList = swrCache(computeInfoList, { fresh: 60_000, stale: 86_400_000, max: 40, serveStaleOnError: true });

/**
 * Per-chain budget for the cross-chain fan-outs. The app is configured with chains whose
 * RPCs may be unreachable (a local node that is not running, a throttled public endpoint),
 * and a crawler-facing endpoint must answer in bounded time whatever the chains are doing.
 * The slow scan is NOT cancelled - it keeps running and fills the cache, so the next
 * request carries the chain that missed this one.
 */
const CHAIN_BUDGET_MS = 6000;

function withBudget<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

/**
 * Every launched token on every configured chain, plus the chains that could not answer.
 * One bad chain never blanks the rest, and a partial answer is REPORTED rather than passed
 * off as complete - a consumer diffing two responses must be able to tell "this chain was
 * not ready" from "these tokens are gone".
 */
export async function allTokenInfoWithStatus(): Promise<{ tokens: TokenInfo[]; missed: string[] }> {
  const MISS = Symbol("missed");
  // Move (Sui/Aptos) chains have no EVM launchpad for this path to scan - their tokens are
  // surfaced separately - so mapping them through the EVM `tokenInfoList` would only ever
  // report them as errored/unavailable. Drop them from the fan-out entirely.
  const evmChains = CHAINS.filter((c) => !isMoveChain(c.key));
  // Full concurrency: these are different RPCs, so there is nothing to protect by
  // serialising them, and each is already budget-capped.
  const per = await mapLimited(evmChains, evmChains.length || 1, (c) =>
    withBudget<TokenInfo[] | typeof MISS>(tokenInfoList(c.key), CHAIN_BUDGET_MS, MISS),
  );
  const tokens: TokenInfo[] = [];
  const missed: string[] = [];
  per.forEach((r, i) => (r === MISS ? missed.push(evmChains[i].key) : tokens.push(...r)));
  return { tokens, missed };
}

/** Tokens only, for callers that have nothing useful to do with the miss list. */
export async function allTokenInfo(): Promise<TokenInfo[]> {
  return (await allTokenInfoWithStatus()).tokens;
}

/**
 * Which chain is this token on? A shared link and an OG card carry only an address, so
 * the chain has to be discovered. Bounded fan-out, first hit wins, cached.
 */
type FoundToken = { chain: string; token: TokenSummary };

async function computeFind(address: string): Promise<FoundToken | null> {
  // EVM-only address resolution: `getToken` is the EVM launchpad read, so Move (Sui/Aptos)
  // chains are excluded here just as they are from the crawler fan-out above.
  const evmChains = CHAINS.filter((c) => !isMoveChain(c.key));
  const hits = await mapLimited(evmChains, evmChains.length || 1, (c) =>
    withBudget<FoundToken | null>(
      getToken(c.key, address).then((t) => (t ? { chain: c.key, token: t } : null)),
      CHAIN_BUDGET_MS,
      null,
    ),
  );
  return hits.find((h): h is FoundToken => h !== null) ?? null;
}

export const findToken = swrCache(computeFind, { fresh: 60_000, stale: 600_000, max: 300, serveStaleOnError: true });

/** Resolve a token by address alone (any chain), as a crawler record. */
export async function tokenInfoAnyChain(address: string): Promise<TokenInfo | null> {
  const hit = await findToken(address.toLowerCase());
  if (!hit) return null;
  return tokenInfoFor(hit.chain, address);
}

// ---------------------------------------------------------------------------
// Uniswap Token List
// ---------------------------------------------------------------------------

/**
 * https://uniswap.org/tokenlist.schema.json - the de-facto standard list format, read by
 * wallets, routers and several aggregators' import flows.
 *
 * The schema is stricter than it looks and our inputs are attacker-controlled on-chain
 * strings, so every field is sanitised against the real patterns below and any token that
 * still cannot be represented is DROPPED. A list with one missing token beats a list a
 * validator rejects wholesale.
 */
export interface TokenListToken {
  chainId: number;
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  logoURI?: string;
  tags?: string[];
  extensions?: Record<string, string | number | boolean>;
}

export interface TokenList {
  name: string;
  timestamp: string;
  version: { major: number; minor: number; patch: number };
  logoURI?: string;
  keywords?: string[];
  tags?: Record<string, { name: string; description: string }>;
  tokens: TokenListToken[];
}

// Schema patterns, transcribed from tokenlist.schema.json.
const TL_NAME_CHAR = /^[ \w.'+\-%/À-ÖØ-öø-ÿ:&[\]()]$/;
const TL_SYMBOL_CHAR = /^[a-zA-Z0-9+\-%/$.]$/;
const TL_ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const TL_TAG_ID = /^\w{1,10}$/;

const keepChars = (s: string, ok: RegExp, max: number) =>
  [...String(s ?? "")]
    .filter((ch) => ok.test(ch))
    .join("")
    .trim()
    .slice(0, max);

/** Tag definitions, all of them schema-legal (name `^[ \w]+$`, description `^[ \w\.,:]+$`). */
const TL_TAGS: Record<string, { name: string; description: string }> = {
  meme: { name: "Meme", description: "Meme token" },
  stock: { name: "Uni stock", description: "1:1 backed tokenized stock on Arc" },
  ai: { name: "AI", description: "AI token" },
  aiagents: { name: "AI Agents", description: "AI agent token" },
  games: { name: "Games", description: "Gaming token" },
  rwa: { name: "RWA", description: "Real world asset token" },
  defi: { name: "DeFi", description: "DeFi token" },
  depin: { name: "DePIN", description: "DePIN token" },
  social: { name: "Social", description: "Social token" },
  infra: { name: "Infra", description: "Infrastructure token" },
  utility: { name: "Utility", description: "Utility token" },
  verified: { name: "Verified source", description: "Source verified on Sourcify" },
  kyc: { name: "KYC creator", description: "Creator identity attested by the platform" },
  lpburned: { name: "LP burned", description: "Liquidity pool tokens burned" },
  lplocked: { name: "LP locked", description: "Liquidity pool tokens timelocked" },
  // Both halves are load-bearing and both are measured in wei by prove-feed-shape.mjs. The
  // description used to say only "reverts", which is the v2 half; on a v3 pool the plain
  // swap SUCCEEDS and the buyer is quietly credited less than the quote it cleared, and a
  // reader told only about reverts would conclude a successful swap was a safe one.
  // Schema: `^[ \w.,:]{1,200}$`, so no dashes, slashes, brackets or parentheses here.
  fot: {
    name: "Fee on transfer",
    description:
      "The token charges its tax on transfers out of the pool on every venue, and on a v2 pair also into it. A plain swap is credited short, or reverts.",
  },
};

/** Our readable tag -> the schema's `^[\w]{1,10}$` id. Unknown tags are dropped, and the
 *  sector string comes from attacker-controlled on-chain metadata, so this allowlists.
 *
 *  `lp-lock-at-grad` / `lp-burn-at-grad` are deliberately ABSENT: they are a promise about a
 *  pool that does not exist yet, this format renders tags with no tense, and dropping a
 *  future claim is the only honest way to state it here. `lp-locked` / `lp-burned` reach the
 *  list exactly when the LP is real. */
const TL_TAG_ALIAS: Record<string, string> = { verifiedsource: "verified", kyccreator: "kyc", feeontransfer: "fot" };
function tagIds(t: TokenInfo): string[] {
  const ids = new Set<string>();
  for (const raw of t.tags) {
    const flat = String(raw).replace(/-/g, "").toLowerCase();
    const id = TL_TAG_ALIAS[flat] ?? flat;
    if (TL_TAG_ID.test(id) && TL_TAGS[id]) ids.add(id);
  }
  return [...ids].slice(0, 10);
}

/** A TokenInfo as a schema-valid list entry, or null when it cannot be represented. */
export function toListToken(t: TokenInfo): TokenListToken | null {
  const address = getAddress(t.address);
  if (!TL_ADDRESS.test(address) || !Number.isInteger(t.chainId) || t.chainId < 1) return null;
  const name = keepChars(t.name, TL_NAME_CHAR, 40);
  const symbol = keepChars(t.symbol, TL_SYMBOL_CHAR, 20);
  if (!name || !symbol) return null; // nothing legal survived - drop rather than ship junk

  const extensions: Record<string, string | number | boolean> = {
    // "Is there a live pool to route through", which is the question a wallet is asking.
    // It used to be `tradingVenue === "uniswap-v3"`, which silently answered "no" the moment
    // the venue could be a v2 pair. `pool.active` is the field that already states it, and
    // stating it once is what stops the two drifting apart again.
    graduated: t.pool.active,
    // The one extension that changes what a router must DO, published as the pair a consumer
    // can act on: the boolean says "a plain path is not safe here", and the legs say what to
    // do instead. On a v2 pair a plain swapExactTokensForTokens is credited less than it
    // quoted and reverts on the pair's K check, so the ...SupportingFeeOnTransferTokens entry
    // point is required; on a v3 pool only the buy leg is short, exactInputSingle's
    // amountOutMinimum is checked against the pool-reported gross and passes anyway, so the
    // remedy is to discount the quote by tax.currentBps. Two facts, two remedies - a lone
    // `true` would leave an aggregator that can do the second one refusing the route.
    feeOnTransfer: t.tax.feeOnTransfer,
    feeOnTransferLegs: t.tax.feeOnTransferLegs,
  };
  if (t.pool.address) extensions.pool = t.pool.address; // 42 chars, the ExtensionValue cap
  if (t.pool.dex.length <= 42) extensions.dex = t.pool.dex;
  if (t.launchedAt) extensions.launchedAt = t.launchedAt;
  if (t.verified.source !== null) extensions.verifiedSource = t.verified.source;
  // OMITTED rather than published as false when the attestation registry did not answer: the
  // token list's ExtensionValue has no null, and `kycCreator: false` over an unread registry
  // is the same defect as `verifiedSource: false` over an unreachable Sourcify - which is why
  // the line above is already written this way. An absent extension is "not stated".
  if (t.verified.creatorKyc !== null) extensions.kycCreator = t.verified.creatorKyc;

  const tags = tagIds(t);
  return {
    chainId: t.chainId,
    address,
    name,
    symbol,
    decimals: TOKEN_DECIMALS,
    // A data URI IS a valid URI, and it is the only logo that exists for a launch whose
    // creator uploaded one. Omitted entirely when there is none - an empty string would
    // fail `format: uri`.
    ...(t.logoURI ? { logoURI: t.logoURI } : {}),
    ...(tags.length ? { tags } : {}),
    extensions,
  };
}

/**
 * Deterministic version. Token lists are expected to bump on every change; deriving it
 * from the content means two instances of this app always publish the same version for
 * the same set (rather than a timestamp that differs per replica).
 *   minor = token count, so an addition bumps it
 *   patch = digest of the per-token metadata, so an edit bumps it
 */
function listVersion(tokens: TokenListToken[]): { major: number; minor: number; patch: number } {
  const body = tokens
    .map((t) => `${t.chainId}:${t.address.toLowerCase()}:${t.name}:${t.symbol}:${t.logoURI ?? ""}:${JSON.stringify(t.extensions ?? {})}`)
    .sort()
    .join("|");
  let h = 0;
  for (let i = 0; i < body.length; i++) h = (Math.imul(h, 31) + body.charCodeAt(i)) >>> 0;
  return { major: 1, minor: tokens.length, patch: h % 1000 };
}

/** UniPad's Uni stocks (1:1 backed tokenized stocks on Arc) as token-list entries, each with its PNG logo on UniPad's
 *  own domain (app/api/stock-logo). Only deployments that are live (not pending). */
export function uniStockListTokens(chainId?: number): TokenListToken[] {
  return mirrorDeployments()
    .filter((d) => !d.testnet && (chainId === undefined || d.chainId === chainId))
    .flatMap((d) => d.stocks.map((st) => ({
      chainId: d.chainId,
      address: getAddress(st.token),
      name: keepChars(st.mirrorName, TL_NAME_CHAR, 40),
      symbol: keepChars(st.mirrorSymbol, TL_SYMBOL_CHAR, 20),
      decimals: st.decimals,
      logoURI: siteUrl(stockLogoPngPath(st.symbol)),
      tags: ["stock"],
    })));
}

/** Assemble the list. `tokens` is already filtered to entries that passed toListToken. */
export function buildTokenList(infos: TokenInfo[], extra: TokenListToken[] = []): TokenList {
  const seen = new Set<string>();
  const tokens = [...extra, ...infos.map(toListToken).filter((t): t is TokenListToken => t !== null)]
    .filter((t) => { const k = `${t.chainId}:${t.address.toLowerCase()}`; if (seen.has(k)) return false; seen.add(k); return true; });
  // Only the tags actually in use are defined, and every one of them IS defined: a token
  // carrying an undefined tag invalidates the whole list. TL_TAGS is smaller than the
  // schema's 20-definition cap, so this can never overflow it.
  const used = new Set(tokens.flatMap((t) => t.tags ?? []));
  const tags: Record<string, { name: string; description: string }> = {};
  for (const id of used) if (TL_TAGS[id]) tags[id] = TL_TAGS[id];
  return {
    // `name` must match ^[\w ]+$ and be <= 20 chars, so the brand's dot cannot appear.
    name: "UniPad",
    timestamp: new Date().toISOString(),
    version: listVersion(tokens),
    logoURI: siteUrl("/icon.svg"),
    keywords: ["launchpad", "UniPad", "fair launch", "memecoin", "tokenized stocks"],
    ...(Object.keys(tags).length ? { tags } : {}),
    tokens,
  };
}

/** Everything the schema requires of ONE entry. Empty array = safe to publish. */
export function tokenProblems(t: TokenListToken): string[] {
  const bad: string[] = [];
  if (!TL_ADDRESS.test(t.address)) bad.push("address is not 0x + 40 hex");
  if (!Number.isInteger(t.chainId) || t.chainId < 1) bad.push("chainId must be an integer >= 1");
  if (!Number.isInteger(t.decimals) || t.decimals < 0 || t.decimals > 255) bad.push("decimals out of range");
  if (!t.name || t.name.length > 40 || [...t.name].some((c) => !TL_NAME_CHAR.test(c))) bad.push("name is not schema-legal");
  if (!t.symbol || t.symbol.length > 20 || [...t.symbol].some((c) => !TL_SYMBOL_CHAR.test(c))) bad.push("symbol is not schema-legal");
  if (t.logoURI !== undefined && !t.logoURI) bad.push("logoURI is present but empty");
  if ((t.tags ?? []).length > 10) bad.push("more than 10 tags");
  for (const tag of t.tags ?? []) if (!TL_TAG_ID.test(tag)) bad.push(`tag "${tag}" is not schema-legal`);
  const ext = Object.entries(t.extensions ?? {});
  if (ext.length > 10) bad.push("more than 10 extensions");
  for (const [k, v] of ext) {
    if (!/^\w{1,40}$/.test(k)) bad.push(`extension key "${k}" is not schema-legal`);
    if (typeof v === "string" && (v.length < 1 || v.length > 42)) bad.push(`extension "${k}" string is out of range`);
  }
  return bad;
}

/**
 * Schema-shape validation. Not a full JSON-Schema run (no validator dependency here), but
 * every constraint that our data can realistically violate. Returns the problems found;
 * an empty array means the list is safe to publish.
 */
export function validateTokenList(list: TokenList): string[] {
  const bad: string[] = [];
  if (!/^[\w ]{1,20}$/.test(list.name)) bad.push(`name "${list.name}" fails ^[\\w ]{1,20}$`);
  if (Number.isNaN(Date.parse(list.timestamp))) bad.push("timestamp is not a date-time");
  for (const k of ["major", "minor", "patch"] as const) {
    const v = list.version[k];
    if (!Number.isInteger(v) || v < 0) bad.push(`version.${k} must be a non-negative integer`);
  }
  for (const kw of list.keywords ?? []) if (!/^[\w ]{1,20}$/.test(kw)) bad.push(`keyword "${kw}" fails ^[\\w ]{1,20}$`);
  for (const [id, def] of Object.entries(list.tags ?? {})) {
    if (!TL_TAG_ID.test(id)) bad.push(`tag id "${id}" fails ^[\\w]{1,10}$`);
    if (!def || !/^[ \w]{1,20}$/.test(def.name)) bad.push(`tag ${id} name is not schema-legal`);
    if (!def || !/^[ \w.,:]{1,200}$/.test(def.description)) bad.push(`tag ${id} description is not schema-legal`);
  }
  // The schema's `minItems: 1`. An empty list is not a valid token list, and pretending
  // otherwise is exactly the "malformed is worse than none" failure - so it is reported.
  if (list.tokens.length < 1) bad.push("tokens is empty; the schema requires at least one entry");
  if (list.tokens.length > 10000) bad.push("tokens exceeds the 10000 cap");
  // Every tag a token carries must also be DEFINED at the top level, or the list is invalid.
  const defined = new Set(Object.keys(list.tags ?? {}));
  for (const t of list.tokens) {
    for (const p of tokenProblems(t)) bad.push(`${t.chainId}/${t.address}: ${p}`);
    for (const tag of t.tags ?? []) if (!defined.has(tag)) bad.push(`${t.chainId}/${t.address}: tag "${tag}" is not defined on the list`);
  }
  return bad;
}
