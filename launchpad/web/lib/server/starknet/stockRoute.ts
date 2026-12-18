import "server-only";
// Direct Uni stocks on Starknet, server side (lib/starknet/stockRoute.ts has the flow and the pure parts). No reserve:
// a buy runs the live Arc instant route (lib/server/mirrorBuyRoute.ts) and a sale the instant sell route
// (lib/server/mirrorSellRoute.ts), each through ownerless Arc boxes (contracts/src/mirror/StarknetStockBox.sol).
//
// A buy uses TWO boxes, because the Relay request names its recipient and the box that pays it commits to the request:
//   deliver box D (no Relay data): Relay's `user`/`refundTo` and the route's `arcTo`; receives the Uni stock (forwarded
//                                  to Starknet) or Relay's refund (home to Starknet after its deadline);
//   pay box P (D's order + the quoted Relay deposit): Circle mints the user's USDC here; `run` makes exactly that deposit.
// A sale uses one box S: the copy lands there, `sell` burns it to the sell router (payee S), `home` sends the USDC back.
// Every step is permissionless; this keeper only pays Arc gas (cents), the Hyperlane fee into Starknet (as `forward`'s
// msg.value, audit F1) and the sale's CCIP fee (repaid from the proceeds). Env: STARKNET_STOCK_BOX_FACTORY (Arc),
// MIRROR_RELAYER_KEY (the Arc sender).
//
// Progress follows the CHAIN, never only this keeper's own sends (2026-12-09 fix): every tick reads the boxes' state and
// events (Ran / Forwarded / Sold / Home, by anyone), so a step a stranger ran counts as done and its follow-up (the
// Robinhood sale, the Starknet mint, the fast lane) runs off that stranger's transaction. A send's hash is saved before
// its receipt is awaited; a send that times out is settled from its receipt on a later tick, and resent only once it has
// mined nowhere for PENDING_STALE_MS. Every box step is idempotent on chain (a second `run`/`sell` reverts Done, a second
// `forward`/`home` reverts Nothing), so a resend can never act twice.
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, erc20Abi, fallback, formatUnits, getAddress, http, keccak256, parseAbi, type Address, type Hex } from "viem";
import { FastError, relayerAccount, relayerKey, relaySend } from "../mirrorFast";
import { once } from "../mirrorCosigner";
import { routeBuyQuote, routeDeliver } from "../mirrorBuyRoute";
import { queueRoute } from "../mirrorQueue";
import { routeSell, routeSellQuote } from "../mirrorSellRoute";
import { kvLoad, kvSave } from "../kv";
import { mirrorOf } from "./mirrors";
import { cctpOutFees, cctpOutSplit } from "./cctpOut";
import { cctpFees, cctpRelay, relayerConfigured as cctpRelayerConfigured } from "./cctp";
import { relayToStarknet } from "../multichain/starknetRelay";
import { snCall } from "./rpc";
import {
  ARC_CCTP_DOMAIN, ARC_HYP_DOMAIN, BOX_MAX_CCTP_FEE_BPS, BUY_TTL_S, SELL_TTL_S, boxAbi, boxAddress, boxFactoryAbi, buyCalls, buySeconds,
  sellCalls, sellSeconds, snBytes32, type BoxOrder, type SnCall,
} from "../../starknet/stockRoute";

const ARC_HOSTS = ["https://arc.drpc.org", "https://rpc.mainnet.arc.io"];
/** Log reads: the public Arc endpoint takes wide windows (lib/server/starknet/mirrors.ts); dRPC's free plan refuses them. */
const ARC_LOG_HOSTS = [process.env.MULTICHAIN_RELAY_ARC_RPC || "https://rpc.mainnet.arc.io", "https://arc.drpc.org"];
const USDC = "0x3600000000000000000000000000000000000000" as Address;
const HUB = "0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49" as Address; // StarknetStockBox.HUB
const SELL_ROUTER = "0xB0e2f613448c893b6D92D18A3fe260069574fD4c" as Address; // StarknetStockBox.SELL_ROUTER
const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const ZERO32 = `0x${"0".repeat(64)}` as Hex;
/** Hyperlane's Starknet domain (StarknetStockBox.HYP_STARKNET). */
const HYP_STARKNET = 358974494;
/** A deliver box may only send Relay's refund home after this (a late fill still forwards its stock meanwhile). */
const DELIVER_TTL_S = 3600;
/** Smallest USDC (6 dp) worth sending home: below it Circle's fee eats it. */
const HOME_MIN = 200_000n;
/** `run` / `sell` revert TooLate once the block is past the order's deadline: neither is sent this close to it (Arc
 *  makes a block every ~0.5 s; the margin covers the send, the clock skew and a slow block). A sale then goes back to
 *  Starknet after the deadline instead (`forward`), a buy's USDC goes home. */
