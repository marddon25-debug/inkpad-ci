/** PAIRING ASSETS IN DOLLARS: the groups a creator picks from, the depth label beside each one,
 *  and the USD <-> pairing-asset arithmetic the create pages use for every market cap they ask for.
 *
 *  Client-safe (no server imports). The server half - the depth reads and the 5-minute cache -
 *  is lib/server/pairing.ts; the picker is components/PairingPicker.tsx.
 *
 *  WHY USD. A cap typed in the pairing asset means a different amount of money for every asset:
 *  "5000" was $5,000 against USDC and $12.3M against WETH. Creators think in dollars, so the
 *  create pages take dollars and convert to the asset's units the contract needs - at the price
 *  read at signing time, never a constant. When no live price answers, the page says "USD price
 *  unavailable" and asks in the asset itself; it never falls back to 0 or to the quote amount
 *  wearing a "$".
 */
import { formatUnits } from "viem";
import { formatCap, isUsdStable, MAX_OPEN_MCAP, MIN_OPEN_MCAP, type CapReading } from "./capUnits";

export type PairingGroup = "stable" | "major" | "stock" | "meme";

export const PAIRING_GROUPS: { id: PairingGroup; label: string }[] = [
  { id: "stable", label: "Stablecoins" },
  { id: "major", label: "Majors" },
  { id: "stock", label: "Stocks" },
  { id: "meme", label: "Memes" },
];

/** Shown under every pairing picker. */
export const PAIRING_NOTE = "You can pair your token with a stock or a meme token as well as USDC/ETH.";

/** Dollar (and euro) stables beyond lib/capUnits' USD set: bridged and yield-bearing forms. */
const STABLES = new Set([
  "EURC", "EURe", "USDC.e", "USDbC", "USDt", "USDT0", "USDS", "FDUSD", "PYUSD", "GHO", "NECT", "oUSDT",
  "yzUSD", "sUSDe", "sUSDai", "AUSD", "USD1", "BUSD", "DAI", "USDG", "USDe", "USDC", "USDT", "frxUSD", "crvUSD",
  "lisUSD",
]);

/** Tokens named after a company or fund on ARC (lib/chains.ts says what is and is not known about
 *  them). Grouped as stocks so a creator finds them where they would look. */
const ARC_EQUITY_NAMED = new Set(["NVDA", "AAPL", "TSLA", "GME", "AMC", "SPY", "CRCL", "SPCX", "OPENAI", "ANTHROPIC"]);

/** Robinhood Chain's quotes that are NOT tokenized equities/ETFs (the same set /rh keeps out of
 *  its stock count, minus the two that ARE listed funds - USAR and SGOV trade as equities). */
const ROBINHOOD_NOT_STOCK = new Set(["WETH", "ETH", "VIRTUAL"]);

/** Well-known memecoins. A quote list rarely carries one; the pad's own launches are the other
 *  source of meme pairs (lib/server/pairing.ts asks the pad whether it accepts them). */
const MEMES = new Set([
  "DOGE", "PEPE", "SHIB", "BONK", "WIF", "FLOKI", "BRETT", "DEGEN", "TOSHI", "MOG", "POPCAT", "MEW", "TURBO",
  "NEIRO", "SPX", "PENGU", "TRUMP", "FARTCOIN", "GIGA", "MOODENG", "PNUT", "BOME", "HIPPO", "LOFI", "BLUB",
  "BROCCOLI", "CHILLGUY", "SKI", "KEYCAT",
]);

/** Which group a pairing asset belongs in. `chainKey` matters only for the stock chains. */
export function pairingGroupOf(chainKey: string, symbol: string): PairingGroup {
  const s = symbol.trim();
  if (isUsdStable(s) || STABLES.has(s)) return "stable";
  if (MEMES.has(s.toUpperCase())) return "meme";
  if (chainKey === "robinhood" || chainKey === "robinhood-testnet") return ROBINHOOD_NOT_STOCK.has(s) ? "major" : "stock";
  if (chainKey === "arc-mainnet" && (ARC_EQUITY_NAMED.has(s) || UNI_STOCK.test(s))) return "stock";
  // Elysium's pairing assets include the Uni stocks mirrored there (lib/elysium/stockQuotes.ts): the stocks group too.
  if (chainKey === "elysium-mainnet" && UNI_STOCK.test(s)) return "stock";
  return "major";
}

