import "server-only";
import crypto from "node:crypto";
import { kvLoad, kvMutate } from "@/lib/server/kv";
import { mapLimited, swrCache } from "@/lib/server/cache";
import { CALLOUT_CHAINS } from "@/lib/account/flag";
import { cleanText, NOTE_MAX } from "@/lib/account/core";
import { checkNewCall, isActive, leaderboard, viewOf, type BoardSort, type Callout, type CalloutView, type CallerRow } from "@/lib/account/callouts";
import { liveQuote, tradePricesUsd } from "./livePrice";
import { usernamesFor } from "./store";

// Callouts store + reads. ONE blob (`callouts:v1`, newest last, capped) so "one active call per token
// per user" and the daily limit are checked inside the same compare-and-set that writes the call.
// Entry price / market cap are the SERVER's read at post time, never a number the client sent.
// Live and peak ROI are computed on read: peak = max(stored peak, trade prints since the call,
// the current read), and the stored peak is written back when the call is closed.

const KEY = "callouts:v1";
const MAX_CALLS = 5_000;
const refuse = (message: string, status = 400): never => {
  throw Object.assign(new Error(message), { status, expose: true });
};

/** Evict oldest CLOSED calls first, then oldest overall, to keep the blob bounded. */
function bound(all: Callout[]): Callout[] {
  if (all.length <= MAX_CALLS) return all;
  const over = all.length - MAX_CALLS;
  const closedIdx = all.map((c, i) => (c.closedAt ? i : -1)).filter((i) => i >= 0).slice(0, over);
  const drop = new Set(closedIdx);
  const kept = all.filter((_, i) => !drop.has(i));
  return kept.slice(Math.max(0, kept.length - MAX_CALLS));
}

export async function createCallout(caller: string, chain: string, token: string, rawNote: unknown): Promise<Callout> {
  if (!(CALLOUT_CHAINS as readonly string[]).includes(chain)) refuse("Callouts are open on Arc only for now.");
  if (!/^0x[0-9a-fA-F]{40}$/.test(token)) refuse("Bad token address.");
  const q = await liveQuote(chain, token);
  if (!q) refuse("Couldn't read this token's price right now, so the call can't be timestamped. Try again in a moment.", 503);
  const now = Date.now();
  const lc = caller.toLowerCase();
  const call: Callout = {
    id: crypto.randomUUID(),
    caller: lc,
    chain,
    token: token.toLowerCase(),
    symbol: q!.symbol.slice(0, 16),
    name: q!.name.slice(0, 48),
    note: cleanText(rawNote, NOTE_MAX),
    at: now,
    entryPriceUsd: q!.priceUsd,
    entryMcapUsd: q!.mcapUsd,
    peakPriceUsd: q!.priceUsd,
    peakAt: now,
    ...(q!.creator && q!.creator === lc ? { dev: true } : {}),
  };
  return kvMutate<Callout[], Callout>(KEY, () => [], (all) => {
    const why = checkNewCall(all.filter((c) => c.caller === lc), chain, call.token, now);
    if (why) refuse(why, 429);
    return { next: bound([...all, call]), result: call };
  });
}

export async function closeCallout(caller: string, id: string): Promise<Callout> {
  const lc = caller.toLowerCase();
  const all = await kvLoad<Callout[]>(KEY, []);
  const c = all.find((x) => x.id === id);
  if (!c || c.caller !== lc) refuse("Call not found.", 404);
  if (!isActive(c!)) return c!;
  const q = await liveQuote(c!.chain, c!.token);
  if (!q) refuse("Couldn't read the price to close at. Try again in a moment.", 503);
  const v = viewOf(c!, q, await tradePricesUsd(c!.chain, c!.token, q!));
  const now = Date.now();
  return kvMutate<Callout[], Callout>(KEY, () => [], (cur) => {
    const x = cur.find((y) => y.id === id);
    if (!x || x.caller !== lc) refuse("Call not found.", 404);
    if (!isActive(x!)) return { result: x! };
    x!.closedAt = now;
    x!.exitPriceUsd = q!.priceUsd;
    x!.peakPriceUsd = Math.max(v.peakPriceUsd, x!.peakPriceUsd);
    x!.peakAt = v.peakPriceUsd >= x!.peakPriceUsd ? v.peakAt : x!.peakAt;
    return { next: cur, result: { ...x! } };
  });
}

