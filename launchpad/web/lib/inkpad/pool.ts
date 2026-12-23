// INK Launcher's POOL launch: the pure part. A pool launch opens the token straight on its own zero-fee Uniswap v4 pool,
// paired with a coin the creator picks (USDC, USDT, ETH and the pad's other pairing coins), at an opening market cap
// the creator types. No bonding curve. The pad's venue refuses an anti-snipe tax on a pool launch (PadV4Venue
// NoAntiSnipeOnV4), so the form never sends one. What the creator typed -> the problem to show, or the exact arguments
// lib/client/exec.ts launchAndBuyV3Client takes. Tested offline in scripts/inkpad-launch.test.mjs.
import { getAddress } from "viem";
import { readCap } from "../capUnits";
import { EVM_LOCK_SECONDS, EVM_LP_MODE } from "../lpPolicy";
import { INK_TYPO, inkAddressTypo } from "./airdrop";
import {
  INK_LIMITS, INK_PREVIEW_LOGO, inkBasicsProblem, inkBps, inkTaxCap, inkMetadataURI, inkSharePct, inkSplitProblem, type InkLaunchDraft, type InkLaunchLimits,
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
  const split = inkSplitProblem(d, tax, creator);
  if (split) return split;
  const cap = readCap(pool.capText, pair, pair.unit);
  if (!cap.ok) return cap.error;
  const own = inkPairAmount(pool.buyText, pair.decimals);
  if (own === null) return `Your first buy is not a valid ${pair.symbol} amount.`;
  // Other wallets (owner 2026-12-18, "A"): the launch transaction buys for all of them at once, in the creator's own
  // opening buy, so nobody can buy ahead; the tokens are then sent on to each wallet. The pad makes its CALLER the
  // token's creator, so no other contract can launch and buy for several wallets in one transaction.
  const legs = d.bundle ?? [];
  if (legs.length > INK_POOL_WALLETS_MAX) return `A launch buys for at most ${INK_POOL_WALLETS_MAX} other wallets.`;
  const seen = new Set<string>();
  let others = 0n;
  for (let i = 0; i < legs.length; i++) {
    const w = legs[i].wallet.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(w)) return `Wallet ${i + 1} is not a valid 0x address.`;
    if (inkAddressTypo(w)) return `Wallet ${i + 1} ${INK_TYPO}`;
    if (/^0x0{40}$/.test(w)) return `Wallet ${i + 1} is the zero address.`;
    if (creator && w.toLowerCase() === creator.toLowerCase()) return `Wallet ${i + 1} is your own wallet. Put your own buy in "Buy some yourself".`;
    if (seen.has(w.toLowerCase())) return `Wallet ${i + 1} is listed twice.`;
    seen.add(w.toLowerCase());
    const a = inkPairAmount(legs[i].amountText, pair.decimals);
    if (a === null || a === 0n) return `Enter a ${pair.symbol} amount for wallet ${i + 1}.`;
    others += a;
  }
  if (own + others >= cap.raw) return "The opening buys are as large as the whole opening market cap. Use smaller amounts.";
  return "";
}

/** Other wallets one pool launch may buy for (the multisender takes 500; this keeps the form usable on a phone). */
export const INK_POOL_WALLETS_MAX = 20;

/** How the tokens the opening buy received are shared out: each other wallet gets its share of the coins paid in,
 *  rounded down; the creator keeps their own share and every rounding remainder. `received` is what the creator's
 *  wallet actually holds after the launch (net of the token's tax), never a quote. */
export function inkPoolShares(received: bigint, ownRaw: bigint, legs: readonly { wallet: string; raw: bigint }[]): { rows: { wallet: string; amount: bigint }[]; total: bigint; kept: bigint } {
  const paid = ownRaw + legs.reduce((s, l) => s + l.raw, 0n);
  if (received <= 0n || paid <= 0n) return { rows: [], total: 0n, kept: received > 0n ? received : 0n };
  const rows = legs.map((l) => ({ wallet: l.wallet, amount: (received * l.raw) / paid })).filter((r) => r.amount > 0n);
  const total = rows.reduce((s, r) => s + r.amount, 0n);
  return { rows, total, kept: received - total };
}

export interface InkPoolTerms {
  pair: InkPair;
  taxBps: number;
  /** the opening market cap the pool really opens at, in raw pair-coin units (a whole number of the pad's units) */
  capRaw: bigint;
  /** true when that is a hair under what was typed */
  capRounded: boolean;
  /** everything the launch transaction buys with: the creator's own amount plus every other wallet's */
  buyRaw: bigint;
  /** the creator's own part of that */
  ownRaw: bigint;
  /** the other wallets, with what is spent for each */
  legs: { wallet: string; raw: bigint }[];
  holdersBps: number;
  marketingBps: number;
  marketing: string;
}