export const RUN_MARGIN_S = 5n;
export const SELL_MARGIN_S = 15n;
/** How long a tick waits for its own send's receipt before handing the step to the next tick. */
const RECEIPT_WAIT_MS = 20_000;
/** A send not mined anywhere after this is treated as dropped, and the step may be sent again. */
export const PENDING_STALE_MS = 3 * 60_000;
/** Box event scan: blocks per log read, reads per tick (the cursor persists in the order). */
const LOG_STEP = 5_000n;
const LOG_MAX_READS = 20;
/** Arc blocks are ~0.5 s apart; an order without a saved start block is scanned as if they were 0.3 s (starts earlier). */
const ARC_BLOCK_S_FLOOR = 0.3;
const warpAbi = parseAbi(["function quoteGasPayment(uint32) view returns (uint256)"]);
const hubAbi = parseAbi([
  "function quoteRedeemTo(address token, uint256 amount, address to) view returns (uint256)",
  "function minRedeem(address token) view returns (uint256)",
]);
/** StarknetStockBox's events (contracts/src/mirror/StarknetStockBox.sol; pinned against the source in the tests). */
export const BOX_EVENTS = parseAbi([
  "event Ran(bytes32 indexed orderHash, uint256 value)",
  "event Forwarded(bytes32 indexed orderHash, bytes32 indexed snUser, uint256 amount, bytes32 messageId)",
  "event Sold(bytes32 indexed orderHash, uint256 amount, uint256 ccipFee)",
  "event Home(bytes32 indexed orderHash, bytes32 indexed snUser, uint256 amount, uint256 repaid)",
]);

const arc = () => createPublicClient({ pollingInterval: 250, transport: fallback(ARC_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 4_000 })), { retryCount: 1 }) });
const arcLogs = () => createPublicClient({ transport: fallback(ARC_LOG_HOSTS.map((h) => http(h, { retryCount: 0, timeout: 8_000 })), { retryCount: 1 }) });

export function stockRouteFactory(): Address | null {
  const f = (process.env.STARKNET_STOCK_BOX_FACTORY || "").trim();
  return /^0x[0-9a-fA-F]{40}$/.test(f) ? getAddress(f) : null;
}
export const stockRouteLive = () => !!stockRouteFactory() && !!relayerKey();

let implHit: { f: Address; impl: Address } | null = null;
async function implementation(f: Address): Promise<Address> {
  if (implHit?.f === f) return implHit.impl;
  const impl = await arc().readContract({ address: f, abi: boxFactoryAbi, functionName: "implementation" });
  implHit = { f, impl: getAddress(impl) };
  return implHit.impl;
}

// ---------------------------------------------------------------- orders (KV)

type Wire<T> = { [K in keyof T]: T[K] extends bigint ? string : T[K] };
const toWire = (o: BoxOrder): Wire<BoxOrder> => ({ ...o, relayValue: o.relayValue.toString(), deadline: o.deadline.toString() });
const fromWire = (o: Wire<BoxOrder>): BoxOrder => ({ ...o, relayValue: BigInt(o.relayValue), deadline: BigInt(o.deadline) });

export type BoxFn = "open" | "run" | "forward" | "sell" | "home";
export type BoxEventName = "Ran" | "Forwarded" | "Sold" | "Home";
/** A box event seen on Arc (by anyone). `block` "0" = recorded from this keeper's own success receipt. */
export interface SeenEvent { box: Address; name: BoxEventName; tx: Hex; block: string }

export interface StockOrder {
  id: string;
  side: "buy" | "sell";
  snUser: string;
  token: Address;
  copy: string;
  created: number;
  amount: string; // buy: USDC in (6 dp); sell: Uni stock (raw)
  expect: string; // buy: Uni stock out; sell: USDC out
  box: Address; // buy: the pay box; sell: the sell box
  deliver?: Address;
  order: Wire<BoxOrder>;
  deliverOrder?: Wire<BoxOrder>;
  relayData?: Hex;
  requestId?: string;
  tag?: Hex;
  stage: string;
  /** The confirmed transaction of each step (from the chain: this keeper's or anyone's). */
  txs: Record<string, string>;
  note?: string;
  /** Arc block at the quote: where the box event scan starts. Absent on orders from before 2026-12-09. */
  fromBlock?: string;
  /** Last Arc block scanned for the boxes' events. */
  scanned?: string;
  events?: SeenEvent[];
  /** Steps this keeper sent whose receipt is not in yet (saved BEFORE the wait, so a timeout loses nothing). */
  pending?: Record<string, { hash: Hex; at: number; fn: BoxFn; box?: Address }>;
  /** Home transaction -> its Starknet mint ("minted" when someone else minted it). */
  mints?: Record<string, string>;
  /** Forward transactions handed to the Hyperlane fast lane. */
  laned?: string[];
}
const okey = (id: string) => `sn-stock-route:${id}`;
const ukey = (sn: string) => `sn-stock-route-user:${BigInt(sn).toString(16)}`;
async function saveOrder(o: StockOrder) {
  await kvSave(okey(o.id), o, 30 * 86_400);
  const ids = await kvLoad<string[]>(ukey(o.snUser), []);
  if (!ids.includes(o.id)) await kvSave(ukey(o.snUser), [o.id, ...ids].slice(0, 50), 30 * 86_400);
}
export const loadOrder = (id: string) => kvLoad<StockOrder | null>(okey(id), null);
export async function userOrders(sn: string): Promise<StockOrder[]> {
  snBytes32(sn);
  const ids = await kvLoad<string[]>(ukey(sn), []);
  return (await Promise.all(ids.slice(0, 20).map(loadOrder))).filter((x): x is StockOrder => !!x);
}

