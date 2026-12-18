"use client";
// THE BUNDLE DESK'S TRADE HISTORY (owner 2026-12-12: "needs to show trades history there as well"). The terminal's tape
// data, not a second one: the desk's live trades (the terminal route's snapshot + live tail through useLiveTrades:
// receipt-backed fills only, no row before its success receipt) and the terminal's own "Load more" path
// (`?before=<time>:<tx>`, 200 a page, the store's guarded rows: one row per swap, lib/tapeLegs.ts oneRowPerSwap), merged
// per transaction + wallet + side like the terminal's list (mergeTxLegs). Filters: all / desk wallets only / without
// them, buys / sells, one wallet (click a wallet here or a holder in the Holder book).
import { useMemo, useState } from "react";
import { useToast } from "@/components/Toast";
import { ExternalLink } from "@/components/icons";
import type { TerminalTrade } from "@/lib/server/terminal";
import { canonical } from "@/lib/devWallets";
import { tapeKey } from "@/lib/bundleDesk";
import { mergeTxLegs } from "@/lib/tapeLegs";
import { STRK } from "@/lib/starknet/constants";
import { fmtCompact, fmtUsd, fmtUsdCompact, shortAddr } from "@/lib/format";
import { holdText } from "@/lib/starknet/holderPnl";
import { useDeskHide, useDeskLayout, useWalletLabels } from "@/lib/client/deskLayout";
import { isOurs } from "@/lib/starknet/ourWallets";
import type { TradeCol } from "@/lib/starknet/deskLayout";
import { InlineError } from "@/components/bundle/DeskSection";

type Who = "all" | "desk" | "others";
type SideF = "all" | "buy" | "sell";
const STRK_C = canonical(STRK.address);
/** The STRK side of a row: its pool names the quote pair; a pool-less row is the pair's quote when that is STRK. */
const strkOf = (t: TerminalTrade & { pool?: string }, pairIsStrk: boolean): number | null =>
  t.pool ? (t.pool.split(":").slice(0, 2).map(canonical).includes(STRK_C) && t.quoteAmount > 0 ? t.quoteAmount : null) : pairIsStrk && t.quoteAmount > 0 ? t.quoteAmount : null;

