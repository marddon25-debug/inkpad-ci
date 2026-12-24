"use client";
// The wallets on INK Launcher's desk (components/bundle/MultiChainBundle.tsx, `only`), and what all of them made of the token. A
// wallet is one line where its card is wide; on a phone, and beside the chart, it is a small card of its own: who it is and what it
// made, what it has, what it did. The sums are lib/inkpad/holderBook.ts's; what nobody can tell is "-", never a zero.
import { useMemo, useState } from "react";
import { fmtAmount, fmtPct, fmtUsd, fmtUsdCompact } from "@/lib/format";
import { INK_SUPPLY, inkSums, type InkHolder } from "@/lib/inkpad/holderBook";
import { inkAddr } from "@/lib/inkpad/address";
import { InkChip } from "./inkBits";

export interface InkDeskRow {
  address: string;
  /** brought in by its key */
  own: boolean;
  /** its balances: read, asked for and not had, on their way */
  state: "ok" | "unread" | "wait";
  /** ETH in it, null: not read */
  coin: number | null;
  h: InkHolder;
}

/** An amount of ETH. (what a sum leaves over past the ninth digit is rounding) */
export const deskEth = (n: number): string => fmtAmount(Math.abs(n) < 1e-9 ? 0 : n);
/** Money, to the cent; a large sum short. */
export const deskUsd = (n: number): string => {
  const a = Math.abs(n);
  return a < 1e-6 ? "$0.00" : a < 0.01 ? "<$0.01" : `${n < 0 ? "-" : ""}${a >= 100_000 ? fmtUsdCompact(a) : fmtUsd(Math.round(a * 100) / 100)}`;
};
/** With its sign: a gain says so. */
export const deskPlus = (n: number, text: string): string => (n > 0 && !/^(<|\$?0(\.0*)?$)/.test(text) ? `+${text}` : text);
export const deskTone = (n: number | null): "up" | "down" | undefined => (n === null || Math.abs(n) < 1e-9 ? undefined : n > 0 ? "up" : "down");
/** What a token of those that were bought cost, as the market cap at that price. */
export const deskEntry = (entry: number | null, usd: number): string => (entry !== null && entry > 0 && usd > 0 ? fmtUsdCompact(entry * INK_SUPPLY * usd) : "-");

/** One figure in a well: its name, what it is, and what else there is to say about it. */
export function DeskFig({ k, v, sub, tone, big, title }: { k: string; v: React.ReactNode; sub?: React.ReactNode; tone?: "up" | "down"; big?: boolean; title?: string }) {
  return (
    <div className="ink-dk-fig" data-big={big ? "" : undefined} data-tone={tone} title={title}>
      <dt>{k}</dt>{" "}
      <dd className="num">{v}</dd>{sub ? <>{" "}<dd className="num ink-dk-sub">{sub}</dd></> : null}
    </div>
  );
}

const Cell = ({ c, k, v, unit }: { c: string; k: string; v: React.ReactNode; unit?: string }) => <span data-c={c}>{unit ? null : <><small>{k}</small>{" "}</>}<b className="num">{v}</b>{unit ? <small> {unit}</small> : null}</span>;

/** Who a wallet is: its number here, its address, and what there is to know about it. */
export function DeskWho({ name, address, url, h, own, tag }: { name?: string; address: string; url: string; h: InkHolder; own?: boolean; tag?: string }) {
  return (
    <span data-c="who">
      {name ? <b className="ink-dk-name">{name}</b> : null}{name ? " " : null}
      <a href={url} target="_blank" rel="noopener noreferrer" className="num tap hover:text-fg">{inkAddr(address)}</a>
      {own ? <span data-desk-own className="ink-dk-tag">Imported</span> : null}
      {tag ? <InkChip tone={tag === "Creator" ? "warn" : "acc"}>{tag}</InkChip> : null}
      {h.sent ? <InkChip tone="warn" title="It has less than its trades left it: tokens were moved out without a sale">Moved out</InkChip> : h.extra ? <InkChip title="It has more than it bought: tokens were sent to it. Those are not counted in its gain">Received</InkChip> : null}
    </span>
  );
}

