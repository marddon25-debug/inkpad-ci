"use client";
// Owner only: Starknet buys of $1,000+ in the last 24 h across the tapes the indexer keeps fresh
// ($STARKPAD always), newest first; a toast for each new one while the page is open. Shown only to
// the platform's Starknet account (v2.json platformRecipient); everyone else renders nothing.
// Read-only: no transaction, no signature.
import { useEffect, useRef } from "react";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useToast } from "@/components/Toast";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { voyager } from "@/lib/starknet/constants";
import { fmtUsd, shortAddr } from "@/lib/format";

export const BIG_BUY_USD = 1_000;
type Buy = { token: string; symbol: string; trade: { time: number; valueUsd: number; trader: string; txHash: string } };

export function OwnerBigBuys() {
  const { address } = useStarknetWallet();
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  const q = usePoll<{ buys: Buy[] }>(isOwner ? withBase(`/api/starknet/big-buys?min=${BIG_BUY_USD}`) : null, { every: 15_000, enabled: isOwner });
  const toast = useToast();
  const seen = useRef<Set<string> | null>(null);
  const buys = q.data?.buys ?? null;
  useEffect(() => {
    if (!buys) return;
    const keys = buys.map((b) => b.trade.txHash + b.token);
    if (seen.current === null) {
      seen.current = new Set(keys); // first load: the list only, no toasts
      return;
    }
    for (const b of buys) {
      const k = b.trade.txHash + b.token;
      if (seen.current.has(k)) continue;
      seen.current.add(k);
      toast({ kind: "ok", text: `Big buy: ${fmtUsd(b.trade.valueUsd)} of $${b.symbol || shortAddr(b.token)}` });
    }
  }, [buys, toast]);
  if (!isOwner) return null;
  return (
    <section className="mx-auto my-4 max-w-6xl rounded-xl border border-white/[0.08] p-4" data-owner-big-buys aria-label="Big buys">
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="text-sm font-bold">Big buys, last 24 h</h2>
        <span className="text-[11px] text-mut">{fmtUsd(BIG_BUY_USD)}+ · owner only</span>
      </div>
      {buys === null ? (
        <p className="text-xs text-mut">-</p>
      ) : !buys.length ? (
        <p className="text-xs text-mut">None in the last 24 h.</p>
      ) : (
        <ul className="divide-y divide-white/[0.05] text-xs">
          {buys.map((b) => (
            <li key={b.trade.txHash + b.token} className="flex items-center gap-3 py-1.5">
              <span className="num w-20 shrink-0 text-mut">{new Date(b.trade.time * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
              <Link prefetch={false} href={`/terminal/${b.token}?chain=starknet`} className="w-24 shrink-0 truncate font-semibold hover:underline">${b.symbol || shortAddr(b.token)}</Link>
              <span className="num w-24 shrink-0 font-semibold text-up">{fmtUsd(b.trade.valueUsd)}</span>
              <a href={voyager("contract", b.trade.trader)} target="_blank" rel="noreferrer" className="num truncate text-mut hover:text-fg">{shortAddr(b.trade.trader)}</a>
              <a href={voyager("tx", b.trade.txHash)} target="_blank" rel="noreferrer" className="ms-auto shrink-0 text-mut hover:text-fg">tx</a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
