// The bulk mover's route planner: who sends what to whom, and what it costs. Pure (scripts/bulk-route.test.mjs).
//
//   SHAPES   one → many    your connected wallet (or one routing wallet) pays every recipient
//            many → many   your selected wallets, #k → #k (the k-th sender pays the k-th recipient)
//            many → one    every selected wallet sends to the one recipient
//   AMOUNT   "same" / "range": what each recipient RECEIVES (Circle's fees are added on top);
//            "all": a sender's whole balance, Circle's fee taken out of it (generated wallets only).
//   STRATEGY "local" when From and To are the same chain: plain USDC transfers, no Circle, no UniPad fee.
//            "direct" between chains, ALWAYS wallet to wallet: each sending wallet makes its own forwarded Circle
//            transfer to each recipient wallet (Circle mints there, so recipients need no gas). No hub wallet, no
//            contract, no batched payout (owner rule 2026-11-01). "hub" stays in the type for old reviews only.
//   FEE      UniPad's 1% of what is sent, paid once, in USDC, on the SOURCE chain, by the paying wallet.
import { concatHex, keccak256, toHex, type Hex } from "viem";
import { burnFor, drawAmounts, protocolFee, SOLARC_FEE_BPS, SOLARC_MAX_WALLETS } from "@/lib/solarc/plan";
import { feeAt } from "@/lib/bundleFund";
import type { BulkChain } from "./chains";

export type Shape = "one-many" | "many-many" | "many-one";
export type Sizing = { kind: "same"; amount: bigint } | { kind: "range"; min: bigint; max: bigint; seed: string } | { kind: "all" };
export interface RouteLeg {
  from: string;
  to: string;
  /** What the recipient receives (null = the sender's whole balance, minus fees, known only at send time). */
  deliver: bigint | null;
}
export interface RoutePlan {
  shape: Shape;
  strategy: "hub" | "direct" | "local";
  legs: RouteLeg[];
  skipped: Array<{ wallet: string; why: string }>;
}

/** Nothing refuses a route today: two chains go through Circle, one chain is a plain transfer ("local"). */
export function routeProblem(_from: BulkChain, _to: BulkChain): string | null {
  return null;
}

/**
 * The legs of a run. `senders` are the paying wallets (one entry, the connected or routing wallet, for one → many);
 * `recipients` the receiving addresses. Duplicate recipients are refused (a paste mistake, never intended in bulk).
 */
/** How many transfers planRoute makes for a shape: one per recipient for 1 → many, else one per SENDER (many → many
 *  wraps round the recipients when senders outnumber them, and skips recipients past the last sender). "Split a total"
 *  divides by this; dividing by min(senders, recipients) sent 2x the total with 100 senders → 50 (audit r6-tools-1). */
export function transferCount(shape: "one-many" | "many-one" | "many-many", senders: number, recipients: number): number {
  return Math.max(1, shape === "one-many" ? recipients : senders);
}

export function planRoute(p: { from: BulkChain; to: BulkChain; senders: readonly string[]; recipients: readonly string[]; sizing: Sizing; oneSender: boolean }): RoutePlan {
  const problem = routeProblem(p.from, p.to);
  if (problem) throw new Error(problem);
  if (!p.senders.length) throw new Error("Choose who sends.");
  if (!p.recipients.length) throw new Error("Choose who receives.");
  if (p.recipients.length > SOLARC_MAX_WALLETS || p.senders.length > SOLARC_MAX_WALLETS) throw new Error(`At most ${SOLARC_MAX_WALLETS} wallets per run.`);
  const seen = new Set<string>();
  for (const r of p.recipients) {
    const k = p.to.family === "evm" ? r.toLowerCase() : r;
    if (seen.has(k)) throw new Error(`${r.slice(0, 10)}… is listed twice.`);
    seen.add(k);
  }
  const shape: Shape = p.oneSender ? "one-many" : p.recipients.length === 1 ? "many-one" : "many-many";
  if (shape === "one-many" && p.sizing.kind === "all") throw new Error("\"Everything\" needs your generated wallets as senders.");
  const pairs: Array<[string, string]> = shape === "one-many" ? p.recipients.map((r) => [p.senders[0], r])
    : shape === "many-one" ? p.senders.map((s) => [s, p.recipients[0]])
    // more senders than recipients: every sender still sends, wrapping round the recipients (#k → recipient k mod n),
    // so 100 wallets → 50 recipients pays each recipient twice instead of skipping 50 wallets (owner, 2026-11-03).
    // More recipients than senders still stops at the senders: one wallet's several sends would race their nonces.
    : p.senders.length > p.recipients.length ? p.senders.map((s, i) => [s, p.recipients[i % p.recipients.length]] as [string, string])
    : p.senders.map((s, i) => [s, p.recipients[i]] as [string, string]);
  const skipped = shape === "many-many" ? p.recipients.slice(p.senders.length).map((w) => ({ wallet: w, why: "no sender left to pair with" })) : [];
  const amounts: Array<bigint | null> = p.sizing.kind === "all" ? pairs.map(() => null)
    : p.sizing.kind === "same" ? pairs.map(() => (p.sizing as { amount: bigint }).amount)
    : drawAmounts(pairs.length, p.sizing);
  const legs = pairs.map(([from, to], i) => ({ from, to, deliver: amounts[i] }));
  return { shape, strategy: p.from.key === p.to.key ? "local" : "direct", legs, skipped };
}

/** One forwarded Circle transfer: what to burn so `deliver` arrives, and the maxFee (protocol fee + delivery price). */
export const legBurn = (deliver: bigint, protocolBps: number, forwardFee: bigint) => burnFor(deliver, protocolBps, forwardFee);
/** A whole-balance leg: what arrives from `balance` (Circle keeps its fee out of the burned amount). */
export function wholeLeg(balance: bigint, protocolBps: number, forwardFee: bigint): { burn: bigint; maxFee: bigint; deliver: bigint } | null {
  const maxFee = protocolFee(balance, protocolBps) + forwardFee;
  return balance > maxFee ? { burn: balance, maxFee, deliver: balance - maxFee } : null;
}
/** UniPad's fee on a run: 1% of what recipients receive (`bps` 0 for the owner, see lib/bulk/feeFree). */
export const runFee = (delivered: bigint, bps: number = SOLARC_FEE_BPS) => feeAt(delivered, bps);

const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
/** The ROUTING wallet on an EVM chain: when YOUR connected wallet pays many recipients, it hands the total (+ gas) to
 *  this wallet in one or two approvals, and this wallet, whose key is derived from your signature like every other
 *  wallet here, signs the many transfers itself. One per chain, recoverable, exportable. */
export const stageKeyAt = (seed: Hex, chainKey: string): Hex =>
  `0x${((BigInt(keccak256(concatHex([seed, toHex(`solarc:stage:${chainKey}`)]))) % (SECP_N - 1n)) + 1n).toString(16).padStart(64, "0")}`;
