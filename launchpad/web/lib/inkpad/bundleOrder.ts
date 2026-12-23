// One transaction per wallet for a bundle's buys and sales on a pool, and one price for all of them together.
//
//   buy    ETH in: the bundle's 1% goes on as ETH, the rest through the pool, the tokens to the wallet.
//   sell   the tokens in (allowed once by the wallet), the pool, 1% of the ETH it pays goes on, the rest to the wallet.
//
// It took five transactions and three, for the same tokens and the same ETH to the last unit (both played on Ink, 2026-12-23).
//
// The wallets of a bundle move the price for each other, and nobody knows in which order the chain takes them. So the whole wave
// is played at once, the smallest amount last: what that one gets for its money is the least that the wave itself leaves any of
// them, and every wallet's floor comes from there. While each asked for itself, 6 of 20 bought on a pool that had just opened.
//
// Pure: it builds the question and reads the answer. Tested in scripts/inkpad-second-launch.test.mjs.
import { decodeFunctionData, decodeFunctionResult, encodeAbiParameters, encodeFunctionData, erc20Abi, parseAbi, type Address, type Hex } from "viem";
import { PERMIT2, PERMIT2_ABI, UNI_ROUTER, UNI_ROUTER_ABI } from "./oneStep";
import { callOf, ETH, preludes, WETH, type Call, type Route, type Standing } from "./swap/route";
import { refusal, Refused } from "./swap/sim";

export type PoolWay = Extract<Route, { via: "uni" }>;
export type Side = "buy" | "sell";
export interface BundleFee { bps: bigint; to: Address }
/** `amount`: the ETH a buy spends, the fee in it, or the tokens a sale gives. */
export interface WaveLeg { who: Address; amount: bigint }

// the router's commands, and its own word for "itself" and "whoever called"
const SWEEP = "04", TRANSFER = "05", PORTION = "06", UNWRAP = "0c";
const CALLER: Address = "0x0000000000000000000000000000000000000001", ITSELF: Address = "0x0000000000000000000000000000000000000002";
const AAU = [{ type: "address" }, { type: "address" }, { type: "uint256" }] as const, AU = [{ type: "address" }, { type: "uint256" }] as const;

/** What of a wallet's amount goes through the pool. The fee on a buy is taken off first, and rounded down. */
export const throughPool = (side: Side, amount: bigint, fee: BundleFee): bigint => (side === "buy" ? amount - (amount * fee.bps) / 10_000n : amount);

/** A wallet's whole trade, the bundle's fee in it. `minOut`: what must reach the wallet, after every fee. */
export function bundleCall(way: PoolWay, side: Side, leg: WaveLeg, minOut: bigint, fee: BundleFee, deadline: bigint): Call {
  const net = throughPool(side, leg.amount, fee), c = callOf(way, { side, amount: net, minOut, fee: { bps: 0, recipient: fee.to }, deadline, who: leg.who });
  const { args: [codes, inputs] } = decodeFunctionData({ abi: UNI_ROUTER_ABI, data: c.data }) as unknown as { args: readonly [Hex, readonly Hex[], bigint] };
  let does = codes.slice(2), with_ = [...inputs];
  if (side === "buy") {
    if (leg.amount > net) { does = TRANSFER + does; with_ = [encodeAbiParameters(AAU, [ETH, fee.to, leg.amount - net]), ...with_]; }
  } else {
    // (the last command pays the seller: the ETH is unwrapped to the router first, and the fee taken off there)
    if (does.endsWith(UNWRAP)) with_[with_.length - 1] = encodeAbiParameters(AU, [ITSELF, 0n]);
    else { does = does.slice(0, -2); with_.pop(); }
    does += PORTION + SWEEP;
    with_.push(encodeAbiParameters(AAU, [ETH, fee.to, fee.bps]), encodeAbiParameters(AAU, [ETH, CALLER, minOut]));
  }
  return { to: UNI_ROUTER, data: encodeFunctionData({ abi: UNI_ROUTER_ABI, functionName: "execute", args: [`0x${does}`, with_, deadline] }), value: side === "buy" ? leg.amount : 0n };
}

const MC3: Address = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MANY = parseAbi(["function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])", "function getEthBalance(address) view returns (uint256)"]);
const read = (all: { target: Address; callData: Hex }[]) => ({ to: MC3, data: encodeFunctionData({ abi: MANY, functionName: "aggregate3", args: [all.map((c) => ({ ...c, allowFailure: false }))] }) });
const words = (data: Hex): Hex[] => decodeFunctionResult({ abi: MANY, functionName: "aggregate3", data }).map((r) => r.returnData);
const eth = (who: Address) => ({ target: MC3, callData: encodeFunctionData({ abi: MANY, functionName: "getEthBalance", args: [who] }) });
const coin = (at: Address, who: Address) => ({ target: at, callData: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [who] }) });
const hex = (n: bigint): Hex => `0x${n.toString(16)}`;
const SOMEDAY = 1n << 40n;
/** Below this the last digit is a part of the amount that counts: "1 wei" may have been two. No price is taken from such a trade. */
const CRUMBS = 10_000n;

