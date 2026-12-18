"use client";
import { useState } from "react";
// Arc v4 bundle editor: wallet + amount rows (USDC or % of a total). The parent launches with
// initialBuyUsdc = the total, then sends the tokens with lib/client/arcBundleSend.ts.
import { formatUnits } from "viem";
import type { ArcBundleRow, ArcBundleLeg } from "@/lib/arcBundle";
import { parseBulkWallets, getArcBundleFeeBps } from "@/lib/arcBundle";
import type { LegStatus } from "@/lib/client/arcBundleSend";
import { fmtWei } from "@/lib/format";
import { RecipientCheck } from "@/components/RecipientCheck";

export function ArcBundle({ rows, setRows, pct, setPct, total, setTotal, sum, error, fee, run, onRetry, disabled, atomic }: {
  rows: ArcBundleRow[]; setRows: (r: ArcBundleRow[]) => void;
  pct: boolean; setPct: (v: boolean) => void;
  total: string; setTotal: (v: string) => void;
  sum: bigint | null; error: string | null; fee?: bigint | null;
  run?: { legs: ArcBundleLeg[]; status: LegStatus[] } | null; onRetry?: () => void; disabled?: boolean;
  // Dyn launcher: the launch, the opening buy and every transfer are ONE transaction
  // (launchAndBundle) - one on-chain buyer, split pro-rata. Changes the copy only.
  atomic?: boolean;
}) {
  const edit = (i: number, k: keyof ArcBundleRow, v: string) => setRows(rows.map((r, j) => (j === i ? { ...r, [k]: v } : r)));
  return (
    <div className="mt-3 space-y-2 text-[11px]">
      <div className="flex items-center gap-2 text-mut">
        <button type="button" className={pct ? "text-mut" : "text-acc font-semibold"} onClick={() => setPct(false)}>USDC each</button>
        <button type="button" className={pct ? "text-acc font-semibold" : "text-mut"} onClick={() => setPct(true)}>% split</button>
        {pct && <input className="input w-28 font-mono" inputMode="decimal" value={total} onChange={(e) => setTotal(e.target.value)} aria-label="Bundle total USDC" placeholder="Total USDC" />}
      </div>
      {rows.map((r, i) => (
        <div key={i} className="flex gap-2">
          <input className="input flex-1 font-mono" value={r.address} disabled={disabled} onChange={(e) => edit(i, "address", e.target.value)} placeholder="0x… wallet" aria-label={`Bundle wallet ${i + 1}`} />
          <input className="input w-24 font-mono" inputMode="decimal" value={r.amount} disabled={disabled} onChange={(e) => edit(i, "amount", e.target.value)} placeholder={pct ? "%" : "USDC"} aria-label={`Bundle amount ${i + 1}`} />
          {run && <span className={run.status[i] === "failed" ? "text-danger" : "text-mut"}>{fmtWei(run.legs[i]?.tokens ?? 0n, 18)} · {run.status[i]}</span>}
          {!run && <button type="button" className="text-mut" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label="Remove wallet">×</button>}
        </div>
      ))}
      <RecipientCheck addresses={rows.map((r) => r.address)} chainId={5042} />
      {!run && rows.length < 200 && <button type="button" className="text-acc" onClick={() => setRows([...rows, { address: "", amount: "" }])}>+ wallet</button>}
      {!run && <BulkAdd onAdd={(add) => setRows([...rows.filter((r) => r.address || r.amount), ...add].slice(0, 200))} pct={pct} />}
      <div className={error ? "text-danger" : "text-mut"}>
        {error ?? (atomic
          ? `Total ${sum === null ? "-" : formatUnits(sum, 6)} USDC. One atomic launch buy, split across your wallets in the same transaction.`
          : `Total ${sum === null ? "-" : formatUnits(sum, 6)} USDC. Bought in the launch transaction, then sent to these wallets.`)}
      </div>
      {!atomic && <div className={run && run.status[run.legs.length] === "failed" ? "text-danger" : "text-mut"}>Bundle fee {getArcBundleFeeBps() / 100}%: {fee == null ? "-" : formatUnits(fee, 6)} USDC</div>}
      {run && run.status.includes("failed") && <button type="button" className="text-acc font-semibold" onClick={onRetry}>Retry failed transfers</button>}
    </div>
  );
}

function BulkAdd({ onAdd, pct }: { onAdd: (rows: ArcBundleRow[]) => void; pct: boolean }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [each, setEach] = useState("");
  const [bad, setBad] = useState<string[]>([]);
  if (!open) return <button type="button" className="ml-3 text-acc" onClick={() => setOpen(true)}>Paste many</button>;
  return (
    <div className="space-y-1.5">
      <textarea className="input h-24 w-full font-mono" value={text} onChange={(e) => setText(e.target.value)} placeholder={"0xwallet amount\n0xwallet amount"} aria-label="Paste wallets, one per line" />
      <div className="flex items-center gap-2">
        <input className="input w-28 font-mono" inputMode="decimal" value={each} onChange={(e) => setEach(e.target.value)} placeholder={pct ? "% each" : "USDC each"} aria-label="Amount for lines without one" />
        <button type="button" className="text-acc font-semibold" onClick={() => {
          const r = parseBulkWallets(text, each.trim());
          setBad(r.bad);
          if (r.rows.length) { onAdd(r.rows); if (!r.bad.length) { setText(""); setOpen(false); } }
        }}>Add</button>
        <button type="button" className="text-mut" onClick={() => setOpen(false)}>Cancel</button>
      </div>
      {bad.length > 0 && <div className="text-danger">{bad.length} line{bad.length === 1 ? "" : "s"} skipped: {bad.slice(0, 3).join(" | ")}</div>}
    </div>
  );
}
