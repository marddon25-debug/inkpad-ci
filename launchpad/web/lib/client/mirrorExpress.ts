"use client";
// Trade a Uni stock through MirrorExpress (contracts/src/mirror/MirrorExpress.sol): at the on-chain
// price, no pool, no signed quote. Instant while the Express holds what you buy (stock that earlier
// trades left behind). On v3 a buy can otherwise wait in escrow at the fill fee: the fill bot buys and
// locks the real stock and it arrives in minutes; unfilled by the deadline, you take it all back
// (from insurance if the bot had drawn it). Eligibility lives on the desk
// (prepareMirrorTrade in lib/client/mirrorDesk.ts attests once).
import { BaseError, ContractFunctionRevertedError, decodeEventLog, erc20Abi, getAddress, parseAbi, type Address, type Hex } from "viem";
import { getPublicClient, readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { TradeStep } from "@/lib/client/mirrorDesk";
import { getRef } from "@/lib/client/referral";

/** The visitor's first-touch referrer (?ref=), if it's an address other than the trader: 20% of the fee, on chain. */
export function onchainRef(user: Address): Address | null {
  const r = getRef();
  if (!/^0x[0-9a-fA-F]{40}$/.test(r)) return null;
  const a = getAddress(r);
  return a === getAddress(user) ? null : a;
}

export const expressAbi = parseAbi([
  "function quoteBuy(address token, uint256 usdcIn) view returns (uint256 out, uint256 fee, bool instant)",
  "function quoteSell(address token, uint256 amount) view returns (uint256 out, uint256 fee, bool instant)",
  "function buy(address token, uint256 usdcIn, uint256 minOut, bool queue) returns (uint256)",
  "function sell(address token, uint256 amount, uint256 minUsdc, bool queue) returns (uint256)",
  "function buyWithRef(address token, uint256 usdcIn, uint256 minOut, bool queue, address ref) returns (uint256)",
  "function sellWithRef(address token, uint256 amount, uint256 minUsdc, bool queue, address ref) returns (uint256)",
  "function cancel(uint256 id)",
  "function orderCount() view returns (uint256)",
  "function orders(uint256) view returns (address user, address token, bool buy, bool done, uint64 placedAt, uint128 escrow, uint128 owed, uint128 fee)",
  "function iou(address) view returns (uint256)",
  "function claimIou(address to)",
  "function timeout() view returns (uint32)",
  "function feeBps() view returns (uint16)",
  "function halted() view returns (bool)",
  "function listedToken(address) view returns (bool)",
  "event Traded(uint256 indexed id, address indexed user, address indexed token, bool buy, uint256 tokenAmount, uint256 usdcAmount, uint256 fee, bool instant)",
  "event OrderPlaced(uint256 indexed id, address indexed user, address indexed token, bool buy, uint256 escrow, uint256 owed)",
  "error NotInstant()", "error NoPrice()", "error NotAttested()", "error IsHalted()", "error NotListed()", "error TooLarge(uint256 max)",
  "error Slippage(uint256 out, uint256 min)", "error TooEarly(uint256 at)", "error Done()", "error NotYours()", "error ZeroAmount()",
  "error TooSmall(uint256 min)",
]);

/** v3 only (bot-filled buys): its `orders` row carries the deadline and what the bot drew. */
const v3Abi = parseAbi([
  "function orders(uint256) view returns (address user, address token, bool buy, bool done, uint64 placedAt, uint64 deadline, uint128 escrow, uint128 owed, uint128 fee, uint128 drawn)",
  "function fillFeeBps() view returns (uint16)",
  "function waitingBuys() view returns (bool)",
  "function insurance() view returns (uint256)",
]);

const ver = new Map<string, Promise<boolean>>();
/** Is the Express at `address` v3 (bot-filled buys)? v2 has no fillFeeBps. */
export function expressIsV3(chainId: number, address: Address): Promise<boolean> {
  const k = `${chainId}:${address}`;
  if (!ver.has(k)) {
    const p = readContract(wagmiConfig, { chainId, address, abi: v3Abi, functionName: "fillFeeBps" }).then(() => true).catch(() => false);
    p.then((ok) => { if (!ok) setTimeout(() => ver.delete(k), 60_000); });
    ver.set(k, p);
  }
  return ver.get(k)!;
}

const ERRORS: Record<string, string> = {
  NotInstant: "Not in stock right now.",
  NoPrice: "The on-chain price is paused or stale: trading resumes when it updates.",
  NotAttested: "Confirm eligibility first.",
  IsHalted: "Trading is paused by the guardian. Waiting orders can still be taken back.",
  NotListed: "This Uni stock isn't on the Express.",
  TooLarge: "Above the per-trade limit.",
  Slippage: "The price moved past your limit - nothing was sent. Try again.",
  TooEarly: "Not yet: an order can be taken back once its wait is over.",
  TooSmall: "A buy that waits for the real stock is at least $10.",
  Done: "That order is already filled or taken back.",
  NotYours: "Only the order's owner can take it back.",
};

export function expressErrorText(e: unknown): string | null {
  if (!(e instanceof BaseError)) return null;
  const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  const name = rev?.data?.errorName;
  return name && ERRORS[name] ? ERRORS[name] : null;
}

const live = new Map<string, Promise<boolean>>();
/** Is the Express deployed at `address` (the app file carries its planned address before it is)? */
export function expressLive(chainId: number, address: Address | null): Promise<boolean> {
  if (!address) return Promise.resolve(false);
  const k = `${chainId}:${address}`;
  if (!live.has(k)) {
    const c = getPublicClient(wagmiConfig, { chainId });
    const p = (c ? c.getCode({ address }) : Promise.resolve(undefined)).then((x) => !!x && x !== "0x").catch(() => false);
    p.then((ok) => { if (!ok) setTimeout(() => live.delete(k), 60_000); });
    live.set(k, p);
  }
  return live.get(k)!;
}

export interface ExpressQuote {
  out: bigint; fee: bigint; instant: boolean; feeBps: number;
  /** A buy that isn't instant can wait for the fill bot (v3, fills on): `out` and `fee` are then at the fill fee. */
  botFill: boolean; fillFeeBps: number;
}

/** buy: `amount` = USDC in, fee included (6 dp); sell: Uni token raw units. */
export async function expressQuote(chainId: number, express: Address, token: Address, side: "buy" | "sell", amount: bigint): Promise<ExpressQuote> {
  const v3 = await expressIsV3(chainId, express);
  const [[out, fee, instant], feeBps, waiting, fillFeeBps] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: express, abi: expressAbi, functionName: side === "buy" ? "quoteBuy" : "quoteSell", args: [token, amount] }),
    readContract(wagmiConfig, { chainId, address: express, abi: expressAbi, functionName: "feeBps" }),
    v3 ? readContract(wagmiConfig, { chainId, address: express, abi: v3Abi, functionName: "waitingBuys" }) : Promise.resolve(false),
    v3 ? readContract(wagmiConfig, { chainId, address: express, abi: v3Abi, functionName: "fillFeeBps" }) : Promise.resolve(0),
  ]);
  return { out, fee, instant, feeBps: Number(feeBps), botFill: side === "buy" && !instant && waiting, fillFeeBps: Number(fillFeeBps) };
}

