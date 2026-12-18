// STARKPad curve pad v4's tiered max wallet (cairo/starkpad_curve/src/curve_pad_v4.cairo `create_with_limits`,
// `max_wallet_status`, `max_wallet_tiers`; design docs/STARKPAD_TIERED_MAX_WALLET.md). Pure, no runtime imports:
// safe for the browser, the server and node:test.
//
// The pad refuses (in the launch transaction, nothing created):
//   MAX_WALLET_TIERS   more than 4 rows
//   MAX_WALLET_BPS     a row under 0.5% (50 bps) or over 100% (10000)
//   MAX_WALLET_FROM    the first row not from 0, or a threshold not strictly above the previous one
//   MAX_TX_BPS         a row's max per buy not 0 and not 0.5%..its max per wallet
// and on every curve buy: MAX_TX_EXCEEDED (one buy / bundle entry delivers more than the tier's max per buy, which
// defaults to its max per wallet), MAX_WALLET_EXCEEDED (the recipient would hold more than the tier's share). Sells:
// never limited.
// Thresholds are market caps in the quote (STRK, 18 decimals), converted from USD once, at launch.

/** curve_pad_v4.cairo MAX_WALLET_TIERS / MIN_WALLET_TIER_BPS / TIER_HOLD_SECS. */
export const MW_MAX_TIERS = 4;
export const MW_MIN_BPS = 50;
export const MW_HOLD_SECS = 120;
/** Every curve token's supply: 1,000,000,000 with 6 decimals. */
const SUPPLY = 1_000_000_000_000_000n;
/** How far ahead a pending tier change counts for a buy being signed now (seconds): the stricter cap is used. */
export const MW_HORIZON_SECS = 90;

/** A row as the pad stores it: from `fromMcap` (raw STRK) up, at most `maxBps` of supply per wallet (10000 = none) and
 *  `maxTxBps` per buy (0 / absent = the same as `maxBps`). */
export interface TierRow { fromMcap: bigint; maxBps: number; maxTxBps?: number }
/** A row as the launch form edits it: from `fromUsd` market cap, at most `pct` % per wallet (100 = no limit), at most
 *  `txPct` % per buy (absent / NaN-free 0 = the same as `pct`). */
export interface TierRowUsd { fromUsd: number; pct: number; txPct?: number }
/** A row's max per buy in bps (0 stored = its max per wallet). */
export const txBpsOf = (r: TierRow): number => (r.maxTxBps ? r.maxTxBps : r.maxBps);

/** The owner's defaults (2026-12-11): 2% up to $10K, 1.5% up to $50K, no limit above. */
export const DEFAULT_TIERS_USD: readonly TierRowUsd[] = [
  { fromUsd: 0, pct: 2 },
  { fromUsd: 10_000, pct: 1.5 },
  { fromUsd: 50_000, pct: 100 },
];

/** Tokens (raw, 6 decimals) a wallet may hold at `bps`; 0n = no limit. */
export const capOfBps = (bps: number): bigint => (bps >= 10_000 ? 0n : (SUPPLY * BigInt(bps)) / 10_000n);
/** The curve's market cap in raw STRK, exactly as the pad computes it. */
export const curveMcapRaw = (virtualQuote: bigint, virtualToken: bigint): bigint => (virtualToken > 0n ? (virtualQuote * SUPPLY) / virtualToken : 0n);

/** The form's rows as the pad's rows: USD thresholds converted at `strkUsd` (rounded to whole STRK). null = no price. */
export function tiersFromUsd(rows: readonly TierRowUsd[], strkUsd: number): TierRow[] | null {
  if (!(strkUsd > 0) || !Number.isFinite(strkUsd)) return null;
  return rows.map((r) => ({
    fromMcap: r.fromUsd > 0 ? BigInt(Math.round(r.fromUsd / strkUsd)) * 10n ** 18n : 0n,
    maxBps: Math.round(r.pct * 100),
    maxTxBps: r.txPct === undefined || r.txPct === 0 ? 0 : Math.round(r.txPct * 100),
  }));
}

