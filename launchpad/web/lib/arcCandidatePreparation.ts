/**
 * Pure, local-only Arc draft preparation. No provider, wallet, environment, ABI or
 * activation logic. An assumed token ordering is never an address prediction.
 * Monetary math stays in BigInt; numbers below are bounded ticks, bytes and bps.
 */
export const ARC_CANDIDATE_INITIAL_SUPPLY = 1_000_000_000n * 10n ** 18n;
export const ARC_CANDIDATE_TICK_SPACING = 200;
export const ARC_CANDIDATE_MIN_TICK = -887272;
export const ARC_CANDIDATE_MAX_TICK = 887272;
export const ARC_CANDIDATE_MIN_USABLE_TICK = -887200;
export const ARC_CANDIDATE_MAX_USABLE_TICK = 887200;
export const ARC_CANDIDATE_MIN_SQRT_PRICE = 4295128739n;
export const ARC_CANDIDATE_MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n;
const Q96 = 1n << 96n;
const Q192 = 1n << 192n;
const USDC_SCALE = 1_000_000n;
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_INT128 = (1n << 127n) - 1n;
const DISPLAY_DECIMALS = 18;
const encoder = new TextEncoder();

export type ArcCandidateDraftInput = {
  name: string;
  symbol: string;
  initialFdvUsdc: string;
  milestoneFdvUsdc: string;
  openingUsdc: string;
  buyTaxPercent: string;
  sellTaxPercent: string;
  tokenIsCurrency0: boolean;
  description?: string;
  website?: string;
  imageUrl?: string;
};

export class ArcCandidateDraftError extends Error {
  readonly field: string;
  readonly code: string;

  constructor(field: string, code: string, message: string) {
    super(message);
    this.name = "ArcCandidateDraftError";
    this.field = field;
    this.code = code;
  }
}

type Rational = { numerator: bigint; denominator: bigint };
export type ArcCandidateRational = { numerator: string; denominator: string };
export type ArcCandidateFdvPreview = {
  requestedUsdc: string;
  exact: ArcCandidateRational;
  difference: ArcCandidateRational;
  differenceUsdc: string;
  differenceBps: string;
  rounding: "down" | "up";
  displayDecimals: number;
  actualDisplayTruncated: boolean;
  differenceDisplayTruncated: boolean;
};
export type ArcCandidateDraft = {
  name: string;
  symbol: string;
  tokenIsCurrency0: boolean;
  startTick: number;
  milestoneTick: number;
  actualInitialFdvUsdc: string;
  actualMilestoneFdvUsdc: string;
  buyTaxBps: number;
  sellTaxBps: number;
  openingQuoteRaw: string;
  metadata: { description: string; website: string; imageUrl: string };
  initialFdv: ArcCandidateFdvPreview;
  milestoneFdv: ArcCandidateFdvPreview;
  poolRange: {
    tickLower: number;
    tickUpper: number;
    startSqrtPriceX96: string;
    milestoneSqrtPriceX96: string;
    openingPriceLimitX96: string;
    liquidity: string;
  };
  warnings: string[];
  writeEnabled: false;
  orderingVerified: false;
};

function fail(field: string, code: string, message: string): never {
  throw new ArcCandidateDraftError(field, code, message);
}

function validUtf8(value: unknown, field: string): string {
  if (typeof value !== "string") fail(field, "INVALID_TYPE", `${field} must be text.`);
  // TextEncoder replaces lone surrogates. Refuse them rather than validating a
  // different string from the one that would be encoded in a transaction.
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail(field, "INVALID_UTF8", `${field} contains an unpaired Unicode surrogate.`);
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      fail(field, "INVALID_UTF8", `${field} contains an unpaired Unicode surrogate.`);
    }
  }
  return value;
}

