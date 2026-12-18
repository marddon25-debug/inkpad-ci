// Pay for an S- stock with another Starknet coin (STRK, ETH, USDT, WBTC), still ONE signature (owner 2026-12-16 "go for
// pay with strk or other coins"). The order itself is unchanged: it still spends Starknet USDC and is checked by
// lib/client/stocksVerify.ts exactly as before. In front of it, in the same multicall, go the calls of one swap
// coin -> Starknet USDC from the app's swap planner (POST /api/starknet/swap), sized so its MINIMUM covers every USDC
// the order spends. Any USDC above that stays in the buyer's wallet. The swap fails on chain (and so the whole
// transaction, order included) if it can't deliver that minimum.
//
// The server is not trusted for the swap either: before the wallet opens, checkPaySwap() reads every swap call and
// refuses unless the calls only spend the coin shown (never more than the amount on screen), pay out only to the
// buyer, deliver Starknet USDC, and the minimum delivered is at least what the order spends.
//
// Pure (no imports): node's test runner loads it directly (scripts/stock-pay-coin.test.mjs).

/** The switch: NEXT_PUBLIC_STARKNET_STOCKS_PAY_COINS=1. Off (anything else, or unset) = USDC only, as before. */
export const payCoinsOn = (flag: string | undefined | null): boolean => (flag ?? "").trim() === "1";

