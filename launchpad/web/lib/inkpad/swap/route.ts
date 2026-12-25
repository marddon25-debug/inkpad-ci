// How a trade gets from ETH to a token and back, and the bytes for it. Three kinds of way:
//
//   uni    Uniswap's own router on Ink, one confirmation. Buy: ETH in, the site's fee, the pools one after another, the tokens
//          go to the buyer. Sell: the tokens, the pools, the site's fee, ETH goes to the seller. A token is allowed once, to
//          Uniswap's one-approval contract, which takes only from whoever calls it; through Permit2 it would be allowed twice,
//          and the second time again every 30 days. The fee is paid in ETH, and so is a seller: the wrapped ETH that some pools
//          are held in (this pad's too) never leaves the router. Some tokens are only traded against another coin, so a way
//          may have several pools. Calamari is a second house with a router of the same make (houses.ts): the same words, one
//          of them longer, and most of its tokens may only be paid into a pool after the swap.
//   v2     the router of one of Ink's smaller exchanges, for tokens that live only there.
//   curve  a pad token before its pool opens: the pad's curve, which trades wrapped ETH, through the site's fee router.
//
// Pure: it only encodes. Tested in scripts/inkpad-swap.test.mjs, and every kind was bought and sold on Ink by simulation
// (nothing signed).
import { encodeAbiParameters, encodeFunctionData, encodePacked, maxUint256, type Address, type Hex } from "viem";
import { ALLOW_MAX, ALLOW_SECONDS, PERMIT2, PERMIT2_ABI, SWAP_PROXY, SWAP_PROXY_ABI, UNI_ROUTER_ABI, type PoolKey, type SiteFee } from "../oneStep";
import { doorsOf, type House } from "./houses";

/** ETH itself, as Uniswap v4 names it. */
export const ETH: Address = "0x0000000000000000000000000000000000000000";
export const WETH: Address = "0x4200000000000000000000000000000000000006";

export type Hop = { v: 4; key: PoolKey } | { v: 3; pool: Address; a: Address; b: Address; fee: number };
/** From ETH to the token; a sale walks it the other way. */
export type Route =
  | { via: "uni"; token: Address; hops: readonly Hop[]; /** whose pools they are, all of them; none named = Uniswap's */ house?: House; /** its sales swap first and pay the pool afterwards, as its pools ask for */ after?: boolean; /** it ends in the token's own pool, the one whose price the page shows */ main?: boolean; /** next to nothing stands in its pool beside the token's own one (market.ts slightOnes) */ slight?: boolean; /** some transfers of this token arrive short */ taxed?: boolean; /** its sales go through Permit2 (two allowances): the token takes no other way, or the wallet has given both already */ permit2?: boolean }
  | { via: "v2"; token: Address; router: Address; pair: Address; path: readonly Address[] }
  | { via: "curve"; token: Address; pad: Address; router: Address };
