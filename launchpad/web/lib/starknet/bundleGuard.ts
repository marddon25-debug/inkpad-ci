// The Starknet bundle desk's signing guard (pass 2, 2026-12-11, owner: "make things flexible and safe for the bundle ..
// safe and secure and super fast"). Bundle wallets sign with keys held in this tab and there is no human sheet per
// wallet, so EVERY call list a bundle wallet signs passes here first, and anything not provably what the user asked for
// is refused for that wallet with a plain reason (nothing is sent for it):
//
//  - the sign policy (lib/starknet/signPolicy.ts reviewCalls) must auto-approve the whole transaction (plan + the desk's
//    fee transfers), in its explicit bundle context: `feeCapBps` = the bundle fee + the app swap fee a plan carries, all
//    fee transfers of a token TOGETHER (never one 3% transfer per call), payouts to this wallet only (no linked addresses
//    on a trade), a narrow contract map (swap venues and curve pads only: no launch, bridge, vault or locker calls);
//  - only STRK and the bundle token move, and only approve / transfer / increase_allowance on them;
//  - what leaves the wallet in the asset it pays with is at most what the desk asked to spend (a server cannot inflate
//    the amount), and nothing at all leaves in the asset it receives;
//  - the minimum the chain enforces (calldata), in the asset received and paid to this wallet, is at least the floor the
//    desk computes ITSELF from the reviewed quote and the user's slippage (for curve tokens the quote is the pad's own
//    on-chain quote, read by the browser, not the server's number);
//  - one run at a time per wallet (a double click, a row click during a bulk run), and a sweep only to the user's own
//    connected wallet.
// Pure (imports only the pure sign policy): scripts/starknet-bundle-guard.test.mjs.
import { feltKey, reviewCalls, type ContractRole, type SignPolicy, type SnCallLike } from "./signPolicy";

const U128 = 1n << 128n;
const big = (v: unknown): bigint => { try { return BigInt(String(v)); } catch { return -1n; } };
const u256At = (d: readonly string[], i: number): bigint => {
  const lo = big(d[i]), hi = big(d[i + 1]);
  return lo < 0n || hi < 0n || lo >= U128 || hi >= U128 ? -1n : lo + (hi << 128n);
};
const TOKEN_FNS = new Set(["approve", "increase_allowance", "transfer"]);

/** The roles a bundle wallet may call: swap venues and curve pads, nothing else. */
export const BUNDLE_ROLES: readonly ContractRole[] = ["ekuboRouter", "avnu", "router", "curvePad"];
/** Tolerance on the floor (bps): rounding and a block of drift between the server's quote and the browser's chain read. */
export const FLOOR_TOL_BPS = 50;

/** The policy a bundle wallet signs under: itself only, the fee wallets (+ the referrer, fee rule only), the narrow
 *  contract map, the explicit bundle fee cap. `arrivals`: what a sell is guaranteed to receive (its fee comes out of it). */
export function bundlePolicy(p: { self: string; contracts: Readonly<Record<string, ContractRole>>; feeRecipients: readonly string[]; feeCapBps: number; linked?: readonly string[]; arrivals?: Record<string, bigint> }): SignPolicy {
  const contracts: Record<string, ContractRole> = {};
  for (const [a, r] of Object.entries(p.contracts)) if (BUNDLE_ROLES.includes(r)) contracts[a] = r;
  return { self: p.self, linked: p.linked ?? [], feeRecipients: p.feeRecipients, contracts, feeCapBps: p.feeCapBps, ...(p.arrivals ? { arrivals: p.arrivals } : {}) };
}

/** What leaves `self` in `asset` through these calls: approvals and transfers to anyone but `self`. -1n: malformed. */
export function outflow(calls: readonly SnCallLike[], self: string, asset: string): bigint {
  const me = feltKey(self), a = feltKey(asset);
  let sum = 0n;
  for (const c of calls) {
    if (feltKey(c.contract_address) !== a || !TOKEN_FNS.has(String(c.entry_point))) continue;
    const d = (c.calldata ?? []).map(String);
    if (d.length !== 3) return -1n;
    const v = u256At(d, 1);
    if (v < 0n) return -1n;
    if (String(c.entry_point) === "transfer" && feltKey(d[0]) === me) continue;
    sum += v;
  }
  return sum;
}

