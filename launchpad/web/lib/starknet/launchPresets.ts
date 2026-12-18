// STARKPad easy launch (2026-12-07): the four reward presets, what each sends to the launch route, and the plain
// "On every trade: X% to holders, Y% burned, Z% to you" line. Pure, client-safe and import-free (node's test runner
// loads it directly; scripts/starknet-launch-presets.test.mjs). The server (lib/server/starknet/launch.ts) stays the
// authority: a preset only picks values it already accepts (holdersPct from HOLDER_SHARES, kind, taxPct, burnPct and,
// on v7, buybackPct), nothing new. The v7 four-bucket fee split (holders / buyback / marketing / creator) form logic is at
// the end; its caps and validation come from ./feeSplit (never repeated here).
import { PRESETS as SPLIT_PRESETS, SPLIT_CAPS, validateSplit, type FeeSplit } from "./feeSplit";

export type PresetKey = "rewards" | "community" | "creator" | "utility";
export type Kind = "meme" | "utility";
/** The plan inputs a preset sets. buybackPct is sent only on v7 (NEXT_PUBLIC_STARKPAD_BUYBACK=1). */
export interface PresetParams { holdersPct: number; buybackPct: number; kind: Kind; taxPct: number; burnPct: number }

interface PresetDef { key: PresetKey; name: string; hint: string; v6: Omit<PresetParams, "buybackPct">; v7: PresetParams }

/**
 * holdersPct / buybackPct are shares of the BASE fee (the pool fee tier) on the fee locker; the tax is the creator's.
 * v6 (flag off): "rewards" is exactly the form's old default (holders 50, meme, no tax, no burn), so a launch that
 * keeps the default sends the same request as before.
 * v7 (flag on): the contracts' default split is holders 30 / buyback 30 / creator 40, sent as is (the v7 server accepts
 * any 5-step share: v7SplitError).
 */
export const LAUNCH_PRESETS: readonly PresetDef[] = [
  { key: "rewards", name: "Rewards", hint: "Holders earn from every trade",
    v6: { holdersPct: 50, kind: "meme", taxPct: 0, burnPct: 0 },
    v7: { holdersPct: 30, buybackPct: 30, kind: "meme", taxPct: 0, burnPct: 0 } },
  { key: "community", name: "Community", hint: "Most of the fee goes to holders",
    v6: { holdersPct: 75, kind: "meme", taxPct: 0, burnPct: 0 },
    v7: { holdersPct: 50, buybackPct: 30, kind: "meme", taxPct: 0, burnPct: 0 } },
  { key: "creator", name: "Creator", hint: "More of the fee goes to you",
    v6: { holdersPct: 25, kind: "meme", taxPct: 0, burnPct: 0 },
    v7: { holdersPct: 25, buybackPct: 15, kind: "meme", taxPct: 0, burnPct: 0 } },
  { key: "utility", name: "Utility", hint: "A project token: a tax to you, up to 6%",
    v6: { holdersPct: 50, kind: "utility", taxPct: 2, burnPct: 0 },
    v7: { holdersPct: 25, buybackPct: 25, kind: "utility", taxPct: 2, burnPct: 0 } },
];
export const DEFAULT_PRESET: PresetKey = "rewards";

/** The holder share the server accepts closest to `want` (ties and misses go DOWN: never more to holders than asked
 *  means never less to the creator than the preset says). `allowed` = HOLDER_SHARES. */
export function holderShareFor(want: number, allowed: readonly number[]): number {
  if (allowed.includes(want)) return want;
  const lower = allowed.filter((h) => h <= want);
  return lower.length ? Math.max(...lower) : Math.min(...allowed);
}

/** The buyback share the v7 server will really use (same rule as lib/starknet/v7.ts buybackBpsFor, in %): never past
 *  100% with the holders' share, and 0 when the pool fee is under the contract's 1% floor for buybacks. */
export function buybackPctFor(holdersPct: number, poolFeeBps: number, asked: number): number {
  if (poolFeeBps < 100) return 0;
  return Math.max(0, Math.min(Math.round(asked), 100 - holdersPct));
}

/** v7 (buyback locker) launches: holder and buyback shares are any multiple of 5 in 0-100 with holders + buyback <= 100
 *  (the contract's own limit is holders_bps + buyback_bps <= 10000). The server (lib/server/starknet/launch.ts) checks
 *  the same rule; v6 keeps HOLDER_SHARES (0/25/50/75/100). */
export const V7_SHARE_STEP = 5;
export const isV7Share = (n: number) => Number.isInteger(n) && n >= 0 && n <= 100 && n % V7_SHARE_STEP === 0;
/** Why a v7 split is refused, or "" when it is fine. `buybackPct` undefined = not asked (the default is used). */
export function v7SplitError(holdersPct: number, buybackPct?: number): string {
  if (!isV7Share(holdersPct)) return `holder rewards: 0-100% of the base fee, in steps of ${V7_SHARE_STEP}`;
  if (buybackPct === undefined) return "";
  if (!isV7Share(buybackPct)) return `buyback share: 0-100% of the base fee, in steps of ${V7_SHARE_STEP}`;
  if (holdersPct + buybackPct > 100) return "holder rewards + buyback: at most 100% of the base fee together";
  return "";
}

