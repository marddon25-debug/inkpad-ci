import "server-only";
import { getAddress, isAddress, type Address } from "viem";
import { CHAINS, quotesFor, hasV3, hasArcV3, nearChain, stellarChain, type LaunchpadChain, type QuoteAsset } from "@/lib/chains";
import { ETH, USDC } from "@/lib/starknet/constants";
// LAUNCH_PAIRS: the Starknet launch pairs ($STARKPAD included since 2026-12-14), for the picker price and depth.
import { LAUNCH_PAIRS } from "@/lib/starknet/launchPairs";
import { snAddress, sameAddress } from "@/lib/starknet/encode";
import { launchpadAbi } from "@/lib/generated/launchpad.abi";
import { isUsdStable } from "@/lib/capUnits";
import { mirrorByAddress } from "@/lib/mirrors";
import { clDepth2Usd, cpDepth2Usd, launchPairOffered, pairingGroupOf, type PairingAssetReport, type PairingReport } from "@/lib/pairing";
import { MULTICALL3, mapLimited, swrCache } from "./cache";
import { quoteAssetUsdInfo, quoteUsdInfo } from "./prices";

/**
 * LIQUIDITY DEPTH FOR EVERY PAIRING ASSET A CREATE PAGE OFFERS, cached five minutes per chain.
 *
 * For each asset: its deepest pool against USDC/ETH (or the chain's base) on that chain, from
 * DexScreener's keyless per-token pair list, and the ± 2% depth of that pool in the worse
 * direction (lib/pairing.ts `cpDepth2Usd`, an estimate from the pool's two reserves). The create
 * page re-measures the CHOSEN asset on chain through the quoter where the chain has one.
 *
 * A source that did not answer is named in `unread`; its assets come back with `depth2Usd: null`
 * ("Unmeasured"), never 0 - an unmeasured asset is not a thin one.
 *
 * Meme pairs: the pad keeps its own quote allow-list, so the only honest way to say whether a
 * meme can be a pairing asset is to ASK it. The candidates are the chain's own launches (from
 * the board) plus any listed quote that is a known meme; `quoteAllowed` is read for each.
 */

const FRESH = 5 * 60_000;
const STALE = 10 * 60_000;

/** DexScreener chain ids by EVM chain id. A chain not here gets "not indexed". */
const DS_BY_CHAIN_ID: Record<number, string> = {
  1: "ethereum", 56: "bsc", 8453: "base", 137: "polygon", 42161: "arbitrum", 10: "optimism", 43114: "avalanche",
  143: "monad", 4663: "robinhood", 9745: "plasma", 999: "hyperevm", 57073: "ink", 130: "unichain", 480: "worldchain",
  196: "xlayer", 5000: "mantle", 80094: "berachain", 14: "flare", 1329: "seiv2", 324: "zksync", 5042: "arc",
};

interface DsPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  labels?: string[];
  baseToken: { address: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceUsd?: string;
  priceNative?: string;
  liquidity?: { usd?: number; base?: number; quote?: number };
}

