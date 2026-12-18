"use client";
// /kol, owner only: every token whose KOL supply deals need the operator - posts to check,
// vesting tranches due, refunds requested. Each row opens the token's own KolSupplyPanel, so the
// operator signs with the exact same controls (and the same server checks) as on the token page.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { getChain, solanaChain } from "@/lib/chains";
import { KOL_SUPPLY_ON, familyOfChain, nextTranche, tokenHref, type BudgetView } from "@/lib/kolSupply";
import { loadSupplyQueue } from "@/lib/client/kolSupply";
import { KolSupplyPanel } from "./KolSupplyPanel";

function work(v: BudgetView, nowSec: number) {
  const posts = v.deals.filter((d) => d.status === "posted").length;
  const verified = v.deals.filter((d) => d.status === "verified");
  const due = verified.filter((d) => !nextTranche(d, nowSec).error).length;
  const vesting = verified.length - due;
  const refunds = v.budget!.refunds.filter((r) => !r.paidAt).length;
  return { posts, due, vesting, refunds };
}

export function KolSupplyQueue() {
  return KOL_SUPPLY_ON ? <Queue /> : null;
}

function Queue() {
  const [rows, setRows] = useState<BudgetView[] | null>(null);
  const [open, setOpen] = useState("");
  const load = useCallback(() => loadSupplyQueue().then(setRows).catch(() => setRows([])), []);
  useEffect(() => { load(); }, [load]);

  const nowSec = Math.floor(Date.now() / 1000);
  // Actionable first: posts to check and tranches due, then refunds, then deals still vesting.
  const sorted = (rows ?? [])
    .map((v) => ({ v, w: work(v, nowSec) }))
    .sort((a, b) => b.w.posts + b.w.due - (a.w.posts + a.w.due) || b.w.refunds - a.w.refunds);

  return (
    <>
      <h2 className="mb-1 mt-5 font-display font-bold">
        KOL supply deals <span className="num text-sm font-normal text-mut">{rows ? `${sorted.length} with work` : ""}</span>
      </h2>
      {rows === null ? (
        <div className="glass p-8 text-center text-sm text-mut">Loading…</div>
      ) : sorted.length === 0 ? (
        <div className="glass p-8 text-center text-sm text-mut">Nothing waiting.</div>
      ) : (
        <div className="grid gap-2">
          {sorted.map(({ v, w }) => {
            const b = v.budget!;
            return (
              <div key={b.id} className="glass p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                  <Link href={tokenHref(b.chain, b.token)} className="font-display font-bold hover:text-acc">${b.symbol}</Link>
                  <span className="hint">{familyOfChain(b.chain) === "evm" ? getChain(b.chain).label : solanaChain(b.chain)?.label ?? "Starknet"}</span>
                  {w.posts > 0 && <span className="chip-warn">{w.posts} post{w.posts > 1 ? "s" : ""} to check</span>}
                  {w.due > 0 && <span className="chip-warn">{w.due} tranche{w.due > 1 ? "s" : ""} due</span>}
                  {w.refunds > 0 && <span className="chip-warn">{w.refunds} refund{w.refunds > 1 ? "s" : ""} to pay</span>}
                  {w.vesting > 0 && <span className="chip-mut">{w.vesting} vesting</span>}
                  <button type="button" className="btn-ghost btn-sm ml-auto" onClick={() => setOpen(open === b.id ? "" : b.id)}>
                    {open === b.id ? "Close" : "Open"}
                  </button>
                </div>
                {open === b.id && (
                  <div className="mt-3">
                    <KolSupplyPanel chain={b.chain} token={b.token} creator={b.creator} />
                    <button type="button" className="btn-ghost btn-sm mt-2" onClick={load}>Refresh queue</button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );
}
