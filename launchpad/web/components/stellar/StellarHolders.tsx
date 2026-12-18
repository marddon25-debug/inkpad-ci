"use client";
// Holders of a Stellar launch: replayed from the token's transfer/mint/burn events by the server
// index, then every listed balance re-read on chain. Says "partial" when the index began after
// the launch, and "couldn't read" (never 0) for a balance the ledger did not answer.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { stellarExplorerUrl, type StellarConfig } from "@/lib/chains";
import { formatUnits } from "@/lib/stellar/curve";
import { withBase } from "@/lib/basePath";
import { shortStl } from "./StellarWallet";
import { visibleInterval } from "@/lib/client/visibleInterval";

interface Row { address: string; replayed: string; onchain: string | null; verified: boolean; label: string | null }
interface Answer { holders: Row[]; holderCount: number; partial: boolean; caughtUp: boolean | null; supply: string | null; onchainError: string | null; syncError: string | null }

export function StellarHolders({ cfg, token, tick }: { cfg: StellarConfig; token: string; tick: number }) {
  const [st, setSt] = useState<{ v?: Answer; error?: string } | null>(null);
  useEffect(() => {
    let live = true;
    const read = () => fetch(withBase(`/api/stellar/holders?chain=${cfg.key}&token=${token}&limit=25`), { cache: "no-store" })
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
        if (live) setSt({ v: j });
      })
      .catch((e) => { if (live) setSt((p) => ({ v: p?.v, error: e instanceof Error ? e.message : String(e) })); });
    void read();
    const t = visibleInterval(read, 45_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg.key, token, tick]);

  const v = st?.v;
  const supply = v?.supply ? BigInt(v.supply) : null;
  return (
    <section className="glass space-y-2 p-4" aria-labelledby="stl-holders" data-testid="stl-holders" data-count={v?.holders.length ?? -1}>
      <div className="flex items-center justify-between">
        <h2 id="stl-holders" className="font-medium">Holders{v ? ` · ${v.holderCount}` : ""}</h2>
        {v?.partial && v.caughtUp !== false && <span className="chip border-warn/40 text-warn" title="The index began after this token launched or lost a range the RPC no longer keeps.">partial</span>}
      </div>
      {!st ? <p className="text-sm text-mut">Reading holders…</p> : !v ? <p className="text-sm text-mut">Couldn&apos;t read holders ({st.error}).</p> : v.holders.length === 0 ? <p className="text-sm text-mut">No holders found yet.</p> : (
        <div className="max-h-80 overflow-auto">
          <table className="w-full text-sm tabular-nums">
            <thead className="text-left text-xs text-mut"><tr><th className="py-1">Holder</th><th>Balance</th><th>Share</th></tr></thead>
            <tbody>
              {v.holders.map((h) => {
                const bal = h.onchain !== null ? BigInt(h.onchain) : null;
                return (
                  <tr key={h.address} className="border-t border-line">
                    <td className="py-1">
                      <a className="font-mono text-xs text-acc hover:underline" href={stellarExplorerUrl(cfg, h.address.startsWith("C") ? "contract" : "account", h.address)} target="_blank" rel="noreferrer">{shortStl(h.address)}</a>
                      {h.label && <span className="ml-1 text-[10px] text-mut">{h.label}</span>}
                    </td>
                    <td className={clsx(!h.verified && "text-warn")} title={h.verified ? "Matches the ledger" : h.onchain === null ? "Couldn't read the ledger" : `Replay says ${formatUnits(BigInt(h.replayed), 7, 0)}`}>
                      {bal === null ? "couldn't read" : formatUnits(bal, 7, 0)}
                    </td>
                    <td className="text-xs text-mut">{bal !== null && supply ? `${(Number((bal * 10_000n) / supply) / 100).toFixed(2)}%` : "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {v?.caughtUp === false && <p className="text-[11px] text-mut">Still indexing this token&apos;s history; the list fills in on the next refresh.</p>}
      {v?.onchainError && <p className="text-[11px] text-mut">Couldn&apos;t re-read balances on chain ({v.onchainError}).</p>}
      {(v?.syncError || st?.error) && v && <p className="text-[11px] text-mut">Couldn&apos;t refresh just now ({v.syncError ?? st?.error}); showing the last index.</p>}
      <p className="text-[10px] text-mut">Balances are read from the ledger; the holder list comes from the token&apos;s transfer events.</p>
    </section>
  );
}
