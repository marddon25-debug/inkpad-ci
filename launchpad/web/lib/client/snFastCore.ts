// The swap box's own balance read: the logic, framework-free (no React) so node --test can drive it against the real
// store (lib/client/balanceStore.ts). lib/client/snFastBalance.ts is only the React binding.
//
//   - ONE small request for every pay-with token (/api/starknet/balances/fast: the core tokens, $STARKPAD and the
//     tokens the box names), raw integers as strings, no USD / logos / launch list;
//   - the wallet's last answer is kept (memory + sessionStorage) and painted at once, marked `cached`, while a read
//     made now is out. A copy is only ever shown for the wallet it names; an unknown token stays unknown ("-");
//   - a read someone is waiting on (the first one, after a swap, a newly needed token) goes out with fresh=1;
//   - an answer from an older block than the one shown, or the state this block already moved on from (a node a
//     moment behind the others), is dropped: the wallet never goes back in time on screen;
//   - after a swap the read is repeated until it holds the swap (fastSettles: the numbers moved), and Max and the
//     % sizes use a balance only once a read confirmed it and no swap of ours is still settling (sizingReady).
//
// Balances stay strings / bigint end to end. The only JS number made here is the DISPLAY amount (amountDown), cut
// down, never rounded up: Number(raw) / 10 ** 18 is above the true amount about half the time.
import { withBase } from "../basePath";
import { CORE_TOKENS } from "../starknet/constants";
import { STARKPAD_TOKEN } from "../starknet/featuredScrub";
import type { SubOpts } from "./balanceStore";

/** One wallet's fast answer as the page keeps it. `raws`: raw base units by token (tokKey), null = unknown. */
export interface SnFast { owner: string; block: number; raws: Record<string, string | null> }

/** An address as a number in hex: a padded holding (0x039db4...) and an unpadded pick (0x39db4...) are one key. */
export const tokKey = (a: string | null | undefined): string => {
  if (!a) return "";
  try { return "0x" + BigInt(a).toString(16); } catch { return ""; }
};

/** The server reads these for every owner (lib/server/starknet/fastBalances.ts ALWAYS): never sent as `tokens`. */
const ALWAYS = new Set([...CORE_TOKENS.map((t) => tokKey(t.address)), tokKey(STARKPAD_TOKEN)]);
export const FAST_MAX_EXTRA = 16;
export const fastWant = (tokens: readonly (string | null | undefined)[]): string[] =>
  [...new Set(tokens.map((t) => tokKey(t)).filter((t) => t && t !== "0x0" && !ALWAYS.has(t)))].sort().slice(0, FAST_MAX_EXTRA);
/** The store key ("snf:0x…"): it contains the wallet, so afterTx(snKey(address)) and the "starknet" tag reach it. */
export const fastEntryKey = (owner: string) => `snf:${tokKey(owner)}`;
export function fastUrl(owner: string, want: readonly string[], fresh: boolean): string {
  return withBase(`/api/starknet/balances/fast?owner=${tokKey(owner)}${want.length ? `&tokens=${want.join(",")}` : ""}${fresh ? "&fresh=1" : ""}`);
}

const RAW = /^\d{1,78}$/;
/** A server answer (or a stored copy) -> SnFast, or throws. The answer must name the wallet asked about; a raw that
 *  is not a plain non-negative integer string is unknown (null), never 0. */
export function parseFast(j: unknown, owner: string): SnFast {
  const o = tokKey(owner);
  const x = j as { owner?: unknown; block?: unknown; raws?: unknown } | null;
  if (!o || !x || typeof x !== "object" || !x.raws || typeof x.raws !== "object") throw new Error("unreadable response");
  if (typeof x.owner !== "string" || tokKey(x.owner) !== o) throw new Error("balances for another wallet");
  const block = Number(x.block);
  if (!Number.isSafeInteger(block) || block < 0) throw new Error("unreadable response");
  const raws: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(x.raws as Record<string, unknown>)) {
    const t = tokKey(k);
    if (t) raws[t] = typeof v === "string" && RAW.test(v) ? v : null;
  }
  return { owner: o, block, raws };
}

