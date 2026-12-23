import "server-only";
import { geckoTerminalNetwork } from "@/lib/chains";
import { mirrorByAddress } from "@/lib/mirrors";
import { mirrorUsd } from "./mirrors";
import { behind } from "./behind";
import { within } from "../within";

// USD pricing for quote assets. The launchpad denominates prices in the pairing (quote)
// asset - WETH, WBNB, WXPL or a dollar stablecoin. To show USD, convert:
// priceUsd = priceInQuote * quoteUsd. Volatile assets come from CoinGecko (keyless, cached);
// dollar stablecoins are pegged at $1. On the testnets we treat the (valueless) wrapped base
// as tracking its real mainnet asset so the demo shows realistic USD figures. Every fetch is
// cached + has a fallback so a rate-limit never breaks the page.

const TTL = 60_000; // 1 min - these barely move intraminute and CoinGecko rate-limits
// How old a real quote may be and still count as "live". Display can happily show a slightly
// stale price; anything that DENOMINATES A PAYMENT cannot, because the acceptance band is
// only 3% and ETH clears that in minutes. Past this age (or on the fixed anchor) callers
// that move money must fail instead of guessing - see ethUsdInfo.
const LIVE_MAX_AGE = 300_000; // 5 min
// A failed fetch must also be remembered, briefly. Without this a CoinGecko 429 makes
// EVERY token summary retry on every request, and each one silently reports the anchor
// below - so the whole feed's USD figures are wrong AND we keep hammering the API.
const FAIL_TTL = 30_000;

/**
 * EVERY QUOTE ASSET THAT HAS A USD REFERENCE, and the id that answers for it.
 *
 * THIS TABLE IS THE FIX FOR A REAL DEFECT, not tidying. It used to be two `if`s - stables at
 * $1 and WETH/ETH from CoinGecko - and everything else fell through to `{ usd: 0 }`, which
 * this file's own docstring calls "a real answer (show the base figure instead)". That is
 * true of an asset with no market. It was NOT true of the three assets that fell through:
 *
 *   WBNB   the DEFAULT quote on `bsc-mainnet` (lib/chains.ts), the chain being deployed to.
 *          Every USD figure on every default launch there was `x * 0`, and `fmtUsdCompact(0)`
 *          is the string "$0" - so a graduated launch holding 17.244 WBNB in its real
 *          PancakeSwap pair published "Liquidity $0" beside a live chart, three inches above
 *          a card reading "Market cap 45.058 WBNB" off the same numbers. Nothing was unread,
 *          so no `unread` entry could have caught it: the page was not failing to read, it
 *          was multiplying a good reading by a missing constant.
 *   WXPL   the base quote on `plasma-mainnet`, same shape.
 *   USDT0  the ONLY quote on `stable-mainnet` and a quote on Plasma. A dollar stablecoin that
 *          missed the peg branch by one character, because that branch matched "USDT" exactly.
 *
 * BNB and XPL both have deep, continuously quoted USD markets. Answering "no USD reference"
 * for them would not have been the honest absence the 0 branch is for - it would have been a
 * false statement about the world, and it would have cost every launch on the deploy target
 * its USD figures. So they are referenced here, and the fourth `unread` constant that the
 * other repair would have needed does not exist: a reference that is DOWN is already covered
 * by `live: false` -> `UNREAD_QUOTE_USD`, the mechanism `read.ts` and `marketdata.ts` both
 * carry. A missing mapping and a refused fetch are different failures and only one of them
 * is a read.
 *
 * ANCHOR = the last-resort figure served when CoinGecko is unreachable, and it is a ROUND
 * ORDER OF MAGNITUDE on purpose, not a quote. It is never served as a measurement: whenever
 * it (or a cache past LIVE_MAX_AGE) is what came back, `live` is false and every caller that
 * shows the number is required to say so. Kept per asset because one ETH-shaped constant
 * applied to BNB is ~5x out and applied to XPL is ~40,000x out - the kind of wrong that
 * survives review because it is a plausible-looking number in the right column.
 * Sanity-checked against CoinGecko on 2026-08-02: ETH $1,858 / BNB $582 / XPL $0.076.
 */
