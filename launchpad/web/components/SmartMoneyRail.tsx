"use client";
import Link from "next/link";
import clsx from "clsx";
import { Avatar, Skeleton } from "./ui";
import { Bolt, Check, Lock } from "./icons";
import { useChain } from "./ChainProvider";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { profileHref } from "@/lib/client/profile";
import { shortAddr, timeAgo } from "@/lib/format";
import { AddrName } from "@/components/AddrName";
import { readSignedUsd, type UsdReading } from "@/lib/usd";
import type { TokenWalletRow, TokenWallets, WalletBoard } from "@/lib/server/wallets";

// Types only (erased at build) - lib/server/wallets is server-only.

/**
 * "Smart money" surfaces, in two shapes off ONE endpoint:
 *
 *   <SmartMoneyRail />              chain rail - tokens tracked wallets just bought
 *   <SmartMoneyRail token={0x…} />  token panel - tracked wallets on that token
 *
 * TRACKED means the wallet publishes its track record, i.e. it signed the PnL opt-in. That
 * is the only definition used anywhere here, and it is deliberate: "smart" is a claim about
 * performance, performance needs PnL, and PnL needs consent. A wallet that has not opted in
 * is never named, counted or hinted at on these surfaces - not even anonymously.
 *
 * Neither shape ever shows a trade SIZE. The rail counts wallets, not money.
 */

/** The one money figure on these surfaces, through the one doctrine (`lib/usd.ts`). It is
 *  `<realised in the pair's quote asset> * <that asset's USD price>` like every other dollar
 *  on the site, and it was printed raw - so a refused CoinGecko put ./server/prices' fixed
 *  anchor next to a named wallet on a token page. One token here, so there is always a unit
 *  to state: this row falls back, it never dashes out a figure it has. */
const realised = (w: TokenWalletRow): UsdReading =>
  readSignedUsd({ data: w, usd: w.realizedUsd, base: w.realizedQuote, quoteSymbol: w.quoteSymbol });

/* ────────────────────────────── token panel ────────────────────────────── */

function TokenPanel({ token }: { token: string }) {
  const { chain, cfg } = useChain();
  const q = usePoll<TokenWallets>(withBase(`/api/wallets?chain=${chain}&token=${token}`), { every: 60_000 });
  const d = q.data;

  return (
    <div className="glass p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="label">Tracked wallets</span>
        {d && <span className="num text-[11px] text-mut">{d.rows.length} here</span>}
      </div>

      {!d ? (
        <div className="mt-3 space-y-2">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      ) : d.rows.length === 0 ? (
        <p className="hint mt-3">
          {d.tracked === 0 ? `No wallet on ${cfg.label} publishes a track record yet.` : "No tracked wallet has traded this token."}
        </p>
      ) : (
        <ul className="mt-3 space-y-1.5">
          {d.rows.map((w) => (
            <li key={w.address}>
              <Link
                href={profileHref(w.address)}
                className="flex items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 transition hover:border-white/20 hover:bg-white/[0.05]"
              >
                <span className="min-w-0 flex-1">
                  <span className="num block truncate text-xs font-semibold"><AddrName address={w.address} /></span>
                  <span className="hint block">
                    <b className="text-up">{w.buys}</b>
                    <span className="text-mut"> / </span>
                    <b className="text-down">{w.sells}</b>
                    <span className="text-mut"> · {timeAgo(w.lastAt)}</span>
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span
                    className={clsx("num block text-xs font-bold", w.realizedQuote > 0 ? "text-up" : w.realizedQuote < 0 ? "text-down" : "text-mut")}
                    title={realised(w).title || undefined}
                  >
                    {realised(w).text}
                  </span>
                  <span className={w.holding ? "chip-ok" : "chip-mut"}>{w.holding ? "holding" : "flat"}</span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}

      <p className="hint mt-3 flex items-start gap-1.5 border-t border-white/[0.06] pt-2">
        <Lock size={11} className="mt-px shrink-0" />
        Only wallets that publish a record. Everyone else&apos;s trades are in the tape above.
      </p>
    </div>
  );
}

/* ────────────────────────────── chain rail ────────────────────────────── */

function BuyCard({ t, windowHours }: { t: WalletBoard["buying"][number]; windowHours: number }) {
  return (
    <Link href={`/token/${t.address}`} title={t.buyers.map((b) => shortAddr(b)).join("\n")} className="group w-[212px] shrink-0 snap-start">
      <div className="glass h-full p-3 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:border-acc/30 group-hover:shadow-glow">
        <div className="flex items-center gap-2">
          <Avatar address={t.address} symbol={t.symbol} size={28} logo={t.logo} />
          <span className="min-w-0 flex-1">
            <span className="num block truncate text-xs font-bold">${t.symbol}</span>
            <span className="hint block truncate">{t.name}</span>
          </span>
        </div>
        <div className="mt-2.5 flex items-center justify-between gap-2">
          <span className="chip border-acc/30 bg-acc/10 text-acc">
            <Check size={10} /> {t.wallets} tracked
          </span>
          <span className="hint">{timeAgo(t.lastAt)}</span>
        </div>
        <p className="hint mt-1.5">bought in the last {windowHours}h</p>
      </div>
    </Link>
  );
}

function ChainRail() {
  const { chain, cfg } = useChain();
  const q = usePoll<WalletBoard>(withBase(`/api/wallets?chain=${chain}`), { every: 60_000 });
  const b = q.data;

  if (q.error && !b) return null; // a side rail must never take the page down with it

  return (
    <section className="w-full min-w-0 overflow-hidden">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-display text-lg font-extrabold">
          <Bolt size={16} /> Smart money is buying
        </h2>
        {b && (
          <Link href="/leaderboard" className="tap text-[11px] text-mut transition hover:text-acc">
            {b.trackedCount} tracked wallets on {cfg.label} →
          </Link>
        )}
      </div>

      {!b ? (
        <div className="flex gap-3 overflow-hidden pb-1">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-[124px] w-[212px] shrink-0" />
          ))}
        </div>
      ) : b.buying.length === 0 ? (
        <div className="glass p-6 text-center text-sm text-mut">
          {b.trackedCount === 0 ? (
            <>
              No wallet on {cfg.label} publishes a track record yet.{" "}
              <Link href="/leaderboard" className="text-acc">
                How this works →
              </Link>
            </>
          ) : (
            <>No tracked wallet has bought in the last {b.windowHours}h.</>
          )}
        </div>
      ) : (
        <div className="flex snap-x gap-3 overflow-x-auto pb-2">
          {b.buying.map((t) => (
            <BuyCard key={t.address} t={t} windowHours={b.windowHours} />
          ))}
        </div>
      )}

      {b && b.buying.length > 0 && (
        <p className="hint mt-2">
          Tracked = publishes a record and is up over {b.smartBar.minClosed}+ closed positions at {b.smartBar.minWinRatePct}%+ wins. Past trades, not a forecast.
        </p>
      )}
    </section>
  );
}

export function SmartMoneyRail({ token }: { token?: string } = {}) {
  return token ? <TokenPanel token={token} /> : <ChainRail />;
}

export default SmartMoneyRail;
