"use client";

import { useEffect, useRef, useState } from "react";
import { selectedArcV3ExecutionPolicy } from "@/lib/arcV3ExecutionPolicy";
import { prepareArcV3LaunchIntent } from "@/lib/arcV3LaunchIntent";
import type { ArcV3DraftInput } from "@/lib/arcV3Preparation";
import { useArcV3WalletReview } from "@/components/arc/ArcV3WalletReview";

/** Keep this mounted while editing: a submitted transaction's recovery context must survive.
 * Draft input cannot select a deployment. The client independently enforces the release. */
export function ArcV3LaunchAction({ input, reviewed }: { input: ArcV3DraftInput; reviewed: string | null }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [receipt, setReceipt] = useState<{ hash: string; token: string; pool: string } | null>(null);
  const [recovery, setRecovery] = useState(false);
  const active = useRef(false); const mounted = useRef(false); const generation = useRef(0);
  const operation = useRef<AbortController | null>(null);
  const { review, cancel, dialog } = useArcV3WalletReview();
  const policy = selectedArcV3ExecutionPolicy();
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; operation.current?.abort(); }; }, []);
  useEffect(() => { generation.current++; operation.current?.abort(); cancel(); }, [input, reviewed, cancel]);
  async function launch() {
    if (active.current || recovery || receipt || !reviewed || !selectedArcV3ExecutionPolicy()) return;
    active.current = true; setBusy(true); setMessage("");
    const controller = new AbortController(); operation.current = controller;
    const version = generation.current;
    try {
      const intent = prepareArcV3LaunchIntent(input);
      // Load wallet integrations only after explicit user action and a local release selection.
      const client = await import("@/lib/client/arcLaunch");
      if (!mounted.current || version !== generation.current) return;
      setMessage("Checking the connected wallet and reviewed deployment. Each transaction needs your review.");
      const result = await client.launchArcV3Client("arc-mainnet", intent.clientParameters, async request => {
        if (!mounted.current || version !== generation.current) return false;
        const accepted = await review(request);
        return accepted && mounted.current && version === generation.current;
      }, controller.signal);
      if (mounted.current) { setReceipt({ hash: result.txHash, token: result.token, pool: result.pool }); setMessage("Launch receipt and own registry verified. No additional launch was submitted."); }
    } catch (error) {
      if (mounted.current) {
        const submitted = !!error && typeof error === "object" && ("launchTxHash" in error || "approvalTxHashes" in error);
        setRecovery(submitted);
        setMessage(error instanceof Error ? error.message : "Launch was not verified. Check your wallet activity before retrying.");
      }
    } finally { active.current = false; if (operation.current === controller) operation.current = null; if (mounted.current) setBusy(false); }
  }
  return <section aria-label="Arc V3 wallet launch" tabIndex={-1} data-arc-v3-focus-target="" className="mt-5 rounded-xl border border-white/10 p-4 text-xs">
    <div className="flex items-center justify-between gap-3"><h2 className="font-medium text-white">Mainnet launch</h2><span className="text-mut">{policy ? "Review required" : "Not released"}</span></div>
    {!policy && <p className="mt-2 leading-relaxed text-mut">Waiting for our verified deployment and approved fee policy. No wallet request is available yet.</p>}
    {policy && <p className="mt-2 leading-relaxed text-mut">Use your connected Arc wallet. Review the exact allowance, fees and protected output before each signature.</p>}
    <button type="button" disabled={!policy || !reviewed || busy || recovery || !!receipt} onClick={launch} className="btn-primary mt-4 w-full justify-center disabled:opacity-40">{busy ? "Wallet workflow in progress…" : receipt ? "Launch verified" : "Check & review launch"}</button>
    {busy && <><button type="button" className="mt-3 text-mut underline" onClick={() => { operation.current?.abort(); cancel(); }}>Stop new wallet requests</button><p className="mt-2 text-mut">An already-open wallet prompt or submitted transaction cannot be cancelled here.</p></>}
    {message && <p role={recovery ? "alert" : "status"} className="mt-3 break-words leading-relaxed text-mut">{message}</p>}
    {recovery && <p className="mt-2 leading-relaxed text-warn">Automatic retry is disabled. Verify the submitted hashes and any remaining allowance before starting another launch.</p>}
    {receipt && <dl className="mt-3 space-y-2 break-all text-mut"><div><dt>Transaction</dt><dd>{receipt.hash}</dd></div><div><dt>Token</dt><dd>{receipt.token}</dd></div><div><dt>Pool</dt><dd>{receipt.pool}</dd></div></dl>}
    {dialog}
  </section>;
}