// ---------------------------------------------------------------- quotes

async function mirrorFor(token: string) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) throw new FastError("Send a Uni stock.");
  const m = await mirrorOf({ arcToken: token });
  if (!m) throw new FastError("This Uni stock has no Starknet copy yet.", 404);
  return m;
}

/** Circle's fast fee Arc -> Starknet, in whole bps with a bps of room (the box caps it at 50). */
async function homeFeeBps(): Promise<number> {
  const f = await cctpFees(ARC_CCTP_DOMAIN).catch(() => ({ fast: 1 }));
  return Math.min(BOX_MAX_CCTP_FEE_BPS, Math.ceil(Number(f.fast) || 0) + 1);
}

const headOrNull = () => arc().getBlockNumber().then((b) => b.toString(), () => undefined);

/** Why a sale of `amount` can't run (null = it can). The hub refuses to redeem below its per-token minimum
 *  (`minRedeem`), so a smaller sale would sit in its box until the deadline and come back to Starknet, the user paying
 *  Hyperlane's fee twice. `minRedeem` null = it couldn't be read: refused too (never quote a sale we couldn't check). */
export function sellSizeProblem(p: { amount: bigint; minRedeem: bigint | null; symbol: string; decimals: number }): string | null {
  if (p.amount <= 0n) return "Nothing to sell.";
  if (p.minRedeem === null) return "Couldn't read the smallest sale the Uni stock hub takes: try again shortly.";
  if (p.amount < p.minRedeem) return `The smallest sale of ${p.symbol} is ${formatUnits(p.minRedeem, p.decimals)} (the Uni stock hub's minimum): sell at least that much.`;
  return null;
}

export interface StockRouteQuote { id: string; side: "buy" | "sell"; calls: SnCall[]; pay: string; expect: string; min?: string; seconds: number; costs: Record<string, string | number>; box: Address }

