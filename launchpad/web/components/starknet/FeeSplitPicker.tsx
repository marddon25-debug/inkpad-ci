"use client";
// STARKPad v7 launch form, step 2: how the launch's trading fee is split between holder dividends, buyback and burn,
// a marketing wallet and the creator. Preset chips first (Balanced by default) plus Custom (four linked sliders that
// always sum to 100%), a one-line plain summary, a stacked bar and "Locked forever at launch". Caps and errors come
// from lib/starknet/feeSplit.ts (validateSplit); the form logic from lib/starknet/launchPresets.ts.
import { useState } from "react";
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import { PRESETS as SPLIT_PRESETS, SPLIT_CAPS, type FeeSplit } from "@/lib/starknet/feeSplit";
import { SPLIT_STEP_BPS, readSplit, setSplitBucket, splitErrors, splitPresetOf, splitSummary, splitFromPreset, type SplitKey } from "@/lib/starknet/launchPresets";

export const SPLIT_ROWS: { k: SplitKey; label: string; c: string }[] = [
  { k: "holdersBps", label: "Holder dividends", c: "#3ee08f" },
  { k: "buybackBps", label: "Buyback & burn", c: "#E8B93A" },
  { k: "marketingBps", label: "Marketing wallet", c: "#6b9bd6" },
  { k: "creatorBps", label: "Creator", c: "#EC796B" },
];
const pctOf = (bps: number) => Number((bps / 100).toFixed(2));

/** The stacked bar + legend for a split (also used read-only on the success screen and token page). */
export function SplitBar({ split }: { split: Pick<FeeSplit, SplitKey> }) {
  const { t } = useT();
  const seg = SPLIT_ROWS.filter((r) => split[r.k] > 0);
  return (
    <div data-split-bar>
      <div className="flex h-2.5 overflow-hidden rounded-full bg-white/[0.06]" role="img" aria-label={seg.map((r) => `${t(r.label)} ${pctOf(split[r.k])}%`).join(", ")}>
        {seg.map((r) => <span key={r.k} style={{ width: `${split[r.k] / 100}%`, background: r.c }} className="transition-[width] duration-150" />)}
      </div>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10.5px] text-mut">
        {seg.map((r) => <span key={r.k} className="flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full" style={{ background: r.c }} />{t(r.label)} <span className="num text-fg">{pctOf(split[r.k])}%</span></span>)}
      </div>
    </div>
  );
}

