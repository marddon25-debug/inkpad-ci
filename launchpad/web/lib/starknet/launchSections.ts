// STARKPad launch page (2026-12-13, owner: "make things even simpler"): name, ticker, image, pair, tax or no tax, a
// starting-cap slider, a Fees step (fee tier, STARKPad's fixed fee, the creator-side split, the wallet it goes to), Launch.
// What is left (first buy, supply, team wallets, token type, bot protection, the anti-snipe tax) sits in ONE closed
// "Advanced" toggle with good defaults (lib/starknet/launchSimple.ts holds the up-front logic). This file is the pure
// logic behind the toggle: the blocking reasons that open it by itself, how many of ITS settings differ from the
// default, and the one line it shows while closed. Import-free and client-safe (scripts/starknet-launch-sections.test.mjs).
// The server (lib/server/starknet/launch.ts) checks it all again.

export type SectionKey = "advanced";
export const SECTION_ORDER: readonly SectionKey[] = ["advanced"];
export const SECTION_TITLE: Record<SectionKey, string> = { advanced: "Advanced" };

/** The knobs behind the toggle (the form's own values; strings as typed). */
export interface LaunchKnobs {
  holdersPct: number;
  buybackPct: number;
  /** v7 only: the four-bucket split's marketing part (bps); 0 elsewhere. */
  marketingBps: number;
  feeWallet: string;
  platformBps: number;
  supply: string;
  /** true when the starting price / pooled share were typed (no preset picked). */
  customPrice: boolean;
  wallets: number;
  kind: "meme" | "utility";
  taxPct: number;
  burnPct: number;
  protection: string;
  /** the starting-price preset picked ("" when typed) */
  startPreset: string;
  /** the fee tier, "1" or "0.3" */
  tier: string;
  /** the optional first buy, as typed ("" or "0" = none) */
  firstBuy: string;
}

const same = (a: unknown, b: unknown) => String(a).trim() === String(b).trim();
const buyOf = (v: string) => (Number(v) > 0 ? String(Number(v)) : "");

/** Advanced settings changed from the default (shown as "N changed"; 0 hides it). */
export function changedCounts(cur: LaunchKnobs, def: LaunchKnobs): Record<SectionKey, number> {
  // Only what lives in Advanced: tax, the starting cap and the fee split are up front, never counted here.
  const keys: (keyof LaunchKnobs)[] = ["supply", "wallets", "kind", "protection"];
  const n = keys.filter((k) => !same(cur[k], def[k])).length + (buyOf(cur.firstBuy) !== buyOf(def.firstBuy) ? 1 : 0);
  return { advanced: n };
}

/** The blocking reasons the form already worked out (launchRules.ts words). Those of Advanced's own settings open it;
 *  the fee wallet and the split are shown in the Fees step, which is always open. */
export interface SectionReasons { supply?: string; cap?: string; team?: string; reserve?: string; wallet?: string; feeWallet?: string; split?: string; /** v7: the anti-snipe tax-free list */ snipe?: string; /** the first buy over its cap */ firstBuy?: string }
export function sectionErrors(r: SectionReasons): Record<SectionKey, string> {
  return { advanced: r.firstBuy || r.supply || r.team || r.reserve || r.wallet || r.snipe || r.cap || "" };
}

/**
 * Whether the toggle is open: the creator's own choice, or opened by a blocking reason (never closed by this: a
 * reason is never out of sight).
 */
export function openSections(userOpen: Partial<Record<SectionKey, boolean>>, errors: Record<SectionKey, string>): Record<SectionKey, boolean> {
  const out = {} as Record<SectionKey, boolean>;
  for (const k of SECTION_ORDER) out[k] = !!userOpen[k] || !!errors[k];
  return out;
}

/** Whole when whole, else to 2 places, no trailing zeros ("2.5", "0.25"). */
const num = (v: number) => (Number.isFinite(v) ? String(Number(v.toFixed(2))) : "-");
/** "$5,000" or "-" (unknown or not a positive number). */
export const usdOrDash = (v: string | number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}` : "-";
};
/** 1000000000 -> "1B", 21000000 -> "21M"; "-" when not a positive number. */
export const supplyShort = (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "-";
  for (const [d, u] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) if (n >= d) return `${num(n / d)}${u}`;
  return num(n);
};

/** "$5K", "$12.5K", "$1.2M"; "-" when not a positive number. */
export const usdShort = (v: string | number) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return "-";
  for (const [d, u] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) if (n >= d) return `$${num(n / d)}${u}`;
  return `$${num(n)}`;
};

/** The one line Advanced shows while closed: the first buy, then only what differs from a plain launch. `startUsd` and
 *  `v2` are kept for callers; the cap and the tax are shown up front. */
export function sectionSummaries(k: LaunchKnobs, o: { startUsd?: string | number; quote: string; protectMins: number; v2: boolean }): Record<SectionKey, string> {
  const buy = buyOf(k.firstBuy);
  const parts = [
    buy ? `First buy ${buy} ${o.quote || "-"}` : "No first buy",
    ...(same(k.supply, "1000000000") ? [] : [`${supplyShort(k.supply)} supply`]),
    ...(k.wallets > 0 ? [`${k.wallets} wallet${k.wallets === 1 ? "" : "s"}`] : []),
    ...(k.kind === "utility" ? ["utility token"] : []),
    !o.v2 ? "" : k.protection === "off" || !(o.protectMins > 0) ? "no bot limits" : `bot limits ${num(o.protectMins)} min`,
  ].filter(Boolean);
  return { advanced: parts.join(" · ") };
}

/** The pair dropdown's short note under a symbol: the token's name, plus the measured pool depth when there is one
 *  ("Starknet · Deep pool"). Unmeasured depth is left out, never shown as a bare "-". */
export function pairNote(name: string, depth: "deep" | "medium" | "thin" | null): string {
  const d = depth ? `${depth === "deep" ? "Deep" : depth === "medium" ? "Medium" : "Thin"} pool` : "";
  const n = name.trim();
  return [n, d].filter(Boolean).join(" · ");
}
