// The UniPad NEAR pad (contracts/near/pad_launch) for the web: the factory's and each market's
// JSON views, typed; a BigInt port of the contract's integer curve math (common/src/math.rs and
// the market's compute_buy / compute_sell, rounding in the same direction at every step); the
// metadata and launch-rule checks of common/src/validate.rs (on UTF-8 BYTES, so look-alike
// Unicode is refused before a wallet opens); slippage, price and market-cap helpers; and the
// function-call transactions the wallet signs. Pure apart from the RPC reads.
import type { NearConfig } from "@/lib/chains";
import { nearView } from "./rpc";

// ── Constants (common/src/lib.rs) ────────────────────────────────────────────────────────────

export const ONE_NEAR = 10n ** 24n;
export const DECIMALS = 6;
export const NATIVE_DECIMALS = 24;
export const TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const CURVE_SUPPLY = 793_100_000_000_000n;
export const POOL_SUPPLY = 206_900_000_000_000n;
export const VIRTUAL_TOKEN = 1_073_000_000_000_000n;
export const BPS = 10_000n;
/** Whole trade-fee ceiling of markets created before the on-chain platform fee (2026-10-16). */
export const MAX_FEE_BPS = 100;
/** Per-launch platform fee ceiling (6%) and creator fee ceiling (1%) since 2026-10-16. */
export const MAX_PLATFORM_FEE_BPS = 600;
export const MAX_CREATOR_FEE_BPS = 100;
/** Markets since 2026-10-17: the platform's share of creator fees, kept at payout (cap 50%), and
 *  the app fee a trade call may carry (`app_fee_bps`, cap 1%, accrued to the market's treasury in
 *  the trade's own receipt). */
export const MAX_PLATFORM_SHARE_BPS = 5_000;
/** Markets since the 1% platform allocation (2026-10-17): this part of the TOTAL supply is taken for
 *  the treasury at creation, before the curve and the pool, which shrink pro rata (cap 1%), and the
 *  market HOLDS it until graduation completes (not transferable, not sellable), then releases it. */
export const MAX_PLATFORM_ALLOC_BPS = 100;
export const MAX_APP_FEE_BPS = 100;
export const ABS_MIN_VIRTUAL_NEAR = ONE_NEAR / 10n;
export const MAX_VIRTUAL_NEAR = 10_000_000n * ONE_NEAR;
export const MAX_ANTI_SNIPE_BPS = 3_000;
export const MAX_ANTI_SNIPE_DURATION_MS = 3_600_000;
export const MAX_RULE_WINDOW_MS = 86_400_000;
export const MAX_ALLOWLIST_LEN = 500;
export const MIN_MAX_BUY_BPS = 10;
export const MAX_SYMBOL_LEN = 10;
export const MAX_NAME_LEN = 32;
export const MAX_DESCRIPTION_LEN = 1_000;
export const MAX_URL_LEN = 512;
/** NEP-145 deposit of one holder; an unregistered buyer pays it out of the attachment. */
export const HOLDER_STORAGE_DEPOSIT = 2_500_000_000_000_000_000_000n;
export const RESERVED_SYMBOLS = ["NEAR", "WNEAR", "USDC", "USDT", "STNEAR", "LINEAR"] as const;

export const TGAS = 1_000_000_000_000n;
/** The transaction maximum: create_token, buy (graduation may run inside it), continue_graduation. */
export const GAS_MAX = 300n * TGAS;
export const GAS_SELL = 100n * TGAS;
export const GAS_CLAIM = 100n * TGAS;
export const GAS_SMALL = 50n * TGAS;
export const ONE_YOCTO = 1n;

const U128_MAX = (1n << 128n) - 1n;

// ── Integer math (common/src/math.rs), BigInt ────────────────────────────────────────────────

function toU128(v: bigint): bigint {
  if (v < 0n || v > U128_MAX) throw new Error("math: overflow");
  return v;
}

export function ceilDiv(a: bigint, b: bigint): bigint {
  if (b === 0n) throw new Error("math: divide by zero");
  return a === 0n ? 0n : (a - 1n) / b + 1n;
}

/** floor(a * b / c). */
export function mulDiv(a: bigint, b: bigint, c: bigint): bigint {
  if (c <= 0n) throw new Error("math: divide by zero");
  return toU128((a * b) / c);
}

/** Fee on `amount` at `bps`, rounded UP (a nonzero rate never charges zero on a nonzero amount). */
export function feeOn(amount: bigint, bps: number | bigint): bigint {
  const r = BigInt(bps);
  if (r < 0n || r >= BPS) throw new Error("math: fee rate");
  return toU128(ceilDiv(amount * r, BPS));
}

/** Smallest gross whose `gross - feeOn(gross, bps)` is at least `net`. */
export function grossForNet(net: bigint, bps: number | bigint): bigint {
  const r = BigInt(bps);
  if (r < 0n || r >= BPS) throw new Error("math: fee rate");
  return toU128(ceilDiv(net * BPS, BPS - r));
}

/** Constant product: `[amountOut, newReserveIn, newReserveOut]`, new_out = ceil(k / new_in). */
export function swapOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint): [bigint, bigint, bigint] {
  if (reserveIn <= 0n || reserveOut <= 0n) throw new Error("math: empty reserve");
  const newIn = toU128(reserveIn + amountIn);
  const newOut = toU128(ceilDiv(reserveIn * reserveOut, newIn));
  return [reserveOut - newOut, newIn, newOut];
}

/** Smallest input taking exactly `amountOut` (< reserveOut): `[amountIn, newReserveIn]`. */
export function inputForOutput(reserveIn: bigint, reserveOut: bigint, amountOut: bigint): [bigint, bigint] {
  if (reserveIn <= 0n || reserveOut <= 0n) throw new Error("math: empty reserve");
  if (amountOut >= reserveOut) throw new Error("math: output too large");
  const newIn = toU128(ceilDiv(reserveIn * reserveOut, reserveOut - amountOut));
  return [newIn - reserveIn, newIn];
}

