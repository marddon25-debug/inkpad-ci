// The server's check of a whole out-of-Starknet transaction before it reaches a wallet (pure; tests:
// scripts/starknet-bridge-swapfirst.test.mjs). Shape, in this order, nothing else:
//
//   [sell.transfer(STARKPad fee wallet, fee)]                         when a fee is charged
//   [the swap: sell -> bridged token, to the user, minimum >= deposit] when the sold token isn't the bridged one
//   bridged.transfer(Layerswap deposit wallet, deposit) + watchdog.watch(sequence)
//
// The swap is one of the planner's shapes (lib/server/starknet/swap.ts, called, never edited), each pinned:
//   AVNU      approve(AVNU exchange, exactly the input) + multi_route_swap (verifyAvnu: sell, amount, buy, beneficiary
//             = the user, no integrator fee) with its minimum (felts 6-7) at least the deposit;
//   Ekubo     sell.transfer(Ekubo router, exactly the input) + router calls only: one swap / multihop_swap /
//             multi_multihop_swap, at most one clear(sell) (unspent input back to the caller), exactly one
//             clear_minimum_to_recipient(bridged token, >= deposit, the user);
//   Router    approve(STARKPad Router, exactly the input) + router.swap(sell, input, bridged token, min >= deposit,
//             recipient = the user) - only the router configured on this server.
// The chain enforces the swap's minimum, so the deposit after it is always covered by the swap's own output: if the
// fill comes in lower the whole transaction reverts and nothing leaves but gas.
import { AVNU_EXCHANGE, verifyAvnu } from "./avnu";
import type { SnCall } from "./encode";
import { isLayerswapDepositWallet, isLayerswapWatchdog, layerswapSequence } from "./layerswap";

export interface SwapFirstWant {
  /** The signing account: pays, and receives the swap's output. */
  user: string;
  /** The token the user sells, and how much they entered (raw). */
  sell: string;
  gross: bigint;
  /** STARKPad's bridge fee in the sold token (null / 0 = none). */
  fee: { to: string; raw: bigint } | null;
  /** The swap in front of the deposit: into `buy`, spending exactly `amountIn`. null = the sold token is bridged as is. */
  swap: { buy: string; amountIn: bigint } | null;
  /** Layerswap's deposit: `raw` of `token`. */
  deposit: { token: string; raw: bigint };
  venues: { ekuboRouter: string; starkpadRouter?: string | null };
}

const felt = (v: unknown): bigint | null => {
  try {
    const s = String(v ?? "").trim();
    return /^(0x[0-9a-fA-F]{1,64}|\d{1,78})$/.test(s) ? BigInt(s) : null;
  } catch {
    return null;
  }
};
const same = (a: unknown, b: string | null | undefined) => { const x = felt(a), y = felt(b); return x !== null && y !== null && x === y; };
const u256At = (d: readonly string[], i: number): bigint | null => {
  const lo = felt(d[i]), hi = felt(d[i + 1]);
  return lo === null || hi === null || lo >= 1n << 128n || hi >= 1n << 128n ? null : lo + (hi << 128n);
};
const isCall = (c: unknown): c is SnCall =>
  !!c && typeof (c as SnCall).contract_address === "string" && typeof (c as SnCall).entry_point === "string" && Array.isArray((c as SnCall).calldata) && (c as SnCall).calldata.every((x) => typeof x === "string");

const EKUBO_SWAPS = new Set(["swap", "multihop_swap", "multi_multihop_swap"]);