/** BUY {snUser, token, usdcIn (6 dp, what the user wants spent on the stock)}: the user's ONE Starknet multicall. */
export async function stockRouteBuyQuote(body: unknown): Promise<StockRouteQuote> {
  const b = body as { snUser?: string; token?: string; usdcIn?: string; ref?: string };
  const f = stockRouteFactory();
  if (!f || !relayerKey()) throw new FastError("Uni stocks on Starknet aren't live yet.", 503);
  // v6 (queue router) refunds an unfilled buy to `refundTo` on ROBINHOOD Chain, where the deliver box has no code: until
  // the box factory is also on Robinhood at the same address, Starknet buys run only on the v5 route (refunds on Arc)
  if (queueRoute()) throw new FastError("Uni stock buys from Starknet are paused for the route upgrade.", 503);
  const sn = snBytes32(String(b?.snUser));
  const m = await mirrorFor(String(b?.token));
  const usdcIn = BigInt(String(b?.usdcIn ?? "0").replace(/\D/g, "") || "0");
  const [impl, fee, fromBlock] = await Promise.all([implementation(f), homeFeeBps(), headOrNull()]);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const D: BoxOrder = {
    snUser: sn, buy: true, stock: getAddress(m.arcToken), warp: getAddress(m.arcRouter), relayTo: ZERO, relayHash: ZERO32, relayValue: 0n,
    deadline: now + BigInt(DELIVER_TTL_S), cctpFeeBps: fee, salt: `0x${randomBytes(32).toString("hex")}` as Hex,
  };
  const deliver = boxAddress(f, impl, D);
  // the Arc instant route's own quote, for the deliver box: Relay deposit + Robinhood buy + lock, arcTo = D
  const q = await routeBuyQuote({ user: deliver, token: m.arcToken, usdcIn: usdcIn.toString(), ref: b?.ref });
  const P: BoxOrder = { ...D, relayTo: getAddress(q.tx.to), relayHash: keccak256(q.tx.data), relayValue: BigInt(q.tx.value), deadline: now + BigInt(BUY_TTL_S), salt: `0x${randomBytes(32).toString("hex")}` as Hex };
  const box = boxAddress(f, impl, P);
  // Circle mints burn - maxFee exactly (forwarding): the burn is sized so the pay box gets the deposit to the wei
  const s = await cctpOutFees(ARC_CCTP_DOMAIN);
  let burn = usdcIn, split = null as ReturnType<typeof cctpOutSplit>;
  for (let i = 0; i < 3; i++) {
    split = cctpOutSplit(burn, s, "fast");
    if (!split) throw new FastError("Circle's fast lane to Arc is closed right now: try again shortly.", 503);
    if (split.receive >= usdcIn) break;
    burn = usdcIn + split.maxFee;
  }
  if (!split || split.receive < usdcIn) throw new FastError("Circle's fee moved: try again.", 503);
  const id = keccak256(`0x${P.salt.slice(2)}${D.salt.slice(2)}`).slice(0, 34);
  const o: StockOrder = {
    id, side: "buy", snUser: sn, token: getAddress(m.arcToken), copy: m.copy, created: Date.now(), amount: usdcIn.toString(), expect: q.uniOut,
    box, deliver, order: toWire(P), deliverOrder: toWire(D), relayData: q.tx.data, requestId: q.requestId, tag: q.tag, stage: "paying", txs: {}, fromBlock,
  };
  await saveOrder(o);
  return {
    id, side: "buy", box, calls: buyCalls({ burn: split.burn, maxFee: split.maxFee, box }), pay: split.burn.toString(), expect: q.uniOut, min: q.uniMin,
    seconds: buySeconds(),
    costs: { circleUsdc: split.maxFee.toString(), relayUsdc: q.costs?.relayUsdc ?? "0", chainlinkUsdc: q.costs?.chainlinkUsdc ?? "0", hubFeeBps: q.costs?.hubFeeBps ?? 0, underBps: q.underBps },
  };
}

/** SELL {snUser, token, amount (raw)}: the user's ONE Starknet multicall (copy -> the sell box on Arc). */
export async function stockRouteSellQuote(body: unknown): Promise<StockRouteQuote> {
  const b = body as { snUser?: string; token?: string; amount?: string };
  const f = stockRouteFactory();
  if (!f || !relayerKey()) throw new FastError("Uni stocks on Starknet aren't live yet.", 503);
  const sn = snBytes32(String(b?.snUser));
  const m = await mirrorFor(String(b?.token));
  const amount = BigInt(String(b?.amount ?? "0").replace(/\D/g, "") || "0");
  // the hub's minimum sale size first: a sale below it can never run (and the user would pay Hyperlane twice)
  const minRedeem = await arc().readContract({ address: HUB, abi: hubAbi, functionName: "minRedeem", args: [getAddress(m.arcToken)] }).catch(() => null);
  const small = sellSizeProblem({ amount, minRedeem, symbol: m.copySymbol ?? m.symbol, decimals: m.decimals });
  if (small) throw new FastError(small, minRedeem === null ? 503 : 400);
  const [impl, fee, q, hyp, fromBlock] = await Promise.all([
    implementation(f), homeFeeBps(), routeSellQuote({ token: m.arcToken, amount: amount.toString() }),
    snCall(m.copy, "quote_gas_payment", [ARC_HYP_DOMAIN]).then((r) => BigInt(r[0]) + (BigInt(r[1] ?? 0) << 128n)),
    headOrNull(),
  ]);
  const S: BoxOrder = {
    snUser: sn, buy: false, stock: getAddress(m.arcToken), warp: getAddress(m.arcRouter), relayTo: ZERO, relayHash: ZERO32, relayValue: 0n,
    deadline: BigInt(Math.floor(Date.now() / 1000) + SELL_TTL_S), cctpFeeBps: fee, salt: `0x${randomBytes(32).toString("hex")}` as Hex,
  };
  const box = boxAddress(f, impl, S);
  const out = BigInt(q.usdcOut);
  const home = (out * BigInt(fee)) / 10_000n + 1n;
  const id = keccak256(S.salt).slice(0, 34);
  await saveOrder({ id, side: "sell", snUser: sn, token: getAddress(m.arcToken), copy: m.copy, created: Date.now(), amount: amount.toString(), expect: (out - home).toString(), box, order: toWire(S), stage: "sending", txs: {}, fromBlock });
  return {
    id, side: "sell", box, calls: sellCalls({ copy: m.copy, box, amount, fee: hyp }), pay: amount.toString(), expect: (out - home).toString(), seconds: sellSeconds(),
    costs: { hyperlaneStrk: hyp.toString(), circleUsdc: home.toString(), underBps: q.underBps, minSale: (minRedeem ?? 0n).toString() },
  };
}

