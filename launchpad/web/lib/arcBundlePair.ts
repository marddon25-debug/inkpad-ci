// Pure math for bundles on a Uni-stock PAIR token (a token launched by the pair launcher, quoted in a Uni stock such as
// UniTSLA, 18 dp). The user sees USDC in and USDC out; the bundle wallets themselves trade in the stock:
//   Fund & buy: the CONNECTED wallet does ONE instant USDC -> stock buy for the bundle's total, then each wallet gets its
//               pro-rata share of the stock that actually arrived (plus its usual USDC gas), and buys with it.
//   Sell:       each wallet sells into the stock; "Cash out to USDC" sweeps the stock to the connected wallet, which
//               does ONE instant stock -> USDC sell. (Instant buys have a 5 USDC minimum and each instant sell pays a
//               Chainlink fee, so neither is ever done per bundle wallet.)
//   Fees:       the bundle fee is charged in the stock and sent to the fee wallet as the stock (never auto-converted).
// The signing lives in lib/client/arcWalletBundle.ts; this file is the arithmetic, pinned by scripts/bundle-pair.test.mjs.
import { GAS_BUFFER_USDC } from "./arcWalletBundle";

/** The instant Uni-stock buy's minimum (lib/client/uniPairBuy.ts UNI_PAIR_MIN_USDC). */
export const PAIR_MIN_USDC = 5_000_000n;

/** Split `total` across `weights` pro rata, floored, with the rounding dust given to the largest weight, so the parts
 *  always add up to exactly `total` (never more: the stock that arrived is all there is). Zero/negative weights get 0. */
export function splitProRata(total: bigint, weights: readonly bigint[]): bigint[] {
  const w = weights.map((x) => (x > 0n ? x : 0n));
  const sum = w.reduce((a, b) => a + b, 0n);
  if (total <= 0n || sum === 0n) return w.map(() => 0n);
  const out = w.map((x) => (total * x) / sum);
  const dust = total - out.reduce((a, b) => a + b, 0n);
  if (dust > 0n) {
    let big = 0;
    for (let i = 1; i < w.length; i++) if (w[i] > w[big]) big = i;
    out[big] += dust;
  }
  return out;
}

/** What opening a pair bundle costs the connected wallet, in USDC (6 dp): ONE instant buy for the total of the buys,
 *  plus each wallet's USDC gas headroom (Arc gas is USDC). The bundle fee is not in here: it is paid by each wallet in
 *  the stock, out of its buy. */
export function pairOpenCost(buysUsdc: readonly bigint[]): { instant: bigint; gas: bigint; total: bigint } {
  const live = buysUsdc.filter((b) => b > 0n);
  const instant = live.reduce((a, b) => a + b, 0n);
  const gas = BigInt(live.length) * GAS_BUFFER_USDC;
  return { instant, gas, total: instant + gas };
}

/** Why a pair bundle can't be opened as it stands (null = it can). */
export function pairOpenError(buysUsdc: readonly bigint[], balanceUsdc: bigint | null): string | null {
  const c = pairOpenCost(buysUsdc);
  if (c.instant <= 0n) return "Add at least one wallet with an amount.";
  if (c.instant < PAIR_MIN_USDC) return `Buys start at ${Number(PAIR_MIN_USDC) / 1e6} USDC in total for this token.`;
  if (balanceUsdc !== null && balanceUsdc < c.total) return `Not enough USDC: this needs ${Number(c.total) / 1e6} USDC (buys + gas).`;
  return null;
}

/** The per-wallet plan once the instant buy delivered `stockArrived`: each wallet's stock share (pro rata to its USDC
 *  buy), its USDC gas, and the bundle fee it will pay in the stock out of that share (`feeBps`, floored like the
 *  engine's per-wallet buy: fee = share * bps / 10000, swapIn = share - fee). */
export function pairFundPlan(buysUsdc: readonly bigint[], stockArrived: bigint, feeBps: number): { stock: bigint[]; gas: bigint[]; fee: bigint[]; swapIn: bigint[] } {
  const stock = splitProRata(stockArrived, buysUsdc);
  const gas = buysUsdc.map((b) => (b > 0n ? GAS_BUFFER_USDC : 0n));
  const fee = stock.map((s) => pairFeeOf(s, feeBps));
  return { stock, gas, fee, swapIn: stock.map((s, i) => s - fee[i]) };
}

/** The bundle fee on an amount of the stock (floored, never negative). */
export function pairFeeOf(amount: bigint, feeBps: number): bigint {
  if (amount <= 0n || feeBps <= 0) return 0n;
  return (amount * BigInt(Math.round(feeBps))) / 10_000n;
}

/** USD per whole stock as a 6-dp integer (micro-dollars), from a float price. 0 when the price is unknown. */
export const usdMicro = (usdPerStock: number): bigint => (Number.isFinite(usdPerStock) && usdPerStock > 0 ? BigInt(Math.round(usdPerStock * 1e6)) : 0n);

/** A USD amount (6 dp, as the dashboard sizes buys) in raw stock units at `usdPerStock`. 0 when unpriced. */
export function usdToStock(usd6: bigint, usdPerStock: number, decimals: number): bigint {
  const px = usdMicro(usdPerStock);
  if (usd6 <= 0n || px === 0n) return 0n;
  return (usd6 * 10n ** BigInt(decimals)) / px;
}

/** Raw stock units -> USD (6 dp) at `usdPerStock`. 0 when unpriced. */
export function stockToUsd6(stock: bigint, usdPerStock: number, decimals: number): bigint {
  const px = usdMicro(usdPerStock);
  if (stock <= 0n || px === 0n) return 0n;
  return (stock * px) / 10n ** BigInt(decimals);
}

/** Cash out: what each wallet sends to the connected wallet (its whole stock balance) and the ONE instant sell's size. */
export function pairCashOutPlan(stockBalances: readonly bigint[]): { send: bigint[]; total: bigint } {
  const send = stockBalances.map((b) => (b > 0n ? b : 0n));
  return { send, total: send.reduce((a, b) => a + b, 0n) };
}
