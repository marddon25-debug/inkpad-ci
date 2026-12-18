// STARKPad v7 anti-snipe buy tax: a pure mirror of StarkPadTokenV7's rate formula and exemption rules
// (cairo/starkpad/src/token_v7.cairo: snipe_rate_bps, snipe_tax_of, _tax_free, _snipe), plus the app's own pure parts
// (launch-form input checks, the conservative quote rate, the net / min-out math of a taxed buy).
// No runtime imports: safe for the browser, the server and `node --experimental-strip-types`.
// Checked against the contract by cairo/starkpad/tests/data/snipe_tax_vectors.txt (snipe_v7_unit::vectors_*), the same
// 1,040 vectors scripts/fixtures/starknet-snipe-tax-vectors.txt holds for scripts/starknet-snipe-tax.test.mjs.
//
// Rules (all fixed at deploy, nothing can change them after):
//   rate(now) = bps * (endsAt - now) / secs, rounded down, for opensAt <= now < endsAt; 0 otherwise.
//   opensAt = when public trading opens (end of the early-buy window, else the launch); endsAt = opensAt + secs.
//   A buy = tokens arriving FROM a hop (Ekubo core, positions, router, AVNU exchange, STARKPad vault) in an address
//   that is not tax-free. net = floor(gross * (10000 - rate) / 10000); tax = gross - net (burned to 0xdead).
//   Tax-free recipients: the whitelist, the swap venues (core, router, AVNU), the locker, the fee wallet, 0xdead, the
//   token, the creator in the launch second only. Positions and the vault take tax-free only from core (an LP
//   withdrawal / fee relay); a router / AVNU payout to them is a buy. Sells and wallet-to-wallet transfers are never
//   taxed. A refund (a hop paying back what the same wallet sent into the pool path earlier in the same transaction)
//   is not taxed.
//   Routers / aggregators check slippage on the GROSS: compare minimums against the buyer's net (taxedBuy below).

export const MAX_SNIPE_BPS = 9000;
export const MAX_SNIPE_SECS = 300;
export const MAX_SNIPE_WHITELIST = 50;
export const DEAD = "0xdead";

/** The token's `snipe_tax()` getter: (bps, secs, opens_at, ends_at); opens/ends 0 until the launch. */
export type SnipeSchedule = { bps: number; secs: number; opensAt: bigint; endsAt: bigint };

/** Everything `is_tax_free` looks at (addresses as hex strings, any case / padding). */
export type SnipeExemptions = {
  whitelist: readonly string[];
  /** The swap venues: Ekubo core, the Ekubo router, the AVNU exchange (`wiring()` + `pass_through()`). */
  swapHops: readonly string[];
  /** The LP / lock relays: Ekubo positions, the STARKPad vault (tax-free only when paid by core). */
  relays: readonly string[];
  /** Ekubo core (`wiring()[0]`). */
  core: string;
  locker: string;
  token: string;
  creator: string;
  /** `snipe_fee_wallet()`: 0 before the launch / when the tax is off. */
  feeWallet: string;
  /** `protection()[0]`: the launch timestamp (0 before the launch). */
  launchedAt: bigint;
};

const norm = (a: string): bigint => BigInt(a);

/** Same as the contract's snipe_rate_bps(bps, secs, opens_at, now). */
export function snipeRateBps(bps: number, secs: number | bigint, opensAt: bigint, now: bigint): number {
  const s = BigInt(secs);
  if (bps === 0 || s === 0n || opensAt === 0n || now < opensAt) return 0;
  const endsAt = opensAt + s;
  if (now >= endsAt) return 0;
  return Number((BigInt(bps) * (endsAt - now)) / s);
}

/** The rate a schedule gives at `now`. */
export const scheduleRate = (s: SnipeSchedule, now: bigint): number => snipeRateBps(s.bps, s.secs, s.opensAt, now);

/** Same as the contract's snipe_tax_of(gross, rate): gross - floor(gross * (10000 - rate) / 10000). */
export function snipeTaxOf(gross: bigint, rateBps: number): bigint {
  if (rateBps === 0) return 0n;
  return gross - (gross * BigInt(10000 - rateBps)) / 10000n;
}

