"use client";
// The bulk-send run, shared by STARKPad's Tools and the /tools Starknet suite: one plan ("N recipients in K
// transactions"), pre-checks (balance + network fee, duplicates), then the transactions signed back to back with a
// progress bar. Each one is dry-run first (shrunk or a refused recipient skipped), counted only after its receipt, and
// a stopped run resumes from the receipts without paying anyone twice (lib/client/starknetBulk.ts).
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits } from "@/lib/client/starknetTx";
import { prepareRun, quoteBulk, resumeState, sendBulk, erc20Balance, STRK_TOKEN, type BulkQuote } from "@/lib/client/starknetBulk";
import { mergeDuplicates, type BulkReport, type ChunkProgress, type KeyedRow } from "@/lib/starknet/bulkPlan";
import type { BulkRow } from "@/lib/starknet/bulkSend";
import { voyager } from "@/lib/starknet/constants";
import { shortAddr } from "@/lib/format";

export interface BulkTok { address: string; symbol: string; decimals: number }

/** One CSV cell: no line breaks or commas, and never read as a spreadsheet formula (= + - @ tab CR lead). */
export function csvCell(v: string): string {
  const t = String(v).replace(/[\r\n,]+/g, " ").trim();
  return /^[=+\-@\t]/.test(t) ? `'${t}` : t;
}

function seen(rows: readonly KeyedRow[], prior: { paid: ReadonlySet<string>; unknown: { keys: string[] }[] }) {
  const keys = new Set(rows.filter((r) => prior.paid.has(r.key)).map((r) => r.key));
  const pend = new Set(prior.unknown.flatMap((c) => c.keys));
  return { paid: keys.size, unknown: rows.filter((r) => pend.has(r.key)).length, keys };
}

function download(name: string, text: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1_000);
}

export function BulkRun({ tok, rows: input, duplicates, disabled, blockedLabel, onFinished }: { tok: BulkTok; rows: BulkRow[]; duplicates: number; disabled?: boolean; blockedLabel?: string; onFinished?: (r: BulkReport<KeyedRow>) => void }) {
  const { conn, address } = useStarknetWallet();
  const [merge, setMerge] = useState(true);
  const rows = useMemo(() => (merge ? mergeDuplicates(input).rows : input), [input, merge]);
  const total = useMemo(() => rows.reduce((a, r) => a + r.raw, 0n), [rows]);
  const isStrk = BigInt(tok.address) === BigInt(STRK_TOKEN);
  const run = useMemo(() => (address && rows.length ? prepareRun(tok.address, address, rows) : null), [tok.address, address, rows]);

  // the plan: size per transaction (measured per account class, confirmed by a dry run), fee, balances, prior receipts
  const [quote, setQuote] = useState<BulkQuote | null>(null);
  const [bal, setBal] = useState<{ tok: bigint | null; strk: bigint | null } | null>(null);
  const [already, setAlready] = useState<{ paid: number; unknown: number; keys: ReadonlySet<string> }>({ paid: 0, unknown: 0, keys: new Set() });
  useEffect(() => {
    setQuote(null); setBal(null); setAlready({ paid: 0, unknown: 0, keys: new Set() });
    if (!address || !run) return;
    let live = true;
    const t = setTimeout(async () => {
      const [q, b, s, prior] = await Promise.all([quoteBulk(address, tok.address, run.rows), erc20Balance(tok.address, address), isStrk ? null : erc20Balance(STRK_TOKEN, address), resumeState(run, address)]);
      if (!live) return;
      setQuote(q); setBal({ tok: b, strk: isStrk ? b : s });
      setAlready(seen(run.rows, prior));
    }, 500);
    return () => { live = false; clearTimeout(t); };
  }, [address, run, tok.address, isStrk]);

  // what is still to send: rows a receipt hasn't paid yet, and the fee for just those transactions (a resume is gated on
  // the rest, not on the whole list)
  const leftRaw = useMemo(() => (run ? run.rows.filter((r) => !already.keys.has(r.key)).reduce((a, r) => a + r.raw, 0n) : total), [run, already.keys, total]);
  const leftRows = run ? run.rows.length - already.keys.size : rows.length;
  const perTxFee = quote ? quote.feePerTx : null;
  const fee = quote && perTxFee !== null ? perTxFee * BigInt(Math.ceil(Math.max(0, leftRows) / Math.max(1, quote.perTx))) : quote?.fee ?? null;
  const short = !bal || bal.tok === null ? null
    : isStrk ? (bal.tok < leftRaw + (fee ?? 0n) ? `Not enough STRK: needs ${fmtUnits(leftRaw + (fee ?? 0n), 18, 4)} with the network fee` : null)
    : bal.tok < leftRaw ? `Not enough ${tok.symbol}` : bal.strk !== null && fee !== null && bal.strk < fee ? "Not enough STRK for the network fee" : null;

  const [busy, setBusy] = useState(false);
  const [prog, setProg] = useState<ChunkProgress | null>(null);
  const [report, setReport] = useState<BulkReport<KeyedRow> | null>(null);
  useEffect(() => setReport(null), [run]);

  const inflight = useRef(false); // set synchronously: a double click in one frame sees it before `busy` re-renders
  async function go() {
    if (!conn || !run || !quote || busy || inflight.current) return;
    inflight.current = true;
    setBusy(true); setReport(null);
    try {
      const r = await sendBulk(conn, tok.address, run, quote.perTx, setProg);
      setReport(r);
      onFinished?.(r);
      const prior = await resumeState(run, address ?? undefined);
      setAlready(seen(run.rows, prior));
    } finally { inflight.current = false; setBusy(false); setProg(null); }
  }

  const left = leftRows;
  const txs = quote ? Math.ceil(Math.max(0, left) / quote.perTx) : null;
  const pct = prog ? Math.round((prog.paid / Math.max(1, prog.total)) * 100) : 0;
  const ready = !!conn && !!quote && !quote.error && !short && left > 0 && !already.unknown && !disabled;
  const label = !conn ? "Connect your wallet" : disabled ? blockedLabel ?? "Not ready" : busy ? (prog?.state === "sign" ? `Confirm transaction ${prog.chunk + 1} in your wallet` : prog?.state === "landing" ? `Waiting for transaction ${prog.chunk + 1}` : "Checking…")
    : !rows.length ? "Paste the recipients" : !quote ? "Planning…" : quote.error ? "Can't send this list" : short ? short : already.unknown ? "Waiting for an earlier transaction" : left <= 0 ? "Everyone is paid" : already.paid ? `Send to the ${left} not yet paid` : `Send to ${rows.length} wallets`;

  return (
    <div className="space-y-2" data-testid="sn-bulk-run">
      {duplicates > 0 && (
        <label className="flex items-center gap-2 text-[11px] text-mut">
          <input type="checkbox" checked={merge} onChange={(e) => setMerge(e.target.checked)} />
          Merge repeated addresses into one transfer ({duplicates} repeat{duplicates === 1 ? "" : "s"}); off: each line is paid
        </label>
      )}
      {rows.length > 0 && (
        <p className="text-[11px] text-mut" data-testid="sn-bulk-plan">
          <b className="text-fg">{rows.length} recipient{rows.length === 1 ? "" : "s"} in {txs ?? "-"} transaction{txs === 1 ? "" : "s"}</b>
          {" · "}{fmtUnits(total, tok.decimals, 6)} {tok.symbol}
          {" · network fee about "}{fee === null ? "-" : `${fmtUnits(fee, 18, 4)} STRK`}
          {quote && ` · up to ${quote.perTx} per transaction for this wallet`}
          {already.paid > 0 && ` · ${already.paid} already paid`}
        </p>
      )}
      {quote?.error && <p role="alert" className="text-[11px] text-danger">{quote.error}</p>}
      <button type="button" className="btn-primary min-h-[44px] w-full disabled:opacity-40" disabled={!ready || busy} onClick={() => void go()}>{label}</button>
      {busy && prog && (
        <div aria-label="Progress" className="space-y-1">
          <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.08]"><div className="h-full bg-[#3ee08f] transition-all" style={{ width: `${pct}%` }} /></div>
          <p className="text-[11px] text-mut">{prog.paid} of {prog.total} paid · transaction {prog.chunk + 1}</p>
        </div>
      )}
      {report && <BulkReportView report={report} tok={tok} onResume={left > 0 && !already.unknown ? () => void go() : undefined} />}
    </div>
  );
}

