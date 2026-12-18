// $STARKPAD migration snapshot file (snapshot.json), as the snapshot builder writes it
// (scripts/starkpad-migration-snapshot.mjs main --tag v3 ...):
//   { version: 1, kind: "main", tag: "STARKPAD_MIG_V3" (or its felt), oldToken, block, blockTime, root, total, count,
//     entries: { "0x<64 lowercase hex holder>": { amount: "<raw decimal>", proof: ["0x..", ..] } }, crossChecked? }
// The file is static: every proof is precomputed by the builder; the server only looks a holder up and checks that
// one proof against the file's root with the contract's hashing (merkle.ts), once per address, so the page never
// offers a call that must revert. v3 has one root: no supplement tree. Server-side in practice (merkle.ts pulls in
// starknet.js); the JSON itself is imported only by lib/server/starknet/migration.ts.
import { verifyMigration } from "./merkle";
import { MAX_PROOF } from "./calls";
import { snAddress } from "../encode";

export interface SnapshotEntry { amount: string; proof: string[] }
export interface SnapshotFile {
  version: number; kind: string; tag: string; oldToken: string; block: number; blockTime: number;
  root: string; total: string; count: number; entries: Record<string, SnapshotEntry>;
}

/** A snapshot as the server uses it. `published`: a real tree of the expected kind and tag (a placeholder is not). */
export interface Snapshot {
  kind: "main" | "supplement"; tag: string; published: boolean;
  oldToken: string; block: number; blockTime: number; root: string; total: string; count: number;
  entries: Record<string, SnapshotEntry>;
  /** The builder's two-host cross-check (audit v3 L-4): the two hosts when they differ and agree on the root, else null. */
  crossHosts: string[] | null;
}

/** The builder's `crossChecked` record, judged the way the kit's crossCheckOk does: two different hosts, same root. */
export function crossHostsOf(c: unknown, root: string): string[] | null {
  try {
    const o = c as { rpc?: unknown; rpc2?: unknown; root?: unknown } | null;
    if (!o || typeof o.rpc !== "string" || typeof o.rpc2 !== "string" || typeof o.root !== "string") return null;
    const h1 = new URL(o.rpc).host, h2 = new URL(o.rpc2).host;
    return h1 !== h2 && BigInt(o.root) === BigInt(root) ? [h1, h2] : null;
  } catch {
    return null;
  }
}

const isFelt = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(v);
/** The file's tag as a felt: a felt hex, or the short string itself ("STARKPAD_MIG_V3"); null otherwise. */
export function tagFelt(v: unknown): bigint | null {
  if (isFelt(v)) return BigInt(v as string);
  if (typeof v === "string" && /^[ -~]{1,31}$/.test(v) && !/^0x/i.test(v)) return BigInt("0x" + Array.from(v, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join(""));
  return null;
}
const isRaw = (v: unknown) => typeof v === "string" && /^(?:0|[1-9][0-9]{0,77})$/.test(v);

/** Reads a snapshot file; anything malformed reads as unpublished (no entries), never as a partial tree. */
export function loadSnapshot(raw: unknown, kind: "main" | "supplement", tag: string): Snapshot {
  const o = (raw && typeof raw === "object" ? raw : {}) as Partial<SnapshotFile>;
  const empty: Snapshot = { kind, tag, published: false, oldToken: "", block: 0, blockTime: 0, root: "0x0", total: "0", count: 0, entries: {}, crossHosts: null };
  try {
    const oldToken = snAddress(o.oldToken);
    const block = Number(o.block), blockTime = Number(o.blockTime), count = Number(o.count);
    const ok = o.version === 1 && o.kind === kind && tagFelt(o.tag) === BigInt(tag)
      && !!oldToken && Number.isSafeInteger(block) && block > 0 && isFelt(o.root) && BigInt(o.root as string) !== 0n
      && isRaw(o.total) && Number.isSafeInteger(count) && count > 0 && !!o.entries && typeof o.entries === "object";
    if (!ok) return empty;
    return {
      kind, tag, published: true, oldToken, block, blockTime: Number.isSafeInteger(blockTime) && blockTime > 0 ? blockTime : 0,
      root: "0x" + BigInt(o.root as string).toString(16), total: o.total as string, count, entries: o.entries as Record<string, SnapshotEntry>,
      crossHosts: crossHostsOf((o as { crossChecked?: unknown }).crossChecked, o.root as string),
    };
  } catch {
    return empty;
  }
}

/** One holder's leaf: `found` false = not in this tree; `verified` false = the file's proof does not lead to its root
 *  (never hand that out). */
export type SnapshotLookup =
  | { found: false }
  | { found: true; verified: false }
  | { found: true; verified: true; entitled: bigint; proof: string[] };

const checked = new WeakMap<Snapshot, Map<string, SnapshotLookup>>();
/** The lookup, its proof check done once per (snapshot, address) and remembered (bounded). */
export function snapshotEntry(s: Snapshot, holder: string): SnapshotLookup {
  const key = snAddress(holder);
  if (!s.published || !key) return { found: false };
  let memo = checked.get(s);
  if (!memo) { memo = new Map(); checked.set(s, memo); }
  const hit = memo.get(key);
  if (hit) return hit;
  const r = lookup(s, key);
  if (memo.size >= 20_000) memo.clear();
  memo.set(key, r);
  return r;
}

function lookup(s: Snapshot, key: string): SnapshotLookup {
  const e = Object.prototype.hasOwnProperty.call(s.entries, key) ? s.entries[key] : undefined;
  if (!e) return { found: false };
  try {
    if (!isRaw(e.amount) || !Array.isArray(e.proof) || e.proof.length > MAX_PROOF || !e.proof.every(isFelt)) return { found: true, verified: false };
    const entitled = BigInt(e.amount);
    if (entitled <= 0n || entitled >> 256n) return { found: true, verified: false };
    const proof = e.proof.map((p) => "0x" + BigInt(p).toString(16));
    if (!verifyMigration(s.tag, s.oldToken, s.block, key, entitled, proof, s.root)) return { found: true, verified: false };
    return { found: true, verified: true, entitled, proof };
  } catch {
    return { found: true, verified: false };
  }
}
