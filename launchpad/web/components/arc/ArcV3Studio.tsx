"use client";

import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { ChainLogo } from "@/components/ChainLogo";
import { ArcVenueNav } from "@/components/arc/ArcVenueNav";
import { ArcV3DraftImport } from "@/components/arc/ArcV3DraftImport";
import { ArcV3IntentReview } from "@/components/arc/ArcV3IntentReview";
import { ArcV3LaunchAction } from "@/components/arc/ArcV3LaunchAction";
import { ArrowRight, Check, Lock } from "@/components/icons";
import { prepareArcV3Draft, type ArcV3DraftInput } from "@/lib/arcV3Preparation";
import { ARC_V3_DRAFT_STORAGE_KEY, loadArcV3Draft, serializeArcV3Draft } from "@/lib/arcV3DraftStorage";
import { withBase } from "@/lib/basePath";
import styles from "@/app/(site)/create/create.module.css";

const INITIAL: ArcV3DraftInput = {
  name: "", symbol: "", metadataURI: "", startMarketCapUsdc: "3000", endMarketCapUsdc: "69000", initialBuyUsdc: "40",
  creatorTaxPercent: "0", launchTaxPercent: "0", launchTaxDurationSeconds: "0",
  lpMode: "lock", lockDurationSeconds: "7776000", tokenIsCurrency0: true,
};
const FIELD_NAMES: Record<string, string> = { initialBuyUsdc: "Opening buy", startMarketCapUsdc: "Start FDV", endMarketCapUsdc: "End FDV", creatorTaxPercent: "Creator base tax", launchTaxPercent: "Launch tax", launchTaxDurationSeconds: "Launch tax duration", lockDurationSeconds: "Lock duration", metadataURI: "Metadata URL" };
function cap(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return `≈ ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${fraction.slice(0, 2).padEnd(2, "0")} USDC`;
}
function duration(value: string) {
  const seconds = BigInt(value);
  return seconds % 86400n === 0n ? `${seconds / 86400n} days` : `${seconds} seconds`;
}

