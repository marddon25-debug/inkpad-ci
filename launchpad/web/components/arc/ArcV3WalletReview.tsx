"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { formatArcV3ReviewUnits, type ArcV3WalletReview } from "@/lib/arcV3WalletReview";

/** One fresh user decision per exact call. Closing, expiry or unmount never accepts. */
export function useArcV3WalletReview() {
  const [currentDialog, setCurrentDialog] = useState<{ request: ArcV3WalletReview; id: number } | null>(null);
  const sequence = useRef(0);
  const pending = useRef<{ request: ArcV3WalletReview; id: number; resolve: (accepted: boolean) => void } | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; const old = pending.current; pending.current = null; old?.resolve(false); };
  }, []);
  const decide = useCallback((id: number, accepted: boolean) => {
    const current = pending.current;
    if (!current || current.id !== id) return;
    pending.current = null;
    if (mounted.current) setCurrentDialog(null);
    current.resolve(accepted === true && BigInt(Math.floor(Date.now() / 1000)) < BigInt(current.request.expiresAt));
  }, []);
  const review = useCallback((next: ArcV3WalletReview): Promise<boolean> => {
    if (!mounted.current || pending.current || BigInt(Math.floor(Date.now() / 1000)) >= BigInt(next.expiresAt)) return Promise.resolve(false);
    return new Promise(resolve => { const id = ++sequence.current; pending.current = { request: next, id, resolve }; setCurrentDialog({ request: next, id }); });
  }, []);
  const cancel = useCallback(() => { if (pending.current) decide(pending.current.id, false); }, [decide]);
  return { review, cancel, dialog: currentDialog ? <ArcV3WalletReviewDialog key={currentDialog.id} request={currentDialog.request} onDecision={accepted => decide(currentDialog.id, accepted)} /> : null };
}

