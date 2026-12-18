"use client";
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Skeleton, InfoTip } from "./ui";
import { Check, Info } from "./icons";
import { useChain } from "./ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { profileHref } from "@/lib/client/profile";
import { fmtAge, shortAddr, timeAgo } from "@/lib/format";
import { AddrName } from "@/components/AddrName";
import { readSignedUsd, readUsd, type UsdReading } from "@/lib/usd";
import type { WalletBoard, WalletRecord, WalletRow } from "@/lib/server/wallets";

// Types only (erased at build) - lib/server/wallets is server-only.

/**
 * Two boards, because they are two different claims.
 *
 *  - TRACK RECORD ranks published records. A wallet is here only if it signed the PnL
 *    opt-in, so every number on the row is one its owner chose to publish.
 *  - MOST ACTIVE ranks counts. It carries no PnL, no size and no volume for anyone, which
 *    is why it needs no consent: the set of fields is exactly what /u/<address> already
 *    shows for every wallet.
 *
 * Non-consenting wallets are EXCLUDED from the track-record board rather than anonymised.
 * Anonymising would be theatre: "wallet #4, 12 launches, 87% wins" is one grep of the
 * public trade tape away from a name, so a pseudonym would publish the numbers we said we
 * would withhold and add a false sense that it hadn't.
 */

/* A LEADERBOARD IS A CLAIM ABOUT A PERSON, published under their address and ranked, so it
 * is the last surface on the site that should print a number it cannot source. Both figures
 * on a row are `<a figure in the pair's quote asset> * <that asset's USD price>`, and this
 * table printed the products raw - so with CoinGecko refused it ranked wallets on
 * ./server/prices' fixed anchor. `WalletRecord` now carries the quote twins; `lib/usd.ts`
 * makes the decision. `quoteSymbol` is "" for a wallet whose pairs do not share one asset,
 * and that row is withheld rather than given a unit it does not have. */
const realised = (r: WalletRecord): UsdReading =>
  readSignedUsd({ data: r, usd: r.realizedUsd, base: r.realizedQuote, quoteSymbol: r.quoteSymbol });
const volume = (r: WalletRecord): UsdReading =>
  readUsd({ data: r, usd: r.volumeUsd, base: r.volumeQuote, quoteSymbol: r.quoteSymbol });

function Addr({ address }: { address: string }) {
  return (
    <Link href={profileHref(address)} className="num inline-flex items-center gap-1.5 transition hover:text-acc">
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-acc/50" />
      <AddrName address={address} />
    </Link>
  );
}

function Rank({ i }: { i: number }) {
  return <span className={clsx("num text-[11px] font-bold", i < 3 ? "text-acc" : "text-mut")}>#{i + 1}</span>;
}

