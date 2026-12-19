import "server-only";
// STARKPad's curated "Vetted" list (owner 2026-12-07): one KV blob, token -> { vetted, note, at }. Written ONLY with
// STARKPad's owner signature, checked exactly as the KYC mark is (launches.ts setKyc): SNIP-12 typed data verified by
// V2.platformRecipient's own account contract (verifyStarknetTyped, fails closed), within PROFILE_CLOCK_SKEW, and newer
// than the token's last mark (no replay). Only STARKPad launches can be vetted. A removal is kept as `vetted: false`
// with its time, so an older "vet" signature can't be replayed after it. Board order: lib/starknet/vetting.ts.
import { kvMutate, kvRead } from "../kv";
import { snAddress } from "../../starknet/encode";
import { V2 } from "../../starknet/v2";
import { PROFILE_CLOCK_SKEW } from "../../starknet/profile";
import { cleanVetNote, launchKind, vetTypedData, type VetChecklist } from "../../starknet/vetting";
import { protectedLookalike, tickerShapes } from "../../starknet/tokenSearch";
import { verifyStarknetTyped } from "../communityVerify";
import { holderPreviewHours, vetVisible } from "../../starknet/holder";
import { getLaunch, listLaunches, type StarknetLaunch } from "./launches";
import { lastMarket } from "./market";
import { soonCarryOver, type SoonStored } from "../../starknet/tek";

/** lib/server/starknet/tek.ts SOON_KEY (repeated here: tek.ts imports this file). */
const SOON_KEY_FOR_CARRY = "starknet:tek-soon:v1";

export const VET_KEY = "starknet:vetted:v1";
/** Outside tokens the owner badged "Vetted" by name (owner 2026-12-19, STARKStock only: "go for it"). Explicit on
 *  purpose: never the whole STARKs Ecosystem list (STARKPerps must never read as reviewed by the STARKPad team). */
// owner 2026-12-19: "no need to show these: Vetted by STARKPad team, SAFU for starkstock": the list is empty again;
// $STARKSTOCK keeps only its STARKs Ecosystem tag (lib/starknet/featuredTokens.ts).
export const OWNER_VETTED: readonly string[] = [];
/** The note those badges carry (vettedMap). */
export const ECOSYSTEM_VET_NOTE = "STARKs Ecosystem project";
const vetKey = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };
/** `at`: the last signed mark (replay guard); `since`: when it was first vetted (a note edit keeps it), which starts the
 *  holders' early window. */
export interface VetEntry { vetted: boolean; note: string; at: number; since?: number }
type VetBlob = Record<string, VetEntry>;
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** When a vet mark becomes public: the first vetting, not a later note edit. */
export const vetSince = (e: { at?: unknown; since?: unknown }) => Number(e.since ?? e.at);

/** The PUBLIC vetted tokens (token -> note), for the board: a mark newer than STARKPAD_HOLDER_PREVIEW_HOURS (default 24)
 *  is held back ($STARKPAD holders see it first: app/api/starknet/holder ?preview=1). The owner panel reads the blob
 *  itself (vettingRows) and sees every mark. null = the store didn't answer (the board then shows no badges). */