/** What the pad would refuse, as a plain sentence (null = fine). Same order as the pad reads the rows. */
export function tierRowsProblem(rows: readonly TierRow[]): string | null {
  if (rows.length > MW_MAX_TIERS) return `Max per wallet: at most ${MW_MAX_TIERS} rows`;
  let prev = 0n;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!Number.isInteger(r.maxBps) || r.maxBps < MW_MIN_BPS || r.maxBps > 10_000) return "Max per wallet: each row from 0.5% to 100%";
    if (i === 0 && r.fromMcap !== 0n) return "Max per wallet: the first row starts at 0";
    if (i > 0 && r.fromMcap <= prev) return "Max per wallet: each market cap must be higher than the row above";
    const tx = r.maxTxBps ?? 0;
    if (!Number.isInteger(tx) || (tx !== 0 && (tx < MW_MIN_BPS || tx > r.maxBps))) return "Max per buy: from 0.5% up to the row's max per wallet";
    prev = r.fromMcap;
  }
  return null;
}

/** The server's check of a launch body's `maxWallet`: [{ fromMcap: raw STRK string, maxBps }]. Empty / absent = off. */
export function checkMaxWalletBody(raw: unknown): { value: TierRow[]; error?: undefined } | { error: string; value?: undefined } {
  if (raw === undefined || raw === null || raw === "") return { value: [] };
  if (!Array.isArray(raw)) return { error: "max per wallet: a list of rows" };
  const rows: TierRow[] = [];
  for (const x of raw) {
    const o = (x ?? {}) as { fromMcap?: unknown; maxBps?: unknown; maxTxBps?: unknown };
    let from: bigint;
    try { from = BigInt(String(o.fromMcap ?? "")); } catch { return { error: "max per wallet: a market cap isn't a number" }; }
    if (from < 0n || from >= 1n << 128n) return { error: "max per wallet: a market cap is out of range" };
    rows.push({ fromMcap: from, maxBps: Number(o.maxBps), maxTxBps: o.maxTxBps === undefined || o.maxTxBps === null ? 0 : Number(o.maxTxBps) });
  }
  const p = tierRowsProblem(rows);
  return p ? { error: p.charAt(0).toLowerCase() + p.slice(1) } : { value: rows };
}

/** `Span<WalletTier>` calldata: length, then (from_mcap low, high, max_bps, max_tx_bps) per row. */
export function tiersCalldata(rows: readonly TierRow[]): string[] {
  const hex = (v: bigint) => "0x" + v.toString(16);
  const mask = (1n << 128n) - 1n;
  return [hex(BigInt(rows.length)), ...rows.flatMap((r) => [hex(r.fromMcap & mask), hex(r.fromMcap >> 128n), hex(BigInt(r.maxBps)), hex(BigInt(r.maxTxBps ?? 0))])];
}

/** The tier a launch starts in: the last row whose threshold is at or below the opening market cap. */
export function startTier(rows: readonly TierRow[], mcap0: bigint): number {
  let t = 0;
  rows.forEach((r, i) => { if (r.fromMcap <= mcap0) t = i; });
  return t;
}

/** `max_wallet_status` decoded. `maxTokens` / `pendingMaxTokens` / `maxTxTokens` / `pendingMaxTxTokens` 0n = no limit;
 *  `tiers` 0 = no rule. */
export interface MaxWalletStatus {
  tiers: number; tier: number; maxBps: number; maxTokens: bigint; mcap: bigint;
  pendingTier: number; pendingAt: number; pendingMaxTokens: bigint; removed: boolean;
  maxTxBps: number; maxTxTokens: bigint; pendingMaxTxTokens: bigint;
}
/** The wire shape (JSON: bigints as strings). */
export interface MaxWalletWire {
  rows: { fromMcap: string; maxBps: number; maxTxBps?: number }[];
  status: {
    tiers: number; tier: number; maxBps: number; maxTokens: string; mcap: string; pendingTier: number; pendingAt: number; pendingMaxTokens: string; removed: boolean;
    maxTxBps: number; maxTxTokens: string; pendingMaxTxTokens: string;
  };
  chainNow: number;
}

