/**
 * Paying for a Starknet token from another chain (pure; shared by the bridge-in engine, the token
 * page's "Pay from another chain" box and their tests).
 *
 * A route into Starknet is up to: a source-chain swap, the bridge (Layerswap or Circle CCTP), and
 * an ARRIVAL SWAP on Starknet (AVNU) into the token the user asked for. STARKPad takes ONE
 * platform fee per route, in exactly one of three places:
 *   - "source":  a `fee` leg, a transfer on the source EVM chain;
 *   - "starknet": an `snfee` leg, a transfer of what arrived on Starknet;
 *   - "arrival":  the arrival swap itself (it is planned with purpose "bridge-in", which ALWAYS
 *                 charges the bridge's fee inside the swap), so a route with an `avnu` leg must
 *                 carry no `fee` / `snfee` leg at all.
 * A route charging in two places is a double charge: it is never offered.
 */
import { arrivedAmount } from "./arrival";

export interface PayLeg { kind: string; bps?: number; amount?: string | number; out?: string; sell?: string; buy?: string; sellSymbol?: string; buySymbol?: string; refuel?: { amount: number; symbol: string } }
export interface PayRoute { id: string; legs: PayLeg[]; receive: string; outputUsd: number; starknetSigner?: boolean }

export type FeePlace = "source" | "starknet" | "arrival";

/** Where a route charges STARKPad's platform fee (one entry per charge). `feeBps` is the plan's
 *  platform rate: 0 = the fee is off, so the arrival swap charges nothing either. */
export function feeCharges(route: { legs: PayLeg[] }, feeBps: number): FeePlace[] {
  const out: FeePlace[] = [];
  for (const l of route.legs) {
    if (l.kind === "fee") out.push("source");
    else if (l.kind === "snfee") out.push("starknet");
  }
  // Every arrival swap carries the bridge's fee; one route has at most one (the planner's shape),
  // but each one counts.
  if (feeBps > 0) for (const l of route.legs) if (l.kind === "avnu") out.push("arrival");
  return out;
}

/** True when the route charges the platform fee at most once (exactly once when it is on). */
export const chargesOnce = (route: { legs: PayLeg[] }, feeBps: number) => {
  const n = feeCharges(route, feeBps).length;
  return feeBps > 0 ? n === 1 : n === 0;
};

/** The platform fee in raw units of what it is taken from, rounded DOWN (never more than bps). */
export const platformFeeOf = (raw: bigint, bps: number) => (raw > 0n && bps > 0 ? (raw * BigInt(bps)) / 10_000n : 0n);

/**
 * The routes to offer, in order: double-charging routes dropped; without a Starknet signer
 * (MetaMask / Phantom only, no Starknet wallet or STARKPad account yet), routes that finish
 * without a Starknet signature come first, but only when they land within 2% of the best (never
 * steer anyone into a worse price just to skip a Starknet wallet).
 */
export function selectPayRoutes<T extends PayRoute & { breakdown?: { label: string }[] }>(routes: T[], o: { hasStarknetSigner: boolean; feeBps?: number }): T[] {
  // (no rate from the API: each route's own fee leg / breakdown line says it)
  const ok = routes.filter((r) => chargesOnce(r, routeFeeBps(r, o.feeBps)));
  if (o.hasStarknetSigner || !ok.length) return ok;
  const worth = (x: T) => (x.outputUsd > 0 ? x.outputUsd : Number(x.receive));
  const best = Math.max(...ok.map(worth));
  const near = (x: T) => worth(x) >= best * 0.98;
  return [...ok.filter((x) => !x.starknetSigner && near(x)), ...ok.filter((x) => x.starknetSigner || !near(x))];
}

/** The plan's platform rate, read from the route itself when the API didn't say (fee leg bps,
 *  else a "Platform fee (1%)" breakdown line); 0 when neither is there. */
export function routeFeeBps(route: { legs: PayLeg[]; breakdown?: { label: string }[] }, planBps?: number): number {
  if (typeof planBps === "number" && planBps >= 0) return planBps;
  const leg = route.legs.find((l) => (l.kind === "fee" || l.kind === "snfee") && l.bps);
  if (leg?.bps) return leg.bps;
  const m = route.breakdown?.map((b) => /^Platform fee \(([\d.]+)%\)/.exec(b.label)).find(Boolean);
  return m ? Math.round(Number(m[1]) * 100) : 0;
}

export interface ArrivalPlan { sell: string; buy: string; amount: bigint; expectedOut: bigint; partial: boolean }

/**
 * The arrival swap for what THIS bridge delivered: the receiving wallet's balance now less its
 * balance before the bridge started, capped at the planned amount (tokens the wallet already held
 * are never sold). The expected output scales with it. null = nothing has arrived yet.
 */
export function arrivalPlan(leg: PayLeg, bal: { before: bigint; now: bigint }): ArrivalPlan | null {
  if (leg.kind !== "avnu" || !leg.sell || !leg.buy || !leg.amount) return null;
  const planned = BigInt(String(leg.amount));
  const amount = arrivedAmount(bal.now, bal.before, planned);
  if (amount <= 0n || planned <= 0n) return null;
  const out = BigInt(leg.out ?? "0");
  return { sell: leg.sell, buy: leg.buy, amount, expectedOut: (out * amount) / planned, partial: amount < planned };
}

