"use client";
/**
 * Post-launch bulk buy on a Sui market: one payer (the connected wallet) buys for up to 200 wallets
 * in ONE programmable transaction (measured: 200 legs = 402 commands, ~41 KB, of the 1,024-command
 * / 128 KiB limits). Every leg is priced by simulating the whole bulk buy at the live state right
 * before signing, and carries its own on-chain minimum (quote - slippage). The PTB is atomic: every
 * wallet fills or none does.
 *
 * Launch rules (release 3) bind the PAYER, not the recipients: during a max-buy window the chain caps
 * the tokens one transaction buys over all its legs (`EMaxBuy`), so spreading a buy over many wallets
 * never evades it; the creator is exempt from every rule, as the contract says.
 *
 * Fees: every leg pays the market's on-chain trade fee inside the pad contract (as any buy does),
 * and the APP fee (lib/appFee.ts, 0.3%) to the market's on-chain treasury in the same PTB: with the
 * app-fee entries (`lp.appFeeEntry`, mainnet) the module takes it inside each leg's payment
 * (buy_with_*app_fee); on older packages the bulk buy pays it on top as one transfer
 * (suiBundleAppFee). Either way all legs fill and the fee is paid, or nothing happens.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Ed25519Keypair } from "@mysten/sui/keypairs/ed25519";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import {
  initialProgress, maxBuyProblem, planBundle, runBundleChunks, supplyShares,
  type BundleWallet, type ChunkProgress,
} from "@/lib/bundle/plan";
import {
  SUI_BUNDLE_CAPACITY, buildBulkBuyTx, explainSuiError, formatSuiAmount, prepareSuiTx, quoteBulkBuy, suiBulkLegs,
  suiBundleAppFee, suiId, suiTradeContext, waitForGasCoin, type SuiBulkQuote, type SuiLaunchpadConfig,
} from "@/lib/move/suiLaunchpad";
import { APP_SWAP_FEE_BPS } from "@/lib/appFee";
import { moveFeeSplit, type MoveFeeSplit } from "@/lib/move/feeDisclosure";
import { captureSigner, signAndExecute, useSuiSigner } from "./SuiTrade";
import { Spinner } from "./shared";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";

/** A fresh Sui burner: Ed25519, secret in the wallet-importable `suiprivkey1…` form. */
export const suiBurner = () => {
  const k = new Ed25519Keypair();
  return { address: k.toSuiAddress(), secret: k.getSecretKey() };
};
/** How the editor names a burner secret (the form wallets import). */
export const SUI_SECRET_LABEL = "private key (suiprivkey)";
/** A full 32-byte Sui address (pasted lists must not rely on short forms). */
export const isSuiAddress = (a: string) => /^0x[0-9a-fA-F]{64}$/.test(a);

const SLIPPAGE = [50, 100, 200, 500];
/** The gear's custom field stays within the panel's own presets (0.5% to 5%). */
const clampSlip = (b: number) => Math.min(SLIPPAGE[SLIPPAGE.length - 1], Math.max(SLIPPAGE[0], b));
const POST_LAUNCH = { atLaunch: 0, perChunk: SUI_BUNDLE_CAPACITY.perChunk };

