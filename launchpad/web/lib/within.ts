import { INKPAD_SITE } from "./inkpad/site";

/** A read that never ends is given up. Before Node 22.23.4 a fetch whose time limit strikes while a compressed answer is
 *  being unpacked stays open for ever; where many share one read ("one at a time"), all of them then wait with it until that
 *  server is replaced. The read itself may go on: only nobody waits for it any more. */
export function within<T>(read: Promise<T>, ms: number, what = "The read"): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    read,
    new Promise<never>((_, no) => { timer = setTimeout(() => no(Object.assign(new Error(`${what} did not answer in time.`), { name: "TimeoutError", status: 503 })), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** The same for a store many callers wait at, on INK Launcher alone: the other sites' long scans may take their minutes. */
export const shared = <T>(read: Promise<T>): Promise<T> => (INKPAD_SITE ? within(read, 25_000) : read);

/** A new answer when it comes within `ms`, else (or when the read fails) the one already held. */
export const orHeld = <T>(read: Promise<T>, held: T, ms: number): Promise<T> => within(read, ms).catch(() => held);
