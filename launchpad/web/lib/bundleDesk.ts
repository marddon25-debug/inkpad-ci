// Pure planning for the bundle trade desk (components/bundle/BundleTradeDesk.tsx): turn a slider
// portion into per-wallet amounts, and a "slow" order into a paced schedule of single-wallet legs.
// No I/O here; the money path is lib/client/arcWalletBundle.ts (sellFromWallet / buyFromWallet).

export type DeskSide = "buy" | "sell";
export interface DeskWallet { tokens: bigint; usdc: bigint }
export interface SlowLeg { at: number; wallet: number; amount: bigint }

/** Per-wallet amounts for `pct` (0-100, fractional ok) of what each wallet holds: tokens for a sell,
 *  spendable USDC (balance minus the gas reserve) for a buy. */
export function portionAmounts(side: DeskSide, wallets: readonly DeskWallet[], pct: number, gasReserve: bigint): bigint[] {
  const bp = BigInt(Math.round(Math.max(0, Math.min(100, pct)) * 100)); // basis points of 100%
  return wallets.map((w) => {
    const base = side === "sell" ? w.tokens : w.usdc > gasReserve ? w.usdc - gasReserve : 0n;
    return (base * bp) / 10_000n;
  });
}

/** Per-wallet amounts drawn from a RANGE instead of one fixed portion, so every wallet trades a different
 *  size. `unit` "pct": a random share in [lo, hi] % of what each wallet holds (tokens to sell, or USDC above
 *  the gas reserve to buy). `unit` "usdc" (buys): a random amount in [lo, hi] USDC (6-dp raw), capped at what
 *  the wallet can spend. `rnd` is injectable for tests. */
export function rangeAmounts(side: DeskSide, wallets: readonly DeskWallet[], unit: "pct" | "usdc", lo: bigint, hi: bigint, gasReserve: bigint, rnd: () => number = Math.random): bigint[] {
  const a = lo < 0n ? 0n : lo, b = hi < a ? a : hi;
  return wallets.map((w) => {
    const spendable = side === "sell" ? w.tokens : w.usdc > gasReserve ? w.usdc - gasReserve : 0n;
    if (spendable <= 0n) return 0n;
    const span = b - a;
    const pick = a + (span > 0n ? (span * BigInt(Math.floor(rnd() * 1_000_000))) / 1_000_000n : 0n);
    if (unit === "pct") {
      const bp = pick > 10_000n ? 10_000n : pick; // lo/hi in basis points of 100%
      return (spendable * bp) / 10_000n;
    }
    return pick > spendable ? spendable : pick;
  });
}

/** Split `total` into `n` chunks that sum to it exactly. With `jitter` (0-1) chunk sizes vary by up
 *  to ±jitter around the equal share, so a paced run doesn't print identical trade sizes. */
export function splitChunks(total: bigint, n: number, jitter = 0, rnd: () => number = Math.random): bigint[] {
  const k = Math.max(1, Math.floor(n));
  if (total <= 0n) return Array.from({ length: k }, () => 0n);
  const w = Array.from({ length: k }, () => 1 + (rnd() * 2 - 1) * Math.max(0, Math.min(0.9, jitter)));
  const sum = w.reduce((a, b) => a + b, 0);
  const SCALE = 1_000_000n;
  const out: bigint[] = [];
  let used = 0n;
  for (let i = 0; i < k - 1; i++) {
    const c = (total * BigInt(Math.round((w[i] / sum) * 1e6))) / SCALE;
    out.push(c); used += c;
  }
  out.push(total - used);
  return out;
}

/** A slow order: every wallet's amount is cut into `steps` chunks, and all chunks are spread across
 *  `durationMs`, one leg at a time. Each round visits the wallets in a fresh order; `randomize`
 *  jitters both chunk sizes (±30%) and timing (within each leg's slot). Sorted by `at` (ms from start). */
