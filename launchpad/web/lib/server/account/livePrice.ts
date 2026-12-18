import "server-only";
import { erc20Abi, getAddress } from "viem";
import { getToken, getTrades, type Trade } from "@/lib/server/read";
import { arcLauncherPrice, arcLauncherTrades, isArcLauncherToken } from "@/lib/server/arcLauncherRead";
import { clientsFor } from "@/lib/server/client";
import { swrCache } from "@/lib/server/cache";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, feeTiersFor, getChain, quoterFor, quotesFor } from "@/lib/chains";
import { mirrorByAddress, mirrorDeploymentFor, mirrorOracleAbi } from "@/lib/mirrors";
import { kyberRoutePrice } from "@/lib/live/conditionWatch";

// One price read for callouts and the watched orders, from the SAME source the token page shows:
// the Arc v4 launcher pool first, then the pad reader, then (Arc tokens from other launchpads, e.g.
// ARGUS) a KyberSwap aggregator route. Before the Kyber fallback every order on a non-UniPad token
// saw a price of 0 and never fired. `null` = no read (never a 0 that could be compared to a trigger).

export interface LiveQuote {
  priceUsd: number;
  mcapUsd: number;
  priceBase: number;
  symbol: string;
  name: string;
  creator: string;
  launcher: boolean;
  /** Where the price came from: our v4 launcher pool, the pad reader, a Uni stock's live share price, an Arc Uniswap v3
   *  pool (Arc's equity-named quote tokens), or a KyberSwap route. */
  source: "launcher" | "pad" | "stock" | "v3" | "kyber";
}

/** How long each external source's price is reused by the watcher (our own reads go at the caller's age). */
const MIN_AGE: Partial<Record<LiveQuote["source"], number>> = { kyber: 3_000, stock: 3_000, v3: 1_000 };

/** A Uni stock mirror on Arc (UniNVDA, UniTSLA…): the live share price the oracle keeper itself confirms (CNBC + Yahoo
 *  agreeing, or one source confirmed by the Robinhood market), per RAW token. Read only: nothing is pushed on chain from
 *  here (the desk refreshes the oracle on demand when the order's trade is quoted). The on-chain MirrorOracle price is the
 *  fallback while it is fresh. Before this, every order on a stock said "No live price" (2026-11-08). */
async function stockQuote(token: string): Promise<LiveQuote | null> {
  const s = mirrorByAddress(token);
  if (!s || s.chainId !== ARC_MAINNET_CHAIN_ID) return null;
  const { confirmedPrices } = await import("@/lib/server/oracleOnDemand");
  let price = (await confirmedPrices([s]).catch(() => []))[0]?.price ?? 0;
  const dep = mirrorDeploymentFor(ARC_MAINNET_CHAIN_ID);
  const pub = clientsFor("arc-mainnet").publicClient;
  if (!(price > 0) && dep?.oracle) {
    const r = (await pub.readContract({ address: dep.oracle, abi: mirrorOracleAbi, functionName: "priceOf", args: [getAddress(token)] }).catch(() => null)) as readonly [bigint, bigint, boolean] | null;
    if (r && r[2] && r[0] > 0n) price = Number(r[0]) / 1e8;
  }
  if (!(price > 0)) return null;
  const m = await tokenMeta(token).catch(() => null);
  return { priceUsd: price, mcapUsd: m ? price * m.supply : 0, priceBase: price, symbol: s.mirrorSymbol, name: s.mirrorName, creator: "", launcher: false, source: "stock" };
}

const V3_QUOTER_ABI = [{ type: "function", name: "quoteExactInputSingle", stateMutability: "nonpayable", inputs: [{ type: "tuple", name: "params", components: [{ type: "address", name: "tokenIn" }, { type: "address", name: "tokenOut" }, { type: "uint256", name: "amountIn" }, { type: "uint24", name: "fee" }, { type: "uint160", name: "sqrtPriceLimitX96" }] }], outputs: [{ type: "uint256", name: "amountOut" }, { type: "uint160", name: "sqrtPriceX96After" }, { type: "uint32", name: "initializedTicksCrossed" }, { type: "uint256", name: "gasEstimate" }] }] as const;
/** An Arc token with a Uniswap v3 pool against USDC (Arc's NVDA / AAPL / CRCL quote tokens): the same quoter and fee
 *  tiers the swap page quotes, a small size first (spot, after the pool fee), larger when that rounds to 0 USDC. */
