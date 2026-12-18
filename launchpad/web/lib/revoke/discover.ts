// The revoke app's rules, with no network in them: which logs make an approval candidate, which live reads confirm it,
// what it puts at risk, and the transactions that take it back. Everything that talks to a chain is passed in, so the
// whole discovery → confirm path runs in unit tests (scripts/revoke.test.mjs).
//
// Why two steps. Logs are HISTORY: they say what was granted once. Only a live read says what is granted NOW, so a
// candidate is shown only when its read answers "still active"; one whose read could not be made is counted as
// unchecked and said so, never dropped silently and never shown as clean.
import { encodeFunctionData, erc20Abi, formatUnits, parseAbi, toEventSelector, type Address, type Hex } from "viem";

export const PERMIT2: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const ZERO = "0x0000000000000000000000000000000000000000";

/** topic0 of every event that sets an approval; each has the owner as its first indexed topic. */
export const TOPICS = {
  /** ERC-20 Approval(owner, spender, value) and ERC-721 Approval(owner, approved, tokenId): same hash, 3 vs 4 topics. */
  approval: toEventSelector("Approval(address,address,uint256)"),
  /** ERC-721 / ERC-1155 ApprovalForAll(owner, operator, approved). */
  approvalForAll: toEventSelector("ApprovalForAll(address,address,bool)"),
  /** Permit2 Approval(owner, token, spender, amount, expiration). */
  permit2Approval: toEventSelector("Approval(address,address,address,uint160,uint48)"),
  /** Permit2 Permit(owner, token, spender, amount, expiration, nonce): an allowance set by a signature. */
  permit2Permit: toEventSelector("Permit(address,address,address,uint160,uint48,uint48)"),
} as const;
export const ALL_TOPICS: readonly Hex[] = [TOPICS.approval, TOPICS.approvalForAll, TOPICS.permit2Approval, TOPICS.permit2Permit];
export const ownerTopic = (owner: string): Hex => `0x${owner.slice(2).toLowerCase().padStart(64, "0")}`;
const topicAddr = (t: string): Address => `0x${t.slice(-40).toLowerCase()}`;

export interface RawLog { address: string; topics: readonly string[]; data: string; block: number; tx: string; index: number; time?: number }

export type ApprovalKind = "erc20" | "nft-all" | "nft-one" | "permit2";
export interface Candidate {
  kind: ApprovalKind;
  /** The token contract (for Permit2: the token Permit2 may move). Lower case. */
  token: Address;
  spender: Address;
  /** nft-one only: the one NFT the spender may move (decimal string). */
  tokenId?: string;
  /** The log that set it last: block, transaction and (when the source gave one) its time in seconds. */
  block: number;
  tx: string;
  time?: number;
}
export const candidateKey = (c: Pick<Candidate, "kind" | "token" | "spender" | "tokenId">) =>
  c.kind === "nft-one" ? `nft-one:${c.token}:${c.tokenId}` : `${c.kind}:${c.token}:${c.spender}`;

/** Every (token, spender) the wallet's logs ever approved. The latest log wins per pair; a log that hands approval
 *  to the zero address clears the pair. Logs about another owner are ignored (a source may return more than asked). */
export function candidatesFromLogs(owner: string, logs: readonly RawLog[]): Candidate[] {
  const me = ownerTopic(owner);
  const sorted = [...logs].sort((a, b) => a.block - b.block || a.index - b.index);
  const out = new Map<string, Candidate>();
  for (const l of sorted) {
    const t = l.topics.map((x) => (x ?? "").toLowerCase());
    if (t[1] !== me) continue;
    const token = l.address.toLowerCase() as Address;
    let c: Candidate | null = null;
    if (t[0] === TOPICS.approval && t.length === 3) c = { kind: "erc20", token, spender: topicAddr(t[2]), block: l.block, tx: l.tx, time: l.time };
    else if (t[0] === TOPICS.approval && t.length === 4) c = { kind: "nft-one", token, spender: topicAddr(t[2]), tokenId: BigInt(t[3]).toString(), block: l.block, tx: l.tx, time: l.time };
    else if (t[0] === TOPICS.approvalForAll && t.length === 3) c = { kind: "nft-all", token, spender: topicAddr(t[2]), block: l.block, tx: l.tx, time: l.time };
    else if ((t[0] === TOPICS.permit2Approval || t[0] === TOPICS.permit2Permit) && t.length === 4 && token === PERMIT2.toLowerCase())
      c = { kind: "permit2", token: topicAddr(t[2]), spender: topicAddr(t[3]), block: l.block, tx: l.tx, time: l.time };
    if (!c) continue;
    const key = candidateKey(c);
    if (c.spender === ZERO) out.delete(key); else out.set(key, c);
  }
  return [...out.values()].sort((a, b) => b.block - a.block);
}

