// The Starknet bundle desk's per-wallet amounts, selection helpers and presets (pass 2, 2026-12-11, owner: "make things
// flexible"). Pure (no imports, no storage access): the desk passes balances and text in; the amounts it previews are
// exactly the amounts it sends (random amounts come from a seeded draw kept in the page, never re-drawn at send).
// Presets hold settings only: no addresses, no keys, no amounts tied to a wallet. Wallet lists import and export as
// ADDRESSES only, and an imported list is used to select wallets the desk already holds, never stored.
// Tests: scripts/starknet-bundle-flex.test.mjs.

export type AmountMode = "pct" | "each" | "split" | "random";
export type Side = "buy" | "sell";
export type Bal = { quote: bigint; tokens: bigint; ok: boolean };
export type Leg = { address: string; amount: bigint; all: boolean };

/** A decimal string as raw units (bigint end to end; junk or too many decimals -> 0n). */
export function toRaw(v: string, decimals: number): bigint {
  const s = (v ?? "").trim();
  const m = /^(\d{0,40})(?:\.(\d{0,40}))?$/.exec(s);
  if (!m || (!m[1] && !m[2])) return 0n;
  const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
}

/** A small seeded generator (mulberry32): the same seed draws the same amounts in the preview and at send. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Each selected wallet's amount for a run. `keep`: STRK a buying wallet keeps for gas (its room is quote - keep).
 *  - pct:    the wallet's own percent (`pctOf`, its row slider or the master): of its room (buy) or its tokens (sell);
 *            100 on a sell = "all" (the adapter sells the exact on-chain balance);
 *  - each:   the same amount for every wallet;
 *  - split:  `total` split evenly (floor; the remainder stays unspent and is shown);
 *  - random: uniform between `min` and `max` from the seeded draw.
 * Every amount is clamped to what the wallet can spend; a wallet that can't is 0 (it sits out, said in the preview).
 */
export function legAmounts(p: {
  side: Side; mode: AmountMode; wallets: readonly { address: string; bal: Bal | undefined }[]; keep: bigint;
  pctOf: (address: string) => number; each?: bigint; total?: bigint; min?: bigint; max?: bigint; seed?: number;
}): Leg[] {
  const n = BigInt(p.wallets.length || 1);
  const rnd = seeded(p.seed ?? 1);
  return p.wallets.map((w) => {
    const b = w.bal;
    const r = p.mode === "random" ? rnd() : 0;
    if (!b?.ok) return { address: w.address, amount: 0n, all: false };
    const room = p.side === "buy" ? (b.quote > p.keep ? b.quote - p.keep : 0n) : b.tokens;
    let want = 0n, all = false;
    if (p.mode === "pct") {
      const pc = Math.max(0, Math.min(100, Math.round(p.pctOf(w.address))));
      want = pc >= 100 ? room : (room * BigInt(pc)) / 100n;
      all = p.side === "sell" && pc >= 100;
    } else if (p.mode === "each") want = p.each ?? 0n;
    else if (p.mode === "split") want = (p.total ?? 0n) / n;
    else {
      const lo = p.min ?? 0n, hi = p.max ?? 0n;
      want = hi < lo ? 0n : lo + ((hi - lo) * BigInt(Math.floor(r * 1_000_000))) / 1_000_000n;
    }
    const amount = want > room ? room : want < 0n ? 0n : want;
    return { address: w.address, amount, all: all && amount > 0n };
  });
}

/** What a run of legs adds up to, and how many wallets sit out (amount 0). */
export function legTotals(legs: readonly Leg[]): { total: bigint; count: number; out: number; min: bigint; max: bigint } {
  const live = legs.filter((l) => l.amount > 0n);
  const amts = live.map((l) => l.amount);
  return { total: amts.reduce((a, x) => a + x, 0n), count: live.length, out: legs.length - live.length, min: amts.length ? amts.reduce((a, x) => (x < a ? x : a)) : 0n, max: amts.length ? amts.reduce((a, x) => (x > a ? x : a)) : 0n };
}

