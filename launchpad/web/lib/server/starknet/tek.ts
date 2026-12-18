import "server-only";
// "TEK & Soon", the server half (pure rules: lib/starknet/tek.ts). The full list (vetted projects from the owner's
// vetting list + the owner's Soon entries) is answered ONLY to a wallet that proved itself with its own signature
// (x-sn-cond-auth: bound to the address, expires within 45 min, lib/server/starknet/conditions.ts) AND holds at least
// STARKPAD_TEK_MIN_BPS of $STARKPAD (balance via lib/server/starknet/holder.ts, cached <= 60 s, fail closed), or to
// STARKPad's owner account (it edits the list). Everyone else gets the teaser: counts only. Soon writes are owner-only,
// signed exactly like vetting (SNIP-12 verified by V2.platformRecipient's account contract, clock skew, no replay).
import { kvMutate, kvRead } from "../kv";
import { V2 } from "../../starknet/v2";
import { PROFILE_CLOCK_SKEW } from "../../starknet/profile";
import { holderKey, meetsThreshold } from "../../starknet/holder";
import { SOON_MAX, cleanSoon, soonId, sortSoon, soonTypedData, tekMinBps, tekTeaser, tekThresholdRaw, type SoonEntry, type SoonStored, type TekFull, type TekTeaser, type TekVetted } from "../../starknet/tek";
import { verifyStarknetTyped } from "../communityVerify";
import { VET_KEY, vetSince, type VetEntry } from "./vetting";

export const SOON_KEY = "starknet:tek-soon:v1";
type SoonBlob = Record<string, SoonStored>;
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const minBps = () => tekMinBps(process.env.STARKPAD_TEK_MIN_BPS);
const isOwner = (a: string) => !!a && holderKey(a) === holderKey(V2.platformRecipient);

/** The full list, newest first. null = the store didn't answer. */
export async function tekFull(launch?: (token: string) => Promise<{ token: string; symbol: string; name: string; profile?: { description?: string; website?: string; x?: string; telegram?: string; image?: string } } | null>): Promise<TekFull | null> {
  const [vr, sr] = await Promise.all([
    kvRead<Record<string, VetEntry>>(VET_KEY, {}).catch(() => ({ v: {}, read: false })),
    kvRead<SoonBlob>(SOON_KEY, {}).catch(() => ({ v: {}, read: false })),
  ]);
  if (!vr.read && !sr.read) return null;
  const get = launch ?? (async (t: string) => (await import("./launches")).getLaunch(t));
  const marks = Object.entries(vr.v ?? {}).filter(([, e]) => e?.vetted).sort((a, b) => vetSince(b[1]) - vetSince(a[1])).slice(0, 30);
  const vetted = (await Promise.all(marks.map(async ([t, e]): Promise<TekVetted | null> => {
    const l = await get(t).catch(() => null);
    if (!l) return null;
    // live-contract audit H-1: a launch whose LP isn't effectively locked is kept off the list
    if ("pool" in l && (await (await import("./lpLock")).lpLockOf(l as Parameters<typeof import("./lpLock").lpLockOf>[0]).catch(() => "unknown")) === "not-effective") return null;
    const p = l.profile ?? {};
    return { token: l.token, symbol: l.symbol, name: l.name, note: String(e.note ?? ""), since: vetSince(e) || 0, description: p.description ?? "", website: p.website ?? "", x: p.x ?? "", telegram: p.telegram ?? "", logo: p.image ? (/^https:\/\//.test(p.image) ? p.image : `/api/starknet/launches?image=${l.token}`) : "" };
  }))).filter((v): v is TekVetted => !!v);
  // vetted upcoming projects first, then newest first
  const soon = sortSoon(Object.values(sr.v ?? {}).filter((e): e is SoonEntry & { at: number } => !!e && !e.removed));
  return { vetted, soon };
}

export interface TekDeps {
  /** The request carries the wallet's own fresh signature for `address`. May throw (503). */
  authorized: (address: string) => Promise<boolean>;
  /** Raw $STARKPAD balance, null on error. */
  balance: (address: string) => Promise<bigint | null>;
  full: () => Promise<TekFull | null>;
}

/**
 * The answer for one request. No address: the teaser (200). An address without its signature: 401 + teaser. Signed but
 * under the bar (or the balance read failed): 403 + teaser. Signed holder (or the owner): 200 + the full list.
 */
export async function tekAnswer(addressIn: unknown, deps: TekDeps): Promise<{ status: number; body: { teaser: TekTeaser; access: "none" | "unsigned" | "below" | "holder" | "owner"; full?: TekFull; error?: string } }> {
  const bps = minBps();
  const full = await deps.full();
  const teaser = tekTeaser(full, bps);
  const address = holderKey(addressIn);
  if (!address) return { status: 200, body: { teaser, access: "none" } };
  if (!(await deps.authorized(address))) return { status: 401, body: { teaser, access: "unsigned", error: "Sign with your Starknet wallet to enter." } };
  if (isOwner(address)) return { status: 200, body: { teaser, access: "owner", full: full ?? { vetted: [], soon: [] } } };
  let bal: bigint | null = null;
  try { bal = await deps.balance(address); } catch { bal = null; }
  if (!meetsThreshold(bal, tekThresholdRaw(bps))) return { status: 403, body: { teaser, access: "below", error: `Hold ${teaser.thresholdTokens} $STARKPAD to enter.` } };
  return { status: 200, body: { teaser, access: "holder", full: full ?? { vetted: [], soon: [] } } };
}

export interface SoonDeps {
  verify: (address: string, typed: unknown, signature: unknown) => Promise<boolean | "unreachable">;
  now: () => number;
}
const realDeps: SoonDeps = { verify: verifyStarknetTyped, now: Date.now };

/** Adds / edits (`entry`) or removes (`remove: true`, `id`) a Soon entry. Owner-only: V2.platformRecipient's signature. */
export async function setSoon(r: { entry?: unknown; id?: unknown; remove?: unknown; at: unknown; signature: unknown }, deps: SoonDeps = realDeps): Promise<SoonStored> {
  const remove = r.remove === true;
  const entry = remove ? null : cleanSoon(r.entry);
  const id = entry ? entry.id : soonId(r.id);
  if (!id) throw bad("not a Soon id");
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(deps.now() - at) > PROFILE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  const ok = await deps.verify(V2.platformRecipient, soonTypedData(id, entry, at), r.signature);
  if (ok === "unreachable") throw bad("couldn't reach Starknet to check your signature - try again", 503);
  if (ok !== true) throw bad("only STARKPad's owner can edit Soon", 403);
  const stored: SoonStored = entry ? { ...entry, at } : { id, at, removed: true };
  const res = await kvMutate<SoonBlob, "ok" | "old" | "full">(SOON_KEY, () => ({}), (cur) => {
    const prev = cur[id];
    if (prev && at <= prev.at) return { result: "old" };
    if (entry && !prev && Object.values(cur).filter((e) => !e.removed).length >= SOON_MAX) return { result: "full" };
    return { next: { ...cur, [id]: stored }, result: "ok" };
  });
  if (res === "old") throw bad("that change is older than the current one");
  if (res === "full") throw bad(`at most ${SOON_MAX} Soon entries`);
  return stored;
}