export const snipeNetOf = (gross: bigint, rateBps: number): bigint => gross - snipeTaxOf(gross, rateBps);

/** The smallest gross whose net is at least `net` (exact-out quotes). Infinity-free: rate < 10000 always. */
export function snipeGrossForNet(net: bigint, rateBps: number): bigint {
  if (rateBps === 0 || net === 0n) return net;
  const keep = BigInt(10000 - rateBps);
  let g = (net * 10000n + keep - 1n) / keep;
  while (g > 0n && snipeNetOf(g - 1n, rateBps) >= net) g -= 1n; // never more than one step
  return g;
}

/** Same as the contract's `is_tax_free(account)` at `now` (a router / AVNU payout landing at `account`). */
export function isTaxFree(account: string, ex: SnipeExemptions, now: bigint): boolean {
  const a = norm(account);
  const any = (xs: readonly string[]) => xs.some((x) => norm(x) === a);
  if (any(ex.swapHops) || any(ex.whitelist)) return true;
  if (a === norm(ex.locker) || a === norm(DEAD) || a === norm(ex.token)) return true;
  if (norm(ex.feeWallet) !== 0n && a === norm(ex.feeWallet)) return true;
  return a === norm(ex.creator) && now === ex.launchedAt;
}

const isHop = (a: string, ex: SnipeExemptions): boolean =>
  [...ex.swapHops, ...ex.relays].some((x) => norm(x) === norm(a));

/** Same as the contract's `_snipe` decision: whether a transfer `from` -> `to` at `now` is a taxable buy (before any
 *  refund credit). A buy needs a hop as the sender and a recipient that is neither tax-free nor a relay paid by core. */
export function isTaxedTransfer(from: string, to: string, ex: SnipeExemptions, now: bigint): boolean {
  if (!isHop(from, ex) || isTaxFree(to, ex, now)) return false;
  const relay = ex.relays.some((x) => norm(x) === norm(to));
  return !(relay && norm(from) === norm(ex.core));
}

/** Same as the contract's `snipe_quote(account, gross)` at `now`: what a buy of `gross` landing at `account` nets. */
export function snipeQuote(
  gross: bigint,
  account: string,
  s: SnipeSchedule,
  ex: SnipeExemptions,
  now: bigint,
): { net: bigint; tax: bigint; bps: number } {
  const bps = isTaxFree(account, ex, now) ? 0 : scheduleRate(s, now);
  const tax = snipeTaxOf(gross, bps);
  return { net: gross - tax, tax, bps };
}

/** A buy's split with a refund credit (what the buyer sent into the pool path earlier in the same transaction). */
export function snipeSplit(gross: bigint, rateBps: number, credit: bigint): { refund: bigint; tax: bigint; net: bigint } {
  const refund = credit < gross ? credit : gross;
  const tax = snipeTaxOf(gross - refund, rateBps);
  return { refund, tax, net: gross - tax };
}

/** Constructor checks (the token refuses anything else). Returns null when fine, else the contract's error. */
export function snipeConfigError(bps: number, secs: number, whitelist: readonly string[], creator: string): string | null {
  if (!(bps >= 0 && bps <= MAX_SNIPE_BPS && secs >= 0 && secs <= MAX_SNIPE_SECS)) return "StarkPad: bad snipe tax";
  if ((bps === 0) !== (secs === 0)) return "StarkPad: bad snipe tax";
  if (whitelist.length > MAX_SNIPE_WHITELIST) return "StarkPad: bad snipe whitelist";
  if (bps === 0 && whitelist.length > 0) return "StarkPad: bad snipe whitelist";
  for (const w of whitelist) if (norm(w) === 0n || norm(w) === norm(creator)) return "StarkPad: bad snipe whitelist";
  return null;
}

/** The constructor's trailing calldata (after early_wallet_bps): snipe_bps, snipe_secs, whitelist length, entries. */
export function snipeCalldata(bps: number, secs: number, whitelist: readonly string[]): string[] {
  const hex = (x: bigint | number) => "0x" + BigInt(x).toString(16);
  return [hex(bps), hex(secs), hex(whitelist.length), ...whitelist.map((w) => hex(norm(w)))];
}

