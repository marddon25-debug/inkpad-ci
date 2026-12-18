// PadFeeRouter (contracts/src/PadFeeRouter.sol, 2026-10-17): the app fee taken ATOMICALLY, in the same
// transaction as the trade, at the router's own on-chain `appFeeBps()` (owner-set, default 30, cap 100).
// And PlatformSupply (contracts/src/PlatformSupply.sol): pad v3.2's 1% of supply to the platform.
//
// This file is the PURE half (no wagmi): which router entry point a trade takes, which contract the
// wallet approves, the call's arguments, the net min-out, the fee shown, and the platform-supply
// status a token page shows. lib/client/feeRouter.ts does the chain reads; lib/client/exec.ts signs.
// Unset router / no bytecode / foreign fee recipient = none of this applies and the trade keeps
// today's path (the post-trade app-fee transfer).

export const PAD_FEE_ROUTER_MAX_BPS = 100;

const tradeFn = (name: string) => ({
  type: "function" as const,
  name,
  stateMutability: "nonpayable" as const,
  outputs: [{ type: "uint256" as const }],
});
const six = [
  { name: "venue", type: "address" },
  { name: "token", type: "address" },
  { name: "amountIn", type: "uint256" },
  { name: "minOut", type: "uint256" },
  { name: "to", type: "address" },
  { name: "deadline", type: "uint256" },
] as const;
const seven = [
  { name: "router", type: "address" },
  { name: "token", type: "address" },
  { name: "quote", type: "address" },
  { name: "amountIn", type: "uint256" },
  { name: "minOut", type: "uint256" },
  { name: "to", type: "address" },
  { name: "deadline", type: "uint256" },
] as const;

