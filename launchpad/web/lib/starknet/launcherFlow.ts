// STARKPad launcher (2026-12-11 pass): the pieces both launch forms share, pure and import-free so node:test loads
// them directly (scripts/starknet-launcher-flow.test.mjs) and the browser bundle stays small.
//   - Launch styles: one choice on the main path ("Standard", "With tax", "Fair launch"), each only for a launch
//     path whose live contract supports it; a style only picks values the forms already send.
//   - Curve anti-snipe presets (Off / Light / Strong) and their custom inputs, checked exactly like the live pad
//     (cairo/starkpad_curve/src/curve_pad.cairo create: LAUNCH_FEE_BPS <= 3000, window <= 3600 s, both or neither;
//     v4 caps the window at 300 s; max buy 0 or 10..10000 bps, window <= 3600 s, both or neither).
//   - The curve launch's request body (the same fields, values and order CurveLaunch.tsx sent before this pass:
//     pinned by scripts/fixtures/starknet-launcher-snapshot.json).
//   - Token launch limits (max transaction / max wallet / duration) as StarkPadToken enforces them (token.cairo:
//     protect_secs <= 3600, max_wallet_bps 1..10000, max_tx_bps 1..max_wallet_bps), for the presets shown today; the
//     custom check is ready for the server + listing change in docs/STARKPAD_LAUNCHER_PLAN.md (no UI sends it yet:
//     today's planner would ignore it and the listing refuses anything but the three presets).
//   - The review step: every row in plain words and the warnings for settings that look hostile to buyers (shown,
//     never blocking an allowed value).
// Copy: plain hyphens only (no en/em dashes), no emojis, the brand is STARKPad, unknown values read "-".

const DASH = "-";

// ── styles ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export type LaunchStyle = "standard" | "tax" | "fair";
export const STYLE_COPY: Record<LaunchStyle, { name: string; hint: string }> = {
  standard: { name: "Standard", hint: "Good defaults for most launches" },
  tax: { name: "With tax", hint: "A small buy/sell tax paid to you" },
  fair: { name: "Fair launch", hint: "Stronger bot limits, no opening buy" },
};

/** Curve launches: the pad has no creator tax (its fees are fixed), so no "With tax" there. */
export const CURVE_STYLES: readonly LaunchStyle[] = ["standard", "fair"];
/** Direct (Pro) launches: "With tax" and the protection presets need the StarkPadToken launch (v2: fee locker live);
 *  without it only the opening buy differs, so no style row is shown. */
export const directStyles = (v2: boolean): readonly LaunchStyle[] => (v2 ? ["standard", "tax", "fair"] : []);

/** Curve anti-snipe premium presets. The keys and numbers are the ones the curve form has always sent ("soft" is the
 *  default); only the names changed (Soft -> Light, Hard -> Strong). Both fit curve pad v4's 300 s window cap. */
export const CURVE_SNIPE = {
  off: { label: "Off", bps: 0, secs: 0, hint: "no premium" },
  soft: { label: "Light", bps: 1000, secs: 120, hint: "up to 10% extra, 0 after 2 min" },
  hard: { label: "Strong", bps: 2500, secs: 300, hint: "up to 25% extra, 0 after 5 min" },
} as const;
export type CurveSnipeKey = keyof typeof CURVE_SNIPE;
/** Curve max buy per wallet (the payer's buys during the window together): the presets the form has always sent. */
export const CURVE_MAXBUY = {
  off: { label: "Off", bps: 0, secs: 0, hint: "no cap" },
  one: { label: "1%", bps: 100, secs: 300, hint: "per wallet, 5 min" },
  half: { label: "0.5%", bps: 50, secs: 900, hint: "per wallet, 15 min" },
} as const;
export type CurveMaxBuyKey = keyof typeof CURVE_MAXBUY;

/** What each curve style sets (opening buy and bundle are cleared by "fair"). "standard" = the form's defaults. */
export const CURVE_STYLE: Record<"standard" | "fair", { snipe: CurveSnipeKey; maxBuy: CurveMaxBuyKey; noOpeningBuy: boolean }> = {
  standard: { snipe: "soft", maxBuy: "one", noOpeningBuy: false },
  fair: { snipe: "hard", maxBuy: "half", noOpeningBuy: true },
};
/** The style the curve form's values are, or "custom". `custom`: a custom premium or max buy is in use. */
export function curveStyleOf(s: { snipe: string; maxBuy: string; opening: boolean; custom?: boolean }): LaunchStyle | "custom" {
  if (s.custom) return "custom";
  if (s.snipe === "soft" && s.maxBuy === "one") return "standard";
  if (s.snipe === "hard" && s.maxBuy === "half" && !s.opening) return "fair";
  return "custom";
}