const u256 = (lo: string, hi: string) => BigInt(lo) + (BigInt(hi) << 128n);
/** MaxWalletStatus { tiers: u8, tier: u8, max_bps: u16, max_tokens: u256, mcap: u256, pending_tier: u8, pending_at: u64,
 *  pending_max_tokens: u256, removed: bool, max_tx_bps: u16, max_tx_tokens: u256, pending_max_tx_tokens: u256 }:
 *  17 felts. Throws on a short answer (never half-read). */
export const MW_STATUS_FELTS = 17;
export function decodeStatus(f: readonly string[]): MaxWalletStatus {
  if (f.length < MW_STATUS_FELTS) throw new Error("max_wallet_status: short answer");
  return {
    tiers: Number(BigInt(f[0])), tier: Number(BigInt(f[1])), maxBps: Number(BigInt(f[2])), maxTokens: u256(f[3], f[4]), mcap: u256(f[5], f[6]),
    pendingTier: Number(BigInt(f[7])), pendingAt: Number(BigInt(f[8])), pendingMaxTokens: u256(f[9], f[10]), removed: BigInt(f[11]) !== 0n,
    maxTxBps: Number(BigInt(f[12])), maxTxTokens: u256(f[13], f[14]), pendingMaxTxTokens: u256(f[15], f[16]),
  };
}
/** `max_wallet_tiers`: Array<WalletTier> = [len, (low, high, max_bps, max_tx_bps)...]. */
export function decodeTiers(f: readonly string[]): TierRow[] {
  const n = Number(BigInt(f[0] ?? "0x0"));
  if (!Number.isSafeInteger(n) || n > MW_MAX_TIERS || f.length < 1 + 4 * n) throw new Error("max_wallet_tiers: bad answer");
  const out: TierRow[] = [];
  for (let i = 0; i < n; i++) out.push({ fromMcap: u256(f[1 + 4 * i], f[2 + 4 * i]), maxBps: Number(BigInt(f[3 + 4 * i])), maxTxBps: Number(BigInt(f[4 + 4 * i])) });
  return out;
}
export const statusToWire = (s: MaxWalletStatus): MaxWalletWire["status"] => ({
  ...s, maxTokens: String(s.maxTokens), mcap: String(s.mcap), pendingMaxTokens: String(s.pendingMaxTokens), maxTxTokens: String(s.maxTxTokens), pendingMaxTxTokens: String(s.pendingMaxTxTokens),
});
export const statusFromWire = (w: MaxWalletWire["status"]): MaxWalletStatus => ({
  ...w, maxTokens: BigInt(w.maxTokens), mcap: BigInt(w.mcap), pendingMaxTokens: BigInt(w.pendingMaxTokens), maxTxTokens: BigInt(w.maxTxTokens ?? "0"), pendingMaxTxTokens: BigInt(w.pendingMaxTxTokens ?? "0"), maxTxBps: w.maxTxBps ?? 10_000,
});
export const rowsFromWire = (w: MaxWalletWire["rows"]): TierRow[] => w.map((r) => ({ fromMcap: BigInt(r.fromMcap), maxBps: r.maxBps, maxTxBps: r.maxTxBps ?? 0 }));
export const rowsToWire = (rows: readonly TierRow[]): MaxWalletWire["rows"] => rows.map((r) => ({ fromMcap: String(r.fromMcap), maxBps: r.maxBps, maxTxBps: r.maxTxBps ?? 0 }));