/** Parses the shared vector file (one felt per line: count, then 8 per vector). */
export type SnipeVector = { bps: number; secs: bigint; opensAt: bigint; now: bigint; gross: bigint; rate: number; tax: bigint; net: bigint };
export function parseVectors(text: string): SnipeVector[] {
  const f = text.split(/\s+/).filter((x) => x.length > 0).map((x) => BigInt(x));
  const n = Number(f[0]);
  const out: SnipeVector[] = [];
  for (let i = 0; i < n; i++) {
    const r = f.slice(1 + i * 8, 9 + i * 8);
    out.push({ bps: Number(r[0]), secs: r[1], opensAt: r[2], now: r[3], gross: r[4], rate: Number(r[5]), tax: r[6], net: r[7] });
  }
  return out;
}

// ── the app's own parts ────────────────────────────────────────────────────────────────────────────────────────────

/** The launch form's window choices (seconds): off, 1, 2, 3, 5 minutes (MAX_SNIPE_SECS is 5 minutes). */
export const SNIPE_WINDOWS = [0, 60, 120, 180, 300] as const;
/** The tax at the open the form starts from when a window is picked (bps). */
export const SNIPE_DEFAULT_BPS = 2500;

/** What the launch sends: both 0 and an empty list = off. */
export type SnipeInput = { bps: number; secs: number; whitelist: string[] };
export const SNIPE_OFF: SnipeInput = { bps: 0, secs: 0, whitelist: [] };

/** A Starknet address as the contract stores it (0x + 64 hex), "0" for the zero address, "" when not an address. */
export function whitelistAddress(v: string): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if (n === 0n) return "0";
  if (n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

/** The tax-free box: pasted addresses (any separator) checked like the contract does, duplicates removed. */
export function parseSnipeWhitelist(text: string, creator?: string): {
  list: string[]; invalid: string[]; zero: boolean; creator: boolean; dupes: number; over: boolean;
} {
  const items = String(text ?? "").split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  const list: string[] = [];
  const invalid: string[] = [];
  let zero = false, mine = false, dupes = 0;
  let me = 0n;
  try { me = creator ? BigInt(creator) : 0n; } catch { me = 0n; }
  for (const raw of items) {
    const a = whitelistAddress(raw);
    if (!a) { invalid.push(raw); continue; }
    if (a === "0") { zero = true; continue; }
    if (me !== 0n && BigInt(a) === me) { mine = true; continue; }
    if (list.includes(a)) { dupes++; continue; }
    list.push(a);
  }
  return { list, invalid, zero, creator: mine, dupes, over: list.length > MAX_SNIPE_WHITELIST };
}

/**
 * The launch's anti-snipe input (the form's or a raw API body) checked like StarkPadTokenV7's constructor and the v7
 * locker's launch re-check: tax 0-90% at the open, window 0-300 s, both set or both off, at most 50 tax-free
 * addresses, none of them zero or the creator, a list only with the tax on. Duplicates are dropped (the token stores
 * each once). `{ value }` when it holds (off = SNIPE_OFF), else `{ error }` in plain words.
 */
export function checkSnipeInput(raw: unknown, creator: string): { value: SnipeInput; error?: undefined } | { error: string; value?: undefined } {
  if (raw === undefined || raw === null || raw === "") return { value: SNIPE_OFF };
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "anti-snipe tax: { bps, secs, whitelist }" };
  const r = raw as { bps?: unknown; secs?: unknown; whitelist?: unknown };
  const bps = r.bps === undefined || r.bps === null || r.bps === "" ? 0 : Number(r.bps);
  const secs = r.secs === undefined || r.secs === null || r.secs === "" ? 0 : Number(r.secs);
  if (!Number.isInteger(bps) || bps < 0 || bps > MAX_SNIPE_BPS) return { error: `anti-snipe tax: 0-${MAX_SNIPE_BPS / 100}% at the open (whole bps)` };
  if (!Number.isInteger(secs) || secs < 0 || secs > MAX_SNIPE_SECS) return { error: `anti-snipe window: 0-${MAX_SNIPE_SECS} seconds (at most ${MAX_SNIPE_SECS / 60} minutes)` };
  if ((bps === 0) !== (secs === 0)) return { error: "anti-snipe tax: set both the tax and the window, or neither" };
  const wl = r.whitelist === undefined || r.whitelist === null ? [] : r.whitelist;
  if (!Array.isArray(wl)) return { error: "tax-free list: a list of Starknet addresses" };
  if (wl.length > MAX_SNIPE_WHITELIST) return { error: `tax-free list: up to ${MAX_SNIPE_WHITELIST} addresses` };
  if (bps === 0 && wl.length > 0) return { error: "tax-free list: only with the anti-snipe tax on" };
  let me = 0n;
  try { me = BigInt(creator); } catch { /* checked by the caller */ }
  const list: string[] = [];
  for (const x of wl) {
    const a = typeof x === "string" ? whitelistAddress(x) : "";
    if (!a) return { error: `tax-free list: ${String(x).slice(0, 20)} is not a Starknet address` };
    if (a === "0") return { error: "tax-free list: the zero address can't be on it" };
    if (me !== 0n && BigInt(a) === me) return { error: "tax-free list: your own wallet can't be on it (your opening buy is never taxed)" };
    if (!list.includes(a)) list.push(a);
  }
  return { value: { bps, secs, whitelist: list } };
}

