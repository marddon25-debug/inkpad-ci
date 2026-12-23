"use client";
// The price and the trades of the token on the desk: its chart and its profit figures listen to the same record, so each answer
// is asked for once, at the pace of the one who wants it most often.
import { withBase } from "@/lib/basePath";
import { visiblePoll } from "@/lib/client/visibleInterval";

/** `market` and `trades` as the site's two addresses give them; only what is new is said (everything known, to a newcomer). */
export interface DeskSaid { market?: { priceBase?: unknown; priceUsd?: unknown; quoteUsd?: unknown; quoteSymbol?: unknown; unread?: string[] }; trades?: unknown[] }
interface Feed { said: DeskSaid; ears: Set<(s: DeskSaid) => void>; at: number; n: number; got: { market: number; trades: number } }
const feeds = new Map<string, Feed>();

function read(key: string, chain: string, token: string, notWithin: number): void {
  const f = feeds.get(key), now = Date.now();
  if (!f || now - f.at < notWithin) return;
  f.at = now;
  const n = ++f.n;
  for (const part of ["market", "trades"] as const) {
    void fetch(withBase(`/api/token/${token}/${part}?chain=${chain}`), { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((d: Record<string, unknown> | null) => {
      const v = d?.[part];
      if ((part === "trades" ? !Array.isArray(v) : !v) || n < f.got[part]) return; // (an older answer that came later)
      f.got[part] = n;
      const said = { [part]: v } as DeskSaid;
      Object.assign(f.said, said);
      for (const hear of f.ears) hear(said);
    }).catch(() => {});
  }
}

/** Listens until `stop`. `again` reads now (at most once a second for everybody). */
export function deskFeed(chain: string, token: string, everyMs: number, hear: (s: DeskSaid) => void): { again: () => void; stop: () => void } {
  const key = `${chain}:${token.toLowerCase()}`;
  let f = feeds.get(key);
  if (!f) { f = { said: {}, ears: new Set(), at: 0, n: 0, got: { market: 0, trades: 0 } }; feeds.set(key, f); }
  const mine = f;
  mine.ears.add(hear);
  if (mine.said.market || mine.said.trades) hear(mine.said);
  const tick = () => read(key, chain, token, everyMs * 0.9);
  tick();
  const end = visiblePoll(tick, everyMs);
  return { again: () => read(key, chain, token, 1_000), stop: () => { end(); mine.ears.delete(hear); if (!mine.ears.size && feeds.get(key) === mine) feeds.delete(key); } };
}
