"use client";

import { useMemo, useState, type FormEvent, type ReactNode } from "react";
import Link from "next/link";
import { ChainLogo } from "@/components/ChainLogo";
import { ArcVenueNav } from "@/components/arc/ArcVenueNav";
import { ArrowRight, Check, Lock } from "@/components/icons";
import { prepareArcCandidateDraft } from "@/lib/arcCandidatePreparation";
import { loadArcCandidateDraft, serializeArcCandidateDraft } from "@/lib/arcCandidateDraftStorage";
import styles from "@/app/(site)/create/create.module.css";

type Input = Parameters<typeof prepareArcCandidateDraft>[0];
const STORAGE_KEY = "0xvault.arc-candidate-draft.v1";
const INITIAL: Input = {
  name: "", symbol: "", initialFdvUsdc: "3000", milestoneFdvUsdc: "69000", openingUsdc: "40",
  buyTaxPercent: "0", sellTaxPercent: "0", tokenIsCurrency0: true,
  description: "", website: "", imageUrl: "",
};

function bytes(value: string) { return new TextEncoder().encode(value).length; }
function fdvLabel(value: string) {
  const [whole, fraction = ""] = value.split(".");
  const kept = fraction.slice(0, 2).padEnd(2, "0");
  if (whole === "0" && kept === "00") return "< 0.01 USDC";
  return `≈ ${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${kept} USDC`;
}

