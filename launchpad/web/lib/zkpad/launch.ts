// ZKPad's launch form: the pure part. What the creator typed -> the problems to show, and the exact arguments the
// app's launch calls take (lib/client/exec.ts launchClient / launchCurveClient / launchAndBuyClient /
// launchCurveAndBuyClient). No wallet, no network: tested offline in scripts/zkpad-launch.test.mjs and driven against
// ZKsync Era mainnet, read-only, by scripts/zksync-flows-probe.mjs.
//
// The limits are the pad's own, measured on chain 2026-12-08 (Launchpad 0x88d5...A3d0): MEME_TAX_CAP 200,
// MAX_LAUNCH_TAX 3000, MAX_LAUNCH_TAX_DURATION 604800, MIN_LOCK 7776000, MIN_CURVE_VIRTUAL_BASE 0.41 ETH. The page
// re-reads them and passes what it read; these are the values it falls back to (never looser than the chain's).
import { CURVE_GRAD_MULTIPLE, DEFAULT_CURVE_VIRTUAL_BASE, virtualBaseProblem } from "../curveCustom";
import { EVM_LOCK_SECONDS, EVM_LP_MODE } from "../lpPolicy";

export interface ZkLaunchLimits {
  /** the pad's floor for a creator-chosen starting virtual liquidity, wei */
  minVirtualBase: bigint;
  /** creator tax cap for a meme launch, bps */
  taxCapBps: number;
  /** anti-snipe launch tax cap, bps, and its longest window, seconds */
  launchTaxCapBps: number;
  launchTaxMaxSec: number;
}
export const ZK_LIMITS: ZkLaunchLimits = Object.freeze({
  minVirtualBase: 410_000_000_000_000_000n,
  taxCapBps: 200,
  launchTaxCapBps: 3000,
  launchTaxMaxSec: 604_800,
});
export const ZK_NAME_MAX = 64;
export const ZK_TICKER_MAX = 10;
export const ZK_DESCRIPTION_MAX = 500;
/** The logo rides in the on-chain metadata: the same cap the create page uses (lib/client/img.ts logoFromFile). */
export const ZK_LOGO_CAP = 2400;

export interface ZkLaunchDraft {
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
}
export const ZK_DRAFT: ZkLaunchDraft = Object.freeze({
  name: "", symbol: "", description: "", logo: "", website: "", twitter: "", telegram: "",
  taxPct: "", antiSnipePct: "", antiSnipeMinutes: "10", startText: "2", buyText: "",
});

/** Wei of an 18-decimal amount typed in whole units. Null when it is not a plain decimal number (no sign, no
 *  exponent, at most 18 decimal places). "" is not a number: the caller decides what empty means. */
export function zkWei(text: string): bigint | null {
  const t = (text ?? "").trim();
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(t)) return null;
  const [w, f = ""] = t.split(".");
  if (f.length > 18) return null;
  return BigInt(w || "0") * 10n ** 18n + BigInt((f + "0".repeat(18)).slice(0, 18) || "0");
}