/** One token's raw balance out of a fast answer: undefined = not read / unknown (shown "-"), never 0 for an unknown. */
export function fastRaw(v: SnFast | null | undefined, token: string | null | undefined): bigint | undefined {
  const r = v?.raws[tokKey(token)];
  return typeof r === "string" ? BigInt(r) : undefined;
}

// ── the last known answer per wallet ────────────────────────────────────────────────────────────────────────────
export interface KV { getItem(k: string): string | null; setItem(k: string, v: string): void }
const LAST_PREFIX = "sn:lastbal:v1:";
/** A remembered answer older than this is not painted at all. */
export const LAST_MAX_AGE_MS = 600_000;
const WRITE_EVERY_MS = 30_000;
const mem = new Map<string, { at: number; v: SnFast }>();
const written = new Map<string, { at: number; sig: string }>();
const session = (): KV | null => { try { return typeof sessionStorage === "undefined" ? null : sessionStorage; } catch { return null; } };

/** The wallet's last answer: this tab's memory, else its sessionStorage. Keyed by the wallet AND naming it inside:
 *  a copy whose own `owner` is not the wallet asked about is ignored, so one account's numbers never paint for
 *  another (an account switch reads the other account's own copy, or nothing). */
export function lastKnown(owner: string, now: number = Date.now(), kv: KV | null = session()): { value: SnFast; at: number } | null {
  const o = tokKey(owner);
  if (!o) return null;
  let hit = mem.get(o) ?? null;
  if (!hit && kv) {
    try {
      const j = JSON.parse(kv.getItem(LAST_PREFIX + o) ?? "null") as { at?: unknown; v?: unknown } | null;
      const at = Number(j?.at);
      if (j && Number.isFinite(at)) hit = { at, v: parseFast(j.v, o) };
    } catch { /* none, mangled, or another wallet's: start cold */ }
  }
  if (!hit || hit.v.owner !== o || now - hit.at > LAST_MAX_AGE_MS || hit.at > now + 60_000) return null;
  return { value: hit.v, at: hit.at };
}

/** Keep an answer for lastKnown (every read calls this). The stored copy is rewritten when a number changed, else
 *  at most every 30 s. */
export function rememberLast(v: SnFast, at: number = Date.now(), kv: KV | null = session()): void {
  const o = tokKey(v.owner);
  if (!o) return;
  const cur = mem.get(o);
  if (cur && cur.v.block > v.block) return;
  mem.delete(o);
  mem.set(o, { at, v });
  if (mem.size > 8) mem.delete(mem.keys().next().value!);
  if (!kv) return;
  const sig = JSON.stringify(v.raws);
  const w = written.get(o);
  if (w && w.sig === sig && at - w.at < WRITE_EVERY_MS) return;
  try {
    kv.setItem(LAST_PREFIX + o, JSON.stringify({ at, v }));
    written.set(o, { at, sig });
  } catch { /* private mode or full: memory only */ }
}

// ── reads ───────────────────────────────────────────────────────────────────────────────────────────────────────
/** What the page last accepted for a wallet, and the answers that one replaced within its own block. */
export interface Shown { at: number; v: SnFast; replaced: string[] }
const SHOWN_HOLD_MS = 20_000;
const sigOf = (v: SnFast) => JSON.stringify(Object.keys(v.raws).sort().map((k) => [k, v.raws[k]]));
const shownBook = new Map<string, Shown>();

/**
 * The answer to show after a read returned `next`: `next`, or the one already shown when `next` is behind it.
 * Two nodes are asked and they are not at the same point of the chain at the same instant, so an answer can be older
 * than one already on screen:
 *   - from an earlier block: dropped;
 *   - from the same block (the block being built gains transactions as it goes) and equal to the numbers the shown
 *     answer replaced: dropped, that is the state before the change, from a node a moment behind.
 * Anything else is newer. Nothing is held for more than 20 s, and an answer covering a token the shown one lacks is
 * always taken.
 */
