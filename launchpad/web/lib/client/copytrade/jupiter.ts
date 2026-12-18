"use client";
// The SOL⇄quote-token leg of a copy whose coin isn't priced in SOL (lib/copytrade/stable.ts):
// Jupiter's keyless lite API, quote + swap-instructions (~220 ms measured from a browser on
// 2026-10-27), turned into @solana/kit instructions plus the lookup tables they need. A buy's leg
// is prefetched for the copy size, so the hot path usually reads nothing.
import { AccountRole, address, getBase58Decoder, type Address, type Instruction } from "@solana/kit";
import { WSOL, type QuoteRate } from "@/lib/copytrade/stable";

const JUP = "https://lite-api.jup.ag/swap/v1";
/** Jupiter's route has to share ONE transaction with the pump leg (17 accounts + budget, fee, tip):
 *  measured 2026-10-27, an unbounded wXRP→SOL route made the sell 1314 bytes (limit 1232). */
export const MAX_ACCOUNTS = 28;
interface JIx { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }
export interface JupLeg {
  /** Setup (ATAs, WSOL wrap), the swap, cleanup (WSOL unwrap): run in this order. */
  ixs: Instruction[];
  /** Lookup tables the swap needs: table → its addresses (filled from the response when it carries
   *  them; otherwise `altKeys` must be resolved by the caller, see resolveAlts). */
  alts: Record<string, Address[]>;
  altKeys: string[];
  outAmount: bigint;
  /** Jupiter's minimum out at `slippageBps`. */
  minOut: bigint;
  units: number;
  at: number;
  /** The same leg re-quoted with a smaller account budget (when the whole copy overflows). */
  requote: (maxAccounts: number) => Promise<JupLeg>;
}

const toIx = (j: JIx): Instruction => ({
  programAddress: address(j.programId),
  accounts: j.accounts.map((a) => ({ address: address(a.pubkey), role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY })),
  data: Uint8Array.from(atob(j.data), (c) => c.charCodeAt(0)),
});

/** One exact-in Jupiter leg for `user` (no compute budget: the copy sets its own). */
export async function jupLeg(inputMint: string, outputMint: string, amount: bigint, slippageBps: number, user: string, maxAccounts = MAX_ACCOUNTS): Promise<JupLeg> {
  const q = await (await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=${slippageBps}&restrictIntermediateTokens=true&maxAccounts=${maxAccounts}`, { signal: AbortSignal.timeout(4000) })).json();
  if (!q?.outAmount) throw new Error(`no Jupiter route ${inputMint.slice(0, 4)}→${outputMint.slice(0, 4)}${q?.error ? `: ${q.error}` : ""}`);
  const r = await (await fetch(`${JUP}/swap-instructions`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(4000),
    body: JSON.stringify({ quoteResponse: q, userPublicKey: user, wrapAndUnwrapSol: true, useSharedAccounts: true, dynamicComputeUnitLimit: true }),
  })).json();
  if (!r?.swapInstruction) throw new Error(`Jupiter refused the swap${r?.error ? `: ${r.error}` : ""}`);
  const ixs = [...(r.setupInstructions ?? []), r.swapInstruction, ...(r.cleanupInstruction ? [r.cleanupInstruction] : [])].map(toIx);
  const alts: Record<string, Address[]> = {};
  for (const [k, v] of Object.entries((r.addressesByLookupTableAddress ?? {}) as Record<string, string[]>)) alts[k] = v.map((a) => address(a));
  return { ixs, alts, altKeys: (r.addressLookupTableAddresses ?? []) as string[], outAmount: BigInt(q.outAmount), minOut: BigInt(q.otherAmountThreshold), units: Math.min(400_000, Number(r.computeUnitLimit) || 250_000), at: Date.now(),
    requote: (m: number) => jupLeg(inputMint, outputMint, amount, slippageBps, user, m) };
}

/** Rate of a quote token in SOL from a SOL→quote leg (`lamports` in for `outAmount` out). */
export const rateOf = (lamportsIn: bigint, leg: JupLeg): QuoteRate => ({ lamports: lamportsIn, units: leg.outAmount, at: leg.at });

/** Prefetched SOL→quote legs, keyed by quote mint + lamports in; fresh for `ttlMs`. */
export class JupCache {
  private m = new Map<string, Promise<JupLeg>>();
  constructor(private ttlMs = 15_000) {}
  buy(quoteMint: string, lamports: bigint, slippageBps: number, user: string, fresh = false): Promise<JupLeg> {
    const k = `${quoteMint}:${lamports}:${slippageBps}:${user}`;
    const hit = this.m.get(k);
    if (hit && !fresh) return hit.then((l) => (Date.now() - l.at < this.ttlMs ? l : this.buy(quoteMint, lamports, slippageBps, user, true)));
    const p = jupLeg(WSOL, quoteMint, lamports, slippageBps, user);
    this.m.set(k, p);
    p.catch(() => { if (this.m.get(k) === p) this.m.delete(k); });
    if (this.m.size > 200) this.m.delete(this.m.keys().next().value!);
    return p;
  }
}

/** An address lookup table's addresses from its raw account data (56-byte header, then 32 each). */
const dec = getBase58Decoder();
export function parseAlt(d: Uint8Array): Address[] {
  const out: Address[] = [];
  for (let o = 56; o + 32 <= d.length; o += 32) out.push(address(dec.decode(d.subarray(o, o + 32))));
  return out;
}

/** Just a quote (no instructions): `amount` of `inputMint` → out amount, for marking a bag. */
export async function jupQuoteOut(inputMint: string, outputMint: string, amount: bigint): Promise<bigint> {
  const q = await (await fetch(`${JUP}/quote?inputMint=${inputMint}&outputMint=${outputMint}&amount=${amount}&slippageBps=100&restrictIntermediateTokens=true`, { signal: AbortSignal.timeout(4000) })).json();
  if (!q?.outAmount) throw new Error("no Jupiter quote");
  return BigInt(q.outAmount);
}