export async function vettedMap(now = Date.now(), hours = holderPreviewHours(process.env.STARKPAD_HOLDER_PREVIEW_HOURS)): Promise<Record<string, { note: string }> | null> {
  const [got, soon] = await Promise.all([
    kvRead<VetBlob>(VET_KEY, {}).catch(() => ({ v: {} as VetBlob, read: false })),
    // vetted upcoming projects (TEK & Soon) carry over to their linked contract once live (lib/starknet/tek.ts)
    kvRead<Record<string, SoonStored>>(SOON_KEY_FOR_CARRY, {}).catch(() => ({ v: {} as Record<string, SoonStored>, read: false })),
  ]);
  if (!got.read) return null;
  const out: Record<string, { note: string }> = {};
  for (const [t, e] of Object.entries(got.v ?? {})) if (e?.vetted && vetVisible(vetSince(e), false, now, hours)) out[t] = { note: String(e.note ?? "") };
  if (soon.read) Object.assign(out, soonCarryOver(Object.values(soon.v ?? {}), got.v ?? {}, (at) => vetVisible(at, false, now, hours)));
  // OWNER_VETTED (STARKStock) is vetted too, unless the owner's own list marks it (an owner un-vet, vetted:false, wins).
  // Public at once: the entry is { note } like every other (no time; vetVisible only gates the owner's own marks above,
  // and every reader, vetLookup / splitSections / splitTableRows, sorts by activity, never by a vet time).
  const marked = new Set(Object.keys(got.v ?? {}).map(vetKey));
  for (const t of OWNER_VETTED) if (!marked.has(vetKey(t)) && !Object.keys(out).some((k) => vetKey(k) === vetKey(t))) out[t] = { note: ECOSYSTEM_VET_NOTE };
  return out;
}

export interface VetDeps {
  launch: (token: string) => Promise<StarknetLaunch | null>;
  verify: (address: string, typed: unknown, signature: unknown) => Promise<boolean | "unreachable">;
  now: () => number;
}
const realDeps: VetDeps = { launch: getLaunch, verify: verifyStarknetTyped, now: Date.now };

/** Vets (or un-vets) a STARKPad launch. Owner-only: the signature must be V2.platformRecipient's. */
export async function setVetted(r: { token: unknown; vet: unknown; note?: unknown; at: unknown; signature: unknown }, deps: VetDeps = realDeps): Promise<VetEntry & { token: string }> {
  const token = snAddress(r.token);
  if (!token) throw bad("not a token address");
  const launch = await deps.launch(token);
  if (!launch) throw bad("only STARKPad launches can be vetted");
  const vetted = r.vet === true;
  const note = vetted ? cleanVetNote(r.note) : "";
  const at = Number(r.at);
  if (!Number.isSafeInteger(at) || Math.abs(deps.now() - at) > PROFILE_CLOCK_SKEW) throw bad("your clock is out of sync - try again");
  const ok = await deps.verify(V2.platformRecipient, vetTypedData(launch.token, vetted, note, at), r.signature);
  if (ok === "unreachable") throw bad("couldn't reach Starknet to check your signature - try again", 503);
  if (ok !== true) throw bad("only STARKPad's owner can vet tokens", 403);
  let entry: VetEntry = { vetted, note, at };
  const saved = await kvMutate<VetBlob, boolean>(VET_KEY, () => ({}), (cur) => {
    const prev = cur[launch.token];
    if (prev && at <= prev.at) return { result: false };
    // a note edit on a vetted token keeps its first vetting time (it doesn't go back into the holders-only window)
    if (vetted) entry = { ...entry, since: prev?.vetted ? vetSince(prev) || at : at };
    return { next: { ...cur, [launch.token]: entry }, result: true };
  });
  if (!saved) throw bad("that mark is older than the current one");
  return { token: launch.token, ...entry };
}

/** A vet entry as a caller may see it: the owner sees it as stored; anyone else sees a vetted mark only once it is
 *  public (vetVisible from its first vetting time), and never the `since` field. */
export function publicVet(e: VetEntry | undefined, owner: boolean, now: number, hours: number): VetEntry | null {
  if (!e) return null;
  if (owner) return e;
  if (e.vetted && !vetVisible(vetSince(e), false, now, hours)) return null;
  return { vetted: e.vetted, note: e.vetted ? String(e.note ?? "") : "", at: e.at };
}

// ── the owner's checklist ──────────────────────────────────────────────────────────────────────
const reach = new Map<string, { at: number; ok: boolean | null }>();
/** Whether an https site answers (< 400) within 4 s. Public hosts only (no IP literals, no localhost, no redirects
 *  followed: this runs on a creator's link). null = not checked. Cached 10 minutes. */
