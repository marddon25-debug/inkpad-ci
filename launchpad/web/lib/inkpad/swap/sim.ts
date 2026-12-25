// One question to one node that answers everything a trade box wants to know about an amount: what arrives after every fee,
// how far the pools' prices move, whether the trade would go through for this very wallet, the gas it takes, and for a sale
// what is allowed already. The node plays the real transaction on the block being built and forgets it (eth_simulateV1).
// It took sixteen questions, one after another, to learn the same, and the dry run came on top after the press.
// Pure: it builds the question and reads the answer. Tested in scripts/inkpad-swap.test.mjs.
import { decodeFunctionResult, encodeAbiParameters, encodeFunctionData, keccak256, maxUint256, type Abi, type Address, type Hex } from "viem";
import { PERMIT2, PERMIT2_ABI, type PoolKey, type SiteFee } from "../oneStep";
import { doorsOf, UNISWAP } from "./houses";
import { allowanceOf, callOf, feeOn, legsOf, preludes, restOf, routerOf, WETH, type Route, type Standing } from "./route";

const MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
export const POOL_MANAGER: Address = UNISWAP.manager;
/** The wallet of a visitor who has not connected one. Nobody's. */
export const NOBODY: Address = "0x00000000000000000000000000000000001ab0b0";
const ABI = [
  { type: "function", name: "getSlot0", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "uint160" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }] },
  { type: "function", name: "slot0", stateMutability: "view", inputs: [], outputs: [{ type: "uint160" }] },
  { type: "function", name: "getLiquidity", stateMutability: "view", inputs: [{ type: "bytes32" }], outputs: [{ type: "uint128" }] },
  { type: "function", name: "liquidity", stateMutability: "view", inputs: [], outputs: [{ type: "uint128" }] },
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }] },
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const satisfies Abi;
const KEY = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] as const;
export const poolIdOf = (k: PoolKey): Hex => keccak256(encodeAbiParameters(KEY, [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));
/** The pool in which this way gets the token itself, as the token list names it. "" = its curve. */
export const poolOf = (r: Route): string => { if (r.via === "curve") return ""; if (r.via === "v2") return r.pair.toLowerCase(); const h = r.hops.at(-1)!; return h.v === 3 ? h.pool.toLowerCase() : poolIdOf(h.key); };
/** Whether this way gets the token in that very pool. A v4 pool's number is made of its coins and its fee alone: two houses can each have
 *  one with the same, and they are worlds apart. */
export const inPool = (r: Route, p: { pool: string; at?: string }): boolean => poolOf(r) === p.pool.toLowerCase() && (!p.at || r.via !== "uni" || r.hops.at(-1)!.v !== 4 || doorsOf(r.house).manager.toLowerCase() === p.at.toLowerCase());

export interface Question { route: Route; side: "buy" | "sell"; amount: bigint; who: Address; fee: SiteFee; /** the wallet does not hold what it would sell: lent to it for the test */ lend?: boolean }
export interface Answer {
  /** what arrives in the wallet */ out: bigint; /** gas to send with */ gas: bigint;
  /** how much worse than the pools' price of this moment, in hundredths of a percent: what the trade itself moves, and what the
   *  fees take. null: a pool that makes its price some other way */ impactBps: number | null; feesBps: number | null;
  /** ETH for the smallest unit of the token once it is done, by the pools */ priceAfter: number | null;
  /** tokens in the wallet before */ held: bigint; /** what is allowed already, and the wrapped ETH in the wallet */ stands: Standing;
  /** a sale: the wallet has given both of Permit2's allowances already and not the one this way asks for. That way asks nothing */ permit2: boolean;
  /** a curve that is nearly sold out hands back what it cannot use of a buy, but the site's fee is taken of all of it, and a v3
   *  pool whose money ends takes only a part of what is paid: the most that is worth paying. Everywhere else `amount` */ used: bigint;
  /** the chain's clock, in seconds, and the block it was played in */ chainNow: number; block: number;
}
/** The chain's no: this trade would not go through. `code`: the first bytes of its reason. */
export class Refused extends Error {
  code: string; why: "slipped" | "empty" | "gone" | "limit" | "short" | "nothing" | "soon" | "elsewhere" | "refused";
  constructor(code: string, why: Refused["why"]) { super(why === "slipped" ? "The price moved." : why === "soon" ? "This token takes one trade from a wallet per block. Try again in a second." : why === "elsewhere" ? "This token's pool only takes trades from its own launch site." : why === "empty" ? "The pool does not hold enough for this amount." : why === "limit" ? "This token lets one trade move only so many tokens right now. Try a smaller amount." : why === "short" ? "Your wallet does not hold that many." : why === "nothing" ? "Nothing would arrive for this amount." : "This trade would not go through right now."); this.name = "Refused"; this.code = code; this.why = why; }
}
export const isRefused = (e: unknown): e is Refused => (e as { name?: string } | null)?.name === "Refused";

/** Far enough for a test; a real trade gets its own (chainNow + 20 minutes). */
const SOMEDAY = 1n << 40n;
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
const read = (name: (typeof ABI)[number]["name"], args: readonly unknown[]): Hex => encodeFunctionData({ abi: ABI, functionName: name, args } as never);
const value = (name: (typeof ABI)[number]["name"], data: Hex): unknown => decodeFunctionResult({ abi: ABI, functionName: name, data } as never);

/** Who has enough of a token to lend some for a test: the pool it is traded in. */
const lender = (r: Route): Address => { if (r.via !== "uni") return r.via === "v2" ? r.pair : r.pad; const h = r.hops.at(-1)!; return h.v === 3 ? h.pool : doorsOf(r.house).manager; };
/** The questions that tell a pool's price, before and after: the root of its second coin per first. `deep`: how much money stands
 *  at that price (a pool with several ranges has more of it at one price than at another). */
function prices(r: Route): { to: Address; data: Hex; root: (d: Hex) => number; deep?: Hex }[] {
  if (r.via === "curve") return [{ to: r.pad, data: `0x${GET_LAUNCH}${r.token.slice(2).toLowerCase().padStart(64, "0")}`, root: (d) => { const [eth, mine] = curveOf(d); return Math.sqrt(BigInt(WETH) < BigInt(r.token) ? mine / eth : eth / mine); } }];
  if (r.via === "v2") return [{ to: r.pair, data: read("getReserves", []), root: (d) => { const [a, b] = value("getReserves", d) as [bigint, bigint]; return Math.sqrt(Number(b) / Number(a)); } }];
  const { view } = doorsOf(r.house);
  return r.hops.map((h) => (h.v === 4
    ? { to: view, data: read("getSlot0", [poolIdOf(h.key)]), root: (d: Hex) => Number((value("getSlot0", d) as [bigint])[0]) / 2 ** 96, deep: read("getLiquidity", [poolIdOf(h.key)]) }
    : { to: h.pool, data: read("slot0", []), root: (d: Hex) => Number(BigInt(d.slice(0, 66))) / 2 ** 96, deep: read("liquidity", []) }));
}

/** getLaunch(address), and the curve's two virtual reserves in its answer (the first pads' answer is a word shorter). */
const GET_LAUNCH = "b3964f23";
const curveOf = (d: Hex): [eth: number, token: number] => { const at = d.length >= 2 + 17 * 64 ? 13 : 12, w = (i: number) => Number(BigInt(`0x${d.slice(2 + i * 64, 66 + i * 64)}`)); return [w(at), w(at + 1)]; };

interface Reply { returnData?: Hex; status?: string; gasUsed?: Hex; error?: { message?: string; data?: string } }

/** The question, and how its answer is read. `minOut` 1: how much arrives is what is being asked. */
export function ask({ route, side, amount, who, fee, lend }: Question): { params: unknown[]; read: (raw: unknown) => Answer } {
  if (route.via === "v2" && side === "sell" && lend) return onPaper(route, amount);
  const buy = side === "buy", curve = route.via === "curve", at = prices(route), allow = allowanceOf(route, side);
  const calls: { from?: Address; to: Address; data: Hex; value?: Hex }[] = [];
  const add = (c: { from?: Address; to: Address; data: Hex; value?: Hex }) => calls.push({ from: who, ...c }) - 1;
  const has = (coin: Address) => add({ to: coin, data: read("balanceOf", [who]) });
  // ETH itself is counted by Multicall3; a curve pays wrapped ETH
  const purse = () => (buy ? has(route.token) : curve ? has(WETH) : add({ to: MULTICALL, data: read("getEthBalance", [who]) }));
  const lent = !buy && lend ? add({ from: lender(route), to: route.token, data: read("transfer", [who, amount]) }) : -1;
  const before = at.map((p) => add({ to: p.to, data: p.data })), held = has(route.token), weth = curve && buy ? has(WETH) : -1;
  const depth = () => at.flatMap((p) => (p.deep ? [add({ to: p.to, data: p.deep })] : [])), deep = depth();
  // the rest that a v3 pool does not take comes back: that coin in the wallet (ETH for wrapped ETH), and in the pool
  const wrapped = (c: Address) => BigInt(c) === BigInt(WETH), rest = restOf(route, side), stock = () => rest.map((r) => [wrapped(r.coin) ? add({ to: MULTICALL, data: read("getEthBalance", [who]) }) : has(r.coin), add({ to: r.coin, data: read("balanceOf", [r.pool]) })]), had0 = stock();
  const given = allow ? add({ to: allow.coin, data: read("allowance", [who, allow.spender]) }) : -1;
  // (a sale through the one-approval contract: whether the wallet has allowed all of the older way is asked along with it)
  const uni = route.via === "uni" && !buy ? route : null, older = uni && !uni.permit2 ? add({ to: uni.token, data: read("allowance", [who, PERMIT2]) }) : -1;
  const second = uni ? add({ to: PERMIT2, data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "allowance", args: [who, uni.token, routerOf(uni)] }) }) : -1;
  // (as if nothing were wrapped or allowed yet: what is there already does not disturb it)
  for (const p of preludes(route, side, amount, { token: 0n, router: 0n, until: 0, weth: 0n }, Number(SOMEDAY))) add({ to: p.to, data: p.data, ...(p.value ? { value: hex(p.value) } : {}) });
  const had = buy ? held : purse();
  const c = callOf(route, { side, amount, minOut: 1n, fee: feeOn(route, fee), deadline: SOMEDAY, who });
  const trade = add({ to: c.to, data: c.data, ...(c.value ? { value: hex(c.value) } : {}) });
  const got = purse(), left = buy ? -1 : has(route.token), back = weth < 0 ? -1 : has(WETH), after = at.map((p) => add({ to: p.to, data: p.data })), deepAfter = depth(), had1 = stock();
  return {
    params: [{ blockStateCalls: [{ stateOverrides: { [who]: { balance: hex(amount * (buy ? 1n : 0n) + 10n ** 18n) } }, calls }], validation: false }, "latest"],
    read: (raw) => {
      const block = (raw as { number?: string; timestamp?: string; calls?: Reply[] }[] | null)?.[0], said = block?.calls;
      if (!said || said.length !== calls.length) throw new Error("The node did not play the trade.");
      const data = (i: number): Hex => { const r = said[i]; if (r.status !== "0x1" || !r.returnData || r.returnData === "0x") throw new Error("The node did not play the trade."); return r.returnData; };
      const n = (i: number) => BigInt(data(i).slice(0, 66));
      if (lent >= 0 && said[lent].status !== "0x1") throw new Refused("", "empty"); // more than the pool itself has
      if (!buy && !lend && n(held) < amount) throw new Refused("", "short");
      const t = said[trade];
      if (t.status !== "0x1") throw refusal(`${t.error?.data ?? ""} ${t.returnData ?? ""} ${t.error?.message ?? ""}`);
      const out = n(got) - n(had);
      if (out <= 0n) throw new Refused("", "nothing"); // it went through and nothing arrived (or a program attached to the wallet sent it on at once)
      // a pool that runs out of ETH takes only a part of the tokens: that is not the sale that was asked for
      if (!buy && (n(held) - n(left)) * 1000n < amount * 999n) throw new Refused("", "empty");
      const permit = second < 0 ? null : (decodeFunctionResult({ abi: PERMIT2_ABI, functionName: "allowance", data: data(second) }) as readonly [bigint, number, number]);
      const over = back < 0 ? 0n : n(back) - n(weth);
      // the part of the money that the v3 pools took. A seller whose tokens end in another coin has not made this sale
      const took = rest.reduce((k, r, i) => { const left = n(had1[i][0]) - n(had0[i][0]) + (buy && wrapped(r.coin) ? amount : 0n), paid = n(had1[i][1]) - n(had0[i][1]); return left > 0n && paid >= 0n ? (k * Number(paid)) / Number(paid + left) : k; }, 1);
      if (!buy && took < 0.999) throw new Refused("", "empty");
      const used = took < 0.9999 ? (amount * BigInt(Math.floor(took * 998_000))) / 1_000_000n // (a hair less, so that nothing is over)
        : over * 1_000_000n <= amount ? amount : amount - (over * 10_000n) / BigInt(10_000 - fee.bps) + 1_000n; // (a hair more: the last crumb must fit)
      if (used <= 0n) throw new Refused("", "empty");
      const chainNow = Number(BigInt(block!.timestamp ?? "0x0")), here = given < 0 ? maxUint256 : n(given), handed = { router: permit?.[0] ?? maxUint256, until: permit ? Number(permit[1]) : Number.MAX_SAFE_INTEGER };
      return {
        out, used, gas: (BigInt(t.gasUsed ?? "0x0") * 3n) / 2n + 50_000n, ...worse(route, side, used, out, before.map((i, k) => at[k].root(data(i))), after.map((i, k) => at[k].root(data(i))), deep.some((i, k) => n(i) !== n(deepAfter[k])), feeOn(route, fee).bps),
        held: n(held), stands: { token: here, ...(older < 0 ? handed : { router: maxUint256, until: Number.MAX_SAFE_INTEGER }), weth: weth < 0 ? 0n : n(weth) },
        permit2: older >= 0 && here < amount && !preludes({ ...uni!, permit2: true }, "sell", amount, { token: n(older), ...handed, weth: 0n }, chainNow).length,
        chainNow, block: Number(BigInt(block!.number ?? "0x0")),
      };
    },
  };
}