/** A percent typed by the creator -> basis points. Null when it is not a plain number with at most 2 decimals. */
export function zkBps(text: string): number | null {
  const t = (text ?? "").trim();
  if (t === "") return 0;
  if (!/^(?:\d{1,3}(?:\.\d{0,2})?|\.\d{1,2})$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

export type ZkLinkKind = "website" | "twitter" | "telegram";
/** A link as the token's metadata stores it (the feed keeps only http(s) links of at most 200 characters:
 *  lib/server/read.ts cleanSocials). "" stays "". A bare handle or domain is completed; anything else is null. */
export function zkLink(kind: ZkLinkKind, text: string): string | null {
  const t = (text ?? "").trim();
  if (!t) return "";
  if (/\s/.test(t) || t.length > 200) return null;
  if (/^https?:\/\//i.test(t)) {
    try { return new URL(t).hostname.includes(".") ? t : null; } catch { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(t)) return null; // any other scheme (javascript:, data:, ...) is refused
  if (kind === "twitter") return /^@?[A-Za-z0-9_]{1,15}$/.test(t) ? `https://x.com/${t.replace(/^@/, "")}` : null;
  if (kind === "telegram") {
    const h = t.replace(/^(?:t\.me\/|@)/i, "");
    return /^[A-Za-z0-9_]{4,32}$/.test(h) ? `https://t.me/${h}` : null;
  }
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}(?:[/?#]\S*)?$/i.test(t) ? `https://${t}` : null;
}

const LOGO_OK = /^data:image\/(?:png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/;

/** The token's on-chain metadata, in the shape the feed reads (lib/server/read.ts parseMeta). Raw JSON after the
 *  comma, never percent-encoded (the reader does not decode it). A logo that is not a small raster data URI is left out. */
export function zkMetadataURI(d: ZkLaunchDraft): string {
  const socials: Record<string, string> = {};
  for (const k of ["website", "twitter", "telegram"] as const) {
    const v = zkLink(k, d[k]);
    if (v) socials[k] = v;
  }
  const meta: Record<string, unknown> = { description: d.description.trim().slice(0, ZK_DESCRIPTION_MAX), sector: "meme", utilityUrl: "" };
  if (Object.keys(socials).length) meta.socials = socials;
  if (d.logo && d.logo.length <= ZK_LOGO_CAP + 400 && LOGO_OK.test(d.logo)) meta.logo = d.logo;
  return `data:application/json;utf8,${JSON.stringify(meta)}`;
}

export interface ZkLaunchTerms {
  taxBps: number;
  /** 0 when the anti-snipe tax is off (it only counts when it is above the creator tax) */
  launchTaxBps: number;
  launchTaxDuration: number;
  virtualBase: bigint;
  /** the curve graduates once this much ETH has been raised */
  gradTarget: bigint;
  buyWei: bigint;
  /** the pad's standard curve (2 ETH): launched through `launch`; any other start goes through `launchCurve` */
  standard: boolean;
}

/** The first thing wrong with the draft, in words the creator can act on; "" when it can be launched. */
export function zkLaunchProblem(d: ZkLaunchDraft, limits: ZkLaunchLimits = ZK_LIMITS): string {
  const name = d.name.trim();
  const symbol = d.symbol.trim();
  if (!name) return "Give the token a name.";
  if (name.length > ZK_NAME_MAX) return `Keep the name to ${ZK_NAME_MAX} characters.`;
  if (!symbol) return "Give the token a ticker.";
  if (!/^[A-Za-z0-9]+$/.test(symbol)) return "The ticker can only use letters and numbers.";
  if (symbol.length > ZK_TICKER_MAX) return `Keep the ticker to ${ZK_TICKER_MAX} characters.`;
  if (d.description.trim().length > ZK_DESCRIPTION_MAX) return `Keep the description to ${ZK_DESCRIPTION_MAX} characters.`;
  if (d.logo && !(d.logo.length <= ZK_LOGO_CAP + 400 && LOGO_OK.test(d.logo))) return "That logo cannot be used. Pick a PNG, JPG, WebP or GIF.";
  for (const [k, label] of [["website", "website"], ["twitter", "X"], ["telegram", "Telegram"]] as const) {
    if (zkLink(k, d[k]) === null) return `The ${label} link is not valid.`;
  }
  const vb = zkWei(d.startText);
  if (vb === null) return "Enter the starting liquidity in ETH.";
  const vbProblem = virtualBaseProblem(vb, limits.minVirtualBase, "ETH");
  if (vbProblem) return vbProblem;
  const tax = zkBps(d.taxPct);
  if (tax === null) return "The creator tax is not a valid percent.";
  if (tax > limits.taxCapBps) return `The creator tax is at most ${limits.taxCapBps / 100}%.`;
  const snipe = zkBps(d.antiSnipePct);
  if (snipe === null) return "The anti-snipe tax is not a valid percent.";
  if (snipe > limits.launchTaxCapBps) return `The anti-snipe tax is at most ${limits.launchTaxCapBps / 100}%.`;
  if (snipe > tax) {
    const m = (d.antiSnipeMinutes ?? "").trim();
    const maxMin = Math.floor(limits.launchTaxMaxSec / 60);
    if (!/^\d{1,6}$/.test(m) || Number(m) < 1 || Number(m) > maxMin) return `The anti-snipe window is 1 to ${maxMin.toLocaleString("en-US")} minutes.`;
  }
  if (d.buyText.trim() !== "") {
    const buy = zkWei(d.buyText);
    if (buy === null) return "Your first buy is not a valid amount.";
    if (buy >= vb * CURVE_GRAD_MULTIPLE) return "Your first buy would fill the whole curve. Use a smaller amount.";
  }
  return "";
}

/** The launch's terms from a draft that has no problem; null while it has one. */
export function zkLaunchTerms(d: ZkLaunchDraft, limits: ZkLaunchLimits = ZK_LIMITS): ZkLaunchTerms | null {
  if (zkLaunchProblem(d, limits)) return null;
  const virtualBase = zkWei(d.startText) as bigint;
  const taxBps = zkBps(d.taxPct) as number;
  const snipe = zkBps(d.antiSnipePct) as number;
  const on = snipe > taxBps;
  return {
    taxBps,
    launchTaxBps: on ? snipe : 0,
    launchTaxDuration: on ? Number(d.antiSnipeMinutes.trim()) * 60 : 0,
    virtualBase,
    gradTarget: virtualBase * CURVE_GRAD_MULTIPLE,
    buyWei: d.buyText.trim() === "" ? 0n : (zkWei(d.buyText) as bigint),
    standard: virtualBase === DEFAULT_CURVE_VIRTUAL_BASE,
  };
}

/** The draft's numbers on their own (start, first buy, taxes), whatever its name, ticker, text, logo and links say:
 *  what the form's summary shows while the token is still unnamed. Null while one of the numbers is not valid.
 *  For a draft that can be launched this is exactly `zkLaunchTerms`: what is shown is what is sent. */
export function zkLaunchPreview(d: ZkLaunchDraft, limits: ZkLaunchLimits = ZK_LIMITS): ZkLaunchTerms | null {
  return zkLaunchTerms({ ...d, name: "Preview", symbol: "PREVIEW", description: "", logo: "", website: "", twitter: "", telegram: "" }, limits);
}

/** Which of the pad's four launch entry points this draft takes. */
export type ZkLaunchKind = "launch" | "launchCurve" | "launchAndBuy" | "launchCurveAndBuy";
export const zkLaunchKind = (t: Pick<ZkLaunchTerms, "standard" | "buyWei">): ZkLaunchKind =>
  t.buyWei > 0n ? (t.standard ? "launchAndBuy" : "launchCurveAndBuy") : t.standard ? "launch" : "launchCurve";

/** The fields every one of those calls shares (exec.ts PadLaunchParams / CurveBundleParams, minus mode, quote and
 *  the buy legs). Liquidity is always LOCKED for 90 days: the app's one EVM policy (lib/lpPolicy.ts). A meme launch,
 *  no holder / marketing split. Null while the draft has a problem. */
export function zkLaunchCommon(d: ZkLaunchDraft, limits: ZkLaunchLimits = ZK_LIMITS) {
  const t = zkLaunchTerms(d, limits);
  if (!t) return null;
  return {
    terms: t,
    kind: zkLaunchKind(t),
    common: {
      name: d.name.trim(),
      symbol: d.symbol.trim().toUpperCase(),
      metadataURI: zkMetadataURI(d),
      category: 0 as const,
      taxBps: t.taxBps,
      lpMode: EVM_LP_MODE,
      launchTaxBps: t.launchTaxBps,
      launchTaxDuration: t.launchTaxDuration,
      lockDuration: EVM_LOCK_SECONDS,
      holdersBps: 0,
      marketingBps: 0,
      marketing: "",
    },
  };
}