// ---------------------------------------------------------------- the keeper (idempotent; the page polls it)

export type MintResult = { status: "sent"; hash: string } | { status: "minted" } | { status: "pending"; note?: string } | { status: "off" };

/** Everything the keeper reads and sends, behind one seam (tests drive the keeper with a mocked chain). */
export interface StockRouteIo {
  /** Wall clock, ms. */
  now(): number;
  head(): Promise<bigint>;
  /** The address has code (a box is opened). */
  code(a: Address): Promise<boolean>;
  balance(token: Address, who: Address): Promise<bigint>;
  ran(box: Address): Promise<boolean>;
  fronter(box: Address): Promise<Address>;
  /** The boxes' StarknetStockBox events in [from, to]. */
  logs(boxes: Address[], from: bigint, to: bigint): Promise<{ box: Address; name: BoxEventName; tx: Hex; block: bigint }[]>;
  /** Broadcast only (the hash is saved before any wait). */
  send(fn: BoxFn, to: Address, args: readonly unknown[], value: bigint): Promise<Hex>;
  /** "success" / "reverted" once mined; null = not mined within `waitMs` (or unreadable). */
  receipt(hash: Hex, waitMs: number): Promise<"success" | "reverted" | null>;
  /** The warp router's Hyperlane fee to Starknet (forward's msg.value). */
  hypFee(warp: Address): Promise<bigint>;
  /** The hub's CCIP fee for redeeming `amount` into the sell router (sell's msg.value). */
  redeemFee(token: Address, amount: bigint): Promise<bigint>;
  /** The Arc route's courier delivery (idempotent). */
  deliver(requestId: string, tag?: Hex): Promise<{ status?: string } | null>;
  /** The Robinhood sale of the burn in `arcTx` (idempotent per burn). */
  sale(arcTx: Hex): Promise<{ status?: string; note?: string } | null>;
  /** The Starknet mint of the CCTP burn in `tx` (UniPad's CCTP relayer; "off" when it isn't configured). */
  mint(tx: Hex, snUser: string): Promise<MintResult>;
  /** Hand a forward to UniPad's Hyperlane fast lane (fire and forget; Hyperlane's relayer is the fallback). */
  fastLane(tx: Hex): void;
}

const EVENT_OF: Partial<Record<BoxFn, BoxEventName>> = { run: "Ran", forward: "Forwarded", sell: "Sold", home: "Home" };
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const eventsAt = (o: StockOrder, box: Address, name: BoxEventName) => (o.events ?? []).filter((e) => same(e.box, box) && e.name === name);

function addEvent(o: StockOrder, e: SeenEvent) {
  const l = (o.events ??= []);
  const i = l.findIndex((x) => same(x.tx, e.tx) && same(x.box, e.box) && x.name === e.name);
  if (i < 0) l.push(e);
  else if (l[i].block === "0" && e.block !== "0") l[i] = e; // the chain's block over our own receipt's placeholder
}

/** The receipts of steps sent on earlier ticks: a mined one is settled (success = its event, recorded), one mined
 *  nowhere after PENDING_STALE_MS is dropped (the step may be sent again; the box makes a second run idempotent). */
async function settlePending(io: StockRouteIo, o: StockOrder) {
  for (const [key, p] of Object.entries(o.pending ?? {})) {
    const r = await io.receipt(p.hash, 0).catch(() => null);
    if (r === null) {
      if (io.now() - p.at >= PENDING_STALE_MS) delete o.pending![key];
      continue;
    }
    finish(o, key, r);
  }
}

function finish(o: StockOrder, key: string, r: "success" | "reverted") {
  const p = o.pending![key];
  delete o.pending![key];
  const name = EVENT_OF[p.fn];
  if (r === "success") {
    if (name && p.box) addEvent(o, { box: p.box, name, tx: p.hash, block: "0" });
    if (p.fn !== "open") o.txs[key] = p.hash;
  } else {
    o.note = `The ${p.fn} step reverted on Arc: the next tick reads the chain again.`;
  }
}

/** The boxes' events since the last scan (incremental; the cursor persists in the order). False when a read failed:
 *  the tick still runs every step that only needs balances and state. */