/** The minimum the chain enforces on what reaches `self` in `asset`, summed over the calls that carry one (curve buy /
 *  sell, AVNU, the StarkPad Router, Ekubo's clear_minimum_to_recipient). `curveQuote`: the pad's quote token (a curve
 *  sell pays it). 0n: no minimum at all. */
export function minimumTo(calls: readonly SnCallLike[], self: string, asset: string, roles: Readonly<Record<string, ContractRole>>, curveQuote: string): bigint {
  const me = feltKey(self), a = feltKey(asset);
  const role = new Map(Object.entries(roles).map(([k, v]) => [feltKey(k), v] as const));
  let sum = 0n;
  for (const c of calls) {
    const ro = role.get(feltKey(c.contract_address)), fn = String(c.entry_point), d = (c.calldata ?? []).map(String);
    let tok = "", min = -1n, to = "";
    if (ro === "curvePad" && fn === "buy_exact_in") { tok = feltKey(d[0]); min = u256At(d, 3); to = feltKey(d[5]); }
    else if (ro === "curvePad" && fn === "sell") { tok = feltKey(curveQuote); min = u256At(d, 3); to = me; }
    else if (ro === "avnu" && fn === "multi_route_swap") { tok = feltKey(d[3]); min = u256At(d, 6); to = feltKey(d[8]); }
    else if (ro === "router" && fn === "swap") { tok = feltKey(d[3]); min = u256At(d, 4); to = feltKey(d[6]); }
    else if (ro === "ekuboRouter" && fn === "clear_minimum_to_recipient") { tok = feltKey(d[0]); min = u256At(d, 1); to = feltKey(d[3]); }
    else continue;
    if (tok === a && to === me && min > 0n) sum += min;
  }
  return sum;
}

/** The floor the desk demands: the quote less the user's slippage less FLOOR_TOL_BPS, never 0 for a quote above 0. */
export function floorOf(expected: bigint, slipBps: number, tolBps = FLOOR_TOL_BPS): bigint {
  if (expected <= 0n) return 0n;
  const keep = BigInt(Math.max(0, 10_000 - Math.max(0, Math.round(slipBps)) - Math.max(0, Math.round(tolBps))));
  const f = (expected * keep) / 10_000n;
  return f > 0n ? f : 1n;
}

export type LegCheck = { ok: true; minOut: bigint; fee: bigint } | { ok: false; why: string };

/**
 * One wallet's trade, checked before it is estimated, signed or sent. `calls`: the server's plan; `feeCalls(fee)`: the
 * desk's own fee transfers for a fee (built by the caller, the same builder the send uses); `sellRaw`: what the desk
 * asked this wallet to spend (STRK on a buy, after the bundle fee; tokens on a sell); `expected`: the quote the floor
 * comes from (the pad's chain quote for curve tokens). On a buy the fee is fixed by the desk (`buyFee`); on a sell it is
 * `feeBps` of the minimum the calldata guarantees.
 */
export function checkTradeLeg(p: {
  side: "buy" | "sell"; self: string; token: string; strk: string; curveQuote: string;
  calls: readonly SnCallLike[]; sellRaw: bigint; expected: bigint; slipBps: number;
  buyFee: bigint; feeBps: number; feeCalls: (fee: bigint) => SnCallLike[];
  contracts: Readonly<Record<string, ContractRole>>; feeRecipients: readonly string[]; feeCapBps: number;
}): LegCheck {
  const pay = p.side === "buy" ? p.strk : p.token, get = p.side === "buy" ? p.token : p.strk;
  const allowed = new Set([feltKey(p.strk), feltKey(p.token)]);
  if (!p.calls.length) return { ok: false, why: "refused: the plan has no calls. Nothing was sent" };
  for (const c of p.calls) {
    const fn = String(c.entry_point);
    if (TOKEN_FNS.has(fn) && !allowed.has(feltKey(c.contract_address))) return { ok: false, why: "refused: the plan moves a token other than STRK and this one. Nothing was sent" };
    if (allowed.has(feltKey(c.contract_address)) && !TOKEN_FNS.has(fn)) return { ok: false, why: `refused: the plan calls ${fn.slice(0, 40)} on a token. Nothing was sent` };
  }
  const out = outflow(p.calls, p.self, pay);
  if (out < 0n) return { ok: false, why: "refused: an unusual approval or transfer in the plan. Nothing was sent" };
  if (out > p.sellRaw) return { ok: false, why: "refused: the plan spends more than this wallet was asked to. Nothing was sent" };
  if (outflow(p.calls, p.self, get) !== 0n) return { ok: false, why: "refused: the plan sends away the token this trade receives. Nothing was sent" };
  const min = minimumTo(p.calls, p.self, get, p.contracts, p.curveQuote);
  if (min <= 0n) return { ok: false, why: "refused: no minimum on what this wallet receives. Nothing was sent" };
  const floor = floorOf(p.expected, p.slipBps);
  if (p.expected <= 0n || min < floor) return { ok: false, why: "refused: the plan's minimum is below your slippage on the checked price. Nothing was sent" };
  const fee = p.side === "buy" ? p.buyFee : (min * BigInt(p.feeBps)) / 10_000n;
  const policy = bundlePolicy({ self: p.self, contracts: p.contracts, feeRecipients: p.feeRecipients, feeCapBps: p.feeCapBps, ...(p.side === "sell" ? { arrivals: { [feltKey(p.strk)]: min } } : {}) });
  const rv = reviewCalls([...p.calls, ...p.feeCalls(fee)], policy);
  if (!rv.auto) return { ok: false, why: `refused: ${(rv.reviews.find((x) => !x.ok)?.why ?? "a call STARKPad doesn't know").replace(/\.$/, "")}. Nothing was sent` };
  return { ok: true, minOut: min, fee };
}