/** What a preset sends. `v7` = the buyback launch is on (any 5-step share, so `allowed` is not used there);
 *  `allowed` = HOLDER_SHARES for v6. */
export function presetParams(key: PresetKey, v7: boolean, allowed: readonly number[]): PresetParams {
  const d = LAUNCH_PRESETS.find((p) => p.key === key) ?? LAUNCH_PRESETS[0];
  if (!v7) return { ...d.v6, buybackPct: 0 };
  const holdersPct = isV7Share(d.v7.holdersPct) ? d.v7.holdersPct : holderShareFor(d.v7.holdersPct, allowed);
  return { ...d.v7, holdersPct, buybackPct: Math.min(d.v7.buybackPct, 100 - holdersPct) };
}

/** Whether the launch form offers STARKPad v7 (holders + buyback-and-burn): the build flag AND the server's live
 *  signal (the board's `onchainFee.buyback === true`: v7.json set and the v7 locker deployed). The flag alone used to
 *  turn on v7-only shares (holders 30) that a v6 server refuses (snap12 audit M1). Pure. */
export function v7UiOn(flag: boolean, v2: boolean, onchainFee: { buyback?: boolean } | null | undefined): boolean {
  return !!flag && !!v2 && onchainFee?.buyback === true;
}

/** When v7 turns on or off after the form opened (the board answered late): the values to switch to, or null when the
 *  creator already changed them (only the OTHER mode's untouched default preset is replaced). Pure. */
export function presetOnModeChange(cur: PresetParams, v7: boolean, allowed: readonly number[]): PresetParams | null {
  const was = presetParams(DEFAULT_PRESET, !v7, allowed);
  const same = was.holdersPct === cur.holdersPct && was.kind === cur.kind && was.taxPct === cur.taxPct && was.burnPct === cur.burnPct && was.buybackPct === cur.buybackPct;
  return same ? presetParams(DEFAULT_PRESET, v7, allowed) : null;
}

/** The preset these values are, or "" (changed in Advanced: "Custom"). */
export function presetOf(p: PresetParams, v7: boolean, allowed: readonly number[]): PresetKey | "" {
  for (const d of LAUNCH_PRESETS) {
    const q = presetParams(d.key, v7, allowed);
    if (q.holdersPct === p.holdersPct && q.kind === p.kind && q.taxPct === p.taxPct && q.burnPct === p.burnPct && (!v7 || q.buybackPct === p.buybackPct)) return d.key;
  }
  return "";
}

/**
 * Who gets what of EVERY trade, in bps of the trade.
 *  - fee locker (v6/v7, `onchainPlatformBps` set): STARKPad takes its own on-chain fee; the whole base is split
 *    holders / buyback (v7) / creator; the tax is the creator's.
 *  - older v2 lockers: STARKPad takes `legacyPlatformShareBps` of the base, holders a share of the rest.
 *  - v1 (no v2): the tier only, nobody is split out (holders: null).
 */
export function tradeSplit(p: { tierBps: number; taxBps: number; holdersPct: number; buybackPct?: number; v2: boolean; onchainPlatformBps?: number | null; legacyPlatformShareBps?: number }) {
  const base = p.tierBps;
  if (!p.v2) return { total: base, holders: null, buyback: 0, you: 0, platform: 0, tax: 0 };
  if (p.onchainPlatformBps != null) {
    const holders = (base * p.holdersPct) / 100;
    const buyback = (base * (p.buybackPct ?? 0)) / 100;
    return { total: base + p.taxBps + p.onchainPlatformBps, holders, buyback, you: base - holders - buyback + p.taxBps, platform: p.onchainPlatformBps, tax: p.taxBps };
  }
  const platform = (base * (p.legacyPlatformShareBps ?? 0)) / 10_000;
  const holders = ((base - platform) * p.holdersPct) / 100;
  return { total: base + p.taxBps, holders, buyback: 0, you: base - platform - holders + p.taxBps, platform, tax: p.taxBps };
}

/** bps as a plain %: up to 3 decimals, trailing zeros dropped (75 -> "0.75%", 7.5 -> "0.075%", 100 -> "1%"). */
export const bpsPct = (bps: number) => `${Number((bps / 100).toFixed(3))}%`;

/** "On every trade: 0.5% to holders, 0% burned, 0.5% to you (plus 1% to STARKPad)." */
export function tradeSummary(s: ReturnType<typeof tradeSplit>): string {
  if (s.holders === null) return `On every trade: a ${bpsPct(s.total)} fee in the pool.`;
  const plat = s.platform > 0 ? ` (plus ${bpsPct(s.platform)} to STARKPad)` : "";
  return `On every trade: ${bpsPct(s.holders)} to holders, ${bpsPct(s.buyback)} burned, ${bpsPct(s.you)} to you${plat}.`;
}

