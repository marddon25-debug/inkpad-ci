// THE PRICE-ALIGNMENT KEEPER'S DECISIONS. Pure: no I/O, unit-tested in scripts/multichain-keeper.test.mjs.
//
// A multi-chain token has its own pool on every chain (lib/multichain/arb.ts explains the maths). The keeper holds
// inventory (tokens + quote) on every chain and, when one pool drifts past the fee band, buys where it is cheap and sells
// the same number of tokens where it is dear, both legs at once (no leg waits on a bridge). This module decides how much
// it may trade (inventory, caps), the price floors each leg is sent with, when it must stop (kill switch, losses,
// failures, impossible gaps), when inventory has to move back (tokens through the route, USDC through CCTP), and what
// it earned. scripts/multichain-keeper.mjs runs it; lib/multichain/keeperIo.ts does the chain reads and sends.
import type { Pool } from "./arb";

/** Per-token limits. USD values; fractions where named. */
export interface KeeperCaps {
  maxTradeUsd: number; // one arb's spend, at most
  maxDailyUsd: number; // spend per token per UTC day
  minProfitUsd: number; // after gas; below this a gap is left alone
  slippageBps: number; // each leg's floor under its exact quote
  maxGap: number; // a gap past this (e.g. 0.6 = 60%) is a broken read or a rug, never traded
  minDepthUsd: number; // a pool thinner than this per side is not traded
  inventoryUse: number; // the share of one side's inventory one arb may use (keeps room for the next)
}

export const DEFAULT_CAPS: KeeperCaps = {
  maxTradeUsd: 250, maxDailyUsd: 5_000, minProfitUsd: 0.05, slippageBps: 50, maxGap: 0.6, minDepthUsd: 50, inventoryUse: 0.8,
};

export interface KeeperGuardConfig {
  maxDailyLossUsd: number; // realised loss across all tokens per UTC day that stops the keeper
  maxConsecutiveFailures: number; // failed legs in a row that stop it
}
export const DEFAULT_GUARD: KeeperGuardConfig = { maxDailyLossUsd: 25, maxConsecutiveFailures: 3 };

/** The largest spend (USD) one arb may make, from inventory and caps:
 *  - the cheap chain's quote inventory (what the buy spends);
 *  - the dear chain's token inventory (the sell leg sells tokens already held there): the spend whose buy returns
 *    that many tokens on the cheap pool, inverted from x*y=k with the buy fee;
 *  - the per-trade cap and what is left of today's cap. */
export function spendCapUsd(p: { cheap: Pool; cheapQuoteInv: number; dearTokenInv: number; caps: KeeperCaps; spentTodayUsd: number }): number {
  const use = Math.min(1, Math.max(0, p.caps.inventoryUse));
  const byQuote = p.cheapQuoteInv * use * p.cheap.quoteUsd;
  const t = Math.min(p.dearTokenInv * use, p.cheap.tokens * 0.999);
  const byTokens = t <= 0 ? 0 : ((t * p.cheap.quote) / (p.cheap.tokens - t) / (1 - p.cheap.buyFee)) * p.cheap.quoteUsd;
  const left = Math.max(0, p.caps.maxDailyUsd - p.spentTodayUsd);
  return Math.max(0, Math.min(byQuote, byTokens, p.caps.maxTradeUsd, left));
}

/** A floor `bps` under an exact quote (rounded down; never negative). */
export function floorOf(quoted: bigint, bps: number): bigint {
  if (quoted <= 0n) return 0n;
  const b = BigInt(Math.max(0, Math.min(10_000, Math.round(bps))));
  return (quoted * (10_000n - b)) / 10_000n;
}

/** The slippage (bps) both legs may be sent with so that the worst fill the floors accept still breaks even: a
 *  sandwich can take at most 90% of the quoted margin, never the principal. Below 1 bps = too thin to send. */
export function safeSlippageBps(p: { profitUsd: number; proceedsUsd: number; tokensValueUsd: number; capBps: number }): number {
  const room = p.proceedsUsd + p.tokensValueUsd;
  if (!(p.profitUsd > 0) || !(room > 0)) return 0;
  return Math.max(0, Math.min(p.capBps, Math.floor(((0.9 * p.profitUsd) / room) * 1e4)));
}

