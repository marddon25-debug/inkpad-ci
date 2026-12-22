// Keeps the pad's history (padBook.ts) up to date with as few questions to the chain as possible:
//   - the past is cut into fixed stretches; a finished one never changes, so it is read once and kept for good by the
//     host (a server that just woke up starts from the kept ones instead of reading the chain's past again);
//   - the blocks since are read in one go for every token, and the newest of them again on each pass, so a block the node
//     was late with is not missed.
// A stretch the node did not answer for as a whole is not used at all: a missing piece would be a wrong balance for good.
//
// Pure apart from the reads and the keeper it is handed. Tested in scripts/inkpad-padbook.test.mjs.
import { cover, digest, emptyBook, follow, newcomers, pack, PAD_TOPIC, tokenIn, unpack, untimed, whole, type PadBook, type PadLog, type PadPlaces, type PadPool, type PadToken } from "./padBook";

export interface PadFilter { address: string[]; topics: string[][] }
export interface PadSource {
  /** No token of the pad is older than this block. */
  floor: number;
  /** Blocks in one question to the log node. */
  step: number;
  head(): Promise<number>;
  places(): Promise<PadPlaces>;
  /** Every log that matches in [from, to], both ends included. Throws when the node did not answer for all of it. */
  logs(filter: PadFilter, from: number, to: number): Promise<PadLog[]>;
  /** The pair coin's side and decimals for pools that have just been opened. Throws when one could not be read. */
  pairs(pools: { id: string; token: string; venue: string }[]): Promise<Map<string, PadPool>>;
  times(blocks: number[]): Promise<Map<number, number>>;
  /** Who signed these transactions; one that could not be read is left out. */
  signers(txs: string[]): Promise<Map<string, string>>;
}
export interface PadKeeper { get(key: string): Promise<string | null>; put(key: string, text: string): Promise<void> }
export interface PadHistoryOptions { /** what the kept stretches belong to: chain and pads */ name?: string; sizes?: number[]; settle?: number; loose?: number; windows?: number; staleMs?: number; restMs?: number; /** at least this long between the starts of two readings asked for "as it is now" */ gapMs?: number; now?: () => number }

interface Known { tokens: Set<string>; pools: Map<string, PadPool> }
const lanes = async <A, B>(list: readonly A[], n: number, f: (a: A) => Promise<B>): Promise<B[]> => {
  const out = new Array<B>(list.length); let k = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (k < list.length) { const i = k++; out[i] = await f(list[i]); } }));
  return out;
};

