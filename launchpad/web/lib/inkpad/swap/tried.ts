// Can it be sold again? Asked of every token that was not launched here, before its Buy button works. Each way that leads to
// it is played through on the chain: a small buy, and the sale of what it brought a few blocks later (some launch sites
// refuse both in one block). Nothing is signed and nothing is sent. A way that buys and does not sell is not offered.
//
// Pure but for the one question it is handed. Tested in scripts/inkpad-market.test.mjs and against the chain in
// ci/inkpad-swap-fork.mjs.
import { encodeFunctionData, type Address, type Hex } from "viem";
import type { SiteFee } from "../oneStep";
import type { Ask } from "./receipt";
import { callOf, feeOn, preludes, type Call, type Route } from "./route";
import { NOBODY, refusal, type Refused } from "./sim";
import { fair, LEAST_BACK } from "./works";

const E = 10n ** 18n, SOMEDAY = 1n << 40n, MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11", LATER = 12;
const ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;
/** Somewhere nobody is: what arrives there of a small amount tells whether the token keeps a part of every transfer. */
const NOWHERE: Address = "0x00000000000000000000000000000000001ab0b1";
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

export interface Trial {
  /** the way, in the form its sale works best in */ route: Route;
  /** the buy went through */ buys: boolean;
  /** what a buy and a sale right after it leave of the money, 0 to 1. null: the sale was refused */ back: number | null;
  /** why not */ no: Refused["why"] | "";
}
interface Reply { returnData?: Hex; status?: string; error?: { message?: string; data?: string } }
interface Block { calls?: Reply[] }

/** One way, both directions, with `amount` of ETH. Throws when the node did not play it: that is no answer. */
export async function tryOut(node: Ask, route: Route, amount: bigint, fee: SiteFee): Promise<Trial> {
  const who = NOBODY, purse = { [who]: { balance: hex(amount * 2n + E) } }, as = (c: Call) => ({ from: who, to: c.to, data: c.data, ...(c.value ? { value: hex(c.value) } : {}) });
  const nothing = { token: 0n, router: 0n, until: 0, weth: 0n }, order = { minOut: 1n, fee: feeOn(route, fee), deadline: SOMEDAY, who };
  const buy = [...preludes(route, "buy", amount, nothing, Number(SOMEDAY)), callOf(route, { ...order, side: "buy", amount })].map(as);
  const holds = (at: Address) => ({ to: route.token, data: encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [at] }) }), has = holds(who), eth = { to: MULTICALL, data: encodeFunctionData({ abi: ABI, functionName: "getEthBalance", args: [who] }) };
  const play = async (blockStateCalls: unknown[]): Promise<Block[]> => {
    const r = (await node("eth_simulateV1", [{ blockStateCalls, validation: false }, "latest"])) as Block[] | null;
    if (!Array.isArray(r) || r.length < blockStateCalls.length || r.some((b) => !b.calls)) throw new Error("The node did not play the trade.");
    return r;
  };
  const why = (r: Reply) => refusal(`${r.error?.data ?? ""} ${r.returnData ?? ""} ${r.error?.message ?? ""}`).why;
  const n = (r: Reply | undefined) => { if (r?.status !== "0x1" || !r.returnData || r.returnData === "0x") throw new Error("The node did not play the trade."); return BigInt(r.returnData.slice(0, 66)); };

  const [one] = await play([{ stateOverrides: purse, calls: [...buy, has] }]), bought = one.calls!.at(-2)!;
  if (bought.status !== "0x1") return { route, buys: false, back: null, no: why(bought) };
  const got = n(one.calls!.at(-1));
  if (got <= 0n) return { route, buys: false, back: null, no: "nothing" };
  // (a hair less than arrived: somebody else's trade in between must not make the sale one of more than there is)
  const part = got - got / 50n || got, crumb = (got - part) / 2n;
  // (the blocks in between say neither their number nor their time: a node that fills a gap by itself gives those blocks times of
  // its own, and refuses ours after them)
  const between = Array.from({ length: LATER - 1 }, () => ({ calls: [] }));
  const move = [holds(NOWHERE), { from: who, to: route.token, data: encodeFunctionData({ abi: ABI, functionName: "transfer", args: [NOWHERE, crumb] }) }, holds(NOWHERE)];
  const sell = async (way: Route): Promise<Trial & { /** a plain transfer of it arrives short */ short: boolean }> => {
    const sale = [...preludes(way, "sell", part, nothing, Number(SOMEDAY)), callOf(way, { ...order, side: "sell", amount: part })].map(as);
    const later = await play([{ stateOverrides: purse, calls: buy }, ...between, { calls: [...sale.slice(0, -1), eth, ...sale.slice(-1), eth, ...move] }]);
    const all = later.at(-1)!.calls!, [before, sold, after, was, moved, is] = all.slice(-6);
    const short = moved.status !== "0x1" || n(is) - n(was) < crumb;
    if (sold.status !== "0x1") return { route: way, buys: true, back: null, no: why(sold), short };
    const paid = Number(n(after) - n(before)), back = (paid / Number(amount)) * (Number(got) / Number(part));
    return back > 0 ? { route: way, buys: true, back: Math.min(1, back), no: "", short } : { route: way, buys: true, back: null, no: "nothing", short };
  };
  const { short, ...one_ } = await sell(route);
  // Uniswap's one-approval contract moves the tokens twice (to the router, and on to the pool), Permit2 once. A token that keeps a
  // part of every transfer would keep it twice, and a few do not let that contract move them at all: those are sold through Permit2
  if (route.via !== "uni" || route.permit2 || (one_.back !== null && !short)) return one_;
  // When both are refused, the other order: some launch sites' tokens may only be paid into a v4 pool after the swap. (And one that
  // is paid in after it cannot be one that arrives short as well: such a token is tried the usual way round last.)
  const last: Route[] = route.after ? [{ ...route, after: false, taxed: true, permit2: true }] : one_.back === null && route.hops.at(-1)!.v === 4 ? [{ ...route, after: true }] : [];
  let best: Trial = one_;
  for (const form of [{ ...route, permit2: true }, ...last]) {
    const { short: again, ...two } = await sell(form);
    if ((two.back ?? 0) > (best.back ?? 0) * 1.002) best = two;
    if (two.back !== null && !(again && route.after)) break;
  }
  return best;
}