export interface Order {
  side: "buy" | "sell"; /** ETH paid, or tokens sold */ amount: bigint; /** the least that must arrive, after every fee */ minOut: bigint; fee: SiteFee; deadline: bigint;
  /** a buy: the least the wallet must hold afterwards. The floor above is counted by the pool; a token can keep a part of it on the way. */ holdAtLeast?: bigint; who: Address;
}
export interface Call { to: Address; data: Hex; value: bigint }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const KEY = [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] as const;
const SWAP_IN = [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: KEY }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "hookData", type: "bytes" }] }] as const;
/** The same for a newer router: with the least price of this step, 0 = none. (The floor is on the whole way, not on its steps.) */
const SWAP_IN_NEWER = [{ type: "tuple", components: [{ name: "poolKey", type: "tuple", components: KEY }, { name: "zeroForOne", type: "bool" }, { name: "amountIn", type: "uint128" }, { name: "amountOutMinimum", type: "uint128" }, { name: "minHopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }] as const;
const AU = [{ type: "address" }, { type: "uint256" }] as const, AAU = [{ type: "address" }, { type: "address" }, { type: "uint256" }] as const, AUB = [{ type: "address" }, { type: "uint256" }, { type: "bool" }] as const;
const V3_IN = [{ type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "bytes" }, { type: "bool" }] as const;
// the router's commands, and the actions of its v4 command
const V3 = "00", SWEEP = "04", PORTION = "06", WRAP = "0b", UNWRAP = "0c", HOLDS = "0e", V4 = "10";
const SWAP = "06", SETTLE = "0b", TAKE = "0e";
// its own words: "whoever called", "the router itself", "all it holds", "all that is open"
const CALLER: Address = "0x0000000000000000000000000000000000000001", ITSELF: Address = "0x0000000000000000000000000000000000000002";
const HELD = 1n << 255n, OPEN = 0n;
type Part = readonly [code: string, input: Hex];
const codes = (parts: readonly Part[]): Hex => `0x${parts.map((p) => p[0]).join("")}`;

/** The two coins of a pool. */
export const coinsOf = (h: Hop): readonly [Address, Address] => (h.v === 4 ? [h.key.currency0, h.key.currency1] : [h.a, h.b]);
/** The coin that comes out when `coin` goes in. */
export function across(h: Hop, coin: Address): Address {
  const [a, b] = coinsOf(h);
  if (same(a, coin)) return b;
  if (same(b, coin)) return a;
  throw new Error("This pool does not hold that coin.");
}
const isEth = (c: Address) => same(c, ETH) || same(c, WETH);

interface Leg { hop: Hop; from: Address; to: Address }
/** The pools in the order they are used, each with the coin that goes in and the one that comes out. Walked back from the
 *  token, which every way ends with; where one pool hands over ETH and the next one wants it wrapped, both names are kept. */
export function legsOf(route: Extract<Route, { via: "uni" }>, side: "buy" | "sell"): Leg[] {
  const back: Leg[] = [];
  let coin = route.token;
  for (const hop of [...route.hops].reverse()) {
    const from = coinsOf(hop).find((c) => same(c, coin)) ?? (back.length && isEth(coin) ? coinsOf(hop).find(isEth) : undefined);
    if (!from) throw new Error("These pools do not hand over the same coin.");
    coin = across(hop, from);
    back.push({ hop, from, to: coin });
  }
  if (!back.length || !isEth(coin)) throw new Error("This way does not begin with ETH.");
  return side === "sell" ? back : back.reverse().map((l) => ({ hop: l.hop, from: l.to, to: l.from }));
}

/** The router a trade runs in. */
export const routerOf = (r: Route): Address => (r.via === "uni" ? doorsOf(r.house).router : r.router);

/** The pools that may take less than the router hands them, and the coin the rest is in: a v3 pool stops where its money ends, and
 *  what it did not take would stay in the router for whoever calls it next. (A v4 pool turns such a trade back as a whole, and
 *  through Permit2 what a seller's first pool does not take never leaves the wallet.) A v4 pool that is paid after the swap is
 *  only paid what it took: there as well the rest of a seller's tokens is still in the router. */
export const restOf = (route: Route, side: "buy" | "sell"): { coin: Address; pool: Address }[] =>
  route.via !== "uni" ? [] : legsOf(route, side).flatMap((l, i) => (l.hop.v === 3 ? (side === "buy" || i > 0 || !route.permit2 ? [{ coin: l.from, pool: l.hop.pool }] : [])
    : side === "sell" && i === 0 && route.after && !route.permit2 ? [{ coin: l.from, pool: doorsOf(route.house).manager }] : []));

/** Neighbours that one command of the router can do: v4 pools handing over the very same coin, or v3 pools. */
function groups(legs: readonly Leg[]): Leg[][] {
  const out: Leg[][] = [];
  for (const l of legs) {
    const last = out.at(-1)?.at(-1);
    if (last && last.hop.v === l.hop.v && same(last.to, l.from)) out.at(-1)!.push(l); else out.push([l]);
  }
  return out;
}

const swap = (l: Leg, amountIn: bigint, min: bigint, newer: boolean): Part => {
  const { key } = l.hop as { key: PoolKey }, does = { poolKey: key, zeroForOne: same(key.currency0, l.from), amountIn, amountOutMinimum: min, hookData: "0x" } as const;
  return [SWAP, newer ? encodeAbiParameters(SWAP_IN_NEWER, [{ ...does, minHopPriceX36: 0n }]) : encodeAbiParameters(SWAP_IN, [does])];
};
const v4 = (parts: readonly Part[]): Part => [V4, encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [codes(parts), parts.map((p) => p[1])])];
const path = (g: readonly Leg[]): Hex => encodePacked(["address", ...g.flatMap(() => ["uint24", "address"])] as never, [g[0].from, ...g.flatMap((l) => [(l.hop as { fee: number }).fee, l.to])] as never);

const V2_ROUTER = [
  { type: "function", name: "swapExactETHForTokensSupportingFeeOnTransferTokens", stateMutability: "payable", inputs: [{ type: "uint256" }, { type: "address[]" }, { type: "address" }, { type: "uint256" }], outputs: [] },
  { type: "function", name: "swapExactTokensForETHSupportingFeeOnTransferTokens", stateMutability: "nonpayable", inputs: [{ type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "address" }, { type: "uint256" }], outputs: [] },
] as const;

const six = [{ type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address" }, { type: "uint256" }] as const;
/** The site's fee router on a curve: (pad, token, amount, least, to, deadline). It takes only from whoever calls it. */
export const CURVE_ROUTER = [
  { type: "function", name: "curveBuy", stateMutability: "nonpayable", inputs: six, outputs: [{ type: "uint256" }] },
  { type: "function", name: "curveSell", stateMutability: "nonpayable", inputs: six, outputs: [{ type: "uint256" }] },
] as const;
const ERC20 = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "deposit", stateMutability: "payable", inputs: [], outputs: [] },
] as const;

/** The site's fee the call itself has to name. The small exchanges' routers have no place for one, and the curve's router
 *  takes it by itself, at the same rate. */
export const feeOn = (r: Route, fee: SiteFee): SiteFee => (r.via === "uni" ? fee : { ...fee, bps: 0 });
/** Who has to be allowed to take the coin that is paid, and which coin that is. null: plain ETH, nobody. */
export const allowanceOf = (r: Route, side: "buy" | "sell"): { coin: Address; spender: Address } | null =>
  side === "sell" ? { coin: r.token, spender: r.via !== "uni" ? r.router : r.permit2 ? PERMIT2 : SWAP_PROXY } : r.via === "curve" ? { coin: WETH, spender: r.router } : null;

/** What a wallet has allowed, and the wrapped ETH in it. */
export interface Standing { token: bigint; router: bigint; until: number; weth: bigint }
export interface Prelude extends Call { step: "wrap" | "allow" }
/** What has to be asked before the trade itself. Uniswap's one-approval contract and our own router are allowed once and for
 *  good (both take only from whoever calls them; Permit2 hands on only what its owner allows for 30 days); a small exchange's
 *  router gets the amount of this one sale. `now`: the chain's clock. */
export function preludes(r: Route, side: "buy" | "sell", amount: bigint, s: Standing, now: number): Prelude[] {
  const out: Prelude[] = [], a = allowanceOf(r, side);
  if (r.via === "curve" && side === "buy" && s.weth < amount) out.push({ step: "wrap", to: WETH, data: encodeFunctionData({ abi: ERC20, functionName: "deposit" }), value: amount - s.weth });
  if (a && s.token < amount) out.push({ step: "allow", to: a.coin, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [a.spender, r.via === "v2" ? amount : maxUint256] }), value: 0n });
  if (r.via === "uni" && r.permit2 && side === "sell" && (s.router < amount || s.until < now + 1_800)) {
    out.push({ step: "allow", to: PERMIT2, data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "approve", args: [r.token, routerOf(r), ALLOW_MAX, now + ALLOW_SECONDS] }), value: 0n });
  }
  return out;
}

