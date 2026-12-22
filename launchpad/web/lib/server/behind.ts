import "server-only";
import { after } from "next/server";

/** Work that goes on behind an answer already given (a refresh, a cache being filled). A host that stops a server between
 *  requests is told to let it finish: left alone it stood still until the next visitor came, who then got the old answer
 *  once more. Elsewhere it simply runs. It never fails the answer: nobody waits for it. */
export function behind(work: Promise<unknown>): void {
  const done = work.then(() => {}, () => {});
  try {
    after(() => done);
  } catch {
    /* not inside a request (start-up, a test): it runs on by itself */
  }
}