/**
 * The cap a buy landing within the next `horizon` seconds must fit: the strictest of the cap now and every tier that
 * may confirm by then. `cap` null = no limit. `changesAt` = when a stricter tier takes over (also when it is already
 * counted; for a middle tier it is "at the latest", see below). `bps` / `txBps` = the percentages of `cap` / `txCap`
 * (10000 = none); `tier` = the row the wallet cap comes from.
 *
 * Audit L1 (docs/audit/CURVE_V4_MAX_WALLET_AUDIT.md): `max_wallet_status` names only the HIGHEST tier whose hold is
 * running. Thresholds strictly increase, so every row between the confirmed tier and that one has its hold running too,
 * started no later, and can confirm at any moment up to `pendingAt` (the pad shows no time for it). With `rows` given,
 * those middle rows always count (the stricter caps win); the pending row counts when it lands within the horizon.
 * Without `rows` only the status is used (the pre-audit behaviour).
 */
export function effectiveCap(s: MaxWalletStatus, now: number, rows: readonly TierRow[] = [], horizon = MW_HORIZON_SECS): {
  cap: bigint | null; txCap: bigint | null; tightening: boolean; changesAt: number | null; bps: number; txBps: number; tier: number;
} {
  if (s.tiers === 0 || s.removed) return { cap: null, txCap: null, tightening: false, changesAt: null, bps: 10_000, txBps: 10_000, tier: s.tier };
  const nz = (v: bigint) => (v === 0n ? null : v);
  // null = no limit, so any number is stricter
  const lt = (a: bigint | null, b: bigint | null) => a !== null && (b === null || a < b);
  let cap = nz(s.maxTokens), tx = nz(s.maxTxTokens), bps = s.maxBps, txBps = s.maxTxBps, tier = s.tier, tightening = false;
  const take = (c: bigint | null, t: bigint | null, cb: number, tb: number, k: number) => {
    if (lt(c, cap)) { cap = c; bps = cb; tier = k; tightening = true; }
    if (lt(t, tx)) { tx = t; txBps = tb; tightening = true; }
  };
  if (s.pendingTier === 0) return { cap, txCap: tx, tightening: false, changesAt: null, bps, txBps, tier };
  for (let k = s.tier + 1; k < s.pendingTier; k++) {
    const r = rows[k];
    if (r) take(nz(capOfBps(r.maxBps)), nz(capOfBps(txBpsOf(r))), r.maxBps, txBpsOf(r), k);
  }
  const next = nz(s.pendingMaxTokens), nextTx = nz(s.pendingMaxTxTokens);
  const pendingStricter = lt(next, cap) || lt(nextTx, tx);
  const pr = rows[s.pendingTier];
  if (pendingStricter && s.pendingAt <= now + horizon) take(next, nextTx, pr ? pr.maxBps : bps, pr ? txBpsOf(pr) : txBps, s.pendingTier);
  return { cap, txCap: tx, tightening, changesAt: tightening || pendingStricter ? s.pendingAt : null, bps, txBps, tier };
}
/** What one buy may deliver now: the smaller of the room under the max wallet and the max per buy (null = no limit). */
export const buyRoom = (cap: bigint | null, txCap: bigint | null, held: bigint): bigint | null => {
  const r = cap === null ? null : cap > held ? cap - held : 0n;
  return r === null ? txCap : txCap === null ? r : r < txCap ? r : txCap;
};

/** What a wallet holding `held` may still buy under `cap` (null = no limit). */
export const roomUnder = (cap: bigint | null, held: bigint): bigint | null => (cap === null ? null : cap > held ? cap - held : 0n);

/** Whether a revert / error text is the pad's max-wallet refusal (the short string, or its felt as hex). */
function asciiHex(s: string): string { let h = ""; for (const ch of s) h += ch.charCodeAt(0).toString(16).padStart(2, "0"); return h; }
const MW_FELT = "0x" + asciiHex("MAX_WALLET_EXCEEDED");
const TX_FELT = "0x" + asciiHex("MAX_TX_EXCEEDED");
export const isMaxWalletRevert = (msg: string | null | undefined): boolean =>
  !!msg && (/MAX_WALLET_EXCEEDED|MAX_TX_EXCEEDED/.test(msg) || msg.toLowerCase().includes(MW_FELT.toLowerCase()) || msg.toLowerCase().includes(TX_FELT.toLowerCase()));