export function accept(next: SnFast, now: number, book: Map<string, Shown> = shownBook): SnFast {
  const prev = book.get(next.owner);
  const put = (replaced: string[]): SnFast => {
    book.delete(next.owner);
    book.set(next.owner, { at: now, v: next, replaced });
    if (book.size > 8) book.delete(book.keys().next().value!);
    return next;
  };
  if (!prev || now - prev.at >= SHOWN_HOLD_MS || !Object.keys(next.raws).every((k) => k in prev.v.raws)) return put([]);
  if (next.block < prev.v.block) return prev.v;
  const was = sigOf(prev.v);
  const is = sigOf(next);
  if (next.block > prev.v.block) return put(was === is ? [] : [was]);
  if (was === is || prev.replaced.includes(is)) return prev.v;
  return put([...prev.replaced, was].slice(-4));
}
const sameFast = (a: SnFast, b: SnFast) => a.owner === b.owner && a.block === b.block && sigOf(a) === sigOf(b);

/** Did any balance both answers cover change? */
export function movedSince(before: SnFast, v: SnFast): boolean {
  return Object.keys(v.raws).some((k) => typeof before.raws[k] === "string" && typeof v.raws[k] === "string" && before.raws[k] !== v.raws[k]);
}
/** With no sign of the swap in the numbers, this long after its receipt the numbers read are the wallet's. */
export const SETTLE_QUIET_MS = 10_000;
/**
 * The store's `settles` for this read: does an answer, read after a swap's receipt, already hold the swap?
 * The node that answered may be a moment behind the one that reported the receipt, so "read after the receipt" is not
 * enough on its own. Yes when the numbers moved since the swap was sent (a swap always moves what it sells, and its
 * fee), when the transaction reverted (it moved nothing to wait for), or SETTLE_QUIET_MS after the receipt.
 */
export function fastSettles(v: SnFast, ctx: { before: SnFast | null; since: number; receipt: unknown }): boolean {
  if ((ctx.receipt as { state?: unknown } | null | undefined)?.state === "reverted") return true;
  if (ctx.before && movedSince(ctx.before, v)) return true;
  return ctx.since >= SETTLE_QUIET_MS;
}

async function getJson(url: string): Promise<unknown> {
  const r = await fetch(url, { cache: "no-store" });
  const text = await r.text();
  let j: unknown;
  try { j = JSON.parse(text); } catch { throw new Error(r.ok ? "unreadable response" : `HTTP ${r.status}`); }
  const err = (j as { error?: unknown } | null)?.error;
  if (!r.ok || (typeof err === "string" && err)) throw new Error(typeof err === "string" && err ? err : `HTTP ${r.status}`);
  return j;
}

export interface FastDeps { fetchJson?: (url: string) => Promise<unknown>; now?: () => number; kv?: KV | null; book?: Map<string, Shown> }

/** Everything the store needs for one wallet's fast read: its key and its subscription options. */
export function fastEntry(owner: string | null | undefined, tokens: readonly (string | null | undefined)[], every: number, deps: FastDeps = {}): { key: string | null; opts: SubOpts<SnFast> } {
  const o = tokKey(owner);
  const now = deps.now ?? (() => Date.now());
  const kv = deps.kv === undefined ? session() : deps.kv;
  const fetchJson = deps.fetchJson ?? getJson;
  return {
    key: o && o !== "0x0" ? fastEntryKey(o) : null,
    opts: {
      every,
      want: fastWant(tokens),
      tags: ["starknet", o],
      equal: sameFast,
      seed: () => lastKnown(o, now(), kv),
      saved: (v, at) => rememberLast(v, at, kv),
      settles: fastSettles,
      read: async (want, ctx) => accept(parseFast(await fetchJson(fastUrl(o, want, !!ctx?.forced)), o), now(), deps.book),
    },
  };
}

// ── what the swap box shows and sizes from ──────────────────────────────────────────────────────────────────────
/** Raw units -> the DISPLAY number: the first 9 significant digits, the rest cut off (toward zero), so nothing the
 *  app prints from it (lib/format.ts fmtAmount: 2-4 decimals, 4 significant digits, 12.34M) is above the true amount.
 *  Number(raw) / 10 ** decimals rounds to the nearest double instead: 0.999999999999999999 came out as 1, printed "1".
 *  Display only: Max and every size use the raw string. A balance above 0 never comes out as 0. */
