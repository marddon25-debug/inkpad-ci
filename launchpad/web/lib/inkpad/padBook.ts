// The whole pad's history from one reading of the chain: every launch, trade and token transfer, for every token at once.
// Reading each token by itself cost one pass over the chain per token and two questions per trade (a token with 1,000
// trades took 18 s on a server that had just woken up). Here a stretch of blocks is read once and boiled down to what
// the pages show; stretches add up, so a finished one can be kept for good (server/padReader.ts).
//
// Pure: it is handed logs and gives figures. Tested in scripts/inkpad-padbook.test.mjs on the live pad's own history.

export interface PadLog { address: string; topics: readonly string[]; data: string; blockNumber: string; blockTimestamp?: string | null; transactionHash: string; logIndex: string }

export const PAD_TOPIC = {
  /** Launchpad: Launched(token, creator, mode, pool, name, symbol, metadataURI, totalSupply, timestamp) */
  launched: "0xd4eb40935b542974462954243dae28acb8ada086bd9de886a071544679accd8e",
  /** Launchpad: CurveTrade(token, trader, isBuy, baseAmount, tokenAmount, virtualBase, virtualToken, tokensSold, timestamp) */
  curveTrade: "0x6ae47787c2f5f8333580c7c2c6c09baf7195549386dd8de3020fcc49e3bbe975",
  /** Venue: Opened(token, poolId, …) for a direct launch, Graduated(token, poolId, …) for a curve that filled */
  opened: "0x0f246ee12beabc8636a5be1ba71faa5072d27d6c5f91a89d13b6e20c2c40cfcc",
  graduated: "0x9f701a4334b59dd58c98f71a6f2e478a654257267378c8642728bb4951d5ec3d",
  transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  /** Uniswap v4 PoolManager: Swap(id, sender, amount0, amount1, sqrtPriceX96, liquidity, tick, fee) */
  swap: "0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f",
  /** the pools' hook, right after each swap: FeeTaken(id, token, currency, toPlatform, toCreator) */
  feeTaken: "0x87b9d2304523b83c6e2f8a9199fd6b279818f425a761bd63fe5148f1650a8673",
} as const;

export interface PadPool { token: string; /** the token is currency0 */ isT0: boolean; /** the pair coin's decimals */ decimals: number }
/** `baseAmount` and `tokenAmount`: what the wallet paid and got, fee and tax taken off. `priceBase`: the market's own, right after it. */
export interface PadTrade { time: number; side: "buy" | "sell"; priceBase: number; baseAmount: number; tokenAmount: number; /** lower case; "" when nobody could be named */ trader: string; txHash: string; venue: "curve" | "pool" }
export interface PadToken { /** the mint: the token's first transfer */ born: { block: number; time: number } | null; /** each wallet's balance, or its change within the stretch (raw units) */ bal: Map<string, bigint>; /** in the chain's own order */ trades: PadTrade[] }
export interface PadBook { tokens: Map<string, PadToken>; pools: Map<string, PadPool> }

export interface PadPlaces {
  pads: ReadonlySet<string>;
  venues: ReadonlySet<string>;
  /** the PoolManager */
  pm: string;
  /** the pools' hooks: right after each swap they write down what they kept of it (the pad's fee, the creator's tax) */
  hooks?: ReadonlySet<string>;
  /** contracts that only pass tokens on: the pad's own (fee router, bundler, venue, …) */
  ours: ReadonlySet<string>;
  /** decimals of the coin curves trade against */
  baseDecimals: number;
  /** by pad: its fee on a trade, in bps, which a token takes with it at launch */
  rates?: ReadonlyMap<string, number>;
}

