"use client";
// The bundle's own trade history, newest first: every trade by one of the bundle's wallets (or the selected ones), with
// its tx link, side, amount, price, the bundle fee rate it paid and, for sells, the realized P&L at that wallet's
// average cost (lib/bundleDesk.ts walletLedger). CSV export of everything shown.
import { useMemo, useState } from "react";
import { ledgerCsv, type LedgerRow } from "@/lib/bundleDesk";
import { getChain } from "@/lib/chains";

const ARC_TX = `${getChain("arc-mainnet").explorer}/tx/`;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usd = (n: number) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString(undefined, { maximumFractionDigits: Math.abs(n) < 1 ? 4 : 2 })}`;
const tok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toFixed(2));
const ago = (t: number) => { const s = Math.max(0, Math.floor(Date.now() / 1000 - t)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86_400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86_400)}d`; };

/** `txBase`: the chain's tx link prefix (Arc by default); `valueLabel`: the value column's header ("USDC"; a chain quoted
 *  in another coin shows USD). */
export function BundleHistory({ rows, symbol, feePct, scope, txBase = ARC_TX, valueLabel = "USDC" }: { rows: LedgerRow[]; symbol: string; feePct: number; scope: string; txBase?: string; valueLabel?: string }) {
  const EXPLORER = txBase;
  const [shown, setShown] = useState(50);
  const view = useMemo(() => rows.slice(0, shown), [rows, shown]);
  if (!rows.length) return null;
  const exportCsv = () => {
    const url = URL.createObjectURL(new Blob([ledgerCsv(rows, symbol)], { type: "text/csv;charset=utf-8" }));
    const a = document.createElement("a"); a.href = url; a.download = `${symbol.toLowerCase()}-bundle-trades.csv`; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  return (
    <section className="glass overflow-hidden p-0">
      <div className="flex flex-wrap items-center gap-2 border-b border-white/[0.06] px-4 py-3">
        <h2 className="font-display text-[15px] font-bold">Bundle trades</h2>
        <span className="rounded-full bg-white/[0.06] px-2 py-0.5 font-mono text-[11px] text-mut">{rows.length}</span>
        <span className="text-[11px] text-mut">{scope}</span>
        <button onClick={exportCsv} className="ml-auto rounded-lg border border-white/10 px-2.5 py-1 text-[12px] text-fg hover:border-acc/40">Export CSV</button>
      </div>
      <div className="max-h-[420px] overflow-auto">
        <table className="w-full min-w-[640px] text-[12px]">
          <thead className="sticky top-0 bg-[rgb(var(--surface-rgb)/0.95)] text-[11px] text-mut backdrop-blur">
            <tr>
              <th className="px-3 py-2 text-left font-medium">When</th>
              <th className="px-2 py-2 text-left font-medium">Wallet</th>
              <th className="px-2 py-2 text-left font-medium">Side</th>
              <th className="px-2 py-2 text-right font-medium">Amount</th>
              <th className="px-2 py-2 text-right font-medium">{valueLabel}</th>
              <th className="px-2 py-2 text-right font-medium">Price</th>
              <th className="px-2 py-2 text-right font-medium" title="The bundle fee rate on this trade (its exact amount is in the wallet's fee transfer)">Fee</th>
              <th className="px-2 py-2 text-right font-medium" title="Sells: proceeds minus this wallet's average cost of the tokens sold">Realized P&amp;L</th>
              <th className="px-3 py-2 text-right font-medium">Tx</th>
            </tr>
          </thead>
          <tbody>
            {view.map((r, i) => (
              <tr key={`${r.txHash}:${r.trader}:${i}`} className="border-t border-white/[0.04]">
                <td className="px-3 py-1.5 text-mut" title={new Date(r.time * 1000).toLocaleString()}>{ago(r.time)}</td>
                <td className="px-2 py-1.5 font-mono">{short(r.trader)}</td>
                <td className={`px-2 py-1.5 font-semibold ${r.side === "buy" ? "text-up" : "text-down"}`}>{r.side}</td>
                <td className="px-2 py-1.5 text-right font-mono">{tok(r.tokenAmount)}</td>
                <td className="px-2 py-1.5 text-right font-mono">{usd(r.baseAmount)}</td>
                <td className="px-2 py-1.5 text-right font-mono text-mut">{r.price ? `$${r.price.toPrecision(4)}` : "-"}</td>
                <td className="px-2 py-1.5 text-right font-mono text-mut">≈{usd((r.baseAmount * feePct) / 100)}</td>
                <td className={`px-2 py-1.5 text-right font-mono ${r.realized == null ? "text-mut" : r.realized >= 0 ? "text-up" : "text-down"}`}>
                  {r.side === "sell" ? (r.realized == null ? "-" : `${usd(r.realized)}${r.realizedPct != null ? ` (${r.realizedPct >= 0 ? "+" : ""}${r.realizedPct.toFixed(1)}%)` : ""}`) : ""}
                </td>
                <td className="px-3 py-1.5 text-right"><a href={`${EXPLORER}${r.txHash}`} target="_blank" rel="noreferrer" title={r.txHash} className="font-mono text-mut underline decoration-dotted hover:text-acc">{r.txHash.slice(0, 8)}…</a></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rows.length > shown && <button onClick={() => setShown((n) => n + 100)} className="w-full border-t border-white/[0.06] py-2 text-[12px] text-mut hover:text-fg">Show more ({rows.length - shown})</button>}
    </section>
  );
}