export function DeskTrades({ termUrl, trades, supply, quoteSym, devs, creator, mine, wallet, onWallet }: {
  termUrl: string; trades: readonly TerminalTrade[]; supply: number; quoteSym: string; devs: ReadonlySet<string>; creator: string;
  mine: ReadonlySet<string>; wallet: string | null; onWallet: (a: string | null) => void;
}) {
  const toast = useToast();
  const [layout] = useDeskLayout();
  const col = (c: TradeCol) => !layout.hide.trades.includes(c);
  const labels = useWalletLabels();
  const [moreErr, setMoreErr] = useState(false);
  const [who, setWho] = useState<Who>("all");
  const [side, setSide] = useState<SideF>("all");
  const [mcap, setMcap] = useState(true);
  // "Hide our trades": the desk's wallets and STARKPad's platform / owner wallets, saved on this browser (owner 2026-12-12)
  const [hide, setHide] = useDeskHide();
  const [n, setN] = useState(100);
  const [older, setOlder] = useState<TerminalTrade[]>([]);
  const [next, setNext] = useState<string | null | undefined>(undefined); // undefined: not asked yet; null: nothing older
  const [busy, setBusy] = useState(false);
  const insider = (a: string) => (creator && canonical(a) !== canonical(creator) ? "LINKED" : "DEV");

  const list = useMemo(() => {
    if (!older.length) return trades as TerminalTrade[];
    const seen = new Set(trades.map(tapeKey));
    const out = [...older.filter((t) => !seen.has(tapeKey(t))), ...trades];
    for (let i = 1; i < out.length; i++) if (out[i].time < out[i - 1].time) return [...out].sort((a, b) => a.time - b.time);
    return out;
  }, [older, trades]);
  const merged = useMemo(() => mergeTxLegs(list).reverse(), [list]);
  const w = wallet ? canonical(wallet) : "";
  const kept = useMemo(() => merged.filter((t) => {
    const k = canonical(t.trader);
    if (w && k !== w) return false;
    if (who === "desk" && !mine.has(k)) return false;
    if (who === "others" && mine.has(k)) return false;
    if (hide.trades && !w && isOurs(k, mine)) return false;
    return side === "all" || t.side === side;
  }), [merged, w, who, side, mine, hide.trades]);
  const rows = kept.slice(0, n);

  const loadMore = async () => {
    if (kept.length > n) return setN((x) => x + 100);
    if (busy || next === null) return;
    const first = list[0];
    const cur = next ?? (first ? `${first.time}:${first.txHash.toLowerCase()}` : null);
    if (!cur) return;
    setBusy(true);
    setMoreErr(false);
    try {
      const r = await fetch(`${termUrl}&before=${encodeURIComponent(cur)}`);
      if (!r.ok) throw new Error(String(r.status));
      const j = (await r.json()) as { trades?: TerminalTrade[]; next?: { t: number; tx: string } | null };
      const got = Array.isArray(j.trades) ? j.trades : [];
      setOlder((o) => { const seen = new Set(o.map(tapeKey)); return [...got.filter((t) => !seen.has(tapeKey(t))), ...o]; });
      setNext(j.next ? `${j.next.t}:${j.next.tx}` : null);
      setN((x) => x + 100);
    } catch {
      setMoreErr(true);
      toast({ kind: "err", text: "Older trades didn't load" });
    } finally {
      setBusy(false);
    }
  };
  const more = kept.length > n || next !== null;
  const now = Math.floor(Date.now() / 1000);
  const seg = <V extends string>(v: V, cur: V, set: (v: V) => void, label: string) => (
    <button type="button" role="radio" aria-checked={cur === v} onClick={() => set(v)} className={`inline-flex min-h-11 items-center rounded-md px-2.5 font-semibold sm:min-h-8 focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc ${cur === v ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>{label}</button>
  );
  const pairIsStrk = quoteSym === "STRK";

  return (
    <div className="space-y-2 text-xs" data-desk-trades-list>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1" role="radiogroup" aria-label="Whose trades">{seg("all", who, setWho, "All")}{seg("desk", who, setWho, "Desk wallets only")}{seg("others", who, setWho, "Exclude desk wallets")}</div>
        <div className="flex gap-1" role="radiogroup" aria-label="Side">{seg("all", side, setSide, "Buys + sells")}{seg("buy", side, setSide, "Buys")}{seg("sell", side, setSide, "Sells")}</div>
        <button type="button" onClick={() => setHide({ trades: !hide.trades })} aria-pressed={hide.trades} title="Our wallets: this desk's wallets and STARKPad's platform / owner wallets" className={`inline-flex min-h-11 items-center rounded-md px-2.5 font-semibold sm:min-h-8 ${hide.trades ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`} data-hide-our-trades>Hide our trades</button>
        <button type="button" onClick={() => setMcap((v) => !v)} className="inline-flex min-h-11 items-center rounded-md px-2.5 font-semibold text-mut hover:text-fg sm:min-h-8" aria-pressed={mcap}>{mcap ? "Showing market cap" : "Showing price"}</button>
        {wallet && <button type="button" onClick={() => onWallet(null)} className="inline-flex min-h-11 items-center rounded-full border border-acc/40 bg-acc/10 px-3 font-semibold text-acc sm:min-h-8" data-desk-trades-wallet>Wallet {shortAddr(wallet)} (clear)</button>}
        <span className="ml-auto text-[11px] text-mut">{kept.length.toLocaleString("en-US")} trade{kept.length === 1 ? "" : "s"} loaded · landed only</span>
      </div>
      {!rows.length ? (
        <p className="py-6 text-center text-mut" data-desk-trades-none>{merged.length ? "No trades match these filters. Pick All and Buys + sells, or clear the wallet." : "No trades yet: the first landed buy or sell shows here."}</p>
      ) : (
        <div className="overflow-auto overscroll-contain rounded-lg border border-white/[0.05]" style={{ maxHeight: "var(--desk-h, 560px)" }}>
          <table className="w-full whitespace-nowrap text-[12px] leading-5">
            <thead className="sticky top-0 z-10 bg-[#070727]/95 backdrop-blur">
              <tr className="text-left text-[10px] uppercase tracking-wide text-mut">
                <th className="py-2 pl-2 pr-3 font-semibold">Time</th>
                <th className="py-2 pr-3 font-semibold">Side</th>
                {col("usd") && <th className="py-2 pr-3 text-right font-semibold">USD</th>}
                {col("strk") && <th className="hidden py-2 pr-3 text-right font-semibold sm:table-cell">STRK</th>}
                {col("tokens") && <th className="hidden py-2 pr-3 text-right font-semibold sm:table-cell">Tokens</th>}
                {col("mcap") && <th className="hidden py-2 pr-3 text-right font-semibold md:table-cell">{mcap ? "Mcap" : "Price"}</th>}
                {col("wallet") && <th className="py-2 pr-3 font-semibold">Wallet</th>}
                {col("tx") && <th className="py-2 font-semibold"><span className="sr-only">Tx</span></th>}
              </tr>
            </thead>
            <tbody className="num">
              {rows.map((t) => {
                const k = canonical(t.trader);
                const s = strkOf(t as TerminalTrade & { pool?: string }, pairIsStrk);
                return (
                  <tr key={`${t.txHash}|${k}|${t.side}`} className={`border-t border-white/[0.04] ${mine.has(k) ? "bg-acc/[0.04]" : ""}`} data-desk-trade-row>
                    <td className="py-1.5 pl-2 pr-3 text-mut" title={new Date(t.time * 1000).toLocaleString()}>{holdText(now - t.time)} ago</td>
                    <td className="py-1.5 pr-3"><span className={`rounded-md px-1.5 py-0.5 font-sans text-[11px] font-semibold ${t.side === "buy" ? "bg-up/[0.14] text-up" : "bg-down/[0.14] text-down"}`}>{t.side === "buy" ? "Buy" : "Sell"}</span></td>
                    {col("usd") && <td className={`py-1.5 pr-3 text-right ${t.side === "buy" ? "text-up" : "text-down"}`}>{t.valueUsd > 0 ? fmtUsdCompact(t.valueUsd) : "-"}</td>}
                    {col("strk") && <td className="hidden py-1.5 pr-3 text-right sm:table-cell">{s === null ? "-" : fmtCompact(s)}</td>}
                    {col("tokens") && <td className="hidden py-1.5 pr-3 text-right sm:table-cell">{t.tokenAmount > 0 ? fmtCompact(t.tokenAmount) : "-"}</td>}
                    {col("mcap") && <td className="hidden py-1.5 pr-3 text-right text-fg/75 md:table-cell" title={t.priceUsd > 0 ? `Price ${fmtUsd(t.priceUsd)}` : undefined}>{!(t.priceUsd > 0) ? "-" : mcap ? (supply > 0 ? fmtUsdCompact(t.priceUsd * supply) : "-") : fmtUsd(t.priceUsd)}</td>}
                    {col("wallet") && <td className="py-1.5 pr-3">
                      {labels[k]?.name && <span className="mr-1 font-sans font-semibold text-fg" title={labels[k]?.note || "Your name for this desk wallet (this browser only)"}>{labels[k].name}</span>}
                      <button type="button" onClick={() => onWallet(w === k ? null : t.trader)} title={`${t.trader}: show only its trades`} className="min-h-8 rounded font-mono text-mut transition hover:text-acc focus-visible:outline focus-visible:outline-2 focus-visible:outline-acc">{shortAddr(t.trader)}</button>
                      {devs.has(k) && (insider(t.trader) === "LINKED" ? <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-white/35 align-middle" title="Linked to the launch: received tokens in the launch transaction (an allocation or airdrop), was funded by the creator, or traded in the same transaction as the creator" aria-label="Linked wallet" /> : <span className="ml-1 rounded bg-warn/15 px-1 text-[10px] font-bold text-warn">DEV</span>)}
                      {mine.has(k) && <span className="ml-1 rounded bg-acc/15 px-1 text-[10px] font-bold text-acc" title="One of this desk's wallets">desk</span>}
                      {"via" in t && typeof t.via === "string" && t.via && <span className="ml-1 text-[10px] text-mut/70" title={`Executed through ${t.via}; the wallet shown is the real buyer or seller`} data-trade-via>via {t.via}</span>}
                    </td>}
                    {col("tx") && <td className="py-1.5 text-right"><a href={`https://voyager.online/tx/${t.txHash}`} target="_blank" rel="noreferrer" aria-label="Open the transaction on Voyager" className="inline-grid h-8 w-8 place-items-center text-mut hover:text-acc"><ExternalLink size={12} /></a></td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {moreErr && <InlineError text="Older trades didn't load." onRetry={() => void loadMore()} busy={busy} />}
      {more && merged.length > 0 && (
        <button type="button" onClick={() => void loadMore()} disabled={busy} aria-busy={busy} className="min-h-11 w-full rounded-lg border border-white/[0.07] text-xs font-semibold text-mut transition hover:border-white/15 hover:text-fg disabled:animate-pulse" data-desk-trades-more>{busy ? "Loading…" : "Load more"}</button>
      )}
    </div>
  );
}