/** `start` decayed linearly to 0 over `duration`, rounded up (0 from elapsed >= duration on). */
export function linearDecay(start: number, elapsed: number, duration: number): number {
  if (elapsed >= duration) return 0;
  return Number(ceilDiv(BigInt(start) * BigInt(duration - elapsed), BigInt(duration)));
}

/** NEAR the curve raises when it sells out from `virtualNear` (before fees). */
/** The market's supply_split (common/src/lib.rs): platform allocation, curve supply, pool
 *  allocation and virtual tokens for an allocation of `allocBps` (0 = markets before it). */
export function supplySplit(allocBps = 0): { alloc: bigint; curve: bigint; pool: bigint; virtualToken: bigint } {
  const a = BigInt(Math.max(0, Math.min(MAX_PLATFORM_ALLOC_BPS, Math.trunc(allocBps))));
  const keep = BPS - a;
  const alloc = (TOTAL_SUPPLY * a) / BPS;
  const curve = (CURVE_SUPPLY * keep) / BPS;
  return { alloc, curve, pool: TOTAL_SUPPLY - alloc - curve, virtualToken: (VIRTUAL_TOKEN * keep) / BPS };
}

/** NEAR (before fees) that buys the whole curve; `allocBps` = the market's platform allocation. */
export function curveRaise(virtualNear: bigint, allocBps = 0): bigint {
  const s = supplySplit(allocBps);
  return inputForOutput(virtualNear, s.virtualToken, s.curve)[0];
}

/** The platform allocation line for create and token pages. `released`: the market already
 *  graduated and handed it over (token page); undefined on the create page. */
export function allocDisclosure(bps: number, released?: boolean): string {
  const s = supplySplit(bps);
  const amt = (Number(s.alloc) / 1e6).toLocaleString("en-US");
  return released
    ? `${pctText(bps)} of the total supply (${amt} tokens) was set aside for the platform at launch and released to it at graduation; it now holds it like any holder (no fee exemptions).`
    : `${pctText(bps)} of the total supply (${amt} tokens) is set aside for the platform at launch, before the curve. The token contract itself holds it until graduation (it cannot be transferred or sold before), then releases it to the platform, which holds it like any holder (no fee exemptions).`;
}

export interface CurveReserves {
  vN: bigint;
  vT: bigint;
  /** Curve tokens left for sale. */
  realT: bigint;
  /** NEAR raised on the curve. */
  realN: bigint;
}

export interface BuyResult {
  tokensOut: bigint;
  nearIn: bigint;
  fee: bigint;
  premium: bigint;
  refund: bigint;
  newVN: bigint;
  newVT: bigint;
  graduates: boolean;
}

/** The market's compute_buy: fee from the payment, premium from what the fee leaves, the rest
 *  buys; a buy past the curve's end buys exactly what is left and refunds the rest. */
export function computeBuy(s: CurveReserves, feeBps: number, payment: bigint, premiumBps: number): BuyResult {
  const fee = feeOn(payment, feeBps);
  const premium = feeOn(payment - fee, premiumBps);
  const nearIn = payment - fee - premium;
  const [tokensOut, newN, newT] = swapOut(s.vN, s.vT, nearIn);
  const left = s.realT;
  if (tokensOut >= left) {
    const [need, needN] = inputForOutput(s.vN, s.vT, left);
    const afterFee = grossForNet(need, premiumBps);
    const gross = grossForNet(afterFee, feeBps);
    if (!(need <= nearIn && gross <= payment)) throw new Error("internal: sell-out quote");
    return {
      tokensOut: left, nearIn: need, fee: gross - afterFee, premium: afterFee - need, refund: payment - gross,
      newVN: needN, newVT: s.vT - left, graduates: true,
    };
  }
  return { tokensOut, nearIn, fee, premium, refund: 0n, newVN: newN, newVT: newT, graduates: false };
}

export interface SellResult {
  nearOut: bigint;
  gross: bigint;
  fee: bigint;
  newVN: bigint;
  newVT: bigint;
}

/** The market's compute_sell; `null` where the contract refuses (more NEAR than the curve holds). */
export function computeSell(s: CurveReserves, feeBps: number, amount: bigint): SellResult | null {
  const [gross, newT, newN] = swapOut(s.vT, s.vN, amount);
  if (gross > s.realN) return null;
  const fee = feeOn(gross, feeBps);
  return { nearOut: gross - fee, gross, fee, newVN: newN, newVT: newT };
}

/** The market's buy_with_app_fee (since 2026-10-17): `appBps` of the payment first, the curve
 *  fees on the rest; on a sell-out only the NEAR actually spent pays it (the rest is refunded). */
export function computeBuyWithAppFee(s: CurveReserves, feeBps: number, payment: bigint, premiumBps: number, appBps = 0): BuyResult & { appFee: bigint } {
  const app0 = feeOn(payment, appBps);
  const q = computeBuy(s, feeBps, payment - app0, premiumBps);
  if (q.refund === 0n) return { ...q, appFee: app0 };
  const appFee = feeOn(payment - app0 - q.refund, appBps);
  return { ...q, refund: q.refund + (app0 - appFee), appFee };
}

/** The market's quote_buy view, locally: an unregistered buyer pays the registration first;
 *  `appBps` is the app fee the buy carries (0 = none, as on markets before 2026-10-17). */
export function quoteBuyLocal(s: CurveReserves, feeBps: number, deposit: bigint, registered: boolean, premiumBps: number, appBps = 0) {
  let pay = deposit;
  let storageFee = 0n;
  if (!registered) {
    if (pay <= HOLDER_STORAGE_DEPOSIT) return null;
    pay -= HOLDER_STORAGE_DEPOSIT;
    storageFee = HOLDER_STORAGE_DEPOSIT;
  }
  return { ...computeBuyWithAppFee(s, feeBps, pay, premiumBps, appBps), storageFee };
}

