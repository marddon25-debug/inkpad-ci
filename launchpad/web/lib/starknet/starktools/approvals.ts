// StarkTools approvals: which contracts may still spend the connected wallet's tokens, and revoking them. Reads are
// allowance(owner, spender) for every (token, spender) pair, batched through the multicall; a revoke is
// approve(spender, 0) on the token, several in one multicall transaction. Removing an approval can never move tokens.
// A row turns "revoked" only after its transaction's success receipt AND a fresh allowance read of 0. Pure
// (scripts/starktools.test.mjs pins it, including what the STARKPad account's sign policy does with each revoke).
import { SEL_ALLOWANCE, type ViewCall } from "./multicall";
import { normAddress } from "./addresses";

export interface ApprovalToken { address: string; symbol: string; decimals: number }
/** `role`: the sign-policy role of a known contract (lib/starknet/signPolicy.ts ContractRole), absent for a pasted one. */
export interface Spender { address: string; label: string; role?: string }
export interface Approval { token: ApprovalToken; spender: Spender; raw: bigint; unlimited: boolean }

/** At or above this the approval is shown as unlimited (wallets use 2^128-1 or 2^256-1 for "max"). */
export const UNLIMITED_FROM = 1n << 128n;
/** Revokes per transaction: each is a small call; 20 keep any account class far inside its call-count limits. */
export const REVOKES_PER_TX = 20;
/** At most this many spenders the user may add by hand (each adds one read per token). */
export const MAX_EXTRA_SPENDERS = 20;
/** Roles whose zero-approval the STARKPad account signs without its confirm sheet today (the roles signPolicy.ts PULLS
 *  knows). A revoke to any other spender shows the sheet once; see docs/STARKTOOLS_PARITY_PLAN.md section 6. */
export const AUTO_REVOKE_ROLES: ReadonlySet<string> = new Set(["avnu", "router", "curvePad", "vault", "cctpMessenger"]);

const pairKey = (token: string, spender: string) => `${normAddress(token)}>${normAddress(spender)}`;
export const approvalKey = (a: { token: { address: string }; spender: { address: string } }) => pairKey(a.token.address, a.spender.address);

/** Distinct, valid spenders (known first, then the user's), at most MAX_EXTRA_SPENDERS extra. */
export function mergeSpenders(known: readonly Spender[], extra: readonly string[]): { spenders: Spender[]; bad: string[] } {
  const out: Spender[] = [], seen = new Set<string>(), bad: string[] = [];
  for (const s of known) { const a = normAddress(s.address); if (a && !seen.has(a)) { seen.add(a); out.push({ ...s, address: a }); } }
  let added = 0;
  for (const e of extra) {
    const t = e.trim();
    if (!t) continue;
    const a = normAddress(t);
    if (!a) { bad.push(t); continue; }
    if (seen.has(a) || added >= MAX_EXTRA_SPENDERS) continue;
    seen.add(a); added++;
    out.push({ address: a, label: "Contract you added" });
  }
  return { spenders: out, bad };
}

/** The reads: one allowance(owner, spender) per token x spender, in a fixed order (token-major). */
export function allowanceReads(owner: string, tokens: readonly ApprovalToken[], spenders: readonly Spender[]): { calls: ViewCall[]; pairs: { token: ApprovalToken; spender: Spender }[] } {
  const o = normAddress(owner);
  if (!o) throw new Error("not a Starknet address");
  const calls: ViewCall[] = [], pairs: { token: ApprovalToken; spender: Spender }[] = [];
  for (const token of tokens) for (const spender of spenders) {
    calls.push({ to: normAddress(token.address), selector: SEL_ALLOWANCE, calldata: [o, normAddress(spender.address)] });
    pairs.push({ token, spender });
  }
  return { calls, pairs };
}

/** The approvals still standing (> 0), largest risk first (unlimited, then by token). Unread pairs (null) are counted
 *  separately: an unread pair is never shown as "no approval". */
export function standing(pairs: readonly { token: ApprovalToken; spender: Spender }[], raws: readonly (bigint | null)[]): { approvals: Approval[]; unread: number } {
  const approvals: Approval[] = [];
  let unread = 0;
  pairs.forEach((p, i) => {
    const v = raws[i];
    if (v === null || v === undefined) { unread++; return; }
    if (v > 0n) approvals.push({ token: p.token, spender: p.spender, raw: v, unlimited: v >= UNLIMITED_FROM });
  });
  approvals.sort((a, b) => Number(b.unlimited) - Number(a.unlimited) || a.token.symbol.localeCompare(b.token.symbol));
  return { approvals, unread };
}

export interface SnCall { contract_address: string; entry_point: string; calldata: string[] }

/** approve(spender, 0) for each, split REVOKES_PER_TX per transaction. */
export function revokeCalls(list: readonly { token: { address: string }; spender: { address: string } }[]): SnCall[][] {
  const calls = list.map((a) => ({ contract_address: normAddress(a.token.address), entry_point: "approve", calldata: [normAddress(a.spender.address), "0x0", "0x0"] }));
  if (calls.some((c) => !c.contract_address || !c.calldata[0])) throw new Error("not a Starknet address");
  const out: SnCall[][] = [];
  for (let i = 0; i < calls.length; i += REVOKES_PER_TX) out.push(calls.slice(i, i + REVOKES_PER_TX));
  return out;
}

/** True when every call is a zero approval (the only thing this tool signs). */
export const onlyRevokes = (calls: readonly SnCall[]) => calls.length > 0 && calls.every((c) => c.entry_point === "approve" && c.calldata.length === 3 && BigInt(c.calldata[1]) === 0n && BigInt(c.calldata[2]) === 0n);

// ── the journal: sent revokes, in this browser, so a reload checks them again instead of sending twice ──────────────
export interface RevokeSent { hash: string; keys: string[]; at: number }
export const JOURNAL_TTL_MS = 24 * 3_600_000;

/** Entries younger than the TTL, newest last, at most 50. */
export function pruneJournal(j: readonly RevokeSent[], now: number): RevokeSent[] {
  return j.filter((e) => e && typeof e.hash === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(e.hash) && Array.isArray(e.keys) && now - e.at < JOURNAL_TTL_MS).slice(-50);
}

/** Pairs a sent transaction is still deciding (not to be offered again until its receipt is read). */
export function pendingKeys(j: readonly RevokeSent[], settled: ReadonlySet<string>): Set<string> {
  return new Set(j.filter((e) => !settled.has(e.hash)).flatMap((e) => e.keys));
}
