import "server-only";
import crypto from "node:crypto";
import { getAddress } from "viem";
import { kvLoad, kvMutate } from "./kv";
import { PLATFORM_OWNER, verifySignature, verificationMessage, setVerified, verifiedCreators } from "./verify";
import { claimOwnerDecision, decisionIssued } from "./ownerDecision";
import { listPayments } from "./kycPayments";
import { badgeMessage, type BadgeKind, type BadgeState, type AuditEntry, type QueueRow, type BadgeHolder } from "../client/badges";

// Server half of the platform badge console.
//
// WHAT A BADGE IS: a statement BY THIS PLATFORM, signed by the platform owner. KYC says an
// identity document was checked. Vetted says we looked at the project and formed a
// favourable view of the team's intent - an opinion, and the UI says so. Neither is a
// promise about the token, and neither is granted by paying.
//
// PAYMENT AND BADGE ARE SEPARATE PATHS, DELIBERATELY:
//   $199 -> lib/server/kycPayments.ts -> an application with status "paid"/"approved".
//   badge -> setVerified() / setVetted() here, each needing a fresh owner signature.
// Nothing in kycPayments.ts calls into this module, and reviewPayment() only writes the
// application's own status. Money can open a queue entry; it cannot grant trust.
//
// KYC deliberately writes the EXISTING registry in verify.ts rather than a second list, so
// the badge this console grants is the same one the token cards and SafetyPanel render.

// Drift guard. The signed bytes are built client-side (lib/client/badges.ts) and verified
// server-side; if the two KYC builders ever diverge, every grant would 403 with no clue why.
// Fail loudly at import instead.
{
  const probe = "0x0000000000000000000000000000000000000001";
  for (const grant of [true, false]) {
    if (badgeMessage("kyc", probe, grant, 1) !== verificationMessage(probe, grant, 1)) {
      throw new Error("badges: KYC message drifted from verify.ts verificationMessage()");
    }
  }
}

export type { BadgeKind, BadgeState, AuditEntry, QueueRow, BadgeHolder };

const VETTED_KEY = "badgesVetted";
const AUDIT_KEY = "badgesAudit";
/** Keep the trail bounded - it lives in one blob. Oldest entries fall off. */
const AUDIT_MAX = 500;
const REASON_MAX = 200;

interface VettedRecord {
  at: number;
  by: string;
  reason?: string;
}
type VettedStore = Record<string, VettedRecord>; // lowercase address -> record
type AuditStore = { entries: AuditEntry[] };

const emptyVetted = (): VettedStore => ({});
const emptyAudit = (): AuditStore => ({ entries: [] });

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const now = () => Math.floor(Date.now() / 1000);

export async function isVetted(subject: string): Promise<boolean> {
  if (!isAddr(subject)) return false;
  return !!(await kvLoad<VettedStore>(VETTED_KEY, emptyVetted()))[subject.toLowerCase()];
}

/** Both badges for one address. */
export async function badgeStateOf(subject: string): Promise<BadgeState> {
  if (!isAddr(subject)) return { kyc: false, vetted: false };
  const lc = subject.toLowerCase();
  const [kycList, vetted] = await Promise.all([verifiedCreators(), kvLoad<VettedStore>(VETTED_KEY, emptyVetted())]);
  const rec = vetted[lc];
  return { kyc: kycList.some((a) => a.toLowerCase() === lc), vetted: !!rec, vettedAt: rec?.at };
}

/** Newest first, capped. Public on purpose: an audit trail nobody can read is not one. */
export async function badgeAudit(limit = 60): Promise<AuditEntry[]> {
  const s = await kvLoad<AuditStore>(AUDIT_KEY, emptyAudit());
  return s.entries.slice(0, Math.max(1, Math.min(200, limit)));
}

async function recordAudit(entry: AuditEntry): Promise<void> {
  // Atomic: the trail is one blob, and two decisions landing together through a plain
  // load/save would silently drop whichever was written first - the exact record you
  // most need when two reviewers act at once.
  await kvMutate<AuditStore, void>(AUDIT_KEY, emptyAudit, (s) => {
    s.entries = [entry, ...(s.entries ?? [])].slice(0, AUDIT_MAX);
    return { next: s, result: undefined };
  });
}

