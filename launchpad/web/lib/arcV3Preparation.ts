import {
  arcCandidateSqrtPriceAtTick as canonicalSqrtAtTick,
  parseArcCandidateUsdc,
  validateArcCandidateUrl,
} from "./arcCandidatePreparation";

/**
 * Pure preview of src/arc/ArcV3Launcher.sol; never a deployment or swap quote.
 * Only canonical TickMath and shared decimal/URL parsing are reused from V4.
 * V3's floor-sqrt -> floor-tick -> alignment sequence and end-cap range are not
 * the V4 candidate's direct FDV rounding, permanent range or milestone model.
 */
export const ARC_V3_TOTAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
export const ARC_V3_MIN_START_CAP_RAW = 100_000_000n;
export const ARC_V3_MAX_END_CAP_RAW = 10_000_000_000_000_000n;
export const ARC_V3_MIN_LOCK_SECONDS = 7_776_000n;
export const ARC_V3_MAX_LAUNCH_TAX_SECONDS = 604_800n;
const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const USDC_SCALE = 1_000_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT128 = (1n << 128n) - 1n;
const MAX_UINT32 = (1n << 32n) - 1n;
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT = 4295128739n;
const MAX_SQRT = 1461446703485210103287273052203988822378723970342n;
const encoder = new TextEncoder();

export type ArcV3DraftInput = {
  name: string;
  symbol: string;
  startMarketCapUsdc: string;
  endMarketCapUsdc: string;
  initialBuyUsdc: string;
  creatorTaxPercent: string;
  launchTaxPercent: string;
  launchTaxDurationSeconds: string;
  lpMode: "burn" | "lock";
  lockDurationSeconds: string;
  tokenIsCurrency0: boolean;
  metadataURI?: string;
};

export class ArcV3DraftError extends Error {
  readonly field: string;
  readonly code: string;
  constructor(field: string, code: string, message: string) {
    super(message);
    this.name = "ArcV3DraftError";
    this.field = field;
    this.code = code;
  }
}

type Ratio = { numerator: bigint; denominator: bigint };
type JsonRatio = { numerator: string; denominator: string };
export type ArcV3CapPreview = {
  requestedUsdc: string;
  exact: JsonRatio;
  difference: JsonRatio;
  differenceUsdc: string;
  actualDisplayTruncated: boolean;
  differenceDisplayTruncated: boolean;
};
export type ArcV3Draft = {
  params: {
    name: string;
    symbol: string;
    metadataURI: string;
    taxBps: number;
    launchTaxBps: number;
    launchTaxDuration: string;
    lpMode: 0 | 1;
    lockDuration: string;
    startMarketCapUsdc: string;
    endMarketCapUsdc: string;
  };
  initialBuyUsdcRaw: string;
  tokenIsCurrency0: boolean;
  tickLower: number;
  tickUpper: number;
  startTick: number;
  endTick: number;
  rawStartTick: number;
  rawEndTick: number;
  startSqrtPriceX96: string;
  endSqrtPriceX96: string;
  rawStartSqrtPriceX96: string;
  rawEndSqrtPriceX96: string;
  liquidity: string;
  actualStartMarketCapUsdc: string;
  actualEndMarketCapUsdc: string;
  startMarketCap: ArcV3CapPreview;
  endMarketCap: ArcV3CapPreview;
  effectiveLockDurationSeconds: string;
  feeTier: 10000;
  tickSpacing: number;
  tickSpacingVerified: false;
  quoteDecimals: 6;
  nativeDepositEnabled: false;
  rangeKind: "bounded-end-cap";
  warnings: string[];
  writeEnabled: false;
  orderingVerified: false;
};

function fail(field: string, code: string, message: string): never {
  throw new ArcV3DraftError(field, code, message);
}