const ZERO = "0x0000000000000000000000000000000000000000", DEAD = "0x000000000000000000000000000000000000dead";
export const emptyBook = (): PadBook => ({ tokens: new Map(), pools: new Map() });
const blankToken = (): PadToken => ({ born: null, bal: new Map(), trades: [] });
const at = (b: PadBook, token: string): PadToken => { let t = b.tokens.get(token); if (!t) b.tokens.set(token, (t = blankToken())); return t; };
const who = (topic: string) => `0x${topic.slice(26)}`.toLowerCase();
const word = (data: string, i: number) => BigInt(`0x${data.slice(2 + i * 64, 66 + i * 64) || "0"}`);
const signed = (v: bigint) => (v >> 255n ? v - (1n << 256n) : v);
const add = (m: Map<string, bigint>, a: string, v: bigint) => { const n = (m.get(a) ?? 0n) + v; if (n === 0n) m.delete(a); else m.set(a, n); };

/** The pair coin per token at a pool's square-root price: the same sum as lib/server/read.ts priceFromSqrt. */
export function priceAt(sqrtP: bigint, isT0: boolean, decimals: number): number {
  const raw = (Number(sqrtP) / 2 ** 96) ** 2;
  if (!Number.isFinite(raw) || raw === 0) return 0;
  return (isT0 ? raw : 1 / raw) * 10 ** (18 - decimals);
}

/** Tokens launched and pools opened in these logs that `known` does not hold yet, with the block each came in. */
export function newcomers(logs: readonly PadLog[], known: { tokens: { has(k: string): boolean }; pools: { has(k: string): boolean } }, p: PadPlaces): { tokens: Map<string, number>; pools: Map<string, { token: string; venue: string; block: number }> } {
  const tokens = new Map<string, number>(), pools = new Map<string, { token: string; venue: string; block: number }>();
  for (const l of logs) {
    const from = l.address.toLowerCase(), block = Number(l.blockNumber);
    if (l.topics[0] === PAD_TOPIC.launched && p.pads.has(from)) {
      const t = who(l.topics[1]);
      if (!known.tokens.has(t)) tokens.set(t, Math.min(tokens.get(t) ?? block, block));
    } else if ((l.topics[0] === PAD_TOPIC.opened || l.topics[0] === PAD_TOPIC.graduated) && p.venues.has(from)) {
      const id = l.topics[2].toLowerCase();
      if (!known.pools.has(id)) pools.set(id, { token: who(l.topics[1]), venue: from, block });
    }
  }
  return { tokens, pools };
}

interface Move { i: number; from: string; to: string; value: bigint }
/** Whose trade it was: the wallet the bought tokens ended with, or the one the sold tokens came from, followed through
 *  every contract that only passed them on in the same transaction. `market` is where the tokens traded: the pad on the
 *  curve, which moves them before it writes the trade down, else the PoolManager, which moves them after. `lo` and `hi`
 *  are the trades of the same token before and after this one, so that each buy of a bundle finds its own wallet. Null
 *  when the transfers do not tell. */
export function traderIn(moves: readonly Move[], t: { side: "buy" | "sell"; i: number; lo: number; hi: number; amount: bigint; market: string; curve: boolean }, ours: ReadonlySet<string>): string | null {
  const buy = t.side === "buy";
  const near = moves.filter((m) => m.i > t.lo && m.i < t.hi && (buy ? m.from : m.to) === t.market);
  const before = near.filter((m) => m.i < t.i).reverse(), after = near.filter((m) => m.i > t.i);
  const order = t.curve ? [...before, ...after] : [...after, ...before];
  // (a pool pays a buyer less than it traded when the fee is taken in tokens: then the nearest move is the buyer's)
  const first = order.find((m) => m.value === t.amount) ?? (buy ? order[0] : undefined);
  if (!first) return null;
  let m = first, end = buy ? m.to : m.from;
  for (let hop = 0; hop < 6; hop++) {
    const pass: Move | undefined = buy
      ? moves.find((x) => x.i > m.i && x.from === end && (x.value === m.value || ours.has(end)))
      : moves.filter((x) => x.i < m.i && x.to === end && (x.value === m.value || ours.has(end))).pop();
    if (!pass) break;
    m = pass; end = buy ? m.to : m.from;
  }
  return end === t.market || end === ZERO || end === DEAD || ours.has(end) ? null : end;
}

