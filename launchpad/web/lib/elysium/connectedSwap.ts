// One connected-wallet trade through UniElysiumRouter, for the swap card and the market panel (sells fork-proven
// 2026-11-05 on every Elysium pool type). Every step is its own wallet transaction, sent by the caller's `send`:
//   - sell: an EXACT approval when the router may not take the amount yet (audit: no unlimited approvals here);
//   - a v4 pool quoted in a WRAPPED HYPE (e/acc's WHYPE, Kleos' wrapper): the router needs that wrapper in hand, so a
//     buy wraps + approves it first and a sell unwraps what it paid (swapCall erc20 mode);
//   - the floor (minOut) is the ROUTER'S OWN answer for this wallet, simulated right before the swap, less slippage:
//     a hook or a fee-on-transfer token pays less than the pool price says, and a price-based floor reverted those.
import { encodeFunctionData, erc20Abi, parseAbi, type Address, type Hex } from "viem";
import { NATIVE, routerAddress, swapCall, type ElysiumToken } from "./market";

const WRAP = parseAbi(["function deposit() payable", "function withdraw(uint256)"]);
type T = Pick<ElysiumToken, "address" | "pool">;
export type SwapStep = { to: Address; data: Hex; value: bigint; label: string };
export type SwapReader = {
  call: (a: { account: Address; to: Address; data: Hex; value?: bigint }) => Promise<{ data?: Hex }>;
  readContract: (a: { address: Address; abi: typeof erc20Abi; functionName: "allowance" | "balanceOf"; args: readonly Address[] }) => Promise<unknown>;
};

/** The wrapper a v4 pool quotes this token in, or null when it trades against native HYPE (or isn't v4). */
export function wrapperOf(t: T): Address | null {
  const p = t.pool;
  if (p.v !== "v4") return null;
  const tok = t.address.toLowerCase();
  const q = (p.t0.toLowerCase() === tok ? p.t1 : p.t0).toLowerCase();
  return q === NATIVE ? null : (q as Address);
}

/** Router-simulated output for this wallet, less `slipBps`. */
export async function routerFloor(pub: SwapReader, t: T, buy: boolean, amountIn: bigint, me: Address, slipBps: number): Promise<bigint> {
  const w = wrapperOf(t);
  const data = swapCall(t, buy, amountIn, 0n, me, undefined, undefined, !!w);
  let raw: Hex | undefined;
  // once more after a pause: the node can answer from just before the approval / wrap that this trade needs landed
  for (let a = 0; ; a++) {
    try { raw = (await pub.call({ account: me, to: routerAddress(), data, value: buy && !w ? amountIn : 0n })).data; break; }
    catch (e) { if (a >= 1) throw e; await new Promise((ok) => setTimeout(ok, 1500)); }
  }
  const out = raw && raw.length >= 66 ? BigInt(raw.slice(0, 66)) : 0n;
  if (out <= 0n) throw new Error("The pool quoted nothing for this size. Try a smaller amount.");
  return (out * BigInt(10_000 - slipBps)) / 10_000n;
}

async function balanceAfter(pub: SwapReader, token: Address, me: Address, floor: bigint): Promise<bigint> {
  let b = 0n;
  for (let i = 0; i < 4; i++) {
    b = (await pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [me] })) as bigint;
    if (b > floor) return b;
    await new Promise((ok) => setTimeout(ok, 1200));
  }
  return b;
}

/** Runs the trade; resolves with the swap's hash. `send` signs ONE step and resolves once it landed (throws if not). */
/** `deadlineS`: how long the swap stays valid once signed (the wallet surfaces pass SWAP_DEADLINE_S, 60 s). */
export async function runConnectedSwap(pub: SwapReader, t: T, buy: boolean, amountIn: bigint, me: Address, slipBps: number, symbol: string, send: (s: SwapStep) => Promise<Hex>, deadlineS?: number): Promise<Hex> {
  const router = routerAddress();
  const w = wrapperOf(t);
  const token = t.address as Address;
  if (!buy) {
    const allow = (await pub.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [me, router] })) as bigint;
    if (allow < amountIn) await send({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amountIn] }), value: 0n, label: `Approve ${symbol}` });
  }
  if (buy && w) {
    await send({ to: w, data: encodeFunctionData({ abi: WRAP, functionName: "deposit" }), value: amountIn, label: "Wrap HYPE" });
    await send({ to: w, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [router, amountIn] }), value: 0n, label: "Approve wrapped HYPE" });
  }
  const wBefore = w && !buy ? ((await pub.readContract({ address: w, abi: erc20Abi, functionName: "balanceOf", args: [me] })) as bigint) : 0n;
  let hash: Hex;
  try {
    const min = await routerFloor(pub, t, buy, amountIn, me, slipBps);
    hash = await send({ to: router, data: swapCall(t, buy, amountIn, min, me, undefined, undefined, !!w, deadlineS), value: buy && !w ? amountIn : 0n, label: `${buy ? "Buy" : "Sell"} ${symbol}` });
  } catch (e) {
    // a buy that wrapped but never swapped: give the HYPE back rather than leave it wrapped
    if (buy && w) await send({ to: w, data: encodeFunctionData({ abi: WRAP, functionName: "withdraw", args: [amountIn] }), value: 0n, label: "Unwrap back to HYPE" }).catch(() => {});
    throw e;
  }
  if (!buy && w) {
    const got = (await balanceAfter(pub, w, me, wBefore)) - wBefore;
    if (got > 0n) await send({ to: w, data: encodeFunctionData({ abi: WRAP, functionName: "withdraw", args: [got] }), value: 0n, label: "Unwrap to HYPE" });
  }
  return hash;
}