/** The swap part alone ("" = it checks out). `minAtLeast`: the least its guaranteed output may be. */
export function swapLegProblem(calls: readonly SnCall[], w: { user: string; sell: string; buy: string; amountIn: bigint; minAtLeast: bigint; venues: SwapFirstWant["venues"] }): string {
  if (!calls.length) return "swap missing";
  if (w.amountIn <= 0n) return "swap amount";
  const [first, ...rest] = calls;
  if (!same(first.contract_address, w.sell)) return "swap input token";
  const spent = u256At(first.calldata, 1);
  if (first.calldata.length !== 3 || spent !== w.amountIn) return "swap input amount";
  // AVNU
  if (first.entry_point === "approve" && same(first.calldata[0], AVNU_EXCHANGE)) {
    if (calls.length !== 2 || !verifyAvnu([...calls], { taker: w.user, sell: w.sell, buy: w.buy, amount: w.amountIn, feeBps: 0 })) return "swap call (AVNU)";
    const min = u256At(calls[1].calldata, 6);
    if (min === null || min < w.minAtLeast) return "swap minimum";
    return "";
  }
  // STARKPad Router (only the one this server is configured with)
  if (first.entry_point === "approve" && w.venues.starkpadRouter && same(first.calldata[0], w.venues.starkpadRouter)) {
    if (calls.length !== 2) return "swap call count";
    const s = calls[1];
    const d = s.calldata;
    if (!same(s.contract_address, w.venues.starkpadRouter) || s.entry_point !== "swap" || d.length < 9) return "swap call (router)";
    if (!same(d[0], w.sell) || u256At(d, 1) !== w.amountIn || !same(d[3], w.buy)) return "swap call (router)";
    const min = u256At(d, 4);
    if (min === null || min < w.minAtLeast) return "swap minimum";
    if (!same(d[6], w.user)) return "swap recipient";
    return "";
  }
  // Ekubo: the input paid to Ekubo's router, then router calls only
  if (first.entry_point === "transfer" && same(first.calldata[0], w.venues.ekuboRouter)) {
    if (rest.length < 2 || rest.length > 3) return "swap call count";
    let swaps = 0, mins = 0, clears = 0;
    for (const c of rest) {
      if (!same(c.contract_address, w.venues.ekuboRouter)) return "swap contract";
      if (EKUBO_SWAPS.has(c.entry_point)) { swaps++; continue; }
      if (c.entry_point === "clear") {
        if (c.calldata.length !== 1 || !same(c.calldata[0], w.sell)) return "swap refund";
        clears++;
        continue;
      }
      if (c.entry_point === "clear_minimum_to_recipient") {
        if (c.calldata.length !== 4 || !same(c.calldata[0], w.buy)) return "swap output token";
        const min = u256At(c.calldata, 1);
        if (min === null || min < w.minAtLeast) return "swap minimum";
        if (!same(c.calldata[3], w.user)) return "swap recipient";
        mins++;
        continue;
      }
      return "swap call";
    }
    if (swaps !== 1 || mins !== 1 || clears > 1) return "swap shape";
    return "";
  }
  return "swap venue";
}

/**
 * The whole out-of-Starknet transaction: "" when it is exactly [fee] + [swap] + Layerswap's deposit for what the user
 * asked, else the reason (said as "the bridge's deposit didn't check out (<reason>) - nothing was sent").
 */
export function swapFirstProblem(calls: unknown, w: SwapFirstWant): string {
  if (!Array.isArray(calls) || calls.length < 2 || calls.length > 10 || !calls.every(isCall)) return "calls";
  const list = calls as SnCall[];
  if (w.gross <= 0n || w.deposit.raw <= 0n) return "amount";
  let i = 0;
  const feeRaw = w.fee && w.fee.raw > 0n ? w.fee.raw : 0n;
  if (feeRaw > 0n) {
    const f = list[0];
    if (!same(f.contract_address, w.sell) || f.entry_point !== "transfer" || f.calldata.length !== 3) return "fee transfer";
    if (!same(f.calldata[0], w.fee!.to) || u256At(f.calldata, 1) !== feeRaw) return "fee transfer";
    i = 1;
  }
  const spend = w.swap ? w.swap.amountIn : w.deposit.raw;
  // Nothing beyond what the user entered leaves the wallet.
  if (feeRaw + spend > w.gross) return "amount";
  const swapCalls = list.slice(i, list.length - 2);
  if (w.swap) {
    if (!same(w.deposit.token, w.swap.buy)) return "deposit token";
    const why = swapLegProblem(swapCalls, { user: w.user, sell: w.sell, buy: w.swap.buy, amountIn: w.swap.amountIn, minAtLeast: w.deposit.raw, venues: w.venues });
    if (why) return why;
  } else {
    if (swapCalls.length) return "unexpected call";
    if (!same(w.deposit.token, w.sell)) return "deposit token";
  }
  const [t, watch] = list.slice(-2);
  if (!same(t.contract_address, w.deposit.token) || t.entry_point !== "transfer" || t.calldata.length !== 3) return "token transfer";
  if (u256At(t.calldata, 1) !== w.deposit.raw) return "amount";
  if (!isLayerswapDepositWallet(t.calldata[0])) return "deposit address";
  if (watch.entry_point !== "watch" || watch.calldata.length !== 1 || !isLayerswapWatchdog(watch.contract_address)) return "watch call";
  if (layerswapSequence(watch.calldata[0]) === null) return "swap id";
  return "";
}
