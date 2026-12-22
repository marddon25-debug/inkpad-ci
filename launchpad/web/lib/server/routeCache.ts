import "server-only";
import { swr } from "./swr";

// Response-level stale-while-revalidate for PUBLIC GET routes (no cookies, no per-user answer): identical
// requests within `freshMs` share one answer, a stale one (up to `staleMs`) is served while ONE refresh runs,
// and only a cold key waits. Only 200s are kept; errors are passed through and retried next time.
/** Set on a 200 whose answer is known to be incomplete: it is passed on, never kept. */
export const PART_HEADER = "x-part-read";
type Snap = { status: number; body: string; headers: [string, string][] };

/** The cache key: the path and its query, sorted. With `params` (the names the route actually reads), any other
 *  param is left out, so junk params (?z=1, ?z=2, ...) share one entry instead of each holding its own copy
 *  (audit 2026-12-07 HIGH-2). */
export function routeCacheKey(url: string, params?: readonly string[]): string {
  const u = new URL(url);
  const keep = ([k]: [string, string]) => k !== "_" && (!params || params.includes(k));
  return `route:${u.pathname}?${[...u.searchParams].filter(keep).sort().map(([k, v]) => `${k}=${v}`).join("&")}`;
}

export async function cachedGET(req: Request, freshMs: number, staleMs: number, produce: (req: Request) => Promise<Response>, params?: readonly string[]): Promise<Response> {
  const key = routeCacheKey(req.url, params);
  let uncached: Response | null = null;
  const snap = await swr<Snap>(key, freshMs, staleMs, async () => {
    const r = await produce(req);
    // Only JSON 200s are kept (images and other bodies pass straight through, unread).
    if (r.status !== 200 || r.headers.has(PART_HEADER) || !(r.headers.get("content-type") ?? "").includes("json")) { uncached = r; throw new Error("not cacheable"); }
    return { status: r.status, body: await r.text(), headers: [...r.headers.entries()].filter(([k]) => k !== "content-length") };
  }).catch(() => null);
  if (snap) return new Response(snap.body, { status: snap.status, headers: snap.headers });
  return uncached ?? produce(req);
}
