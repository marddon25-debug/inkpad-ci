// INK Launcher's launch form: the pure part. What the creator typed -> the problems to show, and the exact arguments the
// app's launch calls take (lib/client/exec.ts launchClient / launchCurveClient / launchAndBuyClient /
// launchCurveAndBuyClient). No wallet, no network: tested offline in scripts/inkpad-launch.test.mjs and driven on an
// Ink mainnet fork by the CI e2e (ci/inkpad-e2e.mjs).
//
// The limits are pad v3.2's (contracts/src/Launchpad.sol): MEME_TAX_CAP 200; on a CURVE the anti-snipe tax is
// MAX_CURVE_LAUNCH_TAX 9990 over at most MAX_CURVE_LAUNCH_TAX_DURATION 600 s ("minutes not days"); MIN_LOCK 90 days;
// MIN_CURVE_VIRTUAL_BASE 0.41 ETH on Ink (padv3-ink-mainnet.env). The page re-reads them from the deployed pad and
// passes what it read; these are the values it falls back to (never looser than the contract's).
import { CURVE_GRAD_MULTIPLE, DEFAULT_CURVE_VIRTUAL_BASE, virtualBaseProblem } from "../curveCustom";
import { EVM_LOCK_SECONDS, EVM_LP_MODE } from "../lpPolicy";
import { INK_TYPO, inkAddressTypo } from "./airdrop";
import { INK_LINK_MAX, inkLinkOk, type InkLinkKind } from "./links";

export interface InkLaunchLimits {
  /** the pad's floor for a creator-chosen starting virtual liquidity, wei */
  minVirtualBase: bigint;
  /** creator tax cap for a meme launch, bps */
  taxCapBps: number;
  /** creator tax cap for a utility launch, bps (the pad's UTILITY_TAX_CAP; absent = the contract's constant) */
  utilityTaxCapBps?: number;
  /** anti-snipe tax cap on a curve launch, bps, and its longest window, seconds */
  launchTaxCapBps: number;
  launchTaxMaxSec: number;
}
export const INK_LIMITS: InkLaunchLimits = Object.freeze({
  minVirtualBase: 410_000_000_000_000_000n,
  taxCapBps: 200,
  utilityTaxCapBps: 600,
  launchTaxCapBps: 9990,
  launchTaxMaxSec: 600,
});
/** Both creator-tax caps in words, "2%, utility tokens 6%": the meme cap as read from the pad ("-" until then), the
 *  utility cap from the contract's own constant. A page never states the lower one alone. */
export function inkTaxCapText(memeCapBps: number | null, say: (bps: number | null) => string, limits: InkLaunchLimits = INK_LIMITS): string {
  const utility = Math.max(memeCapBps ?? 0, limits.utilityTaxCapBps ?? 600);
  return memeCapBps === utility ? say(memeCapBps) : `${say(memeCapBps)}, utility tokens ${say(utility)}`;
}

/** The creator-tax cap this draft falls under: the pad's meme cap, or its utility cap for a utility token. */
export function inkTaxCap(d: Pick<InkLaunchDraft, "utility">, limits: InkLaunchLimits = INK_LIMITS): number {
  return d.utility ? Math.max(limits.taxCapBps, limits.utilityTaxCapBps ?? 600) : limits.taxCapBps;
}
export const INK_NAME_MAX = 64;
export const INK_TICKER_MAX = 10;
export const INK_DESCRIPTION_MAX = 500;
/** The logo rides in the on-chain metadata: the same cap the create page uses (lib/client/img.ts logoFromFile). */
export const INK_LOGO_CAP = 2400;
/** Extra wallets an opening bundle may buy for, besides the creator. The pad takes 50 legs; Ink caps one transaction
 *  at 2^24 gas, and the fork rehearsal's bundle smoke measured 21 legs well under it, so 20 extra (21 with the
 *  creator's own) is the page's limit. */
export const INK_BUNDLE_MAX = 20;

export interface InkBundleLeg {
  /** the wallet that receives the tokens */
  wallet: string;
  /** ETH, as typed */
  amountText: string;
  /** a pool launch's airdrop: exactly so many tokens, raw (./drop.ts) */
  tokens?: bigint;
}