/** What each direct style sets: the token type + tax (the "With tax" style is the Utility preset's 2%), the launch
 *  protection preset, and whether the opening buy is cleared. Holder share, split and every other knob are left as
 *  they are. "standard" = the form's defaults (meme, no tax, "standard" protection). */
export const DIRECT_STYLE: Record<LaunchStyle, { kind: "meme" | "utility"; taxPct: number; burnPct: number; protection: "standard" | "strict"; noOpeningBuy: boolean }> = {
  standard: { kind: "meme", taxPct: 0, burnPct: 0, protection: "standard", noOpeningBuy: false },
  tax: { kind: "utility", taxPct: 2, burnPct: 0, protection: "standard", noOpeningBuy: false },
  fair: { kind: "meme", taxPct: 0, burnPct: 0, protection: "strict", noOpeningBuy: true },
};
export function directStyleOf(s: { taxPct: number; protection: string; opening: boolean }): LaunchStyle | "custom" {
  if (s.protection === "standard" && s.taxPct === 0) return "standard";
  if (s.protection === "standard" && s.taxPct > 0) return "tax";
  if (s.protection === "strict" && s.taxPct === 0 && !s.opening) return "fair";
  return "custom";
}

// ── numbers typed as text ───────────────────────────────────────────────────────────────────────────────────────────
/** "12.5" -> 1250 bps (at most 2 decimals; never through a float). null = not a percentage. */
export function pctToBps(text: string): number | null {
  const m = /^(\d{1,5})(?:\.(\d{0,2}))?$/.exec(String(text ?? "").trim());
  if (!m) return null;
  const bps = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0") || "0");
  return Number.isSafeInteger(bps) ? bps : null;
}
/** Whole minutes typed as text, or null. */
export function wholeMinutes(text: string): number | null {
  const s = String(text ?? "").trim();
  return /^\d{1,4}$/.test(s) ? Number(s) : null;
}
const pctOf = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;
const minsOf = (secs: number) => (secs % 60 === 0 ? `${secs / 60} min` : `${secs} s`);

// ── curve: custom premium and max buy, checked like the pad ─────────────────────────────────────────────────────────
/** curve_pad.cairo: MAX_LAUNCH_FEE_BPS, MAX_LAUNCH_FEE_WINDOW, MIN_MAX_BUY_BPS, MAX_MAX_BUY_WINDOW. */
export const CURVE_LIMITS = { maxPremiumBps: 3000, maxPremiumSecs: 3600, minMaxBuyBps: 10, maxMaxBuyBps: 10_000, maxMaxBuySecs: 3600 } as const;
export type Timed = { bps: number; secs: number };
export type Checked = { value: Timed; error?: undefined } | { error: string; value?: undefined };

/** A custom anti-snipe premium: `caps` = the pad a new launch goes to (v1: 3000 bps / 3600 s; v4: its maxLaunchFee*). */
export function checkCurvePremium(pct: string, minutes: string, caps: { maxBps: number; maxSecs: number } = { maxBps: CURVE_LIMITS.maxPremiumBps, maxSecs: CURVE_LIMITS.maxPremiumSecs }): Checked {
  const bps = pctToBps(pct), min = wholeMinutes(minutes);
  const maxMin = Math.floor(caps.maxSecs / 60);
  if (bps === null || bps < 1 || bps > caps.maxBps) return { error: `Anti-snipe premium: 0.01% to ${pctOf(caps.maxBps)} at the open.` };
  if (min === null || min < 1 || min > maxMin) return { error: `Anti-snipe window: 1 to ${maxMin} minutes.` };
  return { value: { bps, secs: min * 60 } };
}
/** A custom max buy per wallet: 0.1% to 100% of the supply, for 1 to 60 minutes. */
export function checkCurveMaxBuy(pct: string, minutes: string): Checked {
  const bps = pctToBps(pct), min = wholeMinutes(minutes);
  if (bps === null || bps < CURVE_LIMITS.minMaxBuyBps || bps > CURVE_LIMITS.maxMaxBuyBps) return { error: "Max buy per wallet: 0.1% to 100% of the supply." };
  if (min === null || min < 1 || min > CURVE_LIMITS.maxMaxBuySecs / 60) return { error: "Max buy window: 1 to 60 minutes." };
  return { value: { bps, secs: min * 60 } };
}