/** The first bytes of the innermost reason: the router wraps a pool's own in ExecutionFailed(index, reason), and a pool a
 *  hook's in WrappedError(hook, selector, reason, details). */
function innermost(d: string): string {
  const at = d.startsWith("2c4029e9") ? 1 : d.startsWith("90bfb865") ? 2 : -1, body = d.slice(8), word = (i: number) => Number(BigInt(`0x${body.slice(i, i + 64) || "0"}`)) * 2;
  if (at < 0) return d ? `0x${d.slice(0, 8)}` : "";
  const from = word(at * 64), next = body.slice(from + 64, from + 64 + word(from));
  return next.length >= 8 ? innermost(next) : `0x${d.slice(0, 8)}`;
}

/** What the router, the pools and the pad's hook answer with, as far as a person can do something about it. Asked with a
 *  floor of nothing, "too little" means that the pool is empty. */
export function refusal(text: string, floor = false): Refused {
  const t = text.toLowerCase(), has = (...c: string[]) => c.some((x) => t.includes(x));
  const code = innermost(/0x([0-9a-f]{8,})/.exec(t)?.[1] ?? "");
  // V4TooLittleReceived, InsufficientETH, V3TooLittleReceived, BalanceTooLow, the pad's Slippage; a small exchange's own words
  if (has("8b063d73", "6a12f104", "39d35496", "a3281672", "7dd37f70", "insufficient_output_amount", "494e53554646494349454e545f4f5554505554")) return new Refused(code, floor ? "slipped" : "empty");
  // the curve is closed (its pool has opened): the way there is another one now
  if (has("061c2b25")) return new Refused(code, "gone");
  // MaxBuy: a launch's first minutes allow one buy only so much; MaxTxExceeded: other launch sites' tokens let no trade be more than a part of their supply
  if (has("1454dc60", "4db0008c")) return new Refused(code, "limit");
  if (has("91655201")) return new Refused(code, "elsewhere"); // NotRouter: a launch site whose pools open to its own router only
  if (has("af3ae003")) return new Refused(code, "soon"); // some launch sites' hooks: no second trade in the block of the first
  // SwapAmountCannotBeZero: one pool had nothing to hand to the next (a few crumbs, or a pool with nothing in it)
  if (has("be8b8507")) return new Refused(code, "nothing");
  // NotEnoughLiquidity, a price limit that cannot be passed (twice), CurrencyNotSettled (only a part was taken), V3InvalidSwap, "INSUFFICIENT_LIQUIDITY",
  // and what the pools' own programs on Calamari say of the same: PartialFill, EPartialFillNotSupported
  if (has("7a5ed734", "7c9c6e8f", "9e4d7cc7", "5212cba1", "316cf0eb", "d964f528", "d672043c", "insufficient_liquidity", "494e53554646494349454e545f4c4951554944495459")) return new Refused(code, "empty");
  return new Refused(code, "refused");
}