/** Platform-owner moderation: hide (or restore) one call. The caller must already be verified as
 *  the owner; a hidden call stays in the store (it still counts toward its caller's limits). */
export async function setCalloutHidden(id: string, hidden: boolean): Promise<Callout> {
  return kvMutate<Callout[], Callout>(KEY, () => [], (cur) => {
    const x = cur.find((y) => y.id === id);
    if (!x) refuse("Call not found.", 404);
    if (!!x!.hidden === hidden) return { result: x! };
    if (hidden) x!.hidden = true;
    else delete x!.hidden;
    return { next: cur, result: { ...x! } };
  });
}

export interface CalloutOut extends CalloutView {
  username: string;
  avatarV: number;
}

/** Most distinct tokens one enrich pass reads (each is a price read + a trade tape; Arc RPC quota). */
const ENRICH_TOKENS_MAX = 120;

async function enrich(calls: Callout[]): Promise<CalloutOut[]> {
  // Newest calls' tokens first; calls on tokens past the cap come back unread (ROI "—"), never 0%.
  const tokens = [...new Set([...calls].sort((a, b) => b.at - a.at).map((c) => `${c.chain}|${c.token}`))].slice(0, ENRICH_TOKENS_MAX);
  const reads = new Map<string, { q: Awaited<ReturnType<typeof liveQuote>>; trades: { time: number; priceUsd: number }[] }>();
  await mapLimited(tokens, 4, async (k) => {
    const [chain, token] = k.split("|");
    const q = await liveQuote(chain, token);
    const trades = q ? await tradePricesUsd(chain, token, q).catch(() => []) : [];
    reads.set(k, { q, trades });
  });
  const names = await usernamesFor([...new Set(calls.map((c) => c.caller))]);
  return calls.map((c) => {
    const r = reads.get(`${c.chain}|${c.token}`);
    const v = viewOf(c, r?.q ? { priceUsd: r.q.priceUsd, mcapUsd: r.q.mcapUsd } : null, r?.trades ?? []);
    return { ...v, username: names[c.caller]?.username ?? "", avatarV: names[c.caller]?.avatarV ?? 0 };
  });
}

export async function listCallouts(f: { chain?: string; token?: string; caller?: string; callers?: string[]; active?: boolean; limit?: number }): Promise<CalloutOut[]> {
  const all = await kvLoad<Callout[]>(KEY, []);
  const tok = f.token?.toLowerCase();
  const who = f.caller?.toLowerCase();
  const set = f.callers ? new Set(f.callers.map((x) => x.toLowerCase())) : null;
  const picked = all
    .filter((c) => !c.hidden && (!f.chain || c.chain === f.chain) && (!tok || c.token === tok) && (!who || c.caller === who) && (!set || set.has(c.caller)) && (f.active === undefined || isActive(c) === f.active))
    .slice(-Math.min(200, f.limit ?? 50))
    .reverse();
  return enrich(picked);
}

export const BOARD_WINDOWS: Record<string, number> = { "7d": 7 * 86_400_000, "30d": 30 * 86_400_000, all: Infinity };

export interface BoardRow extends CallerRow {
  username: string;
  avatarV: number;
}

const boardCache = swrCache<[], BoardRow[]>(
  async (key) => {
    const [win, sort] = key.split("|");
    const span = BOARD_WINDOWS[win] ?? BOARD_WINDOWS["30d"];
    const now = Date.now();
    const all = await kvLoad<Callout[]>(KEY, []);
    const inWin = all.filter((c) => !c.hidden && now - c.at <= span);
    const views = await enrich(inWin);
    const rows = leaderboard(views, { sort: sort as BoardSort, limit: 100 });
    const names = await usernamesFor(rows.map((r) => r.caller));
    return rows.map((r) => ({ ...r, username: names[r.caller]?.username ?? "", avatarV: names[r.caller]?.avatarV ?? 0 }));
  },
  { fresh: 60_000, stale: 10 * 60_000, max: 12, serveStaleOnError: true },
);

export function calloutBoard(window: string, sort: string): Promise<BoardRow[]> {
  const w = window in BOARD_WINDOWS ? window : "30d";
  const s = sort === "roi" || sort === "winrate" ? sort : "peak";
  return boardCache(`${w}|${s}`);
}
