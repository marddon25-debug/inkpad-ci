// "TEK & Soon" (owner 2026-12-07): the Discover panel that replaced "New launches". Vetted projects (the owner's vetting
// list, lib/server/starknet/vetting.ts) plus "Soon" entries (upcoming vetted projects the owner adds in the owner
// panel), shown in full only to a wallet holding at least STARKPAD_TEK_MIN_BPS (default 25 = 0.25%) of $STARKPAD's
// supply, the second holder tier (the first, 0.1%, is lib/starknet/holder.ts, whose BigInt math this reuses).
// Everyone else gets a teaser: counts only. Pure, shared by the browser and the server: scripts/starknet-tek.test.mjs.
import { sha256, stringToBytes } from "viem";
import { STARKPAD_DECIMALS, STARKPAD_SUPPLY_RAW, holderKey, holderThresholdRaw } from "./holder";
import { cleanProfile } from "./profile";

/** TEK tier threshold, bps of supply: 50 = 0.5% (owner 2026-12-14: raised from 25 = 0.25%). */
export const TEK_MIN_BPS_DEFAULT = 50;
export const SOON_NAME_MAX = 60;
export const SOON_MAX = 50;

/** STARKPAD_TEK_MIN_BPS: whole 1-10000 (bps of supply), default 50 (0.5%). Never below nothing, never junk. */
export function tekMinBps(raw: string | undefined): number {
  const s = (raw ?? "").trim();
  return /^\d{1,5}$/.test(s) ? Math.min(10_000, Math.max(1, Number(s))) : TEK_MIN_BPS_DEFAULT;
}

/** The smallest raw $STARKPAD balance that enters TEK & Soon (rounded up: a wei short never enters). */
export const tekThresholdRaw = (minBps: number = TEK_MIN_BPS_DEFAULT, supplyRaw: bigint = STARKPAD_SUPPLY_RAW) => holderThresholdRaw(supplyRaw, minBps);

/** A raw amount as whole tokens with thousands separators, rounded UP (the label never understates the bar):
 *  2.5e24 raw -> "2,500,000". */