/** What a wallet has, did and made: the cells that this list and the holders' share. `read`: the trades are in. */
export function DeskCells({ h, symbol, usd, read, coin, time, instead }: {
  h: InkHolder; symbol: string; usd: number; read: boolean;
  /** its ETH, as text */
  coin?: string;
  /** for how long it has held, or when it left */
  time?: { k: string; v: string };
  /** what stands in the place of what it did (a field) */
  instead?: React.ReactNode;
}) {
  const b = h.book, tone = deskTone(h.total);
  return (<>
    <span data-c="has">
      {coin !== undefined ? <Cell c="coin" k="ETH" v={coin} unit={/\d/.test(coin) ? "ETH" : undefined} /> : null}
      <span data-c="tok"><b className="num">{h.held === null ? "-" : fmtAmount(h.held)}</b><small> ${symbol}</small>{" "}<em className="num">{h.held === null ? "-" : fmtPct((h.held / INK_SUPPLY) * 100)}</em></span>
      {time ? <Cell c="time" k={time.k} v={time.v} /> : null}
    </span>
    {instead ? <span data-c="amt">{instead}</span> : (
      <span data-c="did">
        <Cell c="buy" k="Bought" v={read ? deskEth(b?.paid ?? 0) : "-"} />
        <Cell c="sell" k="Sold" v={read ? deskEth(b?.got ?? 0) : "-"} />
        <Cell c="entry" k="Entry" v={deskEntry(h.entry, usd)} />
      </span>
    )}
    <span data-c="pl" data-tone={tone}><b className="num">{h.total === null ? "-" : `${deskPlus(h.total, deskEth(h.total))} ETH`}</b>{h.pct !== null ? <>{" "}<em className="num">{fmtPct(h.pct, { sign: true })}</em></> : null}</span>
  </>);
}
/** The names of the columns, where the rows are lines. */
export const DeskHead = ({ of }: { of: readonly (readonly [cell: string, name: string])[] }) => <div className="ink-dk-head" aria-hidden="true">{of.map(([c, n]) => <span key={c} data-c={c}>{n}</span>)}</div>;
/** Shows a wallet's trades, and pressed again everybody's. (inside a row that is picked by a press) */
export function DeskLook({ address, of, look, onLook }: { address: string; of: string; look: string | null; onLook: (address: string | null) => void }) {
  const on = look?.toLowerCase() === address.toLowerCase();
  return <button type="button" data-c="act" data-desk-look={address} aria-pressed={on} aria-label={`Trades of ${of}`} className="ink-dk-go" onClick={(e) => { e.preventDefault(); onLook(on ? null : address); }}>Trades</button>;
}

/** What all wallets made together: over those whose gain is known, with a word about the others. */
export function InkDeskTotals({ rows, price, usd, read }: {
  rows: readonly InkDeskRow[];
  /** a token in ETH and an ETH in dollars, 0: not known */
  price: number; usd: number;
  /** the list of trades is in */
  read: boolean;
}) {
  const had = rows.filter((r) => r.h.held !== null), s = inkSums(rows.map((r) => r.h), 0);
  const tokens = had.reduce((a, r) => a + r.h.held!, 0), bought = rows.reduce((a, r) => a + (r.h.book?.bought ?? 0), 0);
  const worth = had.length > 0 && (price > 0 || !tokens) ? s.worth : null, made = read && s.known > 0 ? s.total : null;
  const money = (n: number | null) => (n !== null && usd > 0 ? deskUsd(n * usd) : null), eth = (n: number | null) => (n === null ? "-" : `${deskEth(n)} ETH`);
  const unread = rows.filter((r) => r.state === "unread").length, moved = rows.filter((r) => r.h.sent).length;
  const note = [unread ? `${unread} not read` : "", moved && read ? `${moved} left out of the P&L: tokens moved out without a sale` : ""].filter(Boolean).join(" · ");
  return (
    <div className="ink-dk" data-desk-sums>
      <dl className="ink-dk-figs">
        <DeskFig big k="P&L" tone={deskTone(made)} v={made === null ? "-" : `${deskPlus(made, deskEth(made))} ETH`}
          sub={made === null ? null : <>{s.pct === null ? null : fmtPct(s.pct, { sign: true })}{usd > 0 ? <>{" "}<span>{deskPlus(made, deskUsd(made * usd))}</span></> : null}</>} />
        <DeskFig k="Bought" v={eth(read ? s.paid : null)} sub={money(read ? s.paid : null)} />
        <DeskFig k="Sold" v={eth(read ? s.got : null)} sub={money(read ? s.got : null)} />
        <DeskFig k="Held worth" v={eth(worth)} sub={money(worth)} />
        <DeskFig k="Entry" v={deskEntry(read && bought > 0 ? s.paid / bought : null, usd)} sub="market cap" />
        <DeskFig k="Supply" v={had.length ? fmtPct((tokens / INK_SUPPLY) * 100) : "-"} sub={had.length ? fmtAmount(tokens) : null} />
        <DeskFig k="In profit" v={made === null ? "-" : `${s.up} of ${s.known}`} sub={made === null ? null : s.known === 1 ? "wallet" : "wallets"} />
      </dl>
      {note ? <p role="status" className="ink-dk-note" data-desk-left>{note}</p> : null}
    </div>
  );
}

