"use client";
import { ARC_ONLY, isExtraLaunchKey } from "@/lib/arcOnly";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { CHAINS } from "@/lib/chains";
import { indexedChain } from "@/lib/terminalChains";
import { Skeleton } from "@/components/ui";
import { shortAddr, timeAgo } from "@/lib/format";
import { ChainLogo } from "@/components/ChainLogo";

interface Row { chain: string; token: string; symbol: string; members: number; updatedAt: number }

const SPECIAL: Record<string, string> = { solana: "Solana", starknet: "Starknet", "sui-mainnet": "Sui", "aptos-mainnet": "Aptos" };
const chainLabel = (k: string) => SPECIAL[k] ?? indexedChain(k)?.label ?? CHAINS.find((c) => c.key === k)?.label ?? k;
// App chains open through ?chain= too: the chain provider follows it.
const terminalHref = (r: Row) => `/terminal/${encodeURIComponent(r.token)}?chain=${encodeURIComponent(r.chain)}`;

export default function Communities() {
  const q = usePoll<{ communities: Row[] }>(withBase("/api/community?directory=1&limit=100"), { every: 60000, persist: true });
  // Arc-only site: only Arc tokens' communities (plus NEXT_PUBLIC_LAUNCH_EXTRA's chains) (the terminal opens no other chain here).
  const rows = q.data ? (q.data.communities ?? []).filter((r) => !ARC_ONLY || r.chain.startsWith("arc") || isExtraLaunchKey(r.chain)) : null;
  return (
    <div className="mx-auto max-w-3xl">
      <h1 className="page-title">Communities</h1>
      <p className="mb-5 mt-1 text-sm text-mut">
        Join from any token page. Free, no gas.
      </p>
      {rows === null ? (
        <div className="space-y-2">{Array.from({ length: 5 }, (_, i) => <Skeleton key={i} className="h-12 rounded-xl" />)}</div>
      ) : rows.length === 0 ? (
        <div className="glass p-6 text-sm text-mut">
          No communities yet. Open any token in the <Link href="/terminal" className="font-semibold text-acc hover:underline">terminal</Link> and be the first to join.
        </div>
      ) : (
        <ol className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={`${r.chain}|${r.token}`}>
              <Link prefetch={false} href={terminalHref(r)} className="tile flex items-center gap-3 transition hover:border-acc/40">
                <span className="num w-6 text-right text-xs text-mut">{i + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-semibold">{r.symbol ? `$${r.symbol}` : shortAddr(r.token)}</span>
                  <span className="flex items-center gap-1 truncate text-[11px] text-mut"><ChainLogo bare chainKey={r.chain} label={chainLabel(r.chain)} size={12} /> {chainLabel(r.chain)} · active {timeAgo(Math.floor(r.updatedAt / 1000))}</span>
                </span>
                <span className="num text-sm font-bold">{r.members.toLocaleString("en-US")}</span>
                <span className="text-xs text-mut">{r.members === 1 ? "member" : "members"}</span>
              </Link>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
