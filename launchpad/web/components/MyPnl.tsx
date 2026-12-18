"use client";
// The connected wallet's own P&L: a compact summary (wallet menu) and the full positions table
// (/portfolio). Average cost, fees included (lib/pnl.ts); unknown is "-" with the reason.
import Link from "next/link";
import clsx from "clsx";
import { Avatar, Skeleton, Unknown } from "./ui";
import { ChainLogo } from "./ChainLogo";
import { fmtAmount, fmtDate, fmtPct, fmtPrice, fmtUsd } from "@/lib/format";
import { networkOf } from "@/lib/networks";
import { useMyPnl, type MyPnl as MyPnlState } from "@/lib/client/myPnl";
import { useSiteName } from "@/components/starknet/brand";
import type { OwnPosition } from "@/lib/server/profiles";

const UNPRICED = "The USD price of this pair's quote asset did not read, so this is not shown in dollars.";
const NO_BASIS = "Some of these tokens arrived by transfer or before our trade index, so they have no cost basis.";

const signed = (n: number) => `${n > 0 ? "+" : n < 0 ? "-" : ""}${fmtUsd(Math.abs(n))}`;
function Money({ v, why, pnl }: { v: number | null; why: string; pnl?: boolean }) {
  if (v === null) return <Unknown why={why} />;
  return <span className={clsx("num", pnl && (v > 0 ? "text-up" : v < 0 ? "text-down" : "text-fg"))}>{pnl ? signed(v) : fmtUsd(v)}</span>;
}

function SignIn({ s }: { s: Extract<MyPnlState, { state: "signin" }> }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className="text-[12px] text-mut">Sign once (free, no transaction) to see your P&amp;L.</p>
      <button type="button" disabled={s.busy} onClick={() => void s.signIn().catch(() => {})} className="btn-primary btn-sm shrink-0 !text-[12px]">
        {s.busy ? "Check wallet…" : "Show P&L"}
      </button>
    </div>
  );
}

/** Wallet-menu summary: value, unrealised (and %), realised. */
export function PnlSummary({ onNavigate }: { onNavigate?: () => void }) {
  const s = useMyPnl();
  // These are trades on UniPad's EVM pools and the link opens UniPad's portfolio: not part of STARKPad, whose pages
  // never carry UniPad's name (owner 2026-12-08). STARKPad's own P&L lives in its Portfolio tab.
  const site = useSiteName();
  if (s.state === "off" || site === "STARKPad") return null;
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.025] px-4 py-3">
      <div className="flex items-center justify-between">
        <div className="label">Your P&amp;L on UniPad</div>
        <Link href="/portfolio#pnl" onClick={onNavigate} className="text-[11px] font-semibold text-acc hover:underline">Details →</Link>
      </div>
      {s.state === "signin" ? <div className="mt-2"><SignIn s={s} /></div>
        : s.state === "loading" ? <Skeleton className="mt-2 h-10 w-full" />
        : s.state === "error" ? <p className="mt-2 text-[12px] text-mut">Could not read your trades just now.</p>
        : (
          <div className="mt-1.5 grid grid-cols-3 gap-2 text-[12px]">
            <div><div className="text-mut">Value</div><div className="font-semibold text-white"><Money v={s.totals.valueUsd} why={UNPRICED} /></div></div>
            <div>
              <div className="text-mut">Unrealised</div>
              <div className="font-semibold"><Money v={s.totals.unrealizedUsd} why="Nothing held has a known cost and price." pnl /></div>
              {s.totals.unrealizedPct !== null && <div className={clsx("num text-[11px]", s.totals.unrealizedPct >= 0 ? "text-up" : "text-down")}>{fmtPct(s.totals.unrealizedPct, { sign: true })}</div>}
            </div>
            <div><div className="text-mut">Realised</div><div className="font-semibold"><Money v={s.totals.realizedUsd} why={UNPRICED} pnl /></div></div>
          </div>
        )}
    </div>
  );
}