/** Pool depth per side in USD (the quote side of a constant-product pool equals the token side at its price). */
export const depthUsd = (p: Pool): number => p.quote * p.quoteUsd;

/** Why a token's pair must not be traded now (null = it may). Checked before sizing. */
export function pairProblem(p: { home: Pool; remote: Pool; caps: KeeperCaps }): string | null {
  for (const [name, x] of [["home", p.home], ["remote", p.remote]] as const) {
    if (!(x.tokens > 0) || !(x.quote > 0) || !(x.quoteUsd > 0)) return `${name} pool has no price`;
    if (depthUsd(x) < p.caps.minDepthUsd) return `${name} pool under $${p.caps.minDepthUsd} a side`;
  }
  const ratio = (p.remote.quote / p.remote.tokens) * p.remote.quoteUsd / ((p.home.quote / p.home.tokens) * p.home.quoteUsd);
  const g = ratio - 1;
  // symmetric: 1.6x above home and 1.6x below are equally implausible
  if (!(Math.abs(Math.log(ratio)) <= Math.log(1 + p.caps.maxGap))) return `gap ${(g * 100).toFixed(1)}% is past the ${(p.caps.maxGap * 100).toFixed(0)}% sanity bound (bad read or a rug): not traded`;
  return null;
}

/** The two exact quotes of a sized arb, checked once more against gas: what is actually sent, or why not. */
export interface LegQuotes { spendUsd: number; proceedsUsd: number; gasUsd: number }
export function quotedProfit(q: LegQuotes): number {
  return q.proceedsUsd - q.spendUsd - q.gasUsd;
}

// ───────────────────────────── stop conditions ─────────────────────────────

export interface KeeperDay { day: string; lossUsd: number; pnlUsd: number; spentUsd: Record<string, number> }
export interface KeeperHealth { consecutiveFailures: number; day: KeeperDay }

export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
export function freshDay(ms: number): KeeperDay {
  return { day: utcDay(ms), lossUsd: 0, pnlUsd: 0, spentUsd: {} };
}
/** Today's counters, rolled over at UTC midnight. */
export function rollDay(d: KeeperDay, ms: number): KeeperDay {
  return d.day === utcDay(ms) ? d : freshDay(ms);
}

/** Why the keeper must not send anything (null = it may). The kill switch wins over everything. */
export function stopReason(p: { killed: boolean; health: KeeperHealth; guard: KeeperGuardConfig }): string | null {
  if (p.killed) return "kill switch on";
  if (p.health.day.lossUsd >= p.guard.maxDailyLossUsd) return `daily loss $${p.health.day.lossUsd.toFixed(2)} reached the $${p.guard.maxDailyLossUsd} limit`;
  if (p.health.consecutiveFailures >= p.guard.maxConsecutiveFailures) return `${p.health.consecutiveFailures} failed legs in a row`;
  return null;
}

/** Book one finished arb (both legs settled or not) into today's counters. */
export function bookArb(h: KeeperHealth, f: { token: string; spendUsd: number; pnlUsd: number; failedLegs: number }, ms: number): KeeperHealth {
  const day = rollDay(h.day, ms);
  const spentUsd = { ...day.spentUsd, [f.token.toLowerCase()]: (day.spentUsd[f.token.toLowerCase()] ?? 0) + f.spendUsd };
  return {
    consecutiveFailures: f.failedLegs > 0 ? h.consecutiveFailures + f.failedLegs : 0,
    day: { ...day, spentUsd, pnlUsd: day.pnlUsd + f.pnlUsd, lossUsd: day.lossUsd + Math.max(0, -f.pnlUsd) },
  };
}

// ───────────────────────────── P&L of a filled arb ─────────────────────────────

