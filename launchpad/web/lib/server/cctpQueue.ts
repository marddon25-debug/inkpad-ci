import "server-only";
import { irisFetch } from "./iris";
import type { Hex } from "viem";
import { KV_ENABLED, KV_STORAGE_AVAILABLE, kvClaim, kvLoad, kvMutate } from "./kv";
import { ARC_DOMAIN, IRIS_API, burnBody, forwardFallbackOpen, isForwardHook, isTxHash, messageHeader, parseIrisMessage, type IrisMessage } from "../cctp";
import { RelayError, headOf, isNonceUsedOn, laneByDomain, receiptStatusOn, relayMint, relayerAccount, sweeperMode } from "./cctpRelayer";

// The server-side half of "close the laptop and the USDC still arrives". The browser
// REGISTERS a burn the moment the wallet returns its hash; from then on the server polls
// Circle for it and - for transfers INTO Arc, when the relayer is configured - submits the
// mint the instant the attestation is complete, whether or not any tab is open. Transfers
// OUT of Arc are tracked and re-attested here too, but their mint is the recipient's own
// wallet transaction on the destination chain. Fast messages that expire before they are
// minted are re-attested automatically.
//
// Persistence goes through lib/server/kv.ts: shared KV in production, or a JSON file under
// .data/ in local development only. Without valid production KV, `isDurable()` is false
// and registration refuses instead of promising background completion.
// The sweep runs on a 5 s interval on a long-lived node (`next dev` / `next start`) and from a
// cron hit to `/api/cctp?action=sweep` on Vercel.

export interface PendingItem {
  src: number; dst: number; tx: Hex; registeredAt: number; nextAt: number; attempts: number;
  status?: string; nonce?: Hex; arcTx?: Hex; arcTxAt?: number; reattestedAt?: number; lastError?: string; lastSeenAt?: number;
  /** First sweep that saw the attestation complete: where Circle's delivery grace starts. */
  completeAt?: number;
}
export interface PendingStore { items: Record<string, PendingItem> }
const KEY = "cctp-pending";
const MAX_ITEMS = 500;
const MAX_UNSEEN = 60; // hashes Circle has never indexed: a real burn is indexed within seconds
export const pendingId = (src: number, tx: string) => `${src}:${tx.toLowerCase()}`;

/** Whether registering here means anything: the store must outlive this request AND something
 *  must sweep it. */
export const isDurable = (): boolean => KV_STORAGE_AVAILABLE && sweeperMode() !== "none";

export async function registerPending(src: number, dst: number, tx: Hex): Promise<{ queued: boolean; already: boolean; reason?: string }> {
  if (!isDurable()) return { queued: false, already: false, reason: process.env.VERCEL ? "no durable server queue (KV + CRON_SECRET not configured)" : "server queue disabled" };
  return kvMutate<PendingStore, { queued: boolean; already: boolean }>(KEY, () => ({ items: {} }), (cur) => {
    const id = pendingId(src, tx);
    if (cur.items[id]) return { result: { queued: true, already: true } };
    const items: Record<string, PendingItem> = { ...cur.items, [id]: { src, dst, tx: tx.toLowerCase() as Hex, registeredAt: Date.now(), nextAt: Date.now() + 2_000, attempts: 0 } };
    // Bound the store WITHOUT letting junk evict real burns: never-seen hashes go first
    // (oldest first), then everything else oldest-first; items Circle knows and has not
    // minted are kept for as long as possible.
    const entries = Object.entries(items);
    const unseen = entries.filter(([, v]) => !v.status || v.status === "not_found").sort((a, b) => a[1].registeredAt - b[1].registeredAt);
    for (const [k] of unseen.slice(0, Math.max(0, unseen.length - MAX_UNSEEN))) delete items[k];
    const rest = Object.entries(items).sort((a, b) => a[1].registeredAt - b[1].registeredAt);
    for (const [k] of rest.slice(0, Math.max(0, rest.length - MAX_ITEMS))) delete items[k];
    return { next: { items }, result: { queued: true, already: false } };
  });
}
/** When the sweeper first saw this burn attested (the start of Circle's delivery grace), if it is queued. */
export async function pendingCompleteAt(src: number, tx: string): Promise<number | undefined> {
  if (!isDurable()) return undefined;
  const s = await kvLoad<PendingStore>(KEY, { items: {} }).catch(() => null);
  return s?.items?.[pendingId(src, tx)]?.completeAt;
}
export async function listPending(): Promise<PendingItem[]> {
  const s = await kvLoad<PendingStore>(KEY, { items: {} });
  return Object.values(s.items ?? {});
}

