// Pure pieces of the conditional-order watcher (no I/O, no server-only) so they can be unit-tested
// in plain Node (scripts/condition-watch.test.mjs). lib/server/live/conditions.ts drives them.
import { evaluateCondition, type ConditionInput, type ConditionOrder } from "./conditionTypes";

/** Watcher cadence: fast while anything is armed, slower (index read only) when idle. Sub-second end to
 *  end: a tick every 250 ms on a price at most PRICE_MAX_AGE_MS old (Arc blocks are ~0.5 s). The order
 *  store reads come from the per-machine KV cache, so a faster tick costs RPC price reads, not KV traffic. */
export const TICK_ARMED_MS = 250;
export const TICK_IDLE_MS = 1_000;
/** Oldest pool price a tick (or the ticket's "now") may compare against. */
export const PRICE_MAX_AGE_MS = 400;
export const nextTickDelay = (armedWallets: number, armedMs = TICK_ARMED_MS, idleMs = TICK_IDLE_MS): number => (armedWallets > 0 ? armedMs : idleMs);

/** lastPriceUsd is display-only: persist it at most this often (a write per tick per wallet is waste). */
export const DISPLAY_WRITE_MS = 15_000;

export interface PriceMcap { price: number; mcap: number }

/** One wallet's pass: evaluate every armed order against the observed prices. Mutates `orders` in
 *  place (the caller hands it a fresh snapshot) and reports whether anything worth persisting
 *  changed. Re-runnable on a new snapshot (kvMutate's CAS retry). */
export function tickWallet(
  orders: ConditionOrder[],
  priceOf: (token: string) => PriceMcap | undefined,
  now: number,
): { changed: boolean; fired: ConditionOrder[]; expired: number; armed: number; active: number } {
  let changed = false, expired = 0, armed = 0;
  const fired: ConditionOrder[] = [];
  for (const o of orders) {
    // a fired order no one executed expires at its deadline too (it stayed "triggered", and offered, forever)
    if (o.status === "triggered" && now >= o.expiresAt) { o.status = "expired"; o.updatedAt = now; changed = true; expired++; continue; }
    if (o.status !== "armed") continue;
    const pm = priceOf(o.token.toLowerCase()) ?? { price: 0, mcap: 0 };
    const e = evaluateCondition(o, pm.price, now, pm.mcap > 0 ? pm.mcap : undefined);
    if (e.reason === "expired") { o.status = "expired"; o.updatedAt = now; changed = true; expired++; continue; }
    if (pm.price > 0) {
      if (now - (o.updatedAt || 0) >= DISPLAY_WRITE_MS || !o.lastPriceUsd) { o.updatedAt = now; changed = true; }
      o.lastPriceUsd = pm.price;
      if (pm.mcap > 0) o.lastMcapUsd = pm.mcap;
    }
    if (e.peak != null && e.peak > (o.peak || 0)) { o.peak = e.peak; changed = true; }
    if (e.fire) { o.status = "triggered"; o.triggeredAt = now; o.reason = e.reason; o.updatedAt = now; changed = true; fired.push({ ...o }); continue; }
    armed++;
  }
  const active = orders.filter((o) => o.status === "armed" || o.status === "triggered").length;
  return { changed, fired, expired, armed, active };
}

/** Would this order fire on the very next tick at the current market? (UI warning.) */
export function triggersNow(input: ConditionInput, priceUsd: number, mcapUsd: number, now = Date.now()): boolean {
  if (!(priceUsd > 0) || input.kind === "dca" || input.kind === "trailing" || input.kind === "move") return false;
  const o = { ...input, id: "", maker: "", status: "armed", createdAt: now, updatedAt: now, expiresAt: now + 3_600_000 } as ConditionOrder;
  if (input.kind === "limit") o.trigger = input.side === "buy" ? "below" : "above";
  if (input.kind === "stop" && !o.trigger) o.trigger = input.side === "sell" ? "below" : "above";
  return evaluateCondition(o, priceUsd, now, mcapUsd > 0 ? mcapUsd : undefined).fire;
}

/** A sensible default trigger a little away from the market so a fresh ticket never fires on arm:
 *  stop-loss sell 10% below, breakout buy 10% above, limit buy 10% below, limit sell 10% above. */
export function defaultTrigger(kind: "stop" | "limit", side: "buy" | "sell", ref: number): number {
  if (!(ref > 0)) return 0;
  const below = kind === "stop" ? side === "sell" : side === "buy";
  return ref * (below ? 0.9 : 1.1);
}

/** USD price per whole token from a KyberSwap aggregator route summary for `tokens` whole tokens in
 *  → USDC out. Prefers Kyber's own mid price (amountInUsd); falls back to the executable out
 *  amount (USDC, 6 decimals) when it has at least 1000 base units (a dust out like "3" rounds the
 *  price by up to ~30%, so the caller retries with more tokens). 0 = no usable price. */
export function kyberRoutePrice(summary: { amountInUsd?: string; amountOut?: string } | null | undefined, tokens: number): number {
  if (!summary || !(tokens > 0)) return 0;
  const mid = Number(summary.amountInUsd);
  if (Number.isFinite(mid) && mid > 0) return mid / tokens;
  const out = Number(summary.amountOut) / 1e6;
  return Number.isFinite(out) && out >= 0.001 ? out / tokens : 0;
}
