// Find any Starknet coin from the terminal's search box (2026-12-07): board rows first, then every Starknet token
// AVNU lists, then a pasted contract checked on chain. Client-safe and pure (tested in scripts/starknet-token-search.test.mjs).
//
// Scam rules, pinned by the tests:
//  - a contract address is the only thing that names a token; a ticker never picks one by itself
//    (Enter opens the top result only when no other result shares its ticker and it is verified or listed);
//  - every result shows the full address and whether it is verified (AVNU's Verified tag / a core token),
//    on STARKPad, listed by another Starknet launchpad, or none of those ("Unverified");
//  - an unverified token whose ticker reads like a verified one ("ETH", "ЕТН", "STRK0") is flagged as a look-alike.
// (no imports: node's test runner loads this file directly)
/** A canonical Starknet address (0x + 64 lowercase hex, nonzero, below 2^251), or "" (same rule as lib/starknet/encode.ts snAddress). */
function snAddress(v: unknown): string {
  const s = String(v ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  const n = BigInt(s);
  if (n === 0n || n >= 1n << 251n) return "";
  return "0x" + n.toString(16).padStart(64, "0");
}

export type Trust = "verified" | "starkpad" | "listed" | "unverified";
export interface SearchHit {
  address: string; symbol: string; name: string; logo: string; trust: Trust;
  /** USD; null = unknown ("-") */
  priceUsd: number | null; liqUsd: number | null; mcapUsd: number | null;
  group: "board" | "all";
  /** unverified, with the ticker of a verified token */
  lookalike: boolean;
}
/** The board row fields search reads (lib/starknet/boardRows.ts BoardRow). */
export interface BoardLike { token: string; symbol: string; name: string; logo?: string; source: string; priceUsd: number | null; liqUsd: number | null; mcapUsd: number | null; official?: boolean }
/** A token from GET /api/starknet/route?starknet=1&q= (lib/server/starknet/router.ts RToken). */
export interface ListLike { address: string; symbol: string; name: string; logo?: string; priceUsd?: number; bridgeable?: boolean; verified?: boolean }

/** A pasted / typed contract address in any felt form -> canonical 0x + 64 lowercase hex, else "".
 *  Accepts 0x or 0X, upper or lower case, with or without leading zeros, surrounding spaces or quotes;
 *  bare hex (no 0x) only at 50+ digits so tickers like "BEEF" or "DEAD" stay text. */
export function parseFelt(q: string): string {
  // (chat apps: curly quotes, zero-width characters, an address wrapped over lines / split by spaces - audit 2026-12-07 #9)
  let s = String(q ?? "").replace(/[\u200B-\u200D\u2060\uFEFF\s]+/g, "").replace(/^["'`\u201C\u201D\u2018\u2019]+|["'`\u201C\u201D\u2018\u2019]+$/g, "");
  if (/^0x/i.test(s)) s = s.slice(2);
  else if (!/^[0-9a-fA-F]{50,66}$/.test(s)) return "";
  if (!/^[0-9a-fA-F]{1,80}$/.test(s)) return "";
  s = s.replace(/^0+/, "");
  if (!s || s.length > 64) return "";
  return snAddress("0x" + s.toLowerCase());
}
/** A typed felt short enough to be the start of an address ("0x4718"): the board is searched by it too. */
export const partialFelt = (q: string) => { const f = parseFelt(q); return !!f && f.replace(/^0x0*/, "").length < 20; };

/** The text a search compares: lowercase, no "$", no spaces. */
export const normQuery = (q: string) => String(q ?? "").trim().toLowerCase().replace(/^\$/, "").replace(/\s+/g, " ");

// Look-alike folding: letters of other scripts that render as Latin (Cyrillic, Greek, Armenian, Cherokee, Lisu, Latin
// small capitals), full-width / math forms (NFKC), and digits read as letters (0 o, 1 i, 3 e, 4 a, 5 s, 8 b; l = i).
// Unknown letters are KEPT, never stripped ("ꓢTRK" must not shrink to "trk"). Audit 2026-12-07 M3.
const FOLD: Record<string, string> = {
  "а": "a", "в": "b", "е": "e", "к": "k", "м": "m", "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "і": "i", "ј": "j", "ѕ": "s", "ԁ": "d",
  "һ": "h", "ԛ": "q", "ԝ": "w", "ӏ": "i", "ѵ": "v", "ү": "y",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t", "υ": "u", "χ": "x",
  // Greek capitals before lower-casing (Η reads H, its small η reads n)
  "Α": "a", "Β": "b", "Ε": "e", "Ζ": "z", "Η": "h", "Ι": "i", "Κ": "k", "Μ": "m", "Ν": "n", "Ο": "o", "Ρ": "p", "Τ": "t", "Υ": "y", "Χ": "x",
  "օ": "o", "ս": "u", "հ": "h", "ց": "g", "ո": "n",
  "\u13AA": "a", "\u13F4": "b", "\u13DF": "c", "\u13A0": "d", "\u13AC": "e", "\u13C0": "g", "\u13BB": "h", "\u13A5": "i", "\u13AB": "j", "\u13E6": "k",
  "\u13DE": "i", "\u13B7": "m", "\u13E2": "p", "\u13A1": "r", "\u13DA": "s", "\u13A2": "t", "\u13D9": "v", "\u13B3": "w", "\u13C3": "z",
  "\uA4EE": "a", "\uA4D0": "b", "\uA4DA": "c", "\uA4D3": "d", "\uA4F0": "e", "\uA4DD": "f", "\uA4D6": "g", "\uA4E7": "h", "\uA4F2": "i", "\uA4D9": "j",
  "\uA4D7": "k", "\uA4E1": "i", "\uA4DF": "m", "\uA4E0": "n", "\uA4F3": "o", "\uA4D1": "p", "\uA4E3": "r", "\uA4E2": "s", "\uA4D4": "t", "\uA4F4": "u",
  "\uA4E6": "v", "\uA4EA": "w", "\uA4EB": "x", "\uA4EC": "y", "\uA4DC": "z",
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ɢ": "g", "ʜ": "h", "ɪ": "i", "ᴊ": "j", "ᴋ": "k", "ʟ": "i", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r",
  "ꜱ": "s", "ᴛ": "t", "ᴜ": "u", "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
  "ң": "h", "ҥ": "h", "ӈ": "h", "ӊ": "h", "қ": "k", "ҝ": "k", "ҟ": "k", "ӄ": "k", "ҳ": "x", "ӽ": "x", "ӿ": "x", "ҫ": "c", "ӌ": "y", "ұ": "y", "ӑ": "a", "ӗ": "e",
  "ɛ": "e", "ħ": "h", "ı": "i", "ȷ": "j", "ꞵ": "b", "ɑ": "a", "ɡ": "g", "ʋ": "v", "ɩ": "i", "ꮪ": "s", "ꭼ": "e",
  // stroked / hooked Latin, Canadian syllabics, Coptic (audit 2026-12-07 B2: these don't decompose under NFD)
  "Đ": "d", "đ": "d", "Ɗ": "d", "ɗ": "d", "Ŧ": "t", "ŧ": "t", "Ø": "o", "ø": "o", "ᑭ": "p", "Ⲥ": "c", "ⲥ": "c", "Տ": "s",
  "l": "i", "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "8": "b",
};
/** A ticker reduced to what it LOOKS like (for the look-alike flag; never for matching). */
export function tickerShape(sym: string): string {
  // NFD + marks dropped: accented look-alikes (ÜSDC, ЁТН, STRĶ) read as their base letters; the upper-case fallback
  // reaches Cherokee small letters (U+AB70-ABBF fold to the capitals above). Audit 2026-12-07 #5.
  return [...String(sym ?? "").normalize("NFKC").normalize("NFD").replace(/\p{M}/gu, "").replace(/^\$/, "")].map((c) => FOLD[c] ?? FOLD[c.toUpperCase()] ?? FOLD[c.toLowerCase()] ?? c.toLowerCase()).join("").replace(/[^\p{L}\p{N}]/gu, "").replace(/\d+$/, "");
}
/** Both readings of a ticker: as written, and without trailing digits ("STARKPAD1" is "starkpadi" folded, "starkpad" bare). */
export const tickerShapes = (sym: string): string[] => [tickerShape(sym), tickerShape(String(sym ?? "").replace(/\d+$/, ""))];

const score = (sym: string, name: string, address: string, s: string, hex: string): number => {
  const y = sym.toLowerCase().replace(/^\$/, "");
  if (y === s) return 0;
  if (y.startsWith(s)) return 1;
  if (y.includes(s)) return 2;
  if (name.toLowerCase().includes(s)) return 3;
  if (hex && address.toLowerCase().replace(/^0x0*/, "0x").includes(hex)) return 4;
  return 9;
};
const hexPart = (s: string) => (s.startsWith("0x") && s.length > 5 ? s.replace(/^0x0*/, "0x") : "");
const trustOf = (r: BoardLike): Trust => (r.official || r.source === "featured" ? "verified" : r.source === "starkpad" ? "starkpad" : "listed");

/** Board rows matching the query, best match first (ties keep the board's order). */
export function boardHits(rows: readonly BoardLike[], q: string, max = 8): SearchHit[] {
  const s = normQuery(q);
  if (!s) return [];
  const hex = hexPart(s);
  return hideImpersonators(rows).map((r, i) => ({ r, i, k: score(r.symbol, r.name, r.token, s, hex) }))
    .filter((x) => x.k < 9).sort((a, b) => a.k - b.k || a.i - b.i).slice(0, max)
    .map(({ r }) => ({ address: snAddress(r.token) || r.token, symbol: r.symbol, name: r.name, logo: r.logo ?? "", trust: trustOf(r), priceUsd: r.priceUsd, liqUsd: r.liqUsd, mcapUsd: r.mcapUsd, group: "board" as const, lookalike: false }));
}

/** Board hits, then the full list's hits not already shown, then the look-alike flags. One exception, against
 *  look-alikes: a VERIFIED token whose ticker is exactly the query leads, ahead of board rows with that ticker
 *  (typing "usdc" shows the real USDC first, not two board tokens that call themselves $USDC). */
export function mergeHits(board: readonly SearchHit[], list: readonly ListLike[], max = 20, q = ""): SearchHit[] {
  const seen = new Set(board.map((h) => h.address));
  const verifiedAddr = new Set(list.filter((t) => t.bridgeable || t.verified).map((t) => snAddress(t.address)));
  const out: SearchHit[] = board.map((h) => (verifiedAddr.has(h.address) ? { ...h, trust: "verified" as const } : { ...h }));
  for (const t of list) {
    const a = snAddress(t.address);
    if (!a || seen.has(a)) continue;
    seen.add(a);
    out.push({ address: a, symbol: String(t.symbol ?? ""), name: String(t.name ?? ""), logo: t.logo ?? "", trust: t.bridgeable || t.verified ? "verified" : "unverified", priceUsd: t.priceUsd && t.priceUsd > 0 ? t.priceUsd : null, liqUsd: null, mcapUsd: null, group: "all", lookalike: false });
    if (out.length >= max + board.length) break;
  }
  const s = normQuery(q);
  const lead = (h: SearchHit) => !!s && h.trust === "verified" && h.symbol.toLowerCase().replace(/^\$/, "") === s;
  // (a STARKPerps / $STARKPAD look-alike from the full list is never a result: hideImpersonators)
  return flagLookalikes(hideImpersonators([...out.filter(lead), ...out.filter((h) => !lead(h))], (h) => ({ token: h.address, symbol: h.symbol, name: h.name })));
}

/** The tickers of the core Starknet tokens + $STARKPAD: look-alikes of these are flagged even when the real one isn't in the results. */
export const PROTECTED_TICKERS = ["STRK", "ETH", "USDC", "USDT", "WBTC", "STARKPAD", "LORDS", "EKUBO", "WSTETH", "DAI"];

export function flagLookalikes(hits: readonly SearchHit[]): SearchHit[] {
  const real = new Set([...PROTECTED_TICKERS.map(tickerShape), ...hits.filter((h) => h.trust === "verified").map((h) => tickerShape(h.symbol))]);
  return hits.map((h) => ({ ...h, lookalike: h.trust !== "verified" && tickerShapes(h.symbol).some((x) => real.has(x)) }));
}

/** The protected ticker (PROTECTED_TICKERS) that one of these texts reads as, or "": a launch named or tickered like
 *  $STARKPAD / USDC / ETH... ("5TARKPAD", "U5DC", "ЕТН", "STARK PAD") is refused, and a board row like that is flagged. */
export function protectedLookalike(...texts: unknown[]): string {
  for (const t of texts) {
    const shapes = tickerShapes(String(t ?? ""));
    const hit = PROTECTED_TICKERS.find((p) => shapes.includes(tickerShape(p)));
    if (hit) return hit;
  }
  return "";
}

/** A board row that reads like a protected ticker but isn't the official / featured token: the ticker it imitates, or "".
 *  (also the STARKPerps / STARKPAD families below: "STARKPerp", "STRKPerps", "Stark Perps", "STARKPad_STRK") */
export function boardRowLookalike(r: { symbol: string; name?: string; official?: boolean; source?: string }): string {
  return r.official || r.source === "featured" ? "" : protectedLookalike(r.symbol, r.name ?? "") || impersonatedFamily(r.symbol, r.name ?? "");
}

// ── Only the real STARKPerps and $STARKPAD (owner 2026-12-12: "only leave the big starkperps, no need to show the
// duplicates or rank them"). Every other token whose ticker or name reads like one of them is never LISTED (New,
// Trending, market grid, phone board, search, trending bar); its own /terminal/<address> page still opens, with the
// Look-alike pill. Kept here (import-free) so boardRows / marketGrid / both searches share ONE rule.
/** The official tokens of each family (featuredTokens.ts PINNED_FEATURED: $STARKPAD, STARKPerps). */
export const OFFICIAL_FAMILY: Readonly<Record<string, string>> = {
  STARKPAD: "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779",
  STARKPERPS: "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd",
};
// Read on the folded shape (tickerShape: case, spaces, punctuation, other scripts, digits-as-letters ignored).
// A ticker that CONTAINS the root ("STARKPad_STRK", "STRKPERPS2"); a name that IS the root, give or take a plural and a
// filler word ("Stark Perps", "STARKPerps Token", "The STARKPad") - a name merely mentioning it ("STARKPAD CAT") is kept.
const FAMILY_ROOT: Record<string, RegExp> = { STARKPERPS: /st[a]?rkperp/, STARKPAD: /st[a]?rkpad/ };
const FAMILY_NAME: Record<string, RegExp> = {
  STARKPERPS: /^(the|rea[li]|officia[li])?st[a]?rkperps?(token|coin|officia[li]|finance|protoco[li]|app|fun|io|xyz|network|exchange|dex|v|onstarknet)?$/,
  STARKPAD: /^(the|rea[li]|officia[li])?st[a]?rkpads?(token|coin|officia[li]|finance|protoco[li]|app|fun|io|xyz|network|exchange|dex|v|onstarknet)?$/,
};
/** The family ("STARKPERPS" / "STARKPAD") a ticker or name reads as, or "". Says nothing about the address. */
export function impersonatedFamily(symbol: unknown, name: unknown = ""): string {
  const sym = tickerShapes(String(symbol ?? ""));
  const nm = tickerShapes(String(name ?? ""));
  for (const f of Object.keys(FAMILY_ROOT)) {
    if (sym.some((s) => FAMILY_ROOT[f].test(s)) || nm.some((s) => FAMILY_NAME[f].test(s))) return f;
  }
  return "";
}
const feltKey = (a: unknown) => { try { return BigInt(String(a ?? "")).toString(16); } catch { return ""; } };
/** A token that reads like STARKPerps / $STARKPAD and is not the official contract. */
export function isImpersonator(r: { token: string; symbol: string; name?: string }): boolean {
  const f = impersonatedFamily(r.symbol, r.name ?? "");
  if (!f) return false;
  const k = feltKey(r.token);
  return !k || !Object.values(OFFICIAL_FAMILY).some((o) => feltKey(o) === k);
}
/** The list without the look-alikes (order kept). `of` reads an item's address / ticker / name; null = not a Starknet
 *  token, kept as is. The officials always stay. */
export function hideImpersonators<T>(items: readonly T[], of: (i: T) => { token: string; symbol: string; name?: string } | null = (i) => i as unknown as { token: string; symbol: string; name?: string }): T[] {
  return items.filter((i) => { const r = of(i); return !r || !isImpersonator(r); });
}

export type EnterAction =
  | { kind: "open"; address: string }
  /** a contract address: checked on chain before the page opens */
  | { kind: "check"; address: string }
  /** the top result can't be picked by its ticker: the user has to choose a row */
  | { kind: "choose"; reason: string }
  | { kind: "none" };

/** What Enter does. `active` = the row picked with the arrow keys (-1: none); `hitsFor` = the query those hits answer
 *  (results still loading for an older query never open). */
export function enterAction(q: string, hits: readonly SearchHit[], active: number, hitsFor: string): EnterAction {
  const felt = parseFelt(q);
  if (felt) return { kind: "check", address: felt };
  if (normQuery(hitsFor) !== normQuery(q) || !normQuery(q)) return { kind: "none" };
  if (active >= 0 && active < hits.length) return { kind: "open", address: hits[active].address };
  const top = hits[0];
  if (!top) return { kind: "none" };
  const shape = tickerShape(top.symbol);
  const twins = hits.filter((h) => h.address !== top.address && (h.symbol.toLowerCase() === top.symbol.toLowerCase() || tickerShape(h.symbol) === shape));
  if (twins.length) return { kind: "choose", reason: `${twins.length + 1} tokens use the ticker $${top.symbol}. Pick one by its address.` };
  if (top.trust === "unverified" || top.lookalike) return { kind: "choose", reason: `$${top.symbol} is not verified or listed. Check its address, then pick it.` };
  return { kind: "open", address: top.address };
}

/** A short-lived answer cache (the same query typed again, back-spacing) with a size bound. */
export function makeCache<V>(ttlMs: number, max = 100) {
  const m = new Map<string, { at: number; v: V }>();
  return {
    get(k: string, now = Date.now()): V | undefined {
      const e = m.get(k);
      if (!e) return undefined;
      if (now - e.at > ttlMs) { m.delete(k); return undefined; }
      return e.v;
    },
    set(k: string, v: V, now = Date.now()) {
      m.delete(k);
      m.set(k, { at: now, v });
      if (m.size > max) m.delete(m.keys().next().value!);
    },
  };
}

// ── The on-chain ERC-20 check (the route app/api/starknet/token-check; reads injected so it is testable) ──

export interface Erc20 { address: string; symbol: string; name: string; decimals: number }
export type CheckResult = { ok: true; token: Erc20 } | { ok: false; reason: "not-token" | "not-deployed" | "unreachable"; error: string };
/** Starknet RPC error codes that ARE the chain's answer "no such entry point / it reverted". */
export const NOT_TOKEN_CODES = [21, 40, 41];
/** CONTRACT_NOT_FOUND: nothing deployed there YET as far as the node's latest block goes (a launch seconds old, still
 *  pre-confirmed, answers this). Never cached long, never shown as "not a token". Audit 2026-12-07 #7. */
export const NOT_DEPLOYED_CODE = 20;
export const NOT_DEPLOYED_MSG = "No contract is deployed at this address yet. A token launched seconds ago can take a few seconds to appear: try again shortly, and check the address.";
export const NOT_TOKEN_MSG = "That address is not a token contract on Starknet. It may be a wallet, a pool or another contract: copy the token's own contract address.";

/** An ERC-20 answers decimals (0..36), a symbol and a total supply (`total_supply` or the camelCase `totalSupply`).
 *  `decodeString` = lib/starknet/encode.ts decodeString (short string or ByteArray). */
export async function checkErc20(address: string, call: (entry: string) => Promise<string[]>, rpcCode: (e: unknown) => number | null, decodeString: (felts: string[]) => string): Promise<CheckResult> {
  const a = parseFelt(address);
  if (!a) return { ok: false, reason: "not-token", error: "That is not a Starknet address." };
  const supply = () => call("total_supply").catch((e) => (rpcCode(e) !== null && NOT_TOKEN_CODES.includes(rpcCode(e)!) ? call("totalSupply") : Promise.reject(e)));

  try {
    const [dec, sym, name] = await Promise.all([call("decimals"), call("symbol"), call("name").catch(() => [] as string[]), supply()]);
    const decimals = dec?.length ? Number(BigInt(dec[0])) : NaN;
    const symbol = decodeString(sym ?? []).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 16);
    if (!(Number.isInteger(decimals) && decimals >= 0 && decimals <= 36) || !symbol) return { ok: false, reason: "not-token", error: NOT_TOKEN_MSG };
    return { ok: true, token: { address: a, symbol, name: decodeString(name ?? []).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64), decimals } };
  } catch (e) {
    const code = rpcCode(e);
    if (code === NOT_DEPLOYED_CODE) return { ok: false, reason: "not-deployed", error: NOT_DEPLOYED_MSG };
    if (code !== null && NOT_TOKEN_CODES.includes(code)) return { ok: false, reason: "not-token", error: NOT_TOKEN_MSG };
    return { ok: false, reason: "unreachable", error: "Couldn't reach Starknet to check this contract. Try again." };
  }
}

// ── UI helpers (2026-12-07 UX pass) ──

/** Recently opened tokens, newest first, one per address, at most `max` (kept in localStorage by the search box). */
export function pushRecent(list: readonly SearchHit[], h: SearchHit, max = 6): SearchHit[] {
  const a = parseFelt(h.address);
  if (!a) return [...list].slice(0, max);
  return [{ ...h, address: a, group: "all" as const }, ...list.filter((x) => parseFelt(x.address) !== a)].slice(0, max);
}
/** Reads stored recents defensively: anything malformed is dropped (it is user-editable storage). */
export function readRecent(raw: unknown, max = 6): SearchHit[] {
  if (!Array.isArray(raw)) return [];
  const trusts = ["verified", "starkpad", "listed", "unverified"];
  return raw.flatMap((x) => {
    const a = typeof x?.address === "string" ? parseFelt(x.address) : "";
    if (!a || typeof x?.symbol !== "string") return [];
    return [{ address: a, symbol: x.symbol.slice(0, 16), name: String(x.name ?? "").slice(0, 64), logo: typeof x.logo === "string" && /^(https:\/\/|\/)/.test(x.logo) ? x.logo : "",
      trust: (trusts.includes(x.trust) ? x.trust : "unverified") as Trust, priceUsd: null, liqUsd: null, mcapUsd: null, group: "all" as const, lookalike: !!x.lookalike }];
  }).slice(0, max);
}
/** `text` split around the first case-insensitive match of the query: [before, match, after] (match "" when none). */
export function splitMatch(text: string, q: string): [string, string, string] {
  const s = normQuery(q);
  const i = s ? text.toLowerCase().indexOf(s) : -1;
  return i < 0 ? [text, "", ""] : [text.slice(0, i), text.slice(i, i + s.length), text.slice(i + s.length)];
}