/** The curve launch request (POST /api/starknet/curve), field for field what CurveLaunch.tsx has always sent. */
export function curveLaunchBody(i: {
  creator: string | undefined; name: string; symbol: string; virtualQuote: bigint; devBuy: string;
  bundle: { to: string; strk: string }[]; premium: Timed; maxBuy: Timed; allowlist: string[]; allowMinutes: string;
  platformFeePct?: number | null; premiumFree?: string[] | null;
  /** v4 only: the max-wallet rows (lib/starknet/maxWallet.ts; raw STRK thresholds). Absent or empty = not sent. */
  maxWallet?: { fromMcap: string; maxBps: number }[] | null;
  /** A salt from the StarkTools vanity grinder (picks the token's address). Absent = the server's random salt. */
  salt?: string | null;
}) {
  return {
    action: "launch", creator: i.creator, name: i.name, symbol: i.symbol, virtualQuote: String(i.virtualQuote), devBuy: i.devBuy,
    bundle: i.bundle.filter((b) => b.to.trim() && Number(b.strk) > 0).map((b) => ({ to: b.to.trim(), strk: b.strk })),
    antiSnipeBps: i.premium.bps, antiSnipeSecs: i.premium.secs, maxBuyBps: i.maxBuy.bps, maxBuySecs: i.maxBuy.secs,
    allowlist: i.allowlist, allowlistSecs: i.allowlist.length ? Math.round(Number(i.allowMinutes || "0") * 60) : 0,
    ...(i.platformFeePct != null ? { platformFeePct: i.platformFeePct } : {}),
    ...(i.premiumFree && i.premiumFree.length ? { premiumFree: i.premiumFree } : {}),
    ...(i.maxWallet && i.maxWallet.length ? { maxWallet: i.maxWallet } : {}),
    ...(i.salt ? { salt: i.salt } : {}),
  };
}

// ── direct (Pro): launch limits on the token ────────────────────────────────────────────────────────────────────────
/** StarkPadToken / StarkPadTokenV7 constructor bounds (token.cairo, token_v7.cairo: BAD_PROTECTION). */
export const TOKEN_LIMITS = { maxSecs: 3600, minBps: 1, maxBps: 10_000 } as const;
/** Proposed listing floor for custom limits (owner decision, docs/STARKPAD_LAUNCHER_PLAN.md): tighter than this reads as
 *  a honeypot (nobody can buy a useful amount). Not live: the listing accepts the three presets only. */
export const CUSTOM_LIMITS_FLOOR = { walletBps: 50, txBps: 25 } as const;

export type TokenLimits = { secs: number; maxWalletBps: number; maxTxBps: number };
/** Custom limits checked like the token's constructor (and the proposed listing floor). */
export function checkTokenLimits(walletPct: string, txPct: string, minutes: string): { value: TokenLimits; error?: undefined } | { error: string; value?: undefined } {
  const w = pctToBps(walletPct), t = pctToBps(txPct), m = wholeMinutes(minutes);
  if (m === null || m < 1 || m > TOKEN_LIMITS.maxSecs / 60) return { error: "Limits last 1 to 60 minutes." };
  if (w === null || w < CUSTOM_LIMITS_FLOOR.walletBps || w > TOKEN_LIMITS.maxBps) return { error: `Max wallet: ${pctOf(CUSTOM_LIMITS_FLOOR.walletBps)} to 100% of the supply.` };
  if (t === null || t < CUSTOM_LIMITS_FLOOR.txBps || t > w) return { error: `Max transaction: ${pctOf(CUSTOM_LIMITS_FLOOR.txBps)} of the supply up to the max wallet.` };
  return { value: { secs: m * 60, maxWalletBps: w, maxTxBps: t } };
}
/** A protection preset (or custom limits) in plain words. */
export function limitsLine(l: TokenLimits | null | undefined): string {
  if (!l) return DASH;
  if (!l.secs) return "Off";
  return `Max wallet ${pctOf(l.maxWalletBps)}, max transaction ${pctOf(l.maxTxBps)}, for ${minsOf(l.secs)}`;
}

// ── review ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export type ReviewRow = [string, string];
export type ReviewModel = { sections: { title: string; rows: ReviewRow[] }[]; warnings: string[]; timeline: Timed | null };