async function v3Quote(token: string): Promise<LiveQuote | null> {
  const cfg = getChain("arc-mainnet");
  const quoter = quoterFor(cfg);
  if (!quoter) return null;
  const m = await tokenMeta(token);
  const pub = clientsFor("arc-mainnet").publicClient;
  for (const whole of [0.01, 1, 1_000_000]) {
    const amountIn = whole >= 1 ? 10n ** BigInt(m.dec) * BigInt(whole) : 10n ** BigInt(Math.max(0, m.dec - 2));
    const res = await pub.multicall({
      allowFailure: true,
      contracts: feeTiersFor(cfg).map((fee) => ({ address: quoter as `0x${string}`, abi: V3_QUOTER_ABI, functionName: "quoteExactInputSingle" as const, args: [{ tokenIn: getAddress(token), tokenOut: getAddress(ARC_MAINNET_USDC), amountIn, fee, sqrtPriceLimitX96: 0n }] as const })),
    });
    let best = 0n;
    for (const r of res) if (r.status === "success" && (r.result as readonly bigint[])[0] > best) best = (r.result as readonly bigint[])[0];
    // Every tier reverted: no v3 pool (another launchpad's token), so hand it to Kyber at once instead of re-quoting.
    if (!res.some((r) => r.status === "success")) return null;
    if (best > 0n) {
      const price = Number(best) / 1e6 / whole;
      return { priceUsd: price, mcapUsd: price * m.supply, priceBase: price, symbol: m.symbol, name: m.symbol, creator: "", launcher: false, source: "v3" };
    }
  }
  return null;
}

const KYBER_ARC = "https://aggregator-api.kyberswap.com/arc/api/v1/routes";
const metaCache = new Map<string, { dec: number; supply: number; symbol: string }>();

/** An Arc token's decimals / supply / symbol (cached: they don't change). */
async function tokenMeta(token: string): Promise<{ dec: number; supply: number; symbol: string }> {
  let m = metaCache.get(token);
  if (!m) {
    const pub = clientsFor("arc-mainnet").publicClient;
    const a = token as `0x${string}`;
    const [dec, sup, sym] = await Promise.all([
      pub.readContract({ address: a, abi: erc20Abi, functionName: "decimals" }),
      pub.readContract({ address: a, abi: erc20Abi, functionName: "totalSupply" }),
      pub.readContract({ address: a, abi: erc20Abi, functionName: "symbol" }).catch(() => "TOKEN"),
    ]);
    m = { dec: Number(dec), supply: Number(sup) / 10 ** Number(dec), symbol: String(sym).slice(0, 16) };
    metaCache.set(token, m);
  }
  return m;
}

/** Arc token from another launchpad: price from a KyberSwap route of one whole token → USDC. */
async function kyberQuote(token: string): Promise<LiveQuote | null> {
  const m = await tokenMeta(token);
  let price = 0;
  // 1 token first; a dust price (0 USDC out, no Kyber mid) retries with a million tokens.
  for (const tokens of [1, 1_000_000]) {
    const amountIn = (10n ** BigInt(m.dec)) * BigInt(tokens);
    const r = await fetch(`${KYBER_ARC}?tokenIn=${token}&tokenOut=${ARC_MAINNET_USDC}&amountIn=${amountIn}`, { headers: { "x-client-id": "unipad" }, cache: "no-store", signal: AbortSignal.timeout(4_000) });
    const d = r.ok ? ((await r.json()) as { data?: { routeSummary?: { amountInUsd?: string; amountOut?: string } } }) : null;
    price = kyberRoutePrice(d?.data?.routeSummary, tokens);
    if (price > 0) break;
  }
  if (!(price > 0)) return null;
  return { priceUsd: price, mcapUsd: price * m.supply, priceBase: price, symbol: m.symbol, name: m.symbol, creator: "", launcher: false, source: "kyber" };
}

/** Arc's listed pairing assets (NVDA, CRCL, cirBTC…): never a launch, so their price skips the launcher and pad reads
 *  (the pad reader alone took 2.7 s locally, 21 s on prod, for a token it doesn't know). */
const isArcQuoteAsset = (token: string) => quotesFor(getChain("arc-mainnet")).some((q) => q.address.toLowerCase() === token.toLowerCase());

async function computeQuote(chain: string, token: string): Promise<LiveQuote | null> {
  if (chain === "arc-mainnet") {
    // Stocks and pairing assets first: a local lookup, and their own source answers in one read.
    if (mirrorByAddress(token)) return stockQuote(token).catch(() => null);
    if (isArcQuoteAsset(token)) return (await v3Quote(token).catch(() => null)) ?? kyberQuote(token).catch(() => null);
    const arc = await arcLauncherPrice(token).catch(() => null);
    if (arc && arc.priceUsd > 0) return { ...arc, creator: (arc.creator || "").toLowerCase(), launcher: true, source: "launcher" };
  }
  const t = await getToken(chain, token).catch(() => null);
  if (t && t.priceUsd > 0) return { priceUsd: t.priceUsd, mcapUsd: t.mcapUsd, priceBase: t.priceBase, symbol: t.symbol, name: t.name, creator: (t.creator || "").toLowerCase(), launcher: false, source: "pad" };
  if (chain === "arc-mainnet") return (await v3Quote(token).catch(() => null)) ?? kyberQuote(token).catch(() => null);
  return null;
}

