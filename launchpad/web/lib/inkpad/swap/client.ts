"use client";
// A trade on INK, from the first typed digit to the receipt.
//
//   quote   one question to Ink's node plays the whole trade for this very wallet (sim.ts). The next node joins in when it is
//           silent, so a stalled line costs 0.4 s and not the trade.
//   press   the trade that was just played is put to the wallet at once: nothing is asked of a node in between. The page
//           plays it once more as the finger comes down; a figure older than two seconds is played again first.
//   land    the receipt from whichever node has it first, while the block is still being built (receipt.ts).
//
// The floor is what the page showed at the press, never less. Nothing is told as done before its receipt, and "not known yet"
// is never told as failed.
import { getAccount, multicall, readContract, switchChain } from "wagmi/actions";
import { encodeFunctionData, getAddress, type Address, type Hex, type TransactionReceipt } from "viem";
import { netMinOut } from "@/lib/feeRouter";
import { venueFeeRouterAddress } from "@/lib/client/feeRouter";
import { sendCode, warmSend } from "@/lib/client/sending";
import { tokenPad } from "@/lib/client/tokenPad";
import { walletWriteGuard, type WalletWriteGuard } from "@/lib/client/walletWriteGuard";
import { inkChain } from "@/components/inkpad/inkChain";
import { wagmiConfig } from "@/lib/wagmi";
import { heldFloor, PriceMoved } from "../liveQuote";
import { INK_EARLY, INK_SPARE, ownNode } from "../nodes";
import { siteFee, type PoolKey, type SiteFee } from "../oneStep";
import { INKPAD } from "../site";
import { checkingSent, tellPlan, whileSwitching, type Step } from "../tradeStep";
import { askAt, firstNode } from "./ask";
import { refusedByOwner } from "./box";
import { covers, TooDear, weigh, type Beside, type Weighed } from "./loss";
import { firstGood } from "./race";
import { landed, moved, TRANSFER, TurnedBack, word } from "./receipt";
import { callOf, feeOn, legsOf, preludes, restOf, routeId, routerOf, WETH, type Call, type Route } from "./route";
import { ask, isRefused, NOBODY, Refused, refusal, type Answer } from "./sim";
import { playFitting, tryOut, type Trial } from "./tried";
import { inkReceipt, sentSoFar, sentUnnamed, type Mark } from "./wait";
import { TO_COIN, wayThrough } from "./ways";

export type Side = "buy" | "sell";
export interface Deal { side: Side; amount: bigint; who?: Address; /** the wallet is known to hold less than it would sell */ short?: boolean }
export interface Quote extends Answer { route: Route; side: Side; amount: bigint; who: Address; fee: SiteFee; /** somebody who does not hold the tokens: a figure, no dry run */ lent: boolean; at: number }

/** A played trade this fresh is the one that is sent. The page plays it again every few seconds while it is on screen, and
 *  once more when a finger or the pointer comes to the button, so a press seldom has to ask. */
export const FRESH_MS = 2_000;
const HEAD_START_MS = 400, FEE_MS = 60_000, LIFE_S = 1_200;

/** The nodes that can play a trade, quickest first. */
const players = () => { const first = firstNode(); return (ownNode(first) ? [first] : [...new Set([INK_EARLY, first, ...INK_SPARE])]).map((url) => askAt(url, 8_000)); };

const play = (q: Parameters<typeof ask>[0]): Promise<Answer> => {
  const { params, read } = ask(q);
  return firstGood(players().map((node) => () => node("eth_simulateV1", params).then(read)), HEAD_START_MS, isRefused);
};

// ------------------------------------------------------------------------------------------------ what a trade is made of

const FEE_ABI = [
  { type: "function", name: "appFeeBps", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "feeRecipient", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;
const KEY_OF = [{ type: "function", name: "keyOf", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] }] }] as const;

