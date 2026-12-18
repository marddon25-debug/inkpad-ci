"use client";
/**
 * Post-launch bulk buy on an Aptos v3 market: the connected wallet pays, up to 200 wallets receive,
 * in ONE `bundle_buy` transaction (measured on a localnet with mainnet's gas schedule: the worst
 * case fits 238 legs under the execution-gas limit; the contract caps it at 200). Every leg is
 * priced right before signing by replaying the contract's own buy math on the market's live state
 * for THIS payer, and carries its own on-chain minimum (quote - slippage). The transaction is
 * atomic: every wallet fills or none does.
 *
 * Launch rules bind the PAYER, not the recipients: the allowlist and the anti-snipe premium are
 * the payer's, and during a max-buy window the chain caps the tokens of the whole transaction over
 * all its legs (E_MAX_BUY), so spreading a buy over many wallets never evades it. The creator is
 * exempt, as for every buy.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Account, type Ed25519PrivateKey } from "@aptos-labs/ts-sdk";
import { useWallet } from "@aptos-labs/wallet-adapter-react";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { BundleWallets, type BundleProjection } from "@/components/bundle/BundleWallets";
import {
  initialProgress, maxBuyProblem, planBundle, runBundleChunks, supplyShares, withSlippage,
  type BundleCapacity, type BundleWallet, type ChunkProgress,
} from "@/lib/bundle/plan";
import { AptosUnconfirmedError, aptosAppFeeBps, aptosRuleLimits, confirmAptosTx, explainAptosAbort, formatAmount, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import {
  APTOS_TOTAL_SUPPLY, aptosBulkQuote, aptosBundleBuyCall, aptosBundleCapacity, aptosBundleGasLimit, aptosBundleReceived, aptosHasBundleBuy,
  type AptosBulkQuote,
} from "@/lib/move/aptosBundle";
import { Spinner } from "./shared";
import { TradeSummary, type FeePart } from "@/components/TradeSummary";

/** A fresh Aptos burner: Ed25519 (legacy single-key account, address = auth key), secret in the
 *  AIP-80 form wallets import ("ed25519-priv-0x…"). */
export const aptosBurner = () => {
  const a = Account.generate();
  return { address: a.accountAddress.toStringLong(), secret: (a.privateKey as Ed25519PrivateKey).toAIP80String() };
};
/** How the editor names a burner secret. */
export const APTOS_SECRET_LABEL = "private key (AIP-80 ed25519-priv)";
/** A full 32-byte Aptos address (a pasted short form could hide a truncated address). */
export const isAptosFullAddress = (a: string) => /^0x[0-9a-fA-F]{64}$/.test(a);

const SLIPPAGE = [50, 100, 200, 500];
/** The gear's custom field stays within the panel's own presets (0.5% to 5%). */
const clampSlip = (b: number) => Math.min(SLIPPAGE[SLIPPAGE.length - 1], Math.max(SLIPPAGE[0], b));

/** This module's legs per transaction (rule_limits + bundle_buy in its ABI), read once per module. */
export function useAptosBundleCapacity(lp: AptosLaunchpadConfig): { capacity: BundleCapacity; hasBulk: boolean | null } {
  const [state, setState] = useState<{ key: string; capacity: BundleCapacity; hasBulk: boolean } | null>(null);
  const key = `${lp.rpcUrl}|${lp.moduleAddress}`;
  useEffect(() => {
    if (lp.abi !== "v3") return;
    let live = true;
    void (async () => {
      const [limits, hasBulk] = await Promise.all([aptosRuleLimits(lp).catch(() => null), aptosHasBundleBuy(lp)]);
      if (live) setState({ key, capacity: aptosBundleCapacity(limits?.maxBundle ?? null, hasBulk), hasBulk });
    })();
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, lp.abi]);
  if (!state || state.key !== key) return { capacity: aptosBundleCapacity(null, false), hasBulk: null };
  return { capacity: state.capacity, hasBulk: state.hasBulk };
}