export function SuiBulkBuy({ cfg, lp, market, coinType, symbol, onDone }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig; market: string; coinType: string; symbol: string; onDone?: () => void }) {
  const signer = useSuiSigner(lp);
  const { account, wrongNetwork } = signer;
  const toast = useToast();
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [quote, setQuote] = useState<{ key: string; q?: SuiBulkQuote; supply?: bigint; creator?: string; onchain?: MoveFeeSplit; error?: string } | null>(null);
  const addr = account?.address ?? "";
  const onChange = useCallback((w: BundleWallet[]) => { setWallets(w); setProgress(null); }, []);

  // Projection: the whole bulk buy simulated at the live state for THIS payer (premium, max-buy
  // window, the curve moving leg by leg), debounced.
  const key = `${addr}|${wallets.map((w) => `${w.address}:${w.amount}`).join(",")}`;
  useEffect(() => {
    if (!wallets.length || busyRef.current) { setQuote(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const ctx = await suiTradeContext(lp, market, coinType);
          const q = await quoteBulkBuy(lp, ctx, addr || null, wallets.map((w) => ({ recipient: w.address, payment: w.amount })));
          if (live) setQuote({ key, q, supply: ctx.market.totalSupply, creator: ctx.market.creator, onchain: moveFeeSplit(ctx.market.feeBps, ctx.market.creatorShareBps) });
        } catch (e) {
          if (live) setQuote({ key, error: explainSuiError(e) });
        }
      })();
    }, 600);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, lp, market, coinType]);

  const current = quote && quote.key === key ? quote : null;
  const q = current?.q;
  // Honest max-buy across the WHOLE bulk buy (all chunks), not per transaction.
  const capProblem = q?.terms ? maxBuyProblem(q.legs.map((l) => l.tokensOut), q.terms.cap, q.terms.cap === null) : null;
  // The app fee this bulk buy pays, exactly as the PTB will carry it: inside the legs' payments
  // (app-fee entries; from the simulation) or on top (older packages; from the signed legs).
  const inside = !!q?.appFeeBps;
  const appFee = useMemo(() => {
    if (!q) return null;
    if (q.appFeeBps) return q.appFeeInside ?? null;
    try { return suiBundleAppFee(suiBulkLegs(q, slip)); } catch { return null; }
  }, [q, slip]);
  const keysProblem = wallets.some((w) => w.secret) && !keysSaved ? "Download the burner keys (and tick the box) before buying." : null;
  const projection: BundleProjection | null = useMemo(() => {
    if (!wallets.length) return null;
    if (!q || !current?.supply) return { pct: wallets.map(() => null), totalPct: null, error: current?.error ?? null };
    const s = supplyShares(q.legs.map((l) => l.tokensOut), current.supply);
    const prem = q.terms && q.terms.premiumBps > 0n ? ` · anti-snipe premium ${Number(q.terms.premiumBps) / 100}% now (falls to 0)` : "";
    const exempt = q.terms && addr && suiId(current.creator ?? "") === suiId(addr) ? " · you created this token: launch rules do not bind your buys" : "";
    return {
      pct: s.pct, totalPct: s.totalPct,
      note: `Gets ${formatSuiAmount(q.totalTokens, lp.decimals, 0)} ${symbol} for ${formatSuiAmount(q.totalSpend, lp.nativeDecimals, 4)} SUI${q.graduates ? " · sells out the curve (the excess is refunded)" : ""}${prem}${exempt}`,
      error: capProblem,
    };
  }, [wallets, q, current, capProblem, lp.decimals, lp.nativeDecimals, symbol, addr]);

  async function send() {
    if (busyRef.current || !wallets.length || keysProblem || capProblem || !q) return;
    busyRef.current = true;
    setBusy(true);
    const rows = initialProgress(planBundle(wallets.length, POST_LAUNCH));
    setProgress(rows);
    let who: ReturnType<typeof captureSigner>;
    try {
      who = captureSigner(signer);
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
      busyRef.current = false;
      setBusy(false);
      return;
    }
    const res = await runBundleChunks(rows, async (chunk, setStatus) => {
      // Re-quoted against the live market right before signing; per-leg minimums on chain.
      const fresh = await suiTradeContext(lp, market, coinType);
      who.check();
      const legs = chunk.wallets.map((i) => ({ recipient: wallets[i].address, payment: wallets[i].amount }));
      const cq = await quoteBulkBuy(lp, fresh, who.account.address, legs);
      const problem = cq.terms ? maxBuyProblem(cq.legs.map((l) => l.tokensOut), cq.terms.cap, cq.terms.cap === null) : null;
      if (problem) throw new Error(problem);
      const legsSigned = suiBulkLegs(cq, slip);
      const tx = buildBulkBuyTx(lp, {
        coinType: fresh.market.coinType, sender: who.account.address,
        market: { objectId: fresh.market.id, initialSharedVersion: fresh.market.initialSharedVersion },
        legs: legsSigned,
        burnRemainder: cq.graduates || fresh.market.burnPending > 0n ? fresh.currency : null,
        // The app fee goes to the market's own on-chain treasury: inside each leg (the module, at
        // the rate the quote simulated) or, on older packages, one transfer read live just above.
        appFeeTo: cq.appFeeBps ? null : fresh.market.treasury,
        appFeeBps: cq.appFeeBps ?? 0,
      });
      // Split from gas: every leg's payment (app fee inside), plus the app fee on top on older packages.
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: cq.totalPayment + (cq.appFeeBps ? 0n : suiBundleAppFee(legsSigned)), legs: cq.legs.length });
      setStatus("signing");
      const executed = await signAndExecute(lp, signer, who, prepared);
      setStatus("confirming");
      await waitForGasCoin(lp, who.account.address, executed).catch(() => undefined);
      return { tx: executed.digest };
    }, setProgress);
    toast(res.ok
      ? { kind: "ok", text: `Bought ${symbol} for ${wallets.length} wallet${wallets.length === 1 ? "" : "s"}` }
      : { kind: "err", text: explainSuiError(res.progress.find((r) => r.status === "failed")?.error ?? "The bulk buy failed.") });
    busyRef.current = false;
    setBusy(false);
    if (res.ok) setTimeout(() => onDone?.(), 1200);
  }

  if (!account) return null;
  const blocked = wrongNetwork ? "Switch your wallet to this Sui network first." : keysProblem || capProblem || current?.error || (!q && wallets.length ? "Quoting the bulk buy on chain…" : null);
  // The summary's fee parts, from the bulk quote's own read of the market: its on-chain fee split
  // and the app fee the PTB carries (inside each leg at the quote's rate, or on top at the live rate).
  const onchain = q ? current?.onchain : undefined;
  const feeParts: FeePart[] | null = q && onchain ? [
    { label: "Creator fee", bps: onchain.creatorBps },
    { label: "Platform fee", bps: onchain.platformBps },
    { label: "App fee", bps: appFee === null ? null : (q.appFeeBps || APP_SWAP_FEE_BPS), amount: appFee === null ? undefined : `${formatSuiAmount(appFee, lp.nativeDecimals, 6)} SUI` },
  ] : null;
  return (
    <details className="glass mt-3 p-3">
      <summary className="cursor-pointer text-sm font-semibold">Bulk buy into many wallets (up to {SUI_BUNDLE_CAPACITY.perChunk}, one transaction)</summary>
      <div className="mt-3 space-y-2.5">
        <BundleWallets
          chainLabel={cfg.label} native="SUI" decimals={lp.nativeDecimals} isAddress={isSuiAddress} addressHint="0x…(64 hex)"
          generate={suiBurner} secretLabel={SUI_SECRET_LABEL} capacity={POST_LAUNCH} onChange={onChange}
          projection={projection} progress={progress} keysSaved={keysSaved} onKeysSaved={setKeysSaved}
          disabled={busy} fileStem={`sui-${symbol.toLowerCase() || "token"}`}
        />
        <TradeSummary
          receive={q ? `${formatSuiAmount(q.totalTokens, lp.decimals, 0)} ${symbol}` : null}
          loading={wallets.length > 0 && !current}
          fees={feeParts}
          slippage={{ bps: slip, presets: SLIPPAGE, onChange: (b) => { if (!busy) setSlip(clampSlip(b)); } }}
        >
          {q && appFee !== null && (
            <div className="flex justify-between text-[12px]"><span className="text-mut">You pay at most</span><span className="num">{formatSuiAmount(q.totalPayment + (inside ? 0n : appFee), lp.nativeDecimals, 4)} SUI + gas</span></div>
          )}
        </TradeSummary>
        {wallets.length > 0 && blocked && !busy && <p className="text-[11px] text-warn">{blocked}</p>}
        <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={busy || !wallets.length || !!blocked} onClick={send}>
          {busy && <Spinner />}{busy ? "Confirm in your wallet…" : `Buy ${symbol} for ${wallets.length || ""} wallet${wallets.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </details>
  );
}
