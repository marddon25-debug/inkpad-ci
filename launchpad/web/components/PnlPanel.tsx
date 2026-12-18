"use client";
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Avatar, Skeleton } from "./ui";
import { Check, Info } from "./icons";
import { fmtCompact, timeAgo } from "@/lib/format";
import { readSignedUsd, readUsd, type UsdReading } from "@/lib/usd";
import { useChain } from "./ChainProvider";
import { saveProfile, type ProfileIdentity, type PublicActivity, type PublicPnl, type PublicTradedToken } from "@/lib/client/profile";

/* ── This wallet's money, through the one doctrine (`lib/usd.ts`) ──────────────────────
 *
 * Realised PnL, volume and estimated fees are each `<a figure in the pair's quote asset> *
 * <that asset's USD price>`, and this panel printed all three as raw dollars. With CoinGecko
 * refused that published ./server/prices' fixed anchor as somebody's trading record, on their
 * own profile page, under their address. `PublicPnl` now carries the quote twins and names
 * the read that failed; these three lines are the whole consumer side of that. */
const realised = (p: PublicPnl): UsdReading =>
  readSignedUsd({ data: p, usd: p.realizedUsd, base: p.realizedQuote, quoteSymbol: p.quoteSymbol });
const volume = (p: PublicPnl): UsdReading =>
  readUsd({ data: p, usd: p.volumeUsd, base: p.volumeQuote, quoteSymbol: p.quoteSymbol });
/** -1 is the producer's "the platform fee could not be read" sentinel, which is a different
 *  absence from a missing USD reference and keeps its own dash. */
const fees = (p: PublicPnl): UsdReading =>
  p.feeEstUsd < 0
    ? { state: "unread", text: "-", title: "The platform fee could not be read, so this estimate was not computed." }
    : readUsd({ data: p, usd: p.feeEstUsd, base: p.feeEstQuote, quoteSymbol: p.quoteSymbol });
/** The per-token row in the list below. Same decision, one quote asset. */
const rowRealised = (p: NonNullable<PublicTradedToken["pnl"]>): UsdReading =>
  readSignedUsd({ data: p, usd: p.realizedUsd, base: p.realizedQuote, quoteSymbol: p.quoteSymbol });

/**
 * PnL sharing. Default is PRIVATE and the server never sends the numbers unless this
 * wallet signed an opt-in, so "hidden" here means the payload genuinely does not carry
 * sizes, entry prices or open positions - not that they are hidden with CSS.
 */
export function PnlPanel({ id, act, loading, isOwner, onSaved }: { id: ProfileIdentity; act: PublicActivity | null; loading: boolean; isOwner: boolean; onSaved: () => void }) {
  const { chain, cfg } = useChain();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const toggle = async (next: boolean) => {
    setBusy(true);
    setErr("");
    try {
      // Full record every time: name and bio ride along unchanged.
      await saveProfile({ address: id.address, chain, name: id.name, bio: id.bio, sharePnl: next });
      onSaved();
    } catch (e: any) {
      setErr(String(e?.message ?? "save failed"));
    } finally {
      setBusy(false);
    }
  };

  const shared = !!act?.sharePnl && !!act?.pnl;
  const pnl = act?.pnl ?? null;

  return (
    <div className="glass p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="label">PnL</span>
        {isOwner ? (
          <button
            type="button"
            role="switch"
            aria-checked={id.sharePnl}
            disabled={busy}
            onClick={() => toggle(!id.sharePnl)}
            className={clsx("btn btn-sm border", id.sharePnl ? "border-up/40 bg-up/10 text-up" : "border-white/[0.08] bg-white/[0.03] text-mut hover:text-fg")}
          >
            <span className={clsx("h-1.5 w-1.5 rounded-full", id.sharePnl ? "bg-up" : "bg-mut")} />
            {/* "Not shown", never "Private", and no lock glyph. A padlock promises confidentiality
                we cannot deliver: the trade tape is public and carries the trader, so anyone can
                recompute this. What the toggle actually controls is whether WE publish it. */}
            {busy ? "Sign in wallet…" : id.sharePnl ? "Shared" : "Not shown"}
          </button>
        ) : (
          <span className={id.sharePnl ? "chip-ok" : "chip-mut"}>
            {id.sharePnl ? <Check size={11} /> : <Info size={11} />}
            {id.sharePnl ? "shared" : "not shown"}
          </span>
        )}
      </div>

      {err && <p className="mt-2 text-xs text-danger">{err}</p>}

      {!id.sharePnl && (
        <div className="mt-3">
          <p className="text-sm text-mut">{isOwner ? "Your PnL is not shown on your profile." : "This wallet does not show its PnL."}</p>
          <Honesty className="mt-3" />
        </div>
      )}

      {id.sharePnl && loading && !act && (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-10 w-40" />
          <Skeleton className="h-16 w-full" />
        </div>
      )}

      {id.sharePnl && shared && pnl && (
        <>
          <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-1">
            {/* Coloured on the QUOTE figure, which is a reading. The product is 0 for every
                token when the quote asset has no USD reference at all, and a green/red cue
                driven off that would recolour a real loss as flat. */}
            <span
              className={clsx("num font-display text-3xl font-extrabold", pnl.realizedQuote > 0 ? "text-up" : pnl.realizedQuote < 0 ? "text-down" : "text-fg")}
              title={realised(pnl).title || undefined}
            >
              {realised(pnl).text}
            </span>
            <span className="hint pb-1">realised, {cfg.label}</span>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Tile label="Volume" r={volume(pnl)} />
            <Tile label="Est. fees + tax" r={fees(pnl)} sub="not deducted" />
            <Tile label="Closed" value={`${pnl.tokens}`} sub="tokens" />
            <Tile label="Win / loss" value={`${pnl.wins} / ${pnl.losses}`} />
          </div>

          {pnl.tokens === 0 && <p className="hint mt-2">No closed positions yet, so realised PnL is 0.</p>}
          {pnl.partial && <p className="mt-2 text-[11px] leading-snug text-warn">Some sells had no matching buy on these venues, so their cost basis is incomplete.</p>}

          <Counting act={act} chainLabel={cfg.label} className="mt-3" />
          <Honesty className="mt-2" />
        </>
      )}

      {id.sharePnl && !shared && !loading && <p className="hint mt-3">PnL is not available for this chain right now.</p>}
    </div>
  );
}