/** The plain sentence shown for that revert (i18n key, English). */
export const MAX_WALLET_REVERT_TEXT = "This buy would take the wallet past the max a wallet can buy from the curve. Buy less, or use Buy the maximum.";
export const MAX_TX_REVERT_TEXT = "This buy is over the token's max per buy. Buy less, or use Buy the maximum.";
/** The plain sentence for a revert text (null = not a max-wallet / max-per-buy revert). */
export const maxWalletRevertText = (msg: string | null | undefined): string | null =>
  !isMaxWalletRevert(msg) ? null : /MAX_TX_EXCEEDED/.test(msg!) || msg!.toLowerCase().includes(TX_FELT.toLowerCase()) ? MAX_TX_REVERT_TEXT : MAX_WALLET_REVERT_TEXT;

/** Compact USD like the rest of the site: $950, $10K, $12.5K, $1.2M. "-" when unknown. */
export function usdShort(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v < 0) return "-";
  if (v >= 1e6) return `$${trim(v / 1e6)}M`;
  if (v >= 1e3) return `$${trim(v / 1e3)}K`;
  return `$${Math.round(v)}`;
}
const trim = (x: number) => (Math.round(x * 10) / 10).toString();
/** "2%", "1.5%", "0.5%". */
export const pctOfBps = (bps: number) => `${(Math.round(bps) / 100).toString()}%`;
/** Raw STRK -> USD at `strkUsd` (null when no price). */
export const usdOfRaw = (raw: bigint, strkUsd: number): number | null => (strkUsd > 0 ? (Number(raw) / 1e18) * strkUsd : null);

/** One line for the review / docs: "2% until $10K, 1.5% until $50K, then no limit". English; USD at `strkUsd`. */
export function tierSummary(rows: readonly TierRow[], strkUsd: number): string {
  if (!rows.length) return "Off";
  const parts: string[] = [];
  rows.forEach((r, i) => {
    const next = rows[i + 1];
    const tx = txBpsOf(r);
    const what = (r.maxBps >= 10_000 ? "no limit" : pctOfBps(r.maxBps)) + (tx < r.maxBps ? ` (${pctOfBps(tx)} per buy)` : "");
    parts.push(next ? `${what} until ${usdShort(usdOfRaw(next.fromMcap, strkUsd))}` : i === 0 ? `${what} until graduation` : `then ${what}`);
  });
  return parts.join(", ");
}

/**
 * The launch's opening buys (dev buy + bundle) against the tier the launch starts in: each recipient's total must fit
 * (the pad checks every buy's recipient, the creator's included). `exempt` = the fee recipient (its platform share is
 * not a buy, and its buys are not checked). null = fine, else the first recipient over the cap.
 */
export function openingBuysProblem(rows: readonly TierRow[], mcap0: bigint, buys: readonly { to: string; tokens: bigint }[], exempt: readonly string[] = []):
  { to: string; tokens: bigint; cap: bigint; perBuy?: boolean } | null {
  if (!rows.length) return null;
  const row = rows[startTier(rows, mcap0)];
  const cap = capOfBps(row.maxBps), txCap = capOfBps(txBpsOf(row));
  if (cap === 0n && txCap === 0n) return null;
  const per = new Map<string, bigint>();
  for (const b of buys) {
    const k = BigInt(b.to).toString(16);
    if (exempt.some((e) => BigInt(e).toString(16) === k)) continue;
    if (txCap !== 0n && b.tokens > txCap) return { to: b.to, tokens: b.tokens, cap: txCap, perBuy: true };
    per.set(k, (per.get(k) ?? 0n) + b.tokens);
  }
  if (cap === 0n) return null;
  for (const b of buys) {
    const k = BigInt(b.to).toString(16);
    const t = per.get(k);
    if (t !== undefined && t > cap) return { to: b.to, tokens: t, cap };
  }
  return null;
}

