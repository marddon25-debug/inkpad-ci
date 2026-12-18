// THE ON-CHAIN PLATFORM FEES, inventoried for the owner dashboard (/dev/owner).
//
// These are a CONTRACT's own settings, not web-controlled values: the app cannot change them
// without a transaction from the on-chain owner, and the deployed Arc launcher exposes no setter
// for them yet. The dashboard shows each one READ-ONLY with its live value and a clear note; the
// setters wire in here once the new Arc launcher ships, with no change to the dashboard.
//
// THE EXTENSION POINT: add the setter wiring to a control's `setter` field (left undefined today).
// A control with a `setter` renders an editable row; without one it stays read-only. Nothing here
// sends a transaction - that is the dashboard's job, gated by the on-chain owner's wallet.

export interface OnchainFeeControl {
  /** Stable id (also the dashboard's React key). */
  id: string;
  /** What the fee is, in the owner's words. */
  label: string;
  /** One line: who pays it, when, and where it is charged. */
  description: string;
  /** Which chain read on /api/fee-model carries the live value, or a static source. */
  readFrom:
    | { kind: "feeModel"; field: "creationFeeUsd" | "poolFeeBps" | "curveFeeBps" }
    | { kind: "static"; bps: number };
  /** How the value should be formatted in the UI. */
  unit: "bps" | "usd";
  /** Why it is not web-settable yet. Shown verbatim. */
  note: string;
  /**
   * EXTENSION POINT. Left undefined until the new Arc launcher ships owner setters. When set, it
   * names the on-chain write the dashboard should offer ( abi function + contract source); the
   * dashboard turns the row editable and sends the tx from the on-chain owner's wallet.
   */
  setter?: {
    /** The contract whose address to read from the chain config, e.g. "arcV4Launcher". */
    contract: string;
    /** The setter function name on that contract. */
    fn: string;
    /** The lower/upper bound the UI should enforce, in the control's `unit`. */
    min: number;
    max: number;
    /** How many values the setter takes: "single" (one value) or "buy-sell" (a directional pair). */
    shape?: "single" | "buy-sell";
  };
}

/** The combined dynamic-fee launcher (with owner setters) is live behind this flag. Literal so Next
 *  inlines it; with the flag off the controls stay read-only exactly as before. */
const ARC_DYN_FEE_ON = process.env.NEXT_PUBLIC_ARC_DYN_FEE === "1";

const PENDING_NOTE = "Settable on-chain once the new Arc launcher (with owner setters) ships. Read-only for now.";
const DYN_NOTE = "Settable on-chain by the launcher's owner, signed from the owner wallet. New launches are stamped with this; existing tokens keep their launch value (the per-token platform fee can only be lowered).";

/** Arc's on-chain platform fees. Arc-first by design; other chains plug in the same shape later. */
export const ONCHAIN_FEE_CONTROLS: readonly OnchainFeeControl[] = [
  {
    id: "arc-creation-fee",
    label: "Creation fee",
    description: "A flat USDC fee the creator pays once to launch a token on Arc.",
    readFrom: { kind: "feeModel", field: "creationFeeUsd" },
    unit: "usd",
    note: ARC_DYN_FEE_ON ? DYN_NOTE : PENDING_NOTE,
    ...(ARC_DYN_FEE_ON ? { setter: { contract: "arcV4LauncherDyn", fn: "setCreationFeeUsdc", min: 0, max: 1_000_000, shape: "single" as const } } : {}),
  },
  {
    id: "arc-token-platform-fee",
    label: "Per-token platform fee (default for new launches)",
    description: "The platform's cut of every trade of a token, stamped into the token at launch and levied on the Uniswap v4 pool - now a DIRECTIONAL buy/sell default on the dynamic-fee launcher.",
    readFrom: { kind: "feeModel", field: "curveFeeBps" },
    unit: "bps",
    note: ARC_DYN_FEE_ON ? DYN_NOTE : PENDING_NOTE,
    ...(ARC_DYN_FEE_ON ? { setter: { contract: "arcV4LauncherDyn", fn: "setDefaultPlatformFee", min: 0, max: 1_000, shape: "buy-sell" as const } } : {}),
  },
  {
    id: "arc-swap-router-fee",
    label: "Swap-page router fee",
    description: "The fee our ArcSwapRouter / CappedSwapRouter charges on a general swap, fixed in the deployed router (SWAP_FEE_BPS).",
    readFrom: { kind: "static", bps: 50 },
    unit: "bps",
    note: "Fixed in the deployed router's bytecode; changing it needs a new router deployment, not a setter.",
  },
] as const;