/** "3-10, 15, 20-22" -> the wallet indexes (0-based) among `n`; out-of-range and junk parts are ignored. */
export function parseRange(text: string, n: number): number[] {
  const out = new Set<number>();
  // common forms from the live logs: "3 - 10", "3..10", "3 to 10", "3–10", "all" (2026-12-12)
  const norm = (text ?? "").toLowerCase().replace(/\s*(?:\.\.\.?|\bto\b|[-\u2010-\u2015~])\s*/g, "-");
  if (/^\s*(?:all|\*)\s*$/.test(norm)) return Array.from({ length: Math.max(0, n) }, (_, k) => k);
  for (const part of norm.split(/[\s,;]+/)) {
    const m = /^#?(\d{1,4})(?:\s*-\s*#?(\d{1,4}))?$/.exec(part.trim());
    if (!m) continue;
    let a = Number(m[1]), b = Number(m[2] ?? m[1]);
    if (a > b) [a, b] = [b, a];
    for (let k = Math.max(1, a); k <= Math.min(n, b); k++) out.add(k - 1);
  }
  return [...out].sort((x, y) => x - y);
}

/** Addresses from pasted text or a CSV (one per line, any column): 0x + hex, normalised, de-duplicated. Only used to
 *  pick among the desk's own wallets; never stored. */
export function parseAddressList(text: string): string[] {
  const out: string[] = [];
  for (const m of (text ?? "").matchAll(/0x[0-9a-fA-F]{1,64}\b/g)) {
    const k = "0x" + BigInt(m[0]).toString(16);
    if (k !== "0x0" && !out.includes(k)) out.push(k);
  }
  return out;
}
/** The desk's wallets that are in `list`, and how many listed addresses aren't desk wallets. */
export function matchAddresses(wallets: readonly string[], list: readonly string[]): { picked: string[]; unknown: number } {
  const key = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
  const want = new Set(list.map(key));
  const picked = wallets.filter((w) => want.has(key(w)));
  return { picked, unknown: want.size - new Set(picked.map(key)).size };
}

// ── presets: settings only ──
export type Preset = {
  name: string; side: Side; mode: AmountMode; pct: number;
  each: string; total: string; min: string; max: string;
  slipBps: number; keep: string; staggerS: number;
};
export const PRESET_KEY = "starkpad.sn-desk-presets.v1";
export const MAX_PRESETS = 20;
const DEC = /^\d{0,30}(\.\d{0,18})?$/;
const MODES: readonly AmountMode[] = ["pct", "each", "split", "random"];

/** A preset as stored, checked field by field; null when anything is off (it is dropped, never half-applied). */
export function cleanPreset(x: unknown): Preset | null {
  const o = (x ?? {}) as Record<string, unknown>;
  const str = (k: string) => (typeof o[k] === "string" && DEC.test(o[k] as string) ? (o[k] as string) : null);
  const name = typeof o.name === "string" ? o.name.replace(/[^\x20-\x7e]/g, "").trim().slice(0, 40) : "";
  const side = o.side === "buy" || o.side === "sell" ? o.side : null;
  const mode = MODES.includes(o.mode as AmountMode) ? (o.mode as AmountMode) : null;
  const pct = Number.isInteger(o.pct) && (o.pct as number) >= 0 && (o.pct as number) <= 100 ? (o.pct as number) : null;
  const slipBps = Number.isInteger(o.slipBps) && (o.slipBps as number) >= 10 && (o.slipBps as number) <= 2_000 ? (o.slipBps as number) : null;
  const staggerS = Number.isInteger(o.staggerS) && (o.staggerS as number) >= 0 && (o.staggerS as number) <= 60 ? (o.staggerS as number) : null;
  const each = str("each"), total = str("total"), min = str("min"), max = str("max"), keep = str("keep");
  if (!name || !side || !mode || pct === null || slipBps === null || staggerS === null || each === null || total === null || min === null || max === null || keep === null) return null;
  return { name, side, mode, pct, each, total, min, max, slipBps, keep, staggerS };
}
export function parsePresets(text: string | null | undefined): Preset[] {
  try {
    const j = JSON.parse(text ?? "[]");
    return (Array.isArray(j) ? j : []).map(cleanPreset).filter((x): x is Preset => !!x).slice(0, MAX_PRESETS);
  } catch { return []; }
}
/** Presets with `p` saved (same name replaces), newest first, at most MAX_PRESETS. */
export function savePreset(list: readonly Preset[], p: Preset): Preset[] {
  const c = cleanPreset(p);
  if (!c) return [...list];
  return [c, ...list.filter((x) => x.name !== c.name)].slice(0, MAX_PRESETS);
}
export const serializePresets = (list: readonly Preset[]): string => JSON.stringify(list.map(cleanPreset).filter(Boolean));