/** What a wallet of the wave has, and what became of its trade when it was played. */
export interface Played { eth: bigint; weth: bigint; tokens: bigint; stands: Standing; /** null: it goes through */ no: Refused | null; out: bigint; /** to send with */ gas: bigint }
export interface Wave { legs: Played[]; /** what the last one got for how much: every floor comes from it. null: none went through */ last: { out: bigint; amount: bigint } | null; /** the chain's clock, in seconds */ now: number }

interface Reply { returnData?: Hex; status?: string; gasUsed?: Hex; error?: { message?: string; data?: string } }

/** The question to a node (eth_simulateV1): in one block what the wallets have, in the next all their trades one after another. */
export function waveAsk(way: PoolWay, side: Side, legs: readonly WaveLeg[], fee: BundleFee): { params: unknown[]; read: (raw: unknown) => Wave } {
  const buy = side === "buy", order = legs.map((_, i) => i).sort((a, b) => (legs[a].amount > legs[b].amount ? -1 : legs[a].amount < legs[b].amount ? 1 : 0));
  const per = buy ? 3 : 5, has = read(legs.flatMap((l) => [eth(l.who), coin(WETH, l.who), coin(way.token, l.who), ...(buy ? [] : [
    { target: way.token, callData: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [l.who, PERMIT2] }) },
    { target: PERMIT2, callData: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "allowance", args: [l.who, way.token, UNI_ROUTER] }) }])]));
  const calls: { from?: Address; to: Address; data: Hex; value?: Hex }[] = [], at = new Map<number, number>();
  for (const i of order) {
    const { who, amount } = legs[i];
    // (as if nothing were allowed yet: what stands already does not disturb it)
    for (const a of preludes(way, side, amount, { token: 0n, router: 0n, until: 0, weth: 0n }, Number(SOMEDAY))) calls.push({ from: who, to: a.to, data: a.data });
    const c = bundleCall(way, side, legs[i], 1n, fee, SOMEDAY);
    at.set(i, calls.push({ from: who, to: c.to, data: c.data, ...(c.value ? { value: hex(c.value) } : {}) }) - 1);
  }
  const each = buy ? 1 : 2;
  calls.push(read(legs.flatMap((l) => (buy ? [coin(way.token, l.who)] : [eth(l.who), coin(way.token, l.who)]))));
  // (a wallet that cannot pay would end the whole question: each is lent its amount, and is told from what it has)
  const lent = buy ? { stateOverrides: Object.fromEntries(legs.map((l) => [l.who, { balance: hex(l.amount + 10n ** 18n) }])) } : {};
  return {
    params: [{ blockStateCalls: [{ calls: [has] }, { ...lent, calls }], validation: false }, "latest"],
    read: (raw) => {
      const [first, then] = (raw as { timestamp?: string; calls?: Reply[] }[] | null) ?? [], a = first?.calls?.[0], said = then?.calls, b = said?.at(-1);
      if (a?.status !== "0x1" || !a.returnData || said?.length !== calls.length || b?.status !== "0x1" || !b.returnData) throw new Error("The node did not play the trades.");
      const was = words(a.returnData), is = words(b.returnData);
      const all = legs.map((_, i): Played => {
        const w = was.slice(i * per, (i + 1) * per), [e, wrapped, tokens] = w.map((x) => BigInt(x.slice(0, 66))), r = said[at.get(i)!], ok = r.status === "0x1";
        // (a pool whose ETH ends takes only a part of the tokens: that is not the sale that was asked for)
        const part = ok && !buy && (tokens - BigInt(is[i * each + 1].slice(0, 66))) * 1_000n < legs[i].amount * 999n;
        const permit = buy ? null : (decodeFunctionResult({ abi: PERMIT2_ABI, functionName: "allowance", data: w[4] }) as readonly [bigint, number, number]);
        return {
          eth: e, weth: wrapped, tokens, stands: { token: buy ? 0n : BigInt(w[3]), router: permit?.[0] ?? 0n, until: Number(permit?.[1] ?? 0), weth: wrapped },
          no: part ? new Refused("", "empty") : ok ? null : refusal(`${r.error?.data ?? ""} ${r.returnData ?? ""} ${r.error?.message ?? ""}`), out: ok ? BigInt(is[i * each]) - (buy ? tokens : e) : 0n, gas: (BigInt(r.gasUsed ?? "0x0") * 3n) / 2n + 50_000n,
        };
      });
      const through = [...order].reverse().filter((i) => !all[i].no && all[i].out > 0n), end = through.find((i) => all[i].out >= CRUMBS) ?? through[0];
      return { legs: all, last: end === undefined ? null : { out: all[end].out, amount: throughPool(side, legs[end].amount, fee) }, now: Number(BigInt(first.timestamp ?? "0x0")) };
    },
  };
}

/** The least a wallet accepts: what the last of the wave got for as much, less `slipBps`. `out`: what the wallet itself got when it
 *  was played, which counts where that is only crumbs. */
export const waveFloor = (net: bigint, last: { out: bigint; amount: bigint }, slipBps: number, out = CRUMBS): bigint => {
  const keeps = BigInt(10_000 - Math.min(Math.max(slipBps, 0), 5_000)), f = (net * last.out * keeps) / (last.amount * 10_000n), own = (out * keeps) / 10_000n, least = out < CRUMBS && own < f ? own : f;
  return least > 0n ? least : 1n;
};
