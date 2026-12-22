// Who holds an Ink token and when it was made, counted from its own Transfer logs. Ink's explorer refuses reads from
// servers (a browser check in front of its API, seen 2026-12-22: the live site lost every holder count and launch time),
// so the site counts for itself. One pass over the log windows covers every token asked for at once; what was counted is
// kept, and a later read adds the new blocks only.
//
// Pure apart from the reads it is handed. Tested in scripts/inkpad-holders.test.mjs.

export interface InkMove { token: string; from: string; to: string; value: bigint; block: bigint; time: number | null }

export interface InkMoveSource {
  head(): Promise<bigint>;
  /** Every Transfer of these tokens in [from, to], both ends included. Throws when the node did not answer for the whole
   *  window: a window left out would be a wrong balance for good. */
  moves(tokens: string[], from: bigint, to: bigint): Promise<InkMove[]>;
  /** The first block a token exists in, or null when it could not be told. Asked only when starting from `floor` would
   *  read many windows for nothing. */
  firstBlock(token: string): Promise<bigint | null>;
  /** No token of the pad is older than this block. */
  floor: bigint;
  /** Blocks in one log window. */
  step: bigint;
}

export interface InkHeld {
  /** Every address with a balance, largest first (raw units). The pad, the pool and the like are still in it. */
  holders: { address: string; raw: bigint }[];
  /** The block and time of the token's first transfer: the mint in its launch transaction. */
  born: { block: bigint; time: number | null };
}

interface Page { next: bigint; bal: Map<string, bigint>; born: InkHeld["born"] | null; /** when it last reached the head */ at: number }

const ZERO = "0x0000000000000000000000000000000000000000";
const MANY_WINDOWS = 40n; // about four days of Ink's one-second blocks
const KEEP_TOKENS = 400;

export interface InkBookOptions { lanes?: number; freshMs?: number; staleMs?: number; joinMs?: number; now?: () => number }

/** `read(token)` answers the token's holders as of a moment ago, or null when the chain could not be read to the end. */
export function makeHolderBook(src: InkMoveSource, o: InkBookOptions = {}): { read(token: string): Promise<InkHeld | null> } {
  const lanes = o.lanes ?? 8, freshMs = o.freshMs ?? 12_000, staleMs = o.staleMs ?? 600_000, joinMs = o.joinMs ?? 15, now = o.now ?? Date.now;
  const pages = new Map<string, Page>();
  let waiting = new Map<string, Promise<void>>();
  let last: Promise<unknown> = Promise.resolve();

  const isFresh = (t: string) => { const p = pages.get(t); return !!p && p.at > 0 && now() - p.at <= freshMs; };

  async function pass(asked: string[]): Promise<void> {
    const tokens = asked.filter((t) => !isFresh(t)); // the pass before this one may just have counted it
    if (tokens.length === 0) return;
    const head = await src.head();
    const fresh = tokens.filter((t) => !pages.has(t));
    const far = (head - src.floor) / src.step > MANY_WINDOWS && fresh.length <= 4;
    await Promise.all(fresh.map(async (t) => {
      const first = far ? await src.firstBlock(t).catch(() => null) : null;
      pages.set(t, { next: first !== null && first > src.floor ? first : src.floor, bal: new Map(), born: null, at: 0 });
    }));
    const mine = tokens.map((t) => [t, pages.get(t)!] as const);
    let at = mine.reduce((lo, [, p]) => (p.next < lo ? p.next : lo), head + 1n);
    while (at <= head) {
      const windows: [bigint, bigint][] = [];
      for (let lo = at; lo <= head && windows.length < lanes; lo += src.step) windows.push([lo, lo + src.step - 1n < head ? lo + src.step - 1n : head]);
      const end = windows[windows.length - 1][1];
      // (a token already counted past a window is left out of it)
      const got = (await Promise.all(windows.map(([lo, hi]) => src.moves(mine.filter(([, p]) => p.next <= hi).map(([t]) => t), lo, hi)))).flat();
      got.sort((a, b) => (a.block < b.block ? -1 : a.block > b.block ? 1 : 0));
      for (const m of got) {
        const p = pages.get(m.token.toLowerCase());
        if (!p || m.block < p.next) continue; // counted in an earlier pass
        if (!p.born) p.born = { block: m.block, time: m.time };
        const f = m.from.toLowerCase(), t = m.to.toLowerCase();
        if (f !== ZERO) p.bal.set(f, (p.bal.get(f) ?? 0n) - m.value);
        if (t !== ZERO) p.bal.set(t, (p.bal.get(t) ?? 0n) + m.value);
      }
      // the stretch is whole for every token in it: the count so far is kept even if a later one fails
      for (const [, p] of mine) if (p.next <= end) p.next = end + 1n;
      at = end + 1n;
    }
    for (const [t, p] of mine) {
      for (const [a, b] of p.bal) {
        if (b === 0n) p.bal.delete(a);
        // more left a wallet than ever reached it: transfers are missing, so the whole count is started over
        else if (b < 0n) { pages.delete(t); throw new Error("transfers are missing"); }
      }
      if (p.next > head) p.at = now();
    }
    while (pages.size > KEEP_TOKENS) pages.delete(pages.keys().next().value!);
  }

  /** Tokens asked for within the same few milliseconds share one pass, and passes run one after another. */
  function join(token: string): Promise<void> {
    const hit = waiting.get(token);
    if (hit) return hit;
    if (waiting.size === 0) {
      const batch = waiting;
      const run = Promise.all([last.catch(() => {}), new Promise((r) => setTimeout(r, joinMs))]).then(() => {
        if (waiting === batch) waiting = new Map();
        return pass([...batch.keys()]);
      });
      last = run.catch(() => {});
      batch.set(token, run);
      return run;
    }
    const run = waiting.values().next().value as Promise<void>;
    waiting.set(token, run);
    return run;
  }

  return {
    async read(tokenIn) {
      const token = tokenIn.toLowerCase();
      if (!isFresh(token)) await join(token).catch(() => {});
      const done = pages.get(token);
      if (!done || !done.born || done.at === 0 || now() - done.at > staleMs) return null;
      return {
        holders: [...done.bal].filter(([, raw]) => raw > 0n).map(([address, raw]) => ({ address, raw })).sort((a, b) => (b.raw > a.raw ? 1 : b.raw < a.raw ? -1 : 0)),
        born: done.born,
      };
    },
  };
}
