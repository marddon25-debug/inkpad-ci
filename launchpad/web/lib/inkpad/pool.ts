// INK Launcher's POOL launch: the pure part. A pool launch opens the token straight on its own zero-fee Uniswap v4 pool,
// paired with a coin the creator picks (USDC, USDT, ETH and the pad's other pairing coins), at an opening market cap
// the creator types. No bonding curve. The pad's venue refuses an anti-snipe tax on a pool launch (PadV4Venue
// NoAntiSnipeOnV4), so the form never sends one. What the creator typed -> the problem to show, or the exact arguments
// lib/client/exec.ts launchAndBuyV3Client takes. Tested offline in scripts/inkpad-launch.test.mjs.
import { readCap } from "../capUnits";
import { EVM_LOCK_SECONDS, EVM_LP_MODE } from "../lpPolicy";
import {
  INK_LIMITS, inkBasicsProblem, inkBps, inkTaxCap, inkMetadataURI, inkSharePct, inkSplitProblem, type InkLaunchDraft, type InkLaunchLimits,
} from "./launch";

/** A pairing coin the pad allows, with the unit its opening caps are counted in (lib/capUnits.ts). */
export interface InkPair {
  address: string;
  symbol: string;
  decimals: number;
  unit: bigint;
}

/** What a pool launch adds to the shared draft. Amounts are in the pair coin, as typed. */
export interface InkPoolDraft {
  /** the opening fully diluted market cap */
  capText: string;
  /** the creator's own first buy ("" = none) */
  buyText: string;
}
export const INK_POOL_DRAFT: InkPoolDraft = Object.freeze({ capText: "", buyText: "" });

/** An amount typed in whole coins as raw units; null when it is not a plain decimal the coin can hold. "" is 0. */
export function inkPairAmount(text: string, decimals: number): bigint | null {
  const t = (text ?? "").trim();
  if (t === "") return 0n;
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  if (f.length > decimals || w.length > 30) return null;
  return BigInt(w || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}

/** The first thing wrong with a pool launch, in words the creator can act on; "" when it can be launched. */
export function inkPoolProblem(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = ""): string {
  const basics = inkBasicsProblem(d);
  if (basics) return basics;
  if (!pair) return "Pick the coin to pair the token with.";
  const tax = inkBps(d.taxPct);
  if (tax === null) return "The creator tax is not a valid percent.";
  if (tax > inkTaxCap(d, limits)) return `The creator tax is at most ${inkTaxCap(d, limits) / 100}%${d.utility ? "" : " for a meme token"}.`;
  const snipe = inkBps(d.antiSnipePct);
  if (snipe === null || snipe > tax) return "A pool launch has no anti-snipe tax. Clear it, or launch on the bonding curve instead.";
  if ((d.bundle ?? []).length > 0) return "A pool launch buys for your own wallet only. Remove the bundle wallets, or launch on the bonding curve instead.";
  const split = inkSplitProblem(d, tax, creator);
  if (split) return split;
  const cap = readCap(pool.capText, pair, pair.unit);
  if (!cap.ok) return cap.error;
  const buy = inkPairAmount(pool.buyText, pair.decimals);
  if (buy === null) return `Your first buy is not a valid ${pair.symbol} amount.`;
  if (buy >= cap.raw) return "Your first buy is as large as the whole opening market cap. Use a smaller amount.";
  return "";
}

export interface InkPoolTerms {
  pair: InkPair;
  taxBps: number;
  /** the opening market cap the pool really opens at, in raw pair-coin units (a whole number of the pad's units) */
  capRaw: bigint;
  /** true when that is a hair under what was typed */
  capRounded: boolean;
  buyRaw: bigint;
  holdersBps: number;
  marketingBps: number;
  marketing: string;
}

/** The pool launch's terms from a draft that has no problem; null while it has one. */
export function inkPoolTerms(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkPoolTerms | null {
  if (!pair || inkPoolProblem(d, pool, pair, limits, creator)) return null;
  const cap = readCap(pool.capText, pair, pair.unit);
  if (!cap.ok) return null;
  return {
    pair,
    taxBps: inkBps(d.taxPct) as number,
    capRaw: cap.raw,
    capRounded: cap.rounded,
    buyRaw: inkPairAmount(pool.buyText, pair.decimals) as bigint,
    holdersBps: inkSharePct(d.holdersPct) as number,
    marketingBps: inkSharePct(d.marketingPct) as number,
    marketing: (d.marketingWallet ?? "").trim(),
  };
}

/** The numbers alone, whatever the token's details say: what the summary shows while it is still unnamed. For a draft
 *  that can be launched this is exactly `inkPoolTerms`. */
export function inkPoolPreview(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkPoolTerms | null {
  return inkPoolTerms({ ...d, name: "Preview", symbol: "PREVIEW", description: "", logo: "", website: "", twitter: "", telegram: "" }, pool, pair, limits, creator);
}

/** The arguments of the app's pool-launch call (launch + the creator's opening buy in one transaction). */
export function inkPoolLaunchArgs(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = "") {
  const t = inkPoolTerms(d, pool, pair, limits, creator);
  if (!t) return null;
  return {
    terms: t,
    args: {
      name: d.name.trim(),
      symbol: d.symbol.trim().toUpperCase(),
      metadataURI: inkMetadataURI(d),
      category: (d.utility ? 1 : 0) as 0 | 1,
      taxBps: t.taxBps,
      lpMode: EVM_LP_MODE,
      // never an anti-snipe tax: the venue refuses a pool launch that carries one
      launchTaxBps: 0,
      launchTaxDuration: 0,
      quote: t.pair.address,
      lockDuration: EVM_LOCK_SECONDS,
      holdersBps: t.holdersBps,
      marketingBps: t.marketingBps,
      marketing: t.marketing,
      baseIn: t.buyRaw,
      openMcapRaw: t.capRaw,
    },
  };
}
