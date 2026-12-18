// Sui's bundle spec (pure), for the UniPad Sui launchpad (lib/chains.ts "sui", testnet today). A Sui token is traded by
// its MARKET object id (0x + 64 hex); a pasted coin type (0x…::module::NAME) resolves to its market in the adapter.
// Also exports the pure fee planning the Sui adapter signs (scripts/bundle-adapter.test.mjs checks it).
import { isMoveId, type ChainSpec, type LegResult } from "@/lib/bundle/adapter";
import { referralSplit } from "@/lib/bundleDesk";

const EXPLORER = "https://suiscan.xyz/testnet"; // lib/chains.ts "sui".move.explorer

/** 0x + 64 lowercase hex (Sui ids are 32 bytes; short forms like 0x2 are left-padded). Coin types keep their path. */
export function suiNormalize(input: string): string {
  const s = input.trim();
  if (!isMoveId(s)) throw new Error("That is not a Sui object id or coin type.");
  const [addr, ...rest] = s.split("::");
  const full = `0x${addr.slice(2).toLowerCase().padStart(64, "0")}`;
  return rest.length ? [full, ...rest].join("::") : full;
}

/** One fee transfer: where it goes and how much (the referrer's share is its own transfer in the SAME transaction). */
export interface FeeLeg { to: string; amount: bigint; note: "platform fee" | "referral share" }

/** The bundle fee of one leg, split 80/20 with the referrer (referralSplit). The referrer is dropped (its share stays
 *  with the platform) when it is missing, malformed, or one of `exclude` (the owner or a bundle wallet: never paid). */
export function moveFeeLegs(fee: bigint, recipient: string, referrer: string | null | undefined, exclude: readonly string[] = [], norm: (a: string) => string = suiNormalize): FeeLeg[] {
  if (fee <= 0n) return [];
  let ref: string | null = null;
  try { ref = referrer ? norm(referrer) : null; } catch { ref = null; }
  const ex = new Set(exclude.map((a) => { try { return norm(a); } catch { return a.toLowerCase(); } }));
  if (ref && (ex.has(ref) || ref === norm(recipient))) ref = null;
  const { platform, referral } = referralSplit(fee, !!ref);
  return [
    ...(platform > 0n ? [{ to: norm(recipient), amount: platform, note: "platform fee" as const }] : []),
    ...(ref && referral > 0n ? [{ to: ref, amount: referral, note: "referral share" as const }] : []),
  ];
}

/** A buy leg: the bundle fee comes out of the amount (as on Arc), the rest is the trade payment. */
export function buyLegSplit(amount: bigint, feeBps: number): { fee: bigint; trade: bigint } {
  if (amount <= 0n) return { fee: 0n, trade: 0n };
  const fee = (amount * BigInt(Math.max(0, Math.floor(feeBps)))) / 10_000n;
  return { fee, trade: amount - fee };
}

/** A sell leg's fee: bps of its quoted proceeds at the worst landing order (before slippage). */
export const sellLegFee = (quotedOut: bigint, feeBps: number): bigint => (quotedOut > 0n ? (quotedOut * BigInt(Math.max(0, Math.floor(feeBps)))) / 10_000n : 0n);

/** SUI each bundle wallet keeps for its own later sell and sweep (lib/sui/walletBundle.ts SUI_BURNER_GAS, 0.01 SUI). */
export const SUI_WALLET_GAS = 10_000_000n;

/** Buys and sells sent at once land in any order: a leg's minimum is priced as if every other leg ran first. `quote`
 *  prices one leg against a curve position; `apply` moves the position by a leg. Pure, curve-agnostic. */
export function worstOrderMins<S>(state: S, amounts: readonly bigint[], slipBps: number, quote: (s: S, a: bigint) => bigint, apply: (s: S, a: bigint) => S): { expected: bigint[]; worst: bigint[]; min: bigint[] } {
  const expected: bigint[] = [], worst: bigint[] = [], min: bigint[] = [];
  amounts.forEach((a, i) => {
    if (a <= 0n) { expected.push(0n); worst.push(0n); min.push(0n); return; }
    let s = state;
    amounts.forEach((b, j) => { if (j !== i && b > 0n) s = apply(s, b); });
    const w = quote(s, a);
    expected.push(quote(state, a));
    worst.push(w);
    min.push((w * BigInt(10_000 - Math.max(0, Math.min(9_999, slipBps)))) / 10_000n);
  });
  return { expected, worst, min };
}

/** Per-wallet leg states for an adapter run: every wallet starts queued and ends in a named state; `onLeg` gets a copy
 *  on every change. */
export function legTracker(addresses: readonly string[], onLeg?: (s: LegResult[]) => void) {
  const states: LegResult[] = addresses.map((address) => ({ address, phase: "queued" }));
  const set = (i: number, p: Partial<LegResult>) => { states[i] = { ...states[i], ...p }; onLeg?.(states.map((x) => ({ ...x }))); };
  return { states, set, snapshot: () => states.map((x) => ({ ...x })) };
}

export const suiSpec: ChainSpec = {
  chain: "sui",
  family: "sui",
  label: "Sui Testnet",
  limits: {
    maxWallets: 100,
    gasSymbol: "SUI",
    quoteSymbol: "SUI",
    quoteDecimals: 9,
    sameBlockLikely: true,
    notes: [
      "Each wallet sends its own programmable transaction (PTB): its trade plus the fee transfers in the same transaction. A PTB is capped at 1,024 commands, 2,048 input objects and 128 KB.",
      "Every wallet pays its own gas from a SUI gas coin: funding leaves 0.01 SUI per wallet for its later sell and sweep (a trade costs about 0.002 to 0.004 SUI).",
      "Wallets touch only their own coins and the shared market, so up to 16 are broadcast at a time and usually finalize in the same checkpoint.",
      "Paste the market object id (or the coin type, which resolves to its market). The bundle fee goes to the launchpad treasury on chain unless a Sui fee wallet is configured.",
    ],
  },
  detect: (s) => isMoveId(s) && (/::/.test(s) || /^0x[0-9a-fA-F]{64}$/.test(s)),
  normalize: suiNormalize,
  explorerTx: (h) => `${EXPLORER}/tx/${h}`,
  explorerAddress: (a) => `${EXPLORER}/${/::/.test(a) ? "coin" : "object"}/${a}`,
};
