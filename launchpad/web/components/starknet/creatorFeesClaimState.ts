// After a creator-fee claim lands, the card must not offer "Claim" again on the pre-claim numbers (2026-12-07 audit
// M3: the re-read came back with the old amounts for up to 60 s and a second click paid nothing but gas). Pure, so the
// rule is tested as shipped (scripts/starknet-creator-fees-claimed.test.mjs).

export interface FeeReading {
  eligible: boolean;
  receive: { address: string; raw: string }[] | null;
  pending?: boolean;
}

/** What a claim was sent against: its amounts, and when its receipt landed. */
export interface Claimed<F extends FeeReading = FeeReading> {
  sig: string;
  at: number;
  /** the reading the claim was sent on, shown (as pending) while the new one is not in */
  before: F | null;
}

/** How long the card waits for a read that differs from the pre-claim one before it trusts what it reads. */
export const CLAIM_SETTLE_MS = 30_000;

export const feeSig = (f: FeeReading | null | undefined): string =>
  !f ? "none" : f.receive === null ? "unknown" : JSON.stringify(f.receive.map((r) => [r.address.toLowerCase(), r.raw]));

export function markClaimed<F extends FeeReading>(f: F | null, now: number): Claimed<F> {
  return { sig: feeSig(f), at: now, before: f };
}

/**
 * The reading to show while a claim settles. Until a read with known amounts that differ from the claimed ones
 * arrives (or CLAIM_SETTLE_MS passes with a read in hand), the card shows the pre-claim reading as `pending`: the
 * Claim button stays disabled ("Reading…"). `settled` says the claimed marker can be dropped.
 */
export function claimView<F extends FeeReading>(raw: F | null, claimed: Claimed<F> | null, now: number): { f: F | null; settled: boolean } {
  if (!claimed) return { f: raw, settled: true };
  const fresh = !!raw && !raw.pending && (!raw.eligible || (raw.receive !== null && feeSig(raw) !== claimed.sig));
  const expired = now - claimed.at >= CLAIM_SETTLE_MS && !!raw && !raw.pending;
  if (fresh || expired) return { f: raw, settled: true };
  const shown = raw ?? claimed.before;
  return { f: shown ? { ...shown, pending: true } : null, settled: false };
}