export function planSlow(amounts: readonly bigint[], steps: number, durationMs: number, randomize: boolean, rnd: () => number = Math.random): SlowLeg[] {
  const k = Math.max(1, Math.floor(steps));
  const chunks = amounts.map((a) => splitChunks(a, k, randomize ? 0.3 : 0, rnd));
  const live = amounts.map((a, i) => (a > 0n ? i : -1)).filter((i) => i >= 0);
  const order: { wallet: number; amount: bigint }[] = [];
  for (let s = 0; s < k; s++) {
    const round = [...live];
    if (randomize) for (let i = round.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [round[i], round[j]] = [round[j], round[i]]; }
    for (const w of round) if (chunks[w][s] > 0n) order.push({ wallet: w, amount: chunks[w][s] });
  }
  const slot = order.length ? Math.max(0, durationMs) / order.length : 0;
  return order.map((o, i) => ({ ...o, at: Math.round(slot * i + (randomize ? rnd() * slot * 0.8 : 0)) }));
}

// ── Every wallet accounted for (2026-10-28) ─────────────────────────────────────────────────────────────────────
// The user's report "not all wallets bundle": every wallet DID trade on chain, but the tape showed 2 of 5 buys and 3
// of 5 sells. An equal-split bundle gives several wallets the SAME token amount in the SAME transaction, and the tape
// keyed rows by tx + side + amount, so those wallets collapsed into one row. The helpers below key by wallet too,
// say why a wallet sits a run out, and keep a slow run's later legs inside what the wallet still holds.

/** A tape row's identity: one wallet's share of one transaction. Without the trader, equal-sized legs of one
 *  bundle transaction (an even split) are the same key and all but one disappear from the tape. */
export function tapeKey(t: { txHash: string; side: string; trader?: string | null; tokenAmount: number | string }): string {
  return `${t.txHash.toLowerCase()}:${t.side}:${String(t.trader ?? "").toLowerCase()}:${t.tokenAmount}`;
}

/** Drop exact repeats of a wallet's share (same tx, side, wallet and amount), keeping the first. */
export function dedupeTape<T extends { txHash: string; side: string; trader?: string | null; tokenAmount: number | string }>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  return rows.filter((r) => { const k = tapeKey(r); if (seen.has(k)) return false; seen.add(k); return true; });
}

/** Transactions that carry trades from more than one wallet on the same side: a one-tx bundle, split per wallet. */
export function multiWalletTxs(rows: readonly { txHash?: string; tx?: string; side: string; trader?: string | null }[]): Set<string> {
  const by = new Map<string, Set<string>>();
  for (const r of rows) {
    const h = String(r.txHash ?? r.tx ?? "").toLowerCase();
    if (!h || !r.trader) continue;
    const k = `${h}:${r.side}`;
    const s = by.get(k) ?? new Set<string>();
    s.add(String(r.trader).toLowerCase());
    by.set(k, s);
  }
  const out = new Set<string>();
  for (const [k, s] of by) if (s.size > 1) out.add(k.slice(0, k.lastIndexOf(":")));
  return out;
}

/** Why a wallet trades nothing in this run, in plain words (null = it trades). */
export function skipReason(side: DeskSide, w: DeskWallet & { unread?: boolean }, amount: bigint, gasReserve: bigint, symbol: string): string | null {
  if (amount > 0n) return null;
  if (w.unread) return "balance couldn't be read - refresh and retry";
  if (side === "sell") return w.tokens > 0n ? "size rounds to 0" : `holds no $${symbol}`;
  if (w.usdc <= gasReserve) return `only gas money (keeps ${(Number(gasReserve) / 1e6).toFixed(2)} USDC) - use Fund`;
  return "amount rounds to 0";
}

/** A slow leg sized when the run started, clamped to what the wallet holds NOW (earlier legs burned gas from the same
 *  USDC; something else may have moved its tokens). 0 = nothing left to trade. */
