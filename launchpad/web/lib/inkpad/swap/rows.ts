// Trades as the chain itself writes them down, for one token and the pools it trades in: the wallet's own right out of its
// receipt, other people's a second after they land, and the whole list of a token that was not launched here.
//
// Pure: it is handed logs and gives rows. Tested in scripts/inkpad-rows.test.mjs on receipts taken from Ink.
import { encodeAbiParameters, keccak256, type Address } from "viem";
import { paidOnCurve } from "../padBook";
import { doorsOf } from "./houses";
import { across, coinsOf, WETH, type Route } from "./route";
import { POOL_MANAGER } from "./sim";

export interface Log { address: string; topics: readonly string[]; data: string; logIndex?: string | number | null; blockNumber?: string | bigint | number | null; blockTimestamp?: string | null; transactionHash?: string | null }
/** The same shape as the app's own trade list (lib/server/read.ts). */
export interface Row { time: number; side: "buy" | "sell"; /** the pool's other coin for one token, right after it */ priceBase: number; baseAmount: number; tokenAmount: number; trader: string; txHash: string; venue: "curve" | "pool"; /** which of several pools it was in */ pool?: string }

/** A pool, or a curve, by what is needed to read its trades. */
export interface Market {
  kind: "v4" | "v3" | "v2" | "curve";
  /** the contract that writes its trades down (Uniswap's pool manager, the pair, the pad) */ at: string; /** a v4 pool's own number */ id?: string;
  /** the token is the pool's first coin */ first: boolean; /** decimals of the token and of the other coin */ token: number; coin: number; /** the other coin */ base: string;
  /** the program attached to a v4 pool */ hook?: string; /** a curve: its pad's own part of each trade, in bps */ cut?: number;
  /** what one of the other coin is worth in the unit the rows are told in */ rate?: number;
}

export const TOPIC = {
  v4: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
  v3: "0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67",
  v2: "0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822",
  /** a v2 pair's reserves, written right before its trade */
  sync: "0x1c411e9a96e071241c2f21f7726b17ae89e3cab4c78be50e062b03a9fffbbad1",
  /** the same two as Velodrome's pairs write them: other names, the same figures in the same order */
  solid: "0xb3e2773606abfd36b5bd91394b3a54d1398336c65005baf7bf7a05efeffaf75b",
  solidSync: "0xcf2aa50876cdfbb541206f89af0ee78d44a2abf8d328e37fa4917f982149848a",
  /** Launchpad: CurveTrade(token, trader, isBuy, baseAmount, tokenAmount, virtualBase, virtualToken, tokensSold, timestamp) */
  curve: "0x6ae47787c2f5f8333580c7c2c6c09baf7195549386dd8de3020fcc49e3bbe975",
  /** this pad's hook, right after each trade: FeeTaken(id, token, currency, toPlatform, toCreator) */
  kept: "0x87b9d2304523b83c6e2f8a9199fd6b279818f425a761bd63fe5148f1650a8673",
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
} as const;