/** The arrival swap's slippage (bps): the bound on the fresh quote AND the room the planned output is allowed to drift. */
export const ARRIVAL_SLIPPAGE_BPS = 100;

/**
 * Price protection for the arrival swap (snap12 audit M2): the fresh plan's minimum must not be below what the route
 * PLANNED for what arrived (arrivalPlan's expectedOut), after the swap's own fee and the user's slippage. A bridge can
 * take 15 s to hours: a price that moved more than that is never taken silently; the caller stops and asks
 * ("Price moved: swap now / keep USDC"), and the arrived tokens stay in the wallet. Pure.
 */
export function arrivalPriceCheck(a: ArrivalPlan, fresh: { minimum: bigint; fill?: bigint; feeBps?: number }, slippageBps: number = ARRIVAL_SLIPPAGE_BPS): { ok: boolean; floor: bigint; minimum: bigint; movedPct: number } {
  const fee = BigInt(Math.max(0, Math.min(10_000, Math.round(fresh.feeBps ?? 0))));
  const slip = BigInt(Math.max(0, Math.min(10_000, Math.round(slippageBps))));
  const floor = (((a.expectedOut * (10_000n - fee)) / 10_000n) * (10_000n - slip)) / 10_000n;
  // The fresh EXPECTED fill is what moved; its minimum already has the slippage taken off, so comparing the minimum
  // with a floor that also has it taken off stopped on any move at all (audit 2026-12-07 A3). `fill` when known.
  const got = fresh.fill !== undefined && fresh.fill > 0n ? fresh.fill : fresh.minimum;
  const ok = floor <= 0n || got >= floor;
  const movedPct = floor > 0n ? (Number(floor - got) / Number(floor)) * 100 : 0;
  return { ok, floor, minimum: fresh.minimum, movedPct: ok ? 0 : movedPct };
}

/** A run's one-line status. Owner rule: a trade shows only after its receipt, so until the last
 *  leg has LANDED this is a status ("Sent", "Bridging", "Swapping"), never a trade. */
export type PayStage = "idle" | "signing" | "sent" | "bridging" | "arriving" | "moved" | "swapping" | "done" | "failed";
export function payStage(steps: { state: "next" | "now" | "done" | "fail" }[], legs: PayLeg[], done: boolean): PayStage {
  if (done) return "done";
  if (steps.some((s) => s.state === "fail")) return "failed";
  const i = steps.findIndex((s) => s.state === "now");
  if (i < 0) return steps.some((s) => s.state === "done") ? "sent" : "idle";
  const k = legs[i]?.kind;
  if (k === "avnu") return steps[i - 1]?.state === "done" ? "swapping" : "arriving";
  if (k === "layerswap" || k === "cctp" || k === "cctpMint") return "bridging";
  return "signing";
}
export const STAGE_TEXT: Record<PayStage, string> = {
  idle: "",
  signing: "Confirm in your wallet",
  sent: "Sent - not a trade until it lands",
  bridging: "Bridging to Starknet…",
  arriving: "Landing on Starknet…",
  moved: "Price moved - your choice",
  swapping: "Swapping into the token…",
  done: "Arrived",
  failed: "Stopped",
};

/**
 * Valuing what arrives (2026-12-07, measured): a cheap token's USD price was read from a quote of
 * ONE whole token into 6-decimal USDC. For STARKPAD (~$0.000058) that is 52 raw USDC units: two
 * significant digits, after the pool's sell-side fee, so $100 in showed ≈ $86.5 out while the
 * same tokens were worth ≈ $96.9 at the pool's mid (bid $0.0000576, ask $0.0000589). A price
 * worth fewer than 1,000 raw USDC units per token is that dust read: re-priced from a real quote.
 */
export const dustPriced = (usdPerToken: number) => usdPerToken > 0 && usdPerToken * 1e6 < 1_000;

/** The route's value at a better price for its received token: outputUsd and the platform-fee
 *  lines taken in that token scale by precise/implied; feeUsd is re-summed from the lines. */
