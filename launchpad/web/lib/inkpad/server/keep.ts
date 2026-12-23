import "server-only";
// Things that never change once they are known (a finished stretch of the chain), kept in Next's own data cache: a file under
// `next start`, the shared store on Vercel, where it outlives both the server and the release. The routes that ask forbid
// caching, rightly: an old price is worse than none. What is kept here cannot get old, so it is asked for outside the
// request and its rule.
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { unstable_cache } from "next/cache";
import { workAsyncStorage } from "next/dist/server/app-render/work-async-storage.external";
import { workUnitAsyncStorage } from "next/dist/server/app-render/work-unit-async-storage.external";

export interface Keeper { /** null = not kept */ get(key: string): Promise<string | null>; put(key: string, text: string): Promise<void> }
const TOO_BIG = 1_900_000; // the store takes 2 MB
const missing = new Error("not kept");

export function keepFor(what: string): Keeper {
  const kept = (key: string, make: () => Promise<string>): Promise<string> => {
    // (the function's own text is part of the store's key: given a fixed one, a new build still finds what the last one kept)
    const run = Object.assign(make, { toString: () => `ink-${what}` });
    return workAsyncStorage.exit(() => workUnitAsyncStorage.exit(() => unstable_cache(run, [`ink-${what}`, key], { revalidate: false })()));
  };
  return {
    async get(key) {
      try { return inflateRawSync(Buffer.from(await kept(key, async () => { throw missing; }), "base64")).toString("utf8"); }
      catch (e) { if (e !== missing) console.warn(`[ink] kept ${what} unread:`, (e as Error)?.message); return null; }
    },
    async put(key, text) {
      const small = deflateRawSync(text).toString("base64");
      if (small.length > TOO_BIG) return;
      try { await kept(key, async () => small); } catch (e) { console.warn(`[ink] ${what} not kept:`, (e as Error)?.message); }
    },
  };
}