/** Whole tokens (6 decimals) for display: "20,000,000". */
export const tokens6 = (raw: bigint): string => (raw / 1_000_000n).toLocaleString("en-US");

/**
 * Everything a buy box shows about the rule, from on-chain reads only. `wire` undefined = the launch has no rule (off
 * v4, or a v4 launch made without one); null = the read failed (shown as "-", and the buy is blocked: `known` false).
 * `held` null = the holder's balance is unread. `untilUsd` = where the tier in force ends (null: no higher row, it runs
 * to graduation; NaN-free: null also when there is no USD price, then `untilStrk` is set). `next` = the rows above it.
 */
export interface MaxWalletView {
  /** `cap` = max per wallet (null none); `txCap` = max per buy (null none); `room` = what ONE buy may deliver now */
  active: boolean; known: boolean; cap: bigint | null; txCap: bigint | null; txBps: number; room: bigint | null; held: bigint | null;
  bps: number; tightening: boolean; changesAt: number | null; tier: number; rows: TierRow[];
  untilUsd: number | null; untilStrk: bigint | null;
  next: { bps: number; txBps: number; fromUsd: number | null; toUsd: number | null }[];
}
export function maxWalletView(wire: MaxWalletWire | null | undefined, held: bigint | null, strkUsd: number, nowChain?: number): MaxWalletView {
  const none: MaxWalletView = { active: false, known: true, cap: null, txCap: null, txBps: 10_000, room: null, held, bps: 10_000, tightening: false, changesAt: null, tier: 0, rows: [], untilUsd: null, untilStrk: null, next: [] };
  if (wire === undefined) return none;
  if (wire === null) return { ...none, active: true, known: false };
  const s = statusFromWire(wire.status);
  const rows = rowsFromWire(wire.rows);
  if (s.tiers === 0 || s.removed || (s.maxTokens === 0n && s.maxTxTokens === 0n && s.pendingTier === 0)) return { ...none, rows, tier: s.tier };
  const eff = effectiveCap(s, nowChain ?? wire.chainNow, rows);
  if (eff.cap === null && eff.txCap === null) return { ...none, rows, tier: s.tier };
  // the tier the cap comes from: a stricter middle / pending row when it is counted (audit L1), else the one in force
  const tier = eff.tier;
  const bps = eff.bps;
  const txBps = eff.txBps;
  const untilStrk = rows[tier + 1]?.fromMcap ?? null;
  const next = rows.slice(tier + 1).map((r, i, a) => ({ bps: r.maxBps, txBps: txBpsOf(r), fromUsd: usdOfRaw(r.fromMcap, strkUsd), toUsd: a[i + 1] ? usdOfRaw(a[i + 1].fromMcap, strkUsd) : null }));
  return {
    active: true, known: true, cap: eff.cap, txCap: eff.txCap, txBps, room: held === null ? null : buyRoom(eff.cap, eff.txCap, held), held, bps, tightening: eff.tightening,
    changesAt: eff.changesAt, tier, rows, untilUsd: untilStrk === null ? null : usdOfRaw(untilStrk, strkUsd), untilStrk, next,
  };
}

/** Tokens "Buy the maximum" leaves free under the room (audit L3): anyone can send a wallet a few base units just
 *  before its buy lands (the pad checks the balance after the buy), so it aims 0.2% (at least 1 whole token) under. */
export const roomBuffer = (room: bigint): bigint => { const b = room / 500n; return b > 1_000_000n ? b : 1_000_000n; };

