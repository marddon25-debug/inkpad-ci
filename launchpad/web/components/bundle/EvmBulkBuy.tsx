"use client";
/**
 * Post-launch BULK BUY on an EVM token page (pad v3 / v3.1): up to 200 wallets bought in measured
 * chunks through the chain's LaunchBundler - bundleBuyCurveMin while the token is on its curve,
 * bundleBuyV3LPMin on a base-quoted V3LP pool. Each chunk is re-quoted on live state right before
 * it is signed and carries a floor per wallet; the first chunk that fails stops the run.
 * Uses the shared BundleWallets editor (burners or paste/CSV); this panel quotes and sends.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import { initialProgress, planBundle, runBundleChunks, supplyShares, type BundleWallet, type ChunkProgress } from "@/lib/bundle/plan";
import { TOTAL_SUPPLY, chunkQuoteProblem, quoteCurveChunk, type EvmBundleCapacity } from "@/lib/bundle/evmCapacity";
import { bundleBundlerFor, bundlerPullsBase, curveChunkExec, evmCapacityFor, readLiveCurve, v3ChunkExec } from "@/lib/client/evmBundle";
import { bundlerFor, getChain, hasArcV3 } from "@/lib/chains";
import { DEFAULT_SLIPPAGE_BPS, clampSlippageBps, quoteTrade } from "@/lib/client/exec";
import { appFeeOf } from "@/lib/appFee";
import { useAppFeeBps } from "@/lib/client/appFeeLive";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";

const genEvm = () => {
  const k = generatePrivateKey();
  return { address: privateKeyToAccount(k).address, secret: k };
};
const isEvm = (a: string) => isAddress(a, { strict: false });

export function EvmBulkBuy({ chainKey, token, symbol, mode, graduated, quote, onDone }: {
  chainKey: string;
  token: string;
  symbol: string;
  mode: string;
  graduated: boolean;
  quote: string;
  onDone?: () => void;
}) {
  const cfg = getChain(chainKey);
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const onCurve = mode === "CURVE" && !graduated;
  const v3Native = mode === "V3LP" && quote.toLowerCase() === (cfg.contracts.weth ?? "").toLowerCase();
  // Arc: the base (USDC) is the gas token and the bundler pulls it (bundleBuyV3LPFrom); its tokens
  // must be the pad v3's (the separate Arc v3 launcher's router is not this bundler's).
  const erc20Bundle = bundlerPullsBase(cfg) && !!bundleBundlerFor(cfg) && !hasArcV3(cfg);
  const usable = (!!bundlerFor(cfg) || erc20Bundle) && (onCurve || v3Native);

  const [open, setOpen] = useState(false);
  const [cap, setCap] = useState<EvmBundleCapacity | null>(null);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  // The app's 0.3% on every bundle chunk, on top of the legs (the bundler's `feeBps`), and on top
  // of the token's own on-chain platform fee, which every leg pays in the price.
  const bundleFee = useAppFeeBps().bps;
  // The on-chain rates every leg pays: the curve's live trade fee and tax (readLiveCurve), or on a
  // pool the same rates the trade quote reads. null = the read failed ("Unread").
  const [onchain, setOnchain] = useState<{ platformBps: number; taxBps: number } | null | undefined>(undefined);
  const [slippageBps, setSlippageBps] = useState(DEFAULT_SLIPPAGE_BPS);
  const legsTotal = useMemo(() => wallets.reduce((a, w) => a + w.amount, 0n), [wallets]);
  const appFee = appFeeOf(legsTotal, bundleFee);
  const baseDec = cfg.baseDecimals ?? 18;
  const fmtBase = (v: bigint) => Number(formatUnits(v, baseDec)).toLocaleString("en-US", { maximumSignificantDigits: 6 });
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [projection, setProjection] = useState<BundleProjection | null>(null);

  useEffect(() => {
    if (!open || !usable) return;
    let live = true;
    evmCapacityFor(chainKey, onCurve ? "curve" : "v3lp", { postLaunch: true, account: address as Address | undefined })
      .then((c) => { if (live) setCap(c); })
      .catch(() => { if (live) setCap(null); });
    return () => { live = false; };
  }, [open, usable, chainKey, onCurve, address]);

  // % of supply per wallet: the curve is quoted exactly on its live state; a V3 pool is priced
  // chunk by chunk at send time, so it shows no projection.
  useEffect(() => {
    if (!open || !onCurve || !wallets.length) { setProjection(null); return; }
    let live = true;
    readLiveCurve(chainKey, getAddress(token)).then(({ state, tradeFeeBps, taxBps }) => {
      if (!live) return;
      setOnchain({ platformBps: tradeFeeBps, taxBps });
      const q = quoteCurveChunk(state, wallets.map((w) => w.amount), tradeFeeBps, taxBps);
      const s = supplyShares(q.legs.map((l) => l.net), TOTAL_SUPPLY);
      setProjection({ pct: s.pct, totalPct: s.totalPct, note: "At today's price; each chunk is re-quoted when you sign it.", error: q.graduatesAt !== null ? (q.graduatesAt === wallets.length - 1 ? "The last wallet fills the curve: the token graduates." : chunkQuoteProblem(q)) : null });
    }).catch(() => { if (live) { setProjection(null); setOnchain(null); } });
    return () => { live = false; };
  }, [open, onCurve, wallets, chainKey, token]);

  // On a pool: the token's on-chain rates, from the same quote read the trade panel uses.
  const firstLeg = wallets[0]?.amount ?? 0n;
  useEffect(() => {
    if (!open || onCurve || firstLeg <= 0n) return;
    let live = true;
    quoteTrade(chainKey, token, "buy", formatUnits(firstLeg, cfg.baseDecimals ?? 18))
      .then((q) => { if (live) setOnchain({ platformBps: q.onchainFeeBps, taxBps: q.onchainLevyBps }); })
      .catch(() => { if (live) setOnchain(null); });
    return () => { live = false; };
  }, [open, onCurve, firstLeg, chainKey, token, cfg.baseDecimals]);

  const run = useCallback(async () => {
    if (!cap || !wallets.length) return;
    if (wallets.some((w) => w.secret) && !keysSaved) {
      toast({ kind: "err", text: "Download and confirm the wallet keys first - they can't be recovered later." });
      return;
    }
    const p = planBundle(wallets.length, { atLaunch: 0, perChunk: cap.perChunk });
    const rows = initialProgress(p);
    setProgress(rows);
    setBusy(true);
    const addrs = wallets.map((w) => getAddress(w.address));
    const amts = wallets.map((w) => w.amount);
    const exec = onCurve
      ? curveChunkExec(chainKey, getAddress(token), addrs, amts, slippageBps)
      : v3ChunkExec(chainKey, getAddress(token), addrs, amts, slippageBps);
    try {
      const res = await runBundleChunks(rows, exec, setProgress);
      const filled = res.progress.filter((r) => r.status === "done").reduce((a, r) => a + r.wallets.length, 0);
      toast({ kind: res.ok ? "ok" : "err", text: res.ok ? `Bought for ${filled} wallets` : `Stopped after ${filled} of ${wallets.length} wallets - the failed chunk and everything after it were not bought.` });
      onDone?.();
    } finally {
      setBusy(false);
    }
  }, [cap, wallets, keysSaved, onCurve, chainKey, token, toast, onDone, slippageBps]);

  const plan = useMemo(() => (cap ? planBundle(Math.min(wallets.length, cap.maxWallets), { atLaunch: 0, perChunk: cap.perChunk }) : null), [cap, wallets.length]);
  if (!usable) return null;

  return (
    <div className="glass p-4">
      <button type="button" className="flex w-full items-center justify-between text-sm" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
        <span className="font-display font-bold">Bulk buy</span>
        <span className="text-[11px] text-mut">{open ? "hide" : `up to ${cap?.maxWallets ?? 200} wallets`}</span>
      </button>
      {open && (
        <div className="mt-3 space-y-3">
          {cap && !cap.floors && (
            <p className="text-[11px] text-warn">
              Bulk buys need {cfg.label}&apos;s pad v3.1 bundler (a slippage floor per wallet), which is not live here yet. Buy with the panel above meanwhile.
            </p>
          )}
          <BundleWallets
            chainLabel={cfg.label}
            native={cfg.nativeSymbol}
            decimals={cfg.baseDecimals ?? 18}
            isAddress={isEvm}
            addressHint="0x…"
            generate={genEvm}
            capacity={{ atLaunch: 0, perChunk: cap?.perChunk ?? 1 }}
            maxWallets={cap?.maxWallets ?? 200}
            onChange={setWallets}
            projection={projection}
            progress={progress}
            keysSaved={keysSaved}
            onKeysSaved={setKeysSaved}
            disabled={busy}
            fileStem={`${symbol.toLowerCase()}-${cfg.key}`}
          />
          {legsTotal > 0n && (
            <>
              <div className="flex justify-between text-[12px] text-mut"><span>You pay</span><span className="font-mono text-fg">{fmtBase(legsTotal + appFee)} {cfg.baseSymbol}</span></div>
              <TradeSummary
                className="!mt-0"
                receive={projection && projection.totalPct !== null ? `${projection.totalPct < 0.01 ? "<0.01" : projection.totalPct.toFixed(2)}% of supply` : `${wallets.length} wallet${wallets.length === 1 ? "" : "s"}`}
                fees={onchain === undefined ? null : [
                  { label: onCurve ? "Creator tax" : "Token tax", bps: onchain ? onchain.taxBps : null },
                  { label: "App fee", bps: bundleFee, amount: `${fmtBase(appFee)} ${cfg.baseSymbol}` },
                  { label: "Platform fee", bps: onchain ? onchain.platformBps : null },
                ] satisfies FeePart[]}
                details={[{ label: "Wallets' total", value: `${fmtBase(legsTotal)} ${cfg.baseSymbol}` }]}
                slippage={{ bps: slippageBps, onChange: (b) => setSlippageBps(clampSlippageBps(b)) }}
              />
            </>
          )}
          {!isConnected ? (
            <ConnectWallet />
          ) : (
            <button type="button" className="btn btn-primary w-full" disabled={busy || !cap || !cap.floors || !wallets.length || !plan || (cap?.perChunk ?? 0) < 1} onClick={run}>
              {busy ? "Buying…" : plan ? `Buy for ${wallets.length} wallets (${plan.chunks.length} transaction${plan.chunks.length === 1 ? "" : "s"})` : "Buy"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