const low = (s: string) => s.toLowerCase();
const word = (data: string, i: number) => BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64) || "0"}`);
const signed = (v: bigint) => (v >> 255n ? v - (1n << 256n) : v);
const size = (v: bigint) => (v < 0n ? -v : v);
const who = (topic: string) => `0x${topic.slice(26)}`.toLowerCase();
const KEY = [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] as const;
type Key = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };
/** A v4 pool's own number. */
export const poolId = (k: Key) => keccak256(encodeAbiParameters(KEY, [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks]));

/** The pool, or the curve, that a way ends in. */
export function marketOf(r: Route, decimals: number, coinDecimals: (coin: string) => number): Market {
  const t = low(r.token);
  // (1% on every pad of this site. A wrong rate would change nothing: paidOnCurve believes only a sum that comes out even)
  if (r.via === "curve") return { kind: "curve", at: low(r.pad), first: false, token: decimals, coin: 18, base: WETH, cut: 100 };
  if (r.via === "v2") { const other = r.path.find((c) => low(c) !== t) ?? WETH; return { kind: "v2", at: low(r.pair), first: BigInt(t) < BigInt(other), token: decimals, coin: coinDecimals(low(other)), base: low(other) }; }
  const last = r.hops[r.hops.length - 1], base = low(across(last, r.token)), first = low(coinsOf(last)[0]) === t;
  if (last.v === 3) return { kind: "v3", at: low(last.pool), first, token: decimals, coin: coinDecimals(base), base };
  return { kind: "v4", at: low(doorsOf(r.house).manager), id: low(poolId(last.key)), first, token: decimals, coin: coinDecimals(base), base, ...(BigInt(last.key.hooks) ? { hook: low(last.key.hooks) } : {}) };
}

/** The visitor's own trade as the trade box counted it, for one that went through a pool whose trades are not read here (a
 *  small one with a price of its own): it stands in the list all the same, and says nothing about the token's price. */
export function ownRow(x: { side: Row["side"]; hash: string; who: string; time: number; tokens: bigint; eth: bigint }, decimals: number): Row[] {
  const tokenAmount = Number(x.tokens) / 10 ** decimals, baseAmount = Number(x.eth) / 1e18;
  return tokenAmount > 0 && baseAmount > 0 ? [{ time: x.time, side: x.side, priceBase: baseAmount / tokenAmount, baseAmount, tokenAmount, trader: low(x.who), txHash: x.hash, venue: "pool", pool: "aside" }] : [];
}

/** The question that finds these markets' trades, for eth_getLogs (its blocks are added by whoever asks). One each: a node
 *  hands back everything that fits either list, and the pool manager's own is the whole chain's. */
export function askFor(markets: readonly Market[], token: string): { address: string | string[]; topics: (string | string[])[] }[] {
  const out: { address: string | string[]; topics: (string | string[])[] }[] = [], v4 = markets.filter((m) => m.kind === "v4"), pairs = markets.filter((m) => m.kind === "v3" || m.kind === "v2");
  for (const at of new Set(v4.map((m) => m.at))) out.push({ address: at, topics: [TOPIC.v4, v4.filter((m) => m.at === at).map((m) => m.id!)] });
  if (pairs.length) out.push({ address: pairs.map((m) => m.at), topics: [[TOPIC.v3, TOPIC.v2, TOPIC.solid]] });
  for (const m of markets) if (m.kind === "curve") out.push({ address: m.at, topics: [TOPIC.curve, `0x${token.slice(2).toLowerCase().padStart(64, "0")}`] });
  return out;
}

const ratio = (sqrtP: bigint, m: Market): number => { const raw = (Number(sqrtP) / 2 ** 96) ** 2; return !Number.isFinite(raw) || raw === 0 ? 0 : (m.first ? raw : 1 / raw) * 10 ** (m.token - m.coin); };

/** One transaction's trades in these markets, in its own order. `logs`: all of the receipt's, or as many as were read (what a
 *  hook kept, and whose the tokens became, are only told when those logs are among them). `from`: who sent it, for a trade
 *  whose tokens do not tell. `ours`: contracts that only pass tokens on. */
export function rowsIn(tx: { hash: string; from?: string; time: number; logs: readonly Log[] }, token: string, markets: readonly Market[], ours: ReadonlySet<string> = new Set()): Row[] {
  const t = low(token), logs = tx.logs.map((l, i) => ({ l, i, at: low(l.address), topic: l.topics[0] })), out: Row[] = [];
  const moves = logs.filter((x) => x.topic === TOPIC.transfer && x.at === t && x.l.topics.length === 3).map((x) => ({ i: x.i, from: who(x.l.topics[1]), to: who(x.l.topics[2]), value: word(x.l.data, 0) }));
  const add = (m: Market, side: "buy" | "sell", tokens: bigint, coins: bigint, price: number, market: string, venue: Row["venue"], named = "") => {
    const rate = m.rate ?? 1, amount = Number(tokens) / 10 ** m.token;
    if (amount <= 0) return;
    out.push({ time: tx.time, side, priceBase: price * rate, baseAmount: (Number(coins) / 10 ** m.coin) * rate, tokenAmount: amount, trader: nameOf(moves, side, tokens, market, ours) ?? (named || low(tx.from ?? "")), txHash: tx.hash, venue, ...(markets.length > 1 ? { pool: m.id ?? m.at } : {}) });
  };
  for (const { l, i, at, topic } of logs) {
    if (topic === TOPIC.curve) {
      const m = markets.find((x) => x.kind === "curve" && x.at === at);
      if (!m || who(l.topics[1]) !== t) continue;
      const buy = word(l.data, 0) > 0n, said = word(l.data, 1), left = word(l.data, 2), vBase = word(l.data, 3), vToken = word(l.data, 4), named = who(l.topics[2]);
      // (a buy is written down with the tokens that left the curve and what went into it. The wallet got what the pad sent out
      // last before that, the creator's tax taken off; and it gave what an anti-snipe tax took on the way in as well)
      const before = logs.filter((x) => x.i < i && x.topic === TOPIC.curve && x.at === at).at(-1)?.i ?? -1;
      const got = buy ? moves.filter((x) => x.from === at && x.i > before && x.i < i).at(-1)?.value ?? left : left, gave = buy ? paidOnCurve(said, left, vBase, vToken, m.cut ?? 0) : said;
      add(m, buy ? "buy" : "sell", got, gave, vToken > 0n ? Number((vBase * 10n ** 18n) / vToken) / 10 ** m.coin : 0, at, "curve", ours.has(named) ? "" : named);
    } else if (topic === TOPIC.v4) {
      const m = markets.find((x) => x.kind === "v4" && x.at === at && x.id === low(l.topics[1]));
      // (launch sites elsewhere buy back and burn with a part of every trade, inside that trade: that is nobody's own)
      if (!m || who(l.topics[2]) === m.hook) continue;
      let [mine, coins] = [signed(word(l.data, m.first ? 0 : 1)), signed(word(l.data, m.first ? 1 : 0))]; // the trader's own: more than nothing = received
      const buy = mine > 0n, next = logs.find((x) => x.i > i && x.topic === TOPIC.v4)?.i ?? Infinity;
      // the trade is written down before the hook takes its part of what the trader gets
      const kept = m.hook ? logs.find((x) => x.i > i && x.i < next && x.topic === TOPIC.kept && x.at === m.hook && low(x.l.topics[1]) === m.id) : undefined;
      if (kept) { const part = word(kept.l.data, 1) + word(kept.l.data, 2); if (`0x${kept.l.data.slice(26, 66)}`.toLowerCase() === t) mine -= part; else coins -= part; }
      add(m, buy ? "buy" : "sell", size(mine), size(coins), ratio(word(l.data, 2), m), at, "pool");
    } else if (topic === TOPIC.v3) {
      const m = markets.find((x) => x.kind === "v3" && x.at === at);
      if (!m) continue;
      const mine = signed(word(l.data, m.first ? 0 : 1)), coins = signed(word(l.data, m.first ? 1 : 0)); // the pool's own: less than nothing = paid out
      add(m, mine < 0n ? "buy" : "sell", size(mine), size(coins), ratio(word(l.data, 2), m), at, "pool");
    } else if (topic === TOPIC.v2 || topic === TOPIC.solid) {
      const m = markets.find((x) => x.kind === "v2" && x.at === at);
      if (!m) continue;
      const [a, b] = m.first ? [0, 1] : [1, 0], got = word(l.data, 2 + a) - word(l.data, a), paid = word(l.data, b) - word(l.data, 2 + b);
      const held = logs.filter((x) => x.i < i && x.at === at && (x.topic === TOPIC.sync || x.topic === TOPIC.solidSync)).at(-1), price = (coin: bigint, tok: bigint) => (tok > 0n ? (Number(coin) / Number(tok)) * 10 ** (m.token - m.coin) : 0);
      add(m, got > 0n ? "buy" : "sell", size(got), size(paid), held ? price(word(held.l.data, b), word(held.l.data, a)) : price(size(paid), size(got)), at, "pool");
    }
  }
  return out;
}

// (tokens that end in another market, or are burned, went to nobody: then it is whoever sent the transaction)
const NOWHERE = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead", low(POOL_MANAGER), "0x6e4723a612831afb9f5b2a5ae22723c37aab9560"]);
/** Whose trade it was: who the bought tokens ended with, or who the sold ones came from, followed through contracts that
 *  only passed them on within the same transaction. */
function nameOf(moves: readonly { i: number; from: string; to: string; value: bigint }[], side: "buy" | "sell", amount: bigint, market: string, ours: ReadonlySet<string>): string | null {
  const buy = side === "buy", here = moves.filter((m) => (buy ? m.from : m.to) === market);
  let m = here.find((x) => x.value === amount) ?? here[0];
  if (!m) return null;
  for (let hop = 0; hop < 6; hop++) {
    const at = buy ? m.to : m.from;
    const pass = buy ? moves.find((x) => x.i > m.i && x.from === at && (x.value === m.value || ours.has(at))) : moves.filter((x) => x.i < m.i && x.to === at && (x.value === m.value || ours.has(at))).at(-1);
    if (!pass) break;
    m = pass;
  }
  const end = buy ? m.to : m.from;
  return end === market || NOWHERE.has(end) || ours.has(end) ? null : end;
}

const key = (r: Pick<Row, "txHash" | "side">) => `${low(r.txHash)}|${r.side}`;
/** The list the site has and what was seen on the chain since, as one, oldest first. The list's own word on a transaction
 *  counts; the order is the chain's, and trades of the same second stay in the order they came in. */
export function together<T extends Row>(list: readonly T[], seen: readonly T[]): T[] {
  const has = new Set(list.map(key)), extra = seen.filter((r) => !has.has(key(r)));
  return (extra.length ? [...list, ...extra] : [...list]).map((r, i) => ({ r, i })).sort((a, b) => a.r.time - b.r.time || a.i - b.i).map((x) => x.r);
}
/** The widest jump of the price between two trades since `since`, in hundredths of a percent. `mine`: a wallet whose own
 *  trades say nothing about how restless the others are. */
export function widestJump(rows: readonly Pick<Row, "time" | "priceBase" | "trader">[], since: number, mine = ""): number {
  let most = 0;
  for (let i = rows.length - 1; i > 0 && rows[i].time >= since; i--) { const a = rows[i - 1].priceBase, b = rows[i].priceBase; if (a > 0 && b > 0 && (!mine || low(rows[i].trader) !== low(mine))) most = Math.max(most, Math.round(Math.abs(b / a - 1) * 10_000)); }
  return most;
}