/** The contract that names the site's fee and carries the curve's trades. */
async function feeRouter(): Promise<Address> {
  const c = inkChain()?.contracts, at = c?.padFeeRouter || (await venueFeeRouterAddress(INKPAD.chainId, c?.router as Address | undefined));
  if (!at) throw new Error("Trading is not switched on here.");
  return getAddress(at);
}
let fee: { at: number; now: SiteFee } | null = null, asking: Promise<SiteFee> | null = null;
/** The site's fee as the chain has it. Kept for a minute; an older one still counts while it is read again. */
export function siteFeeNow(): Promise<SiteFee> {
  if (!asking && (!fee || Date.now() - fee.at > FEE_MS)) {
    asking = (async () => {
      const address = await feeRouter(), [bps, recipient] = await multicall(wagmiConfig, { chainId: INKPAD.chainId, allowFailure: false, contracts: [{ address, abi: FEE_ABI, functionName: "appFeeBps" }, { address, abi: FEE_ABI, functionName: "feeRecipient" }] });
      fee = { at: Date.now(), now: { bps: Number(bps), recipient: getAddress(recipient) } };
      return fee.now;
    })().finally(() => { asking = null; });
    asking.catch(() => {});
  }
  return fee ? Promise.resolve(fee.now) : asking!;
}

const ways = new Map<string, Promise<Route[]>>();
/** The way to a token launched here: its curve, or its pool. None: a pool in a coin that no way from ETH reaches (the pad's
 *  own box pays in that coin). Kept for the visit; `again` when the curve has closed and the pool has opened. */
export function padWays(token: Address, again = false): Promise<Route[]> {
  const k = token.toLowerCase(), hit = again ? undefined : ways.get(k);
  if (hit) return hit;
  const look = (async (): Promise<Route[]> => {
    const cfg = inkChain();
    const own = cfg && (await tokenPad(cfg, token));
    if (!own) return [];
    const l = own.launch as { mode?: number | bigint; graduated?: boolean; gradV2?: boolean };
    if (Number(l.mode) === 1 && !l.graduated) return [{ via: "curve", token, pad: own.wiring.pad, router: await feeRouter() }];
    const key = (await readContract(wagmiConfig, { chainId: INKPAD.chainId, address: own.wiring.router, abi: KEY_OF, functionName: "keyOf", args: [token] })) as PoolKey;
    const way = wayThrough(token, { v: 4, key });
    return way ? [way] : [];
  })();
  ways.set(k, look);
  look.catch(() => { if (ways.get(k) === look) ways.delete(k); }); // (not read is not "none")
  return look;
}

/** Which of these ways really buy and sell, played through on the chain just now with a little ETH. A way that no node
 *  played is left out; when none was played there is no answer. One that does not hold as much as its amount asks for is played
 *  once more with next to nothing: a small pool is no trap. */
export async function testWays(routes: readonly Route[], amount: bigint | ((r: Route) => bigint)): Promise<Trial[]> {
  const now = await siteFeeNow(), with_ = (r: Route) => (typeof amount === "bigint" ? amount : amount(r));
  const test = (r: Route, n: bigint) => firstGood(players().map((node) => () => tryOut(node, r, n, now)), 2 * HEAD_START_MS, () => false);
  const all = await Promise.allSettled(routes.map((r) => playFitting((n) => test(r, n), with_(r))));
  const played = all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (routes.length && !played.length) throw (all[0] as PromiseRejectedResult).reason;
  return played;
}

// ------------------------------------------------------------------------------------------------------------------ quote

/** Wallets that have allowed a token in Permit2 before, all of it, and not in the one-approval contract (`wallet:token:house`, for
 *  Permit2 is told which router may take it): their sales go that way, so that nobody is asked for more than before. When it runs
 *  out they go over to the other. */
const older = new Set<string>();

/** What a pool's own price would have given for it, before the pool and the size of the trade took anything. */
const stated = (q: Quote): number => Number(q.out) / ((1 - (q.impactBps ?? 0) / 10_000) * (1 - (q.feesBps ?? 0) / 10_000));
/** The answer that brings most. But a pool with a program of its own can state a price that it does not trade at. What is "lost" by such a
 *  price says nothing: a buy that costs 2% was blocked as one that loses 69%, and it can hide a bad one just as well. So where the two do
 *  not agree on the price, the token's own pool is taken, whose price the page shows, as long as it brings nearly as much. */
function bestOf(good: readonly Quote[]): Quote {
  const best = good.reduce((a, b) => (b.out > a.out ? b : a)), main = good.find((q) => q.route.via === "uni" && q.route.main);
  return main && main.out * 100n >= best.out * 98n && Math.abs(stated(best) / stated(main) - 1) > 0.05 ? main : best;
}

