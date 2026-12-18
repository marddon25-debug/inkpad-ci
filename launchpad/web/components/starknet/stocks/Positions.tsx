"use client";
// Below the chart (owner 2026-12-14, astock.fi style): "Your positions" (every S- stock this wallet holds, with its
// value at the live price; clicking one opens it) and "Your orders". Balances come from the same one-multicall poll the
// trade box uses, so this adds no read. A balance that couldn't be read is left out, never shown as zero.
import { useState } from "react";
import clsx from "clsx";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { STOCK_BALANCES_EVERY_MS, stocksBalancesUrl, stockBalancesStamp } from "@/lib/client/stocksApi";
import { fmtAmount, fmtUsd, known } from "@/lib/format";
import { MyOrders } from "./MyOrders";
import { SLogo, type Market } from "./StockList";
import type { SStock } from "./gate";

const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const units = (raw: string, dp: number) => { try { const v = BigInt(raw); return Number(v / 10n ** BigInt(Math.max(0, dp - 6))) / 1e6; } catch { return 0; } };

export function Positions({ stocks, markets, onPick }: { stocks: SStock[]; markets: Map<string, Market>; onPick: (ticker: string) => void }) {
  const { address } = useStarknetWallet();
  const [tab, setTab] = useState<"pos" | "orders">("pos");
  const bal = usePoll<{ holdings: { address: string; raw: string }[]; unknown?: string[] }>(address ? stocksBalancesUrl(address) : null, { every: STOCK_BALANCES_EVERY_MS, enabled: !!address, stamp: stockBalancesStamp });
  const rows = stocks.flatMap((s) => {
    const h = bal.data?.holdings.find((x) => same(x.address, s.sToken));
    if (!h || h.raw === "0" || bal.data?.unknown?.some((u) => same(u, s.sToken))) return [];
    const amount = units(h.raw, s.decimals), price = markets.get(s.token.toLowerCase())?.priceUsd;
    return [{ s, amount, usd: known(price) ? amount * price : null }];
  }).sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
  const total = rows.reduce((t, r) => t + (r.usd ?? 0), 0);

  return (
    <div className="glass rounded-3xl p-3 sm:p-4" data-testid="sn-stocks-b-positions">
      <div className="flex items-center justify-between gap-2">
        <div className="flex rounded-xl border border-white/[0.07] bg-white/[0.02] p-0.5" role="tablist">
          {([["pos", "Your positions"], ["orders", "Your orders"]] as const).map(([k, label]) => (
            <button key={k} type="button" role="tab" aria-selected={tab === k} onClick={() => setTab(k)}
              className={clsx("rounded-lg px-3 py-1.5 text-[12px] font-semibold transition", tab === k ? "bg-white/[0.09] text-fg" : "text-mut hover:text-fg")}>{label}</button>
          ))}
        </div>
        {tab === "pos" && rows.length > 0 && <span className="num text-[12px] text-mut">Total <span className="text-fg">{fmtUsd(total)}</span></span>}
      </div>
      <div className="mt-3">
        {!address ? <p className="text-[12px] text-mut">Connect a wallet to see what you hold.</p>
          : tab === "orders" ? <MyOrders stocks={stocks} empty={<p className="text-[12px] text-mut">No orders yet.</p>} />
          : !bal.data ? <p className="text-[12px] text-mut">Loading your balances...</p>
          : !rows.length ? <p className="text-[12px] text-mut">You don&apos;t hold any S- stock yet.</p>
          : (
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {rows.map(({ s, amount, usd }) => (
                <li key={s.ticker}>
                  <button type="button" onClick={() => onPick(s.ticker)} className="flex w-full items-center gap-2.5 rounded-2xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-left transition hover:border-white/15">
                    <SLogo ticker={s.ticker} size={28} />
                    <span className="min-w-0 flex-1"><span className="block truncate text-[13px] font-semibold">{s.symbol}</span><span className="num block text-[11px] text-mut">{fmtAmount(amount)}</span></span>
                    <span className="num shrink-0 text-[13px]">{fmtUsd(usd)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
      </div>
    </div>
  );
}
