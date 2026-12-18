"use client";

import { useMemo, useState } from "react";
import { prepareArcV3LaunchIntent } from "@/lib/arcV3LaunchIntent";
import type { ArcV3DraftInput } from "@/lib/arcV3Preparation";

/** A reviewed parameter mapping, never calldata or wallet authorization. */
export function ArcV3IntentReview({ input }: { input: ArcV3DraftInput }) {
  const [showJson, setShowJson] = useState(false);
  const result = useMemo(() => {
    try { return { intent: prepareArcV3LaunchIntent(input), error: "" }; }
    catch (error) { return { intent: null, error: error instanceof Error ? error.message : "This draft cannot map to the V3 launch client yet." }; }
  }, [input]);
  const intent = result.intent;
  return <details className="border-t border-white/10 pt-4 text-xs text-mut">
    <summary className="cursor-pointer text-sm text-white">Launch parameters <span className="text-xs text-mut">· not a transaction</span></summary>
    <div className="mt-4 space-y-4">
      {!intent ? <p role="alert" className="rounded-lg border border-warn/20 p-3 leading-relaxed">{result.error} Your draft is unchanged.</p> : <>
        <p className="leading-relaxed">Client-compatible fields, checked in both token orderings. No wallet, deployment or quote is bound to this review.</p>
        <dl className="space-y-2">
          <Row label="Token" value={`${intent.clientParameters.name} · ${intent.clientParameters.symbol}`} />
          <Row label="FDV range" value={`${intent.clientParameters.startMarketCapUsdc} → ${intent.clientParameters.endMarketCapUsdc} USDC`} />
          <Row label="Opening buy" value={`${intent.clientParameters.initialBuyUsdc} USDC`} />
          <Row label="Effective lock" value={intent.clientParameters.lpMode === 1 ? "None · permanent burn" : `${intent.clientParameters.lockDuration} seconds`} />
          <Row label="Default tolerance" value={`${intent.clientParameters.slippageBps / 100}% · not a fee`} />
          <Row label="Executable quote" value="None" />
        </dl>
        {intent.normalizations.some(row => row.changed) && <div className="rounded-lg border border-white/10 p-3"><p className="mb-2 text-white">Adjusted client fields</p><ul className="list-disc space-y-2 pl-4">{intent.normalizations.filter(row => row.changed).map(row => <li key={row.field} className="break-words leading-relaxed">{row.explanation}</li>)}</ul></div>}
        <p className="leading-relaxed">Actual addresses, fee policy, gas reserve and a fresh net-output quote still need verification. Editing any field clears this review.</p>
        <button type="button" className="underline" aria-expanded={showJson} onClick={() => setShowJson(value => !value)}>{showJson ? "Hide" : "View"} parameter JSON</button>
        {showJson && <><textarea aria-label="Unbound V3 launch parameter JSON" readOnly value={JSON.stringify(intent, null, 2)} className="input h-52 !text-xs font-mono" /><p className="leading-relaxed">The fingerprint detects changed inputs; it is not approval. This parameter export is separate from the portable draft.</p></>}
      </>}
    </div>
  </details>;
}
function Row({ label, value }: { label: string; value: string }) { return <div className="flex flex-wrap justify-between gap-x-4 gap-y-1"><dt>{label}</dt><dd className="min-w-0 break-words text-white">{value}</dd></div>; }
