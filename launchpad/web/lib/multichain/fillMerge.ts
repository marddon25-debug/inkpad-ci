// One chart for a multi-chain token: the home pool's trades with each remote fill (a Robinhood v4 hook fill, a Starknet
// market fill) in place of the keeper's Arc replay of it. Pure (no imports): the trades route, the market stats and the
// proof script (scripts/multichain-chart-proof.mjs) all run this.
//  - A replay is the keeper's Arc swap of one fill: the same side and the same gross amounts the fill's home swap names
//    (the pool's Swap amounts, before the fee hook). It keeps its place, price and amounts (the parity: the remote fill's
//    price IS home's at that moment); it takes the fill's chain, taker, tx and time (clamped between its neighbours in
//    home order, so candles never step backwards).
//  - A fill the keeper has not replayed yet (no replay in the list, id > the pool's `mirrored`) shows at once, priced at its own average; the
//    replay replaces it (same tx key: never twice).
//  - A replayed fill with no replay in the list is left out when the list reaches past it (its replay is outside the
//    window read); while the list doesn't reach past it yet (an indexer behind the keeper), it stays pending. A keeper
//    trade that matches no fill is a normal trade.

export interface RemoteFill {
  chainId: number;
  pool: string;
  id: number;
  tx: string;
  taker: string;
  time: number;
  isBuy: boolean;
  exactIn: boolean;
  /** the home pool's gross swap amounts for this fill (raw units: what the replay's Swap event shows) */
  tokenRaw: bigint;
  quoteRaw: bigint;
  /** false: the pool's pushed `mirrored` is below this id (the replay is not on home yet) */
  replayed: boolean;
}

/** A fill's home swap, gross: the fee hook takes its fee on the unspecified side (output for exact in, input for exact out). */
export function fillHomeAmounts(f: { isBuy: boolean; homeAmountSpecified: bigint; homeAmountOther: bigint; homeFee: bigint }): { exactIn: boolean; tokenRaw: bigint; quoteRaw: bigint } {
  const exactIn = f.homeAmountSpecified < 0n;
  const spec = exactIn ? -f.homeAmountSpecified : f.homeAmountSpecified;
  const other = exactIn ? f.homeAmountOther + f.homeFee : f.homeAmountOther - f.homeFee;
  // the specified side: buy exact in = quote in, buy exact out = tokens out, sell exact in = tokens in, sell exact out = quote out
  const specIsToken = f.isBuy !== exactIn;
  return { exactIn, tokenRaw: specIsToken ? spec : other, quoteRaw: specIsToken ? other : spec };
}

const SN_P = 2n ** 251n + 17n * 2n ** 192n + 1n;
/** A Starknet market's Fill event data (UniOracleExtension: is_buy, amount_in, amount_out, home_fee as u256 pairs,
 *  mirrored, home_zero_for_one, home_specified as a signed felt, home_other as a u256, ...) as its gross home swap. */
export function starknetFillHome(data: readonly string[]): { isBuy: boolean; exactIn: boolean; tokenRaw: bigint; quoteRaw: bigint } {
  const d = data.map((x) => BigInt(x));
  const w = (i: number) => d[i] + (d[i + 1] << 128n);
  const isBuy = d[0] === 1n;
  return { isBuy, ...fillHomeAmounts({ isBuy, homeAmountSpecified: d[9] > SN_P / 2n ? d[9] - SN_P : d[9], homeAmountOther: w(10), homeFee: w(5) }) };
}

export interface TapeTrade {
  time: number;
  side: "buy" | "sell";
  priceBase: number;
  baseAmount: number;
  tokenAmount: number;
  trader: string;
  txHash: string;
  /** a remote fill: the chain it traded on (the tx and trader are that chain's) */
  fromChain?: number;
  /** a remote fill: the keeper's replay on home, and its time there (absent while pending) */
  homeTx?: string;
  homeTime?: number;
  pending?: boolean;
}

const num = (raw: bigint, dec: number) => Number(raw) / 10 ** dec;
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) + 1e-15;

export interface MergeOpts {
  /** home addresses the keeper replays from (lowercase) */
  keepers: Set<string>;
  tokenDecimals: number;
  quoteDecimals: number;
  /** how long after a fill its replay may land (s) */
  windowS?: number;
}

/** `home` in time order (ties in chain order); the result is in time order with times never decreasing. */
export function mergeRemoteFills<T extends TapeTrade>(home: readonly T[], fills: readonly RemoteFill[], o: MergeOpts): { trades: T[]; matched: number; pending: number; unmatchedReplays: number } {
  const win = o.windowS ?? 3600;
  const out: T[] = home.map((t) => ({ ...t }));
  const used = new Set<number>();
  const keeperIdx: number[] = [];
  out.forEach((t, i) => { if (o.keepers.has(String(t.trader).toLowerCase())) keeperIdx.push(i); });
  const order = [...fills].sort((a, b) => a.time - b.time || a.chainId - b.chainId || a.id - b.id);
  const newestHome = home.reduce((m, t) => (t.time > m ? t.time : m), 0);
  let matched = 0;
  const pend: T[] = [];
  for (const f of order) {
    const tok = num(f.tokenRaw, o.tokenDecimals), q = num(f.quoteRaw, o.quoteDecimals);
    const side = f.isBuy ? "buy" : "sell";
    // its replay, whatever `replayed` says: a replay lands on home before the push that counts it (60 s of slack: the
    // two chains' clocks)
    const i = keeperIdx.find((k) => !used.has(k) && out[k].side === side && out[k].time >= f.time - 60 && out[k].time <= f.time + win && close(out[k].tokenAmount, tok) && close(out[k].baseAmount, q));
    if (i !== undefined) {
      used.add(i);
      matched++;
      const r = out[i];
      // (the token amount from the fill's own raw amount: the same tape key as its pending row, so a live tape replaces it)
      out[i] = { ...r, tokenAmount: tok, trader: f.taker, txHash: f.tx, fromChain: f.chainId, homeTx: r.txHash, homeTime: r.time, time: Math.min(f.time, r.time) };
    } else if (!f.replayed || f.time >= newestHome - 60) {
      // (replayed but its replay not listed while the home list doesn't reach past the fill yet: the indexer behind
      // the keeper; shown pending until it has the replay, not dropped from the tape meanwhile)
      // (venue "pool" like its replay: the page keys rows by venue + tape key, so the replay replaces this row in place)
      pend.push({ time: f.time, side, priceBase: tok > 0 ? q / tok : 0, baseAmount: q, tokenAmount: tok, trader: f.taker, txHash: f.tx, venue: "pool", fromChain: f.chainId, pending: true } as unknown as T);
    }
  }
  // a fill's time can be before an Arc trade that came between it and its replay: clamp (home order is the price order)
  for (let i = 1; i < out.length; i++) if (out[i].time < out[i - 1].time) out[i] = { ...out[i], time: out[i - 1].time };
  const trades = pend.length ? [...out, ...pend].sort((a, b) => a.time - b.time) : out;
  return { trades, matched, pending: pend.length, unmatchedReplays: keeperIdx.length - used.size };
}