export function revalueRoute<T extends { outputUsd: number; inputUsd?: number; receive: string; receiveDecimals: number; feeUsd: number; legs: PayLeg[]; breakdown?: { label: string; usd: number; kind: string }[] }>(route: T, precise: number): T {
  const units = Number(route.receive) / 10 ** route.receiveDecimals;
  if (!(precise > 0) || !(units > 0) || !(route.outputUsd > 0)) return route;
  // The STRK gas top-up, if any, is part of outputUsd at its own price: taken out before the implied token price and
  // added back after (audit 2026-12-07 A5: it inflated `implied` and was then dropped from "You receive $").
  // (the router's "Gas on arrival: N STRK" line carries the top-up's USD, router.ts)
  const refuelUsd = (route.breakdown ?? []).filter((b) => b.kind === "convert" && /^Gas on arrival: .* STRK$/.test(b.label)).reduce((a, b) => a + (b.usd > 0 ? b.usd : 0), 0);
  const tokenUsd = route.outputUsd - refuelUsd;
  if (!(tokenUsd > 0)) return route;
  const implied = tokenUsd / units;
  const k = precise / implied;
  const outputUsd = units * precise + refuelUsd;
  const inTarget = route.legs.some((l) => l.kind === "avnu" || l.kind === "snfee");
  let breakdown = route.breakdown?.map((b) => (inTarget && b.kind === "fee" && /^Platform fee/.test(b.label) ? { ...b, usd: b.usd * k } : b));
  // Price impact shown consistently (snap12 audit L3): at the new price, the arrival swap's line is what the amount
  // lost that no other "taken from the amount" line explains (impact + its pool fees), so "You receive $" plus the
  // lines add up to what was sent, and a thin pool's impact shows in the breakdown and the price-impact warning
  // (lib/starknet/bridgeFeeShare.ts bridgeCostNote: a swap line, so the advice is a smaller amount, not a larger one).
  const isArrival = (b: { label: string; kind: string }) => b.kind === "swap" && / on Starknet \(AVNU\)$/.test(b.label);
  if (breakdown && route.inputUsd && route.inputUsd > 0 && route.legs.some((l) => l.kind === "avnu") && breakdown.some(isArrival)) {
    const explained = breakdown.filter((b) => (b.kind === "fee" || b.kind === "swap") && !isArrival(b)).reduce((a, b) => a + b.usd, 0);
    const residual = Math.max(0, route.inputUsd - outputUsd - explained);
    let first = true;
    breakdown = breakdown.map((b) => (isArrival(b) ? { ...b, usd: first ? ((first = false), residual) : 0 } : b));
  }
  const itemised = (breakdown ?? []).filter((b) => b.kind !== "convert").reduce((a, b) => a + b.usd, 0);
  return { ...route, outputUsd, breakdown, feeUsd: itemised > 0 ? itemised : route.feeUsd };
}

// ── Gas for the Starknet steps (owner 2026-12-08: a buy from another chain must never strand) ────────────────────
// A route that ends with a Starknet step (the arrival swap, STARKPad's fee transfer, a Circle mint the user submits)
// is signed by the receiving account, which pays Starknet's network fee in STRK. A new account holds none: the bridge
// must bring it (Layerswap's gas top-up, delivered as STRK next to the tokens), or the route is not started at all.

/** STRK (raw, 18 decimals) the receiving account needs to sign a route's Starknet steps itself: creating the account
 *  on its first transaction plus the swap, with room. Measured 2026-12-08 over 330 mainnet blocks: an AVNU swap
 *  costs 0.39-0.81 STRK (median 0.65, p90 0.81), an Ekubo-only swap about 0.25, creating the account 0.024. The
 *  old 0.3 STRK floor let a wallet through that could not pay for the swap it was about to sign. */
export const ARRIVAL_GAS_FLOOR_RAW = 15n * 10n ** 17n;
/** Below this (raw) the bridge's gas top-up stays on, whatever else tops the wallet up later: 5 STRK, the reserve
 *  a wallet keeps for its next trades (lib/starknet/payWith.ts STRK_RESERVE_RAW). */
export const GAS_TOPUP_BELOW_RAW = 5n * 10n ** 18n;

/** STRK the route itself delivers as gas (raw): the bridge's top-up, when it arrives as STRK. */
export function routeGasTopUp(route: { legs: PayLeg[] }): bigint {
  let sum = 0n;
  for (const l of route.legs) {
    const r = l.kind === "layerswap" ? l.refuel : undefined;
    if (r && /^STRK$/i.test(r.symbol) && Number.isFinite(r.amount) && r.amount > 0) sum += BigInt(Math.floor(r.amount * 1e6)) * 10n ** 12n;
  }
  return sum;
}

/** True when the receiving account can pay for the route's Starknet steps: the route has none, or the account's STRK
 *  plus what the route brings reaches the floor. An unread balance (null) counts as none: never assumed. */
export function arrivalGasOk(route: { legs: PayLeg[]; starknetSigner?: boolean }, strkRaw: bigint | null, floor: bigint = ARRIVAL_GAS_FLOOR_RAW): boolean {
  if (!route.starknetSigner) return true;
  return (strkRaw ?? 0n) + routeGasTopUp(route) >= floor;
}

/** The same routes, the ones the account can finish first (order otherwise kept). */
export function gasFirst<T extends { legs: PayLeg[]; starknetSigner?: boolean }>(routes: T[], strkRaw: bigint | null): T[] {
  return [...routes.filter((r) => arrivalGasOk(r, strkRaw)), ...routes.filter((r) => !arrivalGasOk(r, strkRaw))];
}

/** The gas top-up's default for a receiving wallet: on while it holds under 5 STRK (unread = on). */
export const wantsGasTopUp = (strkRaw: bigint | null): boolean => strkRaw === null || strkRaw < GAS_TOPUP_BELOW_RAW;