export interface InkLaunchDraft {
  name: string;
  symbol: string;
  description: string;
  /** "" or a small raster data URI (png / jpeg / gif / webp) */
  logo: string;
  website: string;
  twitter: string;
  telegram: string;
  /** percent, as typed ("" = 0) */
  taxPct: string;
  antiSnipePct: string;
  antiSnipeMinutes: string;
  /** starting virtual liquidity in ETH, as typed */
  startText: string;
  /** the creator's own first buy in ETH, as typed ("" = none) */
  buyText: string;
  /** other wallets bought for in the same transaction (an opening bundle) */
  bundle: InkBundleLeg[];
  /** how the creator tax is shared, as percents OF THE TAX as typed ("" = 0): the rest stays with the creator */
  holdersPct: string;
  marketingPct: string;
  /** the marketing wallet ("" = the creator's own wallet) */
  marketingWallet: string;
  /** a utility token (creator tax up to the utility cap) rather than a meme; absent = meme */
  utility?: boolean;
}
export const INK_DRAFT: InkLaunchDraft = Object.freeze({
  name: "", symbol: "", description: "", logo: "", website: "", twitter: "", telegram: "",
  taxPct: "", antiSnipePct: "", antiSnipeMinutes: "5", startText: "2", buyText: "", bundle: [] as InkBundleLeg[],
  holdersPct: "", marketingPct: "", marketingWallet: "",
});

/** Wei of an 18-decimal amount typed in whole units. Null when it is not a plain decimal number (no sign, no
 *  exponent, at most 18 decimal places). "" is not a number: the caller decides what empty means. */
