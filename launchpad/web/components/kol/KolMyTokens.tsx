"use client";
// /kol "My tokens": where deployers open a KOL supply budget for a token they launched, and where
// approved KOLs find budgets taking offers. Each row opens the same KolSupplyPanel the operator
// queue uses (it shows each party its own controls). Never mounted on token pages (owner's call).
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { getChain, solanaChain } from "@/lib/chains";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useViewerRole } from "@/lib/client/viewerRole";
import { KOL_SUPPLY_ON, budgetIdOf, familyOfChain, pct, tokenHref, type BudgetView } from "@/lib/kolSupply";
import { loadMyTokens, loadOpenBudgets } from "@/lib/client/kolSupply";
import { KolSupplyPanel } from "./KolSupplyPanel";

type Row = { chain: string; token: string; symbol: string; creator: string; note?: string };
const chainLabel = (chain: string) =>
  familyOfChain(chain) === "evm" ? getChain(chain).label : familyOfChain(chain) === "starknet" ? "Starknet" : solanaChain(chain)?.label ?? chain;

export function KolMyTokens() {
  return KOL_SUPPLY_ON ? <MyTokens /> : null;
}

function MyTokens() {
  const { address } = useAccount();
  const w = useWallets();
  const role = useViewerRole();
  const starknet = w.starknet ?? "";
  const solana = w.solana ?? "";
  const [mine, setMine] = useState<Row[] | null>(null);
  const [open, setOpen] = useState<BudgetView[]>([]);
  const [shown, setShown] = useState("");

  const load = useCallback(() => {
    if (role.creator && (address || starknet || solana)) loadMyTokens(address ?? "", starknet, solana).then(setMine).catch(() => setMine([]));
    else setMine([]);
    if (role.kol) loadOpenBudgets().then(setOpen).catch(() => setOpen([]));
  }, [role.creator, role.kol, address, starknet, solana]);
  useEffect(() => { load(); }, [load]);

  if (!role.creator && !role.kol) return null;
  // A KOL sees the budgets taking offers, minus tokens they launched themselves.
  const mineIds = new Set((mine ?? []).map((t) => budgetIdOf(t.chain, t.token)));
  const offers: Row[] = open
    .map((v) => v.budget!)
    .filter((b) => !mineIds.has(b.id))
    .map((b) => ({ chain: b.chain, token: b.token, symbol: b.symbol, creator: b.creator, note: `up to ${pct(b.perDealBps)} per deal` }));

  const list = (title: string, rows: Row[], empty: string) => (
    <>
      <h2 className="mb-1 mt-5 font-display font-bold">{title}</h2>
      {rows.length === 0 ? (
        <div className="glass p-6 text-center text-sm text-mut">{empty}</div>
      ) : (
        <div className="grid gap-2">
          {rows.map((t) => {
            const key = `${t.chain}:${t.token}`;
            return (
              <div key={key} className="glass p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                  <Link href={tokenHref(t.chain, t.token)} className="font-display font-bold hover:text-acc">${t.symbol}</Link>
                  <span className="hint">{chainLabel(t.chain)}</span>
                  {t.note && <span className="chip-mut">{t.note}</span>}
                  <button type="button" className="btn-ghost btn-sm ml-auto" onClick={() => setShown(shown === key ? "" : key)}>
                    {shown === key ? "Close" : "KOL deals"}
                  </button>
                </div>
                {shown === key && (
                  <div className="mt-3">
                    <KolSupplyPanel chain={t.chain} token={t.token} creator={t.creator} />
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </>
  );

  return (
    <>
      {role.creator && list("My tokens: KOL budgets", mine ?? [], mine === null ? "Loading…" : "No launches found for the connected wallets.")}
      {role.kol && list("Budgets taking offers", offers, "No token is taking KOL offers right now.")}
    </>
  );
}