function sharedValidation<T>(field: string, fn: () => T): T {
  try { return fn(); }
  catch (error) {
    if (error instanceof Error) {
      fail(field, "code" in error && typeof error.code === "string" ? error.code : "INVALID_INPUT", error.message);
    }
    fail(field, "INVALID_INPUT", `Check ${field}.`);
  }
}

function identity(value: unknown, field: "name" | "symbol", max: number): string {
  // The contract checks nonempty bytes only. These documented UI safety/length
  // limits match the other Arc studio; they are intentionally stricter than ABI.
  if (typeof value !== "string" || value.length < 1 || value.length > max) fail(field, "INVALID_TEXT", `${field} must contain 1–${max} UTF-8 bytes.`);
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail(field, "INVALID_UTF8", `${field} contains an unpaired Unicode surrogate.`);
    } else if (unit >= 0xdc00 && unit <= 0xdfff) fail(field, "INVALID_UTF8", `${field} contains an unpaired Unicode surrogate.`);
  }
  if (encoder.encode(value).length > max || value.trim() !== value
      || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)
      || (field === "symbol" && /\s/u.test(value))) fail(field, "INVALID_TEXT", `${field} exceeds its UTF-8 limit or contains unsafe whitespace or controls.`);
  return value;
}

export function parseArcV3Seconds(value: unknown, field = "seconds"): bigint {
  if (typeof value !== "string" || value.length > 10 || !/^(0|[1-9][0-9]*)$/.test(value)) fail(field, "INVALID_DURATION", `${field} must be plain unsigned integer seconds.`);
  const seconds = BigInt(value);
  if (seconds > MAX_UINT32) fail(field, "INVALID_DURATION", `${field} must fit uint32 seconds (at most 4294967295).`);
  return seconds;
}

function percent(value: unknown, field: string, maximumBps: bigint): number {
  if (typeof value !== "string" || value.length > 5 || !/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(value)) fail(field, "INVALID_TAX", `${field} must be a plain percentage with at most two decimals.`);
  const [whole, tail = ""] = value.split(".");
  const bps = BigInt(whole) * 100n + BigInt(tail.padEnd(2, "0"));
  if (bps > maximumBps) fail(field, "INVALID_TAX", `${field} must not exceed ${maximumBps / 100n}%.`);
  return Number(bps); // A proven <=3000 basis-point integer, never money.
}

function sqrtFloor(value: bigint): bigint {
  if (value < 2n) return value;
  let current = value;
  let next = (current + 1n) >> 1n;
  while (next < current) { current = next; next = (current + value / current) >> 1n; }
  return current;
}

/** Exact port of the launcher's two-branch _encodeSqrtPrice, including floors. */
export function arcV3EncodeSqrtPrice(reserve1: bigint, reserve0: bigint): bigint {
  if (typeof reserve1 !== "bigint" || typeof reserve0 !== "bigint" || reserve1 <= 0n || reserve0 <= 0n || reserve1 > MAX_UINT256 || reserve0 > MAX_UINT256) fail("range", "BAD_RESERVES", "Price reserves must be positive uint256 integers.");
  const sqrt = reserve0 <= (MAX_UINT256 >> 64n) && reserve1 <= (reserve0 << 64n)
    ? sqrtFloor(reserve1 * Q192 / reserve0)
    : sqrtFloor(reserve1) * Q96 / sqrtFloor(reserve0);
  if (sqrt < MIN_SQRT || sqrt >= MAX_SQRT) fail("range", "BAD_SQRT_PRICE", "Encoded price is outside the V3 sqrt-ratio range.");
  return sqrt;
}

/** Equivalent to canonical getTickAtSqrtRatio: greatest tick whose sqrt <= input. */
export function arcV3TickAtSqrtPrice(sqrt: bigint): number {
  if (typeof sqrt !== "bigint" || sqrt < MIN_SQRT || sqrt >= MAX_SQRT) fail("range", "BAD_SQRT_PRICE", "Price must be within the canonical V3 sqrt-ratio range.");
  let low = MIN_TICK;
  let high = MAX_TICK - 1;
  while (low < high) {
    const middle = low + ((high - low + 1) >>> 1);
    if (canonicalSqrtAtTick(middle) <= sqrt) low = middle;
    else high = middle - 1;
  }
  return low;
}

