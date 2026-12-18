import "server-only";
import { hash } from "starknet";
import { snAddress } from "../../starknet/encode";
import { LAUNCHY_FACTORY } from "../../starknet/launchyFactory";
import { QUBYT_LAUNCHERS, qubytCreatorOf } from "../../starknet/qubytSource";
import { kvLoad, kvSave } from "../kv";
import { snBackground, snCall, snRpc, StarknetRpcError } from "./rpc";

/**
 * One deployer wallet per Starknet token, for the holders list's single DEV tag (owner 2026-12-14: "only label
 * deployer"). Best source per kind, first that answers:
 *  1. a STARKPad pool launch: its recorded creator (passed in, no read);
 *  2. a record that names the creator (a Qubyt token's launcher creator, the curve pad's index; passed in);
 *  3. a launch record on chain: the Launchy factory's creator(token), a Qubyt launcher's get_launch creator, a curve
 *     pad's get_launch creator (a few calls; measured 2026-12-14: QBYT's deploy transaction was sent by 0x042f..1f20,
 *     which paid the launcher, while its launch names 0x0705..388d as creator: the record wins);
 *  4. anything else: the account that sent the token's deploy transaction (the block it first exists in, found by
 *     bisecting get_class_hash_at, ~24 calls; the token's first event there names the transaction; its sender, or the
 *     account inside an outside-execution call when a relayer/paymaster sent it). Never a factory or relayer.
 * A deployer never changes: a found one is kept for good (memory + shared store); "unknown" is kept 6 h, then asked
 * again. Reads run once per token, in the background RPC lane, never per page view. Unknown: no label, no guess.
 */
const KEY = (t: string) => `starknet:deployer:v1:${t}`;
const UNKNOWN_TTL_MS = 6 * 3600_000;
type Entry = { d: string | null; via: string; at: number };
const mem = new Map<string, Entry>();
const flight = new Map<string, Promise<Entry>>();
/** A crawler opening many token pages must not start dozens of ~24-call bisects at once (parent 2026-12-14): at most
 *  MAX_RUNNING resolutions at a time and MAX_BISECTS_PER_MIN new deploy-transaction searches a minute. Over either cap
 *  the answer is "unknown" (no label), kept only RETRY_MS in memory and never stored, so it is asked again soon. The
 *  record lookups (1-2 calls each) stay outside the bisect cap. */
export const MAX_RUNNING = 2, MAX_BISECTS_PER_MIN = 20, RETRY_MS = 60_000;
const lim = { running: 0, bisects: [] as number[] };
/** Takes one deploy-transaction search from the per-minute budget (false: over it). */
export function takeBisect(now = Date.now()): boolean {
  lim.bisects = lim.bisects.filter((t) => now - t < 60_000);
  if (lim.bisects.length >= MAX_BISECTS_PER_MIN) return false;
  lim.bisects.push(now);
  return true;
}
const retrySoon = (via: string): Entry => ({ d: null, via, at: Date.now() - UNKNOWN_TTL_MS + RETRY_MS });
/** Test seams: the store and the readers (lib code always uses the defaults). */
export const deps = {
  load: (k: string) => kvLoad<Entry | null>(k, null),
  save: (k: string, v: Entry) => kvSave(k, v),
  records: [] as [string, (t: string) => Promise<string | null>][],
  bisect: (t: string): Promise<string | null> => deploySender(t),
};
export function resetDeployerForTests() { mem.clear(); flight.clear(); lim.running = 0; lim.bisects = []; }

/** The deployer already known in this process (no read): for the quick first paint. */
export function deployerCached(token: string): string | undefined {
  return mem.get(snAddress(token))?.d ?? undefined;
}

export interface DeployerHints { launchCreator?: string; recordCreator?: string }

/** The token's deployer, or null when unknown. Waits at most `waitMs` for a first resolution (it keeps running in
 *  the background and the next read has it). */
export async function deployerOf(tokenIn: string, hints: DeployerHints = {}, waitMs = 1_500): Promise<string | null> {
  const token = snAddress(tokenIn);
  if (!token) return null;
  const direct = snAddress(hints.launchCreator ?? "") || snAddress(hints.recordCreator ?? "");
  if (direct) {
    if (mem.get(token)?.d !== direct) mem.set(token, { d: direct, via: hints.launchCreator ? "launch" : "record", at: Date.now() });
    return direct;
  }
  const hit = mem.get(token);
  if (hit && (hit.d || Date.now() - hit.at < UNKNOWN_TTL_MS)) return hit.d;
  let p = flight.get(token);
  if (!p) {
    if (lim.running >= MAX_RUNNING) return null; // over the cap: unknown now, asked again on a later read
    lim.running++;
    p = snBackground(() => resolve(token)).catch(() => retrySoon("error"))
      .then((e) => (mem.set(token, e), e)).finally(() => { flight.delete(token); lim.running--; });
    flight.set(token, p);
  }
  const got = await Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), waitMs))]);
  return got?.d ?? null;
}

