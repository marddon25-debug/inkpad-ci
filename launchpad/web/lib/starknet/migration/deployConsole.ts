// $STARKPAD migration v3 owner deploy console (/owner/migration-deploy): the logic, free of React. Every call it shows
// or hands to a wallet is built by the owner kit's own module (cairo/scripts/migration-v3-plan.mjs, the same code
// `deploy-migration-v3.mjs plan|estimate|check` runs), so the page and the kit can not differ
// (scripts/starkpad-migration-deploy-console.test.mjs runs the real kit CLI and this module against one mock chain).
// Holds no key and signs nothing: signing is the owner's wallet, one button per transaction, after a simulation.
// Chain reads go to an RPC URL the owner picks (default: the kit's), straight from the browser.
import { hash, json as snJson, shortString } from "starknet";
import {
  ARTIFACT_BASE, OWNER_LINKED, PINNED, PINNED_COMPILED, artifactGuard, pauserRule, planOpenGuard, snapshotEntry,
} from "../../../cairo/scripts/migration-v3-lib.mjs";
import * as PL from "../../../cairo/scripts/migration-v3-plan.mjs";

export { PINNED, PINNED_COMPILED, OWNER_LINKED, PL };
/** starknet.js, as the kit module takes it. */
export const SN = { hash, shortString };
/** Visible on the console so the owner can tell which build is loaded. */
export const CONSOLE_MARKER = "STARKPAD-MIG-V3-CONSOLE 2026-12-12";
export const DEFAULT_RPC = "https://starknet-rpc.publicnode.com";
export const OWNER = PL.pad64(PL.MARKETING_WALLET);

export type Kind = "migration" | "token" | "locker";
export const KINDS: Kind[] = ["migration", "token", "locker"];
export const KIND_NAME: Record<Kind, string> = { migration: "StarkpadMigrationV3", token: "StarkPadTokenV7", locker: "StarkPadBuybackLocker v7.1" };
export interface KitCall { contractAddress: string; entrypoint: string; calldata: string[] }
export interface WalletCall { contract_address: string; entry_point: string; calldata: string[] }
export const toWallet = (calls: KitCall[]): WalletCall[] => calls.map((c) => ({ contract_address: PL.pad64(c.contractAddress), entry_point: c.entrypoint, calldata: c.calldata.map((x) => PL.hx(x)) }));

// ---- class artifacts (the downloaded CI `migration-classes` files), hashed in the browser -----------------------------

/** Which class and which half a CI artifact file is, from its name (null = not one of the six). */
export function artifactFileKind(name: string): { kind: Kind; part: "sierra" | "casm" } | null {
  const base = name.split("/").pop() ?? "";
  for (const k of KINDS) {
    if (base === `${ARTIFACT_BASE[k]}.contract_class.json`) return { kind: k, part: "sierra" };
    if (base === `${ARTIFACT_BASE[k]}.compiled_contract_class.json`) return { kind: k, part: "casm" };
  }
  return null;
}

export interface HashedClass { kind: Kind; ok: boolean; why?: string; classHash: string | null; compiledClassHash: string | null; contract: Record<string, unknown> | null; bytes: number }
/** Hash one class (Sierra + CASM text) exactly as pinned-artifacts.mjs does, and guard it against PINNED and
 *  PINNED_COMPILED. A class that is not pinned can not be declared from this page. */
export function hashClass(kind: Kind, sierraText: string | null, casmText: string | null): HashedClass {
  const bytes = sierraText?.length ?? 0;
  if (!sierraText) return { kind, ok: false, why: `${kind}: no ${ARTIFACT_BASE[kind]}.contract_class.json`, classHash: null, compiledClassHash: null, contract: null, bytes };
  try {
    const contract = snJson.parse(sierraText) as Record<string, unknown>;
    const classHash = hash.computeContractClassHash(contract as never);
    let compiledClassHash: string | null = null;
    if (casmText) { try { compiledClassHash = hash.computeCompiledClassHash(snJson.parse(casmText) as never); } catch { compiledClassHash = null; } }
    const g = artifactGuard(kind, { classHash, compiledClassHash });
    return { kind, ok: g.ok, why: g.why, classHash, compiledClassHash, contract: g.ok ? contract : null, bytes };
  } catch (e) {
    return { kind, ok: false, why: `${kind}: unreadable artifact (${String((e as Error).message ?? e).slice(0, 160)})`, classHash: null, compiledClassHash: null, contract: null, bytes };
  }
}