export function makePadHistory(src: PadSource, keeper: PadKeeper | null, o: PadHistoryOptions = {}) {
  const sizes = o.sizes ?? [36_000, 432_000]; // ten hours and five days of Ink's one-second blocks
  const settle = o.settle ?? 900, loose = o.loose ?? 300, abreast = o.windows ?? 4, staleMs = o.staleMs ?? 600_000, restMs = o.restMs ?? 3_000, gapMs = o.gapMs ?? 300, now = o.now ?? Date.now;
  let places: PadPlaces | null = null;
  let past: { book: PadBook; upTo: number } | null = null; // changed only between two passes, never while one is reading
  let view: { tail: PadBook; at: number; n: number } | null = null;
  let running: Promise<void> | null = null, queued: Promise<void> | null = null, count = 0, began = -Infinity;
  let refused: { at: number; why: unknown } | null = null;
  let edition = 0; // of the kept stretches: a kept history that does not add up is left behind, never repaired

  const knownOf = (b: PadBook): Known => ({ tokens: new Set(b.tokens.keys()), pools: new Map(b.pools) });
  const learn = (k: Known, b: PadBook) => { for (const t of b.tokens.keys()) k.tokens.add(t); for (const [id, p] of b.pools) k.pools.set(id, p); };

  /** Every log of the pad in [from, to]. `known` grows by the tokens launched and the pools opened on the way. */
  async function gather(from: number, to: number, known: Known, p: PadPlaces): Promise<PadLog[]> {
    const out: PadLog[] = [];
    for (let lo = from; lo <= to; lo += src.step * abreast) {
      const windows: [number, number][] = [];
      for (let a = lo; a <= to && windows.length < abreast; a += src.step) windows.push([a, Math.min(a + src.step - 1, to)]);
      const all = [...p.pads, ...p.venues, ...known.tokens], pools = [...known.pools.keys()];
      const got = (await Promise.all(windows.flatMap(([a, b]) => [
        src.logs({ address: all, topics: [[PAD_TOPIC.launched, PAD_TOPIC.curveTrade, PAD_TOPIC.opened, PAD_TOPIC.graduated, PAD_TOPIC.transfer]] }, a, b),
        ...(pools.length ? [src.logs({ address: [p.pm], topics: [[PAD_TOPIC.swap], pools] }, a, b)] : []),
      ]))).flat();
      // tokens launched and pools opened in these very blocks were not asked for: what they did since is read now
      const fresh = newcomers(got, known, p);
      if (fresh.pools.size) for (const [id, pool] of await src.pairs([...fresh.pools].map(([id, x]) => ({ id, token: x.token, venue: x.venue })))) known.pools.set(id, pool);
      if ([...fresh.pools.keys()].some((id) => !known.pools.has(id))) throw new Error("a pool's pair did not read");
      for (const t of fresh.tokens.keys()) known.tokens.add(t);
      const born = Math.min(...fresh.tokens.values()), opened = Math.min(...[...fresh.pools.values()].map((x) => x.block));
      const more = (await Promise.all(windows.flatMap(([a, b]) => [
        ...(b >= born && fresh.tokens.size ? [src.logs({ address: [...fresh.tokens.keys()], topics: [[PAD_TOPIC.transfer]] }, Math.max(a, born), b)] : []),
        ...(b >= opened && fresh.pools.size ? [src.logs({ address: [p.pm], topics: [[PAD_TOPIC.swap], [...fresh.pools.keys()]] }, Math.max(a, opened), b)] : []),
      ]))).flat();
      for (const l of got) out.push(l);
      for (const l of more) out.push(l);
    }
    return out;
  }

  /** `sure`: every trade in it has its wallet, so it may be kept for good. */
  async function boil(logs: PadLog[], known: Known, p: PadPlaces): Promise<{ book: PadBook; sure: boolean }> {
    const blocks = untimed(logs), times = blocks.length ? await src.times(blocks) : undefined;
    if (times && blocks.some((b) => !times.has(b))) throw new Error("a block's time did not read");
    const { book, unnamed } = digest(logs, known.pools, p, times);
    if (!unnamed.length) return { book, sure: true };
    const by = await src.signers([...new Set(unnamed.map((t) => t.txHash))]);
    let sure = true;
    for (const t of unnamed) { const s = by.get(t.txHash)?.toLowerCase(); if (s === undefined) sure = false; else if (!p.ours.has(s)) t.trader = s; }
    return { book, sure };
  }

  type Stretch = { from: number; size: number };
  const keyOf = (x: Stretch) => `${o.name ?? ""}:${edition}:${src.floor}:${x.from}:${x.size}`;
  const peek = async (x: Stretch): Promise<PadBook | null> => { try { const t = await keeper?.get(keyOf(x)); return t ? unpack(t) : null; } catch { return null; } };
  /** A finished stretch that was not kept yet: read, or added up from the smaller ones it is made of. */
  async function make(x: Stretch, known: Known, p: PadPlaces): Promise<{ book: PadBook; sure: boolean }> {
    const small = sizes[sizes.indexOf(x.size) - 1];
    let made: { book: PadBook; sure: boolean };
    if (small) {
      made = { book: emptyBook(), sure: true };
      const parts = Array.from({ length: x.size / small }, (_, k) => ({ from: x.from + k * small, size: small }));
      const had = await lanes(parts, 16, peek);
      for (let k = 0; k < parts.length; k++) {
        const one = had[k] ? { book: had[k]!, sure: true } : await make(parts[k], known, p);
        follow(made.book, one.book); learn(known, one.book); made.sure &&= one.sure;
      }
    } else made = await boil(await gather(x.from, x.from + x.size - 1, known, p), known, p);
    if (made.sure) await keeper?.put(keyOf(x), pack(made.book)).catch(() => {});
    return made;
  }

  let begun: { book: PadBook; upTo: number } | null = null; // how far a first reading got, should it fail on the way
  async function load(end: number, p: PadPlaces): Promise<{ book: PadBook; upTo: number }> {
    const s = (begun ??= { book: emptyBook(), upTo: src.floor - 1 }), known = knownOf(s.book);
    const list = cover(src.floor, end, sizes).filter((x) => x.from > s.upTo);
    const had = await lanes(list, 16, peek);
    for (let i = 0; i < list.length; i++) {
      const book = had[i] ?? (await make(list[i], known, p)).book;
      follow(s.book, book); learn(known, book);
      s.upTo = list[i].from + list[i].size - 1;
    }
    begun = null;
    return s;
  }

  async function pass(): Promise<void> {
    const at = now(), p = (places ??= await src.places()), head = await src.head();
    // a first reading, or one after a long sleep: start from the kept stretches
    if (!past || head - past.upTo > 2 * sizes[0] + settle) { past = await load(head - settle, p); view = null; }
    const mine = past, from = mine.upTo + 1, safe = head - loose, known = knownOf(mine.book);
    const logs = from <= head ? await gather(from, head, known, p) : [];
    const older = logs.filter((l) => Number(l.blockNumber) <= safe), newer = logs.filter((l) => Number(l.blockNumber) > safe);
    const [a, b] = await Promise.all([boil(older, known, p), boil(newer, known, p)]);
    // both at once, with nothing awaited in between: a reader never sees a block twice or not at all
    if (past !== mine) throw new Error("started over");
    if (safe >= from) { follow(mine.book, a.book); mine.upTo = safe; }
    view = { tail: b.book, at, n: ++count };
  }

  const start = (): Promise<void> => {
    began = now();
    return (running = pass().then(() => { refused = null; }, (e) => { refused = { at: now(), why: e }; throw e; }).finally(() => { running = null; }));
  };
  /** Read on unless what is held is at most `maxAgeMs` old. 0: as the chain is now, for a trade that has just landed. */
  function upToDate(maxAgeMs: number): Promise<void> {
    if (view && maxAgeMs > 0 && now() - view.at <= maxAgeMs) return Promise.resolve();
    // (a node that just refused is left alone for a moment: nobody waits through its refusals again)
    if (!running && refused && now() - refused.at < restMs) return Promise.reject(refused.why);
    if (maxAgeMs > 0) return running ?? start(); // one under way began a moment ago: near enough for a page
    // as the chain is now: a reading that begins after the question. However many ask, a few a second serve them all.
    if (queued) return queued;
    const wait = () => began + gapMs - now();
    if (!running && wait() <= 0) return start();
    return (queued = (async () => {
      do {
        await running?.catch(() => {});
        if (wait() > 0) await new Promise((r) => setTimeout(r, wait()));
      } while (running || wait() > 0);
      queued = null;
      return start();
    })());
  }

  const memo = new Map<string, { n: number; t: PadToken }>();
  return {
    /** A token's launch, balances and trades, or null when it is not one of the pad's. Throws when the chain did not
     *  answer and nothing recent is held. `n` changes with every reading; the lists belong to the reader of `n` only. */
    async read(address: string, maxAgeMs = 2_000): Promise<(PadToken & { n: number }) | null> {
      const token = address.toLowerCase();
      try { await upToDate(maxAgeMs); } catch (e) { if (!view || now() - view.at > staleMs) throw e; }
      if (!past || !view) throw new Error("the pad's history did not read");
      let hit = memo.get(token);
      if (!hit || hit.n !== view.n) {
        const t = tokenIn(past.book, view.tail, token);
        if (!t) return null;
        if (!whole(t)) {
          // more left a wallet than ever reached it: something was missed, so all of it is read again (three times at most)
          if (edition < 3) { edition++; past = null; view = null; memo.clear(); }
          throw new Error("transfers are missing");
        }
        memo.set(token, (hit = { n: view.n, t }));
      }
      return { ...hit.t, n: hit.n };
    },
  };
}
