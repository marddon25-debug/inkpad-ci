import "server-only";
// TEK applications, the server half (rules: lib/starknet/tekApply.ts). A queue in the app's data store that only
// STARKPad's owner account reads and clears. Nothing here publishes: the public TEK answer (lib/server/starknet/tek.ts)
// never reads this key. A project goes live only through the owner's own signed Soon write or a vetting mark.
import { randomBytes } from "node:crypto";
import { kvMutate, kvRead } from "../kv";
import { V2 } from "../../starknet/v2";
import { holderKey } from "../../starknet/holder";
import { APPLY_QUEUE_MAX, cleanApplication, type StoredApplication } from "../../starknet/tekApply";

export const APPLY_KEY = "starknet:tek-apply:v1";
type Blob = Record<string, StoredApplication>;
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
export const isTekOwner = (a: string) => !!a && !!holderKey(a) && holderKey(a) === holderKey(V2.platformRecipient);

/** Stores one application in the review queue. Throws 400 on a malformed form, 429 when the queue is full. */
export async function submitApplication(body: unknown, now: () => number = Date.now): Promise<{ id: string }> {
  const app = cleanApplication(body);
  const id = randomBytes(9).toString("hex");
  const stored: StoredApplication = { ...app, id, at: now() };
  const res = await kvMutate<Blob, "ok" | "full">(APPLY_KEY, () => ({}), (cur) => {
    if (Object.keys(cur).length >= APPLY_QUEUE_MAX) return { result: "full" };
    return { next: { ...cur, [id]: stored }, result: "ok" };
  });
  if (res === "full") throw bad("The review queue is full right now. Try again later.", 429);
  return { id };
}

/** The queue, newest first. null = the store didn't answer. */
export async function listApplications(): Promise<StoredApplication[] | null> {
  const r = await kvRead<Blob>(APPLY_KEY, {}).catch(() => ({ v: {} as Blob, read: false }));
  if (!r.read) return null;
  return Object.values(r.v ?? {}).filter((a) => a && typeof a.id === "string").sort((a, b) => b.at - a.at);
}

/** Removes one application from the queue (after the owner used or rejected it). */
export async function dismissApplication(idIn: unknown): Promise<boolean> {
  const id = typeof idIn === "string" && /^[0-9a-f]{18}$/.test(idIn) ? idIn : "";
  if (!id) throw bad("not an application id");
  return kvMutate<Blob, boolean>(APPLY_KEY, () => ({}), (cur) => {
    if (!cur[id]) return { result: false };
    const next = { ...cur };
    delete next[id];
    return { next, result: true };
  });
}