async function scanEvents(io: StockRouteIo, o: StockOrder, boxes: Address[]): Promise<boolean> {
  try {
    const head = await io.head();
    let from: bigint;
    if (o.scanned) from = BigInt(o.scanned) + 1n;
    else if (o.fromBlock) from = BigInt(o.fromBlock) > 10n ? BigInt(o.fromBlock) - 10n : 0n;
    else {
      const back = BigInt(Math.ceil(Math.max(0, io.now() - o.created) / 1000 / ARC_BLOCK_S_FLOOR)) + 600n;
      from = head > back ? head - back : 0n;
    }
    for (let i = 0; i < LOG_MAX_READS && from <= head; i++) {
      const to = from + LOG_STEP - 1n > head ? head : from + LOG_STEP - 1n;
      for (const l of await io.logs(boxes, from, to)) addEvent(o, { box: getAddress(l.box), name: l.name, tx: l.tx, block: l.block.toString() });
      o.scanned = to.toString();
      from = to + 1n;
    }
    return true;
  } catch (e) {
    o.note = `Reading the boxes' history on Arc failed (${short(e)}): retrying.`;
    return false;
  }
}

/** Send one transaction, saving its hash BEFORE the wait, and wait briefly for its receipt. */
async function fire(io: StockRouteIo, o: StockOrder, key: string, fn: BoxFn, to: Address, args: readonly unknown[], value: bigint, box?: Address): Promise<"success" | "reverted" | "pending" | "failed"> {
  let hash: Hex;
  try {
    hash = await io.send(fn, to, args, value);
  } catch (e) {
    o.note = `The ${fn} step can't be sent yet (${short(e)}): the next tick reads the chain again.`;
    return "failed";
  }
  (o.pending ??= {})[key] = { hash, at: io.now(), fn, box };
  const r = await io.receipt(hash, RECEIPT_WAIT_MS).catch(() => null);
  if (r === null) return "pending";
  finish(o, key, r);
  return r;
}

/** One box step. Not while an earlier send of it may still land. The box must exist first: a call to an address with
 *  no code "succeeds" and does nothing, so an unopened box is opened, and the step waits for that receipt. */
async function boxStep(io: StockRouteIo, o: StockOrder, f: Address, key: string, fn: Exclude<BoxFn, "open">, box: Address, ord: BoxOrder, args: readonly unknown[], value = 0n): Promise<boolean> {
  const openKey = `open:${box.toLowerCase()}`;
  if (o.pending?.[key] || o.pending?.[openKey]) return false;
  if (!(await io.code(box))) {
    if ((await fire(io, o, openKey, "open", f, [ord], 0n)) !== "success") return false;
    if (!(await io.code(box))) return false;
  }
  return (await fire(io, o, key, fn, box, args, value, box)) === "success";
}

/** forward's msg.value: the router's quote plus 10% (the quote can move before inclusion; the box refunds the rest). */
const forwardValue = async (io: StockRouteIo, warp: Address) => ((await io.hypFee(warp)) * 11n) / 10n + 1n;

/** The Starknet mint of every Home burn (anyone's). True when none is left waiting. */
async function mintAll(io: StockRouteIo, o: StockOrder, homes: SeenEvent[], label: (e: SeenEvent) => string): Promise<boolean> {
  let all = true;
  for (const h of homes) {
    if (o.mints?.[h.tx]) continue;
    const r = await io.mint(h.tx, o.snUser).catch((e): MintResult => ({ status: "pending", note: short(e) }));
    if (r.status === "off") continue; // no relayer here: nothing to wait for (and nothing persisted: a relayer added later mints it)
    if (r.status === "sent") { (o.mints ??= {})[h.tx] = r.hash; o.txs[`${label(h)}Mint`] = r.hash; continue; }
    if (r.status === "minted") { (o.mints ??= {})[h.tx] = "minted"; continue; }
    all = false;
    if (r.note) o.note = r.note;
  }
  return all;
}

/** Every Forwarded (anyone's) goes to the fast lane once. */
function laneAll(io: StockRouteIo, o: StockOrder, fwd: SeenEvent[]) {
  for (const e of fwd) {
    if ((o.laned ??= []).some((t) => same(t, e.tx))) continue;
    o.laned.push(e.tx);
    try { io.fastLane(e.tx); } catch { /* Hyperlane's relayer delivers it anyway */ }
  }
}

/** Move an order on from what the chain says (exported for the tests; stockRouteTick runs it on the live chain). */
export async function stockRouteStep(io: StockRouteIo, f: Address, o: StockOrder): Promise<StockOrder> {
  await settlePending(io, o);
  if (o.side === "buy") await tickBuy(io, f, o);
  else await tickSell(io, f, o);
  return o;
}