/** UniPad's own Uni stocks (UniTSLA, UniSPY …): the stocks group on Arc. */
const UNI_STOCK = /^Uni[A-Z][A-Z0-9.]*$/;

/** Owner 2026-11-01: "only leave our unistocks that could be purchased from us". On Arc the launch page offers the
 *  Uni stocks (bought and sold on /stocks/arc, backed 1:1) and not the third-party tokens that only carry a stock's
 *  name there (TSLA, NVDA, OPENAI …: unverified issuers, nothing UniPad can sell you). Other chains: unchanged. */
export function launchPairOffered(chainKey: string, symbol: string): boolean {
  return !(chainKey === "arc-mainnet" && ARC_EQUITY_NAMED.has(symbol.trim()));
}

// ── DEPTH ─────────────────────────────────────────────────────────────────────────────────

/** ± 2% depth at or above this is Deep. */
export const DEEP_DEPTH_USD = 1_000_000;
/** ± 2% depth below this is Thin. */
export const THIN_DEPTH_USD = 50_000;
/** The move the depth figure is measured to. */
export const DEPTH_MOVE_BPS = 200;

export type DepthTier = "deep" | "medium" | "thin" | "unknown";

/** Deep / Medium / Thin from a ± 2% depth in USD. Unmeasured is "unknown", never "thin". */
export function depthTier(depthUsd: number | null | undefined): DepthTier {
  if (typeof depthUsd !== "number" || !Number.isFinite(depthUsd) || depthUsd < 0) return "unknown";
  if (depthUsd >= DEEP_DEPTH_USD) return "deep";
  if (depthUsd < THIN_DEPTH_USD) return "thin";
  return "medium";
}

export const TIER_LABEL: Record<DepthTier, string> = { deep: "Deep", medium: "Medium", thin: "Thin", unknown: "Unmeasured" };

export const THIN_WARNING =
  "Thin: buyers will pay more to enter and leave through this asset, and the pair is easier to move.";

/** ± 2% depth of a constant-product pool from its two reserves (in USD), in the worse direction.
 *
 *  Buying the asset with the other side moves the price by ((y + dy) / y)^2, so +2% takes
 *  dy = y (sqrt(1.02) - 1); selling it moves it by (x / (x + dx))^2, so -2% takes
 *  dx = x (1 / sqrt(0.98) - 1). Both are about 1% of a side. A concentrated-liquidity pool can
 *  be deeper than this near the price (or shallower, if its liquidity sits out of range), which
 *  is why the create page labels it an estimate and re-measures the chosen asset on chain where
 *  the chain has a quoter. */
export function cpDepth2Usd(sideAUsd: number, sideBUsd: number): number | null {
  if (!(sideAUsd > 0) || !(sideBUsd > 0)) return null;
  const up = sideBUsd * (Math.sqrt(1.02) - 1);
  const down = sideAUsd * (1 / Math.sqrt(0.98) - 1);
  return Math.min(up, down);
}

/** ± 2% depth of a concentrated-liquidity (Uniswap v3-style) pool from its IN-RANGE liquidity,
 *  in the worse direction, in USD.
 *
 *  With L the active liquidity and s = sqrt(price) in raw token1 per raw token0, moving the price
 *  by a factor f takes L * s * (sqrt f - 1) of token1 (f > 1) or L / s * (1 / sqrt f - 1) of
 *  token0 (f < 1). That assumes L holds across the whole ± 2% band; a tick crossed inside it can
 *  add or remove liquidity, so each direction is also capped at what the pool holds of the token
 *  that side pays out (a tight stable range runs out long before 2%). */
