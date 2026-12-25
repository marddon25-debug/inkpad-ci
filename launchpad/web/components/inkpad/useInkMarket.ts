"use client";
// The tokens of all of Ink, as the pages use them: the list, the search, and everything about one token that was not
// launched here.
//
// The site's server only says which tokens there are and which pools they stand in (a few answers a minute, handed out by the
// CDN). What a page needs after that its visitor's browser reads for itself: whether the token can be bought AND sold again
// is played through on the chain, and its trades come out of the chain's own logs.
import { useEffect, useMemo, useRef, useState } from "react";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { openRow, queryOf, sortMarket, type MarketRow, type PackedRow, type TokenMarket } from "@/lib/inkpad/market";
import { INK_EARLY, INK_SPARE, ownNode } from "@/lib/inkpad/nodes";
import { askAt, askMany, firstNode } from "@/lib/inkpad/swap/ask";
import { inkIsSecret } from "@/lib/inkpad/secrets";
import { readBack } from "@/lib/inkpad/swap/history";
import { routeId, type Route } from "@/lib/inkpad/swap/route";
import { together, type Market, type Row } from "@/lib/inkpad/swap/rows";
import type { Trial } from "@/lib/inkpad/swap/tried";
import { DEAR, fair } from "@/lib/inkpad/swap/works";
import { saidOf, unCounted, volumesIn, withVolumes, type DexPair } from "@/lib/inkpad/terminal";
import { ours, useInkLive } from "./useInkLive";

// ------------------------------------------------------------------------------------------------------------- the list

const COUNT_MS = 300_000, counted = { at: 0, of: new Map() as Map<string, { volume: number; image: string | null }> };
/** The day's volumes the server's list came without, asked by the visitor's own browser when the server was turned away: a
 *  list without them has no order. At most eight questions, once in five minutes. */
