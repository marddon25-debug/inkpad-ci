import "server-only";
import { CORE_TOKENS } from "../../starknet/constants";
import { sameAddress, snAddress } from "../../starknet/encode";

/**
 * What /api/starknet/swap does when the planner (lib/server/starknet/swap.ts) fails, so a quote never ends in a blank
 * box: a TRANSIENT failure (no node answered, every dry run timed out) is planned once more while the visitor's 8 s
 * budget allows; a pair with no route where one side is a live STARKPad bonding-curve token says so and names the
 * token (it trades on the pad until it graduates; no DEX has it yet), instead of "no route for that pair right now".
 */

/** A failure that says nothing about the pair: the network, not the market. */
export function isTransientQuoteError(e: unknown): boolean {
  const x = e as { status?: unknown; message?: unknown } | null;
  if (!x) return false;
  if (Number(x.status) === 503) return true;
  return /couldn't reach Starknet|network is slow|timed out|fetch failed|ECONNRESET|socket hang up/i.test(String(x.message ?? ""));
}

/** `plan()`, and once more after `pauseMs` when it failed transiently and started less than `budgetMs` ago. */
export async function planWithRetry<T>(plan: () => Promise<T>, opts: { budgetMs?: number; pauseMs?: number; now?: () => number } = {}): Promise<T> {
  const now = opts.now ?? Date.now;
  const t0 = now();
  try {
    return await plan();
  } catch (e) {
    if (!isTransientQuoteError(e) || now() - t0 > (opts.budgetMs ?? 3_500)) throw e;
    await new Promise((r) => setTimeout(r, opts.pauseMs ?? 300));
    return plan();
  }
}

export const NO_ROUTE = /^no route for that pair right now$/;

/** Pairs that quoted a route recently (any server path that planned one): a later "no route" for the same pair is the
 *  network, not the market. Held lib/server/starknet/swap.ts answers "no route" when every venue's leg timed out (its
 *  boxed() legs fall back to null), which reached the box as a final 400 (watchdog 2026-12-14: STRK -> USDC and
 *  STRK -> STARKPAD "no route" 18 times in 7 h, each in a slow spell). 30 min, bounded. */
export const ROUTED_RECENT_MS = 30 * 60_000;
const routed = new Map<string, number>();
// (either direction: a pool that routed one way exists the other way; a launch nobody bought answers its own message)
const pairKey = (sell: unknown, buy: unknown) => [snAddress(sell) ?? "", snAddress(buy) ?? ""].sort().join("|");
export function markRouted(sell: unknown, buy: unknown, now = Date.now()): void {
  const k = pairKey(sell, buy);
  routed.delete(k);
  routed.set(k, now);
  if (routed.size > 2_000) routed.delete(routed.keys().next().value!);
}
export function routedRecently(sell: unknown, buy: unknown, now = Date.now()): boolean {
  const at = routed.get(pairKey(sell, buy));
  return at !== undefined && now - at < ROUTED_RECENT_MS;
}
/** "no route" for a pair that routed recently becomes the transient 503 (planWithRetry plans once more; the box keeps its
 *  last price and asks again). Any other error passes through unchanged. */
export function noRouteAsSlow(e: unknown, sell: unknown, buy: unknown, now = Date.now()): unknown {
  if (!NO_ROUTE.test(String((e as Error)?.message ?? "")) || !routedRecently(sell, buy, now)) return e;
  return Object.assign(new Error("the network is slow to answer - try again in a moment"), { status: 503, expose: true, cause: e });
}
/** For tests. */
export const resetRoutedForTests = () => routed.clear();

/** For a "no route" failure: the error to show instead when one side is a STARKPad curve token still on its curve,
 *  else the same error. `curveOf` answers { symbol } for a token on its curve (not migrated), else null. */
export async function explainNoRoute(e: unknown, sell: unknown, buy: unknown, curveOf: (token: string) => Promise<{ symbol: string } | null>): Promise<unknown> {
  if (!NO_ROUTE.test(String((e as Error)?.message ?? ""))) return e;
  for (const raw of [buy, sell]) {
    const t = snAddress(raw);
    if (!t || CORE_TOKENS.some((c) => sameAddress(c.address, t))) continue;
    const c = await Promise.race([curveOf(t).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 1_500))]);
    if (c) return Object.assign(new Error(`${c.symbol || "This token"} still trades on its STARKPad bonding curve: buy or sell it on its token page until it graduates to a pool`), { status: 409, curveToken: t });
  }
  return e;
}

/** The live answer for explainNoRoute: the pad's own read. */
export async function curveOnPad(token: string): Promise<{ symbol: string } | null> {
  const { readCurve } = await import("./curve");
  const r = await readCurve(token);
  if (!r || r.curve.migrated) return null;
  const { tokenMeta } = await import("./tokens");
  const m = await tokenMeta(token).catch(() => null);
  return { symbol: m?.symbol ?? "" };
}
