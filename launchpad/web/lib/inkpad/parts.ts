// The parts of a page that are fetched when they are needed (the trade box, the chart, the wallet's window), and what becomes of
// the page when one does not come.
import { withBase } from "@/lib/basePath";

/** Whether that is what went wrong: a part did not come. In the words of the build's own loader, which has asked twice by then,
 *  and of the browsers. */
export function partMissing(e: unknown): boolean {
  const x = (e ?? {}) as { name?: unknown; message?: unknown };
  return x.name === "ChunkLoadError" || /failed to load chunk|loading (?:css )?chunk|dynamically imported module|importing a module script/i.test(String(x.message ?? ""));
}

/** Whether the site's server answers, which says that the line is there. */
export const serverAnswers = (): Promise<boolean> => fetch(withBase("/api/health"), { cache: "no-store", signal: AbortSignal.timeout(8_000) }).then((r) => r.ok, () => false);
/** Waits until it does, asking again every `pause` ms. false: nobody waits for it any more. */
export async function untilBack(left: () => boolean, answers = serverAnswers, pause = 2_000): Promise<boolean> {
  for (;;) {
    if (left()) return false;
    if (await answers()) return !left();
    await new Promise((r) => setTimeout(r, pause));
  }
}

/** Fetches a part. Without a line it waits for one, and the part's place keeps its outline: React keeps a part that once said no
 *  as gone for good, and the page would break with it. One that does not come although the server answers is asked for three
 *  times; then it is gone, most likely with the version of the site this page is from (InkCrash loads the page anew). */
export async function part<T>(load: () => Promise<T>, answers = serverAnswers, pause = 2_000): Promise<T> {
  for (let n = 1; ; n++) {
    try { return await load(); } catch (e) { if (!partMissing(e) || n >= 3) throw e; }
    await untilBack(() => false, answers, pause);
    if (n > 1) await new Promise((r) => setTimeout(r, pause));
  }
}

type Store = () => Pick<Storage, "getItem" | "setItem">;
const KEY = "inklauncher:loaded-again", REST_MS = 60_000;
/** Whether the page has loaded itself anew within the last minute: a file that is gone for good must not have it go round for
 *  ever. A browser that keeps nothing cannot say, and is taken as if it had. */
export function justLoaded(store: Store, now = Date.now()): boolean {
  try { return now - Number(store().getItem(KEY) ?? 0) < REST_MS; } catch { return true; }
}
/** Notes that it does so now. false: it could not be noted. */
export function noteLoading(store: Store, now = Date.now()): boolean {
  try { store().setItem(KEY, String(now)); return true; } catch { return false; }
}