/** A sweep's (or desk-wallet fund's) call list: the sign policy with only `own` as payees, and every call a plain transfer. */
export function checkOwnTransfers(p: { self: string; calls: readonly SnCallLike[]; own: readonly string[]; feeRecipients?: readonly string[]; feeCapBps?: number; contracts?: Readonly<Record<string, ContractRole>> }): { ok: true } | { ok: false; why: string } {
  if (!p.calls.length) return { ok: false, why: "nothing to send" };
  if (p.calls.some((c) => String(c.entry_point) !== "transfer")) return { ok: false, why: "refused: only transfers are allowed here. Nothing was sent" };
  const rv = reviewCalls(p.calls, { self: p.self, linked: p.own, feeRecipients: p.feeRecipients ?? [], contracts: {}, ...(p.feeCapBps !== undefined ? { feeCapBps: p.feeCapBps } : {}) });
  return rv.auto ? { ok: true } : { ok: false, why: `refused: ${(rv.reviews.find((x) => !x.ok)?.why ?? "an unknown call").replace(/\.$/, "")}. Nothing was sent` };
}

/** The collect destination: the connected Starknet wallet itself, nothing else. */
export function sweepDestinationOk(to: string, connected: string | null | undefined): boolean {
  const a = feltKey(to), b = feltKey(connected ?? "");
  return !!a && a !== "0x0" && a === b;
}

