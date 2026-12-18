"use client";
// "Your launches" under each StarkTools launch tool: every launch the connected wallet made with the tool (kept in this
// browser, lib/starknet/launchRecords.ts), and for the one opened: what each opening wallet bought and holds now, the
// creator fees waiting with one Claim, and the next steps (token page, bundle manager, CSV). Balances are read when a
// launch is opened or Refresh is pressed, never on a timer (RPC budget). Nothing here moves funds except Claim.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { downloadText, readViews } from "@/lib/client/starktools";
import { shortAddr } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { RECORDS_KEY, launchState, readRecords, recordsFor, walletsCsv, type LaunchPadKind, type LaunchRecord, type LaunchState } from "@/lib/starknet/launchRecords";
import { balanceReads, balanceRows } from "@/lib/starknet/starktools/balances";
import { claimable, feeAmounts, useCreatorFees } from "../useCreatorFees";

const pct = (raw: bigint, decimals: number) => (Number(raw) / 10 ** decimals / 1e9) * 100; // every tool launch: 1B supply
const amt = (raw: bigint | null, decimals: number) => (raw === null ? "-" : (Number(raw) / 10 ** decimals).toLocaleString("en-US", { maximumFractionDigits: 0 }));

/** The saved launches (read after mount: storage is browser-only). */
export function useLaunchRecords(): [LaunchRecord[], (r: LaunchRecord[]) => void] {
  const [list, setList] = useState<LaunchRecord[]>([]);
  useEffect(() => { try { setList(readRecords(localStorage.getItem(RECORDS_KEY))); } catch { /* storage off */ } }, []);
  const save = useCallback((r: LaunchRecord[]) => { setList(r); try { localStorage.setItem(RECORDS_KEY, JSON.stringify(r)); } catch { /* full or off */ } }, []);
  return [list, save];
}

export function LaunchManager({ kind, list }: { kind: LaunchPadKind; list: LaunchRecord[] }) {
  const { address } = useStarknetWallet();
  const mine = recordsFor(list, address, kind);
  const [open, setOpen] = useState<string | null>(null);
  if (!mine.length) return null;
  return (
    <section className="space-y-2 border-t border-white/10 pt-3" aria-labelledby={`lm-${kind}`} data-launch-manager={kind}>
      <h3 id={`lm-${kind}`} className="text-[11px] font-semibold uppercase tracking-wide text-mut">Your launches</h3>
      <ul className="space-y-2">
        {mine.map((r) => (
          <li key={r.token} className="rounded-xl border border-white/10 bg-white/[0.03]">
            <button type="button" className="flex min-h-12 w-full items-center justify-between gap-2 px-3 text-left text-sm" aria-expanded={open === r.token} onClick={() => setOpen(open === r.token ? null : r.token)}>
              <span className="font-semibold">${r.symbol}</span>
              <span className="text-[11px] text-mut">{new Date(r.at).toLocaleDateString()} · {r.wallets.length} wallet{r.wallets.length === 1 ? "" : "s"} {open === r.token ? "▴" : "▾"}</span>
            </button>
            {open === r.token && <Manage r={r} />}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Manage({ r }: { r: LaunchRecord }) {
  const [s, setS] = useState<LaunchState | null>(null);
  const [busy, setBusy] = useState(false);
  const fees = useCreatorFees(r.token);
  const read = useCallback(async () => {
    if (!r.wallets.length) return;
    setBusy(true);
    try {
      const owners = r.wallets.map((w) => w.to);
      const tok = [{ address: r.token, symbol: r.symbol, decimals: r.decimals }];
      const rows = balanceRows(owners, tok, await readViews(balanceReads(owners, tok)));
      setS(launchState(r, rows.map((x) => x.raws[0])));
    } catch {
      setS(launchState(r, r.wallets.map(() => null)));
    } finally {
      setBusy(false);
    }
  }, [r]);
  useEffect(() => { void read(); }, [read]);
  const page = r.kind === "pad" ? `/starknet/curve/${r.token}` : `/terminal/${r.token}`;
  const link = "inline-flex min-h-11 items-center justify-center rounded-lg border border-white/10 px-2 text-[12px]";

  return (
    <div className="space-y-3 px-3 pb-3 text-[12px]" data-launch-manage={r.token}>
      {r.wallets.length > 0 && (
        <div className="space-y-1">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-mut">Opening wallets hold</span>
            <span className="font-semibold">{s ? `${pct(s.heldRaw, r.decimals).toFixed(2)}% of supply${s.unread ? ` (${s.unread} unread)` : ""}` : busy ? "Reading…" : "-"}</span>
          </div>
          <ul className="space-y-0.5 font-mono text-[11px]">
            {(s?.rows ?? r.wallets.map((w) => ({ to: w.to, bought: BigInt(w.bought), now: null, status: "unread" as const }))).map((w) => (
              <li key={w.to} className="flex justify-between gap-2">
                <span>{shortAddr(w.to)}</span>
                <span className="text-right">{amt(w.bought, r.decimals)} → {amt(w.now, r.decimals)} <span className="text-mut">{s ? w.status : ""}</span></span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="flex items-center justify-between gap-2 rounded-lg bg-black/20 p-2">
        <span><span className="text-mut">Creator fees: </span>{fees.f ? feeAmounts(fees.f) : fees.loading ? "Reading…" : "-"}{fees.f?.note ? <span className="block text-[11px] text-mut">{fees.f.note}</span> : null}</span>
        <button type="button" className="min-h-11 rounded-lg bg-[#EC796B] px-3 font-semibold text-black disabled:opacity-40" disabled={!claimable(fees.f) || fees.busy} onClick={fees.claim}>{fees.busy ? "Claiming…" : "Claim"}</button>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Link href={page} className={link}>Token page</Link>
        <Link href={`/starknet/bundle?token=${r.token}`} className={link}>Bundle manager</Link>
        <button type="button" className={link} disabled={!s} onClick={() => s && downloadText(`${r.symbol.toLowerCase()}-wallets.csv`, walletsCsv(s, r.decimals))}>Wallets CSV</button>
        <button type="button" className={link} disabled={busy} onClick={() => void read()}>{busy ? "Reading…" : "Refresh"}</button>
      </div>
      <a href={voyager("tx", r.tx)} target="_blank" rel="noreferrer" className="block text-[11px] text-mut underline">Launch transaction</a>
    </div>
  );
}