const quoteCache = swrCache<[], LiveQuote | null>(
  async (key) => {
    const [chain, token] = key.split("|");
    return computeQuote(chain, token);
  },
  { fresh: 8_000, stale: 60_000, max: 2_000 },
);

export async function liveQuote(chain: string, token: string): Promise<LiveQuote | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  return quoteCache(`${chain}|${token.toLowerCase()}`).catch(() => null);
}

// The order watcher's read: never older than `maxAgeMs` (the SWR cache above may hand back a value
// up to a minute old while it refreshes, which made triggers land 20-60 s late). Single-flight per
// token so concurrent ticks / the ticket's price poll share one read.
// On globalThis: Next bundles each route separately, and the order watcher (tick route) and the place route must share
// one cache, so the watcher's polls and swap pushes keep the price warm for a placement (2026-11-08: placing an order
// re-read the price, 0.1-1.7 s of the click-to-fire time).
const G = globalThis as { __unipadFreshQuote?: Map<string, { at: number; q: LiveQuote | null }>; __unipadFreshInflight?: Map<string, Promise<LiveQuote | null>> };
const fresh = (G.__unipadFreshQuote ??= new Map());
const inflight = (G.__unipadFreshInflight ??= new Map());

/** A pushed price print (the Arc Swap feed, via the order watcher): refresh the cached quote's price in place, keeping
 *  its metadata. No-op until a full read has cached the token once. */
export function primeFreshQuote(chain: string, token: string, priceUsd: number, mcapUsd: number): void {
  const k = `${chain}|${token.toLowerCase()}`;
  const hit = fresh.get(k);
  if (!hit?.q || !(priceUsd > 0)) return;
  fresh.set(k, { at: Date.now(), q: { ...hit.q, priceUsd, mcapUsd: mcapUsd > 0 ? mcapUsd : hit.q.mcapUsd, priceBase: hit.q.priceUsd > 0 ? hit.q.priceBase * (priceUsd / hit.q.priceUsd) : hit.q.priceBase } });
}
export async function freshQuote(chain: string, token: string, maxAgeMs = 1_000): Promise<LiveQuote | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) return null;
  const k = `${chain}|${token.toLowerCase()}`;
  const hit = fresh.get(k);
  // External sources are polled less often (Kyber's API, the stock quotes, a quoter call), our own reads at maxAgeMs.
  const age = Math.max(maxAgeMs, (hit?.q && MIN_AGE[(hit.q as LiveQuote).source]) || 0);
  if (hit && Date.now() - hit.at < age) return hit.q;
  let p = inflight.get(k);
  if (!p) {
    p = computeQuote(chain, token.toLowerCase())
      .catch(() => null)
      .then((q) => {
        // A failed read keeps the last good price for a few seconds rather than reporting 0.
        if (q || !hit || Date.now() - hit.at > 10_000) fresh.set(k, { at: Date.now(), q });
        if (fresh.size > 2_000) fresh.delete(fresh.keys().next().value!);
        return q ?? hit?.q ?? null;
      })
      .finally(() => inflight.delete(k));
    inflight.set(k, p);
  }
  return p;
}

/** A price up to `staleMs` old at once, with a fresh read started behind it once it is older than `maxAgeMs`;
 *  nothing read yet: waits for the read like freshQuote. For displays that re-poll anyway (the trade tickets' "now"
 *  price), never for trigger checks. */
export function quickQuote(chain: string, token: string, maxAgeMs: number, staleMs: number): Promise<LiveQuote | null> {
  const hit = fresh.get(`${chain}|${token.toLowerCase()}`);
  const age = hit ? Date.now() - hit.at : Infinity;
  if (hit?.q && age < staleMs) {
    if (age >= maxAgeMs) void freshQuote(chain, token, maxAgeMs).catch(() => {});
    return Promise.resolve(hit.q);
  }
  return freshQuote(chain, token, maxAgeMs);
}

/** Trade prints in USD (oldest first or not - callers scan them all). [] when the tape is unread. */
export async function tradePricesUsd(chain: string, token: string, q: LiveQuote): Promise<{ time: number; priceUsd: number }[]> {
  const rate = q.priceBase > 0 ? q.priceUsd / q.priceBase : 0;
  if (!(rate > 0)) return [];
  let trades: Trade[] | null = null;
  try {
    const v4 = chain === "arc-mainnet" && (q.launcher || (await isArcLauncherToken(token).catch(() => false)));
    trades = v4 ? await arcLauncherTrades(token) : await getTrades(chain, token);
  } catch {
    trades = null;
  }
  return (trades ?? []).filter((t) => t.priceBase > 0).map((t) => ({ time: t.time, priceUsd: t.priceBase * rate }));
}