/** What the trade brings, by the best of the token's ways. Throws Refused when the chain says no. */
export async function quoteOf(routes: readonly Route[], d: Deal): Promise<Quote> {
  if (!routes.length) throw new Error("This token cannot be traded here.");
  const now = await siteFeeNow(), who = d.who ?? NOBODY, sell = d.side === "sell";
  const one = async (way: Route, turned = false): Promise<Quote> => {
    const mine = `${who}:${way.token}:${(way.via === "uni" && way.house) || ""}`.toLowerCase(), old = sell && way.via === "uni" && !way.permit2 && older.has(mine), route: Route = old ? { ...way, permit2: true } : way;
    const q = { route, side: d.side, amount: d.amount, who, fee: now };
    const full = (a: Answer, lent: boolean): Quote => ({ ...a, ...q, lent, at: Date.now() });
    if (sell && (!d.who || d.short)) return full(await play({ ...q, lend: true }), true);
    try {
      let a = await play(q), paid = d.amount;
      if (!turned && (a.permit2 || (old && preludes(route, "sell", d.amount, a.stands, a.chainNow).length))) { if (old) older.delete(mine); else older.add(mine); return one(way, true); }
      // a pool whose money ends before the amount does: the figures of the part that it takes (found in a step or two)
      for (let n = 0; n < 3 && route.via === "uni" && a.used < paid; n++) { paid = a.used; a = await play({ ...q, amount: paid }); }
      return full(a, false);
    } catch (e) { if (sell && isRefused(e) && e.why === "short") return full(await play({ ...q, lend: true }), true); throw e; }
  };
  const all = await Promise.allSettled(routes.map((way) => one(way))), good = all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  if (good.length) return bestOf(good);
  const no = all.map((r) => (r as PromiseRejectedResult).reason);
  throw no.find((e) => !isRefused(e)) ?? no[0]; // (a way that was not asked could have been the good one: that is not a no)
}

/** So long what is known of an amount holds, and so long a press waits for it. */
const WHOLE_MS = 90_000, WHOLE_WAIT_MS = 2_500;
const wholes = new Map<string, { at: number; back: number | null }>(), beingSold = new Map<string, Promise<number | null>>();
/** What is played again is a buy of a token that was not launched here (launch sites' own, and any other). "": none of that. */
const wholeOf = (q: Quote): string => (q.side === "buy" && q.used > 0n && (q.route.via === "v2" || (q.route.via === "uni" && q.route.taxed)) ? `${routeId(q.route)}:${q.used}` : "");
/** This very amount, bought and sold again on the chain: what is left of the money, 0 to 1; 0: the sale is refused. The page's own test
 *  (testWays) is played with a few dollars, and a token can leave those alone and keep most of a hundred. null: no node said so, or there
 *  is nothing to ask. `young`: what is older than this is asked again. */
export function soldAgain(q: Quote, young = WHOLE_MS): Promise<number | null> {
  const id = wholeOf(q), had = wholes.get(id);
  if (!id) return Promise.resolve(null);
  if (had && Date.now() - had.at < young) return Promise.resolve(had.back);
  const on = beingSold.get(id) ?? firstGood(players().map((node) => () => tryOut(node, q.route, q.used, q.fee)), 2 * HEAD_START_MS, () => false)
    .then((t) => { const back = t.buys ? t.back ?? 0 : null; if (wholes.size > 40) wholes.clear(); wholes.set(id, { at: Date.now(), back }); return back; }, () => null).finally(() => { beingSold.delete(id); });
  beingSold.set(id, on);
  return on;
}
/** The same as far as it is known by now. */
export const soldAgainNow = (q: Quote): number | null => { const had = wholes.get(wholeOf(q)); return had && Date.now() - had.at < WHOLE_MS ? had.back : null; };

// ------------------------------------------------------------------------------------------------------------------ trade

/** The wallet answered with an error, and nobody can say whether it sent the transaction all the same. */
export class MaybeSent extends Error {
  constructor(step: Step) { super(step === "trade" ? "Your wallet may have sent this trade. Look at the trades before you press again." : "Your wallet may have sent this step. Look at your balance before you press again."); this.name = "MaybeSent"; }
}
/** The visitor stopped waiting for the wallet. */
export class Stopped extends Error { constructor() { super("Stopped."); this.name = "Stopped"; } }
/** Pressed before the page had a figure for this amount, and it is one to look at first. Nothing was sent. `loss`: what it would
 *  lose, when it is that much; the next press agrees to it. */