// ── live reads ──
export type ReadFn = "allowance" | "isApprovedForAll" | "getApproved" | "ownerOf" | "permit2Allowance" | "symbol" | "decimals" | "balanceOf";
export interface Read { to: Address; fn: ReadFn; args: readonly unknown[] }
/** `reverted: true` = the chain answered "no" (not a token, burnt NFT...). `reverted: false` = we could not ask. */
export type ReadOut = { ok: true; value: unknown } | { ok: false; reverted: boolean };
export type Reader = (reads: readonly Read[]) => Promise<ReadOut[]>;

export const READ_ABI = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "function getApproved(uint256 tokenId) view returns (address)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address owner) view returns (uint256)",
]);
export const PERMIT2_ABI = parseAbi([
  "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
  "function lockdown((address token, address spender)[] approvals)",
]);
const NFT_ABI = parseAbi(["function setApprovalForAll(address operator, bool approved)", "function approve(address to, uint256 tokenId)"]);

export interface Approval extends Candidate {
  id: string;
  /** erc20 / permit2: what the spender may still take, in the token's smallest unit. */
  amount?: bigint;
  /** The allowance is so large it never runs out. */
  unlimited: boolean;
  /** permit2: when the allowance stops working (unix seconds). */
  expiration?: number;
  /** Token symbol; null when the token does not say. */
  symbol: string | null;
  /** erc20 / permit2 decimals; null when the token does not say (amounts then show raw). */
  decimals: number | null;
  /** The wallet's balance of the token now (NFTs: how many it holds); null when it could not be read. */
  balance: bigint | null;
}

/** At or above this an ERC-20 allowance never runs out in practice (max-uint and its near relatives). */
export const UNLIMITED_ERC20 = 2n ** 128n;
/** Permit2 amounts are uint160; its "unlimited" is the top of that range. */
export const UNLIMITED_PERMIT2 = 2n ** 159n;

const confirmReads = (owner: Address, c: Candidate): Read[] =>
  c.kind === "erc20" ? [{ to: c.token, fn: "allowance", args: [owner, c.spender] }]
  : c.kind === "nft-all" ? [{ to: c.token, fn: "isApprovedForAll", args: [owner, c.spender] }]
  : c.kind === "nft-one" ? [{ to: c.token, fn: "getApproved", args: [BigInt(c.tokenId!)] }, { to: c.token, fn: "ownerOf", args: [BigInt(c.tokenId!)] }]
  : [{ to: PERMIT2, fn: "permit2Allowance", args: [owner, c.token, c.spender] }];

type Verdict = { state: "active"; amount?: bigint; unlimited: boolean; expiration?: number } | { state: "gone" } | { state: "unchecked" };
function verdict(owner: Address, c: Candidate, outs: readonly ReadOut[], nowSec: number): Verdict {
  if (outs.some((o) => !o.ok && !o.reverted)) return { state: "unchecked" };
  if (outs.some((o) => !o.ok)) return { state: "gone" }; // the contract refuses the question: nothing to spend there
  const v = outs.map((o) => (o as { ok: true; value: unknown }).value);
  if (c.kind === "erc20") { const a = v[0] as bigint; return a > 0n ? { state: "active", amount: a, unlimited: a >= UNLIMITED_ERC20 } : { state: "gone" }; }
  if (c.kind === "nft-all") return v[0] === true ? { state: "active", unlimited: true } : { state: "gone" };
  if (c.kind === "nft-one") return String(v[0]).toLowerCase() === c.spender && String(v[1]).toLowerCase() === owner.toLowerCase() ? { state: "active", unlimited: false } : { state: "gone" };
  const [amount, expiration] = v[0] as readonly [bigint, number | bigint, unknown];
  const exp = Number(expiration);
  return amount > 0n && exp > nowSec ? { state: "active", amount, unlimited: amount >= UNLIMITED_PERMIT2, expiration: exp } : { state: "gone" };
}