const ASSETS: Record<string, { anchor: number; symbols: readonly string[] }> = {
  bitcoin: { anchor: 50000, symbols: ["BTC", "KBTC"] }, // kBTC is backed 1:1 by BTC
  ethereum: { anchor: 3000, symbols: ["ETH", "WETH"] },
  binancecoin: { anchor: 600, symbols: ["BNB", "WBNB", "TBNB"] },
  plasma: { anchor: 0.1, symbols: ["XPL", "WXPL"] },
  monad: { anchor: 0.02, symbols: ["MON", "WMON"] }, // CoinGecko id "monad"; verified ~$0.022
  sui: { anchor: 1, symbols: ["SUI"] }, // verified $1.06 on 2026-10-09 (the /dev curve preview)
  solana: { anchor: 100, symbols: ["SOL", "WSOL"] }, // verified $110 on 2026-10-09
  // The bases of the remaining 18-dp pad targets (Polygon, Avalanche, HyperEVM), so the /dev
  // custom-curve floor reads in USD the day one of those pads is marked `curveCustom`.
  // Verified on CoinGecko 2026-10-09: POL $0.099, AVAX $10.17, HYPE $85.25.
  "polygon-ecosystem-token": { anchor: 0.1, symbols: ["POL", "WPOL"] },
  "avalanche-2": { anchor: 10, symbols: ["AVAX", "WAVAX"] },
  hyperliquid: { anchor: 100, symbols: ["HYPE", "WHYPE"] },
  tron: { anchor: 0.3, symbols: ["TRX", "WTRX"] }, // Tron pad (lib/tron); verified $0.33 on 2026-10-12
  near: { anchor: 5, symbols: ["NEAR", "WNEAR"] }, // NEAR pad (lib/near); verified $5.35 on 2026-10-15
  stellar: { anchor: 0.2, symbols: ["XLM"] }, // Stellar pad (lib/stellar); $0.18 on 2026-10-15
};

/** The same assets on a large exchange (Coinbase's public spot price, no key), asked FIRST. CoinGecko's free quota is
 *  counted per address, and every site on one host shares that address: it refused often, and every dollar figure then
 *  stood on the fixed anchor or was gone. Checked side by side on 2026-12-22: every one within 0.1% of CoinGecko. */
const SPOT: Record<string, string> = {
  ethereum: "ETH", bitcoin: "BTC", binancecoin: "BNB", plasma: "XPL", monad: "MON", sui: "SUI", solana: "SOL",
  "polygon-ecosystem-token": "POL", "avalanche-2": "AVAX", hyperliquid: "HYPE", tron: "TRX", near: "NEAR", stellar: "XLM",
};
async function spotUsd(id: string): Promise<number> {
  const coin = SPOT[id];
  if (!coin) return 0;
  const r = await fetch(`https://api.coinbase.com/v2/prices/${coin}-USD/spot`, { cache: "no-store", signal: AbortSignal.timeout(2500), headers: { accept: "application/json" } });
  if (!r.ok) return 0;
  const d = ((await r.json()) as { data?: { amount?: string; base?: string; currency?: string } }).data;
  const usd = Number(d?.amount);
  return d?.base === coin && d?.currency === "USD" && usd > 0 && Number.isFinite(usd) ? usd : 0;
}

/** quote symbol (upper-case) -> CoinGecko id. Derived from ASSETS so the two cannot drift. */
const COIN_BY_SYMBOL = new Map<string, string>(
  Object.entries(ASSETS).flatMap(([id, a]) => a.symbols.map((s) => [s, id] as [string, string])),
);

/** Dollar stablecoins. Pegged BY DEFINITION, so they are always `live` - there is no fetch to
 *  fail. USDT0 is LayerZero's omnichain USDT (1:1 against the USDT locked in its adapter) and
 *  it is the ONLY quote asset on `stable-mainnet`, where the gas token is the stablecoin. */
const PEGGED = new Set(["USD", "USDC", "USDT", "USDT0", "USDG", "DAI"]);

// Per-asset state. All three are keyed by CoinGecko id, NOT shared: a single-flight promise
// shared across assets would hand a BNB caller the ETH fetch, and a shared failure timestamp
// would silence a healthy asset for FAIL_TTL because a different one 429'd.
const cache = new Map<string, { at: number; usd: number }>();
// Single-flight: the token feed summarizes every token concurrently, so a cold cache would
// otherwise fire one CoinGecko request PER TOKEN (and get rate-limited). All concurrent
// callers for the same asset share the one in-flight fetch instead.
const inflight = new Map<string, Promise<number>>();
const lastFail = new Map<string, number>();

