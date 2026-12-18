"use client";
import type { BundleRowText } from "@/lib/move/launchForm";

/** Up to `max` bundled launch buys: recipient + native amount rows. The creator pays every row in
 *  the launch transaction and each recipient receives its tokens; the panels price the rows exactly
 *  (in order, after the opening buy) and show what each recipient gets. */
export function BundleEditor({
  rows, setRows, max, native, disabled, quotes,
}: {
  rows: BundleRowText[];
  setRows: (rows: BundleRowText[]) => void;
  max: number;
  native: string;
  disabled?: boolean;
  /** Per row (same index), what the recipient gets, or "" while unpriced. */
  quotes?: string[];
}) {
  const set = (i: number, k: keyof BundleRowText, v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v.trim() } : r)));
  return (
    <div className="space-y-1.5">
      {rows.map((r, i) => (
        <div key={i} className="space-y-0.5">
          <div className="flex gap-1.5">
            <input className="input flex-1 font-mono text-[11px]" placeholder={`Recipient ${i + 1} (0x…)`} value={r.recipient} disabled={disabled} spellCheck={false} autoComplete="off"
              onChange={(e) => set(i, "recipient", e.target.value)} aria-label={`Bundled buy ${i + 1} recipient`} />
            <input className="input w-24 text-xs" inputMode="decimal" placeholder={native} value={r.amount} disabled={disabled} autoComplete="off"
              onChange={(e) => set(i, "amount", e.target.value)} aria-label={`Bundled buy ${i + 1} amount in ${native}`} />
            <button type="button" className="btn-ghost btn-sm px-2" disabled={disabled} onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove bundled buy ${i + 1}`}>×</button>
          </div>
          {quotes?.[i] && <span className="block pl-1 text-[11px] text-mut">{quotes[i]}</span>}
        </div>
      ))}
      <button type="button" className="text-[11px] text-acc hover:underline disabled:opacity-50" disabled={disabled || rows.length >= max}
        onClick={() => setRows([...rows, { recipient: "", amount: "" }])}>
        + Add a bundled buy {rows.length >= max ? `(max ${max})` : ""}
      </button>
    </div>
  );
}