export function clampLeg(side: DeskSide, planned: bigint, now: DeskWallet, gasReserve: bigint): bigint {
  const cap = side === "sell" ? now.tokens : now.usdc > gasReserve ? now.usdc - gasReserve : 0n;
  return planned < cap ? planned : cap;
}

export type LegTally = { landed: number; failed: number; skipped: number; working: number };
/** One run's per-wallet outcome, counted. */
export function tallyLegs(states: readonly { phase: string }[]): LegTally {
  const t: LegTally = { landed: 0, failed: 0, skipped: 0, working: 0 };
  for (const s of states) {
    if (s.phase === "done") t.landed++;
    else if (s.phase === "failed") t.failed++;
    else if (s.phase === "skipped") t.skipped++;
    else t.working++;
  }
  return t;
}

/** A node refusing for capacity (never looked at the transaction), so the SAME signed bytes can be sent again. */
export function isCapacityRefusal(msg: string): boolean {
  // "Request exceeds defined limit" is rpc.mainnet.arc.io's quota refusal (2026-11-02: a 200-wallet bulk buy failed every
  // leg it hit, because this wording fell through as a definite rejection instead of a resend).
  return /429|rate.?limit|too many|capacity|exceed(s|ed)?\b.*\b(quota|limit)|limit exceeded|request limit|over.*limit|credits|fetch|network|timeout|timed out|abort|ECONN|503|502|bad gateway|unavailable/i.test(msg)
    && !/nonce|insufficient|underpriced|exceeds the balance|gas limit|revert|invalid/i.test(msg);
}

/** A send refused for capacity, so the SAME signed bytes can go again: isCapacityRefusal plus ElysPad's relay wording
 *  ("The Elysium relay is busy. Try again in a minute." / "Too many transactions from this connection in the last
 *  minute." / "Elysium relay unavailable right now. Nothing was sent; try again shortly."). Never a definite refusal
 *  (nonce gap, no funds, revert). */
export function isRetryableSend(msg: string): boolean {
  if (/nonce|insufficient|not enough|revert|underpriced|wrong chain|gas limit out of range|base fee/i.test(msg)) return false;
  return isCapacityRefusal(msg) || /\bbusy\b|try again/i.test(msg);
}

// ── 300 wallets (2026-10-29) ─────────────────────────────────────────────────────────────────────────────────────
/** Which rows of a long list to mount: those in view plus `over` on each side; spacers hold the rest of the height.
 *  Lists up to `from` rows mount everything (small bundles behave exactly as before). */
export function windowRows(n: number, scrollTop: number, viewH: number, rowH: number, over = 8, from = 60): { from: number; to: number; top: number; bottom: number } {
  if (n <= from) return { from: 0, to: n, top: 0, bottom: 0 };
  const a = Math.max(0, Math.min(n, Math.floor(scrollTop / rowH) - over));
  const b = Math.min(n, Math.max(a, Math.ceil((scrollTop + viewH) / rowH) + over));
  return { from: a, to: b, top: a * rowH, bottom: (n - b) * rowH };
}

/** "1-50" / "10–20" / "5:9" → the 0-based [start, end) slice of the rows shown, clamped; null when it isn't a range. */
export function parseRowRange(text: string, n: number): [number, number] | null {
  const m = text.match(/^\s*(\d+)\s*[-–:]\s*(\d+)\s*$/);
  if (!m || n <= 0) return null;
  const a = Math.max(1, Math.min(+m[1], +m[2])), b = Math.min(n, Math.max(+m[1], +m[2]));
  return a > b ? null : [a - 1, b];
}

