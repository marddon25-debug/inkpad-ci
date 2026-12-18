"use client";
// STARKPad staged launch access: launches open to $STARKPAD holders only (5,000,000 or more) are on no shared list, so a
// connected holder sees them here, on Discover. Nothing for anyone else, with no wallet, or with the flag off.
import { useEffect, useState } from "react";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { stagedOn } from "@/lib/starknet/launchStage";

interface Row { token: string; symbol: string; name: string; image: string | null }

export function HolderLaunches({ className }: { className?: string }) {
  const { address } = useStarknetWallet();
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    if (!stagedOn() || !address) { setRows([]); return; }
    let alive = true;
    fetch(withBase(`/api/starknet/launch-stage?holder=${address}`), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { launches?: Row[] } | null) => { if (alive) setRows(Array.isArray(j?.launches) ? j!.launches! : []); })
      .catch(() => { if (alive) setRows([]); });
    return () => { alive = false; };
  }, [address]);
  if (!rows.length) return null;
  return (
    <section className={className ?? "glass mb-3 p-4"} data-holder-launches>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-fg">Holders early access</span>
        <span className="text-[11px] text-mut">Only $STARKPAD holders see these</span>
      </div>
      <ul className="mt-2 divide-y divide-white/5">
        {rows.map((r) => (
          <li key={r.token}>
            <Link href={`/terminal/${r.token}?chain=starknet`} className="tap flex min-h-[44px] items-center gap-3 py-2 hover:text-fg">
              {r.image ? <img src={r.image} alt="" width={28} height={28} className="h-7 w-7 rounded-full object-cover" /> : <span className="h-7 w-7 rounded-full bg-white/10" />}
              <span className="min-w-0 flex-1 truncate text-sm"><span className="font-semibold">{r.symbol || "-"}</span> <span className="text-mut">{r.name || "-"}</span></span>
              <span className="text-[12px] font-semibold text-acc">Open</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
