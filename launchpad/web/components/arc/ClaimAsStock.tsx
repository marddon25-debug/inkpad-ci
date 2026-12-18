"use client";
// "Claim as stock": a holder takes their USDC dividend as a mirror on Arc instead (lib/mirrors.ts):
// a stock, an ETF, a stablecoin or a coin. Everything that can refuse is checked BEFORE the claim
// (desk open, eligibility, a live price); then the dividend is claimed and exactly what the claim
// paid out (measured on the wallet, not the earlier read) is swapped at a signed live quote.
// If the swap still fails after the claim, the user is told the USDC is in their wallet.
import { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { MIRROR_SOURCE_LABEL, mirrorDeploymentFor, usdcLegForBudget, type MirrorStock } from "@/lib/mirrors";
import { deskErrorText, deskState, fetchMirrorQuote, prepareMirrorTrade, tradeMirror, usdcBalance, type DeskState, type MirrorQuote, type TradeStep } from "@/lib/client/mirrorDesk";
import { MirrorPicker, fmtUnits, sharesNote, useMirrorBoard } from "@/components/mirrors/MirrorBits";
import { visibleInterval } from "@/lib/client/visibleInterval";

type Step = TradeStep | "claim";
const STEP_TEXT: Record<Step, string> = {
  switch: "Switching network…",
  attest: "Confirm eligibility in your wallet…",
  claim: "Claim the dividend in your wallet…",
  approve: "Approve USDC in your wallet…",
  quote: "Getting a live price…",
  fill: "Swap in your wallet…",
  done: "Done",
};
/** How far the fill may fall short of the preview the user saw. */
const PRICE_TOLERANCE_BPS = 100n;

const usdc = (v: bigint) => fmtUnits(v, 6, 2);

export function ClaimAsStock(p: {
  chainId: number;
  /** USDC (6 dp) the holder can claim, per the last read. */
  claimable: bigint;
  /** Claims the dividend (USDC lands in the holder's wallet). */
  claim: () => Promise<unknown>;
  onDone?: () => void;
}) {
  const dep = mirrorDeploymentFor(p.chainId);
  const { address } = useAccount();
  const toast = useToast();
  const { byToken } = useMirrorBoard(dep ? p.chainId : null);
  const [stock, setStock] = useState<MirrorStock | null>(dep?.stocks[0] ?? null);
  const [state, setState] = useState<DeskState | null>(null);
  const [agree, setAgree] = useState(false);
  const [preview, setPreview] = useState<MirrorQuote | null>(null);
  const [previewErr, setPreviewErr] = useState("");
  const [step, setStep] = useState<Step | null>(null);
  const [stateTick, setStateTick] = useState(0);

  // Desk state for this wallet + mirror; retried on failure (an unknown state never hides the
  // eligibility checkbox: it is treated as "not attested yet").
  useEffect(() => {
    if (!dep || !address || !stock) return;
    let live = true;
    deskState(p.chainId, address, stock.token)
      .then((s) => { if (live) setState(s); })
      .catch(() => { if (live) { setState(null); setTimeout(() => live && setStateTick((t) => t + 1), 10_000); } });
    return () => { live = false; };
  }, [dep, address, stock, p.chainId, stateTick]);

  // Unsigned price preview for the claimable amount, refreshed every 30 s.
  useEffect(() => {
    if (!dep || !address || !stock || p.claimable <= 0n || !state) return;
    let live = true;
    const run = () =>
      fetchMirrorQuote({ chainId: p.chainId, user: address, token: stock.token, side: "buy", usdcAmount: usdcLegForBudget(p.claimable, state.feeBps), preview: true })
        .then((q) => { if (live) { setPreview(q); setPreviewErr(""); } })
        .catch((e) => { if (live) { setPreview(null); setPreviewErr(e instanceof Error ? e.message : "No price right now."); } });
    void run();
    const t = visibleInterval(run, 30_000);
    return () => { live = false; clearInterval(t); };
  }, [dep, address, stock, p.claimable, p.chainId, state]);

  const items = useMemo(() => dep?.stocks ?? [], [dep]);
  if (!dep || !stock || !address || p.claimable <= 0n) return null;

  const needsAttest = !stock.open && !(state?.attested ?? false);
  const busy = step !== null;
  const row = byToken.get(stock.token.toLowerCase());

  async function go() {
    if (!stock || !address || !preview) return;
    let claimed = 0n;
    try {
      // 1. Everything that can refuse, before any money moves.
      const { user, state: s } = await prepareMirrorTrade({ chainId: p.chainId, stock, attest: needsAttest && agree, onStep: setStep });
      setState(s);
      const minOut = (BigInt(preview.quote.mirrorAmount) * (10_000n - PRICE_TOLERANCE_BPS)) / 10_000n;
      // 2. Claim, and measure what actually arrived.
      setStep("claim");
      const before = await usdcBalance(p.chainId, user);
      await p.claim();
      claimed = (await usdcBalance(p.chainId, user)) - before;
      if (claimed <= 0n) throw new Error("The claim paid out nothing (already claimed?). Nothing was swapped.");
      // 3. Swap exactly that, at no worse than the preview less the tolerance (scaled to the amount).
      const budget = claimed < p.claimable ? claimed : p.claimable;
      const floor = (minOut * budget) / p.claimable;
      const r = await tradeMirror({ chainId: p.chainId, stock, side: "buy", amount: budget, minOut: floor, user, feeBps: s.feeBps, onStep: setStep });
      toast({ kind: "ok", text: `Claimed ${usdc(r.usdc)} USDC as ${fmtUnits(r.mirrorAmount, stock.decimals)} ${stock.mirrorSymbol}.` });
      p.onDone?.();
    } catch (e) {
      const why = deskErrorText(e);
      toast({
        kind: "err",
        text: claimed > 0n
          ? `Your dividend was claimed: ${usdc(claimed)} USDC is in your wallet. The swap to ${stock.mirrorSymbol} didn't go through (${why}); you can buy it on the Arc mirrors page.`
          : why,
      });
      if (claimed > 0n) p.onDone?.();
    } finally {
      setStep(null);
    }
  }

  const out = preview ? BigInt(preview.quote.mirrorAmount) : null;
  return (
    <div className="mt-3 rounded-lg border border-line p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-[12px] font-semibold">Claim as a stock or coin{dep.testnet ? " (testnet)" : ""}</span>
        <span className="text-[11px] text-mut">{usdc(p.claimable)} USDC</span>
      </div>
      <MirrorPicker items={items} value={stock} onChange={(s) => { setStock(s); setPreview(null); setAgree(false); }} disabled={busy}
        priceOf={(s) => byToken.get(s.token.toLowerCase())?.priceUsd} />
      <p className="mt-2 font-mono text-[12px]">
        {out !== null ? <>≈ {fmtUnits(out, stock.decimals)} {stock.mirrorSymbol}</> : previewErr || "Getting a live price…"}
      </p>
      {out !== null && sharesNote(out, stock.decimals, row?.multiplier) && <p className="text-[11px] text-mut">{sharesNote(out, stock.decimals, row?.multiplier)}</p>}
      {preview && (
        <p className="mt-1 text-[11px] text-mut">
          Fee {(preview.feeBps / 100).toFixed(2)}% · desk spread {(preview.spreadBps / 100).toFixed(2)}% over the live {MIRROR_SOURCE_LABEL[stock.source]} price · fills only within 1% of this price
        </p>
      )}
      <p className="mt-1 text-[11px] text-mut">
        {stock.mirrorSymbol} is UniPad&apos;s mirror of {stock.name} on Arc: identical to the real token (dividends included), backed 1:1 by it in UniPad&apos;s vault on {MIRROR_SOURCE_LABEL[stock.source]} and redeemable over Chainlink CCIP.
        {stock.category === "stock" || stock.category === "etf" ? " UniPad issues the mirror, not the stock's issuer, and the issuer can freeze the vault's tokens." : ""}
      </p>
      {needsAttest && (
        <label className="mt-2 flex items-start gap-2 text-[11px]">
          <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={busy} />
          <span>I am not a US person and not otherwise barred from holding tokenized stocks. (Recorded on chain once.)</span>
        </label>
      )}
      <button type="button" className="btn mt-2 w-full" disabled={busy || !preview || (needsAttest && !agree)} onClick={go}>
        {busy ? STEP_TEXT[step!] : `Claim ${usdc(p.claimable)} USDC as ${stock.mirrorSymbol}`}
      </button>
    </div>
  );
}
