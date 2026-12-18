// STARKPad's board in two sections (owner 2026-12-07): Utility above Memes. Within Utility, the tokens STARKPad's owner
// VETTED come first, ranked by real activity (24h volume, then 24h trades, then holders); unvetted utility follows,
// labeled, in the board's own order (activity alone never lifts an unvetted token: wash volume is cheap). Memes keep the
// board's order. Vetting is an owner-only curated list (KV, lib/server/starknet/vetting.ts), written with the same
// SNIP-12 owner signature as the KYC mark. Shared by the browser and the server. Pure: scripts/starknet-vetting.test.mjs.
import { sha256, stringToBytes } from "viem";
import { MEME_TAX_CAP_BPS } from "./constants";

export type LaunchKind = "meme" | "utility";
export const VET_NOTE_MAX = 140;

/** The launch's kind: the one its planner recorded (launch record `kind`), else what the chain proves: a creator tax
 *  over the meme cap (2%) is only allowed for a utility token. A 0-2% launch with no record reads as a meme. */
export function launchKind(l: { kind?: unknown; taxBps?: unknown }): LaunchKind {
  if (l.kind === "utility") return "utility";
  const tax = Number(l.taxBps ?? 0);
  if (Number.isFinite(tax) && tax > MEME_TAX_CAP_BPS) return "utility";
  return "meme";
}

/** The note as stored and signed: no control or angle characters, at most VET_NOTE_MAX. */
export const cleanVetNote = (n: unknown) => String(n ?? "").replace(/[\u0000-\u001f\u007f<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, VET_NOTE_MAX);

/** SNIP-12 typed data STARKPad's owner signs to vet a token (or remove it), over a digest of the note. */
export function vetTypedData(token: string, vetted: boolean, note: string, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      VetMark: [
        { name: "token", type: "ContractAddress" },
        { name: "vetted", type: "bool" },
        { name: "digest", type: "felt" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "VetMark",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { token, vetted, digest: "0x" + sha256(stringToBytes(cleanVetNote(note))).slice(2, 64), at: String(at) },
  } as const;
}

export interface Activity { vol24Usd?: number | null; trades24h?: number | null; holders?: number | null }
const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : -1); // unknown ranks below a real 0
/** Busier first: 24h volume, then 24h trades, then holders. */
export function byActivity(a: { activity?: Activity | null }, b: { activity?: Activity | null }): number {
  const x = a.activity ?? {}, y = b.activity ?? {};
  return n(y.vol24Usd) - n(x.vol24Usd) || n(y.trades24h) - n(x.trades24h) || n(y.holders) - n(x.holders);
}

const key = (t: string) => { try { return "0x" + BigInt(t).toString(16); } catch { return String(t).toLowerCase(); } };
/** token (any felt spelling) -> its vet entry, from the board's `vetted` map. */
export function vetLookup(vetted: Record<string, { note?: string }> | null | undefined) {
  const m = new Map<string, { note?: string }>();
  for (const [t, v] of Object.entries(vetted ?? {})) m.set(key(t), v);
  return (token: string) => m.get(key(token)) ?? null;
}

export interface Sectioned<T> { vetted: T[]; unvetted: T[]; memes: T[] }
/**
 * The board's sections from ONE list (the polled answer): vetted (any kind: the owner vets it AS a utility) ranked by
 * activity, then unvetted utility, then memes, the last two in the given order.
 */
export function splitSections<T extends { token: string; kind?: unknown; taxBps?: unknown; activity?: Activity | null }>(rows: readonly T[], vetted: Record<string, { note?: string }> | null | undefined): Sectioned<T> {
  const isVetted = vetLookup(vetted);
  const out: Sectioned<T> = { vetted: [], unvetted: [], memes: [] };
  for (const r of rows) (isVetted(r.token) ? out.vetted : launchKind(r) === "utility" ? out.unvetted : out.memes).push(r);
  out.vetted.sort(byActivity); // (stable: ties keep the board's order)
  return out;
}

// ── the owner's checklist (helps decide; never decides) ─────────────────────────────────────
export type Check = boolean | null; // null = unknown ("-")
export interface VetChecklist {
  lpLocked: Check; website: Check; websiteReachable: Check; socials: Check;
  vol24Usd: number | null; trades24h: number | null; creatorLaunches: number | null; lookalike: string; starkpadToken: Check;
}

// ── the table board (TerminalBoard): the same split over its rows ─────────────────────────────
interface TableRow { token: string; source: string; volUsd: number | null; txns: number | null; holders: number | null }
/**
 * Splits the table's shown rows (already searched, filtered and sorted) into Utility (STARKPad launches that are vetted
 * or utility-kind: vetted first, then unvetted, each marked `vet`) and the rest (memes and other launchpads' tokens,
 * order untouched). `rankVetted` (the default sort, no search): vetted by 24h activity; else they keep the shown order.
 */
export function splitTableRows<R extends TableRow>(view: readonly R[], launches: readonly { token: string; kind?: unknown; taxBps?: unknown }[], vetted: Record<string, { note?: string }> | null | undefined, rankVetted: boolean): { utility: (R & { vet: "vetted" | "unvetted" })[]; rest: R[] } {
  const isVetted = vetLookup(vetted);
  const util = new Set(launches.filter((l) => launchKind(l) === "utility").map((l) => key(l.token)));
  const v: (R & { vet: "vetted" })[] = [], u: (R & { vet: "unvetted" })[] = [], rest: R[] = [];
  for (const r of view) {
    if (r.source !== "starkpad") rest.push(r);
    else if (isVetted(r.token)) v.push({ ...r, vet: "vetted" });
    else if (util.has(key(r.token))) u.push({ ...r, vet: "unvetted" });
    else rest.push(r);
  }
  if (rankVetted) v.sort((a, b) => byActivity({ activity: { vol24Usd: a.volUsd, trades24h: a.txns, holders: a.holders } }, { activity: { vol24Usd: b.volUsd, trades24h: b.txns, holders: b.holders } }));
  return { utility: [...v, ...u], rest };
}
