// How many wallet prompts a trade costs (owner 2026-11-02: "am getting 3-4 tx to sign when trying to sell or buy").
// Pure, so the count is test-pinned (scripts/batch-plan.test.mjs). A wallet that can batch atomically (EIP-5792
// wallet_sendCalls with atomic "supported", or "ready" = it upgrades the account once) signs every call of a step in
// ONE prompt; any other wallet signs them one by one, in order.

export type AtomicStatus = "supported" | "ready" | "unsupported" | undefined;

export const canBatchAtomically = (status: AtomicStatus): boolean => status === "supported" || status === "ready";

/** Wallet prompts for a trade made of `steps` (each step = the calls that can go out together; a step that waits on
 *  something off chain, like a cross-chain delivery, starts a new one). */
export function promptsFor(steps: number[], status: AtomicStatus): number {
  return steps.reduce((n, calls) => n + (calls <= 0 ? 0 : canBatchAtomically(status) ? 1 : calls), 0);
}