/** The least that a test is played with: about a dollar. */
export const CRUMB = 5n * 10n ** 14n;
/** What to play a way with, in ETH: a hundredth of what stands in its own pool, from a dollar to about fifteen: a trade like the ones
 *  people make. (`usd`: the dollars in that pool, `eth`: those for one ETH.) */
export const fitsPool = (usd: number, eth: number): bigint => BigInt(Math.round(Math.min(0.01, Math.max(0.0005, eth > 0 && usd > 0 ? usd / eth / 100 : 0)) * 1e6)) * 10n ** 12n;
/** Played with that amount, and once more with next to nothing where it is only too much (the pool does not hold as much, or most of it
 *  went into moving the price): a small pool is no trap. */
export async function playFitting(test: (amount: bigint) => Promise<Trial>, amount: bigint): Promise<Trial> {
  const t = await test(amount);
  return amount > CRUMB && (t.no === "empty" || (t.back !== null && t.back < LEAST_BACK)) ? test(CRUMB).catch(() => t) : t;
}

/** The ways to offer to a buyer: the ones that give back about as much as the best of them, and always the deepest that does (a
 *  large amount wants depth more than a low fee). At most three: each is played again for every figure on the page. None at all
 *  when the best of them loses more than half. */
export function worthUsing(trials: readonly Trial[]): Route[] {
  const good = trials.filter(fair), best = Math.max(0, ...good.map((t) => t.back!));
  const near = good.filter((t) => t.back! >= best * 0.8), top = [...near].sort((a, b) => b.back! - a.back!).slice(0, near[0] ? 2 : 0);
  return near.filter((t, i) => i === 0 || top.includes(t)).slice(0, 3).map((t) => t.route);
}
