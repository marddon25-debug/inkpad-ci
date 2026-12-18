import "server-only";
import { getAddress } from "viem";
import { kvLoad, kvMutate, kvRead } from "./kv";

// LEGACY, READ-ONLY: the creator-level $199 KYC application fee, RETIRED 2026-10-16.
//
// KYC is now applied for per TOKEN, $299, through /api/kyc (lib/server/kycApplications.ts),
// which carried this module's verification rules forward (receipt-first checks, payer = the
// wallet the badge attaches to, one transaction = one application, a live price only).
//
// What stays here is the record of applications already paid: the owner can still list and
// review them (components/BadgeAdmin.tsx via /api/kyc-fee), and a creator whose application was
// APPROVED keeps the KYC badge (lib/server/kycApplications.ts kycBadges() honours it). Nothing
// here quotes, prices or accepts a payment any more.
//
// SOL was never verifiable and was removed before the retirement; "SOL" stays in PayAsset only
// so an old record still typechecks and renders.

export type PayAsset = "ETH" | "USDC" | "USDT" | "SOL";
export type PayStatus = "paid" | "approved" | "rejected";

export interface KycPayment {
  id: string;
  creator: string; // the wallet the badge would attach to (checksummed)
  chain: string; // launchpad chain key, or "solana"
  asset: PayAsset;
  txHash: string;
  /** Raw amount received, decimal string in the asset's own units. */
  amount: string;
  /** USD value AT THE TIME WE VERIFIED, so a later price move can't retro-invalidate it. */
  usdAtPayment: number;
  status: PayStatus;
  paidAt: number;
  reviewedAt?: number;
  note?: string;
}

type Store = { payments: Record<string, KycPayment>; seen: Record<string, string> }; // txHash -> id
const KEY = "kycPayments";
const empty = (): Store => ({ payments: {}, seen: {} });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

/** Every application, newest first - the owner dashboard's list. */
export async function listPayments(status?: PayStatus): Promise<KycPayment[]> {
  const s = await load();
  return Object.values(s.payments)
    .filter((p) => !status || p.status === status)
    .sort((a, b) => b.paidAt - a.paidAt);
}

/** Has this creator paid and been approved? Payment alone is deliberately not enough. */
export async function paymentStatusOf(creator: string): Promise<PayStatus | null> {
  if (!isAddr(creator)) return null;
  const want = getAddress(creator);
  const s = await load();
  const mine = Object.values(s.payments).filter((p) => p.creator === want).sort((a, b) => b.paidAt - a.paidAt);
  return mine[0]?.status ?? null;
}

/** Owner decision on an application. Granting the BADGE itself remains the separate,
 *  owner-signed setVerified() call - this only records the review outcome. */
export async function reviewPayment(id: string, status: Exclude<PayStatus, "paid">, note?: string): Promise<KycPayment> {
  const trimmed = note ? String(note).slice(0, 300) : undefined;
  const p = await kvMutate<Store, KycPayment | null>(KEY, empty, (s) => {
    const rec = s.payments[id];
    if (!rec) return { result: null };
    rec.status = status;
    rec.reviewedAt = Math.floor(Date.now() / 1000);
    if (trimmed) rec.note = trimmed;
    return { next: s, result: rec };
  });
  if (!p) throw bad("application not found", 404);
  return p;
}

/** Creators (lowercase) whose legacy application the owner APPROVED - they keep the KYC badge.
 *  null when the store did not read (the caller then changes nothing rather than strip badges). */
export async function approvedCreators(): Promise<Set<string> | null> {
  const r = await kvRead<Store>(KEY, empty());
  if (!r.read) return null;
  return new Set(Object.values(r.v.payments ?? {}).filter((p) => p.status === "approved" && isAddr(p.creator)).map((p) => p.creator.toLowerCase()));
}