/** The opening buy's tokens on a fresh curve (the creator pays no premium; registration is in the
 *  creation deposit). `appBps`: the app fee the opening buy carries (`dev_app_fee_bps`). */
export function devBuyTokens(virtualNear: bigint, feeBps: number, devBuy: bigint, appBps = 0, allocBps = 0): bigint {
  if (devBuy <= 0n) return 0n;
  const s = supplySplit(allocBps);
  return computeBuyWithAppFee({ vN: virtualNear, vT: s.virtualToken, realT: s.curve, realN: 0n }, feeBps, devBuy, 0, appBps).tokensOut;
}

/** A curve sell's proceeds after the app fee (`appBps` of `nearOut`, rounded up, as the market). */
export function sellAfterAppFee(nearOut: bigint, appBps = 0): { appFee: bigint; net: bigint } {
  const appFee = feeOn(nearOut, appBps);
  return { appFee, net: nearOut - appFee };
}

/** `amount` minus `bps` of it, rounded down (a minimum out). */
export function withSlippage(amount: bigint, bps: number): bigint {
  const b = BigInt(Math.max(0, Math.min(10_000, Math.round(bps))));
  return (amount * (BPS - b)) / BPS;
}

// ── On-chain fees (2026-10-16): platform + creator, on the curve AND as a token levy ─────────

export interface NearFees {
  /** Platform fee on every trade, bps (lower-only after launch on markets with `onAnyApp`). */
  platformBps: number;
  /** Creator fee on every trade, bps. */
  creatorBps: number;
  totalBps: number;
  /** True for markets since 2026-10-16: the same rates are charged by the token itself on every
   *  move into or out of a venue (Ref, aggregators, intents), i.e. on any app. Older markets
   *  charge on their curve only. */
  onAnyApp: boolean;
}

/** The fees of a market (market_info) or of new launches (factory config), old or new layout. */
export function nearFees(v: { fee_bps: number; creator_share_bps?: number; platform_fee_bps?: number; creator_fee_bps?: number; levy_on_venues?: boolean }): NearFees {
  if (typeof v.platform_fee_bps === "number" && typeof v.creator_fee_bps === "number") {
    return { platformBps: v.platform_fee_bps, creatorBps: v.creator_fee_bps, totalBps: v.platform_fee_bps + v.creator_fee_bps, onAnyApp: v.levy_on_venues !== false };
  }
  // Before 2026-10-16: one trade fee split by the creator's share (rounded down to the creator).
  const creatorBps = Math.floor((v.fee_bps * (v.creator_share_bps ?? 0)) / 10_000);
  return { platformBps: v.fee_bps - creatorBps, creatorBps, totalBps: v.fee_bps, onAnyApp: false };
}

/** The token levy on a levied transfer of `amount` (rounded up, as the contract). */
export function levyOn(amount: bigint, totalBps: number): bigint {
  return feeOn(amount, totalBps);
}

const pctText = (bps: number) => `${(bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** The disclosure line for create and token pages. */
export function feeDisclosure(f: NearFees): string {
  return f.onAnyApp
    ? `Every trade of this token pays ${pctText(f.platformBps)} to the platform and ${pctText(f.creatorBps)} to the creator, on any app: on the curve, and after graduation on every move of the token into or out of Ref Finance or any other DEX, aggregator or intents contract (charged by the token contract itself, in tokens). Wallet-to-wallet transfers are free. The platform fee can only go down.`
    : `Every curve trade of this token pays ${pctText(f.platformBps)} to the platform and ${pctText(f.creatorBps)} to the creator. This token launched before the on-chain fee on every app: trades on Ref Finance pay Ref's pool fee only.`;
}

/** Sell on Ref with a levied token: Ref swaps `amount - levy` (and, since 2026-10-17, less the app
 *  fee `appBps` the token takes first inside the same ft_transfer_call). Returns the levy, the app
 *  fee (tokens), the amount Ref swaps and the minimum out for the swap msg (Ref's quote for the net
 *  amount, less slippage). */
export function refSellMin(amount: bigint, totalBps: number, refQuoteForNet: bigint, slipBps: number, appBps = 0) {
  const appFee = feeOn(amount, appBps);
  const levy = levyOn(amount - appFee, totalBps);
  return { levy, appFee, net: amount - appFee - levy, minOut: withSlippage(refQuoteForNet, slipBps) };
}

/** Disclosure of the platform's share of creator fees (markets/factories since 2026-10-17). */
export function shareDisclosure(bps: number): string {
  return `The platform keeps ${pctText(bps)} of creator fees (owner-adjustable up to ${pctText(MAX_PLATFORM_SHARE_BPS)}); the creator, or the community it was handed to, gets the rest.`;
}

/** The platform share of a payout of `gross` (rounded down, as the market) and what is paid. */
export function shareSplit(gross: bigint, bps: number): { share: bigint; net: bigint } {
  const share = mulDiv(gross, BigInt(Math.max(0, Math.min(MAX_PLATFORM_SHARE_BPS, Math.trunc(bps)))), BPS);
  return { share, net: gross - share };
}

/** Buy on Ref with a levied token: Ref checks its min against its own output (before the levy);
 *  the buyer receives `out - levy`. */
export function refBuyMin(refQuoteOut: bigint, totalBps: number, slipBps: number) {
  const minOut = withSlippage(refQuoteOut, slipBps);
  return { minOut, received: refQuoteOut - levyOn(refQuoteOut, totalBps), minReceived: minOut - levyOn(minOut, totalBps) };
}

