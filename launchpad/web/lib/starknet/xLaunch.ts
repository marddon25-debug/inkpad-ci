// STARKPad "launch from X", step 1 (docs/STARKPAD_LAUNCH_FROM_X_PLAN.md sections 3, 4A-0 and 5): the strict command
// parser, the query-string prefill reader, the "% of supply" to STRK conversion on the exact curve maths, and the X
// compose / share link builders. Pure and client-safe: no network, no keys, no X API. Behind NEXT_PUBLIC_STARKPAD_X_LAUNCH
// (off by default). Nothing here signs, sends or submits: a parsed command only ever PREFILLS the Simple (curve) form,
// and the form's own Review step stays the only path to the wallet.
//
// Grammar (case-insensitive command and keywords, everything else strict):
//   tweet  := [mentions] "/launch" WS [name WS] ticker [WS buy] [WS option]*
//   name   := 1-32 chars of letters, digits, spaces and . - _ ' ! ?  (no URLs, no HTML); defaults to the ticker
//   ticker := "$" [A-Za-z0-9]{1,11}   (exactly one token starting with "$")
//   buy    := N "%"  (0 < N <= 25, up to 2 decimals)  |  N "STRK" / N WS "STRK"  (0 < N, up to 6 decimals)
//   option := "fair" | "snipe:off|light|strong" | "maxbuy:off|1|0.5"   ("tax:" is a Pro-form option: refused)
// Anything else is refused, never guessed. Query params (?name=&ticker=&buy=) take the same values; any bad value means
// no prefill at all.
import { NAME_MAX, TICKER_MAX, nameError, tickerError } from "./launchRules";
import { protectedLookalike } from "./tokenSearch";
import { CURVE, MAX_OPENING_PCT, TOTAL_SUPPLY, buyExactInBreakdown, initialCurve, type CurveState, type Fees } from "./curvePad";
import { fmtBps, unitsToInput } from "../format";

/** The flag. Off (unset or anything but "1"): nothing of this renders, reads the URL or changes what the form sends. */
export const X_LAUNCH_ON = process.env.NEXT_PUBLIC_STARKPAD_X_LAUNCH === "1";

/** STARKPad's X account (the plan's account; the mention a tweet command must lead with). */
export const X_HANDLE = "STARKPad_STRK";
/** A tweet's length; longer input is refused before it is read. */
export const X_TEXT_MAX = 280;
/** The longest query string the prefill reads (a share link is far shorter). */
export const X_QUERY_MAX = 512;
/** The opening-buy cap as basis points (the curve form's MAX_OPENING_PCT, 25%). */
export const X_PCT_MAX_BPS = MAX_OPENING_PCT * 100;
/** 1 micro-STRK in wei: the "% of supply" conversion lands on whole micro-STRK (6 decimals), rounded DOWN. */
export const MICRO_STRK = 10n ** 12n;
const WEI = 10n ** 18n;

export const X_NOTICE = "Prefilled from a link. Check every field before you launch.";
/** Pro (direct pool) form only: a "% of supply" first buy has no exact conversion there (it depends on the live pair
 *  price and the pool fee, read after the page opens), so it is left empty and the notice says so. */
export const X_NOTE_PCT_DIRECT = (pct: string) => `The first buy (${pct} of supply) was left empty: on this form its size depends on the live price. Type it yourself.`;

/** Which launch form a command is checked for: the Simple (curve) form's 25% STRK cap is exact here; the Pro (direct
 *  pool) form checks its own cap with the live price after the page opens. */
export type XMode = "curve" | "direct";

export const X_COPY = {
  format: "I could not read that. Format: /launch NAME $TICKER 5% (or 100 STRK). Example: /launch Dog Coin $DOG 5%.",
  tooLong: "That is longer than a post (280 characters).",
  chars: "Use plain letters, numbers and spaces only (no emoji, no special characters).",
  mention: `Start with @${X_HANDLE} and then /launch.`,
  multi: "Use one /launch command per post.",
  noTicker: "The ticker needs a $ in front, for example $DOG.",
  twoTickers: "Use one $TICKER only.",
  ticker: "Ticker: up to 11 letters or numbers after the $, nothing else.",
  name: "Name: up to 32 letters, numbers or spaces (no links, no special characters).",
  reserved: (t: string) => `$${t} and look-alikes are reserved. Pick a different name and ticker.`,
  unit: "Say the unit of the first buy: 5% or 10 STRK.",
  twoBuys: "Use one first buy only.",
  pct: "First buy: more than 0% and at most 25% of supply, up to 2 decimals.",
  strk: "First buy: a STRK amount above 0 with up to 6 decimals.",
  strkCap: "That first buy gets more than 25% of supply. Use a smaller amount.",
  fairBuy: "A fair launch has no first buy. Drop one of them.",
  tax: "Tax is a Pro-form option; launch from X makes a Simple (curve) launch.",
  option: "Unknown option. Options: fair, snipe:off|light|strong, maxbuy:off|1|0.5.",
  dupOption: "Each option once only.",
} as const;