function TrackRecordTable({ rows }: { rows: WalletRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-mut">
          <tr className="border-b border-white/[0.06]">
            <th className="px-3 py-2 text-left font-semibold">#</th>
            <th className="px-3 py-2 text-left font-semibold">Wallet</th>
            <th className="px-3 py-2 text-right font-semibold">Realised</th>
            <th className="px-3 py-2 text-right font-semibold">Win</th>
            <th className="px-3 py-2 text-right font-semibold">Launches</th>
            <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Hold</th>
            <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Early</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w, i) => {
            const r = w.record!;
            return (
              <tr key={w.address} className="border-b border-white/[0.03] transition hover:bg-white/[0.02]">
                <td className="px-3 py-2">
                  <Rank i={i} />
                </td>
                <td className="px-3 py-2">
                  <Addr address={w.address} />
                  <span className="hint block">{w.trades} trades</span>
                </td>
                <td className="px-3 py-2 text-right">
                  {/* Coloured on the QUOTE figure: it is the reading, and the product is 0 for
                      every wallet on a chain whose quote asset has no USD reference at all. */}
                  <span
                    className={clsx("num font-bold", r.realizedQuote > 0 ? "text-up" : r.realizedQuote < 0 ? "text-down" : "text-mut")}
                    title={realised(r).title || undefined}
                  >
                    {realised(r).text}
                  </span>
                  <span className="hint block" title={volume(r).title || undefined}>{volume(r).text} vol</span>
                  {r.partial && <span className="hint block text-warn">basis incomplete</span>}
                </td>
                <td className="num px-3 py-2 text-right">
                  {r.winRatePct < 0 ? "-" : `${r.winRatePct}%`}
                  <span className="hint block">
                    {r.wins}/{r.closed} closed
                  </span>
                </td>
                <td className="num px-3 py-2 text-right">{w.launches}</td>
                <td className="num hidden px-3 py-2 text-right sm:table-cell">{r.avgHoldSec < 0 ? "-" : fmtAge(r.avgHoldSec / 86400)}</td>
                <td className="num hidden px-3 py-2 text-right sm:table-cell">{r.earlyPct < 0 ? "-" : `${r.earlyPct}%`}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function ActiveTable({ rows }: { rows: WalletRow[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead className="text-mut">
          <tr className="border-b border-white/[0.06]">
            <th className="px-3 py-2 text-left font-semibold">#</th>
            <th className="px-3 py-2 text-left font-semibold">Wallet</th>
            <th className="px-3 py-2 text-right font-semibold">Launches</th>
            <th className="px-3 py-2 text-right font-semibold">Trades</th>
            <th className="hidden px-3 py-2 text-right font-semibold sm:table-cell">Buy / sell</th>
            <th className="px-3 py-2 text-right font-semibold">Last</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w, i) => (
            <tr key={w.address} className="border-b border-white/[0.03] transition hover:bg-white/[0.02]">
              <td className="px-3 py-2">
                <Rank i={i} />
              </td>
              <td className="px-3 py-2">
                <Addr address={w.address} />
                {w.tracked && (
                  <span className="ml-1.5 align-middle text-up" title="Publishes a track record">
                    <Check size={10} />
                  </span>
                )}
              </td>
              <td className="num px-3 py-2 text-right">{w.launches}</td>
              <td className="num px-3 py-2 text-right">{w.trades}</td>
              <td className="num hidden px-3 py-2 text-right sm:table-cell">
                <b className="text-up">{w.buys}</b>
                <span className="text-mut"> / </span>
                <b className="text-down">{w.sells}</b>
              </td>
              <td className="px-3 py-2 text-right text-mut">{timeAgo(w.lastTrade)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The one line that must never be softened: the tape is public whatever this page shows. */
function Honesty({ className }: { className?: string }) {
  return (
    <p className={clsx("hint flex items-start gap-1.5", className)}>
      <Info size={11} className="mt-px shrink-0" />
      Trades stay public on-chain; this only controls what we publish.
    </p>
  );
}

export function WalletLeaderboard() {
  const { chain, cfg } = useChain();
  const [tab, setTab] = useState<"record" | "active">("record");
  const q = usePoll<WalletBoard>(withBase(`/api/wallets?chain=${chain}`), { every: 60_000 });
  const b = q.data;

  if (q.error && !b) return <div className="glass border-danger/40 p-6 text-sm text-danger">Leaderboard unavailable: {q.error}</div>;
  if (!b) {
    return (
      <div className="space-y-3">
        <Skeleton className="h-9 w-56" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const rows = tab === "record" ? b.tracked : b.active;

  return (
    <section className="glass p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
          {(["record", "active"] as const).map((k) => (
            <button
              key={k}
              onClick={() => setTab(k)}
              aria-pressed={tab === k}
              className={clsx("rounded-lg px-3 py-1.5 text-xs font-semibold transition", tab === k ? "bg-white/[0.07] text-acc" : "text-mut hover:text-fg")}
            >
              {k === "record" ? "Track record" : "Most active"}
            </button>
          ))}
        </div>
        <span className="num text-[11px] text-mut">
          {b.wallets} {b.wallets === 1 ? "wallet" : "wallets"} · {b.scanned} of {b.total} tokens · {timeAgo(Math.round(b.at / 1000))}
        </span>
      </div>

      {tab === "record" ? (
        <p className="hint mt-3 flex items-start gap-1.5">
          <Check size={11} className="mt-px shrink-0 text-up" />
          Ranked on published records.{" "}
          {b.resolved > 0
            ? `${b.trackedCount} of ${b.resolved} checked ${b.resolved === 1 ? "wallet publishes" : "wallets publish"} one; the rest are not listed`
            : "Wallets that have not opted in are not listed"}.
        </p>
      ) : (
        <p className="hint mt-3 flex items-start gap-1.5">
          <Info size={11} className="mt-px shrink-0" />
          Activity, not skill. Counts and timestamps only - no PnL, no sizes, no volume.
        </p>
      )}

      <div className="mt-3">
        {rows.length === 0 ? (
          <div className="py-10 text-center text-sm text-mut">
            {b.wallets === 0 ? (
              <>No wallet has traded a launch on {cfg.label} yet.</>
            ) : (
              <>No wallet on {cfg.label} publishes a record yet.</>
            )}
          </div>
        ) : tab === "record" ? (
          <TrackRecordTable rows={rows} />
        ) : (
          <ActiveTable rows={rows} />
        )}
      </div>

      <div className="mt-3 space-y-1 border-t border-white/[0.06] pt-2">
        <p className="hint">
          Newest {b.scanned}{b.truncated ? ` of ${b.total}` : ""} launches on {cfg.label}.
          <InfoTip className="ml-1 align-middle" text={`Counts this launchpad's curve and pool.${b.resolved > 0 ? ` Consent checked for the top ${b.resolved} by activity.` : ""} The sweep is bounded, so a wallet outside the most-active shortlist is not ranked, even if it publishes a record.`} />
        </p>
        <Honesty />
      </div>
    </section>
  );
}

export default WalletLeaderboard;
