// A launch stands in every open list a few seconds after it landed. The site's own list is asked for twice a minute and comes
// through the CDN, so it can be most of a minute old. The pad writes each launch down on the chain, and the visitor's browser
// asks for that itself while the page is on screen: two small questions in one request, every five seconds. What turns up is
// asked of the site by its own address (one answer for all visitors) and stands in the lists until the list has it too.
//
// Everything it needs is handed to it. Tested in scripts/inkpad-launched.test.mjs.

/** The pad's `Launched(address indexed token, ...)`, as lib/inkpad/padBook.ts reads it. */
export const LAUNCHED = "0xd4eb40935b542974462954243dae28acb8ada086bd9de886a071544679accd8e";
/** Between two looks; how far the first one goes back (blocks are seconds here: longer than any copy of the list lives); how
 *  long a launch is kept for a list that does not have it. */
const LAP_MS = 5_000, BACK = 120, OVERLAP = 3, KEEP_MS = 600_000, TRIES = 5;
const hex = (n: number) => `0x${n.toString(16)}`, low = (a: string) => a.toLowerCase();

export interface LaunchWatch<T> {
  /** for useSyncExternalStore: it looks only while somebody listens and the page is on screen */ on: (tell: () => void) => () => void;
  edition: () => number;
  /** the list with the launches it lacks in front of it, the newest first; the very same list when it lacks none */ into: (rows: T[]) => T[];
}
export function launchWatch<T extends { address: string }>(o: {
  pads: readonly string[];
  /** several questions in one request; what stayed without an answer is null (one node after the other is tried) */ nodes: readonly ((q: { method: string; params: unknown[] }[]) => Promise<unknown[]>)[];
  /** the token as the site knows it, null while it does not */ token: (address: string) => Promise<T | null>;
}): LaunchWatch<T> {
  const heard = new Set<() => void>(), found = new Map<string, { at: number; row: T | null }>();
  let edition = 0, timer: ReturnType<typeof setTimeout> | null = null, from = 0, at = 0, broke = 0, turn = 0;
  const shown = () => typeof document === "undefined" || document.visibilityState !== "hidden";
  const tell = () => { edition++; for (const f of [...heard]) f(); };

  const look = async (address: string, n = 0): Promise<void> => {
    const row = await o.token(address).catch(() => null), f = found.get(address);
    if (!f || f.row) return;
    if (row) { f.row = row; return tell(); }
    // (the site's node is a block or two behind the one that told of it)
    if (n + 1 < TRIES) setTimeout(() => void look(address, n + 1), 1_500 * (n + 1)); else found.delete(address);
  };
  const lap = async (): Promise<void> => {
    const mine = ++turn, over = () => mine !== turn || !heard.size;
    if (timer) clearTimeout(timer);
    timer = null;
    if (!heard.size || !shown()) return;
    const away = Date.now() - at > 60_000;
    at = Date.now();
    try {
      const node = o.nodes[broke % o.nodes.length];
      if (!from || away) { const [head] = await node([{ method: "eth_blockNumber", params: [] }]); if (over()) return; if (typeof head !== "string") throw new Error("no answer"); from = Math.max(0, Number(head) - BACK); }
      const [head, logs] = await node([{ method: "eth_blockNumber", params: [] }, { method: "eth_getLogs", params: [{ address: o.pads, topics: [LAUNCHED], fromBlock: hex(from), toBlock: "latest" }] }]);
      if (over()) return;
      if (typeof head !== "string" || !Array.isArray(logs)) throw new Error("no answer");
      broke = 0;
      from = Math.max(from, Number(head) + 1 - OVERLAP);
      for (const [a, f] of found) if (Date.now() - f.at > KEEP_MS) found.delete(a);
      for (const l of logs as { topics?: string[] }[]) {
        const a = l.topics?.[1] ? low(`0x${l.topics[1].slice(-40)}`) : "";
        if (a && !found.has(a)) { found.set(a, { at: Date.now(), row: null }); void look(a); }
      }
    } catch { if (over()) return; broke++; }
    timer = setTimeout(() => void lap(), Math.min(60_000, LAP_MS * 2 ** Math.min(broke, 4)));
  };
  const back = () => { if (shown() && Date.now() - at >= LAP_MS) void lap(); };
  return {
    on: (f) => {
      heard.add(f);
      if (heard.size === 1) { if (typeof document !== "undefined") document.addEventListener("visibilitychange", back); void lap(); }
      return () => { heard.delete(f); if (heard.size) return; turn++; if (timer) clearTimeout(timer); timer = null; if (typeof document !== "undefined") document.removeEventListener("visibilitychange", back); };
    },
    edition: () => edition,
    into: (rows) => {
      if (!found.size) return rows;
      const has = new Set(rows.map((r) => low(r.address))), more = [...found].flatMap(([a, f]) => (f.row && !has.has(a) ? [f.row] : [])).reverse();
      return more.length ? [...more, ...rows] : rows;
    },
  };
}