export function AptosBulkBuy({ cfg, lp, token, symbol, onDone }: { cfg: LaunchpadChain; lp: AptosLaunchpadConfig; token: string; symbol: string; onDone?: () => void }) {
  const m = cfg.move!;
  const { account, connected, network, signAndSubmitTransaction } = useWallet();
  const toast = useToast();
  const { capacity, hasBulk } = useAptosBundleCapacity(lp);
  const post = useMemo(() => ({ atLaunch: 0, perChunk: capacity.perChunk }), [capacity.perChunk]);
  const [wallets, setWallets] = useState<BundleWallet[]>([]);
  const [keysSaved, setKeysSaved] = useState(false);
  const [slip, setSlip] = useState(100);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [progress, setProgress] = useState<ChunkProgress[] | null>(null);
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [quote, setQuote] = useState<{ key: string; q?: AptosBulkQuote; error?: string } | null>(null);
  const addr = account?.address ? String(account.address) : "";
  const walletNet = (network?.name ?? "").toLowerCase();
  const wrongNetwork = connected && (walletNet === "" || walletNet !== m.network);
  const onChange = useCallback((w: BundleWallet[]) => { setWallets(w); setProgress(null); }, []);
  // A module with the app-fee entries: bundle_buy_app takes the app fee inside each wallet's amount.
  const appBps = aptosAppFeeBps(lp);

  // Projection: the whole bulk buy replayed on the live market for THIS payer, debounced.
  const key = `${addr}|${wallets.map((w) => `${w.address}:${w.amount}`).join(",")}`;
  useEffect(() => {
    if (!wallets.length || busyRef.current) { setQuote(null); return; }
    let live = true;
    const timer = setTimeout(() => {
      aptosBulkQuote(lp, token, addr || null, wallets.map((w) => w.amount), undefined, appBps).then(
        (q) => { if (live) setQuote({ key, q }); },
        (e) => { if (live) setQuote({ key, error: explainAptosAbort(e) }); },
      );
    }, 600);
    return () => { live = false; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, lp.moduleAddress, token, appBps]);

  const current = quote && quote.key === key ? quote : null;
  const q = current?.q;
  // Honest max-buy across the WHOLE bulk buy (every chunk), not only per transaction.
  const capProblem = q ? maxBuyProblem(q.legs.map((l) => l.tokensOut), q.terms.unlimited ? null : q.terms.maxBuyTokens, q.exempt) : null;
  const allowProblem = q && addr && !q.terms.mayBuy ? "This market's allowlist window is open and this wallet is not on it: it cannot buy, for itself or for others, until the window ends." : null;
  const keysProblem = wallets.some((w) => w.secret) && !keysSaved ? "Download the burner keys (and tick the box) before buying." : null;
  const projection: BundleProjection | null = useMemo(() => {
    if (!wallets.length) return null;
    if (!q) return { pct: wallets.map(() => null), totalPct: null, error: current?.error ?? null };
    const s = supplyShares(q.legs.map((l) => l.tokensOut), APTOS_TOTAL_SUPPLY);
    const prem = q.terms.premiumBps > 0n ? ` · anti-snipe premium ${Number(q.terms.premiumBps) / 100}% now (falls to 0)` : "";
    const exempt = q.exempt ? " · you created this token: launch rules do not bind your buys" : "";
    return {
      pct: s.pct, totalPct: s.totalPct,
      note: `Gets ${formatAmount(q.totalTokens, m.decimals, 0)} ${symbol} for ${formatAmount(q.totalSpend, m.nativeDecimals, 4)} APT${q.graduates ? " · sells out the curve (only what it needs is charged)" : ""}${prem}${exempt}`,
      error: capProblem ?? allowProblem,
    };
  }, [wallets, q, current, capProblem, allowProblem, m.decimals, m.nativeDecimals, symbol]);

  async function send() {
    if (busyRef.current || !wallets.length || keysProblem || capProblem || allowProblem || !q || !addr || unconfirmed) return;
    busyRef.current = true;
    setBusy(true);
    const payer = addr;
    let plan;
    try { plan = planBundle(wallets.length, post); } catch (e) { toast({ kind: "err", text: (e as Error).message }); busyRef.current = false; setBusy(false); return; }
    const rows = initialProgress(plan);
    setProgress(rows);
    const res = await runBundleChunks(rows, async (chunk, setStatus) => {
      // Re-quoted against the live market right before signing; per-leg minimums on chain.
      if (String(account?.address ?? payer) !== payer) throw new Error("The connected wallet changed. Nothing more was sent.");
      const legsIn = chunk.wallets.map((i) => wallets[i]);
      const cq = await aptosBulkQuote(lp, token, payer, legsIn.map((w) => w.amount), undefined, appBps);
      if (!cq.terms.mayBuy) throw new Error("This wallet is not on the market's allowlist yet.");
      const problem = maxBuyProblem(cq.legs.map((l) => l.tokensOut), cq.terms.unlimited ? null : cq.terms.maxBuyTokens, cq.exempt);
      if (problem) throw new Error(problem);
      const data = aptosBundleBuyCall(lp, token, legsIn.map((w, k) => ({ recipient: w.address, octas: w.amount, minTokensOut: withSlippage(cq.legs[k].tokensOut, slip) })), post.perChunk, cq.appFeeBps ?? 0);
      setStatus("signing");
      const sent = await signAndSubmitTransaction({ data, options: { maxGasAmount: aptosBundleGasLimit("bulk", legsIn.length) } });
      setStatus("confirming");
      try {
        const tx = await confirmAptosTx(m.rpcUrl, sent.hash);
        return { tx: tx.hash, received: aptosBundleReceived(lp, tx, legsIn.map((w) => w.address)) };
      } catch (e) {
        if (e instanceof AptosUnconfirmedError) setUnconfirmed(e.hash);
        throw e;
      }
    }, setProgress);
    toast(res.ok
      ? { kind: "ok", text: `Bought ${symbol} for ${wallets.length} wallet${wallets.length === 1 ? "" : "s"}` }
      : { kind: "err", text: explainAptosAbort(res.progress.find((r) => r.status === "failed")?.error ?? "The bulk buy failed.") });
    busyRef.current = false;
    setBusy(false);
    if (res.ok) setTimeout(() => onDone?.(), 1200);
  }

  if (lp.abi !== "v3" || !connected || hasBulk === false) return null;
  const blocked = hasBulk === null ? "Reading the launchpad…"
    : wrongNetwork ? `Switch your wallet to Aptos ${m.network} first.`
    : unconfirmed ? "Your last bulk buy was sent but is not confirmed yet. Check your wallet's activity before sending again."
    : keysProblem || capProblem || allowProblem || current?.error || (!q && wallets.length ? "Quoting the bulk buy…" : null);
  // The summary's fee parts, from the bulk quote's own read of the market: its on-chain trade fee
  // and the app fee bundle_buy_app takes inside each wallet's amount, at the quote's rate.
  const feeParts: FeePart[] | null = q ? [
    { label: "Trade fee", bps: Number(q.live.feeBps) },
    ...(q.appFeeBps ? [{ label: "App fee", bps: q.appFeeBps, amount: `${formatAmount(q.appFee ?? 0n, m.nativeDecimals, 6)} APT` }] : []),
  ] : null;
  return (
    <details className="glass mt-3 p-3">
      <summary className="cursor-pointer text-sm font-semibold">Bulk buy into many wallets (up to {post.perChunk || 200}, one transaction)</summary>
      <div className="mt-3 space-y-2.5">
        <BundleWallets
          chainLabel={cfg.label} native="APT" decimals={m.nativeDecimals} isAddress={isAptosFullAddress} addressHint="0x…(64 hex)"
          generate={aptosBurner} secretLabel={APTOS_SECRET_LABEL} capacity={post} onChange={onChange}
          projection={projection} progress={progress} keysSaved={keysSaved} onKeysSaved={setKeysSaved}
          disabled={busy} fileStem={`aptos-${symbol.toLowerCase() || "token"}`}
        />
        <TradeSummary
          receive={q ? `${formatAmount(q.totalTokens, m.decimals, 0)} ${symbol}` : null}
          loading={wallets.length > 0 && !current}
          fees={feeParts}
          slippage={{ bps: slip, presets: SLIPPAGE, onChange: (b) => { if (!busy) setSlip(clampSlip(b)); } }}
        >
          {q && (
            <div className="flex justify-between text-[12px]"><span className="text-mut">You pay</span><span className="num">{formatAmount(q.totalSpend, m.nativeDecimals, 4)} APT + gas</span></div>
          )}
          <p className="text-[11px] text-mut">Each new wallet costs about 0.0054 APT of storage.</p>
        </TradeSummary>
        {wallets.length > 0 && blocked && !busy && <p className="text-[11px] text-warn">{blocked}</p>}
        <button type="button" className="btn-primary flex w-full items-center justify-center gap-2" disabled={busy || !wallets.length || !!blocked} onClick={send}>
          {busy && <Spinner />}{busy ? "Confirm in your wallet…" : `Buy ${symbol} for ${wallets.length || ""} wallet${wallets.length === 1 ? "" : "s"}`}
        </button>
      </div>
    </details>
  );
}