export class LookFirst extends Error { loss?: Weighed; constructor(loss?: Weighed) { super("Look at the figure first."); this.name = "LookFirst"; this.loss = loss; } }

export interface Press {
  side: Side; amount: bigint; routes: readonly Route[];
  /** how much less than the played trade it may bring, in hundredths of a percent */ slippageBps: (q: Quote) => number;
  /** the last played trade the page has, and the answer it is still waiting for */ last?: Quote | null; coming?: Promise<Quote> | null;
  /** the least the page showed at the press; null: the end of a curve, which is worked out again */ seen?: bigint | null;
  /** the trade as it was played just now, before the wallet is asked: the page shows it. false: it has to be looked at first */ played?: (q: Quote) => boolean;
  /** what the page knows of the token's real price, for the way this trade takes */ beside?: (q: Quote) => Beside;
  /** what the visitor agreed to lose on exactly this trade, in hundredths of a percent (null: a loss that nobody can tell). undefined: nobody was asked */ agreed?: number | null;
  /** asked before every question to the wallet */ stopped?: () => boolean;
  /** the trade itself is on its way */ onSent?: (hash: Hex) => void;
}
export interface Traded { side: Side; hash: Hex; receipt: TransactionReceipt; who: Address; /** a sale that paid wrapped ETH (a curve) */ wrapped: boolean; tokens: bigint; eth: bigint; /** what a pool did not take of a buy and came back in another coin than ETH */ back: { coin: Address; amount: bigint; symbol?: string; decimals?: number }[]; /** the time of its block, in seconds */ time: number; /** wei for the token's smallest unit after it (with 18 decimals the same number as ETH for a token) */ price: number | null }

/** One press: how many transactions the wallet had before it, and the steps that went out since. */
interface Book { /** null: not known */ count: Promise<number | null>; /** null as well when it took so long that it may count what was sent meanwhile */ inTime: Promise<number | null>; out: Step[] }
const bookOf = (who: Address, out: Step[] = []): Book => {
  const count = sentSoFar(who);
  return { count, inTime: Promise.race([count, new Promise<null>((r) => setTimeout(() => r(null), 1_500))]), out };
};

async function send(guard: WalletWriteGuard, book: Book, step: Step, c: Call, mark: Mark, gas: bigint | undefined, stopped: () => boolean): Promise<{ hash: Hex; done: Promise<TransactionReceipt> }> {
  if (stopped()) throw new Stopped();
  const { sendTransaction } = await sendCode();
  const who = guard.binding.account, since = Date.now(), before = book.out.length, at = (n: number | null) => (n === null ? null : n + before);
  let hash: Hex, asked = false;
  try {
    hash = await guard.run(async (bound) => {
      if (stopped()) throw new Stopped();
      asked = true;
      return sendTransaction(wagmiConfig, { ...bound, to: c.to, data: c.data, value: c.value, ...(gas ? { gas } : {}) });
    });
  } catch (e) {
    if (!asked || refusedByOwner(e)) throw e;
    const looked = checkingSent(), found = await sentUnnamed(who, { data: c.data, mark }, at(await book.inTime), since);
    looked(!!found && found !== "no");
    if (found === "no") throw e;
    if (!found) throw new MaybeSent(step);
    hash = found;
  }
  book.out.push(step);
  const done = inkReceipt(hash, { from: who, nonce: book.count.then(at) });
  done.catch(() => {});
  return { hash, done };
}

/** Why a trade that landed was turned back: the same call, asked at the block before it. */
async function whyTurnedBack(c: Call, who: Address, receipt: TransactionReceipt, side: Side): Promise<string> {
  const nothing = side === "buy" ? "Nothing was bought, only the network fee was spent." : "Nothing was sold, only the network fee was spent.";
  try {
    await players()[0]("eth_call", [{ from: who, to: c.to, data: c.data, value: `0x${c.value.toString(16)}` }, `0x${(receipt.blockNumber - 1n).toString(16)}`]);
  } catch (e) {
    const x = e as { data?: unknown; message?: string };
    if (refusal(`${typeof x.data === "string" ? x.data : JSON.stringify(x.data ?? "")} ${x.message ?? ""}`, true).why === "slipped") return `The price moved past your slippage limit while the trade was landing. ${nothing}`;
  }
  return `The trade was turned back on Ink. ${nothing}`;
}