export function clDepth2Usd(p: {
  sqrtPriceX96: bigint;
  liquidity: bigint;
  dec0: number;
  dec1: number;
  px0: number;
  px1: number;
  mineIsToken0: boolean;
  /** USD of each token the pool holds - the ceiling on what either direction can pay out. */
  reserve0Usd: number;
  reserve1Usd: number;
}): number | null {
  const s = Number(p.sqrtPriceX96) / 2 ** 96;
  const L = Number(p.liquidity);
  if (!(s > 0) || !(L > 0) || !(p.px0 > 0) || !(p.px1 > 0)) return null;
  const usd0 = (raw: number) => (raw / 10 ** p.dec0) * p.px0;
  const usd1 = (raw: number) => (raw / 10 ** p.dec1) * p.px1;
  const up = Math.sqrt(1.02) - 1; // price x1.02
  const down = 1 / Math.sqrt(0.98) - 1; // price x0.98
  // Buying `mine` raises its price; selling lowers it. In token0/token1 terms that flips with
  // which side `mine` is. Each leg pays in one token and takes the other out of the pool.
  const buy = p.mineIsToken0 ? Math.min(usd1(L * s * up), p.reserve0Usd) : Math.min(usd0((L / s) * up), p.reserve1Usd);
  const sell = p.mineIsToken0 ? Math.min(usd0((L / s) * down), p.reserve1Usd) : Math.min(usd1(L * s * down), p.reserve0Usd);
  const d = Math.min(buy, sell);
  return Number.isFinite(d) && d >= 0 ? d : null;
}

/** One pairing asset as the server reports it. */
export interface PairingAssetReport {
  address: string;
  symbol: string;
  decimals: number;
  group: PairingGroup;
  /** USD per whole token, or null when no live price answered. */
  priceUsd: number | null;
  /** The deepest pool of this asset against USDC/ETH (or the chain's base) on this chain. */
  pool: { liquidityUsd: number; dex: string; pair: string; against: string } | null;
  /** ± 2% depth in USD (worse direction) and what it was computed from. */
  depth2Usd: number | null;
  /** "pool-liquidity" = from the deepest pool's in-range liquidity (v3-style, read on chain);
   *  "pool-reserves" = from its two reserves (constant-product model). */
  depthSource: "quoter" | "pool-liquidity" | "pool-reserves" | "reference" | "instant" | "none";
  /** Why there is no figure, when there is none. */
  note?: string;
}

export interface PairingReport {
  chain: string;
  at: number;
  assets: PairingAssetReport[];
  /** Meme / launch tokens the pad was asked about, and the ones it accepts as quotes. */
  memes: { checked: number; accepted: PairingAssetReport[]; reason: string };
  /** Why stocks are not offered here, when they are not. Empty when the chain lists some. */
  stocksReason: string;
  /** Sources that did not answer this pass. */
  unread: string[];
}

// ── USD <-> PAIRING-ASSET UNITS ──────────────────────────────────────────────────────────

