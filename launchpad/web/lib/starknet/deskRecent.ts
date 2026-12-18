// The bundle desk's token picker (owner 2026-12-12: "can check with name, and contracts needs to be shown or prev
// browses, rather than inputing ca always"): the tokens opened before on this browser, newest first, one per contract
// (canonical felt), at most RECENT_MAX; pinned ones stay on top and are never pushed out. Pure: no storage, no React
// (components/bundle/DeskTokenPicker.tsx reads and writes localStorage). Tests: scripts/starknet-desk-picker.test.mjs.

export const DESK_RECENT_KEY = "starkpad.sn-desk-recent.v1";
/** The terminal search's own recents (components/starknet/TokenSearch.tsx), read only. */
export const TERMINAL_RECENT_KEY = "starkpad.sn-search-recent.v1";
export const RECENT_MAX = 10;

export interface RecentToken { address: string; symbol: string; name: string; logo: string; pinned: boolean; at: number }

/** Canonical Starknet address: lowercase 0x, no leading zeros; "" when it isn't a felt. */
export function feltKey(a: unknown): string {
  const s = String(a ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(s)) return "";
  try { const n = BigInt(s); return n > 0n && n < (1n << 252n) ? "0x" + n.toString(16) : ""; } catch { return ""; }
}

const order = (l: readonly RecentToken[]): RecentToken[] => [...l].sort((a, b) => (a.pinned === b.pinned ? b.at - a.at : a.pinned ? -1 : 1));

/** Keeps at most `max`: every pinned one first (newest first), then the newest unpinned ones. */
export function capRecent(l: readonly RecentToken[], max = RECENT_MAX): RecentToken[] {
  const o = order(l);
  const pinned = o.filter((x) => x.pinned);
  return [...pinned, ...o.filter((x) => !x.pinned).slice(0, Math.max(0, max - pinned.length))];
}

/** Opened now: moved to the front (its pin and any name / logo it had kept), one entry per contract. */
export function pushRecentToken(l: readonly RecentToken[], t: { address: string; symbol?: string; name?: string; logo?: string }, now: number, max = RECENT_MAX): RecentToken[] {
  const k = feltKey(t.address);
  if (!k) return capRecent(l, max);
  const old = l.find((x) => feltKey(x.address) === k);
  const next: RecentToken = {
    address: k, symbol: clean(t.symbol, 16) || old?.symbol || "", name: clean(t.name, 64) || old?.name || "",
    logo: safeLogo(t.logo) || old?.logo || "", pinned: !!old?.pinned, at: now,
  };
  return capRecent([next, ...l.filter((x) => feltKey(x.address) !== k)], max);
}

export const removeRecentToken = (l: readonly RecentToken[], a: string): RecentToken[] => l.filter((x) => feltKey(x.address) !== feltKey(a));
export const togglePinToken = (l: readonly RecentToken[], a: string, max = RECENT_MAX): RecentToken[] =>
  capRecent(l.map((x) => (feltKey(x.address) === feltKey(a) ? { ...x, pinned: !x.pinned } : x)), max);

const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\u0000-\u001f\u007f<>]/g, "").trim().slice(0, n);
const safeLogo = (s: unknown) => (typeof s === "string" && /^(https:\/\/|\/)/.test(s) ? s.slice(0, 400) : "");

/** Stored recents read defensively (user-editable storage): malformed entries dropped, duplicates merged, capped. */
export function readRecentTokens(raw: unknown, max = RECENT_MAX): RecentToken[] {
  if (!Array.isArray(raw)) return [];
  const out: RecentToken[] = [];
  for (const x of raw) {
    const k = feltKey(x?.address);
    if (!k || out.some((y) => y.address === k)) continue;
    out.push({ address: k, symbol: clean(x.symbol, 16), name: clean(x.name, 64), logo: safeLogo(x.logo), pinned: x.pinned === true, at: Number.isFinite(x.at) ? Number(x.at) : 0 });
  }
  return capRecent(out, max);
}

/** The desk's recents with the terminal search's (newest first, no timestamps there: they go after the desk's own). */
export function mergeRecents(desk: readonly RecentToken[], terminal: unknown, max = RECENT_MAX): RecentToken[] {
  const out = [...desk];
  if (Array.isArray(terminal)) {
    let at = -1;
    for (const x of terminal) {
      const k = feltKey(x?.address);
      if (!k || out.some((y) => feltKey(y.address) === k)) continue;
      out.push({ address: k, symbol: clean(x.symbol, 16), name: clean(x.name, 64), logo: safeLogo(x.logo), pinned: false, at: at-- });
    }
  }
  return capRecent(out, max);
}

/** The picker's rows without typing: Recent, then the tokens this browser keeps desk wallets for, then Featured; a
 *  contract shows once, in the first group that has it. */
export function pickerGroups<T extends { address: string }>(groups: readonly { key: string; label: string; items: readonly T[] }[]): { key: string; label: string; items: T[] }[] {
  const seen = new Set<string>();
  return groups.map((g) => ({ key: g.key, label: g.label, items: g.items.filter((x) => { const k = feltKey(x.address); if (!k || seen.has(k)) return false; seen.add(k); return true; }) })).filter((g) => g.items.length);
}
