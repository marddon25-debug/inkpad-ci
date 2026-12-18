"use client";

import { useState } from "react";
import { loadArcV3Draft } from "@/lib/arcV3DraftStorage";
import type { ArcV3DraftInput } from "@/lib/arcV3Preparation";

/** Portable drafts contain user inputs, never trusted calculations or release approval. */
export function ArcV3DraftImport({ onImport }: { onImport: (input: ArcV3DraftInput) => void }) {
  const [json, setJson] = useState("");
  const [error, setError] = useState("");
  function restore() {
    try {
      const restored = loadArcV3Draft(json);
      onImport(restored.input);
      setJson(""); setError("");
    } catch {
      setError("This is not a valid Arc V3 draft. Check its fields and 40 KB limit; your current draft was kept.");
    }
  }
  return <details className="rounded-xl border border-white/10 p-3">
    <summary className="cursor-pointer text-xs text-mut">Import a V3 draft</summary>
    <div className="mt-4 space-y-3">
      <label htmlFor="v3-import-json" className="label">Exported draft JSON</label>
      <textarea id="v3-import-json" value={json} onChange={event => { setJson(event.target.value); setError(""); }}
        className="input h-36 !text-xs font-mono" maxLength={40_000} autoComplete="off" spellCheck={false}
        placeholder="Paste your exported Arc V3 draft" aria-invalid={!!error} aria-describedby="v3-import-hint" />
      <p id="v3-import-hint" className="text-xs leading-relaxed text-mut">Move a draft between previews or devices. Inputs only; saved calculations are rechecked. Never paste keys or seed phrases.</p>
      {error && <p role="alert" className="text-xs text-down">{error}</p>}
      <button type="button" onClick={restore} disabled={!json} className="w-full rounded-lg border border-white/10 px-3 py-2.5 text-xs disabled:opacity-40">Import & replace draft fields</button>
    </div>
  </details>;
}