async function resolve(token: string): Promise<Entry> {
  const stored = await deps.load(KEY(token)).catch(() => null);
  if (stored && (stored.d || Date.now() - stored.at < UNKNOWN_TTL_MS)) return stored;
  // (a reader that failed, or the bisect budget spent: unknown for now, not stored, asked again in RETRY_MS)
  let failed = false;
  const records = deps.records.length ? deps.records : ([["launchy", launchyCreator], ["qubyt", qubytCreator], ["curve", curveCreator]] as const);
  for (const [name, read] of records) {
    const got = await read(token).catch(() => ((failed = true), null));
    const d = got ? snAddress(got) : "";
    if (d) return keep(token, { d, via: name, at: Date.now() });
  }
  if (!takeBisect()) return retrySoon("capped");
  const sent = await deps.bisect(token).catch(() => ((failed = true), null));
  if (sent && snAddress(sent)) return keep(token, { d: snAddress(sent), via: "deploy-tx", at: Date.now() });
  return failed ? retrySoon("error") : keep(token, { d: null, via: "unknown", at: Date.now() });
}
function keep(token: string, e: Entry): Entry {
  void deps.save(KEY(token), e).catch(() => {});
  return e;
}

/** A Launchy-factory token's creator, as the factory records it (null: not one of its tokens). */
export async function launchyCreator(token: string): Promise<string | null> {
  const isMeme = await snCall(LAUNCHY_FACTORY, "is_memecoin", [token]);
  if (!(BigInt(isMeme[0] ?? "0") > 0n)) return null;
  return snAddress((await snCall(LAUNCHY_FACTORY, "creator", [token]))[0] ?? "") || null;
}

/** A Qubyt token's creator, as its launcher records it (null: no Qubyt launcher launched it). */
export async function qubytCreator(token: string): Promise<string | null> {
  for (const l of QUBYT_LAUNCHERS) {
    const c = qubytCreatorOf(await snCall(l, "get_launch", [token]).catch(() => [] as string[]), token);
    if (c) return snAddress(c) || null;
  }
  return null;
}

/** A STARKPad curve-pad token's creator: get_launch (token, creator, ...) on the pad that launched it. */
export async function curveCreator(token: string): Promise<string | null> {
  const { curvePads } = await import("./curve");
  for (const pad of curvePads()) {
    const r = await snCall(pad, "get_launch", [token]).catch(() => [] as string[]);
    if (r.length >= 2 && r[0] && BigInt(r[0]) === BigInt(token)) return snAddress(r[1]) || null;
  }
  return null;
}

const notDeployed = (e: unknown) => e instanceof StarknetRpcError && e.code === 20; // CONTRACT_NOT_FOUND
/** Whether the contract exists at `block` (null: the node could not say, e.g. a pruned or refused read). */
async function existsAt(token: string, block: number): Promise<boolean | null> {
  try {
    await snRpc("starknet_getClassHashAt", { block_id: { block_number: block }, contract_address: token });
    return true;
  } catch (e) {
    return notDeployed(e) ? false : null;
  }
}

/** The first block the contract exists in (null when a read could not decide). */
export async function deployBlock(token: string, head: number, exists = existsAt): Promise<number | null> {
  if ((await exists(token, head)) !== true) return null;
  let lo = 0, hi = head; // invariant: exists(hi), and nothing at or below lo-1 has been seen to exist
  if (await exists(token, 0)) return 0;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    const at = await exists(token, mid);
    if (at === null) return null;
    if (at) hi = mid;
    else lo = mid;
  }
  return hi;
}

const OUTSIDE = new Set(["execute_from_outside", "execute_from_outside_v2", "execute_from_outside_v3"].map((n) => BigInt(hash.getSelectorFromName(n))));
/** The account that really sent an INVOKE: its sender, or (a relayer / paymaster carrying a signed outside execution)
 *  the account the outside execution runs on. Multicall calldata: [n, (to, selector, len, ...data) x n]. */
export function realSender(tx: { type?: string; sender_address?: string; calldata?: string[] }): string | null {
  if (tx.type !== "INVOKE" || !tx.sender_address) return null;
  const c = tx.calldata ?? [];
  try {
    const n = Number(BigInt(c[0] ?? "0"));
    let i = 1;
    for (let k = 0; k < n && i + 2 < c.length; k++) {
      const to = c[i], sel = BigInt(c[i + 1]), len = Number(BigInt(c[i + 2]));
      if (OUTSIDE.has(sel)) return snAddress(to) || null;
      i += 3 + len;
    }
  } catch {
    /* not the multicall layout: the sender stands */
  }
  return snAddress(tx.sender_address) || null;
}

/** The account that sent the transaction deploying `token` (null when it can't be pinned down). */
export async function deploySender(token: string): Promise<string | null> {
  const head = Number(await snRpc<number>("starknet_blockNumber", []));
  const b = await deployBlock(token, head);
  if (b === null) return null;
  // The token's first event in that block is in its deploy transaction (a contract can't emit before it exists).
  const ev = await snRpc<{ events: { transaction_hash: string }[] }>("starknet_getEvents", { filter: { address: token, from_block: { block_number: b }, to_block: { block_number: b }, chunk_size: 10 } });
  const h = ev.events?.[0]?.transaction_hash;
  if (!h) return null;
  const tx = await snRpc<{ type?: string; sender_address?: string; calldata?: string[] }>("starknet_getTransactionByHash", { transaction_hash: h });
  return realSender(tx);
}