/** What a wallet gave for a buy on the curve. The pad writes down what went into the curve plus its own fee (`said`); what an
 *  anti-snipe tax took on the way in is not in it. It can be worked out: the fee is a fixed share of the whole (`rate`), and the
 *  reserves after the trade tell what went in. Believed only when the tax comes out at a whole number of bps, as the pad
 *  sets it: a token that carries another rate keeps the pad's own figure. */
export function paidOnCurve(said: bigint, out: bigint, vBase: bigint, vToken: bigint, rate: number): bigint {
  if (!(rate > 0) || vToken <= 0n) return said;
  const was = vToken + out, used = vBase - (vBase * vToken + was - 1n) / was, fee = said - used, paid = (fee * 10_000n) / BigInt(rate);
  if (paid <= said) return said;
  const tax = (Number(paid - said) / Number(paid - fee)) * 10_000;
  return tax > 0.5 && Math.abs(tax - Math.round(tax)) < 1e-4 ? paid : said;
}

/** Blocks whose time the logs do not carry (Ink's log node writes it on every log; a plain node may not). */
export function untimed(logs: readonly PadLog[]): number[] {
  return [...new Set(logs.filter((l) => !l.blockTimestamp && (l.topics[0] === PAD_TOPIC.swap || (l.topics[0] === PAD_TOPIC.transfer && who(l.topics[1] ?? "") === ZERO))).map((l) => Number(l.blockNumber)))];
}

/** Boil a stretch of logs down. `pools` must name every pool the swaps in it belong to; `times` gives the time of the
 *  blocks `untimed` asked for. `unnamed`: trades whose wallet the transfers do not tell. */