export function inkWei(text: string): bigint | null {
  const t = (text ?? "").trim();
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  if (f.length > 18) return null;
  return BigInt(w || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
}

/** A percent typed by the creator -> basis points. Null when it is not a plain number with at most 2 decimals. */
export function inkBps(text: string): number | null {
  const t = (text ?? "").trim();
  if (t === "") return 0;
  if (!/^(?:\d{1,3}(?:\.\d{0,2})?|\.\d{1,2})$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

export type { InkLinkKind };
/** A link as the token's metadata stores it (what its page keeps of it: lib/server/read.ts cleanSocials). "" stays "". A bare
 *  handle or domain is completed; anything else is null. */
export function inkLink(kind: InkLinkKind, text: string): string | null {
  const t = (text ?? "").trim(), whole = (url: string) => (inkLinkOk(kind, url) ? url : null);
  if (!t) return "";
  if (/\s/.test(t)) return null;
  if (/^https?:\/\//i.test(t)) return whole(t);
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null; // any other scheme (javascript:, data:, ...) is refused
  if (kind === "twitter") return /^@?[A-Za-z0-9_]{1,15}$/.test(t) ? `https://x.com/${t.replace(/^@/, "")}` : whole(`https://${t}`);
  if (kind === "telegram") {
    const h = t.replace(/^(?:t\.me\/|@)/i, "");
    return /^[A-Za-z0-9_]{4,32}$/.test(h) ? `https://t.me/${h}` : whole(`https://${t}`);
  }
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?:[/?#]\S*)?$/i.test(t) ? whole(`https://${t}`) : null;
}
/** Why a link cannot be kept, in words. */
function linkProblem(kind: InkLinkKind, label: string, text: string): string {
  const t = text.trim(), full = /^https?:\/\//i.test(t) ? t : `https://${t}`;
  if (full.length > INK_LINK_MAX) return `The ${label} link is too long.`;
  return kind !== "website" && full === t ? `The ${label} link must lead to ${kind === "twitter" ? "x.com" : "t.me"}.` : `The ${label} link is not valid.`;
}

/** a 1x1 PNG: the terms preview needs a draft that passes the basics, and the terms do not depend on the logo */
export const INK_PREVIEW_LOGO = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const LOGO_OK = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

/** The token's on-chain metadata, in the shape the feed reads (lib/server/read.ts parseMeta). Raw JSON after the
 *  comma, never percent-encoded (the reader does not decode it). A logo that is not a small raster data URI is left out. */
export function inkMetadataURI(d: InkLaunchDraft): string {
  const socials: Record<string, string> = {};
  for (const k of ["website", "twitter", "telegram"] as const) {
    const v = inkLink(k, d[k]);
    if (v) socials[k] = v;
  }
  const meta: Record<string, unknown> = { description: d.description.trim().slice(0, INK_DESCRIPTION_MAX), sector: d.utility ? "utility" : "meme", utilityUrl: "" };
  // (this site's own pages read `socials` and `logo`; pump.fun reads the links at the top level and the picture as `image`)
  if (Object.keys(socials).length) { meta.socials = socials; Object.assign(meta, socials); }
  if (d.logo && d.logo.length <= INK_LOGO_CAP + 400 && LOGO_OK.test(d.logo)) { meta.logo = d.logo; meta.image = d.logo; }
  return `data:application/json;utf8,${JSON.stringify(meta)}`;
}

export interface InkLaunchTerms {
  taxBps: number;
  /** 0 when the anti-snipe tax is off (it only counts when it is above the creator tax) */
  launchTaxBps: number;
  launchTaxDuration: number;
  virtualBase: bigint;
  /** the curve graduates once this much ETH has been raised */
  gradTarget: bigint;
  /** the creator's own first buy */
  buyWei: bigint;
  /** the other wallets' buys, in order (checksummed addresses are the caller's job; these are as typed, validated) */
  legs: { wallet: string; wei: bigint }[];
  /** everything the wallet pays for in the launch transaction (the creator's buy + every leg) */
  totalWei: bigint;
  /** the pad's standard curve (2 ETH): launched through `launch`; any other start goes through `launchCurve` */
  standard: boolean;
  /** the creator tax's split, in bps OF THE TAX (LaunchParams.holdersBps / marketingBps); both 0 = all to the creator */
  holdersBps: number;
  marketingBps: number;
  /** the marketing wallet as typed, "" = the creator (the pad reads the zero address as the creator) */
  marketing: string;
}

/** A share of the creator tax typed as a percent (0 to 100, up to two decimals) in bps of the tax; null when it is
 *  not one. "" is 0. */
export function inkSharePct(text: string): number | null {
  const t = (text ?? "").trim();
  if (t === "") return 0;
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(t)) return null;
  const b = Math.round(Number(t) * 100);
  return b >= 0 && b <= 10_000 ? b : null;
}

/** The first thing wrong with the creator-tax split, "" when it is fine. `taxBps` is the creator tax already read. */
export function inkSplitProblem(d: Pick<InkLaunchDraft, "holdersPct" | "marketingPct" | "marketingWallet">, taxBps: number, creator = ""): string {
  const h = inkSharePct(d.holdersPct);
  if (h === null) return "The holders' share is a percent of the creator tax, 0 to 100.";
  const m = inkSharePct(d.marketingPct);
  if (m === null) return "The marketing share is a percent of the creator tax, 0 to 100.";
  if (h + m > 10_000) return "The holders' and marketing shares add up to more than 100% of the creator tax.";
  const w = (d.marketingWallet ?? "").trim();
  if (h + m > 0 && taxBps === 0) return "There is no creator tax to share. Set a creator tax, or clear the shares.";
  if (w !== "") {
    if (m === 0) return "A marketing wallet is set but its share is 0. Give it a share, or clear the wallet.";
    if (!ADDR.test(w)) return "The marketing wallet is not a valid 0x address.";
    if (inkAddressTypo(w)) return `The marketing wallet ${INK_TYPO}`;
    if (w.toLowerCase() === ZERO) return "The marketing wallet is the zero address.";
    if (creator && w.toLowerCase() === creator.toLowerCase()) return "The marketing wallet is your own wallet. Leave it empty to use your wallet.";
  }
  return "";
}

/** The problem with one bundle leg, or "" when it is fine. `i` is shown 1-based. */
function legProblem(l: InkBundleLeg, i: number, seen: Set<string>, creator: string): string {
  const w = (l.wallet ?? "").trim();
  if (!ADDR.test(w)) return `Wallet ${i + 1} in the bundle is not a valid 0x address.`;
  if (inkAddressTypo(w)) return `Wallet ${i + 1} in the bundle ${INK_TYPO}`;
  if (w.toLowerCase() === ZERO) return `Wallet ${i + 1} in the bundle is the zero address.`;
  if (creator && w.toLowerCase() === creator.toLowerCase()) return `Wallet ${i + 1} in the bundle is your own wallet. Put your own buy in "Buy some yourself".`;
  if (seen.has(w.toLowerCase())) return `Wallet ${i + 1} in the bundle is listed twice.`;
  seen.add(w.toLowerCase());
  const a = inkWei(l.amountText);
  if (a === null || a === 0n) return `Enter an ETH amount for wallet ${i + 1} in the bundle.`;
  return "";
}

/** What is said while one of the four things every token launches with is still missing. */
const MISSING = {
  name: "Give the token a name.",
  symbol: "Give the token a ticker.",
  logo: "Add a logo. Every token launches with one.",
  link: "Add at least one link: a website, X or Telegram.",
} as const;
export type InkNeed = { k: keyof typeof MISSING; label: string; ask: string; why: string; done: boolean };

/** Those four things, in the order the form asks for them, and which of them the draft already has. `ask` is what the
 *  launch button says while that one is the next to do; `why` is the sentence `inkBasicsProblem` gives for it. */
export function inkNeeds(d: Pick<InkLaunchDraft, "name" | "symbol" | "logo" | "website" | "twitter" | "telegram">): InkNeed[] {
  return [
    { k: "name", label: "Name", ask: "Name your token", why: MISSING.name, done: !!d.name.trim() },
    { k: "symbol", label: "Ticker", ask: "Pick a ticker", why: MISSING.symbol, done: !!d.symbol.trim() },
    { k: "logo", label: "Logo", ask: "Add a logo", why: MISSING.logo, done: !!d.logo },
    { k: "link", label: "Link", ask: "Add a link", why: MISSING.link, done: (["website", "twitter", "telegram"] as const).some((k) => !!inkLink(k, d[k])) },
  ];
}

/** The first thing wrong with the token's own details (name, ticker, description, logo, links), "" when they are fine.
 *  Shared by the curve launch and the pool launch (lib/inkpad/pool.ts). */
export function inkBasicsProblem(d: Pick<InkLaunchDraft, "name" | "symbol" | "description" | "logo" | "website" | "twitter" | "telegram">): string {
  const name = d.name.trim();
  const symbol = d.symbol.trim();
  if (!name) return MISSING.name;
  if (name.length > INK_NAME_MAX) return `Keep the name to ${INK_NAME_MAX} characters.`;
  if (!symbol) return MISSING.symbol;
  if (!/^[A-Za-z0-9]+$/.test(symbol)) return "The ticker can only use letters and numbers.";
  if (symbol.length > INK_TICKER_MAX) return `Keep the ticker to ${INK_TICKER_MAX} characters.`;
  if (d.description.trim().length > INK_DESCRIPTION_MAX) return `Keep the description to ${INK_DESCRIPTION_MAX} characters.`;
  // owner 2026-12-18: every token launches with a logo and its links, so other sites can show them from the first minute
  if (!d.logo) return MISSING.logo;
  if (d.logo && !(d.logo.length <= INK_LOGO_CAP + 400 && LOGO_OK.test(d.logo))) return "That logo cannot be used. Pick a PNG, JPG, WebP or GIF.";
  for (const [k, label] of [["website", "website"], ["twitter", "X"], ["telegram", "Telegram"]] as const) {
    if (inkLink(k, d[k]) === null) return linkProblem(k, label, d[k]);
  }
  if (!(["website", "twitter", "telegram"] as const).some((k) => !!inkLink(k, d[k]))) return MISSING.link;
  return "";
}

/** The first thing wrong with the draft, in words the creator can act on; "" when it can be launched. `creator` is the
 *  connected wallet ("" when none): a bundle may not name it again. */
export function inkLaunchProblem(d: InkLaunchDraft, limits: InkLaunchLimits = INK_LIMITS, creator = ""): string {
  const basics = inkBasicsProblem(d);
  if (basics) return basics;
  const vb = inkWei(d.startText);
  if (vb === null) return "Enter the starting liquidity in ETH.";
  const vbProblem = virtualBaseProblem(vb, limits.minVirtualBase, "ETH");
  if (vbProblem) return vbProblem;
  const tax = inkBps(d.taxPct);
  if (tax === null) return "The creator tax is not a valid percent.";
  if (tax > inkTaxCap(d, limits)) return `The creator tax is at most ${inkTaxCap(d, limits) / 100}%${d.utility ? "" : " for a meme token"}.`;
  const snipe = inkBps(d.antiSnipePct);
  if (snipe === null) return "The anti-snipe tax is not a valid percent.";
  if (snipe > limits.launchTaxCapBps) return `The anti-snipe tax is at most ${limits.launchTaxCapBps / 100}%.`;
  if (snipe > tax) {
    const m = (d.antiSnipeMinutes ?? "").trim();
    const maxMin = Math.floor(limits.launchTaxMaxSec / 60);
    if (!/^\d{1,6}$/.test(m) || Number(m) < 1 || Number(m) > maxMin) return `The anti-snipe window is 1 to ${maxMin.toLocaleString("en-US")} minutes.`;
  }
  const split = inkSplitProblem(d, tax, creator);
  if (split) return split;
  let total = 0n;
  if (d.buyText.trim() !== "") {
    const buy = inkWei(d.buyText);
    if (buy === null) return "Your first buy is not a valid amount.";
    total += buy;
  }
  const legs = d.bundle ?? [];
  if (legs.length > INK_BUNDLE_MAX) return `A bundle buys for at most ${INK_BUNDLE_MAX} other wallets.`;
  const seen = new Set<string>();
  for (let i = 0; i < legs.length; i++) {
    const p = legProblem(legs[i], i, seen, creator);
    if (p) return p;
    total += inkWei(legs[i].amountText) as bigint;
  }
  if (total >= vb * CURVE_GRAD_MULTIPLE) return "The opening buys would fill the whole curve. Use smaller amounts.";
  return "";
}

/** The launch's terms from a draft that has no problem; null while it has one. */
export function inkLaunchTerms(d: InkLaunchDraft, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkLaunchTerms | null {
  if (inkLaunchProblem(d, limits, creator)) return null;
  const virtualBase = inkWei(d.startText) as bigint;
  const taxBps = inkBps(d.taxPct) as number;
  const snipe = inkBps(d.antiSnipePct) as number;
  const on = snipe > taxBps;
  const buyWei = d.buyText.trim() === "" ? 0n : (inkWei(d.buyText) as bigint);
  const legs = (d.bundle ?? []).map((l) => ({ wallet: l.wallet.trim(), wei: inkWei(l.amountText) as bigint }));
  return {
    taxBps,
    launchTaxBps: on ? snipe : 0,
    launchTaxDuration: on ? Number(d.antiSnipeMinutes.trim()) * 60 : 0,
    virtualBase,
    gradTarget: virtualBase * CURVE_GRAD_MULTIPLE,
    buyWei,
    legs,
    totalWei: legs.reduce((a, l) => a + l.wei, buyWei),
    standard: virtualBase === DEFAULT_CURVE_VIRTUAL_BASE,
    holdersBps: inkSharePct(d.holdersPct) as number,
    marketingBps: inkSharePct(d.marketingPct) as number,
    marketing: (d.marketingWallet ?? "").trim(),
  };
}

/** The draft's numbers on their own (start, buys, taxes), whatever its name, ticker, text, logo and links say: what
 *  the form's summary shows while the token is still unnamed. Null while one of the numbers is not valid. For a
 *  draft that can be launched this is exactly `inkLaunchTerms`: what is shown is what is sent. */
export function inkLaunchPreview(d: InkLaunchDraft, limits: InkLaunchLimits = INK_LIMITS, creator = ""): InkLaunchTerms | null {
  return inkLaunchTerms({ ...d, name: "Preview", symbol: "PREVIEW", description: "", logo: INK_PREVIEW_LOGO, website: "", twitter: "preview", telegram: "" }, limits, creator);
}

/** Which of the pad's four launch entry points this draft takes. Any buy (the creator's or a bundle leg) goes through
 *  the atomic launch-and-buy, so nobody can buy between the launch and the opening buys. */
export type InkLaunchKind = "launch" | "launchCurve" | "launchAndBuy" | "launchCurveAndBuy";
export const inkLaunchKind = (t: Pick<InkLaunchTerms, "standard" | "totalWei">): InkLaunchKind =>
  t.totalWei > 0n ? (t.standard ? "launchAndBuy" : "launchCurveAndBuy") : t.standard ? "launch" : "launchCurve";

/** The opening buys as the pad takes them: recipients and amounts, the creator's own leg first (when there is one). */
export function inkBuyLegs(t: Pick<InkLaunchTerms, "buyWei" | "legs">, creator: string): { recipients: string[]; amounts: bigint[] } {
  const recipients: string[] = [];
  const amounts: bigint[] = [];
  if (t.buyWei > 0n) { recipients.push(creator); amounts.push(t.buyWei); }
  for (const l of t.legs) { recipients.push(l.wallet); amounts.push(l.wei); }
  return { recipients, amounts };
}

/** The fields every one of those calls shares (exec.ts PadLaunchParams / CurveBundleParams, minus mode, quote and
 *  the buy legs). Liquidity is always LOCKED for 90 days: the app's one EVM policy (lib/lpPolicy.ts). A meme launch,
 *  no holder / marketing split. Null while the draft has a problem. */
export function inkLaunchCommon(d: InkLaunchDraft, limits: InkLaunchLimits = INK_LIMITS, creator = "") {
  const t = inkLaunchTerms(d, limits, creator);
  if (!t) return null;
  return {
    terms: t,
    kind: inkLaunchKind(t),
    common: {
      name: d.name.trim(),
      symbol: d.symbol.trim().toUpperCase(),
      metadataURI: inkMetadataURI(d),
      category: (d.utility ? 1 : 0) as 0 | 1,
      taxBps: t.taxBps,
      lpMode: EVM_LP_MODE,
      launchTaxBps: t.launchTaxBps,
      launchTaxDuration: t.launchTaxDuration,
      lockDuration: EVM_LOCK_SECONDS,
      holdersBps: t.holdersBps,
      marketingBps: t.marketingBps,
      marketing: t.marketing,
    },
  };
}