export function wholeTokensLabel(raw: bigint, decimals: number = STARKPAD_DECIMALS): string {
  const unit = 10n ** BigInt(decimals);
  const whole = (raw + unit - 1n) / unit;
  return whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** "0.25%" from bps. */
export const bpsPct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : bps % 10 === 0 ? 1 : 2)}%`;

// ── Soon entries ─────────────────────────────────────────────────────────────────────────────────
export interface SoonEntry {
  id: string;
  name: string;
  description: string;
  website: string;
  x: string;
  telegram: string;
  /** YYYY-MM or YYYY-MM-DD, "" = not announced ("-"). */
  expected: string;
  /** The token once live, "" until then. */
  token: string;
  /** Vetted by STARKPad's team while upcoming (owner toggle, signed with the entry). Absent = not vetted. */
  vetted?: true;
  /** The project's docs, an https link (2026-12-08). Absent = none recorded. */
  docs?: string;
}
/** What the store keeps per id: the entry, or a removal (kept so an older signed write can't be replayed). */
export type SoonStored = (SoonEntry & { at: number; removed?: false }) | { id: string; at: number; removed: true };

const bad = (m: string) => Object.assign(new Error(m), { status: 400, expose: true });
const text = (v: unknown, max: number) => String(v ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
/** A Soon id: a short lowercase slug the owner panel makes (felt-safe as a shortstring). */
export const soonId = (v: unknown) => (/^[a-z0-9-]{1,24}$/.test(String(v ?? "")) ? String(v) : "");

/** The canonical entry (what is signed and stored); throws on anything malformed. Links reuse the token profile's
 *  rules (https only, x / telegram handles become links). */
export function cleanSoon(o: unknown): SoonEntry {
  const r = (o ?? {}) as Record<string, unknown>;
  const id = soonId(r.id);
  if (!id) throw bad("id: 1-24 lowercase letters, digits or dashes");
  const name = text(r.name, SOON_NAME_MAX);
  if (!name) throw bad("name: required");
  let p;
  try { p = cleanProfile({ description: r.description, website: r.website, x: r.x, telegram: r.telegram }); } catch (e) { throw bad((e as Error).message); }
  const expected = String(r.expected ?? "").trim();
  if (expected && !/^\d{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?$/.test(expected)) throw bad("expected date: YYYY-MM or YYYY-MM-DD");
  const rawToken = String(r.token ?? "").trim();
  const token = rawToken ? holderKey(rawToken) : "";
  if (rawToken && !token) throw bad("token: not a Starknet address");
  const rawDocs = String(r.docs ?? "").trim();
  let docs = "";
  if (rawDocs) {
    try { docs = cleanProfile({ website: rawDocs }).website ?? ""; } catch { docs = ""; }
    if (!docs) throw bad("docs: not a valid link");
  }
  return { id, name, description: p.description ?? "", website: p.website ?? "", x: p.x ?? "", telegram: p.telegram ?? "", expected, token, ...(r.vetted === true ? { vetted: true as const } : {}), ...(docs ? { docs } : {}) };
}

// (vetted is appended only when set, so an unvetted entry's digest is the same as before the toggle existed)
const stable = (e: SoonEntry | null) => (e ? JSON.stringify([e.id, e.name, e.description, e.website, e.x, e.telegram, e.expected, e.token, ...(e.vetted ? ["vetted"] : []), ...(e.docs ? ["docs", e.docs] : [])]) : "");

/** SNIP-12 typed data STARKPad's owner signs to add / edit (`entry`) or remove (`entry` null) a Soon entry. */
export function soonTypedData(id: string, entry: SoonEntry | null, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      SoonMark: [
        { name: "id", type: "shortstring" },
        { name: "remove", type: "bool" },
        { name: "digest", type: "felt" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "SoonMark",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { id, remove: !entry, digest: "0x" + sha256(stringToBytes(stable(entry))).slice(2, 64), at: String(at) },
  } as const;
}

/** Soon order: vetted upcoming projects first, then newest first. Pure. */
export function sortSoon<T extends { vetted?: boolean; at: number }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => Number(!!b.vetted) - Number(!!a.vetted) || b.at - a.at);
}

const feltKey = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return ""; } };
/**
 * Carry-over at launch: a VETTED Soon entry vets its token once it is live, matched ONLY on the contract address the
 * owner linked to the entry (never on name or ticker). An explicit mark on the vetting list (vetted or removed) wins,
 * and `visible(at)` applies the same holders-first delay as a vetting mark. Returns token -> { note } like vettedMap.
 * The board's flags (look-alike, not effectively locked, failed token check) still hide the badges (vetBadges.ts).
 */
export function soonCarryOver(soon: readonly SoonStored[], explicit: Record<string, unknown>, visible: (at: number) => boolean = () => true): Record<string, { note: string }> {
  const marked = new Set(Object.keys(explicit ?? {}).map(feltKey).filter(Boolean));
  const out: Record<string, { note: string }> = {};
  for (const e of soon) {
    if (!e || e.removed || !e.vetted || !e.token) continue;
    const k = feltKey(e.token);
    if (!k || k === "0x0" || marked.has(k) || !visible(e.at)) continue;
    out[k] = { note: "" };
  }
  return out;
}

// ── the answers ──────────────────────────────────────────────────────────────────────────────────
export interface TekVetted { token: string; symbol: string; name: string; note: string; since: number; description: string; website: string; x: string; telegram: string; logo: string }
export interface TekFull { vetted: TekVetted[]; soon: (SoonEntry & { at: number })[] }
/** The public teaser: counts and the bar only. NOTHING about a project (no name, token, note or link). */
export interface TekTeaser { count: number | null; vetted: number | null; soon: number | null; minBps: number; thresholdRaw: string; thresholdTokens: string }

export function tekTeaser(full: TekFull | null, minBps: number): TekTeaser {
  const t = tekThresholdRaw(minBps);
  return {
    count: full ? full.vetted.length + full.soon.length : null,
    vetted: full ? full.vetted.length : null,
    soon: full ? full.soon.length : null,
    minBps,
    thresholdRaw: String(t),
    thresholdTokens: wholeTokensLabel(t),
  };
}