export async function siteReachable(url: string | undefined): Promise<boolean | null> {
  if (!url) return null;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  const h = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || u.port || !h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[") || /(^|\.)(localhost|local|internal|lan|home|arpa)$/.test(h)) return false;
  const c = reach.get(u.href);
  if (c && Date.now() - c.at < 600_000) return c.ok;
  let ok: boolean | null;
  try {
    const res = await fetch(u.href, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(4_000), headers: { "user-agent": "STARKPad-vetting/1" } });
    ok = res.status > 0 && res.status < 400;
    void res.body?.cancel().catch(() => {});
  } catch { ok = false; }
  reach.set(u.href, { at: Date.now(), ok });
  if (reach.size > 500) reach.delete(reach.keys().next().value!);
  return ok;
}

/** A ticker another launch (or a protected ticker) already reads as: "" = none. */
export function lookalikeOf(l: { token: string; symbol: string; name?: string; official?: boolean }, others: readonly { token: string; symbol: string }[]): string {
  if (l.official) return "";
  // (a launch named exactly like a protected ticker, STRK, USDC..., is a look-alike too)
  const prot = protectedLookalike(l.symbol, l.name ?? "");
  if (prot) return prot;
  const mine = new Set(tickerShapes(l.symbol).filter(Boolean));
  const hit = others.find((o) => BigInt(o.token) !== BigInt(l.token) && tickerShapes(o.symbol).some((s) => s && mine.has(s)));
  return hit ? hit.symbol : "";
}

export interface VetRow { token: string; symbol: string; name: string; creator: string; kind: "meme" | "utility"; createdAt: number; vet: VetEntry | null; checks: VetChecklist }
/** Every STARKPad launch (newest 100) with its vet entry and checklist, for the owner panel. `owner` (the route verified
 *  the platform account's signature): every mark, and the creator sites are fetched. Anyone else (audit 2026-12-07 #3):
 *  a mark still inside the holders' early window reads as none (it is a holder perk, app/api/starknet/holder ?preview=1)
 *  and no creator site is fetched (websiteReachable null). */
export async function vettingRows(o: { owner?: boolean; now?: number } = {}): Promise<VetRow[]> {
  const owner = o.owner === true;
  const now = o.now ?? Date.now();
  const hours = holderPreviewHours(process.env.STARKPAD_HOLDER_PREVIEW_HOURS);
  const [list, got] = await Promise.all([listLaunches(100), kvRead<VetBlob>(VET_KEY, {}).catch(() => ({ v: {} as VetBlob, read: false }))]);
  const blob = got.read ? got.v ?? {} : {};
  const since = Date.now() / 1000 - 86_400;
  return Promise.all(list.map(async (l) => {
    const m = lastMarket(l.token);
    const day = m ? m.trades.filter((t) => t.time >= since) : null;
    const site = l.profile?.website;
    const checks: VetChecklist = {
      // listed only after the receipt showed the position sent to the lock address / fee locker (launches.ts)
      lpLocked: !!(l.feeLocker || l.locker || l.nftId || l.positionId) || null,
      website: !!site,
      websiteReachable: owner ? await siteReachable(site) : null,
      socials: !!(l.profile?.x || l.profile?.telegram),
      vol24Usd: day ? day.reduce((s, t) => s + (t.valueUsd || 0), 0) : null,
      trades24h: day ? day.length : null,
      creatorLaunches: list.filter((o) => o.creator && BigInt(o.creator) === BigInt(l.creator)).length - 1,
      lookalike: lookalikeOf(l, list),
      // v2 = deployed from STARKPad's own token class (StarkPadToken); v1 = the OpenZeppelin preset
      starkpadToken: l.version === 2,
    };
    return { token: l.token, symbol: l.symbol, name: l.name, creator: l.creator, kind: launchKind(l), createdAt: l.createdAt, vet: publicVet(blob[l.token], owner, now, hours), checks };
  }));
}