export function digest(raw: readonly PadLog[], pools: ReadonlyMap<string, PadPool>, p: PadPlaces, times: ReadonlyMap<number, number> = new Map()): { book: PadBook; unnamed: PadTrade[] } {
  const book = emptyBook(), unnamed: PadTrade[] = [], seen = new Set<string>();
  const logs = raw.map((l) => ({ l, block: Number(l.blockNumber), i: Number(l.logIndex) }))
    .filter((x) => { const k = `${x.block}:${x.i}`; if (seen.has(k)) return false; seen.add(k); return true; })
    .sort((a, b) => a.block - b.block || a.i - b.i);
  const timeOf = (l: PadLog, block: number) => (l.blockTimestamp ? Number(l.blockTimestamp) : times.get(block) ?? 0);
  // each transaction's token moves and trades first: a trade is named from what moved around it
  const moves = new Map<string, Move[]>(), deals = new Map<string, number[]>();
  const fees = new Map<string, { i: number; coin: string; value: bigint }[]>(); // what a pool's hook kept, by transaction and pool
  const push = <T>(m: Map<string, T[]>, k: string, v: T) => { const a = m.get(k); if (a) a.push(v); else m.set(k, [v]); };
  const tokenOf = (l: PadLog): string | null => {
    const from = l.address.toLowerCase();
    if (l.topics[0] === PAD_TOPIC.curveTrade && p.pads.has(from)) return who(l.topics[1]);
    if (l.topics[0] === PAD_TOPIC.swap && from === p.pm) return pools.get(l.topics[1].toLowerCase())?.token ?? null;
    return null;
  };
  for (const { l, i } of logs) {
    if (l.topics[0] === PAD_TOPIC.transfer) { if (l.topics.length === 3) push(moves, `${l.transactionHash}:${l.address.toLowerCase()}`, { i, from: who(l.topics[1]), to: who(l.topics[2]), value: word(l.data, 0) }); continue; }
    if (l.topics[0] === PAD_TOPIC.feeTaken) { if (p.hooks?.has(l.address.toLowerCase())) push(fees, `${l.transactionHash}:${l.topics[1].toLowerCase()}`, { i, coin: `0x${l.data.slice(26, 66)}`.toLowerCase(), value: word(l.data, 1) + word(l.data, 2) }); continue; }
    const token = tokenOf(l);
    if (token) push(deals, `${l.transactionHash}:${token}`, i);
  }
  for (const { l, block, i } of logs) {
    const from = l.address.toLowerCase();
    if (l.topics[0] === PAD_TOPIC.transfer) {
      if (l.topics.length !== 3) continue;
      const t = at(book, from), a = who(l.topics[1]), b = who(l.topics[2]), v = word(l.data, 0);
      if (a === ZERO) t.born ??= { block, time: timeOf(l, block) }; else add(t.bal, a, -v);
      if (b !== ZERO) add(t.bal, b, v);
      continue;
    }
    if (l.topics[0] === PAD_TOPIC.launched && p.pads.has(from)) { at(book, who(l.topics[1])); continue; }
    if ((l.topics[0] === PAD_TOPIC.opened || l.topics[0] === PAD_TOPIC.graduated) && p.venues.has(from)) {
      const id = l.topics[2].toLowerCase(), pool = pools.get(id);
      if (pool) book.pools.set(id, pool);
      continue;
    }
    const token = tokenOf(l);
    if (!token) continue;
    const key = `${l.transactionHash}:${token}`, mine = deals.get(key) ?? [], n = mine.indexOf(i);
    const lo = n > 0 ? mine[n - 1] : -1, hi = n >= 0 && n + 1 < mine.length ? mine[n + 1] : Infinity;
    let trade: PadTrade;
    if (l.topics[0] === PAD_TOPIC.curveTrade) {
      const side = word(l.data, 0) ? "buy" as const : "sell" as const, said = word(l.data, 1), amount = word(l.data, 2), vBase = word(l.data, 3), vToken = word(l.data, 4), unit = 10 ** p.baseDecimals, named = who(l.topics[2]);
      // (a buy is written down with the tokens that left the curve: the wallet got what the pad sent out last before it, the
      // creator's tax taken off)
      const got = side === "buy" ? moves.get(key)?.filter((m) => m.from === from && m.i > lo && m.i < i).pop()?.value ?? amount : amount;
      const base = side === "buy" ? paidOnCurve(said, amount, vBase, vToken, p.rates?.get(from) ?? 0) : said;
      // the pad names whoever called it: the wallet, or the contract that traded for it. A launch that buys for several
      // wallets records each buy under the launcher and sends the tokens to the wallet it was for.
      const found = traderIn(moves.get(key) ?? [], { side, i, lo, hi, amount, market: from, curve: true }, p.ours);
      trade = { time: Number(word(l.data, 6)), side, priceBase: vToken > 0n ? Number((vBase * 10n ** 18n) / vToken) / unit : 0, baseAmount: Number(base) / unit, tokenAmount: Number(got) / 1e18, trader: found ?? (p.ours.has(named) ? "" : named), txHash: l.transactionHash, venue: "curve" };
    } else {
      const id = l.topics[1].toLowerCase(), pool = pools.get(id)!, a0 = signed(word(l.data, 0)), a1 = signed(word(l.data, 1));
      let tokens = pool.isT0 ? a0 : a1, coins = pool.isT0 ? a1 : a0; // the swapper's own: positive = received
      if (tokens === 0n) continue;
      const side = tokens > 0n ? "buy" as const : "sell" as const;
      // The swap itself is written down before the hook takes its part: out of what the swapper gets, or on top of what
      // is paid when the swapper named the amount to get.
      const fee = fees.get(`${l.transactionHash}:${id}`)?.find((f) => f.i > i && f.i < hi);
      if (fee?.coin === pool.token) tokens -= fee.value; else if (fee) coins -= fee.value;
      trade = { time: timeOf(l, block), side, priceBase: priceAt(word(l.data, 2), pool.isT0, pool.decimals), baseAmount: Math.abs(Number(coins) / 10 ** pool.decimals), tokenAmount: Math.abs(Number(tokens) / 1e18), trader: traderIn(moves.get(key) ?? [], { side, i, lo, hi, amount: tokens < 0n ? -tokens : tokens, market: p.pm, curve: false }, p.ours) ?? "", txHash: l.transactionHash, venue: "pool" };
    }
    if (!trade.trader) unnamed.push(trade);
    at(book, token).trades.push(trade);
  }
  return { book, unnamed };
}

