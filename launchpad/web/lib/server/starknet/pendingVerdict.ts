// What the receipt check may do with a Starknet trade row stored as `pending` (read in the pre-confirmed block before
// 2026-12-07). Pure: scripts/sn-pending-verdict.test.mjs.
//
// Deleting is the one irreversible step, so it needs the chain's word, never a node's silence: a node behind the chain,
// a fallback host that doesn't keep the transaction, a 429 or a time-out must never read as "never landed".

export type Answer = { ok: true; v: { finality_status?: string; execution_status?: string } | null } | { ok: false; code?: number; down?: true };
export type Verdict = "landed" | "reverted" | "dropped" | "wait";

/** Starknet JSON-RPC TXN_HASH_NOT_FOUND (the only error that means "unknown to this node"). */
export const TXN_HASH_NOT_FOUND = 29;
/** "not found" must hold this long after the trade's time, and be seen again this much later (two rounds). */
export const DROP_AFTER_S = 600;
export const CONFIRM_GAP_MS = 120_000;
/** at least this many distinct nodes must answer "not found" (and none may know the transaction) */
export const MIN_NOT_FOUND = 2;

/**
 * `answers`: one per node for this transaction (snRpcEachNode). `tradeTime`: the row's time (unix s). `firstNotFoundAt`:
 * when an earlier round already saw "dropped" for it (ms), else undefined.
 * - any node with a receipt decides: REVERTED -> reverted; SUCCEEDED and accepted (L2/L1) -> landed; else wait
 *   (pre-confirmed / received: still on its way).
 * - dropped only when no node knows it, at least MIN_NOT_FOUND nodes said TXN_HASH_NOT_FOUND, NO node was down (a node
 *   we could not ask might be the one that has it), the trade is DROP_AFTER_S old, and an earlier round saw the same at
 *   least CONFIRM_GAP_MS ago. Returns "wait" with `strike: true` for the first such round.
 */
export function pendingVerdict(answers: readonly Answer[], tradeTime: number, nowMs: number, firstNotFoundAt?: number): { verdict: Verdict; strike?: boolean } {
  const receipts = answers.filter((a): a is Extract<Answer, { ok: true }> => a.ok && !!a.v).map((a) => a.v!);
  if (receipts.some((r) => r.execution_status === "REVERTED")) return { verdict: "reverted" };
  if (receipts.length) {
    return receipts.some((r) => r.execution_status === "SUCCEEDED" && /^ACCEPTED_ON_L[12]$/.test(String(r.finality_status))) ? { verdict: "landed" } : { verdict: "wait" };
  }
  const notFound = answers.filter((a) => !a.ok && a.code === TXN_HASH_NOT_FOUND).length;
  const allAnswered = answers.length > 0 && answers.every((a) => (a.ok && a.v) || (!a.ok && a.code === TXN_HASH_NOT_FOUND));
  const old = Number.isFinite(tradeTime) && tradeTime > 0 && nowMs / 1000 - tradeTime > DROP_AFTER_S;
  if (!(allAnswered && notFound >= MIN_NOT_FOUND && old)) return { verdict: "wait" };
  if (firstNotFoundAt !== undefined && nowMs - firstNotFoundAt >= CONFIRM_GAP_MS) return { verdict: "dropped" };
  return { verdict: "wait", strike: firstNotFoundAt === undefined };
}


/** Which pending transactions one round asks about: `n` of them from position `from` on (wrapping), and where the next
 *  round starts. 2026-12-09: every round asked about the same newest 20; with one node refusing, "never landed" is
 *  never decided, so those 20 were asked for ever (80 background calls every 30 s) and the other 1,082 never. */
export function settleRound<T>(all: readonly T[], from: number, n: number): { txs: T[]; next: number } {
  if (!all.length || !(n > 0)) return { txs: [], next: 0 };
  const at = ((Math.floor(from) % all.length) + all.length) % all.length;
  const k = Math.min(Math.floor(n), all.length);
  const txs = Array.from({ length: k }, (_, i) => all[(at + i) % all.length]);
  return { txs, next: (at + k) % all.length };
}
