// The other Ekubo launchpad's token list, read in full and kept fresh with few requests (owner 2026-12-12: "pull
// launches from launchy as well .. not just ours"). Its public list is cursor-paged, 20 a page; the old reader stopped
// at 30 pages (600 of 923 tokens on 2026-12-12), so a third of its launches never reached the board. Each step now:
//   1. head  : the first HEAD_PAGES of its trending order (the tokens that trade: fresh figures every step);
//   2. newest: its newest page (a launch shows on the next step, trending or not);
//   3. sweep : SWEEP_PAGES more of its newest order, resumed where the last step stopped; at the end the sweep starts
//              over. The newest order only grows at its top, so a sweep never skips a token (a shift is a repeat).
// Entries are merged by address (one each). A token is dropped only when a WHOLE sweep ran without seeing it, never
// because time passed (a quiet site must not lose the list). A step whose first page is refused changes nothing and
// backs off (3 min doubling, at most 30 min); the list already held is served all the while (fail-soft).
// Pure (no imports, no fetch: the page reader is passed in): lib/server/starknet/external.ts runs it,
// scripts/starknet-launchy-coverage.test.mjs tests it.

export type CrawlSort = "trending" | "newest";
/** One page: its items (already mapped and filtered) and the next cursor ("" = last page); null = refused. */
export type CrawlPage<T> = { items: T[]; next: string } | null;
export interface CrawlState<T> {
  /** ms of the last step that read anything */
  at: number;
  list: T[];
  /** token key -> ms last seen (absent on lists stored before 2026-12-12: read as `at`) */
  seen?: Record<string, number>;
  /** the newest-order sweep: where it resumes ("" = from the top) and when the current pass started */
  sweep?: { cursor: string; startedAt: number };
  /** refused steps in a row, and the time before which no step is tried */
  fails?: number; backoffUntil?: number;
}
export interface CrawlOpts { headPages?: number; sweepPages?: number; now?: number }

export const HEAD_PAGES = 10;
export const SWEEP_PAGES = 6;
/** a cold start (nothing stored) reads this much of the head before answering; the sweep fills the rest */
export const COLD_HEAD_PAGES = 30;
export const BACKOFF_BASE_MS = 180_000;
export const BACKOFF_MAX_MS = 1_800_000;

export const crawlKey = (t: string) => { try { return BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };

/** Whether a step may run now (not inside a backoff window). */
export const crawlReady = (s: CrawlState<unknown> | null | undefined, now = Date.now()) => !s?.backoffUntil || now >= s.backoffUntil;

async function pages<T>(get: (sort: CrawlSort, cursor: string) => Promise<CrawlPage<T>>, sort: CrawlSort, cursor: string, max: number): Promise<{ items: T[]; next: string; answered: number; ended: boolean }> {
  const items: T[] = [];
  let cur = cursor, answered = 0;
  for (let i = 0; i < max; i++) {
    const p = await get(sort, cur).catch(() => null);
    if (!p) return { items, next: cur, answered, ended: false };
    answered++;
    items.push(...p.items);
    cur = p.next;
    if (!cur) return { items, next: "", answered, ended: true };
  }
  return { items, next: cur, answered, ended: false };
}

/** One step: read, merge, prune after a full sweep. Never throws; never loses the list it was given. */
export async function crawlStep<T extends { token: string }>(prev: CrawlState<T> | null, get: (sort: CrawlSort, cursor: string) => Promise<CrawlPage<T>>, o: CrawlOpts = {}): Promise<CrawlState<T>> {
  const now = o.now ?? Date.now();
  const cold = !prev?.list?.length;
  const head = await pages(get, "trending", "", cold ? COLD_HEAD_PAGES : o.headPages ?? HEAD_PAGES);
  if (!head.answered) {
    // down / refusing: keep everything, back off
    const fails = (prev?.fails ?? 0) + 1;
    const base: CrawlState<T> = prev ?? { at: 0, list: [] };
    return { ...base, fails, backoffUntil: now + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (fails - 1)) };
  }
  const sweepFrom = prev?.sweep?.cursor ?? "";
  const startedAt = sweepFrom ? prev?.sweep?.startedAt ?? now : now;
  // the newest page (skipped when the sweep starts at the top anyway)
  const newest = sweepFrom ? await pages(get, "newest", "", 1) : { items: [] as T[], next: "", answered: 0, ended: false };
  const sweep = await pages(get, "newest", sweepFrom, o.sweepPages ?? SWEEP_PAGES);

  const seen: Record<string, number> = {};
  for (const t of prev?.list ?? []) seen[crawlKey(t.token)] = prev?.seen?.[crawlKey(t.token)] ?? prev?.at ?? 0;
  const by = new Map((prev?.list ?? []).map((t) => [crawlKey(t.token), t] as const));
  const fresh: T[] = [];
  const readNow = new Set<string>();
  for (const t of [...head.items, ...newest.items, ...sweep.items]) {
    const k = crawlKey(t.token);
    if (readNow.has(k)) continue; // the first read this step wins (the head's trending figures)
    readNow.add(k);
    fresh.push(t);
    by.set(k, t);
    seen[k] = now;
  }
  // order: the head's trending order, then every other token in the order held before, then the new ones
  const order: string[] = [];
  const placed = new Set<string>();
  const put = (k: string) => { if (!placed.has(k)) { placed.add(k); order.push(k); } };
  for (const t of head.items) put(crawlKey(t.token));
  for (const t of prev?.list ?? []) put(crawlKey(t.token));
  for (const t of fresh) put(crawlKey(t.token));
  let list = order.map((k) => by.get(k)!).filter(Boolean);
  // a whole sweep ended: what it never saw (nor the head / newest since it started) is gone from the source
  if (sweep.ended && sweep.answered) list = list.filter((t) => (seen[crawlKey(t.token)] ?? 0) >= startedAt);
  const keep: Record<string, number> = {};
  for (const t of list) keep[crawlKey(t.token)] = seen[crawlKey(t.token)];
  // a resumed cursor the source no longer answers (not one page) starts the sweep over rather than sticking on it
  const next = sweep.ended || (!sweep.answered && sweepFrom) ? { cursor: "", startedAt: now } : { cursor: sweep.next, startedAt };
  return { at: now, list, seen: keep, sweep: next, fails: 0 };
}
