// The Starknet bundle desk's own book (2026-12-11): per wallet, what its LANDED trades spent and received, so the table
// can show P&L; the sends still in flight, so a reload picks them up again; and the cost a run will take, shown before
// anything is sent. Owner rule: a trade or balance change shows only after its success receipt, "sent" is a status and
// never a row: only `landed` legs with their receipt's amounts ever enter the book, a pending send is checked again and
// never re-sent. Amounts are bigint end to end (decimal strings in storage). Nothing secret is stored here: addresses,
// transaction hashes and amounts only, on this browser.
// Pure (no network, no storage access): the desk passes localStorage text in and out. Tests: scripts/starknet-bundle-v3.test.mjs.

export type BookSide = "buy" | "sell";
/** One wallet's landed totals (raw units): STRK spent on buys (bundle fee included), STRK received from sells (after
 *  the fee), tokens bought and sold. Gas is not in here (it is shown per run, from each transaction's bounds). */
export type BookRow = { spent: bigint; got: bigint; bought: bigint; sold: bigint; trades: number };
export type Book = Map<string, BookRow>;
/** A send whose receipt hadn't come back yet: checked again after a reload (never re-sent). */
export type Pending = { address: string; hash: string; side: BookSide | "fund" | "sweep"; at: number; spent?: bigint; fee?: bigint; tokens?: bigint; /** the nonce it was signed with */ nonce?: bigint };

export const BOOK_VERSION = 1;
/** Pending sends older than this are dropped (a Starknet transaction is long settled or gone by then). */
export const PENDING_MAX_AGE_MS = 24 * 3600_000;
const ZERO: BookRow = { spent: 0n, got: 0n, bought: 0n, sold: 0n, trades: 0 };
const k = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return a.toLowerCase(); } };

/** localStorage key of the book (owner + token): the same wallets come back for the same owner and token. */
export const bookKey = (owner: string, token: string) => `starkpad.sn-bundle-book.v${BOOK_VERSION}:${k(owner)}:${k(token)}`;

export function rowOf(book: Book, address: string): BookRow { return book.get(k(address)) ?? ZERO; }

/** A landed trade into the book. `quote`: STRK spent (buy, fee included) or received (sell, after the fee); `tokens`:
 *  received (buy) or sold (sell). Returns a new book; a non-positive leg changes nothing. */
export function applyLanded(book: Book, address: string, side: BookSide, quote: bigint, tokens: bigint): Book {
  if (quote < 0n || tokens <= 0n) return book;
  const cur = rowOf(book, address);
  const next: BookRow = side === "buy"
    ? { ...cur, spent: cur.spent + quote, bought: cur.bought + tokens, trades: cur.trades + 1 }
    : { ...cur, got: cur.got + quote, sold: cur.sold + tokens, trades: cur.trades + 1 };
  const out = new Map(book);
  out.set(k(address), next);
  return out;
}

/** STRK value of `tokens` at `priceE18` (STRK per whole token, 18-decimal fixed point), floor. null price -> null. */
export function valueStrk(tokens: bigint, decimals: number, priceE18: bigint | null): bigint | null {
  if (priceE18 === null || priceE18 < 0n) return null;
  return (tokens * priceE18) / 10n ** BigInt(decimals);
}

/**
 * A wallet's P&L in STRK: received + what it holds now (at the price) - spent. null when nothing was bought through the
 * desk on this browser (a wallet holding only gas money is not "up") or when the price is unknown (shown "-").
 */
export function pnlOf(row: BookRow, heldTokens: bigint, decimals: number, priceE18: bigint | null): bigint | null {
  if (row.spent <= 0n) return null;
  const v = valueStrk(heldTokens, decimals, priceE18);
  return v === null ? null : row.got + v - row.spent;
}

/** STRK per whole token (18-dp fixed point) from a bonding curve's virtual reserves (the spot price the next tiny buy
 *  pays before fees). Both reserves raw; the curve's token has `tokenDecimals`. */
export function curvePriceE18(virtualQuote: bigint, virtualToken: bigint, tokenDecimals: number): bigint | null {
  if (virtualQuote <= 0n || virtualToken <= 0n) return null;
  return (virtualQuote * 10n ** BigInt(tokenDecimals)) / virtualToken;
}

/** STRK per token from two USD prices (display only: the P&L column). Non-finite or non-positive -> null. */
export function usdRatioE18(tokenUsd: number, strkUsd: number): bigint | null {
  if (!(tokenUsd > 0) || !(strkUsd > 0) || !Number.isFinite(tokenUsd / strkUsd)) return null;
  // 12 significant digits are kept (toExponential): plenty for a P&L figure, never used to size a trade
  const m = /^(\d)\.(\d{11})e([+-]\d+)$/.exec((tokenUsd / strkUsd).toExponential(11));
  if (!m) return null;
  const mant = BigInt(m[1] + m[2]), sh = Number(m[3]) - 11 + 18;
  return sh >= 0 ? mant * 10n ** BigInt(sh) : mant / 10n ** BigInt(-sh);
}

// ── storage (text in / text out) ──
type RowJson = { s: string; g: string; b: string; o: string; n: number };
type PendingJson = { a: string; h: string; d: Pending["side"]; t: number; s?: string; f?: string; o?: string; n?: string };
export type Stored = { book: Book; pending: Pending[] };