export const PAD_FEE_ROUTER_ABI = [
  { type: "function", name: "appFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { ...tradeFn("curveBuy"), inputs: six },
  { ...tradeFn("curveSell"), inputs: six },
  { ...tradeFn("v4Buy"), inputs: six },
  { ...tradeFn("v4Sell"), inputs: six },
  { ...tradeFn("v3Buy"), inputs: six },
  { ...tradeFn("v3Sell"), inputs: six },
  { ...tradeFn("v2Buy"), inputs: seven },
  { ...tradeFn("v2Sell"), inputs: seven },
] as const;

export const VENUE_FEE_ROUTER_ABI = [
  { type: "function", name: "feeRouter", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export const PLATFORM_SUPPLY_ABI = [
  { type: "function", name: "platformSupplyBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "platformSupplyOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint16" }] },
  { type: "function", name: "stamped", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "heldOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "release", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
/** `Launchpad.platformSupply()` (pad v3.2 only; older pads revert). */
export const PAD_PLATFORM_SUPPLY_ABI = [
  { type: "function", name: "platformSupply", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/** The four venue families the router wraps. */
export type FeeRouterVenue = "curve" | "v2" | "v4" | "v3";
export type Side = "buy" | "sell";

/** What lib/client/exec.ts knows about a trade, reduced to what the routing decision needs. */
export interface FeeRouteInput {
  onCurve: boolean;
  onPair: boolean;
  onV4: boolean;
  /** Pad v3.2 code (padV32). The curve goes through the router only on v3.2 (owner decision
   *  2026-10-17; rehearsed there). Live v3/v3.1 curves keep today's exempt path. */
  v32: boolean;
  directV2: boolean;
  /** A direct V2Launcher launch's buy-side dividend skim (V2DividendRouter). A buy through the fee
   *  router hits the pair directly and would skip it, so a skimming launch's BUYS keep today's path. */
  quoteSkimBps?: number;
  /** NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN=1: no app fee on a v3.2 pair / v4 pool. No router there either. */
  skipOnchain?: boolean;
}

/** Which router entry-point family carries this trade, or null = today's path. */
export function feeRouterVenue(c: FeeRouteInput, side: Side): FeeRouterVenue | null {
  if (c.directV2) {
    // An unread skim is treated as a skim: the buy keeps the dividend router.
    if (side === "buy" && (c.quoteSkimBps === undefined || c.quoteSkimBps > 0)) return null;
    return "v2";
  }
  if (c.onCurve) return c.v32 ? "curve" : null;
  if (c.skipOnchain && c.v32 && (c.onPair || c.onV4)) return null;
  if (c.onV4) return "v4";
  if (c.onPair) return "v2";
  return "v3";
}

export type FeeRouterFn =
  | "curveBuy" | "curveSell" | "v2Buy" | "v2Sell" | "v4Buy" | "v4Sell" | "v3Buy" | "v3Sell";

export function feeRouterFn(v: FeeRouterVenue, side: Side): FeeRouterFn {
  return `${v}${side === "buy" ? "Buy" : "Sell"}` as FeeRouterFn;
}

type Addr = `0x${string}`;

/** The addresses each family's first argument names. */
export interface FeeRouteTargets {
  /** the pad (curve) */
  pad: Addr;
  /** the pad's router: a PadV4Venue (v4) or a live pad's LaunchRouter (v3) */
  venue: Addr;
  /** the chain's Uniswap-v2-shape Router02 (v2) */
  v2Router: Addr;
  token: Addr;
  quote: Addr;
}

/** The exact argument tuple of the router call. */
export function feeRouterArgs(
  v: FeeRouterVenue,
  t: FeeRouteTargets,
  amountIn: bigint,
  minOut: bigint,
  to: Addr,
  deadline: bigint,
): readonly unknown[] {
  if (v === "v2") return [t.v2Router, t.token, t.quote, amountIn, minOut, to, deadline] as const;
  const first = v === "curve" ? t.pad : t.venue;
  return [first, t.token, amountIn, minOut, to, deadline] as const;
}

/** The contract the wallet must approve, and for what asset:
 *  buys: the ROUTER, for the quote (it pulls `amountIn` and takes the fee off it);
 *  curve / v2 / v3 sells: the ROUTER, for the tokens;
 *  v4 sells: the VENUE, for the tokens (`venue.sellFor` pulls straight from the seller). */
export function feeRouterApproval(v: FeeRouterVenue, side: Side, router: Addr, t: FeeRouteTargets): { asset: Addr; spender: Addr } {
  if (side === "buy") return { asset: t.quote, spender: router };
  return { asset: t.token, spender: v === "v4" ? t.venue : router };
}

/** Min-out for the router call: the slippage floor UNDER the simulated NET amount (every router entry
 *  point checks min-out on what the recipient walks away with, after the app fee). Never 0 for a
 *  positive quote. */
export function netMinOut(simNet: bigint, slippageBps: number): bigint {
  if (simNet <= 0n) throw new Error("This trade would return nothing at the current price - it was not sent.");
  const bps = BigInt(Math.max(0, Math.min(10_000, Math.round(slippageBps))));
  const m = (simNet * (10_000n - bps)) / 10_000n;
  return m > 0n ? m : 1n;
}

/** The app fee the router takes, in quote units: off the input on a buy (`amountIn * bps / 1e4`,
 *  floored, as `_takeIn`), off the proceeds on a sell, recovered from the NET the router returned
 *  (`_payOutNet`: fee = floor(gross * bps / 1e4), net = gross - fee) - display only. */
export function routerAppFee(side: Side, amountIn: bigint, net: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps <= 0 || bps >= 10_000) return 0n;
  if (side === "buy") return amountIn > 0n ? (amountIn * BigInt(bps)) / 10_000n : 0n;
  if (net <= 0n) return 0n;
  // the smallest gross with gross - floor(gross*bps/1e4) >= net (that map only steps by 0 or 1, so it
  // lands on `net` exactly): its fee is the one charged, to within 1 wei. Starts just under the answer.
  const b = BigInt(bps);
  const g0 = (net * 10_000n) / (10_000n - b);
  let gross = g0 > net + 2n ? g0 - 2n : net;
  while (gross - (gross * b) / 10_000n < net) gross += 1n;
  return gross - net;
}

/** The trade input the VENUE sees once the router has taken its fee (a buy), for display estimates. */
export function routerNetIn(side: Side, amountIn: bigint, bps: number): bigint {
  return side === "buy" ? amountIn - routerAppFee("buy", amountIn, 0n, bps) : amountIn;
}

/** A router is used only when its rate is a valid one (<= the contract's own cap) and its immutable
 *  fee recipient is one the app already pays (the override wallet or the trading pad's / launcher's
 *  on-chain `feeRecipient`). Anything else: today's path. */
export function feeRouterUsable(r: { bps: number; recipient: string | null | undefined }, accepted: (string | null | undefined)[]): boolean {
  if (!Number.isInteger(r.bps) || r.bps < 0 || r.bps > PAD_FEE_ROUTER_MAX_BPS) return false;
  const rec = (r.recipient ?? "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(rec) || /^0x0{40}$/.test(rec)) return false;
  return accepted.some((a) => !!a && a.toLowerCase() === rec);
}

const ADDR = /^0x[0-9a-fA-F]{40}$/;
/** A configured router address, or "" (unset, malformed, zero). */
export function cleanRouterAddress(raw: string | undefined | null): string {
  const s = (raw ?? "").trim();
  return ADDR.test(s) && !/^0x0{40}$/i.test(s) ? s : "";
}

// ───────────────────────────── platform supply (pad v3.2) ─────────────────────────────

export type PlatformSupplyState =
  /** the pad has no PlatformSupply, or this token was never stamped: show nothing */
  | "none"
  /** stamped at 0 bps: nothing went to the platform */
  | "zero"
  /** a curve launch's cut, held by PlatformSupply until graduation */
  | "held"
  /** graduated and still held: anyone can call `release(token)` */
  | "releasable"
  /** paid to the platform (a direct launch at once, or a curve released after graduation) */
  | "paid";

export const TOTAL_SUPPLY_WEI = 1_000_000_000n * 10n ** 18n;

/** The token page's status from the chain's own answers. */
export function platformSupplyState(p: { stamped: boolean; bps: number; held: bigint; graduated: boolean }): PlatformSupplyState {
  if (!p.stamped) return "none";
  if (p.held > 0n) return p.graduated ? "releasable" : "held";
  return p.bps > 0 ? "paid" : "zero";
}

/** May the "Release platform allocation" button be offered (and the tx sent)? Only when something is
 *  held AND the pad says graduated - `release` reverts NotGraduated before that, and is a no-op at 0. */
export function canReleasePlatformSupply(p: { stamped: boolean; bps: number; held: bigint; graduated: boolean }): boolean {
  return platformSupplyState(p) === "releasable";
}

/** The tokens a stamp of `bps` takes out of the fixed 1B supply. */
export function platformSupplyAmount(bps: number): bigint {
  return (TOTAL_SUPPLY_WEI * BigInt(Math.max(0, Math.round(bps)))) / 10_000n;
}

function pct(b: number): string {
  return `${(b / 100).toFixed(b % 100 === 0 ? 0 : b % 10 === 0 ? 1 : 2)}%`;
}

/** CREATE PAGE disclosure, before signing. `curve`: the cut is held until graduation. */
export function platformSupplyDisclosure(bps: number, curve: boolean): string {
  if (!(bps > 0)) return "No supply goes to the platform at launch on this pad.";
  return curve
    ? `${pct(bps)} of the supply goes to the platform at launch: held by the pad until graduation, then released to the platform.`
    : `${pct(bps)} of the supply goes to the platform at launch.`;
}

/** TOKEN PAGE status line for a stamped launch. */
export function platformSupplyStatusLine(state: PlatformSupplyState, bps: number): string | null {
  switch (state) {
    case "none": return null;
    case "zero": return "No supply went to the platform at this launch.";
    case "held": return `${pct(bps)} of the supply goes to the platform: held by the pad until graduation.`;
    case "releasable": return `${pct(bps)} of the supply is still held by the pad. The token graduated, so anyone can release it to the platform.`;
    case "paid": return `${pct(bps)} of the supply went to the platform.`;
  }
}