// ── Circle ──
export type IrisLookup = { status: number; msg: IrisMessage | null; notFound: boolean; error?: string };
export async function irisLookup(src: number, tx: string, timeoutMs = 8_000): Promise<IrisLookup> {
  if (!isTxHash(tx)) return { status: 400, msg: null, notFound: false, error: "bad hash" };
  let r: Response;
  try { r = await irisFetch(`${IRIS_API}/v2/messages/${src}?transactionHash=${tx}`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" }, cache: "no-store" }); }
  catch { return { status: 0, msg: null, notFound: false, error: "Circle unreachable" }; }
  const json = await r.json().catch(() => null);
  if (r.status === 404) return { status: 404, msg: null, notFound: true };
  if (r.status !== 200) return { status: r.status, msg: null, notFound: false, error: r.status === 429 ? "Circle is rate limiting" : `Circle answered ${r.status}` };
  const msg = parseIrisMessage(json);
  return msg ? { status: 200, msg, notFound: false } : { status: 200, msg: null, notFound: true };
}
/** Ask Circle for a fresh attestation of an EXPIRED fast message (new expiration block). The
 *  next status lookup returns the new message + attestation (same nonce). */
export async function reattest(nonce: Hex): Promise<{ ok: boolean; message: string }> {
  try {
    const r = await irisFetch(`${IRIS_API}/v2/reattest/${nonce}`, { method: "POST", signal: AbortSignal.timeout(8_000), headers: { accept: "application/json" }, cache: "no-store" });
    const j = await r.json().catch(() => null);
    return { ok: r.ok, message: typeof j?.message === "string" ? j.message.slice(0, 160) : `Circle answered ${r.status}` };
  } catch { return { ok: false, message: "Circle unreachable" }; }
}

// ── the sweep ──
const backoff = (attempts: number, base: number, cap: number) => Math.min(cap, base * 2 ** Math.min(attempts, 8));
export interface SweepReport { scanned: number; minted: number; submitted: number; reattested: number; dropped: number; errors: number; relayer: boolean }
let sweeping = false;
const SWEEPER_ID = `${process.env.FLY_MACHINE_ID || "local"}:${process.pid}`;

/** One pass over due items. Single-flight per process; each item's update is merged through a
 *  compare-and-set, and only the fields this pass produced are written (never a stale copy of
 *  another writer's fields). */
export async function sweepOnce(limit = 25): Promise<SweepReport> {
  const report: SweepReport = { scanned: 0, minted: 0, submitted: 0, reattested: 0, dropped: 0, errors: 0, relayer: !!relayerAccount() };
  if (sweeping) return report;
  sweeping = true;
  try {
    // Both machines run this sweeper: one pass per 5 s slot site-wide (twice the Circle calls and a
    // race into the relayer otherwise).
    if (KV_ENABLED && !(await kvClaim(`cctp-sweep:${Math.floor(Date.now() / 5_000)}`, SWEEPER_ID, 10).catch(() => false))) return report;
    const now = Date.now();
    const due = (await listPending()).filter((i) => i.nextAt <= now).sort((a, b) => a.nextAt - b.nextAt).slice(0, limit);
    if (!due.length) return report;
    const updates = new Map<string, Partial<PendingItem> | null>(); // null = remove
    for (const item of due) {
      report.scanned++;
      const id = pendingId(item.src, item.tx);
      const dstLane = laneByDomain(item.dst ?? ARC_DOMAIN);
      const next: Partial<PendingItem> = { attempts: item.attempts + 1, lastSeenAt: Date.now() };
      try {
        if (!dstLane) { updates.set(id, null); report.dropped++; continue; }
        const look = await irisLookup(item.src, item.tx);
        if (look.error) { next.lastError = look.error; next.nextAt = Date.now() + backoff(item.attempts, 5_000, 120_000); updates.set(id, next); report.errors++; continue; }
        if (look.notFound) {
          // Circle indexes a burn within seconds; a hash unseen for 30 minutes is not a burn we can help.
          if (Date.now() - item.registeredAt > 30 * 60_000) { updates.set(id, null); report.dropped++; continue; }
          next.status = "not_found"; next.nextAt = Date.now() + backoff(item.attempts, 5_000, 300_000); updates.set(id, next); continue;
        }
        const m = look.msg!;
        next.status = m.status; next.lastError = undefined;
        if (m.status !== "complete" || !m.message || !m.attestation || !m.eventNonce) {
          next.nextAt = Date.now() + (item.attempts < 30 ? 5_000 : 30_000); updates.set(id, next); continue;
        }
        const h = messageHeader(m.message);
        if (h.destinationDomain !== (item.dst ?? ARC_DOMAIN)) { updates.set(id, null); report.dropped++; continue; }
        next.nonce = h.nonce;
        if (await isNonceUsedOn(dstLane.id, h.nonce)) { updates.set(id, null); report.minted++; continue; }
        // A mint we submitted earlier: give it a moment, then judge it by its receipt.
        if (item.arcTx) {
          const st = await receiptStatusOn(dstLane.id, item.arcTx);
          if (st === "pending" && Date.now() - (item.arcTxAt ?? 0) < 3 * 60_000) { next.nextAt = Date.now() + 5_000; updates.set(id, next); continue; }
          if (st === "success") { updates.set(id, null); report.minted++; continue; }
          next.arcTx = undefined; next.arcTxAt = undefined; // dropped or reverted: try again below
        }
        // Fast messages expire on the destination; past the block, ask Circle for a fresh attestation.
        const body = burnBody(m.message);
        const exp = body.expirationBlock;
        if (exp > 0n) {
          const head = await headOf(dstLane.id);
          if (head >= exp) {
            if (!item.reattestedAt || Date.now() - item.reattestedAt > 10 * 60_000) {
              const r = await reattest(h.nonce);
              next.reattestedAt = Date.now(); next.lastError = r.ok ? undefined : `re-attest: ${r.message}`; if (r.ok) report.reattested++;
            }
            next.nextAt = Date.now() + 15_000; updates.set(id, next); continue;
          }
        }
        // A burn that asked Circle to deliver it is Circle's to mint. The relayer steps in only once
        // Circle says it will not (forwardState FAILED) or has had its grace period since the
        // attestation: a mint that races Circle's own spends the relayer's gas and changes nothing
        // for the recipient. Re-read every 10 s meanwhile, so the fallback is not a cron tick late.
        if (isForwardHook(body.hookData)) {
          next.completeAt = item.completeAt ?? Date.now();
          if (!forwardFallbackOpen(m.forwardState, next.completeAt, Date.now())) { next.nextAt = Date.now() + 10_000; updates.set(id, next); continue; }
        }
        // Only mints INTO Arc are relayed; a transfer out of Arc waits for its owner's wallet.
        if (h.destinationDomain !== ARC_DOMAIN || !relayerAccount()) { next.nextAt = Date.now() + 10 * 60_000; updates.set(id, next); continue; }
        const res = await relayMint(m.message, m.attestation);
        if ("alreadyMinted" in res) { updates.set(id, null); report.minted++; continue; }
        if ("arcTx" in res && res.arcTx) { next.arcTx = res.arcTx; next.arcTxAt = Date.now(); report.submitted++; }
        next.nextAt = Date.now() + 5_000; updates.set(id, next);
      } catch (e: any) {
        report.errors++;
        next.lastError = e instanceof RelayError ? e.message : String(e?.shortMessage ?? e?.message ?? e).slice(0, 160);
        next.nextAt = Date.now() + backoff(item.attempts, 5_000, 300_000);
        updates.set(id, next);
      }
    }
    await kvMutate<PendingStore, void>(KEY, () => ({ items: {} }), (cur) => {
      const items = { ...cur.items };
      for (const [id, v] of updates) {
        if (v === null) delete items[id];
        else if (items[id]) items[id] = { ...items[id], ...v }; // merge onto the CURRENT record, never a stale copy
      }
      return { next: { items }, result: undefined };
    });
    return report;
  } finally { sweeping = false; }
}

/** On a long-lived node, run the sweep every 5 s in-process. On Vercel (no long-lived process)
 *  this is a no-op and an EXTERNAL scheduler must call `/api/cctp/sweep` with the cron secret.
 *  There is no vercel.json in this repo and no cron is registered in the build output - Hobby
 *  plans reject a schedule finer than daily, which is not a bridge - so `sweeperMode()` only
 *  reports "cron" once the operator sets CCTP_SWEEP_CRON=1 alongside KV and CRON_SECRET, and
 *  until then the UI stops promising that transfers finish with the tab closed.
 *  The interval is never started during `next build` (phase env) or in a non-server context. */
export function ensureSweeper(): void {
  if (sweeperMode() !== "interval" || process.env.NEXT_PHASE === "phase-production-build") return;
  const g = globalThis as unknown as { __cctpSweeper?: { timer: ReturnType<typeof setInterval> } };
  if (g.__cctpSweeper) return;
  const timer = setInterval(() => { sweepOnce().catch(() => {}); }, 5_000);
  timer.unref?.();
  g.__cctpSweeper = { timer };
}