async function coinUsd(id: string): Promise<number> {
  const anchor = ASSETS[id].anchor;
  const hit = cache.get(id);
  if (hit && hit.usd > 0 && Date.now() - hit.at < TTL) return hit.usd;
  // back off after a failure instead of re-asking once per token
  if (Date.now() - (lastFail.get(id) ?? 0) < FAIL_TTL) return hit?.usd || anchor;
  const started = inflight.get(id);
  // (everybody waits for this one read: should it never end, lib/within.ts, it is given up like a failed one)
  const p = started ?? within(fetchCoinUsd(id), 8_000).catch(() => { lastFail.set(id, Date.now()); return cache.get(id)?.usd || anchor; }).finally(() => inflight.delete(id));
  if (!started) inflight.set(id, p);
  // A price a minute or two old is still the market's: it is used while the next one is fetched, so no page waits for it.
  if (hit && hit.usd > 0 && Date.now() - hit.at < LIVE_MAX_AGE / 2) { behind(p); return hit.usd; }
  return p;
}

async function fetchCoinUsd(id: string): Promise<number> {
  const anchor = ASSETS[id].anchor;
  const spot = await within(spotUsd(id), 3_000).catch(() => 0);
  if (spot > 0) { cache.set(id, { at: Date.now(), usd: spot }); lastFail.delete(id); return spot; }
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`, {
      // `no-store` IS THE FRESHNESS RULE. Next patches `fetch` and, left to itself, persists
      // this body in its Data Cache - measured on disk at `revalidate: 900` under `next start`
      // and `31536000` under `next dev`. Both of the timers in this file are then decorative:
      // `TTL` (60s) and `LIVE_MAX_AGE` (5 min) are checked against `hit.at`, and `hit.at` is
      // `Date.now()` at the moment this call RETURNED - so a 15-minute-old body gets stamped
      // as if it had just been measured and `live` comes back true. Everything downstream is
      // then honestly reporting a lie it was handed.
      //
      // It is not a display problem. `lib/server/kycPayments.ts` refuses `!live` precisely
      // because the acceptance band on a $199 fee is 3% and ETH clears that in minutes; with
      // the framework cache in front of this it was enforcing a five-minute rule against a
      // fifteen-minute number and would have accepted a payment priced off it. The cache this
      // module wants is the one above, which is keyed per asset, cleared on failure, and can
      // tell a stored value's age from its standing.
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
      headers: { accept: "application/json" },
    });
    if (!r.ok) {
      lastFail.set(id, Date.now());
      return cache.get(id)?.usd || anchor; // don't parse an error body
    }
    const j = (await r.json()) as Record<string, { usd?: number } | undefined>;
    const usd = Number(j?.[id]?.usd);
    if (usd > 0 && isFinite(usd)) cache.set(id, { at: Date.now(), usd });
    // A 200 that does not carry this id is a FAILURE too, and it is the one a wrong id in the
    // table above produces. Without this it is the only failure mode with no backoff: every
    // token in the feed would re-ask, every one would be served the anchor, and the request
    // that can never succeed would be the one we send most often.
    else lastFail.set(id, Date.now());
  } catch {
    lastFail.set(id, Date.now()); // keep the last good value, and stop asking for a while
  }
  return cache.get(id)?.usd || anchor;
}

/** An asset's USD price PLUS whether that number was measured. See `quoteUsdInfo`. */
async function coinUsdInfo(id: string): Promise<{ usd: number; live: boolean }> {
  const usd = await coinUsd(id);
  const hit = cache.get(id);
  const live = !!hit && hit.usd > 0 && usd === hit.usd && Date.now() - hit.at < LIVE_MAX_AGE;
  return { usd, live };
}

/** ETH price in USD (CoinGecko, cached). Returns a sane anchor if the API is unreachable. */
export async function ethUsd(): Promise<number> {
  return coinUsd("ethereum");
}

/** ETH price PLUS whether it is a real, recent quote. `live: false` means the number is the
 *  fixed anchor or a stale cache - fine for a USD label on a chart, never acceptable for
 *  pricing a payment, which would then be denominated off a constant that has nothing to do
 *  with the market. Callers that move money must reject `live: false` rather than round it. */
export async function ethUsdInfo(): Promise<{ usd: number; live: boolean }> {
  return coinUsdInfo("ethereum");
}

/**
 * The USD value of ONE unit of a quote asset, PLUS whether that number was measured.
 *
 * `live: false` means the figure is the fixed anchor or a cache older than LIVE_MAX_AGE -
 * fine for a label, and indistinguishable from a real quote to anything that only gets the
 * number. Every market cap on this site is `priceInQuote * this`, so a CoinGecko outage moves
 * every USD figure on the feed with nothing on screen saying so; `lib/server/read.ts` and
 * `lib/server/marketdata.ts` both carry this through to their `unread` list.
 *
 * A dollar stablecoin is pegged by definition, so it is always live. An asset with no
 * reference at all answers 0, which is a real answer ("show the base figure instead"), not a
 * failed one - but see ASSETS for why that branch must stay very hard to reach.
 */
export async function quoteUsdInfo(quoteSymbol: string): Promise<{ usd: number; live: boolean }> {
  const s = (quoteSymbol || "").toUpperCase();
  if (PEGGED.has(s)) return { usd: 1, live: true };
  const id = COIN_BY_SYMBOL.get(s);
  if (id) return coinUsdInfo(id);
  // UNKNOWN QUOTE -> the caller shows the native (quote) figure. `live: true` is deliberate
  // and it is why flagging `UNREAD_QUOTE_USD` on this branch would be a NO-OP rather than a
  // fix: nothing failed here. Both consumers (`read.ts`, `marketdata.ts`) gate the flag on
  // `!live && usd > 0`, and this branch answers `usd: 0`, so no reachable input can set it
  // from here - a mutation that sets it changes nothing, on purpose, in both directions.
  // The absence itself is real (see ASSETS above: the way to be wrong here is to LEAVE an
  // asset with a deep USD market falling through, not to relabel the fall-through), so leave
  // this alone rather than "fixing" it into a warning on every launch on such a chain.
  return { usd: 0, live: true };
}

/** The USD value of ONE unit of a quote asset. WETH/WBNB/WXPL → the live CoinGecko price;
 *  dollar stablecoins → $1.
 *  Prefer `quoteUsdInfo` anywhere the number is shown: this one cannot say where it came from. */
export async function quoteUsd(quoteSymbol: string): Promise<number> {
  return (await quoteUsdInfo(quoteSymbol)).usd;
}

/** USD price of ONE token by ADDRESS via GeckoTerminal (keyless, cached). Prices a quote asset
 *  with no known symbol - e.g. Robinhood's tokenized stocks (AAPL, TSLA) - off its live pool. */
export async function gtTokenUsd(chainId: number, address: string): Promise<number> {
  const net = geckoTerminalNetwork(chainId);
  const a = (address || "").toLowerCase();
  if (!net || !/^0x[0-9a-f]{40}$/.test(a)) return 0;
  const key = `gt:${net}:${a}`;
  const hit = cache.get(key);
  if (hit && hit.usd > 0 && Date.now() - hit.at < TTL) return hit.usd;
  if (Date.now() - (lastFail.get(key) ?? 0) < FAIL_TTL) return hit?.usd ?? 0;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/simple/networks/${net}/token_price/${a}`, {
      headers: { accept: "application/json" },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error(String(r.status));
    const body = (await within(r.json(), 6_000)) as { data?: { attributes?: { token_prices?: Record<string, string> } } };
    const p = Number(body.data?.attributes?.token_prices?.[a] ?? 0);
    if (p > 0) {
      cache.set(key, { at: Date.now(), usd: p });
      return p;
    }
    lastFail.set(key, Date.now());
  } catch {
    lastFail.set(key, Date.now());
  } finally {
    clearTimeout(timer);
  }
  return hit?.usd ?? 0;
}

/** USD of one unit of a quote asset: by symbol first (WETH/stables), then by address via GT
 *  (tokenized stocks and any other pool-priced quote). */
export async function quoteAssetUsdInfo(chainId: number, quoteAddress: string, quoteSymbol: string): Promise<{ usd: number; live: boolean }> {
  // A Uni mirror (UniTSLA…) pairs launches on Arc: its price is the real asset's, per raw token.
  if (mirrorByAddress(quoteAddress)) {
    const usd = await mirrorUsd(chainId, quoteAddress).catch(() => null);
    if (usd && usd > 0) return { usd, live: true };
  }
  const bySymbol = await quoteUsdInfo(quoteSymbol);
  if (bySymbol.usd > 0) return bySymbol;
  const gt = await gtTokenUsd(chainId, quoteAddress);
  return gt > 0 ? { usd: gt, live: true } : bySymbol;
}
