// pump.fun trade events, read straight out of a transaction's LOGS - what a `logsSubscribe`
// notification carries - so a followed wallet's trade is known the moment its transaction is
// processed, with no getTransaction round trip.
//
// Both programs emit their Anchor event as a `Program data: <base64>` log line (and again as a
// self-CPI); the 8-byte discriminator tells them apart:
//   pump bonding curve (6EF8…)  TradeEvent                 every buy/sell variant, v1..v3 and routes
//   PumpSwap AMM (pAMM…)        BuyEvent / SellEvent       every buy/sell variant
// Layouts are from @pump-fun/pump-sdk 4.3.1's IDL. Fields have been APPENDED over the program's
// life, so decoding reads the fields in order and stops cleanly at the end of the data: an older or
// shorter event still yields every field it has. Only the leading fields this module needs are
// required; a line too short for them is ignored.
//
// Pure (@solana/kit's base58 only): scripts/copytrade.test.mjs runs it on real mainnet logs.
import { getBase58Decoder } from "@solana/kit";

export const PUMP_PROGRAM = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
export const PUMP_AMM_PROGRAM = "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const WSOL_MINT = "So11111111111111111111111111111111111111112";
const ZERO_KEY = "11111111111111111111111111111111";

const TRADE_EVENT = [189, 219, 127, 211, 78, 230, 97, 238];
const AMM_BUY_EVENT = [103, 244, 82, 31, 44, 245, 119, 119];
const AMM_SELL_EVENT = [62, 47, 55, 10, 165, 3, 220, 42];

/** One trade by a followed wallet, as the program reported it. Amounts are raw (lamports, token
 *  base units); reserves are the venue's state the event reports (see `reservesAfter`). */
export interface TargetTrade {
  venue: "curve" | "amm";
  side: "buy" | "sell";
  user: string;
  /** Base mint. Known from a curve event; for the AMM it comes from the pool (null until read). */
  mint: string | null;
  /** AMM pool (null on the curve). */
  pool: string | null;
  /** SOL the user paid in total (buy, fees included) or received (sell, net of fees). */
  solAmount: bigint;
  tokenAmount: bigint;
  /** Pricing reserves AFTER the trade: curve = its virtual reserves, AMM = vaults + virtual quote. */
  reservesAfter: { quote: bigint; base: bigint };
  /** Every fee the venue charges on this trade, in bps (protocol + creator, + LP on the AMM). */
  feeBps: number;
  /** Quote mint (WSOL for SOL; a curve's zero key is normalised to WSOL). Null on the AMM until
   *  the pool is read. */
  quoteMint: string | null;
  /** The instruction the user called, when the event names it ("buy_exact_quote_in_v3"). */
  ixName: string | null;
  cashback: boolean;
  mayhem: boolean;
  /** Curve only: this trade bought the last token, so the curve is complete and a copy of it on
   *  the curve can only fail (BondingCurveComplete); the coin moves to PumpSwap. */
  curveComplete?: boolean;
  /** AMM only: the user's base balance BEFORE the trade (what a sell is a fraction of). */
  userBaseBefore: bigint | null;
  /** AMM only: the user's base token account. Its owner program IS the mint's token program, so
   *  one read of [pool, this account] resolves a pool seen for the first time. */
  userBaseAccount: string | null;
  /** Unix seconds from the program clock. */
  timestamp: number;
}

class Reader {
  o = 0;
  d: Uint8Array;
  constructor(d: Uint8Array) { this.d = d; }
  left() { return this.d.length - this.o; }
  u8() { if (this.left() < 1) throw RangeError(); return this.d[this.o++]; }
  bool() { return this.u8() !== 0; }
  u16() { if (this.left() < 2) throw RangeError(); const v = this.d[this.o] | (this.d[this.o + 1] << 8); this.o += 2; return v; }
  u32() { if (this.left() < 4) throw RangeError(); const v = new DataView(this.d.buffer, this.d.byteOffset + this.o, 4).getUint32(0, true); this.o += 4; return v; }
  u64() { if (this.left() < 8) throw RangeError(); const v = new DataView(this.d.buffer, this.d.byteOffset + this.o, 8).getBigUint64(0, true); this.o += 8; return v; }
  i64() { if (this.left() < 8) throw RangeError(); const v = new DataView(this.d.buffer, this.d.byteOffset + this.o, 8).getBigInt64(0, true); this.o += 8; return v; }
  i128() { if (this.left() < 16) throw RangeError(); const lo = this.u64(); const hi = this.i64(); return (hi << 64n) + lo; }
  key() { if (this.left() < 32) throw RangeError(); const k = b58.decode(this.d.subarray(this.o, this.o + 32)); this.o += 32; return k; }
  str() { const n = this.u32(); if (n > 64 || this.left() < n) throw RangeError(); const s = new TextDecoder().decode(this.d.subarray(this.o, this.o + n)); this.o += n; return s; }
}
const b58 = getBase58Decoder();