/** Settings that look hostile to buyers. Plain words; never blocks (every value here is allowed on chain). */
export function launchWarnings(w: {
  taxBps?: number; premium?: Timed | null; snipeTax?: Timed | null; maxBuyBps?: number; limits?: TokenLimits | null;
  openingPct?: number | null; outsidePoolPct?: number; creatorSideBps?: number; allowlistSecs?: number; allowlistCount?: number;
  platformBps?: number; platformMinBps?: number;
}): string[] {
  const out: string[] = [];
  if ((w.taxBps ?? 0) >= 400) out.push(`A ${pctOf(w.taxBps!)} tax on every buy and sell is high. Many traders avoid taxes above 3%.`);
  if (w.snipeTax && w.snipeTax.bps >= 5000) out.push(`Early buyers lose up to ${pctOf(w.snipeTax.bps)} of what they buy to the anti-snipe burn, for ${minsOf(w.snipeTax.secs)}.`);
  if (w.premium && (w.premium.bps >= 2500 || w.premium.secs > 900)) out.push(`Early buyers pay up to ${pctOf(w.premium.bps)} extra, falling to 0 over ${minsOf(w.premium.secs)}.`);
  if (w.maxBuyBps && w.maxBuyBps < 50) out.push(`Each wallet can buy only ${pctOf(w.maxBuyBps)} of the supply at first. Bigger buyers will wait.`);
  if (w.limits && w.limits.secs && w.limits.maxWalletBps < 100) out.push(`No wallet can hold more than ${pctOf(w.limits.maxWalletBps)} for ${minsOf(w.limits.secs)}.`);
  if (w.openingPct != null && w.openingPct >= 10) out.push(`You buy ${Number(w.openingPct.toFixed(2))}% of the supply at launch. Buyers see this on the token page.`);
  if ((w.outsidePoolPct ?? 0) >= 10) out.push(`${Number(w.outsidePoolPct!.toFixed(2))}% of the supply stays outside the pool (your wallet and team wallets).`);
  if ((w.creatorSideBps ?? 0) >= 6000) out.push(`${pctOf(w.creatorSideBps!)} of the trading fee goes to you and your marketing wallet.`);
  if ((w.allowlistCount ?? 0) > 0 && (w.allowlistSecs ?? 0) >= 1800) out.push(`Only ${w.allowlistCount} listed wallets can buy for the first ${minsOf(w.allowlistSecs!)}.`);
  if (w.platformBps != null && w.platformMinBps != null && w.platformBps > w.platformMinBps) out.push(`You picked a STARKPad fee of ${pctOf(w.platformBps)}; the lowest is ${pctOf(w.platformMinBps)}.`);
  return out;
}

const shortA = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

/** The direct (Pro) launch's review. Every figure is the caller's (the form's numbers and the server's plan). */
export function directReview(r: {
  name: string; symbol: string; quote: string; opensAt: string; supply: string; poolPct: number; tier: string;
  firstBuy: string; youGet: string; toLaunch: string; supplyShare: string; tradeLine: string;
  v2: boolean; protection: TokenLimits | null; kind: string; taxPct: number; burnPct: number;
  holders: string; split: string; feeWallet: string; platformFee: string; snipe: (Timed & { whitelist: number }) | null;
  wallets: number; walletsPct: number; takeover: boolean; appFee: string;
  warn: Parameters<typeof launchWarnings>[0];
}): ReviewModel {
  const token: ReviewRow[] = [
    ["Token", `${r.name || DASH} ($${(r.symbol || DASH).toUpperCase()})`],
    ["Supply", r.supply || DASH],
    ["Pool", `${r.poolPct}% of the supply, paired with ${r.quote}, locked forever`],
    ["Opens at", r.opensAt || DASH],
    ...(r.wallets > 0 ? [["Team wallets", `${r.wallets} wallets, ${Number(r.walletsPct.toFixed(2))}% of the supply`] as ReviewRow] : []),
  ];
  const fees: ReviewRow[] = [
    ["Every trade", r.tradeLine || DASH],
    ...(r.v2 ? [["Token type", `${r.kind === "utility" ? "Utility" : "Meme"}${r.taxPct > 0 ? `, ${r.taxPct}% tax on buys and sells${r.burnPct > 0 ? ` (${r.burnPct}% of it burned)` : ""}` : ", no tax"}`] as ReviewRow] : []),
    ...(r.holders ? [["Holders", r.holders] as ReviewRow] : []),
    ...(r.split ? [["Fee split", r.split] as ReviewRow] : []),
    ...(r.platformFee ? [["STARKPad fee", r.platformFee] as ReviewRow] : []),
    ...(r.feeWallet ? [["Your fees go to", `${shortA(r.feeWallet)} (set in a second transaction)`] as ReviewRow] : []),
    ...(r.supplyShare ? [["STARKPad share", r.supplyShare] as ReviewRow] : []),
  ];
  const protect: ReviewRow[] = r.v2 ? [
    ["Launch limits", limitsLine(r.protection)],
    ...(r.snipe ? [["Anti-snipe tax", `${pctOf(r.snipe.bps)} on buys at the open, falling to 0 over ${minsOf(r.snipe.secs)}, burned`] as ReviewRow, ["Tax-free wallets", `${r.snipe.whitelist} of 50`] as ReviewRow] : []),
  ] : [];
  const cost: ReviewRow[] = [
    ["To launch", r.toLaunch || DASH],
    ["Your first buy", r.firstBuy || "None"],
    ["You get", r.youGet || DASH],
    ...(r.appFee ? [["App fee", r.appFee] as ReviewRow] : []),
  ];
  const warnings = launchWarnings(r.warn);
  if (r.takeover) warnings.push("STARKPad can move this token's creator fees (for example to holders if the creator leaves).");
  return {
    sections: [
      { title: "What will be created", rows: token },
      { title: "Fees and who gets them", rows: fees },
      ...(protect.length ? [{ title: "Bot protection", rows: protect }] : []),
      { title: "What you pay", rows: cost },
    ],
    warnings,
    timeline: r.snipe ? { bps: r.snipe.bps, secs: r.snipe.secs } : null,
  };
}