type Sort = "list" | "pnl" | "tokens" | "eth";
const SORTS: readonly (readonly [Sort, string, (r: InkDeskRow) => number | null])[] = [["list", "Number", () => 0], ["pnl", "P&L", (r) => r.h.total], ["tokens", "Tokens", (r) => r.h.held], ["eth", "ETH", (r) => r.coin]];
const HEAD = [["who", "Wallet"], ["coin", "ETH"], ["tok", "Tokens"], ["buy", "Bought"], ["sell", "Sold"], ["entry", "Entry"], ["pl", "P&L"]] as const;

export function InkDeskWallets({ rows, symbol, usd, read, picked, onPick, amounts, onAmount, look, onLook, url }: {
  rows: readonly InkDeskRow[]; symbol: string; usd: number; read: boolean;
  picked: ReadonlySet<string>; onPick: (address: string) => void;
  /** the amounts typed wallet by wallet ("Per wallet"); without them no row has a field */
  amounts?: Readonly<Record<string, string>>; onAmount: (address: string, v: string) => void;
  /** the wallet whose trades are shown beside the chart */
  look: string | null; onLook: (address: string | null) => void;
  url: (address: string) => string;
}) {
  const [by, setBy] = useState<Sort>("list");
  const list = useMemo(() => {
    const all = rows.map((r, i) => ({ r, n: i + 1 })), of = SORTS.find(([k]) => k === by)![2], at = (x: { r: InkDeskRow }) => of(x.r) ?? -Infinity;
    return by === "list" ? all : all.sort((a, b) => at(b) - at(a) || a.n - b.n); // (what did not read comes last)
  }, [rows, by]);
  return (
    <div className="ink-dk" data-desk-list data-with={amounts ? "amt" : undefined}>
      {rows.length > 1 ? (
        <label className="ink-dk-sort"><span>Sort by</span>
          <select className="input" value={by} onChange={(e) => setBy(e.target.value as Sort)} data-desk-sort>{SORTS.map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select>
        </label>
      ) : null}
      <DeskHead of={HEAD} />
      <div data-desk-wallets className="ink-dk-rows">
        {list.map(({ r, n }) => {
          const short = inkAddr(r.address);
          return (
            <label key={r.address} className="ink-dk-row" style={{ contentVisibility: "auto", containIntrinsicSize: "auto 98px" }}>
              <input type="checkbox" data-c="lead" aria-label={`Pick W${n}`} checked={picked.has(r.address)} onChange={() => onPick(r.address)} />
              <DeskWho name={`W${n}`} address={r.address} url={url(r.address)} h={r.h} own={r.own} />
              <DeskCells h={r.h} symbol={symbol} usd={usd} read={read} coin={r.coin !== null ? fmtAmount(r.coin) : r.state === "unread" ? "Not read" : "-"}
                instead={amounts ? <><input value={amounts[r.address] ?? ""} onClick={(e) => e.preventDefault()} onChange={(e) => onAmount(r.address, e.target.value.replace(/,/g, ".").replace(/[^0-9.]/g, ""))} inputMode="decimal" placeholder="0.0" aria-label={`Buy amount for ${short}`} /><small>ETH</small></> : undefined} />
              <DeskLook address={r.address} of={`W${n}`} look={look} onLook={onLook} />
            </label>
          );
        })}
      </div>
    </div>
  );
}