function alignDown(tick: number, spacing: number): number {
  let remainder = tick % spacing;
  if (remainder < 0) remainder += spacing;
  return tick - remainder;
}
function alignUp(tick: number, spacing: number): number {
  const down = alignDown(tick, spacing);
  return down === tick ? tick : down + spacing;
}
function ratio(numerator: bigint, denominator: bigint): Ratio {
  let a = numerator < 0n ? -numerator : numerator;
  let b = denominator;
  while (b !== 0n) [a, b] = [b, a % b];
  return { numerator: numerator / a, denominator: denominator / a };
}
function jsonRatio(value: Ratio): JsonRatio {
  return { numerator: value.numerator.toString(), denominator: value.denominator.toString() };
}
function decimal(value: Ratio): { text: string; truncated: boolean } {
  const absolute = value.numerator < 0n ? -value.numerator : value.numerator;
  const scale = 10n ** 18n;
  const scaled = absolute * scale / value.denominator;
  const truncated = absolute * scale % value.denominator !== 0n;
  if (absolute !== 0n && scaled === 0n) return { text: `${value.numerator < 0n ? "-" : ""}<0.000000000000000001`, truncated: true };
  const fraction = (scaled % scale).toString().padStart(18, "0").replace(/0+$/, "");
  return { text: `${value.numerator < 0n ? "-" : ""}${scaled / scale}${fraction ? `.${fraction}` : ""}`, truncated };
}
function capPreview(rawCap: bigint, sqrt: bigint, token0: boolean) {
  const exact = token0
    ? ratio(sqrt * sqrt * ARC_V3_TOTAL_SUPPLY, Q192 * USDC_SCALE)
    : ratio(Q192 * ARC_V3_TOTAL_SUPPLY, sqrt * sqrt * USDC_SCALE);
  const difference = ratio(exact.numerator * USDC_SCALE - rawCap * exact.denominator, exact.denominator * USDC_SCALE);
  const actual = decimal(exact);
  const diff = decimal(difference);
  return { actual: actual.text, preview: {
    requestedUsdc: decimal(ratio(rawCap, USDC_SCALE)).text,
    exact: jsonRatio(exact), difference: jsonRatio(difference), differenceUsdc: diff.text,
    actualDisplayTruncated: actual.truncated, differenceDisplayTruncated: diff.truncated,
  } satisfies ArcV3CapPreview };
}