/** The curve (Simple) launch's review. */
export function curveReview(r: {
  name: string; symbol: string; opensAt: string; graduatesAt: string; firstBuy: string; bundleWallets: number; bundleStrk: string;
  openingPct: number | null; toLaunch: string; tradeLine: string; afterGrad: string; supplyShare: string;
  premium: Timed; maxBuy: Timed; allowlist: number; allowlistSecs: number; premiumFree: number | null; appFee: string;
  warn: Parameters<typeof launchWarnings>[0];
  /** v4 only: the max per wallet in one line (lib/starknet/maxWallet.ts tierSummary); absent = no row (off v4). */
  maxWallet?: string | null;
}): ReviewModel {
  const protect: ReviewRow[] = [
    ["Anti-snipe premium", r.premium.bps ? `Up to ${pctOf(r.premium.bps)} extra on buys at the open, falling to 0 over ${minsOf(r.premium.secs)}` : "Off"],
    ...(r.premiumFree != null && r.premium.bps ? [["Premium-free wallets", `${r.premiumFree} of 50`] as ReviewRow] : []),
    ["Max buy per wallet", r.maxBuy.bps ? `${pctOf(r.maxBuy.bps)} of the supply for ${minsOf(r.maxBuy.secs)}` : "Off"],
    ...(r.maxWallet != null ? [["Max per wallet", r.maxWallet === "Off" ? "Off" : `${r.maxWallet} (thresholds fixed in STRK at launch)`] as ReviewRow] : []),
    ["Allowlist", r.allowlist ? `${r.allowlist} wallets only, for ${minsOf(r.allowlistSecs)}` : "Off"],
  ];
  return {
    sections: [
      { title: "What will be created", rows: [
        ["Token", `${r.name || DASH} ($${(r.symbol || DASH).toUpperCase()})`],
        ["Supply", "1,000,000,000, no owner, no mint"],
        ["Curve", `Opens at ${r.opensAt || DASH}, graduates at ${r.graduatesAt || DASH} into a locked Ekubo pool`],
        ...(r.supplyShare ? [["STARKPad share", r.supplyShare] as ReviewRow] : []),
      ] },
      { title: "Fees and who gets them", rows: [["Every trade", r.tradeLine || DASH], ["After graduation", r.afterGrad || DASH]] },
      { title: "Bot protection", rows: protect },
      { title: "What you pay", rows: [
        ["To launch", r.toLaunch || DASH],
        ["Your first buy", r.firstBuy || "None"],
        ...(r.bundleWallets > 0 ? [["Bundle", `${r.bundleWallets} wallets, ${r.bundleStrk} STRK`] as ReviewRow] : []),
        ...(r.openingPct != null && r.openingPct > 0 ? [["Bought at launch", `${Number(r.openingPct.toFixed(2))}% of the supply`] as ReviewRow] : []),
        ...(r.appFee ? [["App fee", r.appFee] as ReviewRow] : []),
      ] },
    ],
    warnings: [...launchWarnings(r.warn), "STARKPad can move this token's creator fees (for example to holders if the creator leaves)."],
    timeline: r.premium.bps ? r.premium : null,
  };
}

/** Points of a linearly falling rate for the review's timeline (the contracts' formula: bps * (secs - t) / secs). */
export function timelinePoints(t: Timed, steps = 12): { t: number; bps: number }[] {
  if (!(t.bps > 0 && t.secs > 0)) return [];
  return Array.from({ length: steps + 1 }, (_, i) => {
    const at = Math.round((t.secs * i) / steps);
    return { t: at, bps: Math.floor((t.bps * (t.secs - at)) / t.secs) };
  });
}