/** NEAR per whole token from the reserves (display only). */
export function priceNear(vN: bigint | string, vT: bigint | string): number {
  const t = BigInt(vT);
  if (t === 0n) return 0;
  // (vN / 1e24) / (vT / 1e6) = vN / vT / 1e18; scaled to keep 18 significant digits.
  return Number((BigInt(vN) * 10n ** 18n) / t) / 1e36;
}

/** Market cap in NEAR (display only). */
export function mcapNear(vN: bigint | string, vT: bigint | string, totalSupply: bigint | string): number {
  return priceNear(vN, vT) * (Number(BigInt(totalSupply)) / 1e6);
}

// ── Units ────────────────────────────────────────────────────────────────────────────────────

/** Exact decimal string, no grouping (for inputs: a sell-all fills the exact balance). */
export function toPlain(v: bigint, decimals: number): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  const frac = (a % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** Display: grouped, truncated (never rounded up) to `maxFrac` digits. */
export function formatUnits(v: bigint, decimals: number, maxFrac = 4): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = (a / base).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (a % base).toString().padStart(decimals, "0").slice(0, Math.max(0, maxFrac)).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? `.${frac}` : ""}`;
}

/** "1.5" -> base units; null for anything that is not a plain non-negative decimal with at most
 *  `decimals` fraction digits. */
export function parseUnits(s: string, decimals: number): bigint | null {
  const t = s.trim();
  if (!/^(\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  if (f.length > decimals) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

export const formatNear = (v: bigint, maxFrac = 4) => formatUnits(v, NATIVE_DECIMALS, maxFrac);

// ── Validation (common/src/validate.rs), on UTF-8 bytes ──────────────────────────────────────

const utf8 = (s: string) => new TextEncoder().encode(s);
const isAlnum = (c: number) => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** 1-10 of [A-Za-z0-9], not a reserved symbol (case-insensitive). */
export function validSymbol(s: string): boolean {
  const b = utf8(s);
  if (b.length === 0 || b.length > MAX_SYMBOL_LEN || !b.every(isAlnum)) return false;
  return !(RESERVED_SYMBOLS as readonly string[]).includes(s.toUpperCase());
}

/** 1-32 bytes of printable ASCII, no leading, trailing or double space. */
export function validName(s: string): boolean {
  const b = utf8(s);
  const n = b.length;
  if (n === 0 || n > MAX_NAME_LEN || b[0] === 0x20 || b[n - 1] === 0x20) return false;
  for (let i = 0; i < n; i++) {
    if (b[i] < 0x20 || b[i] > 0x7e) return false;
    if (b[i] === 0x20 && i > 0 && b[i - 1] === 0x20) return false;
  }
  return true;
}

/** Up to 1000 bytes of printable ASCII or newline. */
export function validDescription(s: string): boolean {
  const b = utf8(s);
  return b.length <= MAX_DESCRIPTION_LEN && b.every((c) => (c >= 0x20 && c <= 0x7e) || c === 0x0a);
}

const URL_BAD = new Set([..."@\\\"'<>^`{|}"].map((c) => c.charCodeAt(0)));

/** 1-512 bytes: https://, ipfs:// or ar:// plus at least one byte, printable ASCII without
 *  `@ \ " ' < > ^ \` { | }`. */
export function validUrl(s: string): boolean {
  const b = utf8(s);
  if (b.length === 0 || b.length > MAX_URL_LEN || !b.every((c) => c >= 0x21 && c <= 0x7e && !URL_BAD.has(c))) return false;
  return ["https://", "ipfs://", "ar://"].some((p) => b.length > p.length && s.startsWith(p));
}

export interface NearTokenMeta {
  name: string;
  symbol: string;
  description: string;
  icon?: string | null;
  reference?: string | null;
}

/** The contract's own refusal text, or null when it would accept the metadata. */
export function metadataProblem(m: NearTokenMeta): string | null {
  if (!validSymbol(m.symbol)) return "bad symbol: 1-10 of [A-Za-z0-9], not a reserved symbol";
  if (!validName(m.name)) return "bad name: 1-32 printable ASCII, no leading/trailing/double space";
  if (!validDescription(m.description)) return "bad description: up to 1000 bytes of printable ASCII or newline";
  if (m.icon != null && !validUrl(m.icon)) return "bad icon: https://, ipfs:// or ar:// URL of printable ASCII";
  if (m.reference != null && !validUrl(m.reference)) return "bad reference: https://, ipfs:// or ar:// URL of printable ASCII";
  return null;
}

/** A valid NEAR account id (2-64 chars of lowercase a-z, 0-9 and `-_.` separators). */
export function isAccountId(s: string): boolean {
  return s.length >= 2 && s.length <= 64 && /^(([a-z\d]+[-_])*[a-z\d]+\.)*([a-z\d]+[-_])*[a-z\d]+$/.test(s);
}

export interface NearLaunchRules {
  anti_snipe_bps: number;
  anti_snipe_duration_ms: number;
  allowlist: string[];
  allowlist_duration_ms: number;
  max_buy_bps: number;
  max_buy_duration_ms: number;
}

export const rulesEmpty = (r: NearLaunchRules) =>
  r.anti_snipe_bps === 0 && r.anti_snipe_duration_ms === 0 && r.allowlist.length === 0 && r.allowlist_duration_ms === 0
  && r.max_buy_bps === 0 && r.max_buy_duration_ms === 0;

const isUint = (n: number) => Number.isSafeInteger(n) && n >= 0;