/** The pool launch's terms from a draft that has no problem; null while it has one. */
export function inkPoolTerms(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkPoolTerms | null {
  if (!pair || inkPoolProblem(d, pool, pair, limits, creator)) return null;
  const cap = readCap(pool.capText, pair, pair.unit);
  if (!cap.ok) return null;
  const own = inkPairAmount(pool.buyText, pair.decimals) as bigint;
  const legs = (d.bundle ?? []).map((l) => ({ wallet: l.wallet.trim(), raw: inkPairAmount(l.amountText, pair.decimals) as bigint }));
  return {
    pair,
    taxBps: inkBps(d.taxPct) as number,
    capRaw: cap.raw,
    capRounded: cap.rounded,
    buyRaw: own + legs.reduce((x, l) => x + l.raw, 0n),
    ownRaw: own,
    legs,
    holdersBps: inkSharePct(d.holdersPct) as number,
    marketingBps: inkSharePct(d.marketingPct) as number,
    marketing: (d.marketingWallet ?? "").trim(),
  };
}

/** The numbers alone, whatever the token's details say: what the summary shows while it is still unnamed. For a draft
 *  that can be launched this is exactly `inkPoolTerms`. */
export function inkPoolPreview(d: InkLaunchDraft, pool: InkPoolDraft, pair: InkPair | null, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkPoolTerms | null {
  return inkPoolTerms({ ...d, name: "Preview", symbol: "PREVIEW", description: "", logo: INK_PREVIEW_LOGO, website: "", twitter: "preview", telegram: "" }, pool, pair, limits, creator);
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
      marketing: t.marketing && getAddress(t.marketing), // (the call takes no address that is all in capitals)
      baseIn: t.buyRaw,
      openMcapRaw: t.capRaw,
    },
  };
}

/** What the hand-over will send, fixed once from the balance read right after the launch. A retry sends exactly
 *  this, never a fresh split of whatever the wallet holds by then. */
export interface InkSharePlan {
  /** the tokens the opening buy received: what is shared out */
  received: bigint;
  /** everything the wallet held right after the launch: the bought tokens, plus what the dev's own launch keeps for him */
  held: bigint;
  rows: { wallet: string; amount: bigint }[];
  total: bigint;
}

/** Why a hand-over must not be sent now, or "". The creator's balance falling below what the launch left in it
 *  means tokens already left the wallet: the send may have landed, so sending again could pay the wallets twice. */
export function inkSendGuard(balance: bigint, plan: InkSharePlan): string {
  if (!plan.rows.length || plan.total <= 0n) return "There is nothing to send.";
  if (balance < plan.held) return "Your wallet holds fewer of these tokens than right after the launch, so the send may already have landed. Check the wallets on the explorer; nothing was sent again.";
  return "";
}

// ── How much of the supply an opening buy gets (an ESTIMATE, from the pool's own formula) ─────────────────────────
// The venue opens the pool with the supply (less the platform's share) on one side, starting at the opening price
// and running up from there. Buying a fraction g of the pool's tokens from the opening price costs
// cap x (1 - cut) x g / (1 - g) of the pair coin. `feeBps` is what the pool then keeps of those tokens: the pad's fee and
// the creator's own tax, which it takes off the opening buy as well. The form shows these as estimates; what a launch
// really bought is read from the chain after it lands.
const BPS = 10_000n;

/** The pair-coin amount (raw) an opening buy needs to get `shareBps` of the TOTAL supply. 0 when not computable. */
export function inkBuyForShare(capRaw: bigint, shareBps: number, feeBps: number, supplyCutBps: number): bigint {
  if (capRaw <= 0n || !Number.isFinite(shareBps) || shareBps <= 0 || feeBps < 0 || feeBps >= 10_000 || supplyCutBps < 0) return 0n;
  const f = BigInt(Math.round(shareBps)) * BPS, keeps = BPS - BigInt(Math.round(feeBps));
  const poolBps = BPS - BigInt(Math.round(supplyCutBps)); // the part of the supply that is in the pool
  if (f >= poolBps * keeps) return 0n; // nobody can buy all of it
  // out of the pool have to come F = f / keeps, and those cost cap x F / (1 - F / pool)
  return (capRaw * f * poolBps) / (BPS * (poolBps * keeps - f)) + 1n;
}

/** An amount as it is put into a field: `digits` figures and no more, rounded up, so a share that was asked for is
 *  never missed for the sake of a shorter number (0.105036340890998005 becomes 0.1051). */
export function inkTidyAmount(raw: bigint, decimals: number, digits = 4): string {
  if (raw <= 0n) return "0";
  const len = raw.toString().length;
  const step = len > digits ? 10n ** BigInt(len - digits) : 1n;
  const up = ((raw + step - 1n) / step) * step, whole = 10n ** BigInt(decimals);
  const part = (up % whole).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${up / whole}${part ? `.${part}` : ""}`;
}

/** The share of the TOTAL supply (percent) an opening buy of `buyRaw` gets. Null when not computable. */
export function inkShareOfBuy(capRaw: bigint, buyRaw: bigint, feeBps: number, supplyCutBps: number): number | null {
  if (capRaw <= 0n || buyRaw <= 0n || feeBps < 0 || feeBps >= 10_000 || supplyCutBps < 0 || supplyCutBps >= 10_000) return null;
  const poolBps = BPS - BigInt(Math.round(supplyCutBps));
  const capPool = (capRaw * poolBps) / BPS;
  // g = buy / (capPool + buy) of the pool's tokens, less the fee; x pool share of the supply; in 1e-6 of the supply
  const ppm = (buyRaw * poolBps * (BPS - BigInt(Math.round(feeBps)))) / (100n * (capPool + buyRaw));
  return Number(ppm) / 10_000;
}