/** The pairs DexScreener lists for one token on one chain (up to its 30-pair page). */
async function dsPairs(dsChain: string, address: string): Promise<DsPair[]> {
  const r = await fetch(`https://api.dexscreener.com/token-pairs/v1/${dsChain}/${encodeURIComponent(address)}`, {
    headers: { accept: "application/json" },
    cache: "no-store",
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error(`dexscreener ${r.status}`);
  const j = (await r.json()) as DsPair[] | { pairs?: DsPair[] };
  return Array.isArray(j) ? j : j.pairs ?? [];
}

const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

type Asset = { address: string; symbol: string; decimals: number; dsAddress: string };
type Ctx = {
  key: string;
  dsChain: string | null;
  /** Symbols (upper-case) that count as "USDC/ETH" on this chain: dollar stables, ETH, the base. */
  reference: Set<string>;
  same: (a: string, b: string) => boolean;
  price: (a: Asset) => Promise<number | null>;
  /** This asset IS the reference the others are priced against (Arc's USDC): no depth question. */
  isReferenceBase: (a: Asset) => boolean;
  testnet: boolean;
  /** Measure ± 2% depth through a quoter (Starknet: Ekubo's). null = not measured. */
  measure?: (a: Asset, pxMine: number) => Promise<{ depth: number; via: string } | null>;
  /** Read the pool's in-range liquidity on chain (EVM v3-style pools). null = not available. */
  clDepth?: (pair: string, mine: string, pxMine: number, pxOther: number, mineUsd: number, otherUsd: number) => Promise<number | null>;
};

function referenceSymbols(base: string): Set<string> {
  return new Set(["USDC", "USDT", "USDT0", "USDG", "USDC.E", "USDBC", "DAI", "ETH", "WETH", base.toUpperCase(), base.toUpperCase().replace(/^W/, "")]);
}

/** Phase 1: DexScreener's pairs for one asset. null = it did not answer; [] = nothing to ask. */
async function fetchPairs(ctx: Ctx, a: Asset, unread: Set<string>): Promise<DsPair[] | null> {
  if (ctx.isReferenceBase(a) || ctx.testnet || !ctx.dsChain) return [];
  // One retry after a pause: a burst of 90+ token pages (Robinhood) can draw a 429.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return (await dsPairs(ctx.dsChain, a.dsAddress)).filter((p) => p.chainId === ctx.dsChain);
    } catch {
      if (attempt === 0) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  unread.add("DexScreener");
  return null;
}

/** Every asset's report. A token's own pair page is capped at 30 pairs, and for USDC that page
 *  is mostly memes: the USDC/WETH pool only shows up on WETH's page. So each asset is judged
 *  against EVERY pair fetched this pass, not only its own page. */
async function reportAll(ctx: Ctx, assets: Asset[], unread: Set<string>): Promise<PairingAssetReport[]> {
  const own = await mapLimited(assets, 4, (a) => fetchPairs(ctx, a, unread));
  const seen = new Set<string>();
  const all: DsPair[] = [];
  for (const list of own) for (const p of list ?? []) {
    const k = `${p.dexId}:${p.pairAddress}`.toLowerCase();
    if (!seen.has(k)) { seen.add(k); all.push(p); }
  }
  return mapLimited(assets, 6, (a, i) => assetReport(ctx, a, own[i] === null, all));
}

async function assetReport(ctx: Ctx, a: Asset, fetchFailed: boolean, pairs: DsPair[]): Promise<PairingAssetReport> {
  const group = pairingGroupOf(ctx.key, a.symbol);
  const base: PairingAssetReport = { address: a.address, symbol: a.symbol, decimals: a.decimals, group, priceUsd: null, pool: null, depth2Usd: null, depthSource: "none" };
  const price = await ctx.price(a).catch(() => null);
  base.priceUsd = price && price > 0 ? price : null;
  // a UniPad Uni stock (owner 2026-11-01: "with the pricing, in real time"): priced from UniPad's on-chain oracle (the
  // real stock), bought and sold 1:1 through the instant route rather than a DEX pool, so "no pool" is not "thin"
  if (mirrorByAddress(a.address)) {
    return { ...base, depthSource: "instant", note: `${a.symbol} is a UniPad Uni stock: priced live at the real ${a.symbol.replace(/^Uni/, "")} price (UniPad's on-chain oracle) and bought or sold 1:1 through UniPad's instant route on /stocks/arc.` };
  }
  if (ctx.isReferenceBase(a)) {
    return { ...base, depthSource: "reference", note: `${a.symbol} is this chain's reference asset: launches buy with it directly, so there is no pool to cross.` };
  }
  if (ctx.testnet) return { ...base, note: "Test network: pools here carry no real liquidity, so depth is not measured." };
  if (!ctx.dsChain) return { ...base, note: "DexScreener does not index this chain, so depth is not measured." };
  const self = a.symbol.toUpperCase();
  const candidates = pairs
    .map((p) => {
      const mineIsBase = ctx.same(p.baseToken?.address ?? "", a.dsAddress);
      const mineIsQuote = ctx.same(p.quoteToken?.address ?? "", a.dsAddress);
      if (!mineIsBase && !mineIsQuote) return null;
      const other = mineIsBase ? p.quoteToken : p.baseToken;
      const otherSym = String(other?.symbol ?? "").toUpperCase();
      if (!ctx.reference.has(otherSym) || otherSym === self) return null;
      const liq = num(p.liquidity?.usd);
      // DexScreener prices the BASE side; the quote side is what is left of the total.
      const baseUsd = num(p.liquidity?.base) * num(p.priceUsd);
      const quoteUsd = Math.max(0, liq - baseUsd);
      const mineUsd = mineIsBase ? baseUsd : quoteUsd;
      const otherUsd = mineIsBase ? quoteUsd : baseUsd;
      // DexScreener's own USD price of THIS asset: the pair's base price, or for the quote side
      // that price divided by how many quote tokens one base buys.
      const pxBase = num(p.priceUsd);
      const pxNative = num(p.priceNative);
      const minePx = mineIsBase ? pxBase : pxNative > 0 ? pxBase / pxNative : 0;
      const otherPx = mineIsBase ? (pxNative > 0 ? pxBase / pxNative : 0) : pxBase;
      return { p, liq, mineUsd, otherUsd, minePx, otherPx, against: other?.symbol ?? otherSym };
    })
    .filter((x): x is NonNullable<typeof x> => !!x && x.liq > 0)
    .sort((x, y) => y.liq - x.liq);
  const best = candidates[0];
  if (!best) {
    return fetchFailed
      ? { ...base, note: "DexScreener did not answer. This is not a measurement of zero." }
      : { ...base, note: `DexScreener lists no pool of ${a.symbol} against USDC or ETH on this chain.` };
  }
  const dex = [best.p.dexId, ...(best.p.labels ?? [])].filter(Boolean).join(" ");
  const px = base.priceUsd ?? best.minePx;
  const measured = ctx.measure && px > 0 ? await ctx.measure(a, px).catch(() => null) : null;
  if (measured) {
    return {
      ...base,
      priceUsd: px,
      pool: { liquidityUsd: best.liq, dex, pair: best.p.pairAddress, against: best.against },
      depth2Usd: measured.depth,
      depthSource: "quoter",
      note: `Measured through ${measured.via}.`,
    };
  }
  const cl = ctx.clDepth && (best.p.labels ?? []).some((l) => /v3|cl|slipstream/i.test(l))
    ? await ctx.clDepth(best.p.pairAddress, a.dsAddress, best.minePx, best.otherPx, best.mineUsd, best.otherUsd).catch(() => null)
    : null;
  return {
    ...base,
    // The app's own price source first; DexScreener's pool price only when that had no answer.
    priceUsd: base.priceUsd ?? (best.minePx > 0 ? best.minePx : null),
    pool: { liquidityUsd: best.liq, dex, pair: best.p.pairAddress, against: best.against },
    depth2Usd: cl ?? cpDepth2Usd(best.mineUsd, best.otherUsd),
    depthSource: cl !== null ? "pool-liquidity" : "pool-reserves",
  };
}

// ── per family ────────────────────────────────────────────────────────────────────────────

const evmSame = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function evmCtxFor(cfg: LaunchpadChain, unread: Set<string>): Ctx {
  const baseLc = (cfg.contracts.weth ?? "").toLowerCase();
  return {
    key: cfg.key,
    dsChain: DS_BY_CHAIN_ID[cfg.chainId] ?? null,
    reference: referenceSymbols(cfg.baseSymbol),
    same: evmSame,
    price: async (a) => {
      const info = await quoteAssetUsdInfo(cfg.chainId, a.address, a.symbol);
      if (!info.live) unread.add("USD price");
      return info.live && info.usd > 0 ? info.usd : null;
    },
    isReferenceBase: (a) => a.address.toLowerCase() === baseLc && isUsdStable(a.symbol),
    testnet: cfg.mainnet !== true,
    clDepth: (pair, mine, pxMine, pxOther, mineUsd, otherUsd) => evmClDepth(cfg, pair, mine, pxMine, pxOther, mineUsd, otherUsd),
  };
}

const V3_POOL_ABI = [
  // Only the first word of slot0: Uniswap, Pancake and Slipstream all put sqrtPriceX96 there and
  // differ after it, so declaring the rest would refuse two of the three.
  { type: "function", name: "slot0", stateMutability: "view", inputs: [], outputs: [{ type: "uint160" }] },
  { type: "function", name: "liquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "token1", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
const DECIMALS_ABI = [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }] as const;

/** ± 2% depth of an EVM v3-style pool from its in-range liquidity, read now. null = the pool did
 *  not answer as a v3 pool (a v4 pool id, a different design), and the caller falls back. */
async function evmClDepth(cfg: LaunchpadChain, pair: string, mine: string, pxMine: number, pxOther: number, mineUsd: number, otherUsd: number): Promise<number | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(pair) || !(pxMine > 0) || !(pxOther > 0)) return null;
  const { clientsFor } = await import("./client");
  const pc = clientsFor(cfg.key).publicClient;
  const pool = getAddress(pair);
  const [slot, liq, t0, t1] = await pc.multicall({
    allowFailure: false,
    multicallAddress: MULTICALL3,
    contracts: [
      { address: pool, abi: V3_POOL_ABI, functionName: "slot0" },
      { address: pool, abi: V3_POOL_ABI, functionName: "liquidity" },
      { address: pool, abi: V3_POOL_ABI, functionName: "token0" },
      { address: pool, abi: V3_POOL_ABI, functionName: "token1" },
    ],
  });
  const [d0, d1] = await pc.multicall({
    allowFailure: false,
    multicallAddress: MULTICALL3,
    contracts: [
      { address: t0 as Address, abi: DECIMALS_ABI, functionName: "decimals" },
      { address: t1 as Address, abi: DECIMALS_ABI, functionName: "decimals" },
    ],
  });
  const mineIsToken0 = (t0 as string).toLowerCase() === mine.toLowerCase();
  if (!mineIsToken0 && (t1 as string).toLowerCase() !== mine.toLowerCase()) return null;
  return clDepth2Usd({
    sqrtPriceX96: slot as bigint,
    liquidity: liq as bigint,
    dec0: Number(d0), dec1: Number(d1),
    px0: mineIsToken0 ? pxMine : pxOther,
    px1: mineIsToken0 ? pxOther : pxMine,
    mineIsToken0,
    reserve0Usd: mineIsToken0 ? mineUsd : otherUsd,
    reserve1Usd: mineIsToken0 ? otherUsd : mineUsd,
  });
}

async function evmReport(cfg: LaunchpadChain): Promise<PairingReport> {
  const unread = new Set<string>();
  const ctx = evmCtxFor(cfg, unread);
  const listed: QuoteAsset[] = quotesFor(cfg).filter((q) => launchPairOffered(cfg.key, q.symbol));
  const [assets, memes] = await Promise.all([
    reportAll(ctx, listed.map((q) => ({ ...q, dsAddress: q.address })), unread),
    memeProbe(cfg, ctx, listed, unread),
  ]);
  const hasStocks = assets.some((a) => a.group === "stock");
  return {
    chain: cfg.key,
    at: Date.now(),
    assets,
    memes,
    stocksReason: hasStocks ? "" : `${cfg.label} has no tokenized stocks in its pairing list. Robinhood Chain carries 90+ (switch chain to pair with one).`,
    unread: [...unread],
  };
}

/** Ask the pad which of this chain's own launches it would take as a quote. */
async function memeProbe(cfg: LaunchpadChain, ctx: Ctx, listed: QuoteAsset[], unread: Set<string>): Promise<PairingReport["memes"]> {
  if (!hasV3(cfg) || hasArcV3(cfg)) {
    return { checked: 0, accepted: [], reason: `${cfg.label}'s launcher takes only the assets listed above as quotes; pairing with a meme needs it to allow one.` };
  }
  let candidates: { address: string; symbol: string }[] = [];
  try {
    const { boardFor } = await import("./board");
    const board = await Promise.race([
      boardFor(cfg.key),
      new Promise<null>((r) => setTimeout(() => r(null), 25_000)),
    ]);
    if (!board) throw new Error("board timeout");
    candidates = [...board.cards]
      .sort((a, b) => Number(b.graduated) - Number(a.graduated) || (b.mcapUsd || 0) - (a.mcapUsd || 0))
      .slice(0, 40)
      .map((c) => ({ address: c.address, symbol: c.symbol }));
  } catch {
    unread.add("launch list");
  }
  const listedLc = new Set(listed.map((q) => q.address.toLowerCase()));
  candidates = candidates.filter((c) => isAddress(c.address) && !listedLc.has(c.address.toLowerCase()));
  if (!candidates.length) {
    return { checked: 0, accepted: [], reason: unread.has("launch list") ? `Could not read ${cfg.label}'s launches to ask the launcher about them.` : `No launches on ${cfg.label} to pair with yet.` };
  }
  let allowed: boolean[];
  try {
    const { clientsFor } = await import("./client");
    const pc = clientsFor(cfg.key).publicClient;
    const pad = getAddress(cfg.contracts.launchpad) as Address;
    const rows = await pc.multicall({
      allowFailure: true,
      multicallAddress: MULTICALL3,
      batchSize: 0,
      contracts: candidates.map((c) => ({ address: pad, abi: launchpadAbi, functionName: "quoteAllowed" as const, args: [getAddress(c.address)] as const })),
    });
    if (rows.some((r) => r.status !== "success")) throw new Error("partial");
    allowed = rows.map((r) => r.result === true);
  } catch {
    unread.add("launcher quote list");
    return { checked: 0, accepted: [], reason: `${cfg.label}'s launcher did not answer which tokens it accepts as quotes. Try again shortly.` };
  }
  const ok = candidates.filter((_, i) => allowed[i]);
  const accepted = (await reportAll(ctx, ok.map((c) => ({ address: c.address, symbol: c.symbol, decimals: 18, dsAddress: c.address })), unread))
    .map((r) => ({ ...r, group: "meme" as const }));
  return {
    checked: candidates.length,
    accepted,
    reason: accepted.length ? "" : `${cfg.label}'s launcher accepts none of the ${candidates.length} launch tokens checked as a quote. A meme pair needs the launcher's owner to allow that token.`,
  };
}

async function starknetReport(): Promise<PairingReport> {
  const unread = new Set<string>();
  const { quoteUsd } = await import("./starknet/prices");
  const ctx: Ctx = {
    key: "starknet",
    dsChain: "starknet",
    reference: new Set(["USDC", "USDT", "ETH", "STRK", "USDC.E"]),
    same: (a, b) => sameAddress(a, b),
    price: async (a) => {
      if (/^USD/.test(a.symbol)) return 1;
      const u = await quoteUsd(a.address, a.decimals);
      if (!(u > 0)) unread.add("USD price");
      return u > 0 ? u : null;
    },
    isReferenceBase: () => false,
    testnet: false,
    measure: (a, px) => ekuboDepth2Usd(a, px, quoteUsd),
  };
  const assets = await reportAll(ctx, LAUNCH_PAIRS.map((q) => ({ address: q.address, symbol: q.symbol, decimals: q.decimals, dsAddress: snAddress(q.address) || q.address })), unread);
  return {
    chain: "starknet",
    at: Date.now(),
    assets,
    memes: { checked: 0, accepted: [], reason: "STARKPad's launch route accepts only the assets listed above as a pair; meme tokens are not on its quote list." },
    stocksReason: "Starknet has no verified tokenized stocks; the stock-named tokens there are unverified, so none are offered.",
    unread: [...unread],
  };
}

/** ± 2% depth on Starknet through Ekubo's own quoter (its best split across every Ekubo pool), in
 *  the worse direction: a USD ladder each way, interpolated at 2% of Ekubo's price impact. */
const EKUBO_LADDER_USD = [2_000, 10_000, 50_000, 250_000, 1_000_000, 4_000_000];
async function ekuboDepth2Usd(a: Asset, pxMine: number, quoteUsd: (t: string, d: number) => Promise<number>): Promise<{ depth: number; via: string } | null> {
  const { ekuboRouted } = await import("./starknet/aggregator");
  const ref = a.symbol === "USDC" ? ETH : USDC;
  const pxRef = ref === USDC ? 1 : await quoteUsd(ref.address, ref.decimals);
  if (!(pxRef > 0)) return null;
  const raw = (usd: number, px: number, dec: number) => BigInt(Math.floor((usd / px) * 10 ** Math.min(dec, 12))) * 10n ** BigInt(Math.max(0, dec - 12));
  const side = async (sell: string, sellPx: number, sellDec: number, buy: string): Promise<number | null> => {
    let lo = 0;
    let impLo = 0;
    for (const usd of EKUBO_LADDER_USD) {
      const q = await ekuboRouted(sell, buy, raw(usd, sellPx, sellDec));
      if (!q || q.priceImpact === null) return lo > 0 ? lo : null; // no fill at this size: what fit is the answer
      if (q.priceImpact > 0.02) return lo + ((usd - lo) * (0.02 - impLo)) / Math.max(q.priceImpact - impLo, 1e-9);
      lo = usd;
      impLo = q.priceImpact;
    }
    return lo; // fits at the top of the ladder: at least this much
  };
  const sellSide = await side(a.address, pxMine, a.decimals, ref.address);
  if (sellSide === null) return null;
  const buySide = await side(ref.address, pxRef, ref.decimals, a.address);
  if (buySide === null) return null;
  return { depth: Math.min(sellSide, buySide), via: `Ekubo's quoter against ${ref.symbol} (its best split over every Ekubo pool)` };
}

/** Sui / Aptos / NEAR / Stellar pads pair every launch with the chain's native coin. */
async function nativeReport(key: string, label: string, symbol: string, decimals: number, ds: { chain: string; address: string } | null, testnet: boolean): Promise<PairingReport> {
  const unread = new Set<string>();
  const ctx: Ctx = {
    key,
    dsChain: ds?.chain ?? null,
    reference: new Set(["USDC", "USDT", "USDC.E", "USDT.E", "USDT0"]),
    same: (a, b) => a.toLowerCase() === b.toLowerCase(),
    price: async () => {
      const info = await quoteUsdInfo(symbol);
      if (!info.live) unread.add("USD price");
      return info.live && info.usd > 0 ? info.usd : null;
    },
    isReferenceBase: () => false,
    testnet,
  };
  const [a] = await reportAll(ctx, [{ address: ds?.address ?? symbol, symbol, decimals, dsAddress: ds?.address ?? symbol }], unread);
  const why = `The ${label} pad pairs every launch with ${symbol}; its contract has no other quote asset.`;
  return { chain: key, at: Date.now(), assets: [{ ...a, group: "major" }], memes: { checked: 0, accepted: [], reason: why }, stocksReason: why, unread: [...unread] };
}

async function compute(key: string): Promise<PairingReport> {
  if (key === "starknet") return starknetReport();
  const near = key.startsWith("near-") ? nearChain(key) : undefined;
  if (near) return nativeReport(near.key, "NEAR", "NEAR", 24, near.mainnet ? { chain: "near", address: "wrap.near" } : null, !near.mainnet);
  const stellar = key.startsWith("stellar-") ? stellarChain(key) : undefined;
  if (stellar) return nativeReport(stellar.key, "Stellar", "XLM", 7, null, !stellar.mainnet);
  const cfg = CHAINS.find((c) => c.key === key);
  if (!cfg) throw Object.assign(new Error(`unknown chain: ${key}`), { status: 400 });
  if (cfg.kind === "move") {
    const sui = cfg.move?.vm === "sui";
    const mainnet = cfg.move?.network === "mainnet";
    return nativeReport(cfg.key, cfg.label, sui ? "SUI" : "APT", cfg.baseDecimals ?? (sui ? 9 : 8),
      mainnet ? { chain: sui ? "sui" : "aptos", address: sui ? "0x2::sui::SUI" : "0x1::aptos_coin::AptosCoin" } : null, !mainnet);
  }
  return evmReport(cfg);
}

const cached = swrCache<[], PairingReport>((key) => compute(key), { fresh: FRESH, stale: STALE, max: 64, serveStaleOnError: true });

/** The pairing report for a chain key (EVM/Move chain key, `starknet`, `near-*`, `stellar-*`). */
export function pairingReport(key: string): Promise<PairingReport> {
  return cached(key);
}

/** USD per whole pairing-asset token, read fresh (the 60 s price cache in ./prices is the only
 *  cache in front of it). For the signing-time re-read. `null` = no live price. */
export async function pairingPrice(key: string, address: string): Promise<{ usd: number; symbol: string } | null> {
  if (key === "starknet") {
    const q = LAUNCH_PAIRS.find((t) => sameAddress(t.address, address));
    if (!q) return null;
    if (/^USD/.test(q.symbol)) return { usd: 1, symbol: q.symbol };
    const { quoteUsd } = await import("./starknet/prices");
    const u = await quoteUsd(q.address, q.decimals);
    return u > 0 ? { usd: u, symbol: q.symbol } : null;
  }
  const cfg = CHAINS.find((c) => c.key === key);
  if (!cfg || cfg.kind === "move") return null;
  const q = quotesFor(cfg).find((x) => x.address.toLowerCase() === address.toLowerCase());
  if (!q) return null;
  const info = await quoteAssetUsdInfo(cfg.chainId, q.address, q.symbol);
  if (info.live && info.usd > 0) return { usd: info.usd, symbol: q.symbol };
  // No CoinGecko/GeckoTerminal answer: the asset's deepest USDC/ETH pool on DexScreener, read now.
  const ds = DS_BY_CHAIN_ID[cfg.chainId];
  if (!ds || cfg.mainnet !== true) return null;
  const ctx = { ...evmCtxFor(cfg, new Set()), price: async () => null, clDepth: undefined };
  const [fresh] = await reportAll(ctx, [{ ...q, dsAddress: q.address }], new Set()).catch(() => [null]);
  return fresh?.priceUsd && fresh.priceUsd > 0 ? { usd: fresh.priceUsd, symbol: q.symbol } : null;
}