/** validate::rules: each rule off (all 0) or complete and within bounds. */
export function rulesProblem(r: NearLaunchRules): string | null {
  for (const n of [r.anti_snipe_bps, r.anti_snipe_duration_ms, r.allowlist_duration_ms, r.max_buy_bps, r.max_buy_duration_ms]) {
    if (!isUint(n)) return "rules must be whole, non-negative numbers";
  }
  const snipeOk = (r.anti_snipe_bps === 0 && r.anti_snipe_duration_ms === 0)
    || (r.anti_snipe_bps > 0 && r.anti_snipe_bps <= MAX_ANTI_SNIPE_BPS && r.anti_snipe_duration_ms > 0 && r.anti_snipe_duration_ms <= MAX_ANTI_SNIPE_DURATION_MS);
  if (!snipeOk) return "bad anti-snipe rule: <= 30% over 1 ms - 1 h, or both 0";
  const n = r.allowlist.length;
  const allowOk = (r.allowlist_duration_ms === 0 && n === 0)
    || (r.allowlist_duration_ms > 0 && r.allowlist_duration_ms <= MAX_RULE_WINDOW_MS && n > 0 && n <= MAX_ALLOWLIST_LEN);
  if (!allowOk) return "bad allowlist rule: 1-500 accounts for 1 ms - 1 day, or empty and 0";
  const bad = r.allowlist.find((a) => !isAccountId(a));
  if (bad !== undefined) return `bad allowlist rule: "${bad.slice(0, 70)}" is not a NEAR account`;
  if (new Set(r.allowlist).size !== n) return "bad allowlist rule: duplicate account";
  const maxOk = (r.max_buy_bps === 0 && r.max_buy_duration_ms === 0)
    || (r.max_buy_duration_ms > 0 && r.max_buy_duration_ms <= MAX_RULE_WINDOW_MS && r.max_buy_bps >= MIN_MAX_BUY_BPS && r.max_buy_bps <= 10_000);
  if (!maxOk) return "bad max-buy rule: 0.1%-100% for 1 ms - 1 day, or both 0";
  return null;
}

/** The token account the factory will try first (`<lowercase symbol>.<factory>`). */
export const expectedTokenAccount = (symbol: string, factory: string) => `${symbol.toLowerCase()}.${factory}`;

// ── View types (JSON as the contract returns it: U128 = decimal string) ────────────────────────

export type U128 = string;

export interface NearFactoryConfig {
  owner: string;
  pending_owner: string | null;
  treasury: string;
  /** Whole trade fee of new launches (platform + creator on factories since 2026-10-16). */
  fee_bps: number;
  /** Older factories only (the creator's share of fee_bps, in bps of the fee). */
  creator_share_bps?: number;
  /** Factories since 2026-10-16: per-launch platform fee (<= 6%, lower-only) and creator fee. */
  platform_fee_bps?: number;
  creator_fee_bps?: number;
  max_platform_fee_bps?: number;
  graduation_fee_bps: number;
  create_fee: U128;
  default_virtual_near: U128;
  min_virtual_near: U128;
  max_virtual_near: U128;
  ref_exchange: string;
  wnear: string;
  token_code: unknown;
  code_ready: boolean;
  paused: boolean;
  market_count: number;
  treasury_due: U128;
  refunds_due: U128;
  /** Factories since 2026-10-17: the platform's share of creator fees (all markets, at payout),
   *  its version, and the app-fee bounds (the fee itself is a per-call argument). */
  platform_share_bps?: number;
  max_platform_share_bps?: number;
  share_version?: number;
  max_app_fee_bps?: number;
  default_app_fee_bps?: number;
  /** Factories since 2026-10-17: platform allocation of future launches (bps of total supply). */
  platform_alloc_bps?: number;
  max_platform_alloc_bps?: number;
}

export type NearMarketStatus = "Pending" | "Live" | "Failed";

export interface NearMarketEntry {
  index: number;
  token: string;
  creator: string;
  name: string;
  symbol: string;
  icon: string | null;
  virtual_near: U128;
  created_ms: string;
  status: NearMarketStatus;
}

export interface NearCreationCost {
  create_fee: U128;
  registry_storage: U128;
  market_deposit: U128;
  dev_buy: U128;
  total: U128;
}

export interface NearRulesState {
  start_ms: number;
  anti_snipe_bps: number;
  anti_snipe_duration_ms: number;
  allowlist_until_ms: number;
  allowlist_len: number;
  max_buy_bps: number;
  max_buy_until_ms: number;
}

export interface NearMarketInfo {
  token: string;
  factory: string;
  index: number;
  creator: string;
  created_ms: string;
  meta: NearTokenMeta;
  decimals: number;
  treasury: string;
  /** The whole trade fee (platform + creator). */
  fee_bps: number;
  /** The creator's share of fee_bps, in bps of the fee. */
  creator_share_bps: number;
  /** Markets since 2026-10-16: the on-chain platform fee (lower-only) and creator fee, charged on
   *  curve trades AND as a token levy on every move into or out of a venue (Ref...). */
  platform_fee_bps?: number;
  creator_fee_bps?: number;
  max_platform_fee_bps?: number;
  levy_on_venues?: boolean;
  graduation_fee_bps: number;
  virtual_near: U128;
  virtual_token: U128;
  curve_supply: U128;
  pool_supply: U128;
  total_supply_at_launch: U128;
  ref_exchange: string;
  wnear: string;
  ref_pool_fee_bps: number;
  rules: NearRulesState | null;
  holder_storage_deposit: U128;
  /** Markets since 2026-10-17: the platform's share of creator fees (kept at payout, <= 50%),
   *  and the per-call app fee bounds and its fixed recipient (the treasury). */
  platform_share_bps?: number;
  max_platform_share_bps?: number;
  share_version?: number;
  max_app_fee_bps?: number;
  default_app_fee_bps?: number;
  app_fee_recipient?: string;
  /** Markets since 2026-10-17: the platform allocation sent to the treasury at creation
   *  (curve_supply / pool_supply / virtual_token are already net of it). */
  platform_alloc_bps?: number;
  platform_alloc?: U128;
  platform_alloc_recipient?: string;
}