/** A sale on a small exchange by somebody who does not hold the tokens: the pair cannot lend them without upsetting its own
 *  price, so the figure is worked out from what it holds, less its 0.3%. The dry run comes when there is something to sell. */
function onPaper(route: Extract<Route, { via: "v2" }>, amount: bigint): { params: unknown[]; read: (raw: unknown) => Answer } {
  const calls = [{ to: route.pair, data: read("getReserves", []) }];
  return {
    params: [{ blockStateCalls: [{ calls }], validation: false }, "latest"],
    read: (raw) => {
      const block = (raw as { number?: string; timestamp?: string; calls?: Reply[] }[] | null)?.[0], r = block?.calls?.[0];
      if (r?.status !== "0x1" || !r.returnData) throw new Error("The node did not play the trade.");
      const [a, b] = value("getReserves", r.returnData) as [bigint, bigint], first = BigInt(route.token) < BigInt(route.path[0]), [mine, eth] = first ? [a, b] : [b, a];
      if (mine <= 0n || eth <= 0n) throw new Refused("", "empty");
      const net = amount * 997n, out = (net * eth) / (mine * 1000n + net);
      if (out <= 0n) throw new Refused("", "empty");
      const bps = Math.round((1 - Number(mine) / (Number(mine) + Number(amount) * 0.997)) * 10_000);
      return { out, used: amount, gas: 0n, impactBps: bps, feesBps: 30, priceAfter: null, held: 0n, stands: { token: 0n, router: maxUint256, until: Number.MAX_SAFE_INTEGER, weth: 0n }, permit2: false, chainNow: Number(BigInt(block!.timestamp ?? "0x0")), block: Number(BigInt(block!.number ?? "0x0")) };
    },
  };
}