export function ArcV3Studio() {
  const [input, setInput] = useState<ArcV3DraftInput>({ ...INITIAL });
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const [notice, setNotice] = useState("");
  const validation = useMemo(() => {
    try { return { prepared: prepareArcV3Draft(input), error: "", field: "" }; }
    catch (error) { return { prepared: null, error: error instanceof Error ? error.message.replace(/\b[a-zA-Z]+\b/g, word => FIELD_NAMES[word] ?? word) : "Check the V3 draft fields.", field: error && typeof error === "object" && "field" in error ? String(error.field) : "" }; }
  }, [input]);
  const prepared = validation.prepared;
  function change<K extends keyof ArcV3DraftInput>(key: K, value: ArcV3DraftInput[K]) {
    setInput((previous) => ({ ...previous, [key]: value })); setReviewed(null); setNotice("");
  }
  function chooseLpMode(lpMode: "lock" | "burn") {
    // Burn ignores lock duration on-chain; clear it before hiding the input.
    setInput(previous => ({ ...previous, lpMode, ...(lpMode === "burn" ? { lockDurationSeconds: "0" } : {}) }));
    setReviewed(null); setNotice("");
  }
  function review(event: FormEvent) {
    event.preventDefault(); setShowErrors(true); setNotice("");
    if (!prepared) { setReviewed(null); return; }
    setReviewed(serializeArcV3Draft(input)); setNotice("V3 draft reviewed. Nothing was signed, uploaded or deployed.");
  }
  function save() {
    if (!reviewed) return;
    try { localStorage.setItem(ARC_V3_DRAFT_STORAGE_KEY, reviewed); setNotice("V3 draft saved on this device. Your V4 draft is unchanged."); }
    catch { setNotice("Device storage is unavailable. Use the JSON export instead."); }
  }
  function restore() {
    try {
      const raw = localStorage.getItem(ARC_V3_DRAFT_STORAGE_KEY);
      if (!raw) { setNotice("No V3 draft is saved on this device."); return; }
      setInput(loadArcV3Draft(raw).input); setReviewed(null); setShowErrors(false);
      setNotice("Saved V3 fields loaded. Review again before exporting.");
    } catch { setNotice("The saved V3 draft is invalid. Your current fields were kept."); }
  }
  function importDraft(restored: ArcV3DraftInput) {
    setInput(restored); setReviewed(null); setShowErrors(false); setShowJson(false);
    setNotice("V3 fields imported. Review them again; nothing was saved or submitted automatically.");
  }
  function download() {
    if (!reviewed) return;
    const url = URL.createObjectURL(new Blob([reviewed], { type: "application/json" }));
    const anchor = document.createElement("a"); anchor.href = url; anchor.download = "arc-v3-draft.json"; anchor.hidden = true;
    document.body.appendChild(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setShowJson(true); setNotice("Download requested. If your browser blocks it, copy the JSON below. This is not a launch transaction.");
  }
  const invalid = (key: string) => showErrors && validation.field === key;
  return <div className={styles.studio}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>Arc / Uniswap V3</p><h1>Your range. Your launch.</h1><p className="mt-2 text-sm text-mut">A focused V3 setup, with liquidity terms upfront.</p></div>
      <div className={styles.network}><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={24} /> Arc · V3 <span /><span className="!h-auto !w-auto !bg-transparent text-xs text-warn">Draft only</span></div>
    </header>
    <ArcVenueNav active="v3" />
    <nav aria-label="V3 workspace" className={styles.sectionNav}><a href="#v3-token">Token</a><a href="#v3-range">Range & LP</a><a href="#v3-fees">Fees</a><Link href="/arc/v3/markets">Markets & LP</Link><Link href="/arc" className={styles.reviewLink}>Release status <ArrowRight size={14} /></Link></nav>
    <form onSubmit={review} noValidate className={styles.layout}>
      <div className={styles.formColumn}>
        <section id="v3-token" className={`${styles.panel} scroll-mt-24`} aria-labelledby="v3-token-heading">
          <Heading id="v3-token-heading" number="01">Token details</Heading>
          <div className="grid gap-5 sm:grid-cols-[1.6fr_1fr]">
            <Field label="Token name" id="v3-name"><input id="v3-name" className="input" value={input.name} onChange={e => change("name", e.target.value)} maxLength={64} autoComplete="off" placeholder="Your token name" aria-invalid={invalid("name")} /></Field>
            <Field label="Symbol" id="v3-symbol"><input id="v3-symbol" className="input" value={input.symbol} onChange={e => change("symbol", e.target.value)} maxLength={12} autoComplete="off" placeholder="TICKER" aria-invalid={invalid("symbol")} /></Field>
          </div>
          <details className="mt-6 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-sm text-mut">Metadata link <span className="text-xs">· optional</span></summary><div className="mt-4"><Field label="Metadata URL" id="v3-metadata" hint="HTTPS · not fetched or uploaded"><input id="v3-metadata" className="input" type="url" value={input.metadataURI ?? ""} onChange={e => change("metadataURI", e.target.value)} maxLength={2048} autoComplete="off" placeholder="https://" aria-invalid={invalid("metadataURI")} /></Field></div></details>
        </section>
        <section id="v3-range" className={`${styles.panel} scroll-mt-24`} aria-labelledby="v3-range-heading">
          <Heading id="v3-range-heading" number="02">Range & liquidity</Heading>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field label="Start FDV" id="v3-start" hint="USDC · at least 100"><input id="v3-start" className="input" inputMode="decimal" maxLength={85} value={input.startMarketCapUsdc} onChange={e => change("startMarketCapUsdc", e.target.value)} aria-invalid={invalid("startMarketCapUsdc")} /></Field>
            <Field label="End FDV" id="v3-end" hint="USDC · upper range value"><input id="v3-end" className="input" inputMode="decimal" maxLength={85} value={input.endMarketCapUsdc} onChange={e => change("endMarketCapUsdc", e.target.value)} aria-invalid={invalid("endMarketCapUsdc")} /></Field>
          </div>
          <p className="mt-4 text-xs leading-relaxed text-mut">FDV is implied value, not money raised. The end cap is a range boundary, not V4’s migration-free milestone.</p>
          <div className="mt-5"><Field label="Opening buy" id="v3-opening" hint="USDC · 0 for none"><input id="v3-opening" className="input" inputMode="decimal" maxLength={85} value={input.initialBuyUsdc} onChange={e => change("initialBuyUsdc", e.target.value)} aria-invalid={invalid("initialBuyUsdc")} /></Field></div>
          <fieldset className="mt-6"><legend className="label">LP custody</legend><div className="grid grid-cols-2 gap-3">
            {([['lock', 'Lock liquidity', '90-day minimum'], ['burn', 'Burn liquidity', 'Permanent · fees inaccessible']] as const).map(([value, label, hint]) => <label key={value} className={`cursor-pointer rounded-xl border p-4 ${input.lpMode === value ? "border-[rgb(var(--ui-rgb)/0.4)] bg-[rgb(var(--ui-rgb)/0.06)]" : "border-white/10"}`}><span className="flex items-center gap-2 text-sm"><input type="radio" name="v3-lp" value={value} checked={input.lpMode === value} onChange={() => chooseLpMode(value)} />{label}</span><span className="mt-2 block text-xs leading-relaxed text-mut">{hint}</span></label>)}
          </div></fieldset>
          {input.lpMode === "lock" && <div className="mt-5"><Field label="Lock duration" id="v3-lock-duration" hint="Seconds · minimum effective duration 7,776,000 (90 days)"><input id="v3-lock-duration" className="input" inputMode="numeric" maxLength={10} value={input.lockDurationSeconds} onChange={e => change("lockDurationSeconds", e.target.value)} aria-invalid={invalid("lockDurationSeconds")} /></Field><div className="mt-3 flex gap-2">{[90, 180, 365].map(days => <button key={days} type="button" onClick={() => change("lockDurationSeconds", String(days * 86400))} className="rounded-lg border border-white/10 px-3 py-2 text-xs text-mut">{days} days</button>)}</div><p className="mt-3 text-xs leading-relaxed text-mut">Fees can be collected during the lock. Principal is releasable to the beneficiary afterward; the locker owner can extend the date.</p></div>}
          <details className="mt-5 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-sm text-mut">Address ordering & price grid</summary><div className="mt-4"><Field label="Currency order" id="v3-ordering"><select id="v3-ordering" className="input" value={input.tokenIsCurrency0 ? "0" : "1"} onChange={e => change("tokenIsCurrency0", e.target.value === "0")}><option value="0">Token is currency 0</option><option value="1">Token is currency 1</option></select></Field></div><p className="mt-3 text-xs leading-relaxed text-mut">Preview uses spacing 200. Actual token ordering and factory spacing must be verified before a transaction. V3 follows its own source rounding rules.</p></details>
        </section>
        <section id="v3-fees" className={`${styles.panel} scroll-mt-24`} aria-labelledby="v3-fees-heading">
          <Heading id="v3-fees-heading" number="03">Tax settings</Heading>
          <Field label="Creator base tax" id="v3-creator-tax" hint="0-2% · not independent buy/sell rates"><input id="v3-creator-tax" className="input" inputMode="decimal" maxLength={6} value={input.creatorTaxPercent} onChange={e => change("creatorTaxPercent", e.target.value)} aria-invalid={invalid("creatorTaxPercent")} /></Field>
          <details className="mt-5 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-sm text-mut">Launch premium <span className="text-xs">· optional</span></summary><div className="mt-4 grid gap-5 sm:grid-cols-2"><Field label="Launch tax" id="v3-launch-tax" hint="0-30% · total rate, not an extra additive tax"><input id="v3-launch-tax" className="input" inputMode="decimal" maxLength={6} value={input.launchTaxPercent} onChange={e => change("launchTaxPercent", e.target.value)} aria-invalid={invalid("launchTaxPercent")} /></Field><Field label="Launch tax duration" id="v3-tax-duration" hint="Seconds · 0-604,800"><input id="v3-tax-duration" className="input" inputMode="numeric" maxLength={6} value={input.launchTaxDurationSeconds} onChange={e => change("launchTaxDurationSeconds", e.target.value)} aria-invalid={invalid("launchTaxDurationSeconds")} /></Field></div><p className="mt-4 text-xs leading-relaxed text-mut">Premium depends on time and buy-volume decay. The timer alone does not guarantee it has ended. The current source allocates the premium to the platform.</p></details>
          <div className="mt-5 flex justify-between rounded-xl border border-white/10 px-4 py-3 text-sm"><span className="text-mut">Separate pool fee</span><span>1%</span></div><p className="mt-3 text-xs leading-relaxed text-mut">V3 sells are taxed by our router, not every external route. Platform trade/token fees and creation fees require an approved deployment policy.</p>
        </section>
      </div>
      <aside className={styles.review} aria-label="V3 draft review">
        <section className={`${styles.panel} ${styles.tokenPreview}`}><div className={styles.previewHeader}><h2>V3 launch preview</h2><span>Unpublished</span></div><div className={styles.tokenIdentity}><div className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border border-white/10 bg-white/[0.04] font-display text-xl" aria-hidden="true">{input.symbol.trim().slice(0, 2) || "✦"}</div><div className="min-w-0"><p className={styles.ticker}>{input.symbol || "SYMBOL"}</p><h3>{input.name || "Your token"}</h3><span className={styles.category}>Arc · USDC · Uniswap V3</span></div></div><dl className={styles.previewFacts}>
          <Fact label="Initial supply" value="1,000,000,000" /><Fact label="Aligned start FDV" value={prepared ? cap(prepared.actualStartMarketCapUsdc) : "-"} /><Fact label="Aligned end FDV" value={prepared ? cap(prepared.actualEndMarketCapUsdc) : "-"} /><Fact label="Opening buy" value={prepared ? `${input.initialBuyUsdc} USDC` : "-"} /><Fact label="LP custody" value={prepared ? input.lpMode === "burn" ? "Burned · permanent" : `Locked · ${duration(prepared.effectiveLockDurationSeconds)}` : "-"} /><Fact label="Creation/platform fees" value="Policy pending" />
        </dl>{prepared && <details className="mt-4 border-t border-white/10 pt-4"><summary className="cursor-pointer text-xs text-mut">Exact range adjustments</summary><dl className={`${styles.previewFacts} !mt-2 !border-0 !pt-0`}><Fact label="Start FDV adjustment" value={`${prepared.startMarketCap.differenceUsdc} USDC`} /><Fact label="End FDV adjustment" value={`${prepared.endMarketCap.differenceUsdc} USDC`} /><Fact label="Lower / upper tick" value={`${prepared.tickLower} / ${prepared.tickUpper}`} /></dl><p className="mt-3 text-xs leading-relaxed text-mut">Amounts follow the V3 launcher’s nested rounding. Export includes exact values; FDV is not an executable quote.</p></details>}</section>
        <section className={`${styles.panel} ${styles.launchReview}`}><h2 className="font-medium">Review your V3 draft</h2><p className="text-xs leading-relaxed text-mut">No wallet needed. V3 and V4 drafts stay separate.</p>
          {showErrors && validation.error && <p role="alert" className="rounded-lg border border-down/20 bg-down/5 p-3 text-sm text-down">{validation.error}</p>}
          <button type="submit" className={`btn-primary ${styles.launchButton}`}>{reviewed ? <><Check size={16} /> Reviewed</> : <>Review V3 draft <ArrowRight size={16} /></>}</button><div className="grid grid-cols-2 gap-2"><button type="button" onClick={save} disabled={!reviewed} className="rounded-lg border border-white/10 px-3 py-2 text-xs disabled:opacity-40">Save on device</button><button type="button" onClick={download} disabled={!reviewed} className="rounded-lg border border-white/10 px-3 py-2 text-xs disabled:opacity-40">Download JSON</button></div><button type="button" onClick={restore} className="text-xs text-mut hover:text-white">Load saved V3 fields</button><p role="status" className="min-h-5 text-xs leading-relaxed text-mut">{notice}</p>
          <div className="flex gap-2 rounded-xl border border-warn/20 bg-warn/[0.04] p-3 text-xs leading-relaxed text-mut"><Lock size={14} className="mt-0.5 shrink-0 text-warn" /><span>Unreleased. No token address, executable quote or transaction is created. USDC spending and gas share one balance.</span></div>
          <details className="text-xs text-mut"><summary className="cursor-pointer">Before a real launch</summary><ul className="mt-3 list-disc space-y-2 pl-4"><li>Verified V3 launcher, router, locker and fee policy.</li><li>Fresh quote with positive net minimum and gas reserve.</li><li>No V4-style 4× ceiling: this V3 router requires a full fill or reverts.</li><li>Independent audit and approved mainnet canary.</li></ul><a className="tap mt-4 inline-block underline" href={withBase("/api/arc/v3/release")}>Read V3 release data</a></details>
          {reviewed && <><button type="button" onClick={() => setShowJson(v => !v)} aria-expanded={showJson} className="text-left text-xs text-mut">{showJson ? "Hide" : "View"} V3 draft JSON</button>{showJson && <textarea aria-label="Reviewed V3 draft JSON" className="input h-52 !text-xs font-mono" readOnly value={reviewed} />}</>}
          <ArcV3DraftImport onImport={importDraft} />
          {reviewed && <ArcV3IntentReview key={reviewed} input={input} />}
          <ArcV3LaunchAction input={input} reviewed={reviewed} />
        </section>
      </aside>
    </form>
  </div>;
}
function Heading({ id, number, children }: { id: string; number: string; children: ReactNode }) { return <div className={styles.sectionHeading}><span>{number}</span><h2 id={id}>{children}</h2></div>; }
function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) { return <div className="min-w-0"><label htmlFor={id} className="label">{label}</label>{children}{hint && <p className="mt-2 text-xs leading-relaxed text-mut">{hint}</p>}</div>; }
function Fact({ label, value }: { label: string; value: string }) { return <div><dt>{label}</dt><dd>{value}</dd></div>; }
