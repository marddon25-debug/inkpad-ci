"use client";
// StarkTools balance checker: up to 500 wallets, STRK / ETH / USDC and one token of the user's choice, read through
// the multicall (lib/starknet/starktools/balances.ts). Read-only, no wallet needed. The list (addresses only) is kept
// in this browser so a reload shows it again; CSV in and out carries addresses and amounts only.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { CORE_TOKENS } from "@/lib/starknet/constants";
import { fmtWei, shortAddr } from "@/lib/format";
import { parseAddressList, MAX_ADDRESSES } from "@/lib/starknet/starktools/addresses";
import { balanceReads, balanceRows, balancesCsv, sortRows, totals, type BalRow, type BalToken } from "@/lib/starknet/starktools/balances";
import { balanceRoundTrips } from "@/lib/starknet/starktools/multicall";
import { downloadText, loadSavedList, readTokenMeta, readViews, saveList } from "@/lib/client/starktools";

const BASE: BalToken[] = CORE_TOKENS.filter((t) => ["STRK", "ETH", "USDC"].includes(t.symbol)).map((t) => ({ address: t.address, symbol: t.symbol, decimals: t.decimals }));

export function BalanceChecker() {
  const [text, setText] = useState("");
  const [tokenAddr, setTokenAddr] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [res, setRes] = useState<{ tokens: BalToken[]; rows: BalRow[]; at: number } | null>(null);
  const [sortBy, setSortBy] = useState<number | null>(null);
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => { const s = loadSavedList(); if (s) setText(s); }, []);
  const parsed = useMemo(() => parseAddressList(text), [text]);

  async function run() {
    setErr(""); setRes(null);
    if (parsed.refused) return setErr(parsed.refused);
    if (!parsed.addresses.length) return setErr("Paste at least one Starknet address.");
    setBusy(true);
    try {
      const tokens = [...BASE];
      if (tokenAddr.trim()) {
        const t = await readTokenMeta(tokenAddr);
        if (!t) throw new Error("Not a token STARKPad can read. Check the address.");
        if (!tokens.some((x) => BigInt(x.address) === BigInt(t.address))) tokens.push(t);
      }
      const rets = await readViews(balanceReads(parsed.addresses, tokens));
      setRes({ tokens, rows: balanceRows(parsed.addresses, tokens, rets), at: Date.now() });
      saveList(parsed.addresses);
    } catch (e) { setErr((e as Error).message || "Could not read the balances. Try again."); } finally { setBusy(false); }
  }

  const rows = useMemo(() => (res ? sortRows(res.rows, sortBy) : []), [res, sortBy]);
  const sums = useMemo(() => (res ? totals(res.rows, res.tokens) : []), [res]);
  const unread = res ? res.rows.filter((r) => r.raws.some((v) => v === null)).length : 0;
  const n = parsed.addresses.length;

  return (
    <div className="space-y-3" data-starktool="balances">
      <label className="block text-xs font-semibold" htmlFor="st-bal-list">Wallets, one per line (or import a CSV)</label>
      <textarea id="st-bal-list" className="input min-h-32 w-full font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" />
      <div className="flex flex-wrap items-center gap-2 text-[11px] text-mut">
        <span>{n} of {MAX_ADDRESSES} wallets{parsed.duplicates ? ` · ${parsed.duplicates} repeats left out` : ""}{parsed.bad.length ? ` · ${parsed.bad.length} lines skipped (first: line ${parsed.bad[0].line})` : ""}</span>
        <button type="button" className="btn-ghost btn-sm" onClick={() => file.current?.click()}>Import CSV</button>
        <input ref={file} type="file" accept=".csv,.txt,text/csv,text/plain" className="hidden" aria-label="Import a CSV of addresses"
          onChange={async (e) => { const f = e.target.files?.[0]; e.target.value = ""; if (f) setText(await f.text().catch(() => "")); }} />
      </div>
      {parsed.refused && <p role="alert" className="text-[12px] text-danger">{parsed.refused}</p>}
      <label className="block text-xs font-semibold" htmlFor="st-bal-token">Token (optional)</label>
      <input id="st-bal-token" className="input w-full font-mono text-[12px]" value={tokenAddr} onChange={(e) => setTokenAddr(e.target.value.trim())} placeholder="0x… any Starknet token" autoComplete="off" />
      {n > 0 && <p className="text-[11px] text-mut">One read per 50 wallets per token: {balanceRoundTrips(n, BASE.length + (tokenAddr ? 1 : 0))} requests.</p>}
      <button type="button" className="btn-primary min-h-[44px] w-full disabled:opacity-40" disabled={busy || !n || !!parsed.refused} onClick={() => void run()}>{busy ? "Reading…" : `Check ${n || ""} wallet${n === 1 ? "" : "s"}`}</button>
      {err && <p role="alert" className="text-[12px] text-danger">{err}</p>}
      {res && (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {res.tokens.map((t, k) => (
              <div key={t.address} className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-3 py-2">
                <p className="text-[10px] uppercase tracking-wide text-mut">Total {t.symbol}</p>
                <p className="num text-sm font-semibold">{sums[k].unread === res.rows.length ? "-" : `${sums[k].unread ? "at least " : ""}${fmtWei(sums[k].raw, t.decimals)}`}</p>
              </div>
            ))}
          </div>
          {unread > 0 && <p className="text-[11px] text-warn">{unread} wallet{unread === 1 ? "" : "s"} had a balance the network did not answer: shown as "-". Check again to retry.</p>}
          <div className="max-h-[28rem] overflow-auto rounded-xl border border-white/[0.07]">
            <table className="w-full text-[12px]">
              <caption className="sr-only">Balances per wallet</caption>
              <thead className="sticky top-0 bg-[#0c0c4f] text-left text-mut">
                <tr>
                  <th scope="col" className="px-3 py-2">Wallet</th>
                  {res.tokens.map((t, k) => (
                    <th key={t.address} scope="col" className="px-3 py-2 text-right" aria-sort={sortBy === k ? "descending" : "none"}>
                      <button type="button" className={clsx("min-h-[32px] hover:text-fg", sortBy === k && "text-fg")} onClick={() => setSortBy(sortBy === k ? null : k)}>{t.symbol}</button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.05]">
                {rows.map((r) => (
                  <tr key={r.address}>
                    <td className="num px-3 py-1.5 text-fg/80" title={r.address}>{shortAddr(r.address)}</td>
                    {r.raws.map((v, k) => <td key={k} className="num px-3 py-1.5 text-right">{fmtWei(v, res.tokens[k].decimals)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-ghost btn-sm" onClick={() => downloadText(`starkpad-balances-${res.rows.length}.csv`, balancesCsv(rows, res.tokens))}>Export CSV</button>
            <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void run()}>Check again</button>
          </div>
        </div>
      )}
    </div>
  );
}