function identityText(value: unknown, field: "name" | "symbol", maxBytes: number): string {
  if (typeof value !== "string" || value.length > maxBytes) fail(field, "INVALID_TEXT", `${field} must contain 1–${maxBytes} UTF-8 bytes.`);
  const text = validUtf8(value, field);
  const size = encoder.encode(text).length;
  if (size < 1 || size > maxBytes) fail(field, "INVALID_TEXT", `${field} must contain 1–${maxBytes} UTF-8 bytes.`);
  if (text.trim() !== text || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    fail(field, "INVALID_TEXT", `${field} must not contain surrounding whitespace, controls or bidirectional overrides.`);
  }
  if (field === "symbol" && /\s/u.test(text)) fail(field, "INVALID_TEXT", "symbol must not contain whitespace.");
  return text;
}

/** Strict decimal text: no coercion, exponents, separators, signs or rounding. */
export function parseArcCandidateUsdc(value: unknown, field = "amount", allowZero = true): bigint {
  if (typeof value !== "string" || value.length > 85 || !/^(0|[1-9][0-9]*)(?:\.[0-9]{1,6})?$/.test(value)) {
    fail(field, "INVALID_AMOUNT", `${field} must be a plain USDC amount with at most 6 decimals; no signs, separators or exponents.`);
  }
  const [whole, fraction = ""] = value.split(".");
  const raw = BigInt(whole) * USDC_SCALE + BigInt(fraction.padEnd(6, "0"));
  if (raw > MAX_UINT256 || (!allowZero && raw === 0n)) fail(field, "AMOUNT_OUT_OF_RANGE", `${field} must be ${allowZero ? "nonnegative" : "positive"} and fit uint256 base units.`);
  return raw;
}

export function parseArcCandidateTaxPercent(value: unknown, field = "taxPercent"): number {
  if (typeof value !== "string" || value.length > 5 || !/^(0|[1-9][0-9]*)(?:\.[0-9]{1,2})?$/.test(value)) {
    fail(field, "INVALID_TAX", `${field} must be a plain percentage from 0 to 10, with at most 2 decimals.`);
  }
  const [whole, fraction = ""] = value.split(".");
  const bps = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0"));
  if (bps > 1000n) fail(field, "INVALID_TAX", `${field} must not exceed 10%.`);
  return Number(bps); // Proven 0..1000, not a monetary conversion.
}

