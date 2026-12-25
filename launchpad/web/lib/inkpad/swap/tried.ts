// Can it be sold again? Asked of every token that was not launched here, before its Buy button works. Each way that leads to
// it is played through on the chain: a small buy, and the sale of what it brought a few blocks later (some launch sites
// refuse both in one block). Nothing is signed and nothing is sent. A way that buys and does not sell is not offered.
//
// Pure but for the one question it is handed. Tested in scripts/inkpad-market.test.mjs and against the chain in
// ci/inkpad-swap-fork.mjs.
import { encodeFunctionData, type Address, type Hex } from "viem";
import type { SiteFee } from "../oneStep";
import type { Ask } from "./receipt";
import { callOf, feeOn, preludes, restOf, routeId, WETH, type Call, type Route } from "./route";
import { inPool, refusal, type Refused } from "./sim";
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
/** Who plays it: somebody new every time, whom no token can know and treat better than the others. */
const somebody = (): Address => `0x${Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => b.toString(16).padStart(2, "0")).join("")}`;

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
  const who = somebody(), purse = { [who]: { balance: hex(amount * 2n + E) } }, as = (c: Call) => ({ from: who, to: c.to, data: c.data, ...(c.value ? { value: hex(c.value) } : {}) });
  const nothing = { token: 0n, router: 0n, until: 0, weth: 0n }, order = { minOut: 1n, fee: feeOn(route, fee), deadline: SOMEDAY, who };
  const buy = [...preludes(route, "buy", amount, nothing, Number(SOMEDAY)), callOf(route, { ...order, side: "buy", amount })].map(as);
  const holds = (at: Address) => ({ to: route.token, data: encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [at] }) }), has = holds(who), eth = { to: MULTICALL, data: encodeFunctionData({ abi: ABI, functionName: "getEthBalance", args: [who] }) };
  const play = async (blockStateCalls: unknown[]): Promise<Block[]> => {
    const r = (await node("eth_simulateV1", [{ blockStateCalls, validation: false }, "latest"])) as Block[] | null;
    if (!Array.isArray(r) || r.length < blockStateCalls.length || r.some((b) => !b.calls)) throw new Error("The node did not play the trade.");
    return r;
  };
  const why = (r: Reply) => refusal(`${r.error?.data ?? ""} ${r.returnData ?? ""} ${r.error?.message ?? ""}`).why;
  /** What a token says to a question. null: it refuses to, or says nothing. That is its own doing: another node would hear the same. */
  const told = (r: Reply | undefined): bigint | null => { if (!r?.status) throw new Error("The node did not play the trade."); return r.status === "0x1" && r.returnData && r.returnData !== "0x" ? BigInt(r.returnData.slice(0, 66)) : null; };
  const n = (r: Reply | undefined): bigint => { const x = told(r); if (x === null) throw new Error("The node did not play the trade."); return x; };

  // (a v3 pool takes only what it has tokens for. The rest comes back: as ETH, which is counted, or as a coin in between)
  const mids = [...new Set(restOf(route, "buy").map((r) => r.coin).filter((c) => c.toLowerCase() !== WETH))].map((c) => ({ ...has, to: c })), m = mids.length;
  const [one] = await play([{ stateOverrides: purse, calls: [...mids, eth, ...buy, eth, ...mids, has] }]), first = one.calls!, end = m + 1 + buy.length, bought = first[end - 1];
  if (bought.status !== "0x1") return { route, buys: false, back: null, no: why(bought) };
  const got = told(first[end + 1 + m]);
  if (got === null) return { route, buys: false, back: null, no: "refused" };
  if (got <= 0n) return { route, buys: false, back: null, no: "nothing" };
  if (mids.some((_, i) => (told(first[end + 1 + i]) ?? 0n) > (told(first[i]) ?? 0n))) return { route, buys: false, back: null, no: "empty" };
  const paid = n(first[m]) - n(first[end]), spent = paid > 0n && paid < amount ? paid : amount;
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
    const old = told(was), now = told(is), short = moved.status !== "0x1" || old === null || now === null || now - old < crumb;
    if (sold.status !== "0x1") return { route: way, buys: true, back: null, no: why(sold), short };
    const back = (Number(n(after) - n(before)) / Number(spent)) * (Number(got) / Number(part));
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
/** Played with that amount, and once more with next to nothing where the pool does not hold as much: a small pool is no trap. What came of
 *  a buy that went through stands: a token can leave the sale of a dollar alone and keep most of ten. (A sale right after its buy gets
 *  back what that moved the price, so a small pool by itself loses nothing in a test.) */
export async function playFitting(test: (amount: bigint) => Promise<Trial>, amount: bigint): Promise<Trial> {
  const t = await test(amount);
  return amount > CRUMB && !t.buys && t.no === "empty" ? test(CRUMB).catch(() => t) : t;
}

/** The trials that speak for a token. Where its own pool (`main`) keeps more than half of the money, a small one beside it that gives most back is bait
 *  (market.ts slightOnes), and left out here. Who holds the token can still sell there. `ways`: with the marks that the server gives them now. */
export function withoutBait(trials: readonly Trial[], ways: readonly Route[], main: { pool: string; at?: string } | null): readonly Trial[] {
  const own = main && trials.find((t) => inPool(t.route, main));
  if (!own?.buys || own.back === null || own.back >= LEAST_BACK) return trials;
  const slight = new Set(ways.filter((w) => w.via === "uni" && w.slight).map(routeId));
  return trials.filter((t) => !(fair(t) && slight.has(routeId(t.route))));
}

/** The ways to offer to a buyer, out of those that give back about as much as the best of them: the first (where the token is traded),
 *  the one that gives back most, and the next in their order, which is the deepest of the others: a large amount wants depth more
 *  than a low fee. At most three: each is played again for every figure on the page. None at all when the best of them loses more
 *  than half. `main`: the token's own pool; the way that ends in it is marked as that one. */
export function worthUsing(trials: readonly Trial[], main?: { pool: string; at?: string } | null): Route[] {
  const good = trials.filter(fair), best = Math.max(0, ...good.map((t) => t.back!));
  const near = good.filter((t) => t.back! >= best * 0.8), taken = [...new Set([...near.slice(0, 1), ...near.filter((t) => t.back === best).slice(0, 1), ...near])].slice(0, 3);
  return near.filter((t) => taken.includes(t)).map(({ route: r }) => (main && r.via === "uni" && inPool(r, main) ? { ...r, main: true } : r));
}