/** Legs whose rate (out per in) is far below the run's median: a single lowballed plan among honest ones. */
export function rateOutliers(legs: readonly { amountIn: bigint; out: bigint }[], tolBps = 2_000): number[] {
  const rates = legs.map((l) => (l.amountIn > 0n && l.out > 0n ? (l.out * 10n ** 18n) / l.amountIn : 0n));
  const ok = rates.filter((r) => r > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (ok.length < 3) return rates.map((r, i) => (r > 0n ? -1 : i)).filter((i) => i >= 0);
  const med = ok[Math.floor(ok.length / 2)];
  const floor = (med * BigInt(10_000 - tolBps)) / 10_000n;
  return rates.map((r, i) => (r < floor ? i : -1)).filter((i) => i >= 0);
}

/** The pad's quote, decoded: quote_buy_exact_in -> (tokens, ...) / quote_sell -> (?, gross, protocol, creator, net). */
export function decodeCurveQuote(side: "buy" | "sell", felts: readonly string[]): bigint {
  const at = side === "buy" ? 0 : 8;
  const v = u256At(felts.map(String), at);
  return v > 0n ? v : 0n;
}

/** Quotes older than this are not sent: the review must be answered within a minute of the prices it shows. */
export const PLAN_MAX_AGE_MS = 60_000;
export const planStale = (plannedAt: number, now: number = Date.now()): boolean => !(now - plannedAt <= PLAN_MAX_AGE_MS);

/** One run per wallet at a time (module state in the adapter): the wallets free to run now, and the ones already busy. */
export function claimWallets(busy: Set<string>, addrs: readonly string[]): { claimed: string[]; refused: string[] } {
  const claimed: string[] = [], refused: string[] = [];
  for (const a of addrs) {
    const k = feltKey(a);
    if (!k || busy.has(k) || claimed.includes(k)) refused.push(a);
    else { busy.add(k); claimed.push(k); }
  }
  return { claimed, refused };
}
export const releaseWallets = (busy: Set<string>, claimed: readonly string[]): void => { for (const k of claimed) busy.delete(k); };

/** Next nonce after a landed (succeeded or reverted) transaction signed at `used`: the desk's nonce cache. */
export function nextNonce(cache: Map<string, bigint>, address: string, used: bigint): void { cache.set(feltKey(address), used + 1n); }

/**
 * Door calls one bundle action costs, counted from the code paths (N wallets, all deployed; receipt polls through
 * /api/starknet/tx and the plan batch requests are not door calls). `cachedNonces`: the wallets' nonces are known from
 * this tab's own last landed sends. The plan's numbers come from here; scripts/starknet-bundle-guard.test.mjs pins it.
 */
export function doorCalls(action: "buy" | "sell" | "sweep", n: number, o: { curve?: boolean; cachedNonces?: boolean; pass?: 1 | 2 } = {}): { calls: number; sequential: number } {
  const agg = Math.ceil((2 * n) / 100), lanesRead = 3, lanesSend = 2;
  if ((o.pass ?? 2) === 1) {
    // pass 1: aggregate, then per wallet class hash (once per tab) + nonce + estimate + send (sweep: class hash +
    // estimate's own nonce read + estimate + execute's own nonce read + send), refresh aggregate after
    const per = action === "sweep" ? 5 : 4;
    return { calls: agg + per * n + agg, sequential: 1 + Math.ceil(((per - 1) * n) / lanesRead) + Math.ceil(n / lanesSend) + 1 };
  }
  // curve: the solo quotes, then (pass 2b) the batch's total + each "total minus me" quote, one more round trip
  const quotes = action !== "sweep" && o.curve ? Math.ceil(n / 50) + (n > 1 ? Math.ceil((n + 1) / 50) : 0) : 0;
  const nonces = o.cachedNonces ? 0 : n;
  const est = Math.ceil(n / 25);
  return { calls: agg + quotes + nonces + est + n + agg, sequential: 1 + (quotes ? (n > 1 ? 2 : 1) : 0) + Math.ceil(nonces / lanesRead) + Math.ceil(est / lanesRead) + Math.ceil(n / lanesSend) + 1 };
}

// ── pass 2b (2026-12-11, owner: "feels like others frontrun it"): the batch's own price impact ──
// Every wallet used to be quoted ALONE against the price before the batch. Sent together, they land in some order, and
// each one after the first pays the price the ones ahead of it moved: a wallet quoted alone at 3% slippage in a large
// batch reverts ("fail") once the batch ahead of it moved the price more than 3%, and widening the slippage to make it
// pass hands outsiders that room. The curve pad's minimum is now computed for the WORST position in this batch
// (every other wallet of the batch lands first): expected_k = Q(total) - Q(total - a_k), from the pad's own on-chain
// quotes, less the user's slippage. Any landing order then passes, and only the slippage is left for anyone else.

/** Worst-position expected output per leg from the pad's quotes of the batch total and of total minus each leg.
 *  null where either quote is missing; never above the leg's own solo quote when that is known. */
export function batchWorstExpected(total: bigint | null, rest: readonly (bigint | null)[], solo: readonly (bigint | null)[] = []): (bigint | null)[] {
  return rest.map((r, k) => {
    if (total === null || r === null || total <= r) return null;
    const w = total - r;
    const s = solo[k];
    return s !== null && s !== undefined && s > 0n && s < w ? s : w;
  });
}

/** Where each swap venue's call carries the receiving token, its u256 minimum and the recipient (as `minimumTo` reads). */
const SWAP_MIN_AT: Record<string, { fn: string; tok: number; min: number; to: number }> = {
  avnu: { fn: "multi_route_swap", tok: 3, min: 6, to: 8 },
  router: { fn: "swap", tok: 3, min: 4, to: 6 },
  ekuboRouter: { fn: "clear_minimum_to_recipient", tok: 0, min: 1, to: 3 },
};
/** The plan with its ONE swap-venue minimum (AVNU multi_route_swap, the StarkPad router's swap, Ekubo's
 *  clear_minimum_to_recipient) that pays `asset` to `self` set to `min`. null when there is no such call or more than one
 *  (then nothing is rewritten and the guard decides as before). Same rule as `withCurveMinimum`, for pool tokens
 *  (2026-12-11 live: 3 same-block buys on a thin pool, the 2nd and 3rd reverted CLEAR_AT_LEAST_MINIMUM on their solo
 *  minimums). */
export function withSwapMinimum<T extends SnCallLike>(calls: readonly T[], roles: Readonly<Record<string, ContractRole>>, self: string, asset: string, min: bigint): T[] | null {
  if (min <= 0n || min >= 1n << 256n) return null;
  const role = new Map(Object.entries(roles).map(([k, v]) => [feltKey(k), v] as const));
  const me = feltKey(self), a = feltKey(asset);
  const at = calls.map((c, i) => {
    const s = SWAP_MIN_AT[role.get(feltKey(c.contract_address)) ?? ""], d = (c.calldata ?? []).map(String);
    return s && String(c.entry_point) === s.fn && d.length > s.to && feltKey(d[s.tok]) === a && feltKey(d[s.to]) === me ? i : -1;
  }).filter((i) => i >= 0);
  if (at.length !== 1) return null;
  const c = calls[at[0]], s = SWAP_MIN_AT[role.get(feltKey(c.contract_address))!], d = (c.calldata ?? []).map(String);
  const nd = [...d.slice(0, s.min), "0x" + (min & ((1n << 128n) - 1n)).toString(16), "0x" + (min >> 128n).toString(16), ...d.slice(s.min + 2)];
  return calls.map((x, i) => (i === at[0] ? ({ ...x, calldata: nd } as T) : x));
}

/** Each leg's worst-position expectation from quotes of ANOTHER source than its own fill (pool tokens: the leg's fill is
 *  a dry run, the run quotes are the venue's): own × (Q(total) − Q(total − own amount)) / Q(own amount), never above
 *  `own`. null where a quote is missing, the leg's own fill is unknown, or the total quote is not above the rest. */
export function scaledWorstExpected(total: bigint | null, rest: readonly (bigint | null)[], single: readonly (bigint | null)[], own: readonly (bigint | null)[]): (bigint | null)[] {
  return rest.map((r, k) => {
    const o = own[k], one = single[k];
    if (total === null || r === null || one === null || one === undefined || one <= 0n || o === null || o === undefined || o <= 0n || total <= r) return null;
    const w = (o * (total - r)) / one;
    return w < o ? (w > 0n ? w : null) : o;
  });
}

/** The whole run's price impact in bps: its average rate (`qTotal` for `total` in) against the best solo rate of its legs
 *  (the smallest trades sit nearest the current price). null when either side is unknown. Shown before confirming. */
export function runImpactBps(total: bigint, qTotal: bigint | null, solo: readonly { amountIn: bigint; out: bigint }[]): number | null {
  if (qTotal === null || total <= 0n || qTotal <= 0n) return null;
  let best: { amountIn: bigint; out: bigint } | null = null;
  for (const l of solo) if (l.amountIn > 0n && l.out > 0n && (!best || l.out * best.amountIn > best.out * l.amountIn)) best = l;
  if (!best) return null;
  const bps = 10_000n - (qTotal * best.amountIn * 10_000n) / (total * best.out);
  return Number(bps < 0n ? 0n : bps);
}

/** The plan with its ONE curve-pad trade call's minimum set to `min` (buy_exact_in / sell: u256 at calldata[3..4]).
 *  null when the plan has no such call or more than one (then it is not rewritten and the guard decides as before). */
export function withCurveMinimum<T extends SnCallLike>(calls: readonly T[], roles: Readonly<Record<string, ContractRole>>, min: bigint): T[] | null {
  if (min <= 0n || min >= 1n << 256n) return null;
  const role = new Map(Object.entries(roles).map(([k, v]) => [feltKey(k), v] as const));
  const at = calls.map((c, i) => (role.get(feltKey(c.contract_address)) === "curvePad" && (String(c.entry_point) === "buy_exact_in" || String(c.entry_point) === "sell") ? i : -1)).filter((i) => i >= 0);
  if (at.length !== 1) return null;
  const c = calls[at[0]], d = (c.calldata ?? []).map(String);
  if (d.length < 5) return null;
  const lo = min & ((1n << 128n) - 1n), hi = min >> 128n;
  const nd = [...d.slice(0, 3), "0x" + lo.toString(16), "0x" + hi.toString(16), ...d.slice(5)];
  return calls.map((x, i) => (i === at[0] ? ({ ...x, calldata: nd } as T) : x));
}