/** Shift-click: the keys between the anchor and the clicked row (inclusive, in display order), or just the clicked one. */
export function shiftSpan(order: readonly string[], anchor: string | null, at: string): string[] {
  const i = order.indexOf(at), j = anchor ? order.indexOf(anchor) : -1;
  if (i < 0) return [];
  if (j < 0) return [at];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/** How a run's landed wallets went out: distinct transactions and the block spread (first to last block, inclusive).
 *  "5 wallets · 5 txs · 1 block" = every wallet its own sender, all in the same block. */
export function landedSpread(legs: readonly { phase: string; hash?: string; block?: number }[]): { wallets: number; txs: number; blocks: number } {
  const done = legs.filter((l) => l.phase === "done" && l.hash);
  const blocks = done.map((l) => l.block).filter((b): b is number => typeof b === "number");
  return {
    wallets: done.length,
    txs: new Set(done.map((l) => l.hash!.toLowerCase())).size,
    blocks: blocks.length ? Math.max(...blocks) - Math.min(...blocks) + 1 : 0,
  };
}

/** The referrer's share of a bundle fee: REFERRAL_FEE_SHARE_PCT (20%) of it when there is a referrer, else nothing.
 *  platform + referral === fee, always (the referrer is paid out of the platform's fee, never on top). */
export const BUNDLE_REFERRAL_PCT = 20;
export function referralSplit(fee: bigint, hasReferrer: boolean): { platform: bigint; referral: bigint } {
  if (fee <= 0n) return { platform: 0n, referral: 0n };
  const referral = hasReferrer ? (fee * BigInt(BUNDLE_REFERRAL_PCT)) / 100n : 0n;
  return { platform: fee - referral, referral };
}

/** Fund amounts per wallet (6-dp USDC), owner 2026-10-29 "equal, custom or random":
 *  equal - the same amount each; random - a fresh draw in [min, max] each; custom - one amount per line in the order the
 *  wallets are listed, or "0xaddress,amount" lines matched by address (a wallet with no line gets 0 = not funded). */
export type FundMode = "equal" | "random" | "custom";
const usdc6 = (s: string): bigint => { const n = Number(String(s).trim()); return Number.isFinite(n) && n > 0 ? BigInt(Math.round(n * 1e6)) : 0n; };
export function fundAmounts(mode: FundMode, wallets: readonly { address: string }[], o: { each?: string; min?: string; max?: string; custom?: string }, rnd: () => number = Math.random): bigint[] {
  if (mode === "equal") { const e = usdc6(o.each ?? ""); return wallets.map(() => e); }
  if (mode === "random") {
    const a = usdc6(o.min ?? ""), b0 = usdc6(o.max ?? ""), b = b0 < a ? a : b0;
    return wallets.map(() => a + ((b - a) * BigInt(Math.floor(rnd() * 1_000_000))) / 1_000_000n);
  }
  // A plain amount on line N funds wallet N (its ROW, not its count among plain lines: an address line in between used
  // to shift every later wallet, and the last one got 0). "1,000" reads as 1000 like the tools' lists (audit r5-ops-4).
  const lines = String(o.custom ?? "").split(/\r?\n/).map((l) => l.trim());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const num = (t: string) => usdc6(/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t) ? t.replace(/,/g, "") : t);
  const byAddr = new Map<string, bigint>();
  const plain = new Map<number, bigint>();
  lines.forEach((l, row) => {
    const m = l.match(/^(0x[0-9a-fA-F]{40})[\s,;:]+(\d{1,3}(?:,\d{3})+(?:\.\d+)?|[\d.]+)$/);
    if (m) byAddr.set(m[1].toLowerCase(), num(m[2]));
    else if (l) plain.set(row, num(l));
  });
  return wallets.map((w, i) => byAddr.get(w.address.toLowerCase()) ?? plain.get(i) ?? 0n);
}