export function serializeBook(s: Stored): string {
  const rows: Record<string, RowJson> = {};
  for (const [a, r] of s.book) rows[a] = { s: r.spent.toString(), g: r.got.toString(), b: r.bought.toString(), o: r.sold.toString(), n: r.trades };
  const pending: PendingJson[] = s.pending.map((p) => ({ a: k(p.address), h: p.hash, d: p.side, t: p.at, ...(p.spent !== undefined ? { s: p.spent.toString() } : {}), ...(p.fee !== undefined ? { f: p.fee.toString() } : {}), ...(p.tokens !== undefined ? { o: p.tokens.toString() } : {}), ...(p.nonce !== undefined ? { n: p.nonce.toString() } : {}) }));
  return JSON.stringify({ v: BOOK_VERSION, rows, pending });
}

const big = (x: unknown): bigint | null => { try { return typeof x === "string" && /^\d{1,80}$/.test(x) ? BigInt(x) : null; } catch { return null; } };
const HASH = /^0x[0-9a-fA-F]{1,64}$/;

/** Parses stored text; anything malformed is dropped (never a fake number), stale pending sends too. */
export function parseBook(text: string | null | undefined, now = Date.now()): Stored {
  const empty: Stored = { book: new Map(), pending: [] };
  if (!text) return empty;
  let j: { v?: unknown; rows?: unknown; pending?: unknown };
  try { j = JSON.parse(text); } catch { return empty; }
  if (!j || j.v !== BOOK_VERSION) return empty;
  const book: Book = new Map();
  for (const [a, r] of Object.entries((j.rows ?? {}) as Record<string, RowJson>)) {
    const s = big(r?.s), g = big(r?.g), b = big(r?.b), o = big(r?.o);
    if (s === null || g === null || b === null || o === null || !HASH.test(a)) continue;
    book.set(k(a), { spent: s, got: g, bought: b, sold: o, trades: Number.isInteger(r.n) && r.n >= 0 ? r.n : 0 });
  }
  const pending: Pending[] = [];
  for (const p of (Array.isArray(j.pending) ? j.pending : []) as PendingJson[]) {
    if (!p || !HASH.test(String(p.a)) || !HASH.test(String(p.h)) || !["buy", "sell", "fund", "sweep"].includes(p.d) || !Number.isFinite(p.t)) continue;
    if (now - p.t > PENDING_MAX_AGE_MS) continue;
    const s = p.s === undefined ? undefined : big(p.s) ?? undefined, f = p.f === undefined ? undefined : big(p.f) ?? undefined, o = p.o === undefined ? undefined : big(p.o) ?? undefined;
    const n = p.n === undefined ? undefined : big(p.n) ?? undefined;
    pending.push({ address: k(p.a), hash: p.h, side: p.d, at: p.t, ...(s !== undefined ? { spent: s } : {}), ...(f !== undefined ? { fee: f } : {}), ...(o !== undefined ? { tokens: o } : {}), ...(n !== undefined ? { nonce: n } : {}) });
  }
  return { book, pending };
}

/** Pending list with `p` added (one entry per hash) / with `hash` removed. */
export const addPending = (l: readonly Pending[], p: Pending): Pending[] => [...l.filter((x) => x.hash !== p.hash), p];
export const dropPending = (l: readonly Pending[], hash: string): Pending[] => l.filter((x) => x.hash !== hash);

// ── what a run costs, before anything is sent ──
export type CostLeg = { side: BookSide; amount: bigint; fee: bigint; gasMax: bigint; gasEst: bigint; /** the chain-enforced minimum this leg receives (pass 2) */ receiveMin?: bigint };
export type RunCost = { wallets: number; spend: bigint; fee: bigint; gasEst: bigint; gasMax: bigint; total: bigint; totalMax: bigint; receiveMin?: bigint; /** the whole run's price impact (bps), when it was quoted */ impactBps?: number; /** one wallet of the run landing first vs last (pool tokens): its amount in, what it gets first and last, and whether last is under half of first */ spread?: { amountIn: bigint; firstOut: bigint; lastOut: bigint; halfOrWorse: boolean } };

/**
 * The run's money as the confirm panel shows it, from the dry-run-ready legs: STRK spent (buys: the whole amount, the
 * bundle fee inside it), the bundle fee alone, the network fee as estimated and at most (each transaction's bounds),
 * and the total STRK leaving the wallets (spend + estimated gas / + the most gas). Sells spend no STRK: their fee is
 * taken from what each sale returns.
 */
export function runCost(legs: readonly CostLeg[]): RunCost {
  let spend = 0n, fee = 0n, gasEst = 0n, gasMax = 0n, receiveMin = 0n, mins = 0;
  for (const l of legs) {
    if (l.receiveMin !== undefined) { receiveMin += l.receiveMin; mins++; }
    if (l.side === "buy") spend += l.amount;
    fee += l.fee;
    gasEst += l.gasEst;
    gasMax += l.gasMax;
  }
  return { wallets: legs.length, spend, fee, gasEst, gasMax, total: spend + gasEst, totalMax: spend + gasMax, ...(legs.length && mins === legs.length ? { receiveMin } : {}) };
}

/** A confirm older than this is refused (quotes and gas move): the run is planned again, nothing is sent. */
export const CONFIRM_MAX_AGE_MS = 60_000;