/** A tile takes EITHER a plain string (a count) or a `UsdReading` (money). The reading form
 *  carries its own reason, so a figure shown in quote units says why on hover. */
function Tile({ label, value, r, sub }: { label: string; value?: string; r?: UsdReading; sub?: string }) {
  return (
    <div className="tile" title={r?.title || undefined}>
      <div className="label">{label}</div>
      <div className={clsx("num mt-0.5 text-sm font-semibold", r && (r.state === "unread" || r.state === "no-unit") ? "text-mut" : undefined)}>
        {r ? r.text : value}
      </div>
      {sub && <div className="hint">{sub}</div>}
    </div>
  );
}

/** The exact scope of the number above it. An unqualified PnL that quietly drops tax is a
 *  lie the user will repeat, so this is not optional small print - it is part of the value. */
function Counting({ act, chainLabel, className }: { act: PublicActivity; chainLabel: string; className?: string }) {
  return (
    <ul className={clsx("space-y-1 border-t border-white/[0.06] pt-2 text-[11px] leading-snug text-mut", className)}>
      <li>
        <b className="text-fg">Counted</b> sells matched to buys at average cost, on {chainLabel}, from this launchpad&apos;s curve and pool. Amounts are read at the pool.
      </li>
      <li>
        <b className="text-fg">Not counted</b> gas, the platform fee and creator tax (estimated above, not subtracted), tokens still held, other chains, trades routed elsewhere.
      </li>
      {act.truncated && (
        <li>
          <b className="text-fg">Scanned</b> newest {act.scanned} of {act.total} tokens on this chain.
        </li>
      )}
      {act.otherLaunchpads && (
        <li>
          <b className="text-fg">Other launchpads</b> {act.otherLaunchpads.latest ? `showing the latest ${act.otherLaunchpads.latest.toLocaleString("en-US")} trades` : `${act.otherLaunchpads.trades.toLocaleString("en-US")} trades`} on {chainLabel}, from the Elysium market indexer{act.otherLaunchpads.complete ? "" : " (older trades still being read)"}.
        </li>
      )}
      {act.otherLaunchpadsUnread && (
        <li>
          <b className="text-fg">Other launchpads</b> did not read just now: their trades are missing here, not absent.
        </li>
      )}
    </ul>
  );
}

/** Never let the toggle imply privacy it cannot deliver. */
function Honesty({ className }: { className?: string }) {
  return (
    <p className={clsx("hint flex items-start gap-1.5", className)}>
      <Info size={11} className="mt-px shrink-0" />
      Trades stay public on-chain; this only hides them here.
    </p>
  );
}

/**
 * Tokens this wallet has traded. Always rendered - it is public launchpad activity - but
 * the per-token money column only exists when the owner shares it.
 */
export function TradedList({ act, loading }: { act: PublicActivity | null; loading: boolean }) {
  if (loading && !act) {
    return (
      <div className="space-y-2">
        {[0, 1, 2].map((i) => (
          <Skeleton key={i} className="h-14 w-full" />
        ))}
      </div>
    );
  }
  if (!act || act.traded.length === 0) return <p className="hint">No trades on this chain.</p>;

  return (
    <ul className="space-y-1.5">
      {act.traded.map((t) => (
        <li key={t.address}>
          <Link
            href={`/token/${t.address}`}
            className="flex items-center gap-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 transition hover:border-white/20 hover:bg-white/[0.05]"
          >
            <Avatar address={t.address} symbol={t.symbol} size={30} logo={t.logo} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold">{t.symbol}</span>
              <span className="hint block truncate">{t.name}</span>
            </span>
            <span className="shrink-0 text-right">
              <span className="num block text-xs">
                <b className="text-up">{t.buys}</b>
                <span className="text-mut"> / </span>
                <b className="text-down">{t.sells}</b>
              </span>
              <span className="hint block">{timeAgo(t.lastAt)}</span>
            </span>
            {t.pnl && (
              <span className="w-24 shrink-0 text-right">
                {/* One token, so there IS a unit to fall back to - this row never dashes out
                    a figure it has, it just states which unit the figure is in. */}
                <span
                  className={clsx("num block text-sm font-bold", t.pnl.realizedQuote > 0 ? "text-up" : t.pnl.realizedQuote < 0 ? "text-down" : "text-mut")}
                  title={rowRealised(t.pnl).title || undefined}
                >
                  {rowRealised(t.pnl).text}
                </span>
                <span className="hint block">{t.pnl.openQty > 0 ? `${fmtCompact(t.pnl.openQty)} open` : "flat"}</span>
              </span>
            )}
          </Link>
        </li>
      ))}
    </ul>
  );
}