type Field = [name: string, kind: "u8" | "bool" | "u16" | "u64" | "i64" | "i128" | "key" | "str" | "shareholders"];
/** Read `fields` in order; returns what was read before the data ran out (never throws). */
function readFields(r: Reader, fields: Field[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, kind] of fields) {
    try {
      if (kind === "shareholders") { const n = r.u32(); if (n > 32) break; for (let i = 0; i < n; i++) { r.key(); r.u16(); } out[name] = n; continue; }
      out[name] = r[kind]();
    } catch { break; }
  }
  return out;
}

const TRADE_FIELDS: Field[] = [
  ["mint", "key"], ["sol_amount", "u64"], ["token_amount", "u64"], ["is_buy", "bool"], ["user", "key"], ["timestamp", "i64"],
  ["virtual_sol_reserves", "u64"], ["virtual_token_reserves", "u64"], ["real_sol_reserves", "u64"], ["real_token_reserves", "u64"],
  ["fee_recipient", "key"], ["fee_basis_points", "u64"], ["fee", "u64"], ["creator", "key"], ["creator_fee_basis_points", "u64"], ["creator_fee", "u64"],
  ["track_volume", "bool"], ["total_unclaimed_tokens", "u64"], ["total_claimed_tokens", "u64"], ["current_sol_volume", "u64"], ["last_update_timestamp", "i64"],
  ["ix_name", "str"], ["mayhem_mode", "bool"], ["cashback_fee_basis_points", "u64"], ["cashback", "u64"], ["buyback_fee_basis_points", "u64"], ["buyback_fee", "u64"],
  ["shareholders", "shareholders"], ["quote_mint", "key"], ["quote_amount", "u64"], ["virtual_quote_reserves", "u64"], ["real_quote_reserves", "u64"],
];
const AMM_COMMON_HEAD: Field[] = [
  ["timestamp", "i64"], ["base_amount", "u64"], ["limit_quote", "u64"], ["user_base_token_reserves", "u64"], ["user_quote_token_reserves", "u64"],
  ["pool_base_token_reserves", "u64"], ["pool_quote_token_reserves", "u64"], ["quote_amount", "u64"], ["lp_fee_basis_points", "u64"], ["lp_fee", "u64"],
  ["protocol_fee_basis_points", "u64"], ["protocol_fee", "u64"], ["quote_amount_fee_adjusted", "u64"], ["user_quote_amount", "u64"],
  ["pool", "key"], ["user", "key"], ["user_base_token_account", "key"], ["user_quote_token_account", "key"], ["protocol_fee_recipient", "key"],
  ["protocol_fee_recipient_token_account", "key"], ["coin_creator", "key"], ["coin_creator_fee_basis_points", "u64"], ["coin_creator_fee", "u64"],
];
const AMM_BUY_TAIL: Field[] = [
  ["track_volume", "bool"], ["total_unclaimed_tokens", "u64"], ["total_claimed_tokens", "u64"], ["current_sol_volume", "u64"], ["last_update_timestamp", "i64"],
  ["min_base_amount_out", "u64"], ["ix_name", "str"], ["cashback_fee_basis_points", "u64"], ["cashback", "u64"], ["buyback_fee_basis_points", "u64"], ["buyback_fee", "u64"],
  ["virtual_quote_reserves", "i128"],
];
const AMM_SELL_TAIL: Field[] = [["cashback_fee_basis_points", "u64"], ["cashback", "u64"], ["buyback_fee_basis_points", "u64"], ["buyback_fee", "u64"], ["virtual_quote_reserves", "i128"]];

const eq8 = (d: Uint8Array, disc: number[]) => disc.every((b, i) => d[i] === b);
const big = (v: unknown) => (typeof v === "bigint" ? v : 0n);
const num = (v: unknown) => (typeof v === "bigint" ? Number(v) : 0);

function b64(s: string): Uint8Array | null {
  try { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); } catch { return null; }
}