const WITHDRAWAL = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
/** The ETH a sale paid out. A router that unwraps it says how much that was, and Uniswap's takes the site's fee off it before it
 *  pays; ETH that was never wrapped leaves no trace in a receipt, and there the played trade's figure stands. */
function paidOut(q: Quote, receipt: TransactionReceipt, who: Address): bigint {
  const { route } = q;
  if (route.via === "curve") return moved(receipt, WETH, who).got || q.out;
  if (route.via === "v2") return unwrapped(receipt, route.router) || q.out;
  const gross = legsOf(route, "sell").at(-1)!.to.toLowerCase() === WETH ? unwrapped(receipt, routerOf(route)) : 0n;
  return gross - siteFee(gross, q.fee.bps) || q.out;
}
/** The wrapped ETH that `by` turned back into ETH in it. */
const unwrapped = (receipt: TransactionReceipt, by: Address): bigint => receipt.logs.filter((l) => l.address.toLowerCase() === WETH && l.topics[0] === WITHDRAWAL && l.topics[1]?.toLowerCase() === word(by)).reduce((n, l) => n + BigInt(l.data.slice(0, 66)), 0n);

/** What it throws says as well what had gone out by then (`out`), and which step it speaks of when that is not the trade
 *  itself (`step`): wrapped ETH and an allowance stay when the trade does not come. */