export interface Confirmed { approvals: Approval[]; /** candidates whose live read could not be made */ unchecked: number }
/** Step 2: keep the candidates a live read says are still active, with the token's name, decimals and balance. */
export async function confirmCandidates(owner: Address, cands: readonly Candidate[], read: Reader, nowSec: number): Promise<Confirmed> {
  const plan = cands.map((c) => confirmReads(owner, c));
  const outs = await read(plan.flat());
  let at = 0, unchecked = 0;
  const live: Array<{ c: Candidate; v: Extract<Verdict, { state: "active" }> }> = [];
  cands.forEach((c, i) => {
    const mine = outs.slice(at, at + plan[i].length); at += plan[i].length;
    const v = mine.length === plan[i].length ? verdict(owner, c, mine, nowSec) : { state: "unchecked" as const };
    if (v.state === "unchecked") unchecked++;
    else if (v.state === "active") live.push({ c, v });
  });
  const tokens = [...new Set(live.map((x) => x.c.token))];
  const fungible = new Set(live.filter((x) => x.c.kind === "erc20" || x.c.kind === "permit2").map((x) => x.c.token));
  const metaReads: Read[] = tokens.flatMap((t) => [
    { to: t, fn: "symbol" as const, args: [] }, { to: t, fn: "balanceOf" as const, args: [owner] },
    ...(fungible.has(t) ? [{ to: t, fn: "decimals" as const, args: [] }] : []),
  ]);
  const metaOut = metaReads.length ? await read(metaReads) : [];
  const meta = new Map<string, { symbol: string | null; balance: bigint | null; decimals: number | null }>();
  let m = 0;
  for (const t of tokens) {
    const sym = metaOut[m++], bal = metaOut[m++], dec = fungible.has(t) ? metaOut[m++] : undefined;
    meta.set(t, {
      symbol: sym?.ok && typeof sym.value === "string" && sym.value.trim() ? sym.value.trim().slice(0, 24) : null,
      balance: bal?.ok && typeof bal.value === "bigint" ? bal.value : null,
      decimals: dec?.ok ? Number(dec.value) : null,
    });
  }
  const approvals = live.map(({ c, v }): Approval => ({ ...c, id: candidateKey(c), amount: v.amount, unlimited: v.unlimited, expiration: v.expiration, ...meta.get(c.token)! }));
  return { approvals, unchecked };
}

// ── value at risk ──
/** What the spender could take today, in dollars: min(allowance, balance) × price. null (shown as "-") when the price,
 *  the balance or the decimals are unknown, and for NFTs: an unknown is never shown as $0. */
export function valueAtRisk(a: Pick<Approval, "kind" | "amount" | "balance" | "decimals">, priceUsd: number | null | undefined): number | null {
  if (a.kind !== "erc20" && a.kind !== "permit2") return null;
  if (priceUsd == null || !Number.isFinite(priceUsd) || priceUsd < 0 || a.balance == null || a.decimals == null || a.amount == null) return null;
  const exposed = a.amount < a.balance ? a.amount : a.balance;
  return Number(formatUnits(exposed, a.decimals)) * priceUsd;
}

// ── scanning in spans ──
export interface SpanPlan { /** newest first, inclusive */ spans: Array<[number, number]>; /** the whole chain is covered */ full: boolean; fromBlock: number }
/** Cut [0, head] into spans of at most `maxRange` blocks, newest first, at most `budget` of them. When the chain is
 *  longer than the budget reaches, the plan is partial and says from which block it starts. */
export function planSpans(head: number, maxRange: number, budget: number): SpanPlan {
  if (!(head >= 0) || !(maxRange >= 1) || !(budget >= 1)) throw new Error("bad span plan");
  const spans: Array<[number, number]> = [];
  let to = head;
  while (to >= 0 && spans.length < budget) { const from = Math.max(0, to - maxRange + 1); spans.push([from, to]); to = from - 1; }
  return { spans, full: to < 0, fromBlock: spans[spans.length - 1][0] };
}