export function amountDown(raw: string | bigint, decimals: number): number {
  const v = BigInt(raw);
  if (v <= 0n) return 0;
  const all = v.toString();
  const s = (all.length > 9 ? all.slice(0, 9) + "0".repeat(all.length - 9) : all).padStart(decimals + 1, "0");
  return Number(`${s.slice(0, s.length - decimals)}.${decimals ? s.slice(s.length - decimals) : "0"}`);
}

/** A holding as the swap box, the pay-with picker and the wallet list use it (lib/client/liveBalance.ts SnHolding). */
export interface FastRow { address: string; symbol: string; name: string; decimals: number; raw: string; amount: number; usd?: number; launched?: boolean; curve?: boolean; logo?: string }

/**
 * The whole-wallet read's holdings with the fast read's numbers laid over them. The LATER BLOCK wins: the fast read
 * runs ahead of the whole-wallet one (the block being built, no 5 s server copy), so normally its raw replaces the
 * row's (amount cut down from the raw, USD kept at the row's own unit price, unknown when the row held none); a fast
 * read that has fallen behind (it has been failing) is ignored. Before the whole-wallet read is in, the rows are the
 * `known` tokens the fast read answered for. A token unknown to the fast read is left as it is.
 */
/** Is the fast read's answer the one on screen? When it saw a later block than the whole-wallet read (the usual case:
 *  it reads the block being built, the other the last closed one), or that read is not in yet. At the same block the
 *  whole-wallet read's closed block is the complete one. */
export const fastLeads = (base: { block: number } | null | undefined, fast: SnFast | null | undefined): boolean => !!fast && (!base || fast.block > base.block);

export function overlayHoldings(base: { block: number; holdings: FastRow[] } | null | undefined, fast: SnFast | null | undefined, known: readonly { address: string; symbol: string; name?: string; decimals: number }[]): FastRow[] | null {
  if (!fast || !fastLeads(base, fast)) return base?.holdings ?? null;
  const out: FastRow[] = [];
  const seen = new Set<string>();
  for (const h of base?.holdings ?? []) {
    const k = tokKey(h.address);
    seen.add(k);
    const raw = fast.raws[k];
    if (typeof raw !== "string") { out.push(h); continue; }
    const amount = amountDown(raw, h.decimals);
    const usd = raw === h.raw ? h.usd : h.usd !== undefined && h.amount > 0 ? (h.usd / h.amount) * amount : undefined;
    out.push({ ...h, raw, amount, usd });
  }
  for (const t of known) {
    const k = tokKey(t.address);
    const raw = fast.raws[k];
    if (!k || seen.has(k) || typeof raw !== "string") continue;
    seen.add(k);
    out.push({ address: t.address, symbol: t.symbol, name: t.name ?? t.symbol, decimals: t.decimals, raw, amount: amountDown(raw, t.decimals) });
  }
  return out;
}

/** At the click: a balance older than this sizes nothing (three polls missed: the tab was asleep, or reads hang). */
export const SIZE_MAX_AGE_MS = 12_000;
type Flags = { value: unknown; at: number; stale?: boolean; cached?: boolean; settling?: boolean };
/**
 * May Max and the % sizes use the balance on screen? Only when a read has confirmed it (not the remembered copy
 * painted at first, not a number the last read failed to refresh) and no swap of ours is still settling. With `now`
 * (at the click): also at most SIZE_MAX_AGE_MS old. The fast read decides; while it has nothing or is failing, the
 * whole-wallet read does. Behind this the swap server still dry-runs the exact transaction for this wallet before
 * anything is signed.
 */
export function sizingReady(fast: Flags, base: Flags, now?: number): boolean {
  const s = fast.value != null && !fast.stale ? fast : base;
  if (s.value == null || s.stale || s.cached || s.settling || (fast.value != null && fast.settling)) return false;
  return now === undefined || now - s.at <= SIZE_MAX_AGE_MS;
}