export function trade(p: Press): Promise<Traded> {
  const out: Step[] = [];
  return putThrough(p, out).catch((e: unknown) => { throw e && typeof e === "object" ? Object.assign(e, { out }) : e; });
}
async function putThrough(p: Press, out: Step[]): Promise<Traded> {
  warmSend();
  const { chainId } = INKPAD, stopped = p.stopped ?? (() => false), guard = walletWriteGuard(chainId), who = guard.binding.account;
  if (getAccount(wagmiConfig).chainId !== chainId) await whileSwitching(() => switchChain(wagmiConfig, { chainId, connector: guard.binding.connector }));
  const deal: Deal = { side: p.side, amount: p.amount, who }, book = bookOf(who, out);
  if (stopped()) throw new Stopped();
  const fits = (q: Quote | null | undefined): q is Quote => !!q && q.side === p.side && q.amount === p.amount && !q.lent && q.who.toLowerCase() === who.toLowerCase() && Date.now() - q.at < FRESH_MS;
  const had = fits(p.last) ? p.last : await p.coming?.catch(() => null);
  let q = fits(had) ? had : await quoteOf(p.routes, deal);
  if (q.lent) throw new Refused("", "short");
  const shown = p.played ? p.played(q) : true;
  // Whoever calls this: a buy that would lose half or more goes to no wallet, and nothing that loses a lot goes unasked (loss.ts)
  const fairly = (x: Quote) => { const w = weigh(x, { ...p.beside?.(x), whole: soldAgainNow(x) }); if (w.verdict === "stop") throw new TooDear(w); if (w.verdict === "ask" && !covers(p.agreed, w)) throw new LookFirst(w); };
  fairly(q);
  if (!shown) throw new LookFirst();
  // (mostly known by now: the page asks for it as soon as the typing rests. Where no node says so in time the trade goes on: the test with
  // a small amount has passed)
  if (p.side === "buy" && (await Promise.race([soldAgain(q), new Promise<null>((r) => setTimeout(() => r(null), WHOLE_WAIT_MS))])) !== null) fairly(q);
  // only a part of it can be bought (a pool's money ends, or a curve does before the page had a figure): the page shows how much now
  if (p.side === "buy" && q.used < p.amount && (q.route.via === "uni" || p.seen === undefined)) throw new PriceMoved();
  const seen = p.seen === undefined ? netMinOut(q.out, p.slippageBps(q)) : p.seen ?? undefined; // (what the page shows from here on binds as well)
  const ahead = preludes(q.route, p.side, p.amount, q.stands, q.chainNow);
  const wrapped = p.side === "sell" && q.route.via === "curve"; // (a curve pays wrapped ETH: `unwrap` is this plan's last step)
  tellPlan([...ahead.map((a) => a.step), "trade", ...(wrapped ? ["unwrap" as const] : [])]);
  if (ahead.length) {
    // put to the wallet one after another, without waiting for the one before to land: by the time the last is confirmed the
    // first usually has
    const under: Promise<unknown>[] = [];
    for (const a of ahead) { const s = await send(guard, book, a.step, a, { address: a.to, topics: [null, word(who)] }, undefined, stopped); const done = s.done.then((r) => landed(r, s.hash, who, a.to)).catch((e: Error) => { throw Object.assign(e, { step: a.step }); }); done.catch(() => {}); under.push(done); }
    await Promise.all(under);
    for (let n = 0; ; n++) {
      q = await quoteOf([q.route], deal);
      if (!q.lent && !preludes(q.route, p.side, p.amount, q.stands, q.chainNow).length) break;
      if (n >= 6) throw new Error("Your wallet allowed less than this trade needs. Allow at least that amount, then try again.");
      await new Promise((r) => setTimeout(r, 400)); // (a node that is a moment behind)
    }
    p.played?.(q); fairly(q);
  }
  const minOut = heldFloor(q.out, netMinOut(q.out, p.slippageBps(q)), seen);
  const taxed = p.side === "buy" && q.route.via === "uni" && q.route.taxed;
  const call = callOf(q.route, { side: p.side, amount: p.amount, minOut, fee: feeOn(q.route, q.fee), deadline: BigInt(q.chainNow + Math.ceil((Date.now() - q.at) / 1000) + LIFE_S), who, ...(taxed ? { holdAtLeast: q.held + minOut } : {}) });
  const s = await send(guard, book, "trade", call, { address: q.route.token, topics: p.side === "buy" ? [TRANSFER, null, word(who)] : [TRANSFER, word(who)] }, q.gas, stopped);
  p.onSent?.(s.hash);
  const receipt = await s.done;
  if (receipt.status !== "success") throw new TurnedBack(s.hash, await whyTurnedBack(call, who, receipt, p.side));
  landed(receipt, s.hash, who, call.to, (r) => { const m = moved(r, q.route.token, who); return p.side === "buy" ? m.got > 0n : m.gave > 0n; });
  const m = moved(receipt, q.route.token, who), rest = p.side === "buy" ? restOf(q.route, "buy").map((r) => r.coin) : [], isWeth = (c: Address) => c.toLowerCase() === WETH;
  const back = rest.filter((c) => !isWeth(c)).map((coin) => { const known = TO_COIN.find((c) => c.coin.toLowerCase() === coin.toLowerCase()); return { coin, amount: moved(receipt, coin, who).got, symbol: known?.symbol, decimals: known?.decimals }; }).filter((b) => b.amount > 0n);
  return {
    side: p.side, wrapped, hash: s.hash, receipt, who, tokens: p.side === "buy" ? m.got || q.out : m.gave || p.amount,
    eth: p.side === "buy" ? p.amount - (rest.some(isWeth) ? unwrapped(receipt, routerOf(q.route)) : 0n) : paidOut(q, receipt, who), back,
    time: q.chainNow + Math.max(0, Number(receipt.blockNumber) - q.block), price: q.priceAfter,
  };
}

const WITHDRAW = [{ type: "function", name: "withdraw", stateMutability: "nonpayable", inputs: [{ type: "uint256" }], outputs: [] }] as const;
/** ETH that lies in its token form back to plain ETH: one confirmation, the coin's own `withdraw`. The last step of a sale on a
 *  curve, or by itself. */
export async function unwrap(amount: bigint, stopped: () => boolean = () => false): Promise<TransactionReceipt> {
  const { chainId } = INKPAD, guard = walletWriteGuard(chainId), who = guard.binding.account;
  if (getAccount(wagmiConfig).chainId !== chainId) await whileSwitching(() => switchChain(wagmiConfig, { chainId, connector: guard.binding.connector }));
  const s = await send(guard, bookOf(who), "unwrap", { to: WETH, data: encodeFunctionData({ abi: WITHDRAW, functionName: "withdraw", args: [amount] }), value: 0n }, { address: WETH, topics: [null, word(who)] }, undefined, stopped), receipt = await s.done;
  landed(receipt, s.hash, who, WETH, () => true, "This step was turned back on Ink. Your ETH is where it was.");
  return receipt;
}