function Row({ p }: { p: OwnPosition }) {
  const usd = (q: number | null) => (q === null || p.quoteUsd === null ? null : q * p.quoteUsd);
  const entryUsd = usd(p.pos.avgEntryQuote);
  const net = networkOf(p.chain);
  return (
    <tr className="border-t border-white/[0.05] align-middle">
      <td className="py-2 pr-3">
        <Link href={`/token/${p.address}?chain=${p.chain}`} className="flex items-center gap-2 hover:text-acc">
          <span className="relative shrink-0">
            <Avatar address={p.address} symbol={p.symbol} logo={p.logo} size={26} />
            <span className="absolute -bottom-1 -right-1 grid h-3 w-3 place-items-center overflow-hidden rounded-full bg-ink"><ChainLogo chainKey={p.chain} color={net?.color} label={net?.label} size={10} shape="coin" /></span>
          </span>
          <span className="min-w-0">
            <span className="block truncate font-semibold text-fg">{p.symbol}</span>
            <span className="block text-[11px] text-mut">{p.pos.firstBuyAt ? `since ${fmtDate(p.pos.firstBuyAt)}` : "no buy on record"}</span>
          </span>
        </Link>
      </td>
      <td className="num py-2 pr-3 text-right">{p.val.heldQty > 0 ? fmtAmount(p.val.heldQty) : "0"}{p.val.partial && <span className="ml-1 text-warn" title={NO_BASIS}>*</span>}</td>
      <td className="num py-2 pr-3 text-right">{entryUsd !== null ? `$${fmtPrice(entryUsd)}` : p.pos.avgEntryQuote !== null ? `${fmtPrice(p.pos.avgEntryQuote)} ${p.quoteSymbol}` : <Unknown why={NO_BASIS} />}</td>
      <td className="py-2 pr-3 text-right"><Money v={usd(p.val.costQuote > 0 ? p.val.costQuote : null)} why={p.val.costQuote > 0 ? UNPRICED : "Nothing held with a cost basis."} /></td>
      <td className="py-2 pr-3 text-right"><Money v={usd(p.val.valueQuote)} why={p.val.valueQuote === null ? "The token's price did not read." : UNPRICED} /></td>
      <td className="py-2 pr-3 text-right">
        <Money v={usd(p.val.unrealizedQuote)} why={p.val.unrealizedQuote === null ? "No held tokens with a known cost and price." : UNPRICED} pnl />
        {p.val.unrealizedPct !== null && <div className={clsx("num text-[11px]", p.val.unrealizedPct >= 0 ? "text-up" : "text-down")}>{fmtPct(p.val.unrealizedPct, { sign: true })}</div>}
      </td>
      <td className="py-2 text-right"><Money v={usd(p.pos.realizedQuote)} why={UNPRICED} pnl /></td>
    </tr>
  );
}

/** /portfolio: every position, open first, then closed. */
export function MyPositions() {
  const s = useMyPnl();
  if (s.state === "off") return null;
  return (
    <section id="pnl" className="glass mb-5 scroll-mt-24 p-4">
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="font-display text-lg font-semibold">Your P&amp;L</h2>
        <span className="text-[11px] text-mut">Average cost, fees included, from your trades on UniPad pools.</span>
      </div>
      {s.state === "signin" ? <SignIn s={s} />
        : s.state === "loading" ? <Skeleton className="h-24 w-full" />
        : s.state === "error" ? <p className="text-[13px] text-mut">Could not read your trades just now. It retries every 30 s.</p>
        : s.positions.length === 0 ? <p className="text-[13px] text-mut">No trades on UniPad yet. Buy a token and it shows here.</p>
        : (
          <>
            <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[
                ["Value", <Money key="v" v={s.totals.valueUsd} why={UNPRICED} />],
                ["Cost", <Money key="c" v={s.totals.costUsd} why="Nothing held with a cost basis." />],
                ["Unrealised", <span key="u"><Money v={s.totals.unrealizedUsd} why="Nothing held has a known cost and price." pnl />{s.totals.unrealizedPct !== null && <span className={clsx("num ml-1 text-[12px]", s.totals.unrealizedPct >= 0 ? "text-up" : "text-down")}>{fmtPct(s.totals.unrealizedPct, { sign: true })}</span>}</span>],
                ["Realised", <Money key="r" v={s.totals.realizedUsd} why={UNPRICED} pnl />],
              ].map(([k, v]) => (
                <div key={k as string} className="rounded-xl bg-white/[0.03] px-3 py-2">
                  <div className="text-[11px] text-mut">{k}</div>
                  <div className="text-[15px] font-semibold text-white">{v}</div>
                </div>
              ))}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] whitespace-nowrap text-[13px]">
                <thead className="text-left text-[11px] text-mut">
                  <tr>
                    <th className="py-1 pr-3 font-normal">Token</th>
                    <th className="py-1 pr-3 text-right font-normal">Amount</th>
                    <th className="py-1 pr-3 text-right font-normal">Avg entry</th>
                    <th className="py-1 pr-3 text-right font-normal">Cost</th>
                    <th className="py-1 pr-3 text-right font-normal">Value</th>
                    <th className="py-1 pr-3 text-right font-normal">Unrealised</th>
                    <th className="py-1 text-right font-normal">Realised</th>
                  </tr>
                </thead>
                <tbody>
                  {[...s.positions].sort((a, b) => Number(b.val.heldQty > 0) - Number(a.val.heldQty > 0) || b.pos.lastAt - a.pos.lastAt).map((p) => <Row key={`${p.chain}:${p.address}`} p={p} />)}
                </tbody>
              </table>
            </div>
            {(s.totals.partialRows > 0 || s.totals.unpricedRows > 0 || s.partialChains.length > 0 || !!s.otherNote) && (
              <p className="mt-2 text-[11px] text-mut">
                {s.totals.partialRows > 0 && <>* {NO_BASIS} </>}
                {s.totals.unpricedRows > 0 && <>{s.totals.unpricedRows} position{s.totals.unpricedRows === 1 ? "" : "s"} left out of the dollar totals (price not read). </>}
                {s.partialChains.length > 0 && <>Only the newest launches were scanned on {s.partialChains.map((c) => networkOf(c)?.label ?? c).join(", ")}. </>}
                {s.otherNote}
              </p>
            )}
          </>
        )}
    </section>
  );
}