function BulkReportView({ report: r, tok, onResume }: { report: BulkReport<KeyedRow>; tok: BulkTok; onResume?: () => void }) {
  const all = r.paid.length + r.unpaid.length + r.unknown.length + r.rejected.length;
  const csv = () => download("starknet-bulk-results.csv", ["to,amount,status,reason", ...r.paid.map((x) => `${x.to},${fmtUnits(x.raw, tok.decimals, tok.decimals)},paid,`), ...r.unknown.map((x) => `${x.to},${fmtUnits(x.raw, tok.decimals, tok.decimals)},waiting for receipt,`), ...r.unpaid.map((x) => `${x.to},${fmtUnits(x.raw, tok.decimals, tok.decimals)},not paid,${csvCell(r.failure?.reason ?? "")}`), ...r.rejected.map((x) => `${x.row.to},${fmtUnits(x.row.raw, tok.decimals, tok.decimals)},skipped,${csvCell(x.reason.slice(0, 120))}`)].join("\n"));
  const ok = !r.failure && !r.rejected.length;
  return (
    <div className={clsx("space-y-1.5 rounded-xl border px-3 py-2 text-[11px]", ok ? "border-up/25" : "border-warn/40")} data-testid="sn-bulk-report">
      <p className="text-[12px]"><b>{r.paid.length} of {all} paid</b>{ok ? " (all landed)." : "."}</p>
      {r.txs.length > 0 && <p className="text-mut">{r.txs.map((t, i) => <a key={t.hash} href={voyager("tx", t.hash)} target="_blank" rel="noreferrer" className="mr-2 underline decoration-dotted">transaction {i + 1} ({t.count})</a>)}</p>}
      {r.failure && <p className="text-danger">Stopped: {r.failure.cancelled ? "cancelled in the wallet" : r.failure.reason}{r.failure.hash && <> · <a href={voyager("tx", r.failure.hash)} target="_blank" rel="noreferrer" className="underline">tx</a></>}</p>}
      {r.unknown.length > 0 && <p className="text-warn">{r.unknown.length} waiting for their receipt: they will not be sent again; check back before resuming.</p>}
      {r.unpaid.length > 0 && <p className="text-mut">Not paid ({r.unpaid.length}): {r.unpaid.slice(0, 8).map((x) => shortAddr(x.to)).join(", ")}{r.unpaid.length > 8 ? ` and ${r.unpaid.length - 8} more` : ""}</p>}
      {r.rejected.length > 0 && <p className="text-warn">Skipped, the network refuses a transfer to them ({r.rejected.length}): {r.rejected.slice(0, 8).map((x) => shortAddr(x.row.to)).join(", ")}</p>}
      <div className="flex flex-wrap gap-2">
        {onResume && (r.unpaid.length > 0) && <button type="button" className="btn-ghost btn-sm" onClick={onResume}>Send to the {r.unpaid.length} not paid</button>}
        <button type="button" className="btn-ghost btn-sm" onClick={csv}>Export results CSV</button>
      </div>
    </div>
  );
}
