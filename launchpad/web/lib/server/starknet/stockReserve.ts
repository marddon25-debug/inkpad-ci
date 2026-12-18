// The reserve keeper's PLAN for UniStockDesk (pure: tested in scripts/starknet-stock-desk.test.mjs). It never signs or
// sends; the runner (owner-approved, later) executes the steps with the existing pipes:
//  - "restock": buy the Uni stock on Arc (v2 instant buy) and move it to the desk over our Hyperlane Arc->Starknet route
//    (the synthetic is minted to the desk: the reserve grows, backed 1:1 by the lock on Arc);
//  - "return-stock": the desk holds far more than it needs: keeper sweep() to the sink, then move back to Arc;
//  - "sweep-usdc": USDC above the high mark goes to the sink (Circle CCTP back to Arc pays for restocks);
//  - "fund-usdc": USDC below the low mark: the owner sends USDC to the desk (CCTP Arc -> Starknet).
// Targets are in USDC so one rule fits every stock: keep each stock between low and high, refill to target.

export interface ReserveTargets {
  /** per stock, USDC value of inventory */
  stockLowUsd: number;
  stockTargetUsd: number;
  stockHighUsd: number;
  /** the desk's USDC float */
  usdcLow: number;
  usdcTarget: number;
  usdcHigh: number;
  /** never move less than this (the Hyperlane / CCTP fixed cost makes tiny moves wasteful) */
  minMoveUsd: number;
}

/** Targets for any size of desk: low = 30% of the target, high = 3x (stock) / 8/3x (USDC). The desk is funded little
 *  by little, so the keeper's marks follow whatever the owner chooses to hold, not a fixed $13k plan. */
export function scaledTargets(stockTargetUsd: number, usdcTarget: number, minMoveUsd = Math.max(5, Math.min(50, stockTargetUsd / 20))): ReserveTargets {
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    stockLowUsd: r(stockTargetUsd * 0.3), stockTargetUsd, stockHighUsd: r(stockTargetUsd * 3),
    usdcLow: r(usdcTarget / 3), usdcTarget, usdcHigh: r((usdcTarget * 8) / 3),
    minMoveUsd,
  };
}

/** The full plan ($1,000 per stock, $3,000 float). */
export const DEFAULT_TARGETS: ReserveTargets = scaledTargets(1_000, 3_000, 50);
/** The lean start (DEPLOY.md): $50 per stock, $50 float; restocks of at least $5 (the Arc instant-buy floor). */
export const LEAN_TARGETS: ReserveTargets = scaledTargets(50, 50, 5);

export interface ReserveStock { ticker: string; token: string; arcToken: string; decimals: number; held: bigint; priceUsd: number | null; halted?: boolean }
export interface ReserveState { stocks: ReserveStock[]; usdcHeld: bigint; paused?: boolean }

export type ReserveStep =
  | { kind: "restock"; ticker: string; token: string; arcToken: string; usd: number }
  | { kind: "return-stock"; ticker: string; token: string; amount: string; usd: number }
  | { kind: "sweep-usdc"; amount: string; usd: number }
  | { kind: "fund-usdc"; usd: number }
  | { kind: "skip"; ticker: string; why: string };

const usdOf = (raw: bigint, decimals: number, price: number) => (Number(raw) / 10 ** decimals) * price;

export function planReserve(s: ReserveState, t: ReserveTargets = DEFAULT_TARGETS): ReserveStep[] {
  const out: ReserveStep[] = [];
  if (s.paused) return out; // a paused desk is the guardian's call: the keeper moves nothing
  let restockUsd = 0;
  for (const st of s.stocks) {
    if (st.halted) { out.push({ kind: "skip", ticker: st.ticker, why: "halted" }); continue; }
    if (!(st.priceUsd && st.priceUsd > 0)) { out.push({ kind: "skip", ticker: st.ticker, why: "no confirmed price" }); continue; }
    const v = usdOf(st.held, st.decimals, st.priceUsd);
    if (v < t.stockLowUsd) {
      const usd = Math.round((t.stockTargetUsd - v) * 100) / 100;
      if (usd >= t.minMoveUsd) { out.push({ kind: "restock", ticker: st.ticker, token: st.token, arcToken: st.arcToken, usd }); restockUsd += usd; }
    } else if (v > t.stockHighUsd) {
      const extraUsd = v - t.stockTargetUsd;
      if (extraUsd >= t.minMoveUsd) {
        const amount = BigInt(Math.floor((extraUsd / st.priceUsd) * 10 ** Math.min(st.decimals, 15))) * 10n ** BigInt(Math.max(0, st.decimals - 15));
        if (amount > 0n && amount < st.held) out.push({ kind: "return-stock", ticker: st.ticker, token: st.token, amount: amount.toString(), usd: Math.round(extraUsd * 100) / 100 });
      }
    }
  }
  const usdc = Number(s.usdcHeld) / 1e6;
  if (usdc > t.usdcHigh) {
    const usd = Math.floor((usdc - t.usdcTarget) * 100) / 100;
    if (usd >= t.minMoveUsd) out.push({ kind: "sweep-usdc", amount: BigInt(Math.round(usd * 1e6)).toString(), usd });
  } else if (usdc < t.usdcLow) {
    const usd = Math.round((t.usdcTarget - usdc) * 100) / 100;
    if (usd >= t.minMoveUsd) out.push({ kind: "fund-usdc", usd });
  }
  // restocks are paid on Arc, from USDC the desk swept back: say so when the float can't cover them
  if (restockUsd > 0 && !out.some((x) => x.kind === "sweep-usdc") && usdc - restockUsd < t.usdcLow) {
    if (!out.some((x) => x.kind === "fund-usdc")) out.push({ kind: "fund-usdc", usd: Math.round((restockUsd + t.usdcTarget - usdc) * 100) / 100 });
  }
  return out;
}

/** What it costs to seed the reserve (USDC on Arc for the stock + the Starknet setup), for the owner's plan. */
export interface SeedCost { stocks: number; inventoryUsd: number; usdcFloat: number; arcBuyFeeUsd: number; totalUsdc: number }
export function seedCost(stocks: number, t: ReserveTargets = DEFAULT_TARGETS, arcBuyFeeBps = 0): SeedCost {
  const inventoryUsd = stocks * t.stockTargetUsd;
  const arcBuyFeeUsd = Math.round((inventoryUsd * arcBuyFeeBps) / 100) / 100;
  return { stocks, inventoryUsd, usdcFloat: t.usdcTarget, arcBuyFeeUsd, totalUsdc: inventoryUsd + t.usdcTarget + arcBuyFeeUsd };
}
