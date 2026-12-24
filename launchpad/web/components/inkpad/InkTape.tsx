"use client";
// The landed trades of a token, for every INK page that lists them: rows of glass with a drop of ink for the side, and a
// pour behind each row as wide as the trade is large. A real table underneath (its roles are written out, because the rows
// are laid out as a grid): one line where the card is wide, two on a phone.
import clsx from "clsx";
import { ExternalLink } from "@/components/icons";
import { fmtAmount, fmtCompact } from "@/lib/format";
import { inkAddr } from "@/lib/inkpad/address";
import { inkRowFill, inkShort } from "@/lib/inkpad/chartShapes";
import type { InkWindow } from "@/lib/inkpad/board";
import { inkAgo, InkChange, InkChip } from "./inkBits";

export interface InkTapeRow { key: string; time: number; side: "buy" | "sell"; tokens: number; base: number; trader?: string | null; txHash: string; /** what the whole supply was worth at its price, as text (with `coin`) */ cap?: string }

/** The same drop the chart draws: tip up for a buy, tip down for a sell. */
export function InkDrop({ side, size = 16 }: { side: "buy" | "sell"; size?: number }) {
  return (
    <svg className={clsx("ink-drop", side === "sell" && "rotate-180")} data-side={side} width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d="M8 .9c2.9 3.5 5.3 6.1 5.3 9a5.3 5.3 0 0 1-10.6 0C2.7 7 5.1 4.4 8 .9z" fill="currentColor" />
      <path d="M5.4 9.7a2.7 2.7 0 0 0 1.7 2.7" fill="none" stroke="#fff" strokeOpacity=".8" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  );
}

export function InkTape({ rows, symbol, worth, coin, me, creator, names, since = Infinity, txUrl, whoUrl }: {
  rows: readonly InkTapeRow[];
  symbol: string;
  /** a trade's size in money, as text ("-" when its price did not read) */
  worth: (base: number) => string;
  /** the same in the coin it was paid in, as text: a second line on a phone, a column beside the money (and the market cap) where there is room */
  coin?: (base: number) => string;
  me?: string | null;
  creator?: string | null;
  /** names for some wallets (lower case), shown beside their address: the Bundler's W1, W2 */
  names?: ReadonlyMap<string, string>;
  /** trades after this moment landed while the page was open: they pour in */
  since?: number;
  txUrl: (hash: string) => string | null | undefined;
  whoUrl: (address: string) => string | null | undefined;
}) {
  const largest = rows.reduce((m, r) => Math.max(m, r.base), 0);
  const is = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
  return (
    <div className="ink-tape mt-3 overflow-x-auto" data-more={coin ? "" : undefined}>
      <table role="table">
        <thead role="rowgroup"><tr role="row">
          <th role="columnheader" data-c="side">Trade</th><th role="columnheader" data-c="amount">{symbol}</th><th role="columnheader" data-c="value">Value</th>
          {coin ? <><th role="columnheader" data-c="coin">ETH</th><th role="columnheader" data-c="cap">Market cap</th></> : null}
          <th role="columnheader" data-c="who">Wallet</th><th role="columnheader" data-c="time">Time</th><th role="columnheader" data-c="tx"><span className="sr-only">Transaction</span></th>
        </tr></thead>
        <tbody role="rowgroup">
          {rows.map((t) => {
            const tx = txUrl(t.txHash), who = t.trader ? whoUrl(t.trader) : null, name = names?.get((t.trader ?? "").toLowerCase()), tag = name ?? (is(t.trader, me) ? "You" : is(t.trader, creator) ? "Creator" : "");
            return (
              <tr role="row" key={t.key} data-side={t.side} data-named={name ? "" : undefined} style={{ "--pour": `${inkRowFill(t.base, largest)}%` } as React.CSSProperties} className={clsx(t.time > since && (t.side === "buy" ? "lq-new-up" : "lq-new-down"))}>
                <td role="cell" data-c="side"><span className="ink-tape-drop"><InkDrop side={t.side} /></span><span className="ink-tape-side">{t.side === "buy" ? "Buy" : "Sell"}</span></td>
                <td role="cell" data-c="amount" className="num">{t.tokens < 1 ? fmtAmount(t.tokens) : inkShort(fmtCompact(t.tokens))}<span className="ink-tape-unit"> {symbol}</span></td>
                <td role="cell" data-c="value" className="num">{worth(t.base)}</td>
                {coin ? <><td role="cell" data-c="coin" className="num">{coin(t.base)}<span className="ink-tape-eth"> ETH</span></td><td role="cell" data-c="cap" className="num">{t.cap ?? "-"}</td></> : null}
                <td role="cell" data-c="who" className="num">
                  {who ? <a href={who} target="_blank" rel="noopener noreferrer" className="tap hover:text-fg">{inkAddr(t.trader)}</a> : <span>{inkAddr(t.trader) || "-"}</span>}
                  {tag ? <InkChip tone={tag === "Creator" ? "warn" : "acc"}>{tag}</InkChip> : null}
                </td>
                <td role="cell" data-c="time" className="num">{coin ? inkAgo(t.time).replace(/ ago$/, "").replace("just now", "now") : inkAgo(t.time)}</td>
                <td role="cell" data-c="tx">{tx ? <a href={tx} target="_blank" rel="noopener noreferrer" aria-label="View the transaction" className="tap hover:text-fg"><ExternalLink size={14} /></a> : "-"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Buys against sells among the landed trades, per look-back window ("-" until the trades were read). */
export function InkWindows({ windows }: { windows: readonly InkWindow[] | null }) {
  return (
    <div className="order-4 grid grid-cols-4 gap-1.5 sm:gap-2.5" data-ink-windows>
      {(windows ?? ["5M", "1H", "6H", "24H"].map((k) => ({ k, buys: 0, sells: 0, changePct: null as number | null }))).map((w) => {
        const { buys, sells } = w, n = buys + sells, more = (w as InkWindow & { cut?: true }).cut ? "+" : "";
        return (
          <div key={w.k} className="ink-card ink-win min-w-0">
            <div className="flex items-center justify-between gap-2 text-[11.5px] font-semibold text-mut">
              <span>{w.k}</span>
              {w.changePct !== null ? <InkChange pct={w.changePct} className="!bg-transparent !px-0 !py-0" /> : <span className="num">-</span>}
            </div>
            <div className="ink-win-bar" aria-hidden data-none={n === 0 || undefined}>{n > 0 ? <><span className="bg-up" style={{ flexGrow: buys }} /><span className="bg-down" style={{ flexGrow: sells }} /></> : null}</div>
            <div className="num mt-1.5 flex flex-wrap items-center justify-between gap-x-2 text-[11px] leading-4"><span className="text-up">{windows ? `${buys}${more}` : "-"} {buys === 1 && !more ? "buy" : "buys"}</span><span className="text-down">{windows ? `${sells}${more}` : "-"} {sells === 1 && !more ? "sell" : "sells"}</span></div>
          </div>
        );
      })}
    </div>
  );
}