/** Add the stretch that comes right after `into`. */
export function follow(into: PadBook, next: PadBook): PadBook {
  for (const [id, pool] of next.pools) into.pools.set(id, pool);
  for (const [token, n] of next.tokens) {
    const t = at(into, token);
    t.born ??= n.born;
    for (const [a, v] of n.bal) add(t.bal, a, v);
    for (const x of n.trades) t.trades.push(x);
  }
  return into;
}

/** One token as it stands after `settled` and the short stretch behind it. */
export function tokenIn(settled: PadBook, tail: PadBook, token: string): PadToken | null {
  const a = settled.tokens.get(token), b = tail.tokens.get(token);
  if (!a && !b) return null;
  if (!a || !b) return a ?? b!;
  const bal = new Map(a.bal);
  for (const [w, v] of b.bal) add(bal, w, v);
  return { born: a.born ?? b.born, bal, trades: b.trades.length ? a.trades.concat(b.trades) : a.trades };
}

/** Counted from the first block on, nobody can hold less than nothing: a balance below zero means transfers were missed. */
export const whole = (t: PadToken): boolean => !!t.born && [...t.bal.values()].every((v) => v > 0n);

// (2: amounts after fee and tax. What was kept with 1 has them before, and is left behind)
export const PAD_FORMAT = 2;
/** A stretch as text, to keep. Traders and transactions are written once each. */
export function pack(b: PadBook): string {
  const names: string[] = [], index = new Map<string, number>();
  const n = (s: string) => { let i = index.get(s); if (i === undefined) { index.set(s, (i = names.length)); names.push(s); } return i; };
  const tokens = [...b.tokens].map(([k, t]) => [
    k, t.born ? [t.born.block, t.born.time] : 0,
    [...t.bal].map(([a, v]) => [n(a), v.toString(36)]),
    t.trades.map((x) => [x.time, x.side === "buy" ? 1 : 0, x.priceBase, x.baseAmount, x.tokenAmount, n(x.trader), n(x.txHash), x.venue === "pool" ? 1 : 0]),
  ]);
  const pools = [...b.pools].map(([id, x]) => [id, x.token, x.isT0 ? 1 : 0, x.decimals]);
  return JSON.stringify([PAD_FORMAT, tokens, pools, names]);
}

const from36 = (s: string): bigint => { const neg = s[0] === "-"; let v = 0n; for (const c of neg ? s.slice(1) : s) v = v * 36n + BigInt(parseInt(c, 36)); return neg ? -v : v; };
/** The stretch back from `pack`'s text. Throws on anything else: a stretch that cannot be read is read from the chain. */
export function unpack(text: string): PadBook {
  const [v, tokens, pools, names] = JSON.parse(text);
  if (v !== PAD_FORMAT) throw new Error("another format");
  const b = emptyBook();
  for (const [k, born, bal, trades] of tokens) b.tokens.set(k, {
    born: born ? { block: born[0], time: born[1] } : null,
    bal: new Map(bal.map(([a, x]: [number, string]) => [names[a], from36(x)])),
    trades: trades.map((x: number[]) => ({ time: x[0], side: x[1] ? "buy" : "sell", priceBase: x[2], baseAmount: x[3], tokenAmount: x[4], trader: names[x[5]], txHash: names[x[6]], venue: x[7] ? "pool" : "curve" })),
  });
  for (const [id, token, isT0, decimals] of pools) b.pools.set(id, { token, isT0: !!isT0, decimals });
  return b;
}

/** Which finished stretches cover the chain from `floor` up to `end`: the largest that fit, each starting where the one
 *  before it stopped. `sizes` rise and each divides the next. */
export function cover(floor: number, end: number, sizes: readonly number[]): { from: number; size: number }[] {
  const out: { from: number; size: number }[] = [];
  for (let at = floor; ; ) {
    const size = [...sizes].reverse().find((s) => (at - floor) % s === 0 && at + s - 1 <= end);
    if (!size) return out;
    out.push({ from: at, size });
    at += size;
  }
}