/** What both legs actually did, in whole units, from their receipts. */
export interface ArbFill {
  buy: { quoteIn: number; tokensOut: number; quoteUsd: number; gasUsd: number; ok: boolean };
  sell: { tokensIn: number; quoteOut: number; quoteUsd: number; gasUsd: number; ok: boolean };
  priceUsd: number; // the token's USD price used to value a token imbalance (the home pool's, after the arb)
}
/** Realised P&L in USD: quote received minus quote spent, the token count change valued at `priceUsd`, minus gas. */
export function arbPnl(f: ArbFill): { pnlUsd: number; tokenDelta: number; gasUsd: number } {
  const b = f.buy.ok ? f.buy : { ...f.buy, quoteIn: 0, tokensOut: 0 };
  const s = f.sell.ok ? f.sell : { ...f.sell, tokensIn: 0, quoteOut: 0 };
  const tokenDelta = b.tokensOut - s.tokensIn;
  const gasUsd = f.buy.gasUsd + f.sell.gasUsd;
  const pnlUsd = s.quoteOut * s.quoteUsd - b.quoteIn * b.quoteUsd + tokenDelta * f.priceUsd - gasUsd;
  return { pnlUsd, tokenDelta, gasUsd };
}

// ───────────────────────────── inventory and rebalancing ─────────────────────────────

/** One chain's inventory for one token, whole units (quote = that chain's pool quote asset). */
export interface ChainInventory { chainId: number; tokens: number; quote: number; quoteUsd: number }
export interface InventoryTarget { tokens: number; quoteUsd: number }

export type RebalanceAction =
  | { kind: "moveTokens"; from: number; to: number; tokens: number }
  | { kind: "lowQuote"; chainId: number; haveUsd: number; wantUsd: number }
  | { kind: "lowTokens"; chainId: number; have: number; want: number };

/** What has to move so no chain runs dry (pure; the caller skips chains with a move still in flight).
 *  - Tokens: a chain under `low` × target is refilled to target from the chain holding the most above its own target,
 *    through the token's route. Nothing to take from anywhere = an alert.
 *  - Quote: a chain under `low` × target is an alert. USDC can move between CCTP chains (keeperIo.cctpBurn); a gas coin
 *    has to be bought or sent by the owner, so the plan names how much. */
export function planRebalance(inv: ChainInventory[], target: Record<number, InventoryTarget>, low = 0.35, inFlight: ReadonlySet<number> = new Set()): RebalanceAction[] {
  const out: RebalanceAction[] = [];
  const surplus = new Map(inv.map((c) => [c.chainId, c.tokens - (target[c.chainId]?.tokens ?? 0)]));
  for (const c of inv) {
    const t = target[c.chainId];
    if (!t || inFlight.has(c.chainId)) continue;
    if (t.tokens > 0 && c.tokens < low * t.tokens) {
      const need = t.tokens - c.tokens;
      const donor = [...surplus.entries()].filter(([id, s]) => id !== c.chainId && s > 0 && !inFlight.has(id)).sort((a, b) => b[1] - a[1])[0];
      if (donor) {
        const tokens = Math.min(need, donor[1]);
        out.push({ kind: "moveTokens", from: donor[0], to: c.chainId, tokens });
        surplus.set(donor[0], donor[1] - tokens);
      } else out.push({ kind: "lowTokens", chainId: c.chainId, have: c.tokens, want: t.tokens });
    }
    const haveUsd = c.quote * c.quoteUsd;
    if (t.quoteUsd > 0 && haveUsd < low * t.quoteUsd) out.push({ kind: "lowQuote", chainId: c.chainId, haveUsd, wantUsd: t.quoteUsd });
  }
  return out;
}

/** The inventory to hold per chain: `perSide` × the THINNEST pool's depth (the gaps the keeper closes are sized by
 *  the thin pool, and a v4 home pool's virtual depth is far larger than anything it needs), in tokens at that chain's
 *  price and in quote (USD). The keeper's funding plan (MULTICHAIN_PLAN.md) uses the same rule. */
export function inventoryTargets(pools: Record<number, Pool>, perSide = 0.5): Record<number, InventoryTarget> {
  const ok = Object.entries(pools).filter(([, p]) => p.tokens > 0 && p.quote > 0 && p.quoteUsd > 0 && Number.isFinite(p.quote / p.tokens));
  pools = Object.fromEntries(ok);
  const ps = Object.values(pools);
  if (!ps.length) return {};
  const usd = Math.min(...ps.map(depthUsd)) * perSide;
  return Object.fromEntries(Object.entries(pools).map(([id, p]) => [Number(id), { tokens: usd / ((p.quote / p.tokens) * p.quoteUsd), quoteUsd: usd }]));
}
