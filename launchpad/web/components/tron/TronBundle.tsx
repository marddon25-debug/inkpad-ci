"use client";
// Tron multi-wallet bundle buys (up to 200 wallets), shared by the launch form (TronLaunch: the
// launch tx's opening legs + follow-up chunks) and the market page (TronBulkBuy: a post-launch
// bulk buy in chunks). The editor is the shared components/bundle/BundleWallets; the measured
// capacity, quotes, calls and gate live in lib/tron/bundle.ts. Every follow-up chunk is re-quoted
// against the live curve right before it is simulated and signed, with a floor per wallet the
// bundler enforces; the first chunk that fails stops the run (runBundleChunks). Every chunk pays the
// app fee in-contract (the fee router's on-chain rate where one is deployed, else the app's 0.3%
// TRON_BUNDLE_FEE_BPS; the bundler caps it at 1%), on top of the token's on-chain platform fee: the
// bundler sends it to the platform in the same transaction.
import { useEffect, useMemo, useRef, useState } from "react";
import type { TronConfig } from "@/lib/chains";
import { initialProgress, planBundle, runBundleChunks, supplyShares, withSlippage, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { isTronAddress } from "@/lib/tron/address";
import {
  BUNDLE_FEE_CAP_SUN, bundlerHasMin, chunkCall, chunkEnergy, chunkReceived, explainBundleError, quoteLegs, TRON_BUNDLE_CAPACITY,
  TRON_BUNDLE_FEE_BPS, tronBurner,
} from "@/lib/tron/bundle";
import { appFeeOf } from "@/lib/appFee";
import { appFeeLine, tronAppFeeBps } from "@/lib/tron/feeRouter";
import { effectiveTaxBps, formatUnits, TOTAL_SUPPLY, type CurveState } from "@/lib/tron/curve";
import { gridFor, type TronGrid } from "@/lib/tron/grid";
import { deadlineIn, readCurveState, readLaunch, type LaunchView } from "@/lib/tron/pad";
import { GRADUATION_ENERGY, prepareCall, signSendConfirm, type SignFn } from "@/lib/tron/tx";
import type { TronWalletState } from "@/lib/tron/wallet";
import { TronSpinner } from "./TronWallet";
import { TradeSummary } from "@/components/TradeSummary";

export const TRON_SLIPPAGE = [100, 300, 500, 1000];
const trx = (sun: bigint, frac = 4) => `${formatUnits(sun, 6, frac)} TRX`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Stable (module-level) burner generator for BundleWallets. */
export const generateTronBurner = () => tronBurner();

/** Whether this network's LaunchBundler has `bundleBuyCurveMin` (null while checking). A bundler
 *  deployed before it cannot take re-quoted follow-up chunks. */
export function useBundlerReady(cfg: TronConfig): boolean | null {
  const [ready, setReady] = useState<boolean | null>(cfg.bundler ? null : false);
  useEffect(() => {
    if (!cfg.bundler) { setReady(false); return; }
    let live = true;
    bundlerHasMin(gridFor(cfg.fullHost), cfg.bundler).then((v) => { if (live) setReady(v); }, () => { if (live) setReady(false); });
    return () => { live = false; };
  }, [cfg.fullHost, cfg.bundler]);
  return ready;
}

export const BUNDLER_GATE_TEXT =
  "Follow-up transactions need the updated LaunchBundler (bundleBuyCurveMin: re-quoted chunks with a minimum per wallet). This network's bundler does not have it yet, so only what fits the launch transaction can be bundled.";

/** Tax a follow-up pays right now (the launch tax steps down over time; never up). */
export function taxNow(l: Pick<LaunchView, "baseTaxBps" | "launchTaxBps" | "launchTaxDuration">, createdAt: number): number {
  return effectiveTaxBps({ baseTaxBps: l.baseTaxBps, launchTaxBps: l.launchTaxBps, launchTaxDuration: l.launchTaxDuration, createdAt }, Date.now() / 1000);
}

/** % of supply per wallet for `amounts` bought in order from `curve` at `taxBps`. */
export function projectBundle(curve: CurveState, amounts: bigint[], tradeFeeBps: number, taxBps: number): BundleProjection {
  try {
    const q = quoteLegs(curve, amounts, tradeFeeBps, taxBps);
    const s = supplyShares(q.tokens, TOTAL_SUPPLY);
    const late = q.graduatesAt >= 0 && q.graduatesAt < amounts.length - 1;
    return {
      pct: s.pct, totalPct: s.totalPct,
      note: q.graduatesAt >= 0 ? `Wallet ${q.graduatesAt + 1} fills the curve: it graduates in that transaction.` : undefined,
      error: late ? "Wallets after the one that fills the curve could not buy: lower the amounts." : null,
    };
  } catch (e) {
    return { pct: amounts.map(() => null), totalPct: null, error: errText(e) };
  }
}

/**
 * Run the follow-up chunks of `progress` for `wallets` (each chunk: re-read the curve and the
 * launch, quote every leg, floor = quote less `slipBps`, simulate as the signer, sign, confirm,
 * read what each wallet received from the receipt).
 */
export async function runTronFollowUps(o: {
  grid: TronGrid; cfg: TronConfig; token: string; createdAt: number; tradeFeeBps: number; wallets: BundleWallet[];
  /** The fee router's on-chain app fee (bps), when this network has one; else the app's rate. */
  appFeeBps?: number | null;
  progress: ChunkProgress[]; slipBps: number; signer: { address: string; sign: SignFn; check: () => void };
  onUpdate: (p: ChunkProgress[]) => void;
}) {
  const { grid, cfg, token } = o;
  return runBundleChunks(o.progress, async (chunk, setStatus) => {
    const ws = chunk.wallets.map((i) => o.wallets[i]);
    const recipients = ws.map((w) => w.address);
    const amounts = ws.map((w) => w.amount);
    const launch = await readLaunch(grid, cfg.pad, token);
    const curve = await readCurveState(grid, cfg.pad, token);
    if (curve.graduated) throw new Error("The curve has graduated: these wallets cannot buy on it any more.");
    const q = quoteLegs(curve, amounts, o.tradeFeeBps, taxNow(launch, o.createdAt));
    if (q.graduatesAt >= 0 && q.graduatesAt < amounts.length - 1) throw new Error(`Wallet ${chunk.wallets[q.graduatesAt] + 1} would fill the curve and the rest of this chunk could not buy. Nothing was sent.`);
    const mins = q.tokens.map((t) => withSlippage(t, o.slipBps));
    const cc = chunkCall(token, recipients, amounts, mins, o.appFeeBps === undefined ? TRON_BUNDLE_FEE_BPS : tronAppFeeBps(o.appFeeBps), deadlineIn(600));
    o.signer.check();
    try {
      const prepared = await prepareCall(grid, { owner: o.signer.address, contract: cfg.bundler, call: cc.call, callValue: cc.callValue }, BUNDLE_FEE_CAP_SUN,
        q.graduatesAt >= 0 ? chunkEnergy(amounts.length) + GRADUATION_ENERGY : 0);
      setStatus("signing");
      const r = await signSendConfirm(grid, prepared, o.signer.sign, { onSent: () => setStatus("confirming") });
      return { tx: r.txid, received: chunkReceived(r.logs, token, cfg.bundler, recipients) };
    } catch (e) {
      throw new Error(explainBundleError(errText(e)));
    }
  }, o.onUpdate);
}

/** Post-launch bulk buy on a curve token's market page: up to 200 wallets, chunks only. */
export function TronBulkBuy({ cfg, token, curve, launch, createdAt, tradeFeeBps, appFeeBps, w, trxBal, busyRef, onDone }: {
  cfg: TronConfig; token: string; curve: CurveState; launch: LaunchView; createdAt: number; tradeFeeBps: number | null;
  /** The fee router's on-chain app fee, or null (no router / unread): the app's own rate is used. */
  appFeeBps?: number | null;
  w: TronWalletState; trxBal: bigint | null; busyRef: React.MutableRefObject<boolean>; onDone: () => void;
}) {
  const ready = useBundlerReady(cfg);
  const capacity = useMemo(() => ({ atLaunch: 0, perChunk: TRON_BUNDLE_CAPACITY.perChunk }), []);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [slip, setSlip] = useState(300);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [open, setOpen] = useState(false);
  const runningRef = useRef(false);

  const amounts = wallets.map((x) => x.amount);
  const tax = taxNow(launch, createdAt);
  const projection = useMemo(
    () => (tradeFeeBps === null || !amounts.length ? null : projectBundle(curve, amounts, tradeFeeBps, tax)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [curve, amounts.join(","), tradeFeeBps, tax],
  );
  const total = amounts.reduce((a, b) => a + b, 0n);
  // The app fee on top of the legs (the bundler takes it of what the legs spend, per chunk).
  const feeBps = tronAppFeeBps(appFeeBps);
  const fee = appFeeOf(total, feeBps);
  let plan: ReturnType<typeof planBundle> | null = null;
  try { plan = wallets.length ? planBundle(wallets.length, capacity) : null; } catch { plan = null; }
  const energy = plan ? plan.chunks.reduce((a, c) => a + chunkEnergy(c.length), 0) : 0;
  const hasSecrets = wallets.some((x) => x.secret);
  const problem = !w.address ? "Connect TronLink." : ready === false ? BUNDLER_GATE_TEXT : ready === null ? "Checking the bundler…"
    : !wallets.length ? "Add wallets and amounts." : projection?.error ? projection.error
      : hasSecrets && !keysSaved ? "Download the wallet keys first." : trxBal !== null && trxBal < total + fee ? `Your TRX balance is below the buys plus the ${appFeeLine(feeBps).toLowerCase()} (network fees come on top).` : "";

  async function run() {
    if (problem || runningRef.current || busyRef.current || tradeFeeBps === null || !plan) return;
    runningRef.current = true;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const signer = w.capture();
      const start = initialProgress(plan);
      setProgress(start);
      const r = await runTronFollowUps({
        grid: gridFor(cfg.fullHost), cfg, token, createdAt, tradeFeeBps, appFeeBps: appFeeBps ?? null, wallets, progress: start, slipBps: slip, signer, onUpdate: setProgress,
      });
      if (!r.ok) setError("A transaction failed: nothing after it was sent. Filled wallets keep their tokens.");
    } catch (e) {
      setError(errText(e));
    } finally {
      runningRef.current = false;
      busyRef.current = false;
      setBusy(false);
      onDone();
    }
  }

  return (
    <section className="glass space-y-3 p-4" aria-labelledby="tm-bulk">
      <div className="flex items-center justify-between">
        <h2 id="tm-bulk" className="label">Bulk buy · up to 200 wallets</h2>
        <button type="button" className="text-xs text-acc hover:underline" onClick={() => setOpen((x) => !x)} aria-expanded={open}>{open ? "Hide" : "Open"}</button>
      </div>
      {open && (
        <>
          {ready === false && <p className="rounded border border-warn/40 p-2 text-[11px] text-warn">{BUNDLER_GATE_TEXT}</p>}
          <BundleWallets
            chainLabel={cfg.label} native="TRX" decimals={6} isAddress={isTronAddress} addressHint="TXYZ…" caseSensitive
            generate={generateTronBurner} capacity={capacity} onChange={setWallets} projection={projection} progress={progress}
            keysSaved={keysSaved} onKeysSaved={setKeysSaved} disabled={busy} fileStem={`tron-${token.slice(0, 8)}`}
          />
          {wallets.length > 0 && (
            <>
              <div className="flex justify-between text-[12px] text-mut"><span>You pay</span><span className="num text-fg">{trx(total + fee)}</span></div>
              <TradeSummary
                className="!mt-0"
                receive={projection && projection.totalPct !== null ? `${projection.totalPct < 0.01 ? "<0.01" : projection.totalPct.toFixed(2)}% of supply` : `${wallets.length} wallet${wallets.length === 1 ? "" : "s"}`}
                fees={[
                  { label: "Creator tax", bps: tax },
                  { label: "App fee", bps: feeBps, amount: trx(fee) },
                  { label: "Platform fee", bps: tradeFeeBps },
                ]}
                details={[
                  { label: "Buys", value: trx(total) },
                  { label: "Energy", value: `~${(energy / 1e6).toFixed(1)}M (${trx(BigInt(energy) * 100n, 0)} if none staked)` },
                ]}
                slippage={{ bps: slip, onChange: (b) => { if (!busy) setSlip(Math.min(5000, Math.max(1, b))); }, presets: TRON_SLIPPAGE }}
              />
            </>
          )}
          {problem && wallets.length > 0 && <p className="text-[11px] text-warn">{problem}</p>}
          {error && <p className="rounded border border-danger/40 p-2 text-[11px] text-danger" role="alert">{error}</p>}
          <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={!!problem || busy || w.wrongNetwork} onClick={run}>
            {busy && <TronSpinner />}
            {busy ? "Buying… confirm each transaction in TronLink" : `Bulk buy for ${wallets.length} wallet${wallets.length === 1 ? "" : "s"}`}
          </button>
        </>
      )}
    </section>
  );
}
