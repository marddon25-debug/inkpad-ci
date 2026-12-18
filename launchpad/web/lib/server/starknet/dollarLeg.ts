// Stock route B, the dollar leg (Starknet USDC <-> Robinhood USDG): which provider + path carries one order.
// Owner, 2026-12-12: "make sure routes are safe and secured and super fast and cheap". docs/STOCK_ROUTE_B_GO.md,
// "Dollar leg policy". Pure: quotes come in from the provider adapters (Layerswap today, Rhino.fi once the owner has an
// account + API key), the policy comes from env, nothing here does I/O, so every rule is tested on plain objects
// (scripts/stock-route-b-dollar-leg.test.mjs). NOT wired into the order path yet: stockRouteB.ts still uses its own
// Layerswap-only pick (stockRouteBFunding.ts) until a Rhino adapter exists and both providers' probes have passed.

export type LegProvider = "layerswap" | "rhino";
export type LegSide = "buy" | "sell";

/** One provider's live answer for one order, normalised to 6-dp dollars. */
export interface LegQuote {
  provider: LegProvider;
  /** e.g. "USDC>USDG", "USDC>ETH>kyber>USDG", "ETH>USDG"; must match a probed path */
  path: string;
  side: LegSide;
  amountIn6: bigint;
  /** what the provider says it delivers, and the least it promises (its own slippage floor) */
  receive6: bigint;
  minReceive6: bigint;
  /** extra cost outside the provider's quote on our side (e.g. the Kyber ETH->USDG leg's expected loss), 6 dp */
  ourCost6?: bigint;
  /** the provider's own limits for this path, 6 dp */
  min6: bigint;
  max6: bigint;
  /** expected end-to-end seconds for this path (measured p90 when we have it, else the provider's average) */
  etaS: number;
  quotedAt: number;
  /** the address the provider will pay (Robinhood box / route, or the Starknet recipient for sales) */
  recipient: string;
}

export interface LegPolicy {
  /** a path is only used after a real $5 probe went through it in this direction: "provider:side:path" */
  probed: ReadonlySet<string>;
  maxEtaS: number;
  /** total cost cap: (amountIn - minReceive + ourCost) / amountIn, in bps */
  maxCostBps: number;
  quoteTtlMs: number;
  perOrderCap6: bigint;
  perDayCap6: bigint;
  /** expected recipient, lowercased; anything else is refused */
  recipient: string;
}

export interface LegReject { provider: LegProvider; path: string; why: string }
export interface LegPick { pick: LegQuote | null; rejected: LegReject[]; why?: string }

export const probeKey = (q: Pick<LegQuote, "provider" | "side" | "path">) => `${q.provider}:${q.side}:${q.path}`;

/** Worst-case cost of a quote in bps of the amount in (uses the provider's floor, not its optimistic receive). */
export function costBps(q: Pick<LegQuote, "amountIn6" | "minReceive6" | "ourCost6">): number {
  if (q.amountIn6 <= 0n) return Infinity;
  const lost = q.amountIn6 - q.minReceive6 + (q.ourCost6 ?? 0n);
  return Number((lost * 10_000n * 1000n) / q.amountIn6) / 1000;
}

/**
 * Pick the cheapest safe route. Order-level caps first (they refuse the order outright), then each quote is checked
 * on its own: probed, recipient, fresh, inside the provider's limits, ETA and cost bounds, sane floor. Among survivors:
 * the highest guaranteed delivery (minReceive - ourCost), then the faster one. Anything out of bounds just drops out,
 * which is the automatic fallback: Rhino over max or slow -> Layerswap, and the reverse.
 */
export function pickDollarLeg(quotes: readonly LegQuote[], amount6: bigint, usedToday6: bigint, policy: LegPolicy, now: number): LegPick {
  const rejected: LegReject[] = [];
  if (amount6 <= 0n) return { pick: null, rejected, why: "Nothing to send." };
  if (amount6 > policy.perOrderCap6) return { pick: null, rejected, why: `Above the per-order cap of $${dollars(policy.perOrderCap6)}.` };
  if (usedToday6 + amount6 > policy.perDayCap6) return { pick: null, rejected, why: `Today's route cap of $${dollars(policy.perDayCap6)} is used up; try again tomorrow.` };
  const ok: LegQuote[] = [];
  for (const q of quotes) {
    const no = (why: string) => rejected.push({ provider: q.provider, path: q.path, why });
    if (!policy.probed.has(probeKey(q))) { no("not probed"); continue; }
    if (q.amountIn6 !== amount6) { no("quoted for a different amount"); continue; }
    if (q.recipient.toLowerCase() !== policy.recipient.toLowerCase()) { no("recipient is not ours"); continue; }
    if (!(now - q.quotedAt >= 0 && now - q.quotedAt <= policy.quoteTtlMs)) { no("quote too old"); continue; }
    if (amount6 < q.min6 || amount6 > q.max6) { no(amount6 > q.max6 ? "above the provider's max" : "below the provider's min"); continue; }
    if (!(q.etaS > 0 && q.etaS <= policy.maxEtaS)) { no("too slow"); continue; }
    if (q.minReceive6 <= 0n || q.minReceive6 > q.receive6 || q.receive6 > amount6 + amount6 / 100n) { no("quote doesn't add up"); continue; }
    if (costBps(q) > policy.maxCostBps) { no("too expensive"); continue; }
    ok.push(q);
  }
  ok.sort((a, b) => {
    const da = a.minReceive6 - (a.ourCost6 ?? 0n), db = b.minReceive6 - (b.ourCost6 ?? 0n);
    return da === db ? a.etaS - b.etaS : da > db ? -1 : 1;
  });
  return ok.length ? { pick: ok[0], rejected } : { pick: null, rejected, why: "No route can carry this order safely right now: try a smaller amount or again shortly." };
}

