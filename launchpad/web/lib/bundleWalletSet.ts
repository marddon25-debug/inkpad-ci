// WHICH bundle wallets a deployer is using, per (chain, owner, token) (owner 2026-10-30: "deployers can change wallets
// to bundle with, add more to them, even the defaulted ones that come from the platform, and they can even access the
// old ones").
//
// PURE and SECRET-FREE: keys are re-derived from the owner's one signature (lib/bundleDerive.ts, unchanged), so all
// this keeps is WHICH wallets - ids, never keys:
//   t<i>   this launch's derived wallet #i (the platform default set is t0..t<n-1>)
//   l<i>   the legacy shared wallet #i (made before per-launch keys; recovered when it holds funds)
//   x<addr> a wallet the owner imported by key (address only here; the key lives in tab memory or lib/bundleVault.ts)
// Nothing is ever forgotten: removing a wallet ARCHIVES it, and every id ever handed out stays in `active` or
// `archived`, so an old wallet (and what it holds) is always one click from coming back.

export type WalletId = string;
export interface WalletSet {
  v: 1;
  /** The wallets the dashboard trades with, in order. */
  active: WalletId[];
  /** Swapped out, never deleted. */
  archived: WalletId[];
  /** The lowest launch index never handed out: "Add" derives from here, so a new wallet is always fresh. */
  next: number;
}

export const MAX_INDEX = 1_000_000; // lib/bundleDerive.ts refuses indices past this
const ID_RE = /^(?:[tl](?:0|[1-9]\d{0,6})|x0x[0-9a-f]{40})$/;

export const tid = (i: number): WalletId => `t${i}`;
export const lid = (i: number): WalletId => `l${i}`;
export const xid = (address: string): WalletId => `x${address.toLowerCase()}`;
export const isId = (s: unknown): s is WalletId => typeof s === "string" && ID_RE.test(s) && (s[0] === "x" || Number(s.slice(1)) <= MAX_INDEX);
/** What an id points at. */
export function parseId(id: WalletId): { kind: "t" | "l"; index: number } | { kind: "x"; address: string } {
  return id[0] === "x" ? { kind: "x", address: id.slice(1) } : { kind: id[0] as "t" | "l", index: Number(id.slice(1)) };
}
/** "#3" for derived wallets (1-based, as shown), "old #3" for the legacy set, "imported" for keys. */
export function idLabel(id: WalletId): string {
  const p = parseId(id);
  return p.kind === "x" ? "imported" : p.kind === "l" ? `old #${p.index + 1}` : `#${p.index + 1}`;
}

export const emptySet = (): WalletSet => ({ v: 1, active: [], archived: [], next: 0 });

/** localStorage key. Owner and token lowercased (EVM) or as given (other chains' case-sensitive addresses). */
export function setKey(chain: string, owner: string, token: string): string {
  const norm = (s: string) => (/^0x[0-9a-fA-F]{40}$/.test(s) ? s.toLowerCase() : s);
  return `bundle:set:v1:${chain}:${norm(owner)}:${norm(token)}`;
}

const nextAfter = (ids: readonly WalletId[], floor: number) =>
  ids.reduce((n, id) => (id[0] === "t" ? Math.max(n, Number(id.slice(1)) + 1) : n), Math.max(0, floor | 0));

/** Normalise any stored value into a valid set: unknown ids dropped, duplicates removed (active wins), `next` past every
 *  launch index in use. A corrupt or foreign value is an empty set, never a throw. */
export function parseSet(raw: unknown): WalletSet {
  let v: unknown = raw;
  if (typeof raw === "string") { try { v = JSON.parse(raw); } catch { return emptySet(); } }
  if (!v || typeof v !== "object") return emptySet();
  const o = v as Partial<WalletSet>;
  const seen = new Set<string>();
  const clean = (a: unknown) => (Array.isArray(a) ? a : []).filter((x): x is WalletId => isId(x) && !seen.has(x) && !!seen.add(x));
  const active = clean(o.active);
  const archived = clean(o.archived);
  const next = nextAfter([...active, ...archived], Number.isInteger(o.next) && (o.next as number) <= MAX_INDEX ? (o.next as number) : 0);
  return { v: 1, active, archived, next };
}
export const serializeSet = (s: WalletSet): string => JSON.stringify(s);

/** Every id this owner has ever used for the token. */
export const everIds = (s: WalletSet): WalletId[] => [...s.active, ...s.archived];

/** Make sure `ids` are known: new ones join the ACTIVE set (recovered wallets holding funds); archived ones stay archived
 *  (the owner swapped them out on purpose - they show, with their balance, under Archived). */
