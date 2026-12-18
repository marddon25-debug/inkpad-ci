/**
 * Bridge route choice, both directions (pure; shared by the APIs and their tests).
 *
 * Owner rule (2026-12-08, latest): GO FOR THE FASTEST. The default ("Recommended") is the fastest route, among routes
 * that leave the user within FASTEST_BAND (2%) of the most net received - a guard so a route that is a second faster
 * but costs a real slice of the money never becomes the default. Net = what lands after every fee and price impact,
 * minus gas paid outside the amount (gas lines in the breakdown). The route that lands the most is tagged
 * "Best price" so the user can take it with one tap; equal speeds go to the one that lands more.
 */

/** A route may be the default only when it lands within this share of the best net (2%). */
export const FASTEST_BAND = 0.02;

export interface RankableRoute {
  id: string;
  receive: string;
  receiveDecimals: number;
  inputUsd: number;
  outputUsd: number;
  seconds: number;
  tags: string[];
  /** Cost lines; `gas` ones are paid outside the amount received and are subtracted here. */
  breakdown?: { kind: string; usd: number }[];
}

/** Dollars per minute of waiting (kept for callers that show it; no longer part of the default). */
export const timeValuePerMin = (inputUsd: number) => Math.max(0.02, (inputUsd > 0 ? inputUsd : 0) * 0.0001);

const RANK_TAGS = new Set(["Best price", "Fastest", "Recommended"]);
const units = (r: RankableRoute) => Number(r.receive) / 10 ** r.receiveDecimals;
/** Gas paid outside the amount received (USD). */
export const gasUsdOf = (r: { breakdown?: { kind: string; usd: number }[] }) => (r.breakdown ?? []).reduce((a, l) => a + (l.kind === "gas" && l.usd > 0 ? l.usd : 0), 0);

/** Net value of each route in USD (received worth minus separately paid gas), or null when nothing is priced. */
export function netValues<T extends RankableRoute>(list: T[]): number[] | null {
  const priced = list.every((r) => r.outputUsd > 0);
  const ref = list.reduce((a, b) => (units(b) > units(a) ? b : a));
  const rate = ref.outputUsd > 0 && units(ref) > 0 ? ref.outputUsd / units(ref) : 0;
  if (!priced && !rate) return null;
  return list.map((r) => (priced ? r.outputUsd : units(r) * rate) - gasUsdOf(r));
}

/** Routes reordered (Recommended = fastest within the band first, then most net received) with fresh ranking tags. */
export function rankInto<T extends RankableRoute>(routes: T[]): T[] {
  if (!routes.length) return routes;
  const list = routes.map((r) => ({ ...r, tags: r.tags.filter((t) => !RANK_TAGS.has(t)) }));
  const nets = netValues(list);
  const val = new Map(list.map((r, i) => [r, nets ? nets[i] : units(r)]));
  const v = (r: T) => val.get(r)!;
  const top = Math.max(...list.map(v));
  const inBand = list.filter((r) => v(r) >= top - Math.abs(top) * FASTEST_BAND);
  const rec = inBand.reduce((a, b) => (b.seconds < a.seconds || (b.seconds === a.seconds && v(b) > v(a)) ? b : a));
  const best = list.reduce((a, b) => (v(b) > v(a) || (v(b) === v(a) && b.seconds < a.seconds) ? b : a));
  const fastest = list.reduce((a, b) => (b.seconds < a.seconds || (b.seconds === a.seconds && v(b) > v(a)) ? b : a));
  rec.tags.unshift("Recommended");
  if (list.length > 1) {
    if (best !== rec) best.tags.push("Best price");
    if (fastest !== rec) fastest.tags.push("Fastest");
  }
  const rest = list.filter((r) => r !== rec).sort((a, b) => v(b) - v(a) || a.seconds - b.seconds);
  return [rec, ...rest];
}

/** After the chosen route fails to build or its quote expired: a fresh plan without that route, best first. */
export function fallbackRoutes<T extends RankableRoute>(fresh: T[], failedId: string): T[] {
  return rankInto(fresh.filter((r) => r.id !== failedId));
}

/** The client's fallback on an already ranked list (the server's): drop the route that failed, the next best leads and
 *  carries "Recommended". */
export function withoutRoute<T extends { id: string; tags?: string[] }>(routes: T[], failedId: string): T[] {
  const rest = routes.filter((r) => r.id !== failedId).map((r) => ({ ...r, tags: (r.tags ?? []).filter((t) => t !== "Recommended") }));
  if (rest.length) rest[0] = { ...rest[0], tags: ["Recommended", ...(rest[0].tags ?? [])] };
  return rest;
}

/** "about 18 min" / "under a minute": the plain arrival time shown next to what you receive. */
export function etaText(seconds: number): string {
  if (!(seconds > 0) || !Number.isFinite(seconds)) return "-";
  if (seconds < 60) return "under a minute";
  return `about ${Math.max(1, Math.round(seconds / 60))} min`;
}

/**
 * A short-lived memo with in-flight sharing: the same plan asked twice in a few seconds (typing
 * pauses, a re-render, two tabs) costs one round of provider calls. Failures are never cached.
 */
export function memo<T>(ttlMs: number, max = 500) {
  const done = new Map<string, { at: number; v: T }>();
  const flying = new Map<string, Promise<T>>();
  return (key: string, fn: () => Promise<T>, now = Date.now()): Promise<T> => {
    const hit = done.get(key);
    if (hit && now - hit.at < ttlMs) return Promise.resolve(hit.v);
    const f = flying.get(key);
    if (f) return f;
    const p = fn().then(
      (v) => {
        flying.delete(key);
        if (done.size >= max) done.delete(done.keys().next().value as string);
        done.set(key, { at: Date.now(), v });
        return v;
      },
      (e) => {
        flying.delete(key);
        throw e;
      },
    );
    flying.set(key, p);
    return p;
  };
}

/** A rejection after `ms`, so one stalled provider can't hold a request open. */
export function withDeadline<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timer = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(Object.assign(new Error(message), { status: 503, expose: true })), ms);
  });
  return Promise.race([p, timer]).finally(() => clearTimeout(t));
}