// ── v7 four-bucket fee split (Balanced / Community / Burn / Growth + Custom): form logic ──────────────────────────
export type SplitKey = "holdersBps" | "buybackBps" | "marketingBps" | "creatorBps";
export const SPLIT_KEYS: readonly SplitKey[] = ["holdersBps", "buybackBps", "marketingBps", "creatorBps"];
/** Custom sliders move in 5% steps (the v7 route's share step, V7_SHARE_STEP). */
export const SPLIT_STEP_BPS = V7_SHARE_STEP * 100;
export type SplitPresetId = (typeof SPLIT_PRESETS)[number]["id"] | "custom";
export const DEFAULT_SPLIT_PRESET = SPLIT_PRESETS[0].id;

/** A preset's split (marketing wallet kept from `wallet`, used only when the preset pays marketing). */
export function splitFromPreset(id: string, wallet = ""): FeeSplit {
  const p = SPLIT_PRESETS.find((x) => x.id === id) ?? SPLIT_PRESETS[0];
  return { ...p.split, marketingWallet: wallet };
}

/** Which preset these buckets are, else "custom". */
export function splitPresetOf(s: Pick<FeeSplit, SplitKey>): SplitPresetId {
  return SPLIT_PRESETS.find((p) => SPLIT_KEYS.every((k) => p.split[k] === s[k]))?.id ?? "custom";
}

/**
 * Linked sliders: set one bucket (clamped 0-100%, snapped to 5%), then rebalance the others so the four ALWAYS sum to
 * 100%. Freed share goes to the creator (or to holders when the creator moved); a raise takes from the creator first,
 * then holders, buyback, marketing (each down to 0). Caps are not forced here: validateSplit says them inline.
 */
export function setSplitBucket(s: FeeSplit, key: SplitKey, bps: number): FeeSplit {
  const total = SPLIT_CAPS.totalBps;
  const want = Math.min(total, Math.max(0, Math.round((Number.isFinite(bps) ? bps : 0) / SPLIT_STEP_BPS) * SPLIT_STEP_BPS));
  const next: FeeSplit = { ...s, [key]: want };
  const order = (["creatorBps", "holdersBps", "buybackBps", "marketingBps"] as const).filter((k) => k !== key);
  let diff = total - SPLIT_KEYS.reduce((t, k) => t + next[k], 0);
  if (diff > 0) next[order[0]] += diff;
  else for (const k of order) { if (diff >= 0) break; const take = Math.min(next[k], -diff); next[k] -= take; diff += take; }
  return next;
}

/** What the launch route gets as `split`: the wallet only when marketing is paid ("0x0" otherwise, as the contract wants). */
export const splitPayload = (s: FeeSplit): FeeSplit => ({ ...s, marketingWallet: s.marketingBps > 0 ? s.marketingWallet.trim() : "0x0" });

/** validateSplit's errors for the form (the payload the server will check), "" free. */
export function splitErrors(s: FeeSplit): string[] {
  const r = validateSplit(splitPayload(s));
  return r.ok ? [] : r.errors;
}

type Tr = (en: string, vars?: Record<string, string | number>) => string;
const fillEn: Tr = (en, vars) => en.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
const sharePct = (bps: number) => `${Number((bps / 100).toFixed(2))}%`;
/** "Of every trade fee: 30% to holders, 30% buys back and burns, 40% to you" (0% buckets left out). `t` translates. */
export function splitSummary(s: Pick<FeeSplit, SplitKey>, t: Tr = fillEn): string {
  const parts = [
    s.holdersBps > 0 && t("{pct} to holders", { pct: sharePct(s.holdersBps) }),
    s.buybackBps > 0 && t("{pct} buys back and burns", { pct: sharePct(s.buybackBps) }),
    s.marketingBps > 0 && t("{pct} to marketing", { pct: sharePct(s.marketingBps) }),
    s.creatorBps > 0 && t("{pct} to you", { pct: sharePct(s.creatorBps) }),
  ].filter(Boolean);
  return t("Of every trade fee: {parts}", { parts: parts.join(", ") });
}

/** A split read back from launch data (board / token page / success screen): the four buckets if they are sane
 *  (whole bps summing to 100%), else null (shown "-"). */
export function readSplit(v: unknown): Pick<FeeSplit, SplitKey> | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!SPLIT_KEYS.every((k) => Number.isInteger(o[k]) && (o[k] as number) >= 0)) return null;
  const s = Object.fromEntries(SPLIT_KEYS.map((k) => [k, o[k] as number])) as Pick<FeeSplit, SplitKey>;
  return SPLIT_KEYS.reduce((t, k) => t + s[k], 0) === SPLIT_CAPS.totalBps ? s : null;
}