export interface PayCoin { key: string; symbol: string; token: string; decimals: number }
/** Starknet's native USDC: what the order spends (lib/starknet/constants.ts USDC; pinned equal by the test). */
export const PAY_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
/** USDC first (no swap: today's buy), then the coins a buy may be paid with (lib/starknet/constants.ts CORE_TOKENS). */
export const PAY_COINS: readonly PayCoin[] = [
  { key: "USDC", symbol: "USDC", token: PAY_USDC, decimals: 6 },
  { key: "STRK", symbol: "STRK", token: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", decimals: 18 },
  { key: "ETH", symbol: "ETH", token: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", decimals: 18 },
  { key: "USDT", symbol: "USDT", token: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8", decimals: 6 },
  { key: "WBTC", symbol: "WBTC", token: "0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac", decimals: 8 },
];
export const payCoin = (key: string): PayCoin => PAY_COINS.find((c) => c.key === key) ?? PAY_COINS[0];
export const needsSwap = (c: PayCoin): boolean => feltKey(c.token) !== feltKey(PAY_USDC);

/** STRK kept for future network fees when paying with STRK (lib/starknet/payWith.ts STRK_RESERVE_RAW: 5 STRK). */
export const STRK_KEEP_RAW = 5n * 10n ** 18n;
/** What may be spent of a coin: all of it, except the STRK kept for fees. null = balance not read yet. */
export function spendableOf(c: PayCoin, bal: bigint | null | undefined): bigint | null {
  if (bal === null || bal === undefined) return null;
  if (c.key !== "STRK") return bal > 0n ? bal : 0n;
  return bal > STRK_KEEP_RAW ? bal - STRK_KEEP_RAW : 0n;
}

// ── sizing: how much of the coin buys at least `need` USDC ───────────────────────────────────────────────────────

/** Extra on top of the slippage the swap allows, for the move between the quote and the signature (bps). */
export const PAD_BPS = 30;
/** A swap that would deliver more than this over the need (bps) is sized down again while rounds are left. */
export const OVER_BPS = 150;
export const SIZE_ROUNDS = 4;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The first guess: the coin's dollar price (from the wallet read), with the swap's slippage and the pad on top. */
export function guessIn(need6: bigint, c: PayCoin, priceUsd: number | null | undefined, slipBps: number): bigint | null {
  if (!(need6 > 0n) || !priceUsd || !(priceUsd > 0) || !Number.isFinite(priceUsd)) return null;
  // need6 / 1e6 dollars / price = coins; at 1e-9 precision on the price, scaled in bigint
  const priceE9 = BigInt(Math.round(priceUsd * 1e9));
  if (priceE9 <= 0n) return null;
  const raw = ceilDiv(need6 * 10n ** BigInt(c.decimals) * 1000n, priceE9);
  return ceilDiv(raw * 10_000n, BigInt(10_000 - slipBps - PAD_BPS));
}

/** With no dollar price at hand: a small reference swap's size (about a dollar or more of each coin) ... */
export function probeIn(c: PayCoin): bigint {
  const one = 10n ** BigInt(c.decimals);
  return c.key === "ETH" ? one / 1_000n : c.key === "WBTC" ? one / 100_000n : one;
}
/** ... and the first guess from its answer: `probeOut` USDC for `probe` of the coin, scaled to the need. */
export function guessFromProbe(need6: bigint, probe: bigint, probeOut: bigint, slipBps: number): bigint | null {
  if (!(need6 > 0n) || !(probe > 0n) || !(probeOut > 0n)) return null;
  return ceilDiv(need6 * probe * 10_000n, probeOut * BigInt(10_000 - slipBps - PAD_BPS));
}

export interface SwapFigures { inRaw: bigint; expected: bigint; minimum: bigint }
/**
 * Size the coin input so the swap's minimum covers `need` USDC, without paying far over it. `plan(inRaw)` asks the
 * planner for a swap of exactly that input and answers its expected and minimum output. Each round rescales the input
 * by need / minimum (plus the pad); a result is taken once minimum >= need and minimum <= need + OVER_BPS, or on the
 * last round once minimum >= need. Throws a plain sentence when no round covers the need.
 */
export async function sizePayIn<P extends SwapFigures>(need: bigint, first: bigint, plan: (inRaw: bigint) => Promise<P>, rounds = SIZE_ROUNDS): Promise<P> {
  if (!(need > 0n) || !(first > 0n)) throw new Error("Enter an amount first.");
  let inRaw = first, best: P | null = null;
  for (let k = 0; k < rounds; k++) {
    const p = await plan(inRaw);
    if (!(p.minimum > 0n) || p.inRaw !== inRaw) throw new Error("No price for this coin right now. Try again in a moment, or pay with USDC.");
    if (p.minimum >= need) {
      if (!best || p.inRaw < best.inRaw) best = p;
      if (p.minimum * 10_000n <= need * BigInt(10_000 + OVER_BPS)) return p;
    }
    const next = ceilDiv(inRaw * need * BigInt(10_000 + PAD_BPS), p.minimum * 10_000n);
    if (next === inRaw) break;
    inRaw = next;
  }
  if (best) return best;
  throw new Error("The price of this coin is moving too fast right now. Try again in a moment, or pay with USDC.");
}

// ── what the order spends ──────────────────────────────────────────────────────────────────────────────────────

export interface SnCallLike { contract_address: string; entry_point: string; calldata: string[] }
/** 0x + lowercase hex without padding, or "" when it isn't a felt (lib/starknet/signPolicy.ts feltKey). */
export function feltKey(v: unknown): string {
  try { return "0x" + BigInt(String(v)).toString(16); } catch { return ""; }
}
const U128 = 1n << 128n;
const big = (v: unknown): bigint => { try { return BigInt(String(v)); } catch { return -1n; } };
const u256At = (d: readonly string[], i: number): bigint => {
  const lo = big(d[i]), hi = big(d[i + 1]);
  return lo < 0n || hi < 0n || lo >= U128 || hi >= U128 ? -1n : lo + (hi << 128n);
};

/** Every USDC the (already checked) order's calls spend: its transfers and approvals of USDC, all added up. */
export function usdcSpentBy(calls: readonly SnCallLike[], usdc: string = PAY_USDC): bigint {
  let s = 0n;
  for (const c of calls) {
    if (feltKey(c.contract_address) !== feltKey(usdc)) continue;
    if ((c.entry_point === "transfer" || c.entry_point === "approve" || c.entry_point === "increase_allowance") && c.calldata.length === 3) {
      const v = u256At(c.calldata, 1);
      if (v < 0n) throw new Error("The order's payment couldn't be read. Nothing was signed.");
      s += v;
    } else throw new Error("The order does something with USDC this page doesn't expect. Nothing was signed.");
  }
  return s;
}

// ── the browser's check of the swap calls ─────────────────────────────────────────────────────────────────────

export type SwapRole = "ekuboRouter" | "avnu" | "router";
export interface PaySwapExpect {
  buyer: string;
  coin: PayCoin;
  usdc?: string;
  /** the coin amount shown on screen: the calls may spend at most this */
  maxIn: bigint;
  /** the USDC the order spends: the swap's minimum must be at least this */
  need: bigint;
  /** the swap contracts this browser knows (lib/client/virtualSignPolicy.ts, from the app's own constants) */
  contracts: Readonly<Record<string, string>>;
  /** STARKPad's fee wallets (the app swap fee may go only there) */
  feeRecipients: readonly string[];
}
export interface PaySwapChecked { spent: bigint; fee: bigint; minimum: bigint }
/** The highest app swap fee accepted, as a share of what the swap spends (bps). */
export const MAX_SWAP_FEE_BPS = 200n;

const EKUBO_SWAPS = new Set(["swap", "multihop_swap", "multi_multihop_swap"]);

/** Throws a plain sentence (nothing is signed) unless the swap calls are exactly a coin -> USDC swap for this buyer. */
export function checkPaySwap(calls: readonly SnCallLike[], x: PaySwapExpect): PaySwapChecked {
  const coin = feltKey(x.coin.token), usdc = feltKey(x.usdc ?? PAY_USDC), buyer = feltKey(x.buyer);
  const sym = x.coin.symbol;
  const bad = (why: string): never => { throw new Error(`The ${sym} to USDC swap didn't pass this browser's check: ${why}. Nothing was signed.`); };
  if (!coin || !usdc || coin === usdc) bad("there is nothing to swap");
  if (!buyer || buyer === "0x0") bad("no wallet");
  if (!(x.maxIn > 0n) || !(x.need > 0n)) bad("no amount");
  if (!calls.length || calls.length > 8) bad("an unusual number of steps");
  const roles = new Map<string, SwapRole>();
  for (const [a, r] of Object.entries(x.contracts)) if (r === "ekuboRouter" || r === "avnu" || r === "router") roles.set(feltKey(a), r);
  const fees = new Set(x.feeRecipients.map(feltKey).filter((a) => a && a !== "0x0"));

  let spent = 0n, fee = 0n, intoEkubo = 0n;
  const approvals = new Map<string, bigint>();
  const legs: { token: string; min: bigint; to: string; via: SwapRole }[] = [];
  const pull = (spender: string, raw: bigint) => {
    const a = approvals.get(spender) ?? 0n;
    if (!(raw > 0n) || raw > a) bad("it takes more than it was allowed");
    approvals.set(spender, a - raw);
  };
  for (const c of calls) {
    const to = feltKey(c.contract_address), fn = String(c.entry_point), d = (c.calldata ?? []).map(String);
    if (to === coin) {
      if (d.length !== 3) bad("a payment it can't read");
      const dest = feltKey(d[0]), amt = u256At(d, 1);
      if (!(amt > 0n)) bad("a payment it can't read");
      if (fn === "transfer") {
        if (fees.has(dest)) fee += amt;
        else if (roles.get(dest) === "ekuboRouter") intoEkubo += amt;
        else bad("it sends your coins to an address that isn't the swap");
      } else if (fn === "approve") {
        const r = roles.get(dest);
        if (r !== "avnu" && r !== "router") bad("it lets an unknown contract spend your coins");
        approvals.set(dest, (approvals.get(dest) ?? 0n) + amt);
      } else bad("a step on your coin it doesn't expect");
      spent += amt;
      continue;
    }
    const r = roles.get(to);
    if (r === "ekuboRouter") {
      if (EKUBO_SWAPS.has(fn)) continue; // the payout only leaves through the clears below
      if (fn === "clear_minimum_to_recipient" && d.length === 4) { legs.push({ token: feltKey(d[0]), min: u256At(d, 1), to: feltKey(d[3]), via: r }); continue; }
      if (fn === "clear" && d.length === 1 && feltKey(d[0]) === coin) continue; // unused input back to the buyer
      bad("a swap step it doesn't expect");
    }
    if (r === "avnu" && fn === "multi_route_swap") {
      if (d.length < 12 || feltKey(d[0]) !== coin) bad("it swaps another coin");
      pull(to, u256At(d, 1));
      const bps = big(d[9]);
      if (bps < 0n || bps > 100n || (bps > 0n && !fees.has(feltKey(d[10])))) bad("its fee goes to a wallet that isn't STARKPad's");
      legs.push({ token: feltKey(d[3]), min: u256At(d, 6), to: feltKey(d[8]), via: r });
      continue;
    }
    if (r === "router" && fn === "swap") {
      if (d.length < 7 || feltKey(d[0]) !== coin) bad("it swaps another coin");
      pull(to, u256At(d, 1));
      legs.push({ token: feltKey(d[3]), min: u256At(d, 4), to: feltKey(d[6]), via: r });
      continue;
    }
    bad("a step it doesn't recognize");
  }
  if (legs.length !== 1) bad("it should have exactly one payout");
  const leg = legs[0];
  if (leg.token !== usdc) bad("it doesn't deliver USDC");
  if (leg.to !== buyer) bad("it pays someone else");
  if (!(leg.min >= x.need)) bad("its minimum is below what your order spends");
  if ((intoEkubo > 0n) !== (leg.via === "ekuboRouter")) bad("its payment and payout don't match");
  for (const v of approvals.values()) if (v !== 0n) bad("it leaves an allowance behind");
  if (spent > x.maxIn) bad(`it spends more ${sym} than shown`);
  if (fee * 10_000n > spent * MAX_SWAP_FEE_BPS) bad("its fee is above 2%");
  return { spent, fee, minimum: leg.min };
}

/** The ONE multicall signed: the swap first (it delivers the USDC), then the order's own checked calls, unchanged. */
export function withPaySwap<T extends SnCallLike>(swap: readonly T[], order: readonly T[]): T[] {
  return [...swap, ...order];
}