/** What is left of every trade after the site's fee and the pools' own, where those are written into the pools. null: a hook may
 *  take what it likes. */
const plain = (r: Route, siteBps: number): number | null => (r.via !== "uni" || r.taxed ? null : r.hops.reduce<number | null>((k, h) => {
  const fee = h.v === 3 ? h.fee : BigInt(h.key.hooks) === 0n && h.key.fee < 0x800000 ? h.key.fee : null;
  return k === null || fee === null ? null : k * (1 - fee / 1e6);
}, 1 - siteBps / 10_000));

/** Against the pools' own price at that moment. What the trade moves: a pool pays the middle of the price before and the one
 *  after (the ratio of their roots); all the rest that is missing are fees and taxes. `uneven`: the money of a pool is not the
 *  same at both prices, and the middle between them is then not what was paid. */
function worse(route: Route, side: "buy" | "sell", amount: bigint, out: bigint, before: number[], after: number[], uneven: boolean, siteBps: number): Pick<Answer, "impactBps" | "feesBps" | "priceAfter"> {
  const legs = route.via === "uni" ? legsOf(route, side) : [side === "buy" ? { from: WETH, to: route.token } : { from: route.token, to: WETH }];
  if (side === "sell") legs.reverse(); // (as the prices were asked: from ETH to the token)
  let moved = 1, spot = 1, then = 1;
  before.forEach((b, i) => {
    const up = BigInt(legs[i].from) < BigInt(legs[i].to), of = (root: number) => (up ? root * root : 1 / (root * root));
    moved *= Math.min(after[i], b) / Math.max(after[i], b);
    spot *= of(b); then *= of(after[i]);
  });
  const all = Number(out) / (Number(amount) * spot), kept = all / moved, fixed = uneven ? plain(route, siteBps) : null;
  const bps = (x: number) => Math.max(0, Math.min(10_000, Math.round(x * 10_000)));
  // (a price that ran out of the pool's money is no price)
  const priceAfter = !(moved > 1e-3) ? null : side === "buy" ? 1 / then : then;
  if (fixed !== null && all > 0 && all < fixed * 1.002) return { impactBps: bps(1 - all / fixed), feesBps: bps(1 - fixed), priceAfter };
  if (kept > 0.01 && kept < 1.002 && moved > 0) return { impactBps: bps(1 - moved), feesBps: bps(1 - kept), priceAfter };
  if (uneven && all > 0 && all < 1) return { impactBps: bps(1 - all), feesBps: null, priceAfter };
  // (a pool whose hook makes the price stands at one that means nothing: more would arrive than it says, or next to nothing)
  return { impactBps: null, feesBps: null, priceAfter: null };
}
