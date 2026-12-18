import "server-only";
// STARKPad stock route B: leases held in the shared store (audit M5). `once` and the send queue only cover ONE process;
// two processes holding the keeper key (staging beside live, a worker beside the web server) would each step the same
// order and each pick the same nonce. A lease is one store row { by, until } moved with the store's compare-and-set
// (kvMutate): taken only when free, expired or already ours; released only by its holder; a holder that died loses it
// when `until` passes. The store failing = no lease (the caller does nothing this pass): never a second sender.
import crypto from "node:crypto";
import { kvMutate, kvSave } from "../kv";

export interface LeaseRow { by: string; until: number }
/** The store behind a lease (tests: one in-memory store shared by two "processes"). */
export interface LeaseStore {
  mutate<R>(key: string, apply: (cur: LeaseRow | null) => { next?: LeaseRow; result: R }): Promise<R>;
  /** Lets a released row expire (a final order is never leased again). */
  expire?(key: string, row: LeaseRow, ttlSec: number): Promise<void>;
}
/** This process, for every lease it takes. */
export const LEASE_OWNER = `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
const FREE: LeaseRow = { by: "", until: 0 };
const kvStore: LeaseStore = {
  mutate: <R>(key: string, apply: (cur: LeaseRow | null) => { next?: LeaseRow; result: R }) => kvMutate<LeaseRow | null, R>(key, () => null, apply),
  expire: (key, row, ttlSec) => kvSave(key, row, ttlSec),
};
export interface LeaseOpts { store?: LeaseStore; owner?: string; now?: () => number }
const leaseKey = (name: string) => `snb:lease:${name}`;

/** Take (or renew) the lease `name` for ttlMs. false = another live holder has it. Throws when the store can't say. */
export function takeLease(name: string, ttlMs: number, o: LeaseOpts = {}): Promise<boolean> {
  const by = o.owner ?? LEASE_OWNER, now = (o.now ?? Date.now)();
  return (o.store ?? kvStore).mutate(leaseKey(name), (cur) => (cur && cur.by && cur.by !== by && cur.until > now ? { result: false } : { next: { by, until: now + ttlMs }, result: true }));
}
/** Release it if it is still ours (never throws: an unreleased lease just runs out). `expireSec`: drop the row later. */
export async function dropLease(name: string, o: LeaseOpts & { expireSec?: number } = {}): Promise<void> {
  const by = o.owner ?? LEASE_OWNER, store = o.store ?? kvStore;
  try {
    const mine = await store.mutate(leaseKey(name), (cur) => (cur && cur.by === by ? { next: FREE, result: true } : { result: false }));
    if (mine && o.expireSec && store.expire) await store.expire(leaseKey(name), FREE, o.expireSec);
  } catch { /* it expires by itself */ }
}
/** Take the lease, waiting up to waitMs for a holder to finish; false = still held. */
export async function waitLease(name: string, ttlMs: number, waitMs: number, o: LeaseOpts = {}): Promise<boolean> {
  const t0 = Date.now();
  for (;;) {
    if (await takeLease(name, ttlMs, o)) return true;
    if (Date.now() - t0 >= waitMs) return false;
    await new Promise((r) => setTimeout(r, 120));
  }
}
/** An in-memory store (tests; never used by the app). */
export function memoryLeaseStore(): LeaseStore {
  const rows = new Map<string, LeaseRow>();
  return { mutate: async (key, apply) => { const m = apply(rows.get(key) ?? null); if (m.next) rows.set(key, m.next); return m.result; } };
}