export function ensure(s: WalletSet, ids: readonly WalletId[], max = Infinity): WalletSet {
  const known = new Set(everIds(s));
  const add = ids.filter((id) => isId(id) && !known.has(id) && !!known.add(id));
  if (!add.length) return s;
  const room = Math.max(0, max - s.active.length);
  const active = [...s.active, ...add.slice(0, room)];
  const archived = [...s.archived, ...add.slice(room)];
  return { v: 1, active, archived, next: nextAfter(add, s.next) };
}

/** Add `n` FRESH derived wallets (never used before) to the active set, up to `max` active. */
export function addFresh(s: WalletSet, n: number, max: number): { set: WalletSet; added: WalletId[] } {
  const k = Math.max(0, Math.min(n | 0, max - s.active.length, MAX_INDEX - s.next));
  const added = Array.from({ length: k }, (_, j) => tid(s.next + j));
  return { set: { v: 1, active: [...s.active, ...added], archived: s.archived, next: s.next + k }, added };
}

/** Swap wallets out (they keep their funds; Archived lists them). */
export function archive(s: WalletSet, ids: readonly WalletId[]): WalletSet {
  const out = new Set(ids.filter((id) => s.active.includes(id)));
  if (!out.size) return s;
  return { v: 1, active: s.active.filter((id) => !out.has(id)), archived: [...s.archived, ...[...out].filter((id) => !s.archived.includes(id))], next: s.next };
}

/** Bring wallets back (archived ones, or any derived #i by number), up to `max` active. */
export function restore(s: WalletSet, ids: readonly WalletId[], max: number): { set: WalletSet; restored: WalletId[] } {
  const act = new Set(s.active);
  const restored: WalletId[] = [];
  for (const id of ids) {
    if (!isId(id) || act.has(id) || s.active.length + restored.length >= max) continue;
    act.add(id); restored.push(id);
  }
  if (!restored.length) return { set: s, restored };
  const back = new Set(restored);
  return { set: { v: 1, active: [...s.active, ...restored], archived: s.archived.filter((id) => !back.has(id)), next: nextAfter(restored, s.next) }, restored };
}

/** The platform's default wallets #1..#n become the active set; whatever was active and isn't one of them is archived. */
export function defaultsSet(s: WalletSet, n: number, max: number): WalletSet {
  const k = Math.max(0, Math.min(n | 0, max));
  const defs = Array.from({ length: k }, (_, i) => tid(i));
  const keep = new Set(defs);
  const out = s.active.filter((id) => !keep.has(id));
  const archived = [...s.archived.filter((id) => !keep.has(id)), ...out.filter((id) => !s.archived.includes(id))];
  return { v: 1, active: defs, archived, next: nextAfter(defs, s.next) };
}

/** The derived wallets a "Build N" funds: the active derived wallets in order, then fresh ones. A swapped-out wallet is
 *  never picked again by Build. With nothing persisted and nothing active this is #1..#N - exactly the old behaviour. */
export function buildIds(s: WalletSet, n: number, max: number): { set: WalletSet; ids: WalletId[] } {
  const want = Math.max(0, Math.min(n | 0, max));
  const have = s.active.filter((id) => id[0] === "t").slice(0, want);
  const room = Math.max(0, max - s.active.length);
  const { set, added } = addFresh(s, Math.min(want - have.length, room), max);
  return { set, ids: [...have, ...added] };
}

/** Launch indices a Recover has to derive and scan: the default range and every index ever handed out. */
export function scanCount(s: WalletSet, defaultCount: number): number {
  return Math.min(MAX_INDEX, Math.max(defaultCount, s.next));
}

// ── the one flow, Wallets → Fund → Buy/Sell → Results: each wallet's stage, and the strip's counts ──
export type WalletStage = "empty" | "funded" | "holding" | "needs gas" | "unread";
/** Where a wallet is in the flow: no money yet → funded (quote to buy with) → holding tokens; holding but too little
 *  gas to sell is "needs gas"; a failed read is "unread", never a guessed stage. */
export function walletStage(w: { quote: bigint; tokens: bigint; unread?: boolean }, gasMin: bigint): WalletStage {
  if (w.unread) return "unread";
  if (w.tokens > 0n) return w.quote < gasMin ? "needs gas" : "holding";
  return w.quote > 0n ? "funded" : "empty";
}
export function flowCounts(ws: readonly { quote: bigint; tokens: bigint; unread?: boolean }[], gasMin: bigint): Record<WalletStage, number> {
  const c: Record<WalletStage, number> = { empty: 0, funded: 0, holding: 0, "needs gas": 0, unread: 0 };
  for (const w of ws) c[walletStage(w, gasMin)]++;
  return c;
}
