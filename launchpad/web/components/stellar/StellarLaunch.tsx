"use client";
// Launch a token on the UniPad Stellar pad: metadata (checked against the contract's own rules
// before any wallet opens), the starting virtual liquidity (whole XLM, at least the pad's floor,
// read live from the chain) and an optional opening buy in the same transaction. The transaction
// is simulated first: the review shows the new token's address and the network fee before the
// wallet is asked to sign. Loaded dynamically (ssr:false).
import { siteAsset } from "@/lib/basePath";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { STELLAR_LIVE, stellarExplorerUrl, type StellarConfig } from "@/lib/chains";
import {
  ONE, formatUnits, freshCurve, mcapXlm, parseUnits, quoteBuy, raiseFor, supplies, withSlippage,
} from "@/lib/stellar/curve";
import { metaProblem, type LaunchMeta } from "@/lib/stellar/validate";
import {
  createArgs, createBundleArgs, createFeeTerms, explain, prepareInvoke, randomSalt, readConfig, readImmutables, submitSigned, type PreparedStellarTx,
} from "@/lib/stellar/pad";
import { StellarFeeNote } from "./StellarFees";
import { initialProgress, planBundle, describePlan, type BundlePlan, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { BundleWallets } from "@/components/bundle/BundleWallets";
import { bundleProblem, launchBundleQuotes, recipientProblem, stellarBundleCapacity } from "@/lib/stellar/bundle";
import { filledLegs, filledSummary, isStellarRecipient, payStellarBundleFee, runStellarChunks, stellarBurner, useStellarProjection } from "./StellarBundle";
import { APP_SWAP_FEE_LABEL } from "@/lib/appFee";
import { atomicBuysAppFee, bundleLegsAppFee, stellarAtomicAppFeeBps } from "@/lib/stellar/appFee";
import type { StlConfig, StlImmutables } from "@/lib/stellar/codec";
import { rpcFor } from "@/lib/stellar/rpc";
import { useStellarWallet, walletSign } from "@/lib/stellar/wallet";
import { useNativeUsd, usd, liveUsd, UsdNativeField } from "@/components/dev/devUi";
import { NativePairing } from "@/components/PairingPicker";
import { StellarAccountBar, StellarConnectList, StlSpinner, shortStl, useStellarAccount } from "./StellarWallet";
import { ChainLogo } from "@/components/ChainLogo";

const SLIPPAGE = [50, 100, 200, 500];
const xlm = (v: bigint, d = 2) => formatUnits(v, 7, d);

export function StellarLaunch({ cfg: fixed, onLaunched }: { cfg?: StellarConfig; onLaunched?: (token: string, chainKey: string) => void }) {
  const [key, setKey] = useState(fixed?.key ?? STELLAR_LIVE[0]?.key ?? "");
  const cfg = fixed ?? STELLAR_LIVE.find((c) => c.key === key);
  if (!cfg) return <div className="glass p-4 text-sm text-mut">The UniPad Stellar pad is not live on any network yet.</div>;
  return (
    <div className="space-y-3">
      {!fixed && STELLAR_LIVE.length > 1 && (
        <div className="flex gap-2" role="tablist" aria-label="Stellar network">
          {STELLAR_LIVE.map((c) => (
            <button key={c.key} type="button" role="tab" aria-selected={c.key === key} onClick={() => setKey(c.key)}
              className={clsx("inline-flex items-center gap-1.5 rounded-full border py-1 pl-1.5 pr-3 text-sm", c.key === key ? "border-acc text-acc" : "border-line text-mut hover:text-fg")}><ChainLogo bare chainKey={c.key} label={c.label} size={16} />{c.label}</button>
          ))}
        </div>
      )}
      <LaunchForm key={cfg.key} cfg={cfg} onLaunched={onLaunched} />
    </div>
  );
}

interface Review {
  prepared: PreparedStellarTx; at: number; token: string; devQuote: bigint; total: bigint;
  /** Atomic-app-fee pads: the app fee rate passed and what the launch transaction pays of it. */
  appFeeBps: number | null; launchAppFee: bigint;
  /** Bundle: the plan, the wallets it was built from, each launch leg's quote, the follow-up XLM. */
  bundle?: { plan: BundlePlan; wallets: BundleWallet[]; launchQuotes: bigint[]; followUpXlm: bigint };
}

function LaunchForm({ cfg, onLaunched }: { cfg: StellarConfig; onLaunched?: (token: string, chainKey: string) => void }) {
  const rpc = rpcFor(cfg);
  const w = useStellarWallet(cfg);
  const [tick, setTick] = useState(0);
  const acct = useStellarAccount(cfg, w.address, tick);
  const xlmPrice = useNativeUsd("XLM");
  const px = liveUsd(xlmPrice); // 0 unless a LIVE price answered (never the fixed anchor)

  // Live pad settings: create fee, default curve, floor, trade fee, paused.
  const [pad, setPad] = useState<{ config?: StlConfig; imm?: StlImmutables; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    Promise.all([readConfig(rpc, cfg), readImmutables(rpc, cfg)]).then(
      ([config, imm]) => { if (live) setPad({ config, imm }); },
      (e) => { if (live) setPad({ error: explain(e, cfg, "view") }); },
    );
    return () => { live = false; };
  }, [rpc, cfg, tick]);
  const config = pad?.config;
  // Atomic-app-fee pads: the app fee rides in the launch call itself (opening buy + launch legs) and
  // in each follow-up; earlier pads: the bundled legs pay it in one transfer afterwards.
  const appBps = config ? stellarAtomicAppFeeBps(config) : null;
  const cap = stellarBundleCapacity(!!config?.atomicAppFee);
  const floorXlm = pad?.imm ? pad.imm.minVirtualXlm / ONE : null;
  const defaultXlm = config ? config.defaultVirtualXlm / ONE : null;

  const [meta, setMeta] = useState<LaunchMeta>({ name: "", symbol: "", icon: "", description: "", website: "" });
  const set = (k: keyof LaunchMeta, v: string) => { setMeta((m) => ({ ...m, [k]: v })); setReview(null); };
  const [vText, setVText] = useState("");
  useEffect(() => { if (defaultXlm !== null && vText === "") setVText(defaultXlm.toString()); }, [defaultXlm, vText]);
  const [devText, setDevText] = useState("");
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [done, setDone] = useState<{ token: string; hash: string; devTokens: bigint; devQuote: bigint; bundle?: string } | null>(null);
  // Bundle buy: up to 200 wallets, the first AT_LAUNCH inside the launch transaction.
  const [bundleOn, setBundleOn] = useState(false);
  const [bWallets, setBWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const onBundleChange = useCallback((ws: BundleWallet[]) => { setBWallets(ws); setReview(null); }, []);
  const bundle = bundleOn ? bWallets : [];

  const vWhole = /^\d{1,9}$/.test(vText.trim()) ? BigInt(vText.trim()) : null;
  const virtual = vWhole !== null ? vWhole * ONE : null;
  const dev = devText.trim() === "" ? 0n : parseUnits(devText);
  const metaErr = metaProblem(meta);
  const curveErr = virtual === null ? "Starting virtual liquidity: a whole number of XLM."
    : floorXlm !== null && vWhole! < floorXlm ? `Starting virtual liquidity must be at least ${floorXlm.toLocaleString("en-US")} XLM.`
      : vWhole! > 5_000_000n ? "Starting virtual liquidity is at most 5,000,000 XLM." : "";
  const devErr = dev === null ? "Opening buy: an XLM amount like 5 or 0.5." : "";

  const preview = useMemo(() => {
    if (!virtual || !config) return null;
    // the platform's supply cut comes out of the total first; the curve trades the scaled rest
    const sup = supplies(config.supplyCutBps);
    const raise = raiseFor(virtual, config.supplyCutBps);
    const devQ = dev && dev > 0n ? quoteBuy(freshCurve(virtual, config.feeBps, config.supplyCutBps), dev, BigInt(appBps ?? 0)) : null;
    return {
      openMcap: mcapXlm(virtual, sup.virtualToken),
      raise,
      gradMcap: mcapXlm(virtual + raise, sup.finalVt),
      devQ,
    };
  }, [virtual, config, dev, appBps]);

  const bundleQuote = useCallback(
    (amounts: bigint[]) => (virtual && config && dev !== null ? launchBundleQuotes(virtual, config.feeBps, dev, amounts, BigInt(appBps ?? 0), config.supplyCutBps) : null),
    [virtual, config, dev, appBps],
  );
  const projection = useStellarProjection(bundle, bundleQuote, cfg.padId);
  const bundleErr = !bundleOn ? "" : bWallets.length === 0 ? "Bundle: add wallets and amounts, or turn the bundle off."
    : projection?.error ?? (bWallets.some((x) => x.secret) && !keysSaved ? "Bundle: download and save the burner keys first." : "");

  const problem = !config ? "" : config.paused ? "New launches are paused on this pad right now." : metaErr || curveErr || devErr
    || (preview?.devQ?.graduates ? "That opening buy would buy the whole curve. Buy less." : "") || bundleErr;

  async function prepare() {
    if (!config || !virtual || dev === null || problem) return;
    setBusy("Simulating the launch…");
    setError("");
    setReview(null);
    try {
      const signer = w.capture();
      // The bounds are the terms on screen; if the pad moved since, show the new ones first.
      const shown = config;
      const live = await readConfig(rpc, cfg);
      if (live.createFee !== shown.createFee || live.feeBps !== shown.feeBps || live.creatorShareBps !== shown.creatorShareBps || live.platformFeeBps !== shown.platformFeeBps || live.creatorFeeBps !== shown.creatorFeeBps || live.graduationFee !== shown.graduationFee || live.paused !== shown.paused
        || live.platformShareBps !== shown.platformShareBps || live.atomicAppFee !== shown.atomicAppFee || live.supplyCutBps !== shown.supplyCutBps) {
        setPad((p) => ({ ...p, config: live }));
        throw new Error("The pad's launch terms just changed. Review the new terms below and try again.");
      }
      const app = stellarAtomicAppFeeBps(shown);
      const devQ = dev > 0n ? quoteBuy(freshCurve(virtual, shown.feeBps, shown.supplyCutBps), dev, BigInt(app ?? 0)) : null;
      const minDev = devQ ? withSlippage(devQ.tokensOut, slip) : 0n;
      const args = {
        creator: signer.address, ...meta, virtualXlm: virtual, devBuy: dev, minDevTokens: minDev,
        maxCreateFee: shown.createFee, ...createFeeTerms(shown), maxGraduationFee: shown.graduationFee,
        salt: randomSalt(), appFeeBps: app,
      };
      let bundleReview: Review["bundle"];
      let prepared: PreparedStellarTx;
      if (bundle.length) {
        const plan = planBundle(bundle.length, stellarBundleCapacity(shown.atomicAppFee));
        const legs = plan.launch.map((i) => bundle[i]);
        // Nothing can trade before the launch transaction: each launch leg's minimum is its exact quote.
        const q = launchBundleQuotes(virtual, shown.feeBps, dev, legs.map((x) => x.amount), BigInt(app ?? 0), shown.supplyCutBps);
        const bad = legs.map((x) => recipientProblem(x.address, cfg.padId)).find((x) => x) ?? bundleProblem(q, legs.length);
        if (bad) throw new Error(bad);
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "create_bundle", createBundleArgs(args, {
          recipients: legs.map((x) => x.address), xlmIn: legs.map((x) => x.amount), minTokensOut: q.tokens,
        }));
        const followUpXlm = plan.chunks.flat().reduce((sum, i) => sum + bundle[i].amount, 0n);
        bundleReview = { plan, wallets: bundle, launchQuotes: q.tokens, followUpXlm };
      } else {
        prepared = await prepareInvoke(rpc, cfg, signer.address, cfg.padId, "create", createArgs(args));
      }
      const [, token] = prepared.simulated as [number, string, bigint];
      const launchLegs = bundleReview ? bundleReview.plan.launch.map((i) => bundle[i].amount) : [];
      const launchLegsXlm = launchLegs.reduce((sum, x) => sum + x, 0n);
      // atomic: the app fee is inside the opening buy and each leg's offer (taken out of it, in this tx)
      const launchAppFee = app === null ? 0n : atomicBuysAppFee([dev, ...launchLegs], app);
      const total = shown.createFee + dev + launchLegsXlm + prepared.fee;
      setReview({ prepared, at: Date.now(), token, devQuote: devQ?.tokensOut ?? 0n, total, bundle: bundleReview, appFeeBps: app, launchAppFee });
    } catch (e) {
      setError(explain(e, cfg, "create"));
    } finally {
      setBusy(null);
    }
  }

  async function sign() {
    if (!review) return;
    if (Date.now() - review.at > 90_000) { setReview(null); setError("The review expired. Review the launch again."); return; }
    setBusy("Confirm in your wallet…");
    setError("");
    try {
      const signer = w.capture();
      const signed = await walletSign(signer, cfg, review.prepared);
      setBusy("Launching…");
      const ex = await submitSigned(rpcFor(cfg), cfg, signed, review.prepared.hash);
      const rv = ex.returnValue as [number, string, bigint] | undefined;
      const token = rv?.[1] ?? review.token;
      setDone({ token, hash: ex.hash, devTokens: BigInt(rv?.[2] ?? 0n), devQuote: review.devQuote });
      setReview(null);
      setTick((t) => t + 1);
      const b = review.bundle;
      if (b) {
        // The launch legs landed with the launch; the rest go out one follow-up at a time.
        const quoted = new Map<number, bigint>(b.plan.launch.map((i, k) => [i, b.launchQuotes[k]]));
        const legTrades = ex.padEvents.filter((e) => e.kind === "trade" && e.token === token && e.isBuy).slice(review.devQuote > 0n ? 1 : 0);
        let rows = initialProgress(b.plan, true);
        if (rows.length && b.plan.launch.length) {
          rows[0] = { ...rows[0], tx: ex.hash, received: legTrades.length === b.plan.launch.length ? legTrades.map((e) => (e.kind === "trade" ? e.tokens : 0n)) : undefined };
        }
        setProgress(rows);
        if (b.plan.chunks.length) {
          setBusy("Follow-ups: confirm each in your wallet…");
          const res = await runStellarChunks({ cfg, signer, token, wallets: b.wallets, progress: rows, slipBps: slip, onUpdate: setProgress, quoted, appFeeBps: review.appFeeBps });
          rows = res.progress;
        }
        // Earlier pads: the bundled wallets (launch legs and follow-ups that went through) pay the app
        // fee now. Atomic-app-fee pads already took it inside each transaction.
        const feeErr = review.appFeeBps !== null ? "" : await payStellarBundleFee(cfg, signer, token, filledLegs(rows, b.wallets), setBusy);
        const summary = `${filledSummary(rows, quoted)}${feeErr ? ` ${feeErr}` : ""}`;
        setDone((d) => (d ? { ...d, bundle: summary } : d));
        setTick((t) => t + 1);
        if (feeErr || rows.some((r) => r.status !== "done")) return; // stay here: the creator sees which wallets were not filled
      }
      if (onLaunched) setTimeout(() => onLaunched(token, cfg.key), 2500);
    } catch (e) {
      setError(explain(e, cfg, "create"));
    } finally {
      setBusy(null);
    }
  }

  const spendable = acct?.account?.spendable ?? null;
  const short = review && spendable !== null && review.total > spendable;

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <section className="glass space-y-3 p-4" aria-labelledby="stl-meta">
        <h2 id="stl-meta" className="font-medium">Token</h2>
        <label className="block text-sm"><span className="text-mut">Name</span>
          <input className="input mt-1" maxLength={32} value={meta.name} onChange={(e) => set("name", e.target.value)} placeholder="Stellar Cat" name="stl-name" />
        </label>
        <label className="block text-sm"><span className="text-mut">Ticker</span>
          <input className="input mt-1 uppercase" maxLength={10} value={meta.symbol} onChange={(e) => set("symbol", e.target.value.trim())} placeholder="SCAT" name="stl-symbol" />
        </label>
        <label className="block text-sm"><span className="text-mut">Image link (https://, ipfs:// or ar://)</span>
          <input className="input mt-1" maxLength={256} value={meta.icon} onChange={(e) => set("icon", e.target.value.trim())} placeholder="https://…/logo.png" name="stl-icon" />
        </label>
        {/^https:\/\//.test(meta.icon) && !metaErr.startsWith("Image") && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={siteAsset(meta.icon)} alt="" className="h-14 w-14 rounded-xl object-cover" onError={(e) => (e.currentTarget.style.display = "none")} />
        )}
        <label className="block text-sm"><span className="text-mut">Description (optional)</span>
          <textarea className="input mt-1 h-20" maxLength={500} value={meta.description} onChange={(e) => set("description", e.target.value)} name="stl-description" />
        </label>
        <label className="block text-sm"><span className="text-mut">Website (optional)</span>
          <input className="input mt-1" maxLength={256} value={meta.website} onChange={(e) => set("website", e.target.value.trim())} placeholder="https://…" name="stl-website" />
        </label>
        <p className="text-[11px] text-mut">Plain ASCII only: look-alike and invisible characters are refused by the contract itself, so nobody can launch a fake &quot;USDC&quot;.</p>
      </section>

      <div className="space-y-4">
        <section className="glass space-y-3 p-4" aria-labelledby="stl-curve">
          <h2 id="stl-curve" className="font-medium">Starting liquidity and opening buy</h2>
          {!pad ? <p className="text-sm text-mut">Reading the pad&apos;s settings from {cfg.label}…</p> : pad.error ? <p className="text-sm text-warn">Couldn&apos;t read the pad&apos;s settings ({pad.error}).</p> : null}
          <UsdNativeField label="Starting virtual liquidity" symbol="XLM" nativeText={vText} px={px} priceKnown={xlmPrice !== null} decimals={0}
            setNativeText={(v) => { setVText(v.split(".")[0].replace(/[^\d]/g, "")); setReview(null); }}
            invalid={!!curveErr}
            hint={`${floorXlm !== null ? `At least ${px > 0 ? `${usd(Number(floorXlm) * px)} (${floorXlm.toLocaleString("en-US")} XLM)` : `${floorXlm.toLocaleString("en-US")} XLM`}` : "Floor: reading…"}${defaultXlm !== null ? ` · default ${defaultXlm.toLocaleString("en-US")} XLM` : ""}. Virtual: no XLM leaves your wallet for it. Less moves the price more per buy.`} />
          {preview && (
            <dl className="grid grid-cols-3 gap-2 text-xs">
              <div><dt className="text-mut">Opening market cap</dt><dd className="num">{px > 0 ? usd(preview.openMcap * px) : "USD price unavailable"}<span className="block text-mut">{Math.round(preview.openMcap).toLocaleString("en-US")} XLM</span></dd></div>
              <div><dt className="text-mut">Raise to graduate</dt><dd className="num">{px > 0 ? usd((Number(preview.raise) / 1e7) * px) : "USD price unavailable"}<span className="block text-mut">{xlm(preview.raise, 0)} XLM</span></dd></div>
              <div><dt className="text-mut">Market cap at graduation</dt><dd className="num">{px > 0 ? usd(preview.gradMcap * px) : "USD price unavailable"}<span className="block text-mut">{Math.round(preview.gradMcap).toLocaleString("en-US")} XLM</span></dd></div>
            </dl>
          )}
          <label className="block text-sm"><span className="text-mut">Opening buy (XLM, optional, in the launch transaction)</span>
            <input className="input mt-1" inputMode="decimal" value={devText} onChange={(e) => { setDevText(e.target.value.trim()); setReview(null); }} placeholder="0" name="stl-devbuy" aria-invalid={!!devErr} />
          </label>
          {preview?.devQ && (
            <p className="text-xs text-mut" data-testid="stl-dev-quote">You receive {formatUnits(preview.devQ.tokensOut, 7, 2)} tokens (fee {xlm(preview.devQ.fee, 4)} XLM{preview.devQ.appFee ? `, app fee ${xlm(preview.devQ.appFee, 4)} XLM` : ""}). Nobody can buy before you: it runs in the launch itself.</p>
          )}
          <div className="flex items-center gap-1 text-[11px] text-mut">
            <span className="mr-1">Slippage</span>
            {SLIPPAGE.map((b) => (
              <button key={b} type="button" onClick={() => { setSlip(b); setReview(null); }} aria-pressed={slip === b} className={clsx("rounded-md border px-1.5 py-0.5", slip === b ? "border-acc/50 bg-acc/10 text-acc" : "border-white/10 hover:text-fg")}>{b / 100}%</button>
            ))}
          </div>
          <div className="space-y-2 rounded-lg border border-white/[0.06] p-2.5">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={bundleOn} disabled={!!busy} onChange={(e) => { setBundleOn(e.target.checked); setReview(null); setProgress(null); }} className="accent-acc" name="stl-bundle" />
              <span>Bundle buy into up to 200 wallets</span>
            </label>
            {bundleOn && (
              <>
                <BundleWallets chainLabel={cfg.label} native="XLM" decimals={7} isAddress={isStellarRecipient} addressHint="G… or C…" caseSensitive
                  generate={stellarBurner} secretLabel="secret key (S…)" capacity={cap} onChange={onBundleChange}
                  projection={projection} progress={progress} keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={!!busy} fileStem="stellar" />
                <p className="text-[11px] text-mut">
                  Up to {cap.atLaunch} wallets buy inside the launch transaction itself (after your opening buy, nobody can come between); each later group of up to {cap.perChunk} is its own transaction, re-quoted right before you sign it. Wallets need no XLM to hold the token. This pad has no max-buy or anti-snipe limit, so every wallet buys at the curve price in order.
                </p>
              </>
            )}
          </div>
          {config && (
            <>
              <p className="text-xs text-mut">Create fee {xlm(config.createFee, 2)} XLM · curve trade fee {Number(config.feeBps) / 100}% ({Number(config.platformFeeBps) / 100}% platform + {Number(config.creatorFeeBps) / 100}% to you) · graduation fee {xlm(config.graduationFee, 2)} XLM. The curve graduates into Soroswap with the LP locked in the pad forever.</p>
              <StellarFeeNote terms={config} appFeeBps={appBps} shareBps={config.atomicAppFee ? config.platformShareBps : null} supplyCutBps={config.supplyCutBps} className="rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-xs" />
            </>
          )}
        </section>

        <NativePairing chain={cfg.key} chainLabel="Stellar" symbol="XLM" />

        <section className="glass space-y-3 p-4" aria-labelledby="stl-go">
          <h2 id="stl-go" className="label">Launch on {cfg.label}</h2>
          {!w.address ? <StellarConnectList w={w} title="Connect a Stellar wallet to launch" onError={setError} /> : <StellarAccountBar cfg={cfg} w={w} acct={acct} />}
          {problem && (meta.name || meta.symbol || meta.icon) && <p className="rounded border border-warn/40 p-2 text-xs text-warn" role="alert">{problem}</p>}
          {review && (
            <div className="space-y-1 rounded-lg border border-white/[0.06] bg-black/20 p-2.5 text-[11px]" data-testid="stl-review">
              <div className="flex justify-between"><span className="text-mut">Token address</span><span className="font-mono">{shortStl(review.token)}</span></div>
              <div className="flex justify-between"><span className="text-mut">Create fee</span><span className="num">{xlm(config?.createFee ?? 0n, 4)} XLM</span></div>
              {dev ? <div className="flex justify-between"><span className="text-mut">Opening buy</span><span className="num">{xlm(dev, 4)} XLM</span></div> : null}
              {review.bundle && (
                <>
                  <div className="flex justify-between"><span className="text-mut">Bundle, in the launch ({review.bundle.plan.launch.length} wallets)</span><span className="num">{xlm(review.bundle.plan.launch.reduce((sum, i) => sum + review.bundle!.wallets[i].amount, 0n), 4)} XLM</span></div>
                  {review.bundle.plan.chunks.length > 0 && (
                    <div className="flex justify-between"><span className="text-mut">Then {review.bundle.plan.chunks.length} follow-up transaction{review.bundle.plan.chunks.length === 1 ? "" : "s"} (signed one by one)</span><span className="num">{xlm(review.bundle.followUpXlm, 4)} XLM + fees</span></div>
                  )}
                  {review.appFeeBps === null ? (
                    <>
                      <div className="flex justify-between"><span className="text-mut">App fee {APP_SWAP_FEE_LABEL} on the bundled wallets (one transfer after the bundle)</span><span className="num" data-testid="stl-bundle-app-fee">{xlm(bundleLegsAppFee(review.bundle.wallets.map((x) => x.amount), review.bundle.wallets.map((x) => x.address), w.address ?? "").fee, 6)} XLM</span></div>
                      <p className="text-mut">{describePlan(review.bundle.plan)}. Your own opening buy pays no app fee; the curve&apos;s pad fee is inside every buy, separately.</p>
                    </>
                  ) : (
                    <p className="text-mut">{describePlan(review.bundle.plan)}. Every wallet&apos;s amount includes the {APP_SWAP_FEE_LABEL} app fee, taken inside its own transaction; the curve&apos;s pad fee is inside every buy, separately.</p>
                  )}
                </>
              )}
              {review.appFeeBps !== null && review.launchAppFee > 0n && (
                <div className="flex justify-between"><span className="text-mut">App fee {APP_SWAP_FEE_LABEL} (inside the amounts above, taken in this transaction)</span><span className="num" data-testid="stl-launch-app-fee">{xlm(review.launchAppFee, 6)} XLM</span></div>
              )}
              <div className="flex justify-between"><span className="text-mut">Network fee (at most, from the simulation)</span><span className="num" data-testid="stl-netfee">{xlm(review.prepared.fee, 4)} XLM</span></div>
              <div className="flex justify-between font-medium"><span>Total at most</span><span className="num">{xlm(review.total, 4)} XLM</span></div>
              {short && <p className="text-warn">Not enough XLM: this account can spend {xlm(spendable!, 4)} XLM.</p>}
            </div>
          )}
          {!review ? (
            <button type="button" className="btn btn-primary flex w-full items-center justify-center gap-2" onClick={prepare}
              disabled={!w.address || !!busy || !!problem || !config || !!w.networkMismatch || acct?.account === null}>
              {busy && <StlSpinner />}{busy ?? "Review launch"}
            </button>
          ) : (
            <div className="flex gap-2">
              <button type="button" className="btn flex-1" disabled={!!busy} onClick={() => setReview(null)}>Edit</button>
              <button type="button" className="btn btn-primary flex flex-[2] items-center justify-center gap-2" onClick={sign} disabled={!!busy || !!short || !!w.networkMismatch}>
                {busy && <StlSpinner />}{busy ?? "Sign and launch"}
              </button>
            </div>
          )}
          {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
          {done && (
            <div className="rounded border border-up/30 bg-up/5 p-2 text-[11px] text-up" role="status" data-testid="stl-launched">
              Launched <span className="font-mono">{shortStl(done.token)}</span>.
              {done.devTokens > 0n && <> Opening buy: {formatUnits(done.devTokens, 7, 2)} tokens{done.devTokens === done.devQuote ? " (exactly the quote)" : ` (quote ${formatUnits(done.devQuote, 7, 2)})`}.</>}{" "}
              {done.bundle && <>Bundle: {done.bundle}{" "}</>}
              <a className="underline" href={stellarExplorerUrl(cfg, "tx", done.hash)} target="_blank" rel="noreferrer" data-testid="stl-launch-tx" data-hash={done.hash}>View tx ↗</a>{" "}
              <Link className="underline" href={`/token/${done.token}?chain=${cfg.key}`}>Open the market →</Link>
            </div>
          )}
          <p className="text-center text-[10px] text-mut">Simulated before your wallet opens. The token address is fixed by your account and a random salt.</p>
        </section>
      </div>
    </div>
  );
}
