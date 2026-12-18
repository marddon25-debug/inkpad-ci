// KEEPING ONE TOKEN'S POOLS IN LINE ACROSS CHAINS. Pure maths, no I/O (tested + simulated in scripts/multichain-arb.test.mjs).
//
// Each chain has its own pool for the same token (its own LP). A trade on one chain moves only that chain's price; the
// others catch up when someone buys where it is cheap and sells where it is dear. The UniPad keeper does that from
// INVENTORY (tokens + quote held on every chain), both legs at once, so no leg waits on a bridge; it moves inventory
// back through the token's Hyperlane route (tokens) and CCTP (USDC) when one side runs low. Anyone else can arbitrage
// too: the route is open. Prices can only differ by the fees an arbitrageur pays on the two pools (the no-arbitrage
// band), plus gas, plus how long it takes the keeper to see a trade.

/** A constant-product pool as the keeper sees it: reserves in whole units, USD per quote unit, and the fees a trade
 *  pays (the pool's LP fee plus any token/venue fee on that side), as fractions. */
export interface Pool {
  tokens: number;
  quote: number;
  quoteUsd: number;
  buyFee: number; // e.g. 0.01 for Arc's 1% buy fee + the pool's own LP fee
  sellFee: number;
}

export const priceUsd = (p: Pool): number => (p.quote / p.tokens) * p.quoteUsd;

/** Tokens out for `quoteIn` (quote units) on a constant-product pool, fee taken off the input. */
export function buyOut(p: Pool, quoteIn: number): number {
  const q = quoteIn * (1 - p.buyFee);
  return (p.tokens * q) / (p.quote + q);
}
/** Quote out for `tokensIn`, fee taken off the output. */
export function sellOut(p: Pool, tokensIn: number): number {
  return ((p.quote * tokensIn) / (p.tokens + tokensIn)) * (1 - p.sellFee);
}
export function applyBuy(p: Pool, quoteIn: number): Pool {
  const out = buyOut(p, quoteIn);
  return { ...p, tokens: p.tokens - out, quote: p.quote + quoteIn * (1 - p.buyFee) };
}
export function applySell(p: Pool, tokensIn: number): Pool {
  const gross = (p.quote * tokensIn) / (p.tokens + tokensIn);
  return { ...p, tokens: p.tokens + tokensIn, quote: p.quote - gross };
}

/** The no-arbitrage band: how far B's price may sit from A's before buying on one and selling on the other pays. */
export function band(a: Pool, b: Pool): { below: number; above: number } {
  return { below: 1 - (1 - b.buyFee) * (1 - a.sellFee), above: 1 / ((1 - a.buyFee) * (1 - b.sellFee)) - 1 };
}

export interface Arb { buyOn: "a" | "b"; spendUsd: number; tokens: number; proceedsUsd: number; profitUsd: number }

/** The most profitable two-legged trade (buy where cheap, sell the same tokens where dear), after `gasUsd` for both
 *  legs. Null when no trade beats the gas. Found by golden-section search on the USD spent (profit is concave). */
export function bestArb(a: Pool, b: Pool, gasUsd: number, maxSpendUsd = Infinity): Arb | null {
  const pa = priceUsd(a), pb = priceUsd(b);
  const [cheap, dear, buyOn] = pa < pb ? [a, b, "a" as const] : [b, a, "b" as const];
  const profit = (usd: number) => {
    const tokens = buyOut(cheap, usd / cheap.quoteUsd);
    return sellOut(dear, tokens) * dear.quoteUsd - usd;
  };
  let lo = 0, hi = Math.min(maxSpendUsd, cheap.quote * cheap.quoteUsd); // never more than the cheap pool's whole quote side
  const g = (Math.sqrt(5) - 1) / 2;
  for (let i = 0; i < 80; i++) {
    const m1 = hi - g * (hi - lo), m2 = lo + g * (hi - lo);
    if (profit(m1) < profit(m2)) lo = m1; else hi = m2;
  }
  const spendUsd = (lo + hi) / 2;
  const gross = profit(spendUsd);
  if (!(gross > gasUsd) || spendUsd <= 0) return null;
  const tokens = buyOut(cheap, spendUsd / cheap.quoteUsd);
  return { buyOn, spendUsd, tokens, proceedsUsd: gross + spendUsd, profitUsd: gross - gasUsd };
}

/** Apply an arb to both pools (what the keeper's two legs do). */
export function applyArb(a: Pool, b: Pool, x: Arb): [Pool, Pool] {
  if (x.buyOn === "a") return [applyBuy(a, x.spendUsd / a.quoteUsd), applySell(b, x.tokens)];
  return [applySell(a, x.tokens), applyBuy(b, x.spendUsd / b.quoteUsd)];
}

/** Gap between two prices as a fraction of the first. */
export const gap = (a: Pool, b: Pool): number => priceUsd(b) / priceUsd(a) - 1;

/** A pool seeded on another chain at the home price: `usd` of depth per side. */
export function seedAt(home: Pool, usdPerSide: number, quoteUsd: number, fees: { buyFee: number; sellFee: number }): Pool {
  const p = priceUsd(home);
  return { tokens: usdPerSide / p, quote: usdPerSide / quoteUsd, quoteUsd, ...fees };
}