/** The highest rate any second in [fromSec, toSec] can charge: 0 before opensAt, the full bps AT opensAt, then only
 *  falling. Not started yet (opensAt 0) with a tax set: the full bps (the window opens at the launch). */
export function snipeMaxRate(s: Pick<SnipeSchedule, "bps" | "secs" | "opensAt">, fromSec: bigint, toSec: bigint): number {
  if (s.bps === 0 || BigInt(s.secs) === 0n) return 0;
  if (s.opensAt === 0n) return s.bps;
  if (toSec < s.opensAt) return 0;
  if (fromSec <= s.opensAt) return s.bps;
  return snipeRateBps(s.bps, s.secs, s.opensAt, fromSec);
}

/** Quotes assume the block clock may run up to this far behind the server's (an earlier second = a higher rate). */
export const SNIPE_QUOTE_SLACK_SEC = 10;
/** ...and that a quote lands within this long (a window about to open counts as open: its rate jumps 0 -> bps). */
export const SNIPE_QUOTE_HORIZON_SEC = 60;
/** The rate a buy quoted at `nowSec` must assume: the highest any block it can land in charges (rates only fall once
 *  the window is open, so never a later, lower rate). */
export const snipeQuoteRate = (s: Pick<SnipeSchedule, "bps" | "secs" | "opensAt">, nowSec: bigint): number =>
  snipeMaxRate(s, nowSec - BigInt(SNIPE_QUOTE_SLACK_SEC), nowSec + BigInt(SNIPE_QUOTE_HORIZON_SEC));

/** The minimum a fill allows after slippage: never 0 for a fill above 0 (the swap planner's minOut). */
export function slippageMin(out: bigint, slippageBps: number): bigint {
  const m = (out * BigInt(10_000 - slippageBps)) / 10_000n;
  return m > 0n || out <= 0n ? m : 1n;
}

/**
 * A taxed buy from the venue's GROSS fill (what the pool path pays out): the net the buyer keeps at `rateBps`, the
 * net minimum after slippage (what the buyer is shown and protected to), and the gross minimum to hand the router /
 * AVNU (they check the gross). The gross minimum is the smallest gross whose net at `rateBps` reaches the net minimum,
 * so at any rate <= rateBps (every later block: rates only fall) the buyer still nets at least `netMin`, and it is
 * never stricter than an untaxed minimum on the same fill (no extra reverts). rate 0 = the untaxed figures.
 */
export function taxedBuy(grossOut: bigint, rateBps: number, slippageBps: number): { gross: bigint; net: bigint; tax: bigint; netMin: bigint; grossMin: bigint } {
  const r = Math.max(0, Math.min(MAX_SNIPE_BPS, Math.floor(rateBps)));
  const net = snipeNetOf(grossOut, r);
  const netMin = slippageMin(net, slippageBps);
  const grossMin = snipeGrossForNet(netMin, r);
  return { gross: grossOut, net, tax: grossOut - net, netMin, grossMin };
}