// ── taking it back ──
export interface Call { to: Address; data: Hex; /** the approvals this call revokes or edits */ ids: string[] }

/** The transaction(s) that remove these approvals: one call each, except Permit2, whose `lockdown` takes many pairs. */
export function revokeCalls(list: readonly Approval[]): Call[] {
  const calls: Call[] = [];
  const p2 = list.filter((a) => a.kind === "permit2");
  for (const a of list) {
    if (a.kind === "erc20") calls.push({ to: a.token, ids: [a.id], data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [a.spender, 0n] }) });
    else if (a.kind === "nft-all") calls.push({ to: a.token, ids: [a.id], data: encodeFunctionData({ abi: NFT_ABI, functionName: "setApprovalForAll", args: [a.spender, false] }) });
    else if (a.kind === "nft-one") calls.push({ to: a.token, ids: [a.id], data: encodeFunctionData({ abi: NFT_ABI, functionName: "approve", args: [ZERO, BigInt(a.tokenId!)] }) });
  }
  if (p2.length) calls.push({ to: PERMIT2, ids: p2.map((a) => a.id), data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "lockdown", args: [p2.map((a) => ({ token: a.token, spender: a.spender }))] }) });
  return calls;
}

/** Lower an allowance to `next` (smallest units). Only downwards: raising one is not this app's job.
 *  `resetFirst` adds an approve(0) before it, for tokens (USDT on Ethereum) that refuse to change a non-zero allowance. */
export function editCalls(a: Approval, next: bigint, resetFirst = false): Call[] {
  if (a.kind !== "erc20" && a.kind !== "permit2") throw new Error("Only token allowances have an amount to edit. Revoke this one instead.");
  if (a.amount == null || next >= a.amount) throw new Error("Enter an amount lower than the current allowance.");
  if (next <= 0n) throw new Error("To remove it completely, use Revoke.");
  if (a.kind === "permit2")
    return [{ to: PERMIT2, ids: [a.id], data: encodeFunctionData({ abi: PERMIT2_ABI, functionName: "approve", args: [a.token, a.spender, next, a.expiration ?? 0] }) }];
  const set: Call = { to: a.token, ids: [a.id], data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [a.spender, next] }) };
  return resetFirst ? [{ to: a.token, ids: [a.id], data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [a.spender, 0n] }) }, set] : [set];
}

export interface BatchPlan {
  /** "wallet-batch": one wallet_sendCalls (EIP-5792) per group, one signature each. "sequential": one transaction per call. */
  mode: "wallet-batch" | "sequential";
  groups: Call[][];
  /** how many times the wallet will ask */
  signatures: number;
}
/** How a multi-revoke on ONE chain is sent. A Multicall contract cannot do it (the token would see the Multicall as
 *  the caller, not the wallet), so batching is the wallet's own: EIP-5792 where it offers it, else one after another. */
export function planBatch(list: readonly Approval[], wallet: { batch: boolean }, maxPerBatch = 20): BatchPlan {
  const calls = revokeCalls(list);
  if (wallet.batch && calls.length > 1) {
    const groups: Call[][] = [];
    for (let i = 0; i < calls.length; i += maxPerBatch) groups.push(calls.slice(i, i + maxPerBatch));
    return { mode: "wallet-batch", groups, signatures: groups.length };
  }
  return { mode: "sequential", groups: calls.map((c) => [c]), signatures: calls.length };
}

/** After a transaction's success receipt: which of the touched approvals a fresh live read says are really gone
 *  (or lowered). Only those may be shown as revoked; the rest stay on the list. */
export function settled(before: readonly Approval[], after: Confirmed): { gone: string[]; changed: Approval[]; unchecked: number } {
  const now = new Map(after.approvals.map((a) => [a.id, a]));
  const gone: string[] = [], changed: Approval[] = [];
  // an unchecked re-read proves nothing: with any unchecked, nothing absent is claimed as gone
  for (const b of before) { const a = now.get(b.id); if (!a) { if (!after.unchecked) gone.push(b.id); } else if (a.amount !== b.amount) changed.push(a); }
  return { gone, changed, unchecked: after.unchecked };
}