const dollars = (v6: bigint) => (Number(v6) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 });

/** Defaults (GO doc): 60 s ETA, 1% worst-case cost, 15 s quote life, $1,000 per order, $10,000 per day per side. */
/** The flat bridge cost (USDC 6 dp) always accepted, whatever the order's size: covers Layerswap's fixed fee. */
export const LEG_FLAT_FEE_OK6 = 250_000n;
export const LEG_DEFAULTS = { maxEtaS: 60, maxCostBps: 100, quoteTtlMs: 15_000, perOrderCap6: 1_000_000_000n, perDayCap6: 10_000_000_000n } as const;

/** Policy from env (server only). STOCK_LEG_PROBED is a comma list of "provider:side:path" that passed a $5 probe;
 *  empty = no route is usable, which is the safe default before the probes run. Bad numbers fall back to defaults,
 *  and env can only tighten the caps, never loosen them past the defaults' hard bounds. */
export function legPolicyFromEnv(recipient: string, env: Record<string, string | undefined> = process.env): LegPolicy {
  const num = (k: string, d: number, hi: number) => { const v = Number(env[k]); return Number.isFinite(v) && v > 0 ? Math.min(v, hi) : d; };
  const usd6 = (k: string, d: bigint) => { const v = Number(env[k]); return Number.isFinite(v) && v > 0 ? (BigInt(Math.floor(v * 1e6)) < d ? BigInt(Math.floor(v * 1e6)) : d) : d; };
  const probed = new Set((env.STOCK_LEG_PROBED ?? "").split(",").map((s) => s.trim()).filter((s) => /^(layerswap|rhino):(buy|sell):[A-Za-z0-9>]+$/.test(s)));
  return {
    probed,
    maxEtaS: num("STOCK_LEG_MAX_ETA_S", LEG_DEFAULTS.maxEtaS, 120),
    maxCostBps: num("STOCK_LEG_MAX_COST_BPS", LEG_DEFAULTS.maxCostBps, 150),
    quoteTtlMs: num("STOCK_LEG_QUOTE_TTL_MS", LEG_DEFAULTS.quoteTtlMs, 30_000),
    perOrderCap6: usd6("STOCK_LEG_ORDER_CAP_USD", LEG_DEFAULTS.perOrderCap6),
    perDayCap6: usd6("STOCK_LEG_DAY_CAP_USD", LEG_DEFAULTS.perDayCap6),
    recipient: recipient.toLowerCase(),
  };
}

/** Hard bounds on the provider leg of a live order (used by stockRouteB.ts at quote AND confirm, buys and sales):
 *  expected cost (amount in - expected receive) at most STOCK_LEG_MAX_COST_BPS (default 1%, never above 1.5%), and the
 *  provider's own ETA at most STOCK_LEG_MAX_ETA_S (default 60 s, never above 120 s). A provider that turns slow or
 *  expensive refuses the order instead of carrying it. Returns the refusal text, or null when the leg is in bounds. */
export function legOutOfBounds(leg: { amountIn6: bigint; receive6: bigint; etaS: number }, env: Record<string, string | undefined> = process.env): string | null {
  const p = legPolicyFromEnv("0x0", env);
  if (leg.amountIn6 <= 0n || leg.receive6 <= 0n) return "The bridge quote is empty: try again shortly.";
  if (!(leg.etaS > 0 && leg.etaS <= p.maxEtaS)) return `The bridge is slow right now (about ${Math.round(leg.etaS)} s): try again shortly.`;
  const lost = leg.amountIn6 > leg.receive6 ? leg.amountIn6 - leg.receive6 : 0n;
  // 2026-12-14 live: Layerswap's sale leg charges a flat ~$0.12 plus ~0.1%, so a 1% bound refused every sale under ~$13
  // while the smallest sale is $5. A flat fee is not "expensive": the bound is the larger of the percentage and a small
  // flat allowance (LEG_FLAT_FEE_OK6, $0.25); a provider that turns expensive is still refused at any size.
  const pctOver = Number((lost * 100_000n) / leg.amountIn6) / 10 > p.maxCostBps;
  if (pctOver && lost > LEG_FLAT_FEE_OK6) return "The bridge is expensive right now: try again shortly or a larger amount.";
  return null;
}
