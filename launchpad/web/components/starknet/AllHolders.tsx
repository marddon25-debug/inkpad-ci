"use client";
// EVERY HOLDER OF A STARKNET TOKEN on its terminal page (owner 2026-12-12: "it doesn't show me the address in holders
// ... need to include everything and always"). The terminal's own list is the top 50 of its Transfer scan; this is the
// server's holder book (/api/starknet/holder-book: every address with a balance from the token's whole Transfer scan,
// however it got the tokens: STARKPad, another site or aggregator, a bridge, a transfer), largest first, with a search
// that takes a Starknet address or an EVM / Solana wallet (through the STARKPad account this browser opened for it,
// tagged "EVM 0x…" on its row). Until the book answers, the terminal's top list (`fallback`).
import { useMemo, useState, type ReactNode } from "react";
import type { HolderBook } from "@/lib/server/starknet/holderBook";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { fmtCompact, shortAddr } from "@/lib/format";
import { findHolders, hexKey, linkTag } from "@/lib/starknet/holderFind";
import { useHolderLinks } from "@/lib/client/holderLinks";

const SHOW = 200;
export function AllHolders({ token, explorer, deployer, fallback }: { token: string; explorer?: (a: string) => string; deployer?: string; fallback: ReactNode }) {
  const q = usePoll<HolderBook>(withBase(`/api/starknet/holder-book?token=${token}`), { every: 60_000 });
  const book = q.data && Array.isArray(q.data.rows) && q.data.status !== "unavailable" ? q.data : null;
  const [find, setFind] = useState("");
  const [more, setMore] = useState(false);
  const { links } = useHolderLinks();
  const holding = useMemo(() => (book ? book.rows.filter((r) => !r.exited && r.balance > 0).sort((a, b) => b.balance - a.balance) : []), [book]);
  const rank = useMemo(() => new Map(holding.map((r, i) => [hexKey(r.address), i + 1])), [holding]);
  const res = useMemo(() => findHolders(holding, find, links), [holding, find, links]);
  // one tag only: the project's deployer wallet (owner 2026-12-14: "1 deployer wallet per project"; no DEV on
  // bundle wallets, no "received", no own-account tag)
  const dep = deployer ? hexKey(deployer) : "";
  if (!book) return <>{fallback}</>;
  const searching = !!find.trim();
  const list = searching ? res.rows : more ? holding : holding.slice(0, SHOW);
  return (
    <div className="space-y-2 text-xs" data-all-holders>
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <input value={find} onChange={(e) => setFind(e.target.value)} spellCheck={false} autoComplete="off" aria-label="Find a wallet"
          placeholder="Find a wallet: Starknet, EVM or Solana address" className="min-w-0 flex-1 rounded-md border border-white/10 bg-black/30 px-2 py-2 font-mono text-[16px] outline-none focus:border-acc/50 sm:py-1 sm:text-[12px]" data-holder-find />
        <span className="text-mut" data-all-holders-count>All {book.count.toLocaleString("en-US")} holders{book.status === "partial" ? " (still reading)" : ""}</span>
      </div>
      {searching && res.note && <p className="text-[11px] text-warn" data-holder-find-note>{res.note}</p>}
      {!list.length ? (
        <p className="py-6 text-center text-mut">{searching ? "No holder matches that address." : "No wallet holders yet"}</p>
      ) : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full whitespace-nowrap text-xs leading-5">
            <thead>
              <tr className="text-left text-[10px] uppercase tracking-wide text-mut">
                <th className="py-2 pr-2 font-semibold">#</th>
                <th className="py-2 pr-2 font-semibold">Wallet</th>
                <th className="py-2 pr-2 text-right font-semibold">Balance</th>
                <th className="py-2 pr-2 text-right font-semibold">Share</th>
              </tr>
            </thead>
            <tbody className="num">
              {list.map((r) => (
                <tr key={r.address} className="border-t border-white/[0.04]" data-holder-row>
                  <td className="py-1.5 pr-2 text-mut">{rank.get(hexKey(r.address)) ?? "-"}</td>
                  <td className="py-1.5 pr-2">
                    {explorer ? <a href={explorer(r.address)} target="_blank" rel="noreferrer" className="transition hover:text-acc">{shortAddr(r.address)}</a> : shortAddr(r.address)}
                    {r.kind !== "wallet" && <span className="ml-1 rounded border border-line px-1 text-[10px]">{r.label ?? "contract"}</span>}
                    {dep && hexKey(r.address) === dep && <span className="ml-1 rounded bg-warn/15 px-1 text-[10px] font-bold text-warn" title="The wallet that deployed this token" data-holder-deployer>DEV</span>}
                  </td>
                  <td className="py-1.5 pr-2 text-right">{fmtCompact(r.balance)}</td>
                  <td className="py-1.5 pr-2 text-right">{r.pct === null ? "-" : `${r.pct.toFixed(2)}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {!searching && !more && holding.length > SHOW && (
        <button type="button" onClick={() => setMore(true)} className="text-acc hover:underline">Show all {holding.length.toLocaleString("en-US")} holders</button>
      )}
      {book.truncatedRows && <p className="text-[11px] text-mut">The largest {holding.length.toLocaleString("en-US")} holders are listed.</p>}
    </div>
  );
}