function useVolumes(rows: MarketRow[] | null): MarketRow[] | null {
  const need = unCounted(rows), now = useRef(rows), [turn, bump] = useState(0);
  now.current = rows;
  useEffect(() => {
    if (!need) return;
    let dead = false;
    const read = async () => {
      if (document.visibilityState === "hidden" || Date.now() - counted.at < COUNT_MS) return;
      counted.at = Date.now();
      const all = sortMarket(now.current ?? [], "top").filter((r) => r.volume === null).slice(0, 240).map((r) => r.address), parts = Array.from({ length: Math.ceil(all.length / 30) }, (_, i) => all.slice(i * 30, i * 30 + 30));
      let heard = 0;
      for (let i = 0; i < parts.length && !dead; i += 2) {
        await Promise.all(parts.slice(i, i + 2).map(async (part) => {
          try { const r = await fetch(`https://api.dexscreener.com/tokens/v1/ink/${part.join(",")}`, { signal: AbortSignal.timeout(6_000) }); if (r.ok) { heard++; for (const [a, d] of volumesIn(await r.json())) counted.of.set(a, d); } } catch { /* asked again later */ }
        }));
      }
      if (heard * 2 < parts.length) counted.at = Date.now() - COUNT_MS + 45_000;
      if (heard && !dead) bump((n) => n + 1);
    };
    void read();
    const timer = window.setInterval(() => void read(), 20_000);
    return () => { dead = true; window.clearInterval(timer); };
  }, [need]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `turn` says when there is more to fill in
  return useMemo(() => (rows && need && counted.of.size ? withVolumes(rows, counted.of) : rows), [rows, need, turn]);
}

/** Older than an answer gets between two of the page's own questions. */
const LATE_MS = 90_000;
/** The tokens that are traded today, are new or are worth the most. null = not read yet. */
export function useInkMarket(): { rows: MarketRow[] | null; eth: number | null; error: string } {
  const { data, error, refresh } = usePoll<{ at: number; eth: number | null; part?: boolean; rows: PackedRow[] }>(withBase("/api/ink-market"), { every: 30_000, persist: true, stamp: (d) => d.at }), again = useRef(0);
  // After a quiet time the first answer is what the CDN still had, hours old, while it fetches a new one: that is there a
  // moment later, and so is the rest of a list the server is still working on. (Three times at most: a visitor's clock can be
  // wrong.)
  useEffect(() => {
    if (!data) return;
    const wants = () => !!data.part || Date.now() - data.at > LATE_MS;
    if (!wants()) again.current = 0;
    const id = window.setInterval(() => { if (document.visibilityState === "visible" && again.current < 3 && wants()) { again.current++; void refresh(); } }, 2_500);
    const back = () => { if (document.visibilityState === "visible") again.current = 0; };
    document.addEventListener("visibilitychange", back);
    return () => { window.clearInterval(id); document.removeEventListener("visibilitychange", back); };
  }, [data, refresh]);
  const rows = useVolumes(useMemo(() => (data?.rows ? data.rows.map(openRow) : null), [data]));
  return { rows, eth: data?.eth ?? null, error: error ?? "" };
}

const found = new Map<string, { at: number; rows: MarketRow[] }>(), WAIT_MS = 180, GOOD_MS = 30_000, GIVE_UP_MS = 12_000;
/** What the server finds among every token there is. `busy`: it is still being asked. The answer before it stays up until
 *  then: whatever of it does not match is sorted out by the page. One that did not come is asked for again; `failed`: that
 *  has happened twice. */
export function useInkSearch(q: string): { more: MarketRow[] | null; busy: boolean; failed: boolean } {
  // (a private key or a recovery phrase is nothing to ask a server about)
  const text = inkIsSecret(q) ? "" : queryOf(q), [got, setGot] = useState<{ q: string; rows: MarketRow[] | null }>({ q: "", rows: null }), [failed, setFailed] = useState("");
  useEffect(() => {
    if (!text) return;
    const known = found.get(text);
    // (an older answer is shown while a new one is on its way: its prices are of then)
    if (known) setGot({ q: text, rows: known.rows });
    if (known && Date.now() - known.at < GOOD_MS) return;
    let dead = false, stop = new AbortController();
    const ask = async (n: number) => {
      const mine = (stop = new AbortController()), limit = window.setTimeout(() => mine.abort(), GIVE_UP_MS);
      try {
        const r = await fetch(`${withBase("/api/ink-market/search")}?q=${encodeURIComponent(text)}`, { signal: mine.signal });
        if (!r.ok) throw new Error(`${r.status}`);
        const rows = ((await r.json()) as { rows: PackedRow[] }).rows.map(openRow);
        if (found.size > 80) found.clear();
        found.set(text, { at: Date.now(), rows });
        if (dead) return;
        setFailed("");
        setGot({ q: text, rows });
      } catch {
        if (dead) return;
        if (n > 0) setFailed(text);
        timer = window.setTimeout(() => void ask(n + 1), Math.min(15_000, 1_000 * 2 ** n));
      } finally { window.clearTimeout(limit); }
    };
    let timer = window.setTimeout(() => void ask(0), WAIT_MS);
    return () => { dead = true; window.clearTimeout(timer); stop.abort(); };
  }, [text]);
  return { more: text ? got.rows : null, busy: !!text && got.q !== text, failed: !!text && failed === text };
}

// ------------------------------------------------------------------------------------------------------------- one token

/** What a token's page gets from the server. `error`: why there is nothing. */
export function useInkTokenMarket(address: string | null): { market: TokenMarket | null; error: string } {
  const { data, error } = usePoll<Omit<TokenMarket, "row"> & { row: PackedRow }>(address ? withBase(`/api/ink-market/${address.toLowerCase()}`) : null, { every: 30_000, persist: true, stamp: (d) => d.at });
  const market = useMemo(() => (data?.row ? { ...data, row: openRow(data.row) } : null), [data]);
  return { market, error: error ?? "" };
}

const AGAIN_MS = 60_000;
/** Every way to it, bought and sold again by simulation, and once more every minute while the page is looked at. null = no
 *  node has played them yet. */
export function useInkTrials(m: TokenMarket | null): readonly Trial[] | null {
  const id = m ? `${m.row.address}|${m.ways.map(routeId).join("|")}` : "", now = useRef(m);
  now.current = m;
  const [got, setGot] = useState<{ id: string; trials: readonly Trial[] } | null>(null);
  useEffect(() => {
    if (!id || !now.current) return;
    // (nobody here knows whether some of its transfers arrive short: it is traded as if they did)
    const routes = now.current.ways.map((w): Route => (w.via === "uni" ? { ...w, taxed: true } : w));
    if (!routes.length) return setGot({ id, trials: [] });
    // `due`: the ways that this turn plays; `heard`: what each of them last said
    let due: readonly Route[] = routes, heard: readonly Trial[] = [], dead = false, timer = 0, missed = 0, at = 0, turns = 0, skipped = false;
    const turn = async () => {
      if (dead) return;
      // (its time came while nobody looked: made up for on coming back)
      if (document.visibilityState === "hidden") return void (skipped = true);
      const mine = ++turns, over = () => dead || mine !== turns;
      window.clearTimeout(timer);
      at = Date.now(); skipped = false;
      try {
        // (each way with what fits the pool it leads to. It was a hundredth of the token's deepest pool, also where no way leads there:
        // too much for the small ones, which then looked like traps. The engine is loaded here and not with every page that shows a list)
        const [{ testWays }, { inPool }, { fitsPool }] = await Promise.all([import("@/lib/inkpad/swap/client"), import("@/lib/inkpad/swap/sim"), import("@/lib/inkpad/swap/tried")]);
        const depth = (r: Route) => now.current!.markets.find((x) => inPool(r, x))?.depth ?? 0, trials = await testWays(due, (r) => fitsPool(depth(r), now.current!.eth ?? 0));
        if (over()) return;
        const is = (r: Route) => (x: Trial) => routeId(x.route) === routeId(r);
        heard = routes.flatMap((r) => trials.find(is(r)) ?? heard.find(is(r)) ?? []);
        due = due.filter((r) => !trials.some(is(r)));
      } catch { /* none of them was played */ }
      if (over()) return;
      // What no node played is asked for again soon, and after a few turns once a minute, with the others. Until then a no is
      // not told: the way that is missing may be the one that works. And while the deepest pool is missing, which is mostly the
      // good one, there is a second look before another way is offered, and a dear one waits for all of those turns. (A token
      // that is paired with another token has one good way and a few that keep half of the money.) So does one into next to
      // nothing beside the token's own pool: it may be bait.
      const enough = !due.length || (heard.length > 0 && missed >= 5), slight = new Set(now.current!.ways.filter((w) => w.via === "uni" && w.slight).map(routeId));
      if (enough || heard.some((x) => fair(x) && (!due.includes(routes[0]) || (missed > 0 && x.back! >= DEAR && !slight.has(routeId(x.route)))))) setGot({ id, trials: heard });
      missed = enough ? 0 : missed + 1;
      if (enough) due = routes;
      timer = window.setTimeout(() => void turn(), enough ? AGAIN_MS : Math.min(15_000, 600 * 2 ** missed));
    };
    const back = () => { if (document.visibilityState === "visible" && (skipped || Date.now() - at > AGAIN_MS)) void turn(); };
    document.addEventListener("visibilitychange", back);
    void turn();
    return () => { dead = true; window.clearTimeout(timer); document.removeEventListener("visibilitychange", back); };
  }, [id]);
  return got && got.id === id ? got.trials : null;
}

/** As many trades as are looked for before the page is content, and how many of them at once: as many as its list shows. (The
 *  logs of 300 trades of a busy token are a megabyte before they are packed, on the same line as the page's own scripts.) */
const WANT = 300, FIRST = 60, REST_MS = 5_000;
/** The page is loaded, and has been looked at for a moment. */
const atRest = () => new Promise<void>((ok) => {
  const go = () => window.setTimeout(ok, REST_MS);
  if (document.readyState === "complete") return void go();
  window.addEventListener("load", go, { once: true });
  window.setTimeout(ok, 3 * REST_MS); // (one picture that never comes holds "load" back for good)
});
export interface InkPast { /** oldest first, in ETH */ rows: readonly Row[]; /** the second they go back to; 0 = nothing read yet */ since: number; add: (r: Row[]) => void; /** which reading of its pools they are priced by */ markets: readonly Market[] | null }
/** Its trades: the last day of them, or the last few hundred, and every new one within a second or two of landing. */
export function useInkPast(m: TokenMarket | null): InkPast {
  const token = m?.row.address ?? null, list = m?.markets ?? null, id = list ? list.map((x) => x.pool).join("|") : null;
  // (read in the pools' own coins, and turned into ETH by what those are worth now: what is read once is not read again when
  //  a coin's price moves)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the same pools are the same question
  const markets = useMemo(() => list && list.map(({ kind, at, id: pool, first, token: t, coin, base, hook }): Market => ({ kind, at, first, token: t, coin, base, ...(pool ? { id: pool } : {}), ...(hook ? { hook } : {}) })), [token, id]);
  const { rows: live, add, begins } = useInkLive(token, markets, true), born = m?.row.born ?? null;
  const [past, setPast] = useState<{ of: string | null; rows: readonly Row[]; since: number }>({ of: null, rows: [], since: 0 });
  useEffect(() => {
    if (!token || !markets?.length) return;
    const first = firstNode(), nodes = (ownNode(first) ? [first] : INK_SPARE.slice(0, 2)).map((u) => askAt(u, 12_000)), pass = ours();
    let dead = false, timer = 0;
    const read = async (n: number) => {
      const node = nodes[n % nodes.length];
      try {
        const head = (await node("eth_getBlockByNumber", ["latest", false])) as { number: string; timestamp: string };
        let rows: Row[] = [];
        await readBack(node, token, markets, {
          head: { block: Number(head.number), time: Number(head.timestamp) }, want: WANT, first: FIRST, later: atRest, born, ours: pass, alive: () => !dead,
          // (a second try begins at the newest again: the longer list stays up until it has got as far)
          onRows: (r, since) => { rows = [...r, ...rows]; const all = rows; if (!dead) setPast((p) => (p.of === token && p.since && since > p.since && all.length <= p.rows.length ? p : { of: token, rows: all, since })); },
        });
      } catch { if (!dead) timer = window.setTimeout(() => void read(n + 1), Math.min(20_000, 800 * 2 ** n)); }
    };
    void read(0);
    return () => { dead = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the day it was born does not change
  }, [token, markets]);
  const own = past.of === token && !begins, rates = list ? list.map((x) => `${x.pool}:${x.rate ?? 1}`).join("|") : "";
  const rows = useMemo(() => {
    const by = new Map((list ?? []).map((x) => [x.pool, x.rate ?? 1] as const)), one = list?.[0]?.rate ?? 1;
    return together(own ? past.rows : [], live).map((r) => { const rate = r.pool ? by.get(r.pool) ?? 1 : one; return rate === 1 ? r : { ...r, priceBase: r.priceBase * rate, baseAmount: r.baseAmount * rate }; });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `rates` says when a coin's price has moved
  }, [own, past.rows, live, rates]);
  // no pool of it can be read: there is nothing to wait for
  return { rows, since: begins || (own ? past.since : list && !list.length ? Math.floor(Date.now() / 1000) : 0), add, markets };
}

/** The wallets behind trades that only passed through the token on the way to another one: nobody's balance of it moved, so
 *  it is whoever sent the transaction. Asked in one small question for the trades on the screen. */
export function useInkSenders(shown: readonly Row[]): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(new Map()), asked = useRef(new Set<string>());
  const open = shown.filter((r) => !r.trader && !asked.current.has(r.txHash)).map((r) => r.txHash), id = open.join("|");
  useEffect(() => {
    if (!id) return;
    const some = [...new Set(id.split("|"))].slice(0, 30), first = firstNode();
    for (const h of some) asked.current.add(h);
    askMany(ownNode(first) ? first : INK_EARLY, some.map((h) => ({ method: "eth_getTransactionByHash", params: [h] }))).then((all) => {
      setNames((p) => { const n = new Map(p); all.forEach((t, i) => { const from = (t as { from?: string } | null)?.from; if (from) n.set(some[i], from.toLowerCase()); }); return n; });
    }, () => { /* the row says "-" */ });
  }, [id]);
  return names;
}

/** What DexScreener says about it, asked by the visitor's own browser: the day's trades in all its pools and what its creator
 *  links to. */
export function useDexSaid(address: string | null): DexPair | null {
  const { data } = usePoll<DexPair[]>(address ? `https://api.dexscreener.com/token-pairs/v1/ink/${address}` : null, { every: 30_000 });
  return useMemo(() => (address ? saidOf(data, address) : null), [data, address]);
}