/** Measured declare fees (GO sheet section 3: CI run 48870012105, unsigned simulation from the owner wallet at an L2 gas
 *  price of 21.86 Gfri, Sierra 1.10 classes). Declares are almost all L2 gas, so the fee scales with today's price. */
export const DECLARE_MEASURED: Record<Kind, number> = { migration: 32.64, token: 42.89, locker: 60.63 };
export const MEASURED_L2_FRI = 21.86e9;
export const scaledDeclareFee = (kind: Kind, l2PriceFri: number | null) => (l2PriceFri && l2PriceFri > 0 ? (DECLARE_MEASURED[kind] * l2PriceFri) / MEASURED_L2_FRI : null);
/** The locker deploy through the UDC (deploy-v7.mjs measured gas on a devnet fork: l1 0, l1 data 960, l2 5,800,000). */
export const LOCKER_DEPLOY_GAS = { l1: 0n, l1Data: 960n, l2: 5_800_000n };

// ---- chain reads ------------------------------------------------------------------------------------------------------

export class RpcError extends Error { code: number | null; constructor(m: string, code: number | null) { super(m); this.code = code; } }
export interface Io {
  rpc: (method: string, params: unknown) => Promise<any>;
  call: (to: string, fn: string, calldata?: (string | bigint | number)[]) => Promise<string[]>;
  classAt: (address: string) => Promise<string>;
  getClassAt: (address: string) => Promise<{ abi: unknown }>;
  /** true / false (class hash not found); throws when the read itself failed (never reads as "not declared"). */
  classExists: (classHash: string) => Promise<boolean>;
}
/** A JSON-RPC client on `url` (the browser's fetch). */
export function makeIo(url: string): Io {
  let id = 0;
  const rpc = async (method: string, params: unknown) => {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
    let j: { error?: { code?: number; message?: string }; result?: unknown };
    try { j = await r.json(); } catch { throw new RpcError(`${method}: HTTP ${r.status} from the RPC`, r.status); }
    if (j.error) throw new RpcError(`${method}: ${JSON.stringify(j.error).slice(0, 300)}`, typeof j.error.code === "number" ? j.error.code : null);
    return j.result as any;
  };
  const call = (to: string, fn: string, calldata: (string | bigint | number)[] = []) =>
    rpc("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: calldata.map((x) => PL.hx(x)) }, block_id: "latest" }) as Promise<string[]>;
  const classAt = (a: string) => rpc("starknet_getClassHashAt", { block_id: "latest", contract_address: PL.pad64(a) }) as Promise<string>;
  const getClassAt = (a: string) => rpc("starknet_getClassAt", { block_id: "latest", contract_address: PL.pad64(a) });
  const classExists = (h: string) => rpc("starknet_getClass", { block_id: "latest", class_hash: h }).then(() => true, (e: RpcError) => { if (e.code === 28) return false; throw e; });
  return { rpc, call, classAt, getClassAt, classExists };
}
/** Deployed (some class at the address) / not deployed (Contract not found, code 20); throws on a failed read. */
export const deployedAt = (io: Io, a: string) => io.classAt(a).then(() => true, (e: RpcError) => { if (e.code === 20) return false; throw e; });

/** Today's gas prices in fri (the latest block's header). */
export async function gasPrices(io: Io) {
  const b = await io.rpc("starknet_getBlockWithTxHashes", { block_id: "latest" });
  const f = (p: { price_in_fri?: string } | undefined) => (p?.price_in_fri ? BigInt(p.price_in_fri) : 0n);
  return { block: Number(b.block_number ?? 0), l1: f(b.l1_gas_price), l1Data: f(b.l1_data_gas_price), l2: f(b.l2_gas_price) };
}
export const strkBalance = async (io: Io, a: string) => { const r = await io.call(PL.STRK, "balance_of", [a]); return PL.U(r[0], r[1]); };

export interface SimResult { ok: boolean; fee: number; line: string; at: number; raw?: unknown }
/** starknet_simulateTransactions of ONE unsigned transaction (SKIP_VALIDATE + SKIP_FEE_CHARGE), judged by the kit's rule. */
export async function simulateOne(io: Io, tx: { type: string }): Promise<SimResult> {
  const r = await io.rpc("starknet_simulateTransactions", { block_id: "latest", transactions: [tx], simulation_flags: PL.SIM_FLAGS });
  const v = PL.simVerdict(tx.type, r?.[0]);
  return { ...v, at: Date.now() };
}
export const nonceOf = (io: Io, a: string) => io.rpc("starknet_getNonce", { block_id: "latest", contract_address: PL.pad64(a) }) as Promise<string>;

/** A receipt as one state: success only on SUCCEEDED and accepted on L2 or L1 (a pre-confirmed receipt keeps waiting). */
export function receiptState(r: { execution_status?: string; finality_status?: string; revert_reason?: string } | null): { state: "pending" | "succeeded" | "reverted"; reason?: string } {
  if (!r) return { state: "pending" };
  if (r.execution_status === "REVERTED") return { state: "reverted", reason: r.revert_reason };
  if (r.execution_status === "SUCCEEDED" && (r.finality_status === "ACCEPTED_ON_L2" || r.finality_status === "ACCEPTED_ON_L1")) return { state: "succeeded" };
  return { state: "pending" };
}
export const readReceipt = (io: Io, h: string) => io.rpc("starknet_getTransactionReceipt", { transaction_hash: h }).then(receiptState, () => receiptState(null));

// ---- the launch plan: calls.json from `plan --calls-out`, re-derived here, byte for byte -----------------------------

export interface CallsFile { plan: Record<string, any>; calls: KitCall[]; linked: Record<string, any>[] }
export interface ChainFacts {
  lockerClass: string | null; platform: string[] | null; config: string[] | null; spotTick: number; launchCount: bigint;
  migrationDeclared: boolean; tokenDeclared: boolean; ownerOldBalance: bigint;
}
/** The chain facts `plan` reads, for the locker of the calls file. */
export async function readChainFacts(io: Io, locker: string): Promise<ChainFacts> {
  const [lockerClass, platform, config, spot, lc, migrationDeclared, tokenDeclared, bal] = await Promise.all([
    io.classAt(locker).catch(() => null), io.call(locker, "platform").catch(() => null), io.call(locker, "config").catch(() => null),
    io.call(PL.CORE, "get_pool_price", PL.OLD_POOL), io.call(locker, "launch_count"), io.classExists(PINNED.migration), io.classExists(PINNED.token),
    io.call(PL.OLD, "balance_of", [OWNER]),
  ]);
  return { lockerClass, platform, config, spotTick: PL.tickOf(spot), launchCount: BigInt(lc[0]), migrationDeclared, tokenDeclared, ownerOldBalance: PL.U(bal[0], bal[1]) };
}

const norm = (c: KitCall) => ({ to: BigInt(c.contractAddress), fn: c.entrypoint, cd: c.calldata.map((x) => BigInt(x)) });
const sameCall = (a: KitCall, b: KitCall) => { const x = norm(a), y = norm(b); return x.to === y.to && x.fn === y.fn && x.cd.length === y.cd.length && x.cd.every((v, i) => v === y.cd[i]); };

export interface Rebuilt { ok: boolean; why: string[]; notes: string[]; calls: KitCall[]; newToken: string; migration: string; ownerRow: any | null }
/** Re-derive the launch multicall from the calls file's plan, the snapshot file and the chain, with the kit's own
 *  builder, and refuse unless it equals the file's calls exactly (and every rule `plan` enforces still holds now). */
export function rebuildLaunch(file: CallsFile, snap: any, chain: ChainFacts, udc: string): Rebuilt {
  const why: string[] = [], notes: string[] = [];
  const empty: Rebuilt = { ok: false, why, notes, calls: [], newToken: "", migration: "", ownerRow: null };
  const p = file?.plan;
  if (!p || !Array.isArray(file?.calls)) { why.push("not a calls file from `plan --calls-out` (no plan / calls)"); return empty; }
  const sr = PL.snapshotRefusal(snap);
  if (sr) { why.push(sr); return empty; }
  if (!PL.same(snap.root, p.snapshot?.root) || Number(snap.block) !== Number(p.snapshot?.block) || BigInt(snap.total) !== BigInt(p.snapshot?.total ?? -1)) why.push("the snapshot file is not the one this plan was made with (root / block / total differ)");
  if (!PL.same(p.owner, OWNER)) why.push(`the plan's owner ${p.owner} is not the owner wallet ${OWNER}`);
  const openMag = BigInt(String(p.openTick ?? "0").replace(/^-/, ""));
  const bidLowerMag = BigInt(String(p.bidLower ?? "0").replace(/^-/, ""));
  const claimDays = Number(p.claimDays);
  const ar = PL.planArgsRefusal({ openMag, bidLowerMag, claimDays });
  if (ar) why.push(ar);
  const pr = pauserRule({ pauserArg: String(p.pauser), owner: OWNER, windowOwner: p.windowOwner, feeWallets: [PL.MARKETING_WALLET] as never[] });
  if (!pr.ok) why.push(`pauser: ${pr.why}`);
  if (!chain.lockerClass) why.push(`no locker at ${p.locker}`);
  else if (!PL.same(chain.lockerClass, PINNED.locker)) why.push(`the locker's class ${chain.lockerClass} is not the pinned v7.1 class`);
  if (!chain.platform || !PL.same(chain.platform[0], OWNER)) why.push("the locker's platform recipient is not the owner wallet");
  if (!chain.config || !PL.same(chain.config[0], PL.CORE)) why.push("the locker's core is not Ekubo core");
  if (!chain.config || !PL.same(chain.config[1], PINNED.token)) why.push("the locker does not launch the pinned token class");
  if (!chain.tokenDeclared) why.push("the token class is not declared yet");
  if (!chain.migrationDeclared) why.push("the migration class is not declared yet");
  const g = planOpenGuard(-Number(openMag), chain.spotTick);
  if (!g.ok) why.push(`opening ${-Number(openMag)}: ${g.why} (old spot tick now ${chain.spotTick}); re-measure and re-plan`);
  else notes.push(`opening ${(g.ratio ?? NaN).toFixed(4)}x the old pool's spot now (tick ${chain.spotTick})`);
  const id = chain.launchCount + 1n;
  if (BigInt(p.launchId ?? -1) !== id) why.push(`launch id moved: the plan says ${p.launchId}, the locker's next is ${id}. Re-plan (nothing was lost).`);
  const feeMin = chain.platform ? BigInt(chain.platform[1]) : 0n, feeMax = chain.platform ? BigInt(chain.platform[2]) : 0n;
  const fr = (p.feeRangeRestored ?? []).map((x: string) => BigInt(x));
  if (fr.length !== 2 || fr[0] !== feeMin || fr[1] !== feeMax) why.push(`fee range on chain ${feeMin}-${feeMax} differs from the plan's ${fr.join("-")}`);
  if (why.length) return empty;
  const L = PL.buildLaunch(SN, {
    owner: OWNER, locker: p.locker, udc, tokenClass: chain.config![1], launchId: id, feeMin, feeMax,
    snapshot: { root: snap.root, block: snap.block, total: snap.total }, openMag, bidLowerMag, claimDays, pauser: pr.pauser, windowOwner: PL.addrOrZero(p.windowOwner, OWNER),
  });
  const ownerRow = PL.linkedPlanRow({ link: { address: OWNER, note: OWNER_LINKED[0].note }, snap, held: chain.ownerOldBalance, deployed: true, owner: OWNER, migration: L.migration });
  const orow = ownerRow as { calls?: KitCall[]; warning?: string };
  const calls: KitCall[] = [...L.calls, ...(orow.calls ?? [])];
  if (orow.warning) why.push(`owner wallet: ${orow.warning}. The disclosure says its whole leaf migrates at launch: top the old tokens back up first.`);
  if (!PL.same(L.newToken, p.newToken) || !PL.same(L.migration, p.migration)) why.push(`addresses differ: rebuilt token ${L.newToken} migration ${L.migration}, file ${p.newToken} / ${p.migration}`);
  if (calls.length !== file.calls.length) why.push(`the file has ${file.calls.length} calls, the rebuild ${calls.length}`);
  else calls.forEach((c, i) => { if (!sameCall(c, file.calls[i])) why.push(`call ${i + 1} (${c.entrypoint}) differs from the file`); });
  return { ok: !why.length, why, notes, calls, newToken: L.newToken, migration: L.migration, ownerRow };
}

/** What each launch call does, in the kit's words (calls 9 and 10 only when the owner wallet is in the snapshot). */
export const LAUNCH_CALL_LABELS = [
  "UDC deploy the new token: 1,350,000,000 to the owner wallet (salt ground so the token sorts below STRK)",
  "transfer 1,000,000,000 - R (the snapshot total) to the locker",
  "locker.set_fee_range(0, max): the launch's platform fee is 0",
  "locker.launch: 4%, spacing 19,802, opening tick, holders 2500 / buyback 2500 / marketing 5000 / creator 0, marketing = owner wallet, tax 0, burn 0, platform 0. The new pool opens here (ask side only)",
  "locker.set_fee_range(min, max): back as it was",
  "locker.set_bid(launch id, migration, bid lower)",
  "transfer R to the migration contract",
  "UDC deploy StarkpadMigrationV3 (its constructor re-checks calls 1-7 and the opening band, or the whole transaction reverts)",
  "old.approve(migration, the owner wallet's leaf)",
  "migration.migrate(leaf, leaf, proof, owner wallet): the owner wallet's own old tokens migrate in the launch transaction",
];

export { consoleAllowed } from "./deployFlag";
export { snapshotEntry };
