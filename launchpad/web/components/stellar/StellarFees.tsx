// The on-chain fee disclosure for UniPad Stellar tokens (create page + token page). Pure text from
// the pad's own fee terms, so it states exactly what the contracts charge.
import type { StlFeeTerms } from "@/lib/stellar/codec";

const pct = (bps: bigint | number) => `${(Number(bps) / 100).toFixed(2).replace(/\.?0+$/, "")}%`;

/** One sentence: what every trade of this token pays, and where it is enforced. */
export function stellarFeeDisclosure(t: Pick<StlFeeTerms, "platformFeeBps" | "creatorFeeBps" | "onchainFee">): string {
  if (!t.onchainFee) {
    return `Trades on the bonding curve pay ${pct(t.platformFeeBps)} to the platform and ${pct(t.creatorFeeBps)} to the creator. This token comes from an earlier pad version: after graduation it trades on Soroswap with no platform fee.`;
  }
  return `Every trade of this token pays ${pct(t.platformFeeBps)} to the platform on any app, and ${pct(t.creatorFeeBps)} to the creator while it trades on the bonding curve.`;
}

/** How the platform fee is enforced on chain (the token page's detail line). */
export function stellarFeeMechanics(t: Pick<StlFeeTerms, "platformFeeBps" | "onchainFee">): string | null {
  if (!t.onchainFee) return null;
  return `After graduation the token charges ${pct(t.platformFeeBps)} on every Soroswap trade, on any app: selling elsewhere must leave ${pct(t.platformFeeBps)} of your balance unsold (this site handles it).`;
}

/** Atomic-app-fee pads: the app's own fee, taken in the same transaction as each trade. */
export function stellarAppFeeLine(appFeeBps: number): string {
  return `App fee ${pct(appFeeBps)}: this site's fee on every trade it builds (buys, sells, the opening buy and bundles), taken in the same transaction, on top of the fees above.`;
}

/** Atomic-app-fee pads: the platform's share of the creator's fee payouts (live, owner-set, cap 50%). */
export function stellarShareLine(shareBps: bigint | number): string {
  return `Platform keeps ${pct(shareBps)} of creator fees (owner-adjustable up to 50%), taken when the creator's fees are paid out.`;
}

/** The platform's cut of the token supply: taken at launch, HELD by the pad contract until
 *  graduation (it cannot be transferred or sold before), released to the platform in the graduating
 *  transaction. `state`: "new" (create page), "held" / "released" (token page). */
export function stellarSupplyCutLine(cutBps: bigint | number, state: "new" | "held" | "released"): string {
  if (state === "released") return `The platform received ${pct(cutBps)} of this token's total supply, held by the pad contract until graduation and released to it in the graduating transaction.`;
  if (state === "held") return `${pct(cutBps)} of this token's total supply is the platform's, held by the pad contract until graduation: it cannot be transferred or sold before then, and is released to the platform in the graduating transaction.`;
  return `The platform gets ${pct(cutBps)} of the token's total supply, taken at launch before the curve and the pool (they share the rest in the usual proportions) and held by the pad contract until graduation: it cannot be transferred or sold before then.`;
}

export function StellarFeeNote({ terms, className, appFeeBps, shareBps, supplyCutBps, supplyCutState = "new" }: {
  terms: Pick<StlFeeTerms, "platformFeeBps" | "creatorFeeBps" | "onchainFee">; className?: string;
  /** The app-fee argument this site passes (null/undefined: earlier pad, no line). */
  appFeeBps?: number | null;
  /** The pad's live platform share of creator fees (null/undefined: earlier pad, no line). */
  shareBps?: bigint | null;
  /** The platform's supply cut: the pad's rate for a new launch, or the market's stamp (0/null: no line). */
  supplyCutBps?: bigint | null;
  /** Create page ("new") vs token page: still held by the pad, or released at graduation. */
  supplyCutState?: "new" | "held" | "released";
}) {
  const mech = stellarFeeMechanics(terms);
  return (
    <div className={className} data-testid="stl-fee-disclosure">
      <p>{stellarFeeDisclosure(terms)}</p>
      {mech && <p className="mt-1 text-mut">{mech}</p>}
      {supplyCutBps !== null && supplyCutBps !== undefined && supplyCutBps > 0n && <p className="mt-1" data-testid="stl-supply-cut">{stellarSupplyCutLine(supplyCutBps, supplyCutState)}</p>}
      {shareBps !== null && shareBps !== undefined && <p className="mt-1" data-testid="stl-platform-share">{stellarShareLine(shareBps)}</p>}
      {appFeeBps !== null && appFeeBps !== undefined && <p className="mt-1" data-testid="stl-app-fee-line">{stellarAppFeeLine(appFeeBps)}</p>}
    </div>
  );
}