// ── PER-WALLET TRADE LEDGER (average cost) ──────────────────────────────────────────────────────────────────────
// owner 2026-10-29: "tx link, and pnl for each of the trades". From the indexer's trade list (one row per wallet per
// trade): buys add to a wallet's cost basis; a sell realizes proceeds − average cost × tokens sold. USD numbers (the
// indexer's quote is USDC).
export type LedgerTrade = { time: number; side: string; baseAmount: number; tokenAmount: number; trader: string; txHash: string };
export type LedgerRow = LedgerTrade & { price: number; realized: number | null; realizedPct: number | null };
export type WalletPnl = { held: number; cost: number; avgEntry: number; realized: number; bought: number; sold: number; trades: number };
export function walletLedger(trades: readonly LedgerTrade[], wallets?: ReadonlySet<string>): { rows: LedgerRow[]; byWallet: Map<string, WalletPnl> } {
  const by = new Map<string, WalletPnl>();
  const rows: LedgerRow[] = [];
  const asc = trades.map((t, i) => ({ t, i })).sort((a, b) => a.t.time - b.t.time || a.i - b.i);
  for (const { t } of asc) {
    const w = String(t.trader).toLowerCase();
    if (wallets && !wallets.has(w)) continue;
    const usd = Number(t.baseAmount) || 0, tok = Number(t.tokenAmount) || 0;
    const p = by.get(w) ?? { held: 0, cost: 0, avgEntry: 0, realized: 0, bought: 0, sold: 0, trades: 0 };
    let realized: number | null = null, realizedPct: number | null = null;
    if (t.side === "buy") { p.cost += usd; p.held += tok; p.bought += usd; }
    else {
      const out = Math.min(tok, p.held);
      const basis = p.held > 0 ? (p.cost * out) / p.held : 0;
      // tokens sold beyond what the ledger saw bought (bought before the window, or received): no known cost - P&L unknown
      realized = out > 0 ? usd * (out / tok) - basis : null;
      realizedPct = realized !== null && basis > 0 ? (realized / basis) * 100 : null;
      if (realized !== null) p.realized += realized;
      p.cost -= basis; p.held -= out; p.sold += usd;
      if (p.held <= 1e-9) { p.held = 0; p.cost = 0; }
    }
    p.trades++;
    p.avgEntry = p.held > 0 ? p.cost / p.held : 0;
    by.set(w, p);
    rows.push({ ...t, price: tok > 0 ? usd / tok : 0, realized, realizedPct });
  }
  return { rows: rows.reverse(), byWallet: by }; // newest first
}

/** CSV of ledger rows (newest first), for the trade history export. */
export function ledgerCsv(rows: readonly LedgerRow[], symbol: string): string {
  const head = ["time_utc", "wallet", "side", `amount_${symbol}`, "usdc", "price_usdc", "realized_pnl_usdc", "realized_pnl_pct", "tx"];
  const n = (x: number | null, d = 6) => (x === null || !Number.isFinite(x) ? "" : x.toFixed(d));
  return [head.join(","), ...rows.map((r) => [new Date(r.time * 1000).toISOString(), r.trader, r.side, n(r.tokenAmount, 4), n(r.baseAmount), n(r.price, 12), n(r.realized), n(r.realizedPct, 2), r.txHash].join(","))].join("\n");
}

// ── SELL BY AMOUNT, HOLDINGS FILTER, RUN SUMMARY (owner 2026-11-09) ─────────────────────────────────────────────────
// "even can sell from each wallet, and do holdings by amount in range, or hype in ranges ... make sure it tells how much
// spent in hype and dollars and fees". Every amount stays a bigint in base units: an 18-decimal balance through a JS
// number comes back HIGH about half the time, and a "sell all" sized from it reverts (clamp to the held amount in bigint).

/** Prices as bigints: quote base units per WHOLE token, times PRICE_SCALE. Without the scale a memecoin at 1e-9 USDC per
 *  token is 0.001 USDC base units and rounds to 0. */
export const PRICE_SCALE = 10n ** 18n;

/** A float price (quote coins per whole token) as quote base units per whole token × PRICE_SCALE, from its 15
 *  significant digits. 0n when unknown (≤ 0, NaN, ∞). */