/** platform_allocation (markets since 2026-10-17). */
export interface NearPlatformAllocation {
  bps: number;
  max_bps: number;
  amount: U128;
  recipient: string;
  total_supply: U128;
  /** Still held by the market (until graduation completes). */
  held: U128;
  released: boolean;
}

export type NearPhase = "Curve" | "Graduating" | "Graduated";

export interface NearGrad {
  step: "Settle" | "Wrap" | "Pool" | "Deposit" | "AddLiquidity" | "Done";
  in_flight: boolean;
  attempt: number;
  failures: number;
  started_ms: number;
  pool_near: U128;
  pool_tokens: U128;
  burned: U128;
  fee: U128;
  pool_id: number | null;
  token_in_ref: U128;
  wnear_in_ref: U128;
  token_in_transit: U128;
  wnear_in_transit: U128;
  lp_shares: U128;
}

export interface NearMarketState {
  phase: NearPhase;
  v_n: U128;
  v_t: U128;
  real_n: U128;
  real_t: U128;
  pool_reserve: U128;
  circulating: U128;
  total_supply: U128;
  burned: U128;
  creator_fees: U128;
  treasury_fees: U128;
  /** Fee-levy tokens owed to the treasury / creator receiver / in flight (markets since 2026-10-16). */
  levy_platform?: U128;
  levy_creator?: U128;
  levy_in_flight?: U128;
  wnear_held: U128;
  wnear_unwrapping: U128;
  grad_budget: U128;
  /** Markets since 2026-10-17: the platform allocation still held until graduation. */
  platform_alloc_held?: U128;
  /** Markets since 2026-10-17: NEAR owed to the receiver with the share applied (or exempt);
   *  totals of app fees (NEAR, tokens) and of the platform share kept (NEAR, tokens). */
  creator_settled?: U128;
  app_fees?: U128;
  app_fee_tokens?: U128;
  share_taken?: U128;
  share_taken_tokens?: U128;
  trade_count: string;
  volume_near: U128;
  holder_count: number;
  progress_bps: number;
  grad: NearGrad | null;
}

export interface NearBuyQuote {
  tokens_out: U128;
  near_in: U128;
  fee: U128;
  premium: U128;
  refund: U128;
  storage_fee: U128;
  /** Markets since 2026-10-17 (the app fee of the quoted call; `refund` includes its unused part). */
  app_fee?: U128;
  graduates: boolean;
}

export interface NearSellQuote {
  /** What the seller receives (after the app fee on markets since 2026-10-17). */
  near_out: U128;
  gross: U128;
  fee: U128;
  app_fee?: U128;
}

export interface NearBuyTerms {
  premium_bps: number;
  allowed: boolean;
  max_tokens_per_block: U128 | null;
}

export interface NearTradeRec {
  seq: number;
  ts_ms: number;
  trader: string;
  is_buy: boolean;
  near: U128;
  tokens: U128;
  fee: U128;
  v_n: U128;
  v_t: U128;
}

export interface NearHolder {
  account_id: string;
  balance: U128;
}

export const reservesOf = (s: NearMarketState): CurveReserves => ({
  vN: BigInt(s.v_n), vT: BigInt(s.v_t), realT: BigInt(s.real_t), realN: BigInt(s.real_n),
});

// ── Reads ────────────────────────────────────────────────────────────────────────────────────

type Target = Pick<NearConfig, "rpcUrls">;
type FactoryTarget = Pick<NearConfig, "rpcUrls" | "factory">;

export const readFactoryConfig = (c: FactoryTarget) => nearView<NearFactoryConfig>(c.rpcUrls, c.factory, "config");
export const readMarketCount = (c: FactoryTarget) => nearView<number>(c.rpcUrls, c.factory, "market_count");
export const readMarkets = (c: FactoryTarget, offset = 0, limit = 50, newestFirst = true) =>
  nearView<NearMarketEntry[]>(c.rpcUrls, c.factory, "markets", { offset, limit: Math.min(100, limit), newest_first: newestFirst });
export const readMarketOf = (c: FactoryTarget, token: string) => nearView<NearMarketEntry | null>(c.rpcUrls, c.factory, "market_of", { token });
export const readRefundOf = (c: FactoryTarget, accountId: string) => nearView<U128>(c.rpcUrls, c.factory, "refund_of", { account_id: accountId });
export const readCreationCost = (c: FactoryTarget, meta: NearTokenMeta, allowlistLen: number, devBuy: bigint) =>
  nearView<NearCreationCost>(c.rpcUrls, c.factory, "creation_cost", { meta, allowlist_len: allowlistLen, dev_buy: devBuy.toString() });

export const readMarketInfo = (c: Target, token: string) => nearView<NearMarketInfo>(c.rpcUrls, token, "market_info");
export const readMarketState = (c: Target, token: string) => nearView<NearMarketState>(c.rpcUrls, token, "market_state");
/** `appFeeBps` > 0 only for a market that takes the app fee atomically (lib/near/appFee.ts
 *  atomicAppFeeBps); the quote then includes it, exactly as the buy will charge it. */
export const readQuoteBuy = (c: Target, token: string, deposit: bigint, buyer: string | null, appFeeBps = 0) =>
  nearView<NearBuyQuote>(c.rpcUrls, token, "quote_buy", { deposit: deposit.toString(), buyer, ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) });
export const readQuoteSell = (c: Target, token: string, amount: bigint, appFeeBps = 0) =>
  nearView<NearSellQuote>(c.rpcUrls, token, "quote_sell", { amount: amount.toString(), ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) });
export const readBuyTerms = (c: Target, token: string, buyer: string) => nearView<NearBuyTerms>(c.rpcUrls, token, "buy_terms", { buyer });
export const readRecentTrades = (c: Target, token: string, limit = 32) => nearView<NearTradeRec[]>(c.rpcUrls, token, "recent_trades", { limit });
export const readHolders = (c: Target, token: string, offset = 0, limit = 200) =>
  nearView<NearHolder[]>(c.rpcUrls, token, "holders", { offset, limit: Math.min(200, limit) });