/** The one transaction of this trade. */
export function callOf(route: Route, o: Order): Call {
  if (o.amount <= 0n || o.amount >= 1n << 127n || o.minOut <= 0n || o.minOut >= 1n << 127n) throw new Error("This amount cannot be traded.");
  const value = o.side === "buy" ? o.amount : 0n;
  if (route.via === "curve") return { to: route.router, data: encodeFunctionData({ abi: CURVE_ROUTER, functionName: o.side === "buy" ? "curveBuy" : "curveSell", args: [route.pad, route.token, o.amount, o.minOut, o.who, o.deadline] }), value: 0n };
  if (route.via === "v2") {
    const way = o.side === "buy" ? [...route.path] : [...route.path].reverse();
    const data = o.side === "buy"
      ? encodeFunctionData({ abi: V2_ROUTER, functionName: "swapExactETHForTokensSupportingFeeOnTransferTokens", args: [o.minOut, way, o.who, o.deadline] })
      : encodeFunctionData({ abi: V2_ROUTER, functionName: "swapExactTokensForETHSupportingFeeOnTransferTokens", args: [o.amount, o.minOut, way, o.who, o.deadline] });
    return { to: route.router, data, value };
  }
  const buy = o.side === "buy", all = groups(legsOf(route, o.side)), parts: Part[] = [], permit2 = !buy && !!route.permit2, { router, newer } = doorsOf(route.house);
  if (route.house && route.hops.some((h) => h.v !== 4)) throw new Error("That exchange has no such pool.");
  // (called through the one-approval contract, the router's "whoever called" is that contract: the seller is named)
  const me = buy || permit2 ? CALLER : o.who;
  // the site's fee leaves as ETH: before the pools on a buy, after them on a sale
  const cut = () => { if (o.fee.bps > 0) parts.push([PORTION, encodeAbiParameters(AAU, [ETH, o.fee.recipient, BigInt(o.fee.bps)])]); };
  if (buy) { cut(); if (same(all[0][0].from, WETH)) parts.push([WRAP, encodeAbiParameters(AU, [ITSELF, HELD])]); }
  all.forEach((g, i) => {
    // `mine`: the pool takes the tokens out of the seller's wallet by itself. Else they are in the router already
    const from = g[0].from, to = g.at(-1)!.to, end = i === all.length - 1, mine = permit2 && i === 0, floor = buy && end ? o.minOut : 0n;
    if (i > 0 && !same(all[i - 1].at(-1)!.to, from)) parts.push(same(from, WETH) ? [WRAP, encodeAbiParameters(AU, [ITSELF, HELD])] : [UNWRAP, encodeAbiParameters(AU, [ITSELF, 0n])]);
    const whom = buy && end ? CALLER : ITSELF;
    if (g[0].hop.v === 3) { parts.push([V3, encodeAbiParameters(V3_IN, [whom, mine ? o.amount : HELD, floor, path(g), mine])]); return; }
    // a seller's token that arrives short is paid in first, and what arrived is what is swapped. One that a pool only lets in
    // after the swap is swapped by its amount, and then exactly what the pool took is paid
    const later = !buy && i === 0 && (!!route.after || (mine && !route.taxed));
    const pay: Part = [SETTLE, encodeAbiParameters(AUB, [from, later ? OPEN : mine ? o.amount : HELD, mine])];
    const swaps = g.map((l, n) => swap(l, later && n === 0 ? o.amount : OPEN, n === g.length - 1 ? floor : 0n, newer));
    parts.push(v4([...(later ? [...swaps, pay] : [pay, ...swaps]), [TAKE, encodeAbiParameters(AAU, [to, whom, OPEN])]]));
  });
  if (buy) { if (o.holdAtLeast) parts.push([HOLDS, encodeAbiParameters(AAU, [o.who, route.token, o.holdAtLeast])]); }
  else {
    if (same(all.at(-1)!.at(-1)!.to, WETH)) parts.push([UNWRAP, encodeAbiParameters(AU, [ITSELF, 0n])]);
    cut();
    parts.push([SWEEP, encodeAbiParameters(AAU, [ETH, me, o.minOut])]);
  }
  for (const { coin } of restOf(route, o.side)) parts.push(same(coin, WETH) ? [UNWRAP, encodeAbiParameters(AU, [me, 0n])] : [SWEEP, encodeAbiParameters(AAU, [coin, me, 0n])]);
  const does = codes(parts), with_ = parts.map((p) => p[1]);
  return buy || permit2
    ? { to: router, data: encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "execute", args: [does, with_, o.deadline] }), value }
    : { to: SWAP_PROXY, data: encodeFunctionData({ abi: SWAP_PROXY_ABI, functionName: "execute", args: [router, route.token, o.amount, does, with_, o.deadline] }), value };
}

/** A name for a way, the same for the same pools (and for every form of a sale through them). Two houses can each have a pool of
 *  the very same make: the name says whose. */
export const routeId = (r: Route): string => (r.via === "curve" ? `curve:${r.pad}:${r.token}` : r.via === "v2" ? `v2:${r.pair}` : (r.house ? `${r.house}:` : "") + r.hops.map((h) => (h.v === 3 ? `v3:${h.pool}` : `v4:${[h.key.currency0, h.key.currency1, h.key.fee, h.key.tickSpacing, h.key.hooks].join(":")}`)).join(">")).toLowerCase();