/** Decode one `Program data:` payload; null when it is not a pump trade event (or too short). */
export function decodeEventData(d: Uint8Array): TargetTrade | null {
  if (d.length < 8) return null;
  const r = new Reader(d);
  r.o = 8;
  if (eq8(d, TRADE_EVENT)) {
    const f = readFields(r, TRADE_FIELDS);
    if (!("virtual_token_reserves" in f)) return null;
    const isBuy = f.is_buy === true;
    // The buyback fee is a SLICE of the protocol fee (buyback_fee_basis_points is its share of it,
    // 5000 = half), not a charge on top.
    const fees = big(f.fee) + big(f.creator_fee);
    const quoteRaw = typeof f.quote_mint === "string" ? f.quote_mint : ZERO_KEY;
    const quoteMint = quoteRaw === ZERO_KEY ? WSOL_MINT : quoteRaw;
    // A token-quoted curve reports its quote side in quote_* (sol_amount is then 0).
    const quoteAmt = quoteMint !== WSOL_MINT && big(f.quote_amount) > 0n ? big(f.quote_amount) : big(f.sol_amount);
    const vq = quoteMint !== WSOL_MINT && big(f.virtual_quote_reserves) > 0n ? big(f.virtual_quote_reserves) : big(f.virtual_sol_reserves);
    return {
      venue: "curve", side: isBuy ? "buy" : "sell", user: String(f.user), mint: String(f.mint), pool: null,
      solAmount: isBuy ? quoteAmt + fees : quoteAmt > fees ? quoteAmt - fees : 0n,
      tokenAmount: big(f.token_amount),
      reservesAfter: { quote: vq, base: big(f.virtual_token_reserves) },
      feeBps: num(f.fee_basis_points) + num(f.creator_fee_basis_points),
      quoteMint, ixName: typeof f.ix_name === "string" ? f.ix_name : null,
      cashback: num(f.cashback_fee_basis_points) > 0, mayhem: f.mayhem_mode === true, userBaseBefore: null, userBaseAccount: null,
      curveComplete: isBuy && "real_token_reserves" in f && big(f.real_token_reserves) === 0n,
      timestamp: num(f.timestamp),
    };
  }
  const buy = eq8(d, AMM_BUY_EVENT), sell = eq8(d, AMM_SELL_EVENT);
  if (!buy && !sell) return null;
  const f = readFields(r, [...AMM_COMMON_HEAD, ...(buy ? AMM_BUY_TAIL : AMM_SELL_TAIL)]);
  if (!("coin_creator_fee" in f)) return null;
  const base = big(f.base_amount), poolB = big(f.pool_base_token_reserves);
  // The AMM reports the pool's vaults BEFORE the trade, and prices against the quote vault PLUS
  // the pool's virtual quote reserves (an i128 newer pools carry; 0 on older events). Checked on
  // mainnet events: base_out = B * q / (Q + V + q) to within the fee. What moved is the base
  // amount and quote_amount (in on a buy, out on a sell).
  const virt = typeof f.virtual_quote_reserves === "bigint" && f.virtual_quote_reserves > 0n ? f.virtual_quote_reserves : 0n;
  const poolQ = big(f.pool_quote_token_reserves) + virt;
  const quoteToPool = big(f.quote_amount);
  const after = buy
    ? { quote: poolQ + quoteToPool, base: poolB > base ? poolB - base : 0n }
    : { quote: poolQ > quoteToPool ? poolQ - quoteToPool : 0n, base: poolB + base };
  return {
    venue: "amm", side: buy ? "buy" : "sell", user: String(f.user), mint: null, pool: String(f.pool),
    solAmount: big(f.user_quote_amount), tokenAmount: base, reservesAfter: after,
    feeBps: num(f.lp_fee_basis_points) + num(f.protocol_fee_basis_points) + num(f.coin_creator_fee_basis_points),
    // The pool's quote side is only known once the pool is read: a pool may quote USDC, or carry
    // WSOL as its BASE. The copier copies WSOL-quoted pools only.
    quoteMint: null, ixName: typeof f.ix_name === "string" ? f.ix_name : null,
    cashback: num(f.cashback_fee_basis_points) > 0, mayhem: false, userBaseBefore: big(f.user_base_token_reserves),
    userBaseAccount: typeof f.user_base_token_account === "string" ? f.user_base_token_account : null,
    timestamp: num(f.timestamp),
  };
}

/** Every pump trade event in a transaction's log lines, in log order. */
export function decodeLogs(logs: readonly string[]): TargetTrade[] {
  const out: TargetTrade[] = [];
  for (const l of logs) {
    if (!l.startsWith("Program data: ")) continue;
    const d = b64(l.slice(14));
    const t = d && decodeEventData(d);
    if (t) out.push(t);
  }
  return out;
}

/** The trades in `logs` made BY `wallet` (a route through someone else's transaction that merely
 *  mentions the wallet is not its trade). A buy and a sell of the same mint in one transaction
 *  net out to nothing to copy and are dropped. */
export function tradesBy(wallet: string, logs: readonly string[]): TargetTrade[] {
  const mine = decodeLogs(logs).filter((t) => t.user === wallet);
  const key = (t: TargetTrade) => t.mint ?? t.pool ?? "";
  return mine.filter((t) => !mine.some((u) => u !== t && key(u) === key(t) && u.side !== t.side));
}

/** Does this log set touch Token-2022? A pump curve trade's only Token-2022 CPI is the base
 *  mint's transfer, so a curve trade that invokes it trades a Token-2022 mint (create_v2) and one
 *  that does not trades a legacy SPL mint. A hint used before the mint's owner has been read. */
export function logsUseToken2022(logs: readonly string[]): boolean {
  return logs.some((l) => l.startsWith(`Program ${TOKEN_2022_PROGRAM} invoke`));
}

/** A swap on some venue (an aggregator route, an AMM swap, a launchpad buy/sell): what an "any"
 *  wallet's non-pump transaction must look like to be forwarded. Plain transfers and the token
 *  spam that merely mentions a famous wallet (measured: >half of one wallet's mentions) don't. */
export function isSwapLike(logs: readonly string[]): boolean {
  return logs.some((l) => /^Program log: Instruction: (\w*Route\w*|\w*Swap\w*|Buy\w*|Sell\w*)$/.test(l));
}