export function prepareArcV3Draft(input: ArcV3DraftInput, options: { tickSpacing?: number } = {}): ArcV3Draft {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("draft", "INVALID_TYPE", "A V3 draft object is required.");
  const name = identity(input.name, "name", 64);
  const symbol = identity(input.symbol, "symbol", 12);
  if (typeof input.tokenIsCurrency0 !== "boolean") fail("tokenIsCurrency0", "INVALID_ORDERING", "Select an explicit token ordering; this assumption is not an address prediction.");
  if (!options || typeof options !== "object" || Array.isArray(options)) fail("tickSpacing", "INVALID_SPACING", "Tick-spacing options must be an object.");
  const spacing = options.tickSpacing === undefined ? 200 : options.tickSpacing;
  if (!Number.isSafeInteger(spacing) || spacing <= 0 || spacing > 8_388_607) fail("tickSpacing", "INVALID_SPACING", "Tick spacing must be a positive int24 integer from the intended V3 factory.");
  const token0 = input.tokenIsCurrency0;
  const startCap = sharedValidation("startMarketCapUsdc", () => parseArcCandidateUsdc(input.startMarketCapUsdc, "startMarketCapUsdc", false));
  const endCap = sharedValidation("endMarketCapUsdc", () => parseArcCandidateUsdc(input.endMarketCapUsdc, "endMarketCapUsdc", false));
  if (startCap < ARC_V3_MIN_START_CAP_RAW) fail("startMarketCapUsdc", "BAD_RANGE", "Starting market cap must be at least 100 USDC.");
  if (endCap <= startCap || endCap > ARC_V3_MAX_END_CAP_RAW) fail("endMarketCapUsdc", "BAD_RANGE", "Ending market cap must exceed the start and must not exceed 10,000,000,000 USDC.");
  const initialBuy = sharedValidation("initialBuyUsdc", () => parseArcCandidateUsdc(input.initialBuyUsdc, "initialBuyUsdc"));
  const metadataURI = sharedValidation("metadataURI", () => validateArcCandidateUrl(input.metadataURI, "metadataURI"));
  const taxBps = percent(input.creatorTaxPercent, "creatorTaxPercent", 200n);
  const launchTaxBps = percent(input.launchTaxPercent, "launchTaxPercent", 3000n);
  const launchDuration = parseArcV3Seconds(input.launchTaxDurationSeconds, "launchTaxDurationSeconds");
  if (launchTaxBps !== 0 && launchTaxBps < taxBps) fail("launchTaxPercent", "BAD_TAX_PAIRING", "A nonzero launch tax must not be lower than the creator tax.");
  if (launchDuration > ARC_V3_MAX_LAUNCH_TAX_SECONDS) fail("launchTaxDurationSeconds", "BAD_TAX_DURATION", "Launch-tax time decay must not exceed 604800 seconds (7 days).");
  if ((launchTaxBps > taxBps) !== (launchDuration > 0n)) fail("launchTaxDurationSeconds", "BAD_TAX_PAIRING", "An elevated launch tax requires a positive duration; a non-elevated launch tax requires zero duration.");
  if (input.lpMode !== "burn" && input.lpMode !== "lock") fail("lpMode", "INVALID_LP_MODE", "LP mode must be exactly burn or lock.");
  const lockDuration = parseArcV3Seconds(input.lockDurationSeconds, "lockDurationSeconds");
  const effectiveLock = input.lpMode === "lock" ? (lockDuration < ARC_V3_MIN_LOCK_SECONDS ? ARC_V3_MIN_LOCK_SECONDS : lockDuration) : 0n;

  const rawStart = token0 ? arcV3EncodeSqrtPrice(startCap, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, startCap);
  const rawEnd = token0 ? arcV3EncodeSqrtPrice(endCap, ARC_V3_TOTAL_SUPPLY) : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, endCap);
  const rawStartTick = arcV3TickAtSqrtPrice(rawStart);
  const rawEndTick = arcV3TickAtSqrtPrice(rawEnd);
  const tickLower = alignDown(token0 ? rawStartTick : rawEndTick, spacing);
  const tickUpper = alignUp(token0 ? rawEndTick : rawStartTick, spacing);
  if (tickLower < MIN_TICK || tickUpper > MAX_TICK || tickLower >= tickUpper) fail("endMarketCapUsdc", "BAD_ALIGNED_RANGE", "The source-aligned concentrated range is empty or outside V3 bounds; choose distinct usable caps and verified spacing.");
  const lower = canonicalSqrtAtTick(tickLower);
  const upper = canonicalSqrtAtTick(tickUpper);
  const start = token0 ? lower : upper;
  const end = token0 ? upper : lower;
  // Preserve LiquidityMath.sol's intermediate floor before its second mulDiv.
  const liquidity = token0
    ? ARC_V3_TOTAL_SUPPLY * (lower * upper / Q96) / (upper - lower)
    : ARC_V3_TOTAL_SUPPLY * Q96 / (upper - lower);
  if (liquidity === 0n || liquidity > MAX_UINT128) fail("endMarketCapUsdc", "BAD_LIQUIDITY", "This concentrated range cannot seed the supply within V3's positive uint128 liquidity bound.");
  const startPreview = capPreview(startCap, start, token0);
  const endPreview = capPreview(endCap, end, token0);
  const warnings = [
    "Draft only: the token address determines ordering; factory spacing, launcher/router wiring and deployment must be verified before any transaction.",
    `Tick spacing ${spacing} is an unverified preview assumption for the 1% V3 pool.`,
    "Source rounding floors sqrt-price and raw ticks before aligning the range. Compare both exact market-cap differences; the end cap is not a V4 milestone.",
    "V3 uses a bounded concentrated range. Reaching its end exhausts this position's active sellable-token liquidity; it does not migrate the pool.",
    "Amounts use Arc USDC's 6-decimal ERC-20 interface. Native deposits are disabled; creation/platform fees and gas are not included in this draft.",
    "Draft identity limits are 64/12 UTF-8 bytes; these UI limits are stricter than the launcher's nonempty-name/symbol check.",
  ];
  if (startPreview.preview.difference.numerator !== "0") warnings.push(`Starting market-cap adjustment: ${startPreview.preview.differenceUsdc} USDC.`);
  if (endPreview.preview.difference.numerator !== "0") warnings.push(`Ending market-cap adjustment: ${endPreview.preview.differenceUsdc} USDC.`);
  if (input.lpMode === "lock" && effectiveLock !== lockDuration) warnings.push(`The contract raises the requested ${lockDuration} second lock to its 7776000 second (90 day) minimum; raw parameters are unchanged.`);
  if (input.lpMode === "burn") warnings.push("Burn mode makes LP principal and its position fees inaccessible; any entered lock duration is ignored by the contract.");
  else warnings.push("Lock mode is not permanent: principal becomes withdrawable after the effective lock duration, subject to locker-owner extensions; no unlock timestamp is predicted here.");
  if (launchTaxBps > taxBps) warnings.push("The launch premium decays on both time and buy volume. The time duration alone does not guarantee its expiry; this token also requires its 2%-of-supply buy-volume window to finish.");
  if (taxBps > 0 || launchTaxBps > 0) warnings.push("V3 buy tax is charged by the token; the sell levy depends on using the launch router and can be bypassed by other routes. Platform fees are separate.");
  if (initialBuy > 0n) warnings.push("Opening buy is only a requested uint256 amount, not a spending quote: verify fees, arithmetic limits, full-fill capacity, nonzero net minimum output and deadline. V3 partial fills revert; no V4-style opening-price ceiling or refund is promised.");
  return {
    params: { name, symbol, metadataURI, taxBps, launchTaxBps, launchTaxDuration: launchDuration.toString(), lpMode: input.lpMode === "lock" ? 0 : 1,
      lockDuration: lockDuration.toString(), startMarketCapUsdc: startCap.toString(), endMarketCapUsdc: endCap.toString() },
    initialBuyUsdcRaw: initialBuy.toString(), tokenIsCurrency0: token0,
    tickLower, tickUpper, startTick: token0 ? tickLower : tickUpper, endTick: token0 ? tickUpper : tickLower, rawStartTick, rawEndTick,
    startSqrtPriceX96: start.toString(), endSqrtPriceX96: end.toString(), rawStartSqrtPriceX96: rawStart.toString(), rawEndSqrtPriceX96: rawEnd.toString(),
    liquidity: liquidity.toString(), actualStartMarketCapUsdc: startPreview.actual, actualEndMarketCapUsdc: endPreview.actual,
    startMarketCap: startPreview.preview, endMarketCap: endPreview.preview, effectiveLockDurationSeconds: effectiveLock.toString(),
    feeTier: 10000, tickSpacing: spacing, tickSpacingVerified: false, quoteDecimals: 6, nativeDepositEnabled: false, rangeKind: "bounded-end-cap",
    warnings, writeEnabled: false, orderingVerified: false,
  };
}
