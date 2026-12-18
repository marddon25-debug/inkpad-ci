"use client";
import Link from "next/link";
import { StarkpadBadge } from "./StarkpadBadge";
import { useEffect, useMemo } from "react";
import { heldStarknetTokens } from "@/lib/client/starknetHeld";
import { useWatchlist } from "@/lib/client/watchlist";
import { afterTx, snKey, useStarknetBalances } from "@/lib/client/liveBalance";
import { LiveMark } from "@/components/LiveMark";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtAmount, fmtUsd } from "@/lib/format";
import { Skeleton } from "@/components/ui";
import { StarknetConnect } from "./StarknetConnect";
import { TokenLogo } from "./TokenPicker";
import { ClaimAllRewards } from "./ClaimAllRewards";
import { SnOpenOrders } from "./orders/SnOpenOrders";

interface Holding { address: string; symbol: string; name: string; decimals: number; amount: number; usd?: number; launched?: boolean; curve?: boolean; logo?: string }

/** The connected wallet's Starknet balances: core tokens, every STARKPad launch, valued in USD. */
export function Portfolio({ refreshKey = 0 }: { refreshKey?: number }) {
  const { address } = useStarknetWallet();
  // Plus the tokens this account traded or bridged in here (re-read after every trade).
  // (no address during SSR: localStorage is only read in the browser)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const held = useMemo(() => heldStarknetTokens(address), [address, refreshKey]);
  // Plus the starred tokens (owner 2026-12-15: a token bought elsewhere and starred here was missing): a token from
  // another launchpad is only read when something names it. Only a held one is listed (amount > 0 below).
  const { watch } = useWatchlist();
  const extra = useMemo(() => [...new Set([...held, ...[...watch].filter((k) => /^0x[0-9a-f]{1,64}$/.test(k)).reverse().slice(0, 20)])], [held, watch]);
  // Live and shared with the swap and the bridge on this page (one read per refresh): account
  // switch, focus, visibility, every 10 s while visible, and after every trade (refreshKey).
  const live = useStarknetBalances(address || null, extra);
  useEffect(() => { if (refreshKey) afterTx(snKey(address)); }, [refreshKey, address]);
  const q = { data: live.value as { block: number; holdings: Holding[] } | null, error: live.error };
  if (!address)
    return (
      <div className="space-y-3 text-center">
        <p className="text-sm text-mut">Connect a Starknet wallet to see your tokens and their value.</p>
        <div className="flex justify-center"><StarknetConnect /></div>
      </div>
    );
  const rows = q.data?.holdings.filter((h) => h.amount > 0) ?? null;
  const total = rows?.reduce((s, h) => s + (h.usd ?? 0), 0) ?? 0;
  // the allocation bar: the four largest priced holdings by USD value, the rest as "Other" (display only; unpriced
  // tokens are left out, as they are from the total)
  const priced = (rows ?? []).filter((h) => (h.usd ?? 0) > 0).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  const slices = total > 0 ? [...priced.slice(0, 4).map((h) => ({ k: h.address, label: `$${h.symbol}`, usd: h.usd ?? 0 })), ...(priced.length > 4 ? [{ k: "other", label: "Other", usd: priced.slice(4).reduce((s, h) => s + (h.usd ?? 0), 0) }] : [])] : [];
  const SLICE = ["#EC796B", "#8B5CF6", "#14F195", "#5AA9FF", "#A3A1BC"];
  return (
    <div>
      <ClaimAllRewards />
      <div className="mb-3" data-portfolio-total>
        <span className="block text-[11px] font-semibold uppercase tracking-[0.09em] text-mut">Total value</span>
        <span className="num mt-0.5 block text-[34px] font-bold leading-[1.1] tracking-tight" title={rows?.some((h) => h.usd === undefined) ? "Some tokens have no USD price: the total counts only the priced ones" : undefined}>{rows ? `${fmtUsd(total)}${rows.some((h) => h.usd === undefined) ? "+" : ""}` : "…"}{rows && <LiveMark refreshing={live.refreshing} stale={live.stale} error={live.error} />}</span>
        {slices.length > 1 && (
          <div className="mt-3" data-portfolio-alloc>
            <div className="flex h-2.5 gap-[3px]" aria-hidden>
              {slices.map((x, n) => <span key={x.k} className="min-w-[4px] rounded-full" style={{ width: `${(x.usd / total) * 100}%`, background: SLICE[n] }} />)}
            </div>
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-mut" aria-label="Allocation">
              {slices.map((x, n) => <li key={x.k} className="flex items-center gap-1.5 whitespace-nowrap"><span aria-hidden className="h-2 w-2 rounded-full" style={{ background: SLICE[n] }} /><bdi>{x.label}</bdi><span className="num text-fg">{Math.round((x.usd / total) * 100)}%</span></li>)}
            </ul>
          </div>
        )}
      </div>
      {rows === null && q.error ? (
        <p role="alert" className="text-sm text-danger">Couldn&apos;t read this wallet&apos;s balances ({q.error}). Retrying…</p>
      ) : rows === null ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading balances">{Array.from({ length: 3 }, (_, i) => <Skeleton key={i} className="h-10 rounded-lg" />)}</div>
      ) : rows.length === 0 ? (
        <div className="flex flex-col items-center gap-3 py-6 text-center" data-portfolio-empty>
          <p className="text-[15px] font-semibold text-fg">No tokens yet</p>
          <Link prefetch={false} href="/starknet#board" className="btn-ghost min-h-[44px] !text-[13px]">Browse tokens</Link>
        </div>
      ) : (
        <><p className="num mb-1 flex justify-between px-3 text-[11px] text-mut" data-portfolio-head><span>Token</span><span>Amount · Value</span></p>
        <ul className="divide-y divide-line" data-portfolio-list>
          {rows.map((h) => (
            <li key={h.address} className="flex items-center gap-3 px-3 py-2.5 text-sm">
              <StarkpadBadge on={!!h.launched} size={32}><TokenLogo src={h.logo} symbol={h.symbol} address={h.address} size={32} /></StarkpadBadge>
              <Link prefetch={false} href={h.curve ? `/starknet/curve/${h.address}` : `/terminal/${h.address}?chain=starknet`} className="min-w-0 flex-1 hover:text-acc">
                <span className="font-semibold">{h.symbol}</span>
                {h.launched && <span className="ml-2 rounded border border-acc/40 px-1 text-[10px] text-acc">STARKPad launch</span>}
                <span className="block truncate text-[11px] text-mut">{h.name}</span>
              </Link>
              <span className="num text-right">
                {fmtAmount(h.amount)}
                <span className="block text-[11px] text-mut" title={h.usd === undefined ? "No USD price" : undefined}>{h.usd !== undefined ? fmtUsd(h.usd) : "-"}</span>
              </span>
            </li>
          ))}
        </ul></>
      )}
      <SnOpenOrders />
    </div>
  );
}