export const readFtBalance = async (c: Target, token: string, accountId: string) =>
  BigInt(await nearView<U128>(c.rpcUrls, token, "ft_balance_of", { account_id: accountId }));
export const readStorageBalance = (c: Target, token: string, accountId: string) =>
  nearView<{ total: U128; available: U128 } | null>(c.rpcUrls, token, "storage_balance_of", { account_id: accountId });
/** Ref v1 `get_return`: what `amountIn` of `tokenIn` swaps to in pool `pool` (Ref's pool fee in). */
export const readRefReturn = async (c: Target, ref: string, pool: number, tokenIn: string, amountIn: bigint, tokenOut: string) =>
  BigInt(await nearView<U128>(c.rpcUrls, ref, "get_return", { pool_id: pool, token_in: tokenIn, amount_in: amountIn.toString(), token_out: tokenOut }));

// ── Transactions ─────────────────────────────────────────────────────────────────────────────

export interface NearCall {
  methodName: string;
  args: Record<string, unknown>;
  gas: bigint;
  deposit: bigint;
  /** "transfer": a plain NEAR Transfer action of `deposit` to the receiver (methodName, args and
   *  gas are ignored). Used only for the app fee (lib/near/appFee.ts). Default: a function call. */
  kind?: "transfer";
}

export interface NearTx {
  receiverId: string;
  actions: NearCall[];
}

export interface CreateTokenArgs {
  meta: NearTokenMeta;
  /** null = the factory's default curve. */
  virtualNear: bigint | null;
  rules: NearLaunchRules | null;
  devBuy: bigint;
  devMinTokensOut: bigint;
  maxCreateFee: bigint;
  /** The app fee on the opening buy (factories since 2026-10-17; 0 or absent = none). */
  devAppFeeBps?: number;
}

/** `create_token`, attaching `creation_cost(...).total`. */
export function createTokenTx(factory: string, a: CreateTokenArgs, total: bigint): NearTx {
  const meta: NearTokenMeta = { name: a.meta.name, symbol: a.meta.symbol, description: a.meta.description, icon: a.meta.icon || null, reference: a.meta.reference || null };
  return {
    receiverId: factory,
    actions: [{
      methodName: "create_token",
      args: {
        args: {
          meta,
          virtual_near: a.virtualNear === null ? null : a.virtualNear.toString(),
          rules: a.rules && !rulesEmpty(a.rules) ? a.rules : null,
          dev_buy: a.devBuy.toString(),
          dev_min_tokens_out: a.devMinTokensOut.toString(),
          max_create_fee: a.maxCreateFee.toString(),
          ...(a.devAppFeeBps && a.devAppFeeBps > 0 && a.devBuy > 0n ? { dev_app_fee_bps: a.devAppFeeBps } : {}),
        },
      },
      gas: GAS_MAX,
      deposit: total,
    }],
  };
}

/** `appFeeBps` > 0: the app fee travels IN the buy (same receipt, accrued to the treasury; the
 *  minimum is on what the buyer gets). Only for markets since 2026-10-17 (older ones ignore it). */
export const buyTx = (token: string, minTokensOut: bigint, deposit: bigint, appFeeBps = 0): NearTx => ({
  receiverId: token,
  actions: [{ methodName: "buy", args: { min_tokens_out: minTokensOut.toString(), ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) }, gas: GAS_MAX, deposit }],
});

export const sellTx = (token: string, amount: bigint, minNearOut: bigint, appFeeBps = 0): NearTx => ({
  receiverId: token,
  actions: [{ methodName: "sell", args: { amount: amount.toString(), min_near_out: minNearOut.toString(), ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) }, gas: GAS_SELL, deposit: ONE_YOCTO }],
});

export const claimFeesTx = (token: string): NearTx => ({ receiverId: token, actions: [{ methodName: "claim_fees", args: {}, gas: GAS_CLAIM, deposit: 0n }] });
export const continueGraduationTx = (token: string): NearTx => ({ receiverId: token, actions: [{ methodName: "continue_graduation", args: {}, gas: GAS_MAX, deposit: 0n }] });
export const unwrapWnearTx = (token: string): NearTx => ({ receiverId: token, actions: [{ methodName: "unwrap_wnear", args: {}, gas: GAS_CLAIM, deposit: 0n }] });
export const withdrawRefundTx = (factory: string): NearTx => ({ receiverId: factory, actions: [{ methodName: "withdraw_refund", args: {}, gas: GAS_SMALL, deposit: 0n }] });

// ── Ref Finance v1 instant swaps (after graduation) ─────────────────────────────────────────

/** wrap.near / Ref NEP-145 registration deposits (excess refunded by the contracts). */
export const WNEAR_STORAGE = 1_250_000_000_000_000_000_000n;

const refSwapMsg = (pool: number, tokenIn: string, tokenOut: string, minOut: bigint) =>
  JSON.stringify({ actions: [{ pool_id: pool, token_in: tokenIn, token_out: tokenOut, min_amount_out: minOut.toString() }] });

/** Sell `amount` of a graduated token on Ref in one call: token.ft_transfer_call(Ref, swap msg).
 *  The token's levy comes out of `amount`; `minWnearOut` is checked by Ref on the net swap.
 *  `appFeeBps` > 0 (markets since 2026-10-17): the token takes the app fee first, in the same
 *  call, for the treasury, and returns it with any unused tokens (a failed swap costs nothing).
 *  The seller receives wNEAR (registered at wrap first when needed: a separate transaction). */
