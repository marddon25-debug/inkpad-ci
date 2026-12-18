import "server-only";
// $STARKPAD migration v3, server side: the static snapshot file (imported here only, never in a client bundle), a
// holder's precomputed proof (checked once against the file's root), and StarkpadMigrationV3's state read from the
// chain. No tree is built here and nothing is scanned: a lookup is a key read plus one cached proof check.
//
// "live": the addresses are configured (lib/starknet/migration/config.json) and the snapshot is published with the
// configured block. "ready": live, and the contract on chain says it was deployed with THIS snapshot's root, block
// and total and THESE two tokens, and its class is the pinned, audited StarkpadMigrationV3 (PINNED.migration in the
// owner kit). The page offers the claim button only when ready.
import SNAP_RAW from "../../starknet/migration/snapshot.json";
import { MIGRATION_CONFIG } from "../../starknet/migration/config";
import { V3_TAG } from "../../starknet/migration/merkle";
import { loadSnapshot, snapshotEntry, type Snapshot, type SnapshotLookup } from "../../starknet/migration/snapshot";
import {
  decodeSetup, decodeTotals, decodeU256, decodeWindows,
  type MigrationSetup, type MigrationTotals, type MigrationWindows,
} from "../../starknet/migration/calls";
import { sameAddress } from "../../starknet/encode";
import { snCall, snRpc } from "./rpc";
import { PINNED } from "../../../cairo/scripts/migration-v3-lib.mjs";

const SNAP: Snapshot = loadSnapshot(SNAP_RAW, "main", V3_TAG);
const CFG = MIGRATION_CONFIG;

/** The snapshot is real and for the configured old token; once config.json names a snapshot block, that block.
 *  (Before the deploy, with no block configured, holders can already look their amount up.) */
const snapshotOk = () => SNAP.published && sameAddress(SNAP.oldToken, CFG.oldToken) && (CFG.snapshotBlock === 0 || SNAP.block === CFG.snapshotBlock);

export const migrationLive = () => CFG.deployed && snapshotOk() && SNAP.block === CFG.snapshotBlock;

export interface MigrationChecks { root: boolean; block: boolean; total: boolean; oldToken: boolean; newToken: boolean; pinnedClass: boolean }
export interface MigrationStatus {
  live: boolean;
  ready: boolean;
  /** Server clock, unix s (the window is compared with it). */
  now: number;
  config: { migration: string; newToken: string; oldToken: string; snapshotBlock: number };
  snapshot: { published: boolean; block: number; blockTime: number; root: string; total: string; count: number; crossHosts: string[] | null };
  setup: MigrationSetup | null;
  totals: MigrationTotals | null;
  windows: MigrationWindows | null;
  pendingOld: string | null;
  /** null: not read (not live, or the read failed). */
  checks: MigrationChecks | null;
}

const nowSec = () => Math.floor(Date.now() / 1000);

interface Chain { setup: MigrationSetup; totals: MigrationTotals; windows: MigrationWindows; pendingOld: string; classHash: string }
let memo: { at: number; v: Chain | null } | null = null;
let reading: Promise<Chain | null> | null = null;
/** The contract's four views, shared by every caller for 10 s, one read at a time; null when the read fails. */
function readChain(): Promise<Chain | null> {
  if (memo && Date.now() - memo.at < 10_000) return Promise.resolve(memo.v);
  if (reading) return reading;
  const m = CFG.migration;
  reading = Promise.all([snCall(m, "setup"), snCall(m, "totals"), snCall(m, "windows"), snCall(m, "pending_old"), snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: m })])
    .then(([s, t, w, p, c]) => ({ setup: decodeSetup(s), totals: decodeTotals(t), windows: decodeWindows(w), pendingOld: decodeU256(p), classHash: String(c) }))
    .catch(() => null)
    .then((v) => { memo = { at: Date.now(), v }; return v; })
    .finally(() => { reading = null; });
  return reading;
}

const checksOf = (s: MigrationSetup, classHash: string): MigrationChecks => ({
  root: BigInt(s.root) === BigInt(SNAP.root),
  block: s.snapshotBlock === SNAP.block,
  total: s.mainTotal === SNAP.total,
  oldToken: sameAddress(s.oldToken, CFG.oldToken),
  newToken: sameAddress(s.newToken, CFG.newToken),
  pinnedClass: (() => { try { return BigInt(classHash) === BigInt(PINNED.migration); } catch { return false; } })(),
});
const allOk = (c: MigrationChecks | null) => !!c && c.root && c.block && c.total && c.oldToken && c.newToken && c.pinnedClass;

export async function migrationStatus(): Promise<MigrationStatus> {
  const live = migrationLive();
  const chain = live ? await readChain() : null;
  const checks = chain ? checksOf(chain.setup, chain.classHash) : null;
  const ok = snapshotOk();
  return {
    live,
    ready: live && allOk(checks),
    now: nowSec(),
    config: { migration: CFG.migration, newToken: CFG.newToken, oldToken: CFG.oldToken, snapshotBlock: CFG.snapshotBlock },
    snapshot: { published: ok, block: ok ? SNAP.block : 0, blockTime: ok ? SNAP.blockTime : 0, root: ok ? SNAP.root : "0x0", total: ok ? SNAP.total : "0", count: ok ? SNAP.count : 0, crossHosts: ok ? SNAP.crossHosts : null },
    setup: chain?.setup ?? null,
    totals: chain?.totals ?? null,
    windows: chain?.windows ?? null,
    pendingOld: chain?.pendingOld ?? null,
    checks,
  };
}

export interface MigrationAccount {
  live: boolean;
  ready: boolean;
  address: string;
  snapshotBlock: number;
  /** In the snapshot with a proof that checks out. */
  inSnapshot: boolean;
  /** The snapshot amount (the leaf), raw ("0" when not in it). */
  entitled: string;
  proof: string[];
  /** Already migrated, raw; null when not live or the read failed. */
  claimed: string | null;
  /** The old token held by this address now, raw; null when unknown. */
  oldBalance: string | null;
  /** The snapshot file has a leaf for this address but its proof does not check out: nothing is offered. */
  proofError?: true;
}

const u256Of = (r: string[]) => decodeU256(r.length === 1 ? [r[0], "0x0"] : r);

/** One holder: snapshot amount and checked proof, what the contract says is claimed, the old balance now. */
export async function migrationAccount(address: string): Promise<MigrationAccount> {
  const live = migrationLive();
  const hit: SnapshotLookup = snapshotOk() ? snapshotEntry(SNAP, address) : { found: false };
  const ok = hit.found && hit.verified ? hit : null;
  const proofError = hit.found && !hit.verified;
  const chain = live ? await readChain() : null;
  const m = CFG.migration;
  const read = (f: () => Promise<string[]>) => f().then(u256Of).catch(() => null);
  const [claimed, oldBalance] = await Promise.all([
    live && ok ? read(() => snCall(m, "claimed", [address])) : Promise.resolve(live && !proofError ? "0" : null),
    // read for everyone once live: a wallet outside the snapshot that holds old tokens bought them after it
    live || ok ? read(() => snCall(CFG.oldToken, "balance_of", [address])) : Promise.resolve(null),
  ]);
  return {
    live,
    ready: live && !!chain && allOk(checksOf(chain.setup, chain.classHash)),
    address,
    snapshotBlock: snapshotOk() ? SNAP.block : 0,
    inSnapshot: !!ok,
    entitled: ok ? String(ok.entitled) : "0",
    proof: ok ? ok.proof : [],
    claimed,
    oldBalance,
    ...(proofError ? { proofError: true as const } : {}),
  };
}