/** The largest STRK input (raw) whose buy gets at most `room` less `roomBuffer(room)` tokens, by bisection over
 *  `tokensFor` (monotone), less 0.5% for the price moving down before it lands. 0n when nothing fits. Shared by the
 *  server and the buy box; the buy is re-planned at confirm against the balance read again then. */
export function strkForRoom(tokensFor: (strk: bigint) => bigint, room0: bigint, hi: bigint): bigint {
  const room = room0 - roomBuffer(room0);
  if (room <= 0n || hi <= 0n) return 0n;
  let lo = 0n;
  let top = hi;
  for (let i = 0; i < 100 && top - lo > 1n; i++) {
    const mid = (lo + top) / 2n;
    let t: bigint;
    try { t = tokensFor(mid); } catch { t = room + 1n; }
    if (t <= room) lo = mid; else top = mid;
  }
  return (lo * 995n) / 1000n;
}

/** The market cap the tier in force ends at (the next row's threshold), raw STRK; null = no higher row. */
export const tierEndsAt = (rows: readonly TierRow[], tier: number): bigint | null => rows[tier + 1]?.fromMcap ?? null;

/** The launch form's problems as i18n keys (the English sentence) + values. */
export const MW_FORM_TEXT = {
  noPrice: "No STRK price right now, so the thresholds can't be set. Try again in a moment.",
  opening: "Max per wallet at launch: a wallet would get {tokens} tokens, the first row allows {cap}. Buy less for it, raise the first row, or turn the limit off.",
  openingTx: "Max per buy at launch: one buy would get {tokens} tokens, the first row allows {cap} per buy. Buy less for it, raise the row's max per buy, or turn the limit off.",
} as const;

/**
 * The launch form's max-wallet state: `rows` = what the launch sends (raw STRK thresholds; empty while off), `error` =
 * the blocking reason as an i18n key + values (null = fine), `start` = what a wallet may hold at the opening price
 * (`tokens` raw, `bps`; null while off or unpriced). `mcap0` = the opening market cap (raw STRK, curveMcapRaw).
 */
export function maxWalletFormOut(on: boolean, rowsUsd: readonly TierRowUsd[], strkUsd: number, mcap0: bigint): {
  rows: { fromMcap: string; maxBps: number; maxTxBps: number }[]; parsed: TierRow[]; error: { key: string; vars?: Record<string, string | number> } | null; start: { tokens: bigint; bps: number; txTokens: bigint; txBps: number } | null;
} {
  if (!on) return { rows: [], parsed: [], error: null, start: null };
  if (rowsUsd.some((r, i) => (i > 0 && (!Number.isFinite(r.fromUsd) || r.fromUsd <= 0)))) return { rows: [], parsed: [], error: { key: "Max per wallet: each market cap must be higher than the row above" }, start: null };
  if (rowsUsd.some((r) => r.txPct !== undefined && !Number.isFinite(r.txPct))) return { rows: [], parsed: [], error: { key: "Max per buy: from 0.5% up to the row's max per wallet" }, start: null };
  if (rowsUsd.some((r) => !Number.isFinite(r.pct))) return { rows: [], parsed: [], error: { key: "Max per wallet: each row from 0.5% to 100%" }, start: null };
  const parsed = tiersFromUsd(rowsUsd.map((r, i) => (i === 0 ? { ...r, fromUsd: 0 } : r)), strkUsd);
  if (!parsed) return { rows: [], parsed: [], error: { key: MW_FORM_TEXT.noPrice }, start: null };
  const p = tierRowsProblem(parsed);
  if (p) return { rows: [], parsed, error: { key: p }, start: null };
  const r0 = parsed[startTier(parsed, mcap0)];
  const bps = r0.maxBps, txBps = txBpsOf(r0);
  return { rows: parsed.map((r) => ({ fromMcap: String(r.fromMcap), maxBps: r.maxBps, maxTxBps: r.maxTxBps ?? 0 })), parsed, error: null, start: { tokens: capOfBps(bps), bps, txTokens: capOfBps(txBps), txBps } };
}