export const refSellTx = (token: string, wnear: string, ref: string, pool: number, amount: bigint, minWnearOut: bigint, seller: string, wnearRegistered: boolean, appFeeBps = 0): NearTx[] => [
  ...(wnearRegistered ? [] : [{ receiverId: wnear, actions: [{ methodName: "storage_deposit", args: { account_id: seller, registration_only: true }, gas: 10n * TGAS, deposit: WNEAR_STORAGE }] }]),
  { receiverId: token, actions: [{ methodName: "ft_transfer_call", args: { receiver_id: ref, amount: amount.toString(), msg: refSwapMsg(pool, token, wnear, minWnearOut), ...(appFeeBps > 0 ? { app_fee_bps: appFeeBps } : {}) }, gas: GAS_MAX, deposit: ONE_YOCTO }] },
];

/** Buy a graduated token on Ref with NEAR: wrap it and wNEAR.ft_transfer_call(Ref, swap msg) in
 *  one wrap.near batch. `minTokensOut` is Ref's (before the token levy). A buyer not registered
 *  with the token registers first (separate transaction). */
export const refBuyTxs = (token: string, wnear: string, ref: string, pool: number, nearIn: bigint, minTokensOut: bigint, buyer: string, registered: boolean): NearTx[] => [
  ...(registered ? [] : [{ receiverId: token, actions: [{ methodName: "storage_deposit", args: { account_id: buyer, registration_only: true }, gas: 10n * TGAS, deposit: HOLDER_STORAGE_DEPOSIT }] }]),
  {
    receiverId: wnear,
    actions: [
      { methodName: "storage_deposit", args: { account_id: buyer, registration_only: true }, gas: 10n * TGAS, deposit: WNEAR_STORAGE },
      { methodName: "near_deposit", args: {}, gas: 10n * TGAS, deposit: nearIn },
      { methodName: "ft_transfer_call", args: { receiver_id: ref, amount: nearIn.toString(), msg: refSwapMsg(pool, wnear, token, minTokensOut) }, gas: 200n * TGAS, deposit: ONE_YOCTO },
    ],
  },
];

// ── Outcomes and errors ──────────────────────────────────────────────────────────────────────

export interface NearOutcomeLike {
  status?: unknown;
  transaction?: { hash?: string };
  transaction_outcome?: { id?: string; outcome?: { logs?: string[]; status?: unknown; executor_id?: string } };
  receipts_outcome?: { id?: string; outcome?: { logs?: string[]; status?: unknown; executor_id?: string } }[];
}

export const outcomeHash = (o: NearOutcomeLike) => o.transaction?.hash ?? o.transaction_outcome?.id ?? "";

/** Every log line of the transaction, optionally only those of `executor`. */
export function outcomeLogs(o: NearOutcomeLike, executor?: string): string[] {
  const out: string[] = [];
  for (const r of o.receipts_outcome ?? []) {
    if (executor && r.outcome?.executor_id !== executor) continue;
    out.push(...(r.outcome?.logs ?? []));
  }
  return out;
}

function failureText(f: unknown): string {
  const s = JSON.stringify(f);
  const m = /"(?:ExecutionError|panic_msg)"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(s);
  return m ? JSON.parse(`"${m[1]}"`) : s.slice(0, 400);
}

/** The first failure in the transaction (its main status or any receipt), or null. */
export function outcomeFailure(o: NearOutcomeLike): string | null {
  const st = o.status as { Failure?: unknown } | undefined;
  if (st && typeof st === "object" && "Failure" in st) return failureText(st.Failure);
  for (const r of o.receipts_outcome ?? []) {
    const s = r.outcome?.status as { Failure?: unknown } | undefined;
    if (s && typeof s === "object" && "Failure" in s) return failureText(s.Failure);
  }
  return null;
}

/** The transaction's JSON return value (the main receipt's SuccessValue). */
export function outcomeValue<T>(o: NearOutcomeLike): T | null {
  const st = o.status as { SuccessValue?: string } | undefined;
  if (!st || typeof st !== "object" || typeof st.SuccessValue !== "string" || st.SuccessValue === "") return null;
  try {
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(st.SuccessValue), (c) => c.charCodeAt(0)))) as T;
  } catch {
    return null;
  }
}

/** Plain-language text for a wallet, RPC or contract error. */
export function explainNearError(e: unknown): string {
  const raw = e instanceof Error ? e.message : typeof e === "string" ? e : JSON.stringify(e ?? "");
  const m = /Smart contract panicked: ([^"\n]+)/.exec(raw);
  const msg = (m ? m[1] : raw).trim();
  if (/user (rejected|cancel)|rejected by user|User closed|cancelled|canceled/i.test(raw)) return "You cancelled in your wallet.";
  if (/slippage/i.test(msg)) return "The price moved past your slippage setting before the transaction landed. Nothing was spent; get a new quote and try again.";
  if (/not on the allowlist/i.test(msg)) return "This market is allowlist-only for now, and this account is not on the list.";
  if (/max buy/i.test(msg)) return "That buy is over this launch's max buy per block right now. Buy less.";
  if (/graduating:/i.test(msg)) return "The curve has sold out and its liquidity is moving to Ref Finance; trading here is closed.";
  if (/graduated:/i.test(msg)) return "This token has graduated: trade it on Ref Finance.";
  if (/insolvent: NEAR is still unwrapping/i.test(msg)) return "The market is still unwrapping wNEAR; retry in a few seconds.";
  if (/NotEnoughBalance|LackBalanceForState|not enough balance/i.test(raw)) return "Not enough NEAR in this account for that amount plus fees.";
  if (/registration deposit/i.test(msg)) return "Attach more than the 0.0025 NEAR registration deposit (first buy of this token).";
  if (/creation fee is higher than max_create_fee/i.test(msg)) return "The creation fee changed since you opened this page. Review the new cost and try again.";
  if (/NEAR RPC unavailable/i.test(msg)) return "The NEAR network could not be reached. Try again in a moment.";
  return msg.length > 300 ? `${msg.slice(0, 300)}…` : msg;
}