export function ArcLaunchStudio() {
  const [input, setInput] = useState<Input>({ ...INITIAL });
  const [reviewed, setReviewed] = useState<string | null>(null);
  const [showErrors, setShowErrors] = useState(false);
  const [notice, setNotice] = useState("");
  const [showJson, setShowJson] = useState(false);
  const validation = useMemo(() => {
    try { return { prepared: prepareArcCandidateDraft(input), error: "", field: "" }; }
    catch (error) {
      return { prepared: null, error: error instanceof Error ? error.message : "Check the draft fields.",
        field: error && typeof error === "object" && "field" in error ? String(error.field) : "" };
    }
  }, [input]);
  const prepared = validation.prepared;

  function change<K extends keyof Input>(key: K, value: Input[K]) {
    setInput((current) => ({ ...current, [key]: value }));
    setReviewed(null);
    setNotice("");
  }

  function review(event: FormEvent) {
    event.preventDefault();
    setShowErrors(true);
    setNotice("");
    if (!prepared) { setReviewed(null); return; }
    setReviewed(serializeArcCandidateDraft(input));
    setNotice("Draft reviewed. Nothing was signed, uploaded or deployed.");
  }

  function save() {
    if (!prepared || !reviewed) return;
    try { localStorage.setItem(STORAGE_KEY, reviewed); setNotice("Draft saved on this device only."); }
    catch { setNotice("Device storage is unavailable. You can still download the draft."); }
  }

  function restore() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) { setNotice("No Arc draft is saved on this device."); return; }
      const restored = loadArcCandidateDraft(raw);
      setInput(restored.input); setReviewed(null); setShowErrors(false);
      setNotice("Saved fields loaded. Review them again before exporting.");
    } catch { setNotice("The saved draft is invalid or unreadable. Your current fields were kept."); }
  }

  function download() {
    if (!reviewed) return;
    const url = URL.createObjectURL(new Blob([reviewed], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = "arc-candidate-draft.json"; anchor.hidden = true;
    document.body.appendChild(anchor);
    anchor.click(); anchor.remove();
    // Let the browser consume the object URL before releasing it. A click is not
    // proof the browser saved the file; the inline JSON remains a copyable fallback.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
    setShowJson(true);
    setNotice("Download requested. If your browser blocks it, copy the JSON below. This is not a launch transaction.");
  }

  const invalid = (field: string) => showErrors && validation.field === field;
  return (
    <div className={styles.studio}>
      <header className={styles.header}>
        <div><p className={styles.eyebrow}>Arc / Launch studio</p><h1>Make it yours.</h1><p className="mt-2 text-sm text-mut">Prepare the token. Review every number.</p></div>
        <div className={styles.network}><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={24} /> Arc · V4 <span /><span className="!h-auto !w-auto !bg-transparent text-xs text-warn">Draft only</span></div>
      </header>
      <ArcVenueNav active="v4" />
      <nav aria-label="Arc workspace" className={styles.sectionNav}>
        <Link href="/arc/launch" aria-current="page">Prepare</Link>
        <Link href="/arc/markets">Markets & claims</Link>
        <Link href="/arc" className={styles.reviewLink}>Release status <ArrowRight size={14} /></Link>
      </nav>
      <form onSubmit={review} noValidate className={styles.layout}>
        <div className={styles.formColumn}>
          <section className={styles.panel} aria-labelledby="arc-identity-heading">
            <Heading id="arc-identity-heading" number="01">Token details</Heading>
            <div className="grid gap-5 sm:grid-cols-[1.6fr_1fr]">
              <Field label="Token name" id="arc-name" error={invalid("name")} hint={`${bytes(input.name)} / 64 bytes`}>
                <input id="arc-name" className="input" value={input.name} onChange={(e) => change("name", e.target.value)} placeholder="Your token name" autoComplete="off" maxLength={64} aria-invalid={invalid("name")} />
              </Field>
              <Field label="Symbol" id="arc-symbol" error={invalid("symbol")} hint={`${bytes(input.symbol)} / 12 bytes`}>
                <input id="arc-symbol" className="input" value={input.symbol} onChange={(e) => change("symbol", e.target.value)} placeholder="TICKER" autoComplete="off" maxLength={12} spellCheck={false} aria-invalid={invalid("symbol")} />
              </Field>
            </div>
            <details className="mt-6 border-t border-white/[0.08] pt-4">
              <summary className="cursor-pointer text-sm text-mut">Description & links <span className="text-xs">· optional</span></summary>
              <div className="mt-5 space-y-5">
                <Field label="Description" id="arc-description"><textarea id="arc-description" className="input min-h-24" value={input.description ?? ""} onChange={(e) => change("description", e.target.value)} maxLength={280} placeholder="A short introduction." /></Field>
                <Field label="Website" id="arc-website"><input id="arc-website" className="input" value={input.website ?? ""} onChange={(e) => change("website", e.target.value)} type="url" placeholder="https://" autoComplete="off" /></Field>
                <Field label="Image URL" id="arc-image"><input id="arc-image" className="input" value={input.imageUrl ?? ""} onChange={(e) => change("imageUrl", e.target.value)} type="url" placeholder="https://" autoComplete="off" /></Field>
                <p className="text-xs leading-relaxed text-mut">Links are draft metadata only. Images are not fetched and nothing is uploaded.</p>
              </div>
            </details>
          </section>

          <section className={styles.panel} aria-labelledby="arc-market-heading">
            <Heading id="arc-market-heading" number="02">Market setup</Heading>
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="Initial FDV" id="arc-fdv" hint="USDC · requested" error={invalid("initialFdvUsdc")}><input id="arc-fdv" className="input" inputMode="decimal" value={input.initialFdvUsdc} onChange={(e) => change("initialFdvUsdc", e.target.value)} aria-invalid={invalid("initialFdvUsdc")} /></Field>
              <Field label="Milestone FDV" id="arc-milestone" hint="USDC · requested" error={invalid("milestoneFdvUsdc")}><input id="arc-milestone" className="input" inputMode="decimal" value={input.milestoneFdvUsdc} onChange={(e) => change("milestoneFdvUsdc", e.target.value)} aria-invalid={invalid("milestoneFdvUsdc")} /></Field>
            </div>
            <p className="mt-4 text-xs leading-relaxed text-mut">FDV is the implied value of the initial 1B supply, not money raised. The milestone does not withdraw or migrate liquidity.</p>
            <div className="mt-5"><Field label="Opening buy" id="arc-opening" hint="USDC · optional, use 0 for none" error={invalid("openingUsdc")}><input id="arc-opening" className="input" inputMode="decimal" value={input.openingUsdc} onChange={(e) => change("openingUsdc", e.target.value)} aria-invalid={invalid("openingUsdc")} /></Field></div>
            <details className="mt-5 border-t border-white/[0.08] pt-4">
              <summary className="cursor-pointer text-sm text-mut">Address ordering preview</summary>
              <div className="mt-4"><label htmlFor="arc-ordering" className="label">Currency order</label><select id="arc-ordering" className="input" value={input.tokenIsCurrency0 ? "0" : "1"} onChange={(e) => change("tokenIsCurrency0", e.target.value === "0")}><option value="0">Token is currency 0</option><option value="1">Token is currency 1</option></select></div>
              <p className="mt-3 text-xs leading-relaxed text-mut">Preview both orderings. The final token address must determine the actual order; this selection is not a verified deployment parameter.</p>
            </details>
          </section>

          <section className={styles.panel} aria-labelledby="arc-fee-heading">
            <Heading id="arc-fee-heading" number="03">Trading fees</Heading>
            <div className="grid gap-5 sm:grid-cols-2">
              <Field label="Buy tax" id="arc-buy-tax" hint="0-10% · immutable" error={invalid("buyTaxPercent")}><input id="arc-buy-tax" className="input" inputMode="decimal" value={input.buyTaxPercent} onChange={(e) => change("buyTaxPercent", e.target.value)} aria-invalid={invalid("buyTaxPercent")} /></Field>
              <Field label="Sell tax" id="arc-sell-tax" hint="0-10% · immutable" error={invalid("sellTaxPercent")}><input id="arc-sell-tax" className="input" inputMode="decimal" value={input.sellTaxPercent} onChange={(e) => change("sellTaxPercent", e.target.value)} aria-invalid={invalid("sellTaxPercent")} /></Field>
            </div>
            <div className="mt-5 flex items-center justify-between rounded-xl border border-white/[0.08] px-4 py-3 text-sm"><span className="text-mut">Separate pool fee</span><span>1%</span></div>
            <p className="mt-3 text-xs leading-relaxed text-mut">No wallet-transfer tax. Creator/platform allocation needs an approved deployment policy.</p>
          </section>
        </div>

        <aside className={styles.review} aria-label="Arc draft review">
          <section className={`${styles.panel} ${styles.tokenPreview}`}>
            <div className={styles.previewHeader}><h2>Launch preview</h2><span>Unpublished</span></div>
            <div className={styles.tokenIdentity}><div aria-hidden="true" className="grid h-14 w-14 shrink-0 place-items-center rounded-2xl border border-white/10 bg-white/[0.04] font-display text-xl">{input.symbol.trim().slice(0, 2) || "✦"}</div><div className="min-w-0"><p className={styles.ticker}>{input.symbol || "SYMBOL"}</p><h3>{input.name || "Your token"}</h3><span className={styles.category}>Arc · USDC · Uniswap V4</span></div></div>
            {input.description && <p className={styles.previewDescription}>{input.description}</p>}
            <dl className={styles.previewFacts}>
              <Fact label="Initial supply" value="1,000,000,000" />
              <Fact label="Aligned initial FDV" value={prepared ? fdvLabel(prepared.actualInitialFdvUsdc) : "-"} />
              <Fact label="Aligned milestone" value={prepared ? fdvLabel(prepared.actualMilestoneFdvUsdc) : "-"} />
              <Fact label="Opening buy" value={prepared ? `${input.openingUsdc} USDC` : "-"} />
              <Fact label="Buy / sell tax" value={prepared ? `${input.buyTaxPercent}% / ${input.sellTaxPercent}%` : "-"} />
              <Fact label="LP principal" value="Permanent" />
            </dl>
            {prepared && <details className="mt-4 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-xs text-mut">Exact rounding & pool parameters</summary><dl className={`${styles.previewFacts} !mt-2 !border-0 !pt-0`}><Fact label="Initial FDV adjustment" value={`${prepared.initialFdv.differenceUsdc} USDC`} /><Fact label="Milestone adjustment" value={`${prepared.milestoneFdv.differenceUsdc} USDC`} /><Fact label="Start / milestone tick" value={`${prepared.startTick} / ${prepared.milestoneTick}`} /><Fact label="Quote precision" value="6 decimals" /></dl><p className="mt-3 text-xs leading-relaxed text-mut">Initial FDV rounds down; milestone rounds up to the 200-tick grid. Tiny seed dust is burned. The exported draft includes exact rational values.</p></details>}
          </section>
          <section className={`${styles.panel} ${styles.launchReview}`}>
            <h2 className="font-medium">Review your draft</h2>
            <p className="text-xs leading-relaxed text-mut">No wallet needed. Edits invalidate the review.</p>
            {showErrors && validation.error && <p role="alert" className="rounded-lg border border-down/20 bg-down/5 p-3 text-sm text-down">{validation.error}</p>}
            <button type="submit" className={`btn-primary ${styles.launchButton}`}>{reviewed ? <><Check size={16} /> Reviewed</> : <>Review draft <ArrowRight size={16} /></>}</button>
            <div className="grid grid-cols-2 gap-2"><button type="button" onClick={save} disabled={!reviewed} className="rounded-lg border border-white/10 px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-40">Save on device</button><button type="button" onClick={download} disabled={!reviewed} className="rounded-lg border border-white/10 px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-40">Download JSON</button></div>
            <button type="button" onClick={restore} className="text-xs text-mut hover:text-white">Load saved fields</button>
            <p role="status" aria-live="polite" className="min-h-5 text-xs leading-relaxed text-mut">{notice}</p>
            <div className="flex items-start gap-2 rounded-xl border border-warn/20 bg-warn/[0.04] p-3 text-xs leading-relaxed text-mut"><Lock size={14} className="mt-0.5 shrink-0 text-warn" /><span>Draft only. No launch transaction, token address or received-token quote is created here. <Link href="/arc" className="text-white underline underline-offset-2">Release checks</Link> still apply.</span></div>
            {reviewed && <><button type="button" onClick={() => setShowJson((value) => !value)} aria-expanded={showJson} className="text-left text-xs text-mut">{showJson ? "Hide" : "View"} draft JSON</button>{showJson && <textarea aria-label="Reviewed Arc draft JSON" value={reviewed} readOnly className="input h-52 !text-xs font-mono" />}</>}
          </section>
        </aside>
      </form>
    </div>
  );
}

function Heading({ id, number, children }: { id: string; number: string; children: ReactNode }) {
  return <div className={styles.sectionHeading}><span>{number}</span><h2 id={id}>{children}</h2></div>;
}
function Field({ label, id, hint, error, children }: { label: string; id: string; hint?: string; error?: boolean; children: ReactNode }) {
  return <div className="min-w-0"><label className="label" htmlFor={id}>{label}</label>{children}{hint && <p className={`mt-2 text-xs ${error ? "text-down" : "text-mut"}`}>{hint}</p>}</div>;
}
function Fact({ label, value }: { label: string; value: string }) { return <div><dt>{label}</dt><dd>{value}</dd></div>; }
