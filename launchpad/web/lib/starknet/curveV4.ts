// STARKPad curve pad v4's premium-free list (cairo/starkpad_curve/src/curve_pad_v4.cairo `create_with_exempt`,
// `_create`, PremiumExemptSet): the launch form's box and the server's check, both refusing exactly what the pad refuses,
// and the event's decoder for the curve index. Pure, no runtime imports beyond lib/starknet/snipeTax.ts (pure too):
// safe for the browser, the server and node:test.
//
// The pad refuses (in the launch transaction, nothing created):
//   EXEMPT_LEN               more than MAX_PREMIUM_EXEMPT (50) addresses
//   EXEMPT_WITHOUT_PREMIUM   any list on a launch without an anti-snipe premium
//   EXEMPT_ZERO              the zero address
//   EXEMPT_CREATOR           the creator (the wallet that calls create_with_exempt: its opening buys are premium-free)
//   EXEMPT_DUPLICATE         an address twice (refused, NOT dropped)
// Who is exempt: the PAYER, and only when it is the transaction's own account (`_direct`). A listed wallet buying through
// a paymaster (SNIP-9 outside execution), a router, or another account's multicall pays the premium.
import { whitelistAddress } from "./snipeTax";

/** curve_pad_v4.cairo MAX_PREMIUM_EXEMPT (also lib/starknet/curvePad.ts; kept here so this file stays import-free). */
export const PREMIUM_FREE_MAX = 50;

/** The premium-free box, parsed like the pad reads it: canonical addresses in the order typed, and what it refuses. */
export interface PremiumFreeParse { list: string[]; invalid: string[]; zero: boolean; creator: boolean; dupes: string[]; over: boolean }
export function parsePremiumFree(text: string, creator?: string): PremiumFreeParse {
  const items = String(text ?? "").split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
  let me = 0n;
  try { me = creator ? BigInt(creator) : 0n; } catch { me = 0n; }
  const list: string[] = [], invalid: string[] = [], dupes: string[] = [];
  let zero = false, mine = false;
  for (const raw of items) {
    const a = whitelistAddress(raw);
    if (!a) { invalid.push(raw); continue; }
    if (a === "0") { zero = true; continue; }
    if (me !== 0n && BigInt(a) === me) { mine = true; continue; }
    if (list.includes(a)) { if (!dupes.includes(a)) dupes.push(a); continue; }
    list.push(a);
  }
  return { list, invalid, zero, creator: mine, dupes, over: list.length > PREMIUM_FREE_MAX };
}

const short = (x: string) => (x.length > 14 ? `${x.slice(0, 8)}…${x.slice(-4)}` : x);
const few = (xs: string[]) => { const s = xs.slice(0, 3).map(short).join(", "); return xs.length > 3 ? `${s} +${xs.length - 3}` : s; };

/** What blocks the box, as an i18n key (the English sentence) + values; null = fine. Same order as the launch is read. */
export function premiumFreeProblem(p: PremiumFreeParse): { key: string; vars?: Record<string, string | number> } | null {
  if (p.invalid.length) return { key: "Not Starknet addresses: {list}", vars: { list: few(p.invalid) } };
  if (p.zero) return { key: "The zero address can't be on the list" };
  if (p.creator) return { key: "Your own wallet can't be on the list (your opening buys pay no premium)" };
  if (p.dupes.length) return { key: "Listed more than once: {list}", vars: { list: few(p.dupes) } };
  if (p.over) return { key: "Up to 50 addresses: remove {n}", vars: { n: p.list.length - PREMIUM_FREE_MAX } };
  return null;
}

/** Fills `{name}` placeholders (the dictionaries' shape: the key is the English sentence). */
const fill = (key: string, vars?: Record<string, string | number>) => key.replace(/\{(\w+)\}/g, (m, n: string) => (vars && n in vars ? String(vars[n]) : m));

/**
 * The launch form's premium-free state: `list` = what the launch sends (empty while the premium is off: the box is not
 * shown and nothing of it is sent), `problem` / `error` = the blocking reason (key + English), `parsed` = the box read.
 */