async function tickBuy(io: StockRouteIo, f: Address, o: StockOrder) {
  const P = fromWire(o.order), D = fromWire(o.deliverOrder!), box = o.box, del = o.deliver!;
  const now = BigInt(Math.floor(io.now() / 1000));
  const value6 = P.relayValue / 10n ** 12n;
  await scanEvents(io, o, [box, del]);
  const [payUsdc, uni, delUsdc, payOpen] = await Promise.all([io.balance(USDC, box), io.balance(o.token, del), io.balance(USDC, del), io.code(box)]);
  const ranEv = eventsAt(o, box, "Ran")[0];
  if (ranEv) o.txs.run ??= ranEv.tx;
  let ran = !!ranEv || (payOpen && (await io.ran(box)));
  // 1. Circle minted on Arc: make the quoted deposit, while its deadline holds (run reverts TooLate after it)
  if (!ran && payUsdc >= value6 && now + RUN_MARGIN_S <= P.deadline) {
    if (await boxStep(io, o, f, "run", "run", box, P, [P, o.relayData!])) ran = true;
  }
  const forwarded = () => eventsAt(o, del, "Forwarded");
  // 2. Relay filled on Robinhood: the courier fast-mints to the deliver box (same call as the Arc route)
  if (ran && uni === 0n && !forwarded().length && o.requestId) {
    const d = await io.deliver(o.requestId, o.tag).catch(() => null);
    if (d?.status === "refunded") o.stage = "refunding";
  }
  // 3. the Uni stock is at the deliver box: over Hyperlane to the user's Starknet address (we pay the fee as value)
  let uniLeft = uni;
  if (uni > 0n && !o.pending?.forward) {
    const fee = await forwardValue(io, D.warp).catch(() => null);
    if (fee !== null && (await boxStep(io, o, f, "forward", "forward", del, D, [D], fee))) uniLeft = 0n;
  }
  // 4. refunds: a deposit never made by its deadline (pay box), Relay's refund at the deliver box after its own
  if (!ran && now > P.deadline && payUsdc >= HOME_MIN) await boxStep(io, o, f, "homePay", "home", box, P, [P]);
  if (now > D.deadline && delUsdc >= HOME_MIN) await boxStep(io, o, f, "homeDeliver", "home", del, D, [D]);
  // 5. follow-ups off the chain's events, whoever sent them: the fast lane, the Starknet mint
  const fwd = forwarded();
  if (fwd[0]) o.txs.forward ??= fwd[0].tx;
  laneAll(io, o, fwd);
  const homes = [...eventsAt(o, box, "Home"), ...eventsAt(o, del, "Home")];
  for (const h of homes) o.txs[same(h.box, box) ? "homePay" : "homeDeliver"] ??= h.tx;
  const minted = await mintAll(io, o, homes, (h) => (same(h.box, box) ? "homePay" : "homeDeliver"));
  // 6. where it is
  if (fwd.length && uniLeft === 0n) o.stage = "done";
  else if (uniLeft > 0n) o.stage = "delivering";
  else if (homes.length) o.stage = minted ? "refunded" : "refunding";
  else if (o.stage !== "refunding") {
    const expired = now > P.deadline;
    o.stage = !ran ? (expired ? (payUsdc > 0n ? "refunding" : "paying") : payUsdc >= value6 ? "buying" : "paying") : "buying";
  }
}

async function tickSell(io: StockRouteIo, f: Address, o: StockOrder) {
  const S = fromWire(o.order), box = o.box;
  const now = BigInt(Math.floor(io.now() / 1000));
  await scanEvents(io, o, [box]);
  const [uni, usdc, opened] = await Promise.all([io.balance(o.token, box), io.balance(USDC, box), io.code(box)]);
  const fronter = opened ? await io.fronter(box) : ZERO;
  const soldBy = () => eventsAt(o, box, "Sold")[0];
  let sold = !!soldBy() || !same(fronter, ZERO);
  // 1. the copy landed on Arc: burn it into the instant sell router while the deadline holds (sell reverts TooLate
  //    after it); we front the CCIP fee, the box hands back what the hub didn't keep and home repays the rest
  if (!sold && uni > 0n && now + SELL_MARGIN_S <= S.deadline && !o.pending?.sell) {
    const fee = await io.redeemFee(o.token, uni).catch(() => null);
    if (fee !== null && (await boxStep(io, o, f, "sell", "sell", box, S, [S], (fee * 11n) / 10n))) sold = true;
  }
  // 2. the sale on Robinhood off the burn transaction, whoever sent it (idempotent per burn): Relay pays the box
  const sellEv = soldBy();
  if (sellEv) o.txs.sell ??= sellEv.tx;
  const homes = () => eventsAt(o, box, "Home");
  let saleNote: string | undefined;
  if (sold && !sellEv) saleNote = "Sold on Arc: finding the sale transaction.";
  let saleDone = false;
  if (sellEv && !homes().length && usdc < HOME_MIN) {
    const r = await io.sale(sellEv.tx).catch(() => null);
    if (r?.status === "sold") saleDone = true;
    else if (r?.note) saleNote = r.note;
  }
  // 3. USDC at the box after the sale: CCTP fast to the user's Starknet address
  if (sold && usdc >= HOME_MIN) await boxStep(io, o, f, "home", "home", box, S, [S]);
  // 4. never sold by the deadline: the copy goes back to Starknet (we pay the Hyperlane fee as value)
  let returned = false;
  if (!sold && uni > 0n && now > S.deadline && !o.pending?.forward) {
    const fee = await forwardValue(io, S.warp).catch(() => null);
    if (fee !== null) returned = await boxStep(io, o, f, "forward", "forward", box, S, [S], fee);
  }
  // 5. follow-ups off the chain's events, whoever sent them
  const back = eventsAt(o, box, "Forwarded");
  if (back[0]) o.txs.forward ??= back[0].tx;
  laneAll(io, o, back);
  const hs = homes();
  if (hs[0]) o.txs.home ??= hs[0].tx;
  const minted = await mintAll(io, o, hs, () => "home");
  if (saleNote) o.note = saleNote;
  // 6. where it is
  if (!sold && back.length && (returned || uni === 0n)) o.stage = "returned";
  else if (hs.length) o.stage = minted ? "done" : "paying-out";
  else if (sold) o.stage = saleDone || usdc >= HOME_MIN ? "paying-out" : "selling";
  else o.stage = uni > 0n ? "selling" : "sending";
}