export function FeeSplitPicker({ value, onChange, buybackOff = false }: { value: FeeSplit; onChange: (s: FeeSplit) => void; /** pool fee under 1%: buybacks don't run */ buybackOff?: boolean }) {
  const { t } = useT();
  const [custom, setCustom] = useState(false);
  const on = custom ? "custom" : splitPresetOf(value);
  const errors = splitErrors(value);
  const walletErr = value.marketingBps > 0 && errors.some((e) => /marketing ?wallet/i.test(e));
  const chip = (id: string, label: string, pick: () => void) => (
    <button key={id} type="button" role="radio" aria-checked={on === id} onClick={pick}
      className={clsx("min-h-[36px] rounded-full border px-3 py-1 text-[12px] font-semibold transition-colors", on === id ? "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>{t(label)}</button>
  );
  return (
    <div className="space-y-2" data-fee-split-picker>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("Fee split")}>
        {SPLIT_PRESETS.map((p) => chip(p.id, p.label, () => { setCustom(false); onChange(splitFromPreset(p.id, value.marketingWallet)); }))}
        {chip("custom", "Custom", () => setCustom(true))}
      </div>
      <p className="rounded-lg border border-white/[0.07] bg-white/[0.02] px-3 py-2 text-[12.5px] text-fg" aria-live="polite" data-split-summary>{splitSummary(value, t)}</p>
      <SplitBar split={value} />
      {custom && (
        <div className="space-y-1.5 rounded-lg border border-white/[0.07] p-2.5" data-split-custom>
          {SPLIT_ROWS.map((r) => (
            <div key={r.k} className="grid grid-cols-[minmax(0,1fr)_4.5rem] items-center gap-x-2">
              <label htmlFor={`sp-split-${r.k}`} className="flex items-center gap-1.5 text-[11.5px] text-fg"><span className="h-2 w-2 shrink-0 rounded-full" style={{ background: r.c }} />{t(r.label)}</label>
              <span className="relative row-span-2 self-end">
                {/* typed freely, applied on blur / Enter (snapping each keystroke to 5% would fight the typing) */}
                <input key={value[r.k]} id={`sp-split-${r.k}`} className="input num w-full py-1 pe-5 text-right text-xs" inputMode="numeric" defaultValue={pctOf(value[r.k])} aria-label={`${t(r.label)} %`}
                  onBlur={(e) => { const n = Number(e.target.value.replace(/[^\d.]/g, "")); const next = e.target.value.trim() && Number.isFinite(n) ? setSplitBucket(value, r.k, n * 100) : value; e.target.value = String(pctOf(next[r.k])); if (next !== value) onChange(next); }}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); (e.target as HTMLInputElement).blur(); } }} />
                <span className="pointer-events-none absolute end-1.5 top-1/2 -translate-y-1/2 text-[10.5px] text-mut">%</span>
              </span>
              <input type="range" min={0} max={SPLIT_CAPS.totalBps} step={SPLIT_STEP_BPS} value={value[r.k]} onChange={(e) => onChange(setSplitBucket(value, r.k, Number(e.target.value)))} className="h-8 w-full accent-[#EC796B]" aria-label={t(r.label)} />
            </div>
          ))}
          <p className="text-[10.5px] text-mut">{t("Always adds up to 100%. Creator + marketing at most {max}; holders + buyback at least {min}.", { max: `${SPLIT_CAPS.maxCreatorPlusMarketingBps / 100}%`, min: `${SPLIT_CAPS.minHoldersPlusBuybackBps / 100}%` })}</p>
        </div>
      )}
      {value.marketingBps > 0 && (
        <label className="block" data-marketing-wallet>
          <span className="text-[11.5px] text-mut">{t("Marketing wallet (Starknet address)")}</span>
          <input className={clsx("input mt-1 py-1.5 font-mono text-xs", walletErr && "border-danger/60")} placeholder="0x…" autoComplete="off" spellCheck={false} value={value.marketingWallet} aria-invalid={walletErr}
            onChange={(e) => onChange({ ...value, marketingWallet: e.target.value.trim() })} />
        </label>
      )}
      {/* (reserved line: an error appearing never pushes the form down) */}
      <div className="min-h-[1rem] text-[11px]" role="alert" data-split-errors>
        {errors.length ? <span className="text-danger">{errors.map((e) => t(e)).join(". ")}</span> : buybackOff && value.buybackBps > 0 ? <span className="text-warn">{t("Off at this fee: buybacks need a trading fee of at least 1%.")}</span> : null}
      </div>
      <p className="text-[11px] text-mut" data-split-locked>{t("Locked forever at launch")}</p>
    </div>
  );
}

/** A launch's chosen split, read back from launch data (lib/starknet/launchPresets.ts readSplit): the plain line and
 *  the bar, or "-" when unknown (older launches, unread data). Success screen and token page. */
export function SplitShown({ split, className = "" }: { split: unknown; className?: string }) {
  const { t } = useT();
  const s = readSplit(split);
  return (
    <div className={clsx("space-y-1.5 text-left", className)} data-split-shown>
      <p className="text-[10.5px] uppercase tracking-wide text-mut">{t("Fee split")}</p>
      {s ? <><p className="text-[12px] text-fg">{splitSummary(s, t)}</p><SplitBar split={s} /><p className="text-[10.5px] text-mut">{t("Locked forever at launch")}</p></> : <p className="num text-[12px] text-fg">-</p>}
    </div>
  );
}