/** HTTPS URL text validation, reusable for optional social links. Never fetches. */
export function validateArcCandidateUrl(value: unknown, field = "website"): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || value.length > 2048) fail(field, "INVALID_URL", `${field} must be an HTTPS URL of at most 2,048 UTF-8 bytes.`);
  const text = validUtf8(value, field);
  if (encoder.encode(text).length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(text) || !/^https:\/\//i.test(text)) {
    fail(field, "INVALID_URL", `${field} must use https:// without whitespace, controls or backslashes.`);
  }
  let url: URL;
  try { url = new URL(text); } catch { fail(field, "INVALID_URL", `${field} is not a valid HTTPS URL.`); }
  const authority = text.slice(text.indexOf("//") + 2).split(/[/?#]/, 1)[0];
  const host = url.hostname.toLowerCase();
  if (url.protocol !== "https:" || url.username || url.password || authority.includes("@")) {
    fail(field, "INVALID_URL", `${field} must be HTTPS and contain no credentials.`);
  }
  if (encoder.encode(url.href).length > 2048) fail(field, "INVALID_URL", `${field} exceeds 2,048 bytes after URL encoding.`);
  // Reject obvious local/IP targets and ambiguous host syntax. This is not a DNS,
  // content or redirect safety proof; a future fetcher must validate those itself.
  if (host.length > 253 || !host.includes(".") || host.endsWith(".") || /^(?:[0-9]+\.){3}[0-9]+$/.test(host)
      || host.includes(":") || /(?:^|\.)(?:localhost|local|internal|test|invalid|example|onion)$/.test(host)
      || host.split(".").some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    fail(field, "INVALID_URL", `${field} must use a public DNS-style hostname, not a local address or IP literal.`);
  }
  return url.href;
}

function descriptionText(value: unknown): string {
  if (value === undefined || value === "") return "";
  if (typeof value !== "string" || value.length > 1120) fail("description", "INVALID_TEXT", "description must contain at most 280 Unicode characters.");
  const text = validUtf8(value, "description");
  if ([...text].length > 280 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(text)) {
    fail("description", "INVALID_TEXT", "description must contain at most 280 Unicode characters and no unsafe controls.");
  }
  return text;
}

// MIT-licensed Uniswap v4-core TickMath.getSqrtPriceAtTick constants and rounding.
// Source: contracts/lib/v4-core/src/libraries/TickMath.sol. Keep the final Q96 ceil;
// an ordinary logarithm or floating-point pow is not transaction-equivalent.
const TICK_FACTORS = [
  0xfffcb933bd6fad37aa2d162d1a594001n, 0xfff97272373d413259a46990580e213an,
  0xfff2e50f5f656932ef12357cf3c7fdccn, 0xffe5caca7e10e4e61c3624eaa0941cd0n,
  0xffcb9843d60f6159c9db58835c926644n, 0xff973b41fa98c081472e6896dfb254c0n,
  0xff2ea16466c96a3843ec78b326b52861n, 0xfe5dee046a99a2a811c461f1969c3053n,
  0xfcbe86c7900a88aedcffc83b479aa3a4n, 0xf987a7253ac413176f2b074cf7815e54n,
  0xf3392b0822b70005940c7a398e4b70f3n, 0xe7159475a2c29b7443b29c7fa6e889d9n,
  0xd097f3bdfd2022b8845ad8f792aa5825n, 0xa9f746462d870fdf8a65dc1f90e061e5n,
  0x70d869a156d2a1b890bb3df62baf32f7n, 0x31be135f97d08fd981231505542fcfa6n,
  0x9aa508b5b7a84e1c677de54f3e99bc9n, 0x5d6af8dedb81196699c329225ee604n,
  0x2216e584f5fa1ea926041bedfe98n, 0x48a170391f7dc42444e8fa2n,
] as const;

export function arcCandidateSqrtPriceAtTick(tick: number): bigint {
  if (!Number.isSafeInteger(tick) || tick < ARC_CANDIDATE_MIN_TICK || tick > ARC_CANDIDATE_MAX_TICK) {
    fail("tick", "INVALID_TICK", "Tick must be an integer between -887272 and 887272.");
  }
  const absolute = tick < 0 ? -tick : tick;
  let ratio = 1n << 128n;
  for (let bit = 0; bit < TICK_FACTORS.length; bit++) {
    if ((absolute & (1 << bit)) !== 0) ratio = (ratio * TICK_FACTORS[bit]) >> 128n;
  }
  if (tick > 0) ratio = MAX_UINT256 / ratio;
  return (ratio + (1n << 32n) - 1n) >> 32n;
}

function gcd(a: bigint, b: bigint): bigint {
  a = a < 0n ? -a : a;
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function rational(numerator: bigint, denominator: bigint): Rational {
  const divisor = gcd(numerator, denominator);
  return { numerator: numerator / divisor, denominator: denominator / divisor };
}

function serialized(value: Rational): ArcCandidateRational {
  return { numerator: value.numerator.toString(), denominator: value.denominator.toString() };
}

function decimal(value: Rational, places = DISPLAY_DECIMALS): { text: string; truncated: boolean } {
  const negative = value.numerator < 0n;
  const numerator = negative ? -value.numerator : value.numerator;
  const scale = 10n ** BigInt(places);
  const scaled = numerator * scale / value.denominator;
  const remainder = numerator * scale % value.denominator;
  if (scaled === 0n && numerator !== 0n) {
    return { text: `${negative ? "−" : ""}<0.${"0".repeat(places - 1)}1`, truncated: true };
  }
  const whole = scaled / scale;
  const tail = (scaled % scale).toString().padStart(places, "0").replace(/0+$/, "");
  return { text: `${negative ? "-" : ""}${whole}${tail ? `.${tail}` : ""}`, truncated: remainder !== 0n };
}

function fdvAt(tick: number, tokenIsCurrency0: boolean): Rational {
  const sqrt = arcCandidateSqrtPriceAtTick(tick);
  // Human FDV = raw quote/token price * nominal token supply / USDC scale.
  return tokenIsCurrency0
    ? rational(sqrt * sqrt * ARC_CANDIDATE_INITIAL_SUPPLY, Q192 * USDC_SCALE)
    : rational(Q192 * ARC_CANDIDATE_INITIAL_SUPPLY, sqrt * sqrt * USDC_SCALE);
}

function compareTarget(value: Rational, targetRaw: bigint): number {
  const difference = value.numerator * USDC_SCALE - targetRaw * value.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

function alignedTick(targetRaw: bigint, token0: boolean, roundUp: boolean, field: string): number {
  // Search in increasing FDV order, independently of currency ordering. The full
  // usable grid is searched; an out-of-range request is rejected, never clamped.
  const count = (ARC_CANDIDATE_MAX_USABLE_TICK - ARC_CANDIDATE_MIN_USABLE_TICK) / ARC_CANDIDATE_TICK_SPACING;
  const tickAt = (index: number) => token0
    ? ARC_CANDIDATE_MIN_USABLE_TICK + index * ARC_CANDIDATE_TICK_SPACING
    : ARC_CANDIDATE_MAX_USABLE_TICK - index * ARC_CANDIDATE_TICK_SPACING;
  if (compareTarget(fdvAt(tickAt(0), token0), targetRaw) > 0 || compareTarget(fdvAt(tickAt(count), token0), targetRaw) < 0) {
    fail(field, "FDV_OUT_OF_RANGE", `${field} is outside the candidate's usable price range; no clamped draft was produced.`);
  }
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high + 1) >>> 1;
    if (compareTarget(fdvAt(tickAt(middle), token0), targetRaw) <= 0) low = middle;
    else high = middle - 1;
  }
  if (roundUp && compareTarget(fdvAt(tickAt(low), token0), targetRaw) !== 0) low++;
  return tickAt(low);
}

function fdvPreview(targetRaw: bigint, tick: number, token0: boolean, rounding: "down" | "up") {
  const actual = fdvAt(tick, token0);
  const difference = rational(actual.numerator * USDC_SCALE - targetRaw * actual.denominator, actual.denominator * USDC_SCALE);
  const diffBps = rational(difference.numerator * USDC_SCALE * 10_000n, difference.denominator * targetRaw);
  const actualText = decimal(actual);
  const differenceText = decimal(difference);
  return {
    actualText: actualText.text,
    preview: {
      requestedUsdc: decimal(rational(targetRaw, USDC_SCALE)).text,
      exact: serialized(actual),
      difference: serialized(difference),
      differenceUsdc: differenceText.text,
      differenceBps: decimal(diffBps, 6).text,
      rounding,
      displayDecimals: DISPLAY_DECIMALS,
      actualDisplayTruncated: actualText.truncated,
      differenceDisplayTruncated: differenceText.truncated,
    } satisfies ArcCandidateFdvPreview,
  };
}

export function prepareArcCandidateDraft(input: ArcCandidateDraftInput): ArcCandidateDraft {
  if (!input || typeof input !== "object" || Array.isArray(input)) fail("draft", "INVALID_TYPE", "A draft object is required.");
  const name = identityText(input.name, "name", 64);
  const symbol = identityText(input.symbol, "symbol", 12);
  if (typeof input.tokenIsCurrency0 !== "boolean") fail("tokenIsCurrency0", "INVALID_ORDERING", "Select a token ordering explicitly; it must later be verified from the actual predicted address.");
  const token0 = input.tokenIsCurrency0;
  const initialRaw = parseArcCandidateUsdc(input.initialFdvUsdc, "initialFdvUsdc", false);
  const milestoneRaw = parseArcCandidateUsdc(input.milestoneFdvUsdc, "milestoneFdvUsdc", false);
  if (milestoneRaw <= initialRaw) fail("milestoneFdvUsdc", "INVALID_MILESTONE", "Milestone FDV must be greater than the requested initial FDV.");
  const opening = parseArcCandidateUsdc(input.openingUsdc, "openingUsdc");
  if (opening > MAX_INT128) fail("openingUsdc", "AMOUNT_OUT_OF_RANGE", "Opening buy exceeds the market's int128 base-unit limit.");
  const buyTaxBps = parseArcCandidateTaxPercent(input.buyTaxPercent, "buyTaxPercent");
  const sellTaxBps = parseArcCandidateTaxPercent(input.sellTaxPercent, "sellTaxPercent");
  const metadata = { description: descriptionText(input.description), website: validateArcCandidateUrl(input.website, "website"), imageUrl: validateArcCandidateUrl(input.imageUrl, "imageUrl") };
  const startTick = alignedTick(initialRaw, token0, false, "initialFdvUsdc");
  const milestoneTick = alignedTick(milestoneRaw, token0, true, "milestoneFdvUsdc");
  if (startTick <= ARC_CANDIDATE_MIN_USABLE_TICK || startTick >= ARC_CANDIDATE_MAX_USABLE_TICK) fail("initialFdvUsdc", "INVALID_RANGE", "Rounded initial price must lie strictly inside the usable tick range.");
  const tickLower = token0 ? startTick : ARC_CANDIDATE_MIN_USABLE_TICK;
  const tickUpper = token0 ? ARC_CANDIDATE_MAX_USABLE_TICK : startTick;
  if (milestoneTick <= tickLower || milestoneTick >= tickUpper || (token0 ? milestoneTick <= startTick : milestoneTick >= startTick)) {
    fail("milestoneFdvUsdc", "INVALID_MILESTONE", "Rounded milestone must lie strictly ahead of the initial price and inside the one-sided liquidity range.");
  }
  const start = arcCandidateSqrtPriceAtTick(startTick);
  const milestone = arcCandidateSqrtPriceAtTick(milestoneTick);
  const lower = arcCandidateSqrtPriceAtTick(tickLower);
  const upper = arcCandidateSqrtPriceAtTick(tickUpper);
  const openingLimit = token0 ? start * 2n : (start + 1n) / 2n;
  if (openingLimit <= lower || openingLimit >= upper) fail("initialFdvUsdc", "INVALID_OPENING_RANGE", "Rounded initial price leaves insufficient room for the 4× opening-price ceiling.");
  // Same operation ordering and floor divisions as canonical LiquidityAmounts.
  const liquidity = token0
    ? ARC_CANDIDATE_INITIAL_SUPPLY * ((lower * upper) / Q96) / (upper - lower)
    : ARC_CANDIDATE_INITIAL_SUPPLY * Q96 / (upper - lower);
  if (liquidity === 0n || liquidity > MAX_INT128) fail("initialFdvUsdc", "INVALID_LIQUIDITY", "This initial price cannot seed the nominal supply within the market's positive int128 liquidity limit.");
  const initial = fdvPreview(initialRaw, startTick, token0, "down");
  const target = fdvPreview(milestoneRaw, milestoneTick, token0, "up");
  const warnings = [
    "Draft only: token ordering and address predictions require a verified deployed factory. No transaction is prepared.",
    "FDV uses the nominal one-billion-token supply before seed rounding dust is burned; it is not withdrawable liquidity.",
  ];
  if (initial.preview.difference.numerator !== "0") warnings.push(`Initial FDV rounds down: ${initial.preview.differenceUsdc} USDC (${initial.preview.differenceBps} bps).`);
  if (target.preview.difference.numerator !== "0") warnings.push(`Milestone FDV rounds up: +${target.preview.differenceUsdc} USDC (+${target.preview.differenceBps} bps).`);
  if (opening > 0n) warnings.push("The opening buy still needs a fresh quote, nonzero minimum net tokens, gas reserve and final transaction review; partial fills can be refunded.");
  return {
    name, symbol, tokenIsCurrency0: token0, startTick, milestoneTick,
    actualInitialFdvUsdc: initial.actualText, actualMilestoneFdvUsdc: target.actualText,
    buyTaxBps, sellTaxBps, openingQuoteRaw: opening.toString(), metadata,
    initialFdv: initial.preview, milestoneFdv: target.preview,
    poolRange: { tickLower, tickUpper, startSqrtPriceX96: start.toString(), milestoneSqrtPriceX96: milestone.toString(), openingPriceLimitX96: openingLimit.toString(), liquidity: liquidity.toString() },
    warnings, writeEnabled: false, orderingVerified: false,
  };
}