export function premiumFreeFormOut(text: string, creator: string | undefined, premiumOn: boolean): {
  list: string[]; parsed: PremiumFreeParse | null; problem: ReturnType<typeof premiumFreeProblem>; error: string;
} {
  if (!premiumOn) return { list: [], parsed: null, problem: null, error: "" };
  const parsed = parsePremiumFree(text, creator);
  const problem = premiumFreeProblem(parsed);
  return { list: problem ? [] : parsed.list, parsed, problem, error: problem ? fill(problem.key, problem.vars) : "" };
}

/**
 * The server's check of a launch body's `premiumFree` (the pad's own refusals, before anything is signed): `{ value }`
 * = the list to send (empty = `create`), else `{ error }` in plain words. `launchFeeBps` = the launch's premium at open.
 */
export function checkPremiumFree(raw: unknown, creator: string, launchFeeBps: number): { value: string[]; error?: undefined } | { error: string; value?: undefined } {
  if (raw === undefined || raw === null || raw === "") return { value: [] };
  if (!Array.isArray(raw)) return { error: "premium-free list: a list of Starknet addresses" };
  if (raw.length === 0) return { value: [] };
  if (raw.length > PREMIUM_FREE_MAX) return { error: `premium-free list: up to ${PREMIUM_FREE_MAX} addresses` };
  if (!(launchFeeBps > 0)) return { error: "premium-free list: only with the anti-snipe premium on" };
  let me = 0n;
  try { me = BigInt(creator); } catch { /* checked by the caller */ }
  const out: string[] = [];
  for (const x of raw) {
    const a = typeof x === "string" ? whitelistAddress(x) : "";
    if (!a) return { error: `premium-free list: ${String(x).slice(0, 20)} is not a Starknet address` };
    if (a === "0") return { error: "premium-free list: the zero address can't be on it" };
    if (me !== 0n && BigInt(a) === me) return { error: "premium-free list: your own wallet can't be on it (your opening buys pay no premium)" };
    if (out.includes(a)) return { error: `premium-free list: ${a.slice(0, 10)}… is on it twice` };
    out.push(a);
  }
  return { value: out };
}

/** PremiumExemptSet { #[key] token, count: u32, accounts: Span<ContractAddress> }: keys = [selector, token], data =
 *  [count, accounts_len, ...accounts]. null = not that layout (a short or inconsistent event is never half-read). */
export function decodePremiumExemptSet(keys: readonly string[], data: readonly string[]): { token: string; count: number; accounts: string[] } | null {
  try {
    if (keys.length !== 2 || data.length < 2) return null;
    const count = Number(BigInt(data[0])), len = Number(BigInt(data[1]));
    if (!Number.isSafeInteger(count) || count !== len || len > PREMIUM_FREE_MAX || data.length !== 2 + len) return null;
    const hex = (v: string) => "0x" + BigInt(v).toString(16).padStart(64, "0");
    return { token: hex(keys[1]), count, accounts: data.slice(2).map(hex) };
  } catch {
    return null;
  }
}

/**
 * Whether a buy from this wallet goes out as the wallet's own transaction (a premium-free payer then pays no premium):
 * false only for a STARKPad account (the site's own signer, lib/client/virtualStarknet.ts, which falls back to AVNU's
 * paymaster, a SNIP-9 outside execution, when it lacks STRK for the network fee) left with less than `reserve` STRK
 * after the buy, or whose balance is unread. Wallet apps send their own transactions from this page; a gasless mode of
 * theirs can't be seen from here, and the quote's floor then refuses the buy on chain instead of charging the premium.
 */
export function buyIsOwnTx(p: { virtual: boolean; strkBalance: bigint | null; spend: bigint; reserve: bigint }): boolean {
  if (!p.virtual) return true;
  if (p.strkBalance === null) return false;
  return p.strkBalance - p.spend >= p.reserve;
}