export interface ExpressResult { hash: Hex; id: bigint; instant: boolean; tokenAmount: bigint; usdc: bigint }

/** Trade (call prepareMirrorTrade first). Fills at once when it can, else waits as an escrow order. */
export async function expressTrade(p: {
  chainId: number; express: Address; usdc: Address; token: Address; user: Address;
  side: "buy" | "sell"; amount: bigint; minOut: bigint; onStep?: (s: TradeStep) => void;
  /** Wait in escrow if it can't fill now (a sell the user chose to queue, or a v3 buy for the fill bot); else revert NotInstant. */
  queue?: boolean;
}): Promise<ExpressResult> {
  const buy = p.side === "buy";
  const pay = buy ? p.usdc : p.token;
  const allowance = await readContract(wagmiConfig, { chainId: p.chainId, address: pay, abi: erc20Abi, functionName: "allowance", args: [p.user, p.express] });
  if (allowance < p.amount) {
    p.onStep?.("approve");
    const h = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.user, address: pay, abi: erc20Abi, functionName: "approve", args: [p.express, p.amount] });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash: h });
    if (rc.status !== "success") throw new Error(`The approval reverted: ${h}`);
  }
  p.onStep?.("fill");
  const ref = onchainRef(p.user);
  const call = ref
    ? { functionName: buy ? ("buyWithRef" as const) : ("sellWithRef" as const), args: [p.token, p.amount, p.minOut, !!p.queue, ref] as const }
    : { functionName: buy ? ("buy" as const) : ("sell" as const), args: [p.token, p.amount, p.minOut, !!p.queue] as const };
  await simulateContract(wagmiConfig, { chainId: p.chainId, account: p.user, address: p.express, abi: expressAbi, ...call } as never);
  const hash = await writeContract(wagmiConfig, { chainId: p.chainId, account: p.user, address: p.express, abi: expressAbi, ...call } as never);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.chainId, hash });
  if (rc.status !== "success") throw new Error(`The trade reverted: ${hash}`);
  p.onStep?.("done");
  for (const l of rc.logs) {
    if (getAddress(l.address) !== getAddress(p.express)) continue;
    try {
      const ev = decodeEventLog({ abi: expressAbi, data: l.data, topics: l.topics });
      if (ev.eventName === "Traded") return { hash, id: ev.args.id, instant: true, tokenAmount: ev.args.tokenAmount, usdc: ev.args.usdcAmount };
      if (ev.eventName === "OrderPlaced") return { hash, id: ev.args.id, instant: false, tokenAmount: buy ? ev.args.owed : ev.args.escrow, usdc: buy ? ev.args.escrow : ev.args.owed };
    } catch { /* another event */ }
  }
  return { hash, id: -1n, instant: true, tokenAmount: 0n, usdc: 0n };
}