export function scalePrice(quotePerToken: number, quoteDecimals: number): bigint {
  if (!Number.isFinite(quotePerToken) || !(quotePerToken > 0)) return 0n;
  const [m, e] = quotePerToken.toExponential(14).split("e");
  const digits = BigInt(m.replace(".", "")); // 15 significant digits
  const exp = Number(e) - 14 + quoteDecimals + 18;
  return exp >= 0 ? digits * 10n ** BigInt(exp) : digits / 10n ** BigInt(-exp);
}

/** What `tokens` (base units) are worth at `priceX` (scalePrice), in quote base units, rounded down. 0n with no price. */
export function tokenValue(tokens: bigint, priceX: bigint, tokenDecimals = 18): bigint {
  return priceX > 0n && tokens > 0n ? (tokens * priceX) / (10n ** BigInt(tokenDecimals) * PRICE_SCALE) : 0n;
}

/** A typed amount as base units, exactly (never through a JS number): "1,500.25", "2.5k", "3M", "1b". Digits past
 *  `decimals` are dropped (rounded down). null when blank or not a plain positive number. */
export function parseAmount(text: string, decimals: number): bigint | null {
  const s = String(text ?? "").trim().replace(/[,_\s]/g, "").toLowerCase();
  const m = s.match(/^(\d*)(?:\.(\d*))?([kmb])?$/);
  if (!m || (!m[1] && !m[2])) return null;
  const shift = Math.max(0, decimals) + (m[3] === "k" ? 3 : m[3] === "m" ? 6 : m[3] === "b" ? 9 : 0);
  return BigInt(`${m[1] || "0"}${(m[2] ?? "").padEnd(shift, "0").slice(0, shift)}`);
}

/** One draw in [a, b] (b ≥ a), the same 1e-6 grain as rangeAmounts. */
const drawIn = (a: bigint, b: bigint, rnd: () => number) => a + (b > a ? ((b - a) * BigInt(Math.floor(rnd() * 1_000_000))) / 1_000_000n : 0n);

/** Sells sized by a TOKEN range: each holding wallet sells a random [lo, hi] token base units, never more than it holds.
 *  A wallet holding less than `lo` sells everything it holds (it still trades; the desk says so). `rnd` injectable. */
export function tokenRangeAmounts(wallets: readonly DeskWallet[], lo: bigint, hi: bigint, rnd: () => number = Math.random): bigint[] {
  const a = lo < 0n ? 0n : lo, b = hi < a ? a : hi;
  return wallets.map((w) => {
    if (w.tokens <= 0n) return 0n;
    const pick = drawIn(a, b, rnd);
    return pick > w.tokens ? w.tokens : pick;
  });
}

/** Sells sized by VALUE in the quote coin ("HYPE range"): each holding wallet sells the tokens worth a random [lo, hi]
 *  quote base units at `priceX` (scalePrice), never more than it holds (a wallet worth less than `lo` sells all it
 *  holds). Unknown price (0n): every amount is 0 (nothing can be sized). `rnd` injectable. */
export function valueRangeAmounts(wallets: readonly DeskWallet[], lo: bigint, hi: bigint, priceX: bigint, tokenDecimals = 18, rnd: () => number = Math.random): bigint[] {
  if (priceX <= 0n) return wallets.map(() => 0n);
  const a = lo < 0n ? 0n : lo, b = hi < a ? a : hi;
  const one = 10n ** BigInt(tokenDecimals) * PRICE_SCALE;
  return wallets.map((w) => {
    if (w.tokens <= 0n) return 0n;
    const t = (drawIn(a, b, rnd) * one) / priceX;
    return t > w.tokens ? w.tokens : t;
  });
}

/** The desk's "Holdings" wallet target: which wallets hold within [lo, hi] (a null bound is open), counted in token base
 *  units or in quote base units at `priceX`. By value with no price, none match (the desk says the price is unknown). */
