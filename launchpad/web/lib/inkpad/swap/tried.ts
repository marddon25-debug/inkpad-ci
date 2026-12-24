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
import { fair } from "./works";

const E = 10n ** 18n, SOMEDAY = 1n << 40n, MULTICALL: Address = "0xcA11bde05977b3631167028862bE2a173976CA11", LATER = 12;
const ABI = [
  { type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "getEthBalance", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "uint256" }] },
] as const;
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;

export interface Trial {
  route: Route;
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
  const has = { to: route.token, data: encodeFunctionData({ abi: ABI, functionName: "balanceOf", args: [who] }) }, eth = { to: MULTICALL, data: encodeFunctionData({ abi: ABI, functionName: "getEthBalance", args: [who] }) };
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
  const part = got - got / 50n || got, sale = [...preludes(route, "sell", part, nothing, Number(SOMEDAY)), callOf(route, { ...order, side: "sell", amount: part })].map(as);
  // (the blocks in between say neither their number nor their time: a node that fills a gap by itself gives those blocks times of
  // its own, and refuses ours after them)
  const between = Array.from({ length: LATER - 1 }, () => ({ calls: [] }));
  const later = await play([{ stateOverrides: purse, calls: buy }, ...between, { calls: [...sale.slice(0, -1), eth, ...sale.slice(-1), eth] }]);
  const all = later.at(-1)!.calls!, sold = all.at(-2)!;
  if (sold.status !== "0x1") return { route, buys: true, back: null, no: why(sold) };
  const paid = Number(n(all.at(-1)) - n(all.at(-3))), back = (paid / Number(amount)) * (Number(got) / Number(part));
  return back > 0 ? { route, buys: true, back: Math.min(1, back), no: "" } : { route, buys: true, back: null, no: "nothing" };
}

/** The ways to offer to a buyer: the ones that give back about as much as the best of them, and always the deepest that does (a
 *  large amount wants depth more than a low fee). At most three: each is played again for every figure on the page. None at all
 *  when the best of them loses more than half. */
export function worthUsing(trials: readonly Trial[]): Route[] {
  const good = trials.filter(fair), best = Math.max(0, ...good.map((t) => t.back!));
  const near = good.filter((t) => t.back! >= best * 0.8), top = [...near].sort((a, b) => b.back! - a.back!).slice(0, near[0] ? 2 : 0);
  return near.filter((t, i) => i === 0 || top.includes(t)).slice(0, 3).map((t) => t.route);
}