/** The live chain behind StockRouteIo. */
function arcIo(): StockRouteIo {
  const c = arc();
  return {
    now: () => Date.now(),
    head: () => c.getBlockNumber(),
    code: async (a) => ((await c.getCode({ address: a })) ?? "0x").length > 2,
    balance: (token, who) => c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] }),
    ran: (box) => c.readContract({ address: box, abi: boxAbi, functionName: "ran" }),
    fronter: async (box) => getAddress(await c.readContract({ address: box, abi: boxAbi, functionName: "fronter" })),
    logs: async (boxes, from, to) => {
      const l = await arcLogs().getLogs({ address: boxes, events: BOX_EVENTS, fromBlock: from, toBlock: to });
      return l.filter((x) => !!x.eventName && !!x.transactionHash).map((x) => ({ box: getAddress(x.address), name: x.eventName as BoxEventName, tx: x.transactionHash!, block: x.blockNumber ?? 0n }));
    },
    send: async (fn, to, args, value) => {
      const k = relayerKey();
      if (!k) throw new FastError("The keeper is offline.", 503);
      const acct = relayerAccount(k);
      const w = createWalletClient({ account: acct, transport: fallback(ARC_HOSTS.map((h) => http(h))) });
      const abi = fn === "open" ? boxFactoryAbi : boxAbi;
      return relaySend(acct, 5042, () => w.writeContract({ chain: null, address: to, abi, functionName: fn, args, value } as never));
    },
    receipt: async (hash, waitMs) => {
      try {
        const r = waitMs > 0 ? await c.waitForTransactionReceipt({ hash, timeout: waitMs }) : await c.getTransactionReceipt({ hash });
        return r.status === "success" ? "success" : "reverted";
      } catch { return null; }
    },
    hypFee: (warp) => c.readContract({ address: warp, abi: warpAbi, functionName: "quoteGasPayment", args: [HYP_STARKNET] }),
    redeemFee: (token, amount) => c.readContract({ address: HUB, abi: hubAbi, functionName: "quoteRedeemTo", args: [token, amount, SELL_ROUTER] }),
    deliver: (requestId, tag) => routeDeliver({ requestId, tag }),
    sale: (arcTx) => routeSell({ arcTx }),
    mint: async (tx, snUser) => {
      if (!cctpRelayerConfigured()) return { status: "off" };
      try {
        return { status: "sent", hash: (await cctpRelay({ domain: ARC_CCTP_DOMAIN, tx, starknet: snUser })).hash };
      } catch (e) {
        const m = short(e);
        if (/already minted/i.test(m)) return { status: "minted" };
        // not attested yet (Circle takes ~20 s) or another tick is submitting it: the next tick asks again
        return { status: "pending", note: /attested|already being submitted/i.test(m) ? undefined : m };
      }
    },
    fastLane: (tx) => { void relayToStarknet(5042, tx).catch(() => {}); },
  };
}

/** Move an order one or more steps on. Safe to call any number of times, from any machine. */
export function stockRouteTick(id: string): Promise<StockOrder> {
  return once(`sn-stock:${id}`, async () => {
    const o = await loadOrder(id);
    if (!o) throw new FastError("No such order.", 404);
    const f = stockRouteFactory();
    if (!f) throw new FastError("Uni stocks on Starknet aren't live yet.", 503);
    o.note = undefined;
    try {
      await stockRouteStep(arcIo(), f, o);
    } catch (e) {
      o.note = e instanceof Error ? e.message.slice(0, 200) : "retrying";
    }
    await saveOrder(o);
    return o;
  });
}