/** A non-negative decimal string as a bigint scaled by 10^scale, or null. Exact. */
export function decToScaled(text: string, scale: number): bigint | null {
  const t = text.trim().replace(/,/g, "").replace(/^\$/, "");
  if (!t || t === "." || !/^\d*\.?\d*$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  return BigInt(w || "0") * 10n ** BigInt(scale) + BigInt((f + "0".repeat(scale)).slice(0, scale) || "0");
}

const PRICE_SCALE = 18;
const USD_SCALE = 6;

/** A double as a plain decimal string with its 15 significant digits and nothing after them
 *  (no binary noise, no exponent). */
function plainDecimal(n: number): string {
  const t = n.toPrecision(15);
  const m = /^(\d)(?:\.(\d+))?e([+-]\d+)$/.exec(t);
  let s = t;
  if (m) {
    const digits = m[1] + (m[2] ?? "");
    const exp = Number(m[3]);
    s = exp < 0
      ? "0." + "0".repeat(-exp - 1) + digits
      : digits.length > exp + 1 ? `${digits.slice(0, exp + 1)}.${digits.slice(exp + 1)}` : digits + "0".repeat(exp + 1 - digits.length);
  }
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

function priceScaled(priceUsd: number): bigint | null {
  if (!(priceUsd > 0) || !Number.isFinite(priceUsd)) return null;
  const v = decToScaled(plainDecimal(priceUsd), PRICE_SCALE);
  return v && v > 0n ? v : null;
}

/** Raw pairing-asset units worth `usd` at `priceUsd` per whole token. Rounds down. */
export function usdToRaw(usd: string | number, priceUsd: number, decimals: number): bigint | null {
  const u = decToScaled(typeof usd === "number" ? usd.toFixed(USD_SCALE) : usd, USD_SCALE);
  const p = priceScaled(priceUsd);
  if (u === null || p === null) return null;
  return (u * 10n ** BigInt(decimals) * 10n ** BigInt(PRICE_SCALE)) / (p * 10n ** BigInt(USD_SCALE));
}

/** USD value of a raw pairing-asset amount. Display only. */
export function rawToUsd(raw: bigint, priceUsd: number, decimals: number): number {
  return Number(formatUnits(raw, decimals)) * priceUsd;
}

/** "$5,000" / "$1.25M"-free plain dollars for a typed or derived cap. */
export function usdPlain(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n >= 1000) return `$${Math.round(n).toLocaleString("en-US")}`;
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** "$2,458.15" - a unit price, with enough digits for a sub-dollar asset. */
export function usdUnitPrice(n: number): string {
  if (!(n > 0) || !Number.isFinite(n)) return "-";
  if (n >= 1) return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  return `$${n.toLocaleString("en-US", { maximumSignificantDigits: 4 })}`;
}

export type UsdCapReading = CapReading & { usd?: number };

/** What a creator typed in DOLLARS, as the count of the pad's units it opens at.
 *  The same contract as lib/capUnits' readCap - `units`, `raw`, `rounded` - with every message in
 *  dollars and the pairing-asset figure beside it. */
export function readUsdCap(
  input: string,
  q: { symbol: string; decimals: number },
  unit: bigint,
  priceUsd: number,
): UsdCapReading {
  const typedUsd = decToScaled(input, USD_SCALE);
  if (typedUsd === null || typedUsd <= 0n) return { ok: false, error: "Enter an opening market cap in USD." };
  const typed = usdToRaw(input, priceUsd, q.decimals);
  if (typed === null) return { ok: false, error: `USD price unavailable for ${q.symbol}.` };
  if (unit <= 0n) return { ok: false, error: "The launcher's cap unit could not be read." };
  // To the NEAREST unit, not down: "$5,000" should open at $5,000, not $4,999.
  const units = (typed + unit / 2n) / unit;
  const raw = units * unit;
  const dollars = (r: bigint) => `${usdPlain(rawToUsd(r, priceUsd, q.decimals))} (${formatCap(r, q)})`;
  if (units < MIN_OPEN_MCAP) {
    return { ok: false, error: `Minimum is about ${dollars(MIN_OPEN_MCAP * unit)}. Below that, a few dollars buys most of the supply.` };
  }
  if (units > MAX_OPEN_MCAP) return { ok: false, error: `Maximum is about ${dollars(MAX_OPEN_MCAP * unit)}.` };
  return { ok: true, units, raw, rounded: raw !== typed, usd: rawToUsd(raw, priceUsd, q.decimals) };
}

/** Opening-cap presets, in dollars. */
export const USD_CAP_PRESETS = [1_000, 5_000, 25_000, 69_000] as const;
export const DEFAULT_USD_CAP = "5000";

/** "$5k" for a chip. */
export function usdChip(n: number): string {
  return n >= 1000 ? `$${n % 1000 === 0 ? n / 1000 : (n / 1000).toFixed(1)}k` : `$${n}`;
}

/** A price moved by more than this between the screen and the signature stops the launch. */
export const PRICE_MOVE_STOP_BPS = 100;

export function priceMovedBps(shown: number, fresh: number): number {
  if (!(shown > 0) || !(fresh > 0)) return Infinity;
  return Math.abs(fresh - shown) / shown * 10_000;
}