export interface ExpressOrder {
  id: bigint; token: Address; buy: boolean; done: boolean; placedAt: number; escrow: bigint; owed: bigint; cancelAt: number;
  /** v3: the fill bot has drawn its USDC and is buying the real stock. */
  drawn: boolean;
}

/** This user's orders among the latest `scan` (newest first). */
export async function expressOrders(chainId: number, express: Address, user: Address, scan = 300): Promise<ExpressOrder[]> {
  const c = getPublicClient(wagmiConfig, { chainId });
  if (!c) return [];
  const [n, timeout] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: express, abi: expressAbi, functionName: "orderCount" }),
    readContract(wagmiConfig, { chainId, address: express, abi: expressAbi, functionName: "timeout" }),
  ]);
  const ids: bigint[] = [];
  for (let i = n - 1n; i >= 0n && ids.length < scan; i--) ids.push(i);
  if (!ids.length) return [];
  const v3 = await expressIsV3(chainId, express);
  const r = await c.multicall({ allowFailure: true, contracts: ids.map((id) => ({ address: express, abi: v3 ? v3Abi : expressAbi, functionName: "orders" as const, args: [id] as const })) });
  const me = getAddress(user);
  return r.flatMap((x, i) => {
    if (x.status !== "success") return [];
    if (v3) {
      const [u, token, buy, done, placedAt, deadline, escrow, owed, , drawn] = x.result as readonly [Address, Address, boolean, boolean, bigint, bigint, bigint, bigint, bigint, bigint];
      if (getAddress(u) !== me) return [];
      return [{ id: ids[i], token, buy, done, placedAt: Number(placedAt), escrow, owed, cancelAt: Number(deadline), drawn: drawn > 0n }];
    }
    const [u, token, buy, done, placedAt, escrow, owed] = x.result as readonly [Address, Address, boolean, boolean, bigint, bigint, bigint, bigint];
    if (getAddress(u) !== me) return [];
    return [{ id: ids[i], token, buy, done, placedAt: Number(placedAt), escrow, owed, cancelAt: Number(placedAt) + Number(timeout), drawn: false }];
  });
}

export async function expressCancel(chainId: number, express: Address, user: Address, id: bigint): Promise<Hex> {
  await simulateContract(wagmiConfig, { chainId, account: user, address: express, abi: expressAbi, functionName: "cancel", args: [id] });
  const hash = await writeContract(wagmiConfig, { chainId, account: user, address: express, abi: expressAbi, functionName: "cancel", args: [id] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`Taking the order back reverted: ${hash}`);
  return hash;
}

/** v3: a refund insurance couldn't pay in full yet (USDC 6 dp), paid as insurance refills. */
export async function expressIou(chainId: number, express: Address, user: Address): Promise<bigint> {
  if (!(await expressIsV3(chainId, express))) return 0n;
  return readContract(wagmiConfig, { chainId, address: express, abi: expressAbi, functionName: "iou", args: [user] });
}

export async function expressClaimIou(chainId: number, express: Address, user: Address): Promise<Hex> {
  await simulateContract(wagmiConfig, { chainId, account: user, address: express, abi: expressAbi, functionName: "claimIou", args: [user] });
  const hash = await writeContract(wagmiConfig, { chainId, account: user, address: express, abi: expressAbi, functionName: "claimIou", args: [user] });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`Claiming the refund reverted: ${hash}`);
  return hash;
}