export function holdingsMatch(wallets: readonly { tokens: bigint }[], unit: "tokens" | "value", lo: bigint | null, hi: bigint | null, priceX = 0n, tokenDecimals = 18): boolean[] {
  if (unit === "value" && priceX <= 0n) return wallets.map(() => false);
  return wallets.map((w) => {
    const v = unit === "tokens" ? w.tokens : tokenValue(w.tokens, priceX, tokenDecimals);
    return (lo === null || v >= lo) && (hi === null || v <= hi);
  });
}

/** A results row as the run summary reads it: its phase, what the adapter MEASURED from the receipts (`cost`, 18-dp wei
 *  of the gas coin; lib/bundle/adapter.ts LegCost), and for a paced run what its landed chunks traded so far (`traded`,
 *  in the run's own unit: quote base units for a buy, token base units for a sell). */
export type MoneyLeg = { address: string; phase: string; cost?: { quote: bigint; fee: bigint; gas: bigint }; traded?: bigint };
export type RunMoney = {
  /** wallets whose landed trades are counted */
  wallets: number;
  /** 18-dp wei: a buy's spend INCLUDING the bundle fee / a sell's proceeds BEFORE it */
  quote: bigint;
  fee: bigint;
  /** measured gas only (legs that carry `cost`) */
  gas: bigint;
  /** counted wallets whose numbers came from receipts / from the order (about) / neither (landed, amount unknown) */
  measured: number;
  estimated: number;
  unknown: number;
  /** sells: the tokens the counted wallets sold (token base units) */
  tokens: bigint;
};
const toWei18 = (v: bigint, dec: number) => (dec <= 18 ? v * 10n ** BigInt(18 - dec) : v / 10n ** BigInt(dec - 18));

/** One run's money, from LANDED trades only (owner rule: nothing counts as traded before its success receipt; a "sent"
 *  leg is in flight and counts nothing). Per wallet:
 *   - a done leg with `cost` (Elysium measures it from the receipts): exact, gas included;
 *   - otherwise what it traded: `traded` (a slow run's landed chunks, in any phase) or, on a done leg, its planned amount
 *     (`planned`, keyed by lowercase address). A buy spent that much quote (fee included); a sell sold those tokens,
 *     worth `priceX` each before the fee. The fee is `feeBps` of it. These are "about": no price impact, no gas.
 *  Planned quote amounts are `quoteDecimals` base units; every amount returned is 18-dp wei. */
export function runMoney(legs: readonly MoneyLeg[], o: { side: DeskSide; planned?: ReadonlyMap<string, bigint>; quoteDecimals: number; feeBps: number; priceX?: bigint; tokenDecimals?: number }): RunMoney {
  const r: RunMoney = { wallets: 0, quote: 0n, fee: 0n, gas: 0n, measured: 0, estimated: 0, unknown: 0, tokens: 0n };
  for (const l of legs) {
    const done = l.phase === "done";
    const moved = l.traded !== undefined && l.traded > 0n;
    const amt = moved ? l.traded! : done ? o.planned?.get(l.address.toLowerCase()) : undefined;
    if (done && l.cost) {
      r.wallets++; r.measured++;
      r.quote += l.cost.quote; r.fee += l.cost.fee; r.gas += l.cost.gas;
      if (o.side === "sell" && amt) r.tokens += amt;
      continue;
    }
    if (!done && !moved) continue; // queued, in flight, failed or skipped with nothing landed
    r.wallets++;
    if (!amt || amt <= 0n) { r.unknown++; continue; }
    if (o.side === "sell") r.tokens += amt;
    const q = o.side === "buy" ? toWei18(amt, o.quoteDecimals) : o.priceX && o.priceX > 0n ? toWei18(tokenValue(amt, o.priceX, o.tokenDecimals ?? 18), o.quoteDecimals) : null;
    if (q === null) { r.unknown++; continue; }
    r.estimated++;
    r.quote += q;
    r.fee += (q * BigInt(Math.max(0, Math.round(o.feeBps)))) / 10_000n;
  }
  return r;
}