/** Set the Vetted badge. Owner-signed; the message binds subject + decision. */
async function setVetted(subject: string, grant: boolean, signature: `0x${string}`, reason: string | undefined, chain: string | null | undefined, issuedRaw: unknown): Promise<void> {
  const s = getAddress(subject);
  const issued = decisionIssued(issuedRaw);
  const ok = await verifySignature(PLATFORM_OWNER, badgeMessage("vetted", s, grant, issued), signature, chain);
  if (!ok) throw bad("signature is not from the platform owner", 403);
  await claimOwnerDecision("vetted", s, issued);
  const lc = s.toLowerCase();
  await kvMutate<VettedStore, void>(VETTED_KEY, emptyVetted, (cur) => {
    if (grant) cur[lc] = { at: now(), by: PLATFORM_OWNER, reason };
    else delete cur[lc];
    return { next: cur, result: undefined };
  });
}

/**
 * Grant or revoke a badge. The ONLY write path, for either badge.
 *
 * `signature` must cover badgeMessage(kind, subject, grant) exactly - so the blob that
 * revokes cannot be replayed to grant, and a KYC blob cannot be replayed as Vetted. The
 * per-badge setter re-verifies it itself; the owner check here is the cheap first gate.
 */
export async function setBadge(input: {
  kind: BadgeKind;
  subject: string;
  grant: boolean;
  signer: string;
  signature: `0x${string}`;
  /** the ms timestamp the owner signed into the message */
  issued: unknown;
  reason?: string;
  chain?: string | null;
}): Promise<{ state: BadgeState; entry: AuditEntry }> {
  if (input.kind !== "kyc" && input.kind !== "vetted") throw bad("unknown badge");
  if (!isAddr(input.subject)) throw bad("bad subject address");
  // Case-insensitive: a mixed-case address with a broken checksum is a 403 like any other
  // wrong signer, not a thrown 500 out of getAddress().
  if (!isAddr(input.signer) || input.signer.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) {
    throw bad("not the platform owner", 403);
  }
  const subject = getAddress(input.subject);
  const reason = input.reason ? String(input.reason).slice(0, REASON_MAX).trim() || undefined : undefined;

  if (input.kind === "kyc") {
    // Straight into the existing registry - same message, same verification, one list.
    await setVerified(subject, input.grant, input.signature, input.chain, input.issued);
  } else {
    await setVetted(subject, input.grant, input.signature, reason, input.chain, input.issued);
  }

  const entry: AuditEntry = {
    id: crypto.randomUUID(),
    at: now(),
    badge: input.kind,
    action: input.grant ? "grant" : "revoke",
    subject,
    by: PLATFORM_OWNER,
    reason,
  };
  await recordAudit(entry);
  return { state: await badgeStateOf(subject), entry };
}

/** The review queue: every fee application, newest first, each row carrying the badges its
 *  creator currently holds. Read ONCE per call, not per row. */
export async function reviewQueue(): Promise<{ queue: QueueRow[]; holders: BadgeHolder[] }> {
  const [payments, kycList, vetted] = await Promise.all([
    listPayments(),
    verifiedCreators(),
    kvLoad<VettedStore>(VETTED_KEY, emptyVetted()),
  ]);
  const kycSet = new Set(kycList.map((a) => a.toLowerCase()));
  const stateOf = (addr: string): BadgeState => {
    const lc = addr.toLowerCase();
    const rec = vetted[lc];
    return { kyc: kycSet.has(lc), vetted: !!rec, vettedAt: rec?.at };
  };

  const queue: QueueRow[] = payments.map((p) => ({
    id: p.id,
    creator: p.creator,
    chain: p.chain,
    asset: p.asset,
    amount: p.amount,
    usdAtPayment: p.usdAtPayment,
    txHash: p.txHash,
    paidAt: p.paidAt,
    status: p.status,
    reviewedAt: p.reviewedAt,
    note: p.note,
    state: stateOf(p.creator),
  }));

  const seen = new Set<string>();
  const holders: BadgeHolder[] = [];
  for (const a of [...kycSet, ...Object.keys(vetted)]) {
    if (seen.has(a)) continue;
    seen.add(a);
    holders.push({ subject: getAddress(a), state: stateOf(a) });
  }
  holders.sort((x, y) => (y.state.vettedAt ?? 0) - (x.state.vettedAt ?? 0));
  return { queue, holders };
}