export type XBuy = { unit: "pct"; bps: number } | { unit: "strk"; raw: bigint };
export type XSnipe = "off" | "soft" | "hard";
export type XMaxBuy = "off" | "one" | "half";
export interface XLaunch {
  name: string;
  /** Upper-case, without the "$". */
  ticker: string;
  buy: XBuy | null;
  style: "standard" | "fair";
  /** Only when written in the command (null = the form's default). The prefill does not apply these yet. */
  snipe: XSnipe | null;
  maxBuy: XMaxBuy | null;
}
export type XResult = { ok: true; value: XLaunch } | { ok: false; error: string };

/** The curve a buy is measured on: the form's virtual quote and fees (defaults: the Pump preset, the pad's fees, v1). */
export interface XCurve { vq?: bigint; protocolBps?: number; creatorBps?: number; supplyBps?: number }
function curveOf(p: XCurve = {}): { c0: CurveState; fees: Fees } {
  return {
    c0: initialCurve(p.vq ?? BigInt(CURVE.defaultVirtualQuote), p.supplyBps ?? 0),
    fees: { protocolBps: p.protocolBps ?? CURVE.protocolFeeBps, creatorBps: p.creatorBps ?? CURVE.creatorFeeBps, premiumBps: 0 },
  };
}

// Printable ASCII plus ordinary whitespace; anything else (emoji, zero-width, fullwidth, homoglyphs) refuses the input.
const ASCII_TEXT = /^[\x20-\x7e\t\r\n]*$/;
const NAME_CHARS = /^[A-Za-z0-9 .\-_'!?]+$/;
// a domain-looking word ("doge.io", "www.x.com") in a name is a link
const DOMAIN = /[A-Za-z0-9-]\.[A-Za-z]{2,}/;
const MENTION = /^@[A-Za-z0-9_]{1,15}$/;

/** A launch name (already single-spaced): the launcher's own `nameError`, plus the stricter X set (no links, no HTML). */
export function xNameError(name: string): string {
  if (!name || name.length > NAME_MAX || name !== name.trim() || / {2}/.test(name)) return X_COPY.name;
  if (nameError(name) || !NAME_CHARS.test(name) || !/[A-Za-z0-9]/.test(name) || DOMAIN.test(name)) return X_COPY.name;
  return "";
}

/** A ticker without the "$": the launcher's own `tickerError` (1-11 letters or digits). */
export function xTickerError(t: string): string {
  return !t || t.length > TICKER_MAX || tickerError(t) ? X_COPY.ticker : "";
}

const PCT_RE = /^(0|[1-9]\d?)(?:\.(\d{1,2}))?$/;
const STRK_RE = /^(0|[1-9]\d{0,8})(?:\.(\d{1,6}))?$/;

/** "5" -> 500 bps, "2.5" -> 250 (the number before "%"); null when it is not a plain number with up to 2 decimals. */
function pctBps(s: string): number | null {
  const m = PCT_RE.exec(s);
  if (!m) return null;
  return Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
}
/** "10.5" -> wei, exact; null when it is not a plain number with up to 6 decimals. */
function strkWei(s: string): bigint | null {
  const m = STRK_RE.exec(s);
  if (!m) return null;
  return BigInt(m[1]) * WEI + BigInt((m[2] ?? "").padEnd(6, "0")) * MICRO_STRK;
}

/** One buy value as written: "5%", "10 STRK", "10STRK" (any case). Refusals name the reason. */
export function parseBuy(s: string): { ok: true; value: XBuy } | { ok: false; error: string } {
  const t = String(s ?? "");
  if (t.length > 24) return { ok: false, error: X_COPY.format };
  let m = /^([0-9.]+)%$/.exec(t);
  if (m) {
    const bps = pctBps(m[1]);
    return bps !== null && bps > 0 && bps <= X_PCT_MAX_BPS ? { ok: true, value: { unit: "pct", bps } } : { ok: false, error: X_COPY.pct };
  }
  m = /^([0-9.]+) ?STRK$/i.exec(t);
  if (m) {
    const raw = strkWei(m[1]);
    return raw !== null && raw > 0n ? { ok: true, value: { unit: "strk", raw } } : { ok: false, error: X_COPY.strk };
  }
  if (/^[0-9.,-]+$/.test(t)) return { ok: false, error: X_COPY.unit };
  return { ok: false, error: X_COPY.format };
}

/** Tokens (raw, 6 decimals) a first buy of `raw` wei gets on a fresh curve: the form's own exact maths. */
export function tokensFor(raw: bigint, curve?: XCurve): bigint {
  const { c0, fees } = curveOf(curve);
  return buyExactInBreakdown(c0, raw, fees).tokens;
}

/** A STRK first buy the curve form would accept: some tokens, not the whole curve, at most 25% of supply (the same test
 *  as the form's "Use max": floor of tokens x 10,000 / supply, in bps, <= 2,500). */
export function strkBuyFits(raw: bigint, curve?: XCurve): boolean {
  if (raw <= 0n) return false;
  const { c0 } = curveOf(curve);
  const tokens = tokensFor(raw, curve);
  return tokens > 0n && tokens < c0.realTokenReserves && (tokens * 10_000n) / TOTAL_SUPPLY <= BigInt(X_PCT_MAX_BPS);
}

/**
 * "N% of supply" as STRK: the LARGEST whole micro-STRK amount whose first buy gets at most `bps` of the supply on this
 * curve (bisection on BigInt, no floats). So the prefilled buy never asks for more than the command said, and one more
 * micro-STRK would. 0 when the share is out of range.
 */
export function pctToStrkRaw(bps: number, curve?: XCurve): bigint {
  if (!Number.isInteger(bps) || bps <= 0 || bps > X_PCT_MAX_BPS) return 0n;
  const target = (TOTAL_SUPPLY * BigInt(bps)) / 10_000n;
  const at = (u: bigint) => tokensFor(u * MICRO_STRK, curve);
  let lo = 0n, hi = 10n ** 14n; // 100,000,000 STRK in micro-STRK
  if (at(hi) <= target) return 0n; // a curve this deep is not one the form offers
  while (hi - lo > 1n) {
    const mid = (lo + hi) / 2n;
    if (at(mid) <= target) lo = mid; else hi = mid;
  }
  return lo * MICRO_STRK;
}

/** Exact decimal STRK for the form's input (no float, no exponent, trailing zeros dropped). */
export function strkText(raw: bigint): string {
  return raw > 0n ? unitsToInput(raw, 18, 30) : "";
}

/** The buy as the command writes it: "5%" / "2.5%" / "10 STRK". */
export function buyText(b: XBuy | null): string {
  if (!b) return "";
  return b.unit === "pct" ? fmtBps(b.bps) : `${strkText(b.raw)} STRK`;
}

/** The first buy as the form's STRK input ("" = none), or null when it does not fit this curve (then: no prefill). */
export function buyToStrk(b: XBuy | null, curve?: XCurve): string | null {
  if (!b) return "";
  const raw = b.unit === "pct" ? pctToStrkRaw(b.bps, curve) : b.raw;
  return raw > 0n && strkBuyFits(raw, curve) ? strkText(raw) : null;
}

function checked(nameWords: string[], tickerTok: string, buy: XBuy | null, style: XLaunch["style"], snipe: XSnipe | null, maxBuy: XMaxBuy | null, curve?: XCurve, mode: XMode = "curve"): XResult {
  if (!tickerTok.startsWith("$")) return { ok: false, error: X_COPY.noTicker };
  const ticker = tickerTok.slice(1);
  if (xTickerError(ticker)) return { ok: false, error: X_COPY.ticker };
  const T = ticker.toUpperCase();
  const name = nameWords.length ? nameWords.join(" ") : T;
  const ne = xNameError(name);
  if (ne) return { ok: false, error: ne };
  // the server's own refusal (lib/server/starknet/curve.ts: protectedLookalike(symbol, name)), said before the form
  const look = protectedLookalike(T, name);
  if (look) return { ok: false, error: X_COPY.reserved(look) };
  if (buy && style === "fair") return { ok: false, error: X_COPY.fairBuy };
  if (mode === "curve" && buy?.unit === "strk" && !strkBuyFits(buy.raw, curve)) return { ok: false, error: X_COPY.strkCap };
  return { ok: true, value: { name, ticker: T, buy, style, snipe, maxBuy } };
}

/**
 * A command as posted (or pasted). `requireMention`: the text must lead with @STARKPad_STRK (a tweet to the account);
 * without it, a bare "/launch ..." is read too, but any mention present must still be ours and come first.
 */
export function parseLaunchCommand(text: unknown, opts: { requireMention?: boolean; curve?: XCurve; mode?: XMode } = {}): XResult {
  if (typeof text !== "string") return { ok: false, error: X_COPY.format };
  if (text.length > X_TEXT_MAX) return { ok: false, error: X_COPY.tooLong };
  if (!ASCII_TEXT.test(text)) return { ok: false, error: X_COPY.chars };
  const toks = text.trim().split(/\s+/).filter(Boolean);
  const cmdAt = toks.map((t, i) => (t.toLowerCase() === "/launch" ? i : -1)).filter((i) => i >= 0);
  if (cmdAt.length === 0) return { ok: false, error: X_COPY.format };
  if (cmdAt.length > 1) return { ok: false, error: X_COPY.multi };
  const before = toks.slice(0, cmdAt[0]);
  if (before.some((t) => !MENTION.test(t))) return { ok: false, error: X_COPY.format };
  if (before.length ? before[0].toLowerCase() !== `@${X_HANDLE.toLowerCase()}` : opts.requireMention) return { ok: false, error: X_COPY.mention };

  const rest = toks.slice(cmdAt[0] + 1);
  const dollars = rest.map((t, i) => (t.startsWith("$") ? i : -1)).filter((i) => i >= 0);
  if (dollars.length === 0) return { ok: false, error: X_COPY.noTicker };
  if (dollars.length > 1) return { ok: false, error: X_COPY.twoTickers };
  const ti = dollars[0];
  const nameWords = rest.slice(0, ti);
  const after = rest.slice(ti + 1);

  let buy: XBuy | null = null;
  let style: XLaunch["style"] = "standard";
  let snipe: XSnipe | null = null, maxBuy: XMaxBuy | null = null;
  const seen = new Set<string>();
  for (let i = 0; i < after.length; i++) {
    const tok = after[i];
    const low = tok.toLowerCase();
    // option words
    const opt = /^(fair|snipe|maxbuy|tax)(?::(.*))?$/.exec(low);
    if (opt) {
      const key = opt[1];
      if (key === "tax") return { ok: false, error: X_COPY.tax };
      if (seen.has(key)) return { ok: false, error: X_COPY.dupOption };
      seen.add(key);
      const v = opt[2];
      if (key === "fair" && v === undefined) { style = "fair"; continue; }
      if (key === "snipe" && v !== undefined && ({ off: "off", light: "soft", strong: "hard" } as Record<string, XSnipe>)[v]) { snipe = ({ off: "off", light: "soft", strong: "hard" } as Record<string, XSnipe>)[v]; continue; }
      if (key === "maxbuy" && v !== undefined && ({ off: "off", "1": "one", "0.5": "half" } as Record<string, XMaxBuy>)[v]) { maxBuy = ({ off: "off", "1": "one", "0.5": "half" } as Record<string, XMaxBuy>)[v]; continue; }
      return { ok: false, error: X_COPY.option };
    }
    // a buy: "5%", "10STRK", or "10" followed by "STRK"
    let written = tok;
    if (/^[0-9.,-]+$/.test(tok) && after[i + 1]?.toLowerCase() === "strk") { written = `${tok} STRK`; i++; }
    const b = parseBuy(written);
    if (!b.ok) return { ok: false, error: b.error };
    if (buy) return { ok: false, error: X_COPY.twoBuys };
    buy = b.value;
  }
  return checked(nameWords, rest[ti], buy, style, snipe, maxBuy, opts.curve, opts.mode);
}

/**
 * The prefill link's query (?name=&ticker=&buy=), read strictly. Unknown keys are ignored; a repeated key, an
 * over-long query or ANY bad value gives null (no prefill at all, never a partial guess). No ticker: null.
 */
export function parseLaunchQuery(search: unknown, curve?: XCurve, mode: XMode = "curve"): XLaunch | null {
  if (typeof search !== "string" || search.length > X_QUERY_MAX) return null;
  let q: URLSearchParams;
  try { q = new URLSearchParams(search); } catch { return null; }
  for (const k of ["name", "ticker", "buy"]) if (q.getAll(k).length > 1) return null;
  const tk = q.get("ticker"), nm = q.get("name"), by = q.get("buy");
  if (tk === null) return null;
  for (const v of [tk, nm, by]) if (v !== null && !ASCII_TEXT.test(v)) return null;
  if (/\s/.test(tk)) return null;
  const tickerTok = tk.startsWith("$") ? tk : `$${tk}`;
  let nameWords: string[] = [];
  if (nm !== null) {
    if (nm !== nm.trim() || /[\t\r\n]| {2}/.test(nm)) return null;
    if (!nm) return null;
    nameWords = nm.split(" ");
  }
  let buy: XBuy | null = null;
  if (by !== null) {
    const b = parseBuy(by);
    if (!b.ok) return null;
    buy = b.value;
  }
  const r = checked(nameWords, tickerTok, buy, "standard", null, null, curve, mode);
  return r.ok ? r.value : null;
}

/** What the curve form gets from the link: name, ticker and the first buy as STRK ("" = none); null = no prefill. */
export function prefillFromSearch(search: unknown, curve?: XCurve): { name: string; symbol: string; devBuy: string } | null {
  const v = parseLaunchQuery(search, curve);
  if (!v) return null;
  const devBuy = buyToStrk(v.buy, curve);
  if (devBuy === null) return null;
  return { name: v.name, symbol: v.ticker, devBuy };
}

/**
 * What the Pro (direct pool) form gets from the link. Its first buy is typed in the pair token (STRK when the page
 * opens): "N STRK" fills it as written (the form's own cap check, on the live price, then judges it); "N% of supply" is
 * NOT converted (no exact conversion on that form) and comes back as `note` for the notice. Null = no prefill.
 */
export function directPrefillFromSearch(search: unknown): { name: string; symbol: string; devBuy: string; note: string } | null {
  const v = parseLaunchQuery(search, undefined, "direct");
  if (!v) return null;
  if (v.buy?.unit === "pct") return { name: v.name, symbol: v.ticker, devBuy: "", note: X_NOTE_PCT_DIRECT(buyText(v.buy)) };
  return { name: v.name, symbol: v.ticker, devBuy: v.buy ? strkText(v.buy.raw) : "", note: "" };
}

/** The command text for a post, from fields that pass the parser (else null): "@STARKPad_STRK /launch Dog Coin $DOG 5%". */
export function buildCommand(p: { name: string; ticker: string; buy?: XBuy | null }, curve?: XCurve, mode: XMode = "curve"): string | null {
  const T = String(p.ticker ?? "").replace(/^\$/, "").toUpperCase();
  const name = String(p.name ?? "").trim();
  const text = [`@${X_HANDLE}`, "/launch", ...(name && name !== T ? [name] : []), `$${T}`, ...(p.buy ? [buyText(p.buy)] : [])].join(" ");
  return parseLaunchCommand(text, { requireMention: true, curve, mode }).ok ? text : null;
}

/** X's compose box with the command pre-written (web intent: no API, no key). NOT browser-tested in this pass. */
export function xComposeUrl(command: string): string {
  return `https://x.com/intent/tweet?text=${encodeURIComponent(command)}`;
}

/** The share link to the prefilled form: this page (http/https only), its query replaced by name/ticker/buy, and the
 *  #launch-curve hash (Simple form) or #launch (Pro form, the Launch tab). Null when the fields do not parse or the
 *  page URL is not http(s). */
export function xShareLink(pageUrl: string, v: { name: string; ticker: string; buy?: XBuy | null }, curve?: XCurve, mode: XMode = "curve"): string | null {
  let u: URL;
  try { u = new URL(pageUrl); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const T = String(v.ticker ?? "").replace(/^\$/, "").toUpperCase();
  const name = String(v.name ?? "").trim();
  if (!buildCommand({ name, ticker: T, buy: v.buy ?? null }, curve, mode)) return null;
  const q = new URLSearchParams();
  if (name) q.set("name", name);
  q.set("ticker", T);
  if (v.buy) q.set("buy", buyText(v.buy));
  u.search = q.toString();
  u.hash = mode === "direct" ? "launch" : "launch-curve";
  return u.toString();
}