/** Seconds as "M:SS" (never negative). */
export function fmtSnipeLeft(secs: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(secs) ? secs : 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The rate over the window for a small preview: `steps + 1` points from the open (t = 0, the full bps) to the end
 *  (t = secs, 0), on the contract's own formula. */
export function snipeCurve(bps: number, secs: number, steps = 24): { t: number; bps: number }[] {
  if (!(bps > 0 && secs > 0)) return [];
  const n = Math.max(1, Math.floor(steps));
  const out: { t: number; bps: number }[] = [];
  for (let i = 0; i <= n; i++) {
    const t = Math.round((secs * i) / n);
    out.push({ t, bps: snipeRateBps(bps, secs, 1n, 1n + BigInt(t)) });
  }
  return out;
}

/** Where a schedule is at `nowSec`: before the public open, running, or over / off. */
export function snipePhase(s: SnipeSchedule | null | undefined, nowSec: number): "off" | "pending" | "live" | "over" {
  if (!s || s.bps === 0 || s.secs === 0) return "off";
  if (s.opensAt === 0n) return "pending";
  const now = BigInt(Math.floor(nowSec));
  if (now < s.opensAt) return "pending";
  return now < s.endsAt ? "live" : "over";
}

// ── the launch form ────────────────────────────────────────────────────────────────────────────────────────────────

/** The form's own state: bps at the open, the window (one of SNIPE_WINDOWS; 0 = off) and the pasted tax-free box. */
export type SnipeForm = { bps: number; secs: number; text: string };
export const SNIPE_FORM_DEFAULT: SnipeForm = { bps: SNIPE_DEFAULT_BPS, secs: 0, text: "" };

/** Fills `{name}` placeholders (the i18n dictionaries' shape: the key is the English sentence). */
export const fillSnipe = (key: string, vars?: Record<string, string | number>): string =>
  key.replace(/\{(\w+)\}/g, (m, n: string) => (vars && n in vars ? String(vars[n]) : m));

/** What blocks the tax-free box, as an i18n key + values (null = fine). Duplicates only get a note (dropped). */
export function snipeListProblem(p: ReturnType<typeof parseSnipeWhitelist>): { key: string; vars?: Record<string, string | number> } | null {
  if (p.invalid.length) {
    const shown = p.invalid.slice(0, 3).map((x) => (x.length > 14 ? `${x.slice(0, 12)}…` : x)).join(", ");
    return { key: "Not Starknet addresses: {list}", vars: { list: p.invalid.length > 3 ? `${shown} +${p.invalid.length - 3}` : shown } };
  }
  if (p.zero) return { key: "The zero address can't be on the list" };
  if (p.creator) return { key: "Your own wallet can't be on the list (your opening buy is never taxed)" };
  if (p.over) return { key: "Up to 50 addresses: remove {n}", vars: { n: p.list.length - MAX_SNIPE_WHITELIST } };
  return null;
}

/**
 * The form's anti-snipe state as the launch request sends it: `payload` null = off (window off or 0%) or blocked;
 * `error` = the blocking reason in plain English (empty when fine); `problem` the same as an i18n key; `list` the parsed
 * tax-free box (null while the tax is off: the box isn't shown, nothing of it is sent).
 */
export function snipeFormOut(f: SnipeForm, creator?: string): {
  payload: SnipeInput | null; list: ReturnType<typeof parseSnipeWhitelist> | null;
  problem: { key: string; vars?: Record<string, string | number> } | null; error: string;
} {
  const bps = Math.max(0, Math.min(MAX_SNIPE_BPS, Math.round(Number(f.bps) || 0)));
  const secs = (SNIPE_WINDOWS as readonly number[]).includes(f.secs) ? f.secs : 0;
  if (bps === 0 || secs === 0) return { payload: null, list: null, problem: null, error: "" };
  const list = parseSnipeWhitelist(f.text, creator);
  const problem = snipeListProblem(list);
  return { payload: problem ? null : { bps, secs, whitelist: list.list }, list, problem, error: problem ? fillSnipe(problem.key, problem.vars) : "" };
}