export function ArcV3WalletReviewDialog({ request, onDecision }: { request: ArcV3WalletReview; onDecision: (accepted: boolean) => void }) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Number(BigInt(request.expiresAt) - BigInt(Math.floor(Date.now() / 1000)))));
  const panel = useRef<HTMLDivElement>(null);
  const decide = useRef(onDecision);
  useEffect(() => { decide.current = onDecision; }, [onDecision]);
  useEffect(() => {
    const previous = document.activeElement;
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const timer = setInterval(() => {
      const left = BigInt(request.expiresAt) - BigInt(Math.floor(Date.now() / 1000));
      setSeconds(Math.max(0, Number(left)));
      if (left <= 0n) decide.current(false);
    }, 500);
    return () => {
      clearInterval(timer);
      if (previous instanceof HTMLElement && previous.isConnected && !previous.matches(":disabled") && previous !== document.body) previous.focus();
      else document.querySelector<HTMLElement>("[data-arc-v3-focus-target]")?.focus();
    };
  }, [request.fingerprint, request.expiresAt]);
  const amount = (raw: string, decimals: 6 | 18 = 6) => formatArcV3ReviewUnits(raw, decimals);
  const approval = request.approval; const launch = request.launch;
  return <div className="fixed inset-0 z-[100] flex items-center justify-center overflow-y-auto bg-black/80 p-3" onKeyDown={event => {
    if (event.key === "Escape") { event.preventDefault(); onDecision(false); }
    if (event.key === "Tab") {
      const focusable = panel.current?.querySelectorAll<HTMLElement>('button:not([disabled]),textarea,[tabindex="0"]');
      if (!focusable?.length) return;
      const first = focusable[0]; const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
  }}>
    <div ref={panel} role="dialog" aria-modal="true" aria-labelledby="arc-v3-wallet-title" aria-describedby="arc-v3-wallet-help" className="my-auto max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-white/15 bg-[#11121a] p-5 text-sm shadow-2xl sm:p-7">
      <div className="flex items-start justify-between gap-4"><div><p className="text-xs text-mut">Arc · chain 5042 · {seconds}s left</p><h2 id="arc-v3-wallet-title" className="mt-2 font-display text-xl text-white">{approval ? approval.action === "clear-allowance" ? "Clear existing allowance" : "Approve exact USDC allowance" : "Review your launch"}</h2></div><button type="button" onClick={() => onDecision(false)} className="rounded-lg border border-white/15 px-3 py-2 text-xs">Cancel</button></div>
      <p id="arc-v3-wallet-help" className="mt-3 text-xs leading-relaxed text-mut">Continue opens your wallet for this call only. Nothing is signed here. Each later call needs a separate review.</p>
      <dl className="mt-5 space-y-3">
        <Row label="Your account" value={request.account} /><Row label="Contract receiving this call" value={request.to} />
        {approval && <><Row label="Spender" value={approval.spender} /><Row label="New allowance" value={`${amount(approval.allowanceUsdcRaw)} USDC`} /></>}
        {launch && <>
          <Row label="Token" value={`${launch.name} (${launch.symbol})`} />
          <Row label="Opening buy" value={`${amount(launch.openingBuyUsdcRaw)} USDC`} />
          <Row label="Creation fee" value={`${amount(request.policy.creationFeeUsdcRaw)} USDC`} />
          <Row label="Simulated net tokens" value={amount(launch.quotedTokensOutRaw, 18)} />
          <Row label="Minimum net tokens" value={amount(launch.minimumTokensOutRaw, 18)} />
          <Row label="LP custody" value={launch.lpMode === "burn" ? "Burned permanently" : `Locked · ${launch.lockDurationSeconds} seconds`} />
          <Row label="Creator / launch tax" value={`${launch.creatorTaxBps / 100}% / ${launch.launchTaxBps / 100}%`} />
        </>}
        <Row label="Maximum network fee" value={`${amount(request.maximumNetworkFeeNativeRaw, 18)} USDC`} />
        <Row label="Native value sent" value="0 USDC" />
      </dl>
      <p className="mt-4 rounded-xl border border-warn/20 bg-warn/5 p-3 text-xs leading-relaxed text-mut">Gas and ERC-20 USDC use the same balance. The network-fee figure is a cap, not an extra token balance or a guaranteed charge.{approval && " An approved allowance can remain if you stop before launching; check and revoke unused allowance."}</p>
      <details className="mt-5 text-xs text-mut"><summary className="cursor-pointer text-white">Policy & exact transaction</summary><dl className="mt-4 space-y-3">
        <Row label="Platform trade / token fee" value={`${request.policy.tradeFeeBps / 100}% / ${request.policy.tokenFeeBps / 100}%`} />
        <Row label="Creator LP-fee share" value={`${request.policy.creatorLpFeeBps / 100}%`} />
        <Row label="Separate V3 pool fee" value="1%" /><Row label="Fee recipient" value={request.policy.feeRecipient} />
        <Row label="Reviewed policy" value={request.policy.reviewId} /><Row label="Pinned block" value={request.block.number} />
        <Row label="Gas limit" value={request.gasLimitRaw} />
        {launch && <><Row label="FDV start / end" value={`${amount(launch.startMarketCapUsdcRaw)} / ${amount(launch.endMarketCapUsdcRaw)} USDC`} /><Row label="Launch-tax duration" value={`${launch.launchTaxDurationSeconds} seconds`} /><Row label="Deadline (Unix seconds)" value={launch.deadline} /><label className="block">Exact metadata<textarea readOnly aria-label="Launch metadata" value={launch.metadataURI} className="input mt-2 h-20 !text-xs" /></label></>}
      </dl><label className="mt-4 block">Exact calldata<textarea readOnly aria-label="Exact Arc wallet calldata" value={request.data} className="input mt-2 h-28 font-mono !text-xs" /></label><p className="mt-3 break-all font-mono">Review fingerprint: {request.fingerprint}</p><p className="mt-2">A fingerprint detects changes; it is not a signature or audit.</p></details>
      <button type="button" disabled={seconds <= 0} onClick={() => onDecision(true)} className="btn-primary mt-6 w-full justify-center disabled:opacity-40">Continue in wallet</button>
    </div>
  </div>;
}
function Row({ label, value }: { label: string; value: string }) { return <div className="flex flex-wrap justify-between gap-x-5 gap-y-1"><dt className="text-mut">{label}</dt><dd className="min-w-0 max-w-full break-all text-right text-white">{value}</dd></div>; }
