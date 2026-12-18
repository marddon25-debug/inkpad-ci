"use client";
// /rh - Robinhood Chain, the stock chain.
//
// WHY THIS PAGE EXISTS AND WHY IT IS NOT A COPY OF /arc. /arc is a static release workbench.
// This is about one fact that is true today and is UniPad's strongest: Robinhood Chain
// carries 96 tokenized equities, and the launchpad already accepts every one of them as a
// pairing asset. Nobody has to bridge, mirror or trust anything to launch against real NVDA.
//
// WHAT THIS PAGE DELIBERATELY DOES NOT DO. It still does not quote depth, but the reason
// changed on 2026-09-21: Robinhood now HAS a quoter (MiniQuoterV2, deployed because the chain
// never got a v3-periphery one), so /create and /swap measure depth live and in both
// directions here. A static number on this page would be a snapshot with no way to refresh -
// the exact failure that put a $1.6M "deep" one-sided asset one click from a launch. Send
// people to the surface that measures; keep this page to counts and addresses, which are
// checkable and do not go stale.
import { useMemo, useState } from "react";
import Link from "next/link";
import { CHAINS, hasDlmm, dlmmFor, hasV3, hasV2, hasCurve, type LaunchpadChain } from "@/lib/chains";
import { ChainLogo } from "@/components/ChainLogo";
import { useChain } from "@/components/ChainProvider";
import clsx from "clsx";
import { LearnMore } from "@/components/LearnMore";

/** Non-equity quotes on Robinhood, kept out of the stock count so the number is honest. */
const NOT_A_STOCK = new Set(["WETH", "USDG", "USDe", "VIRTUAL", "USAR", "SGOV"]);

/** The eight ArcStocks holds in its vault on Robinhood Chain, verified by ADDRESS against its
 *  published reserve list on 2026-09-21. Shown because it is the cleanest evidence that these
 *  are the real underlying and not ticker-alikes: another protocol's entire reserve is drawn
 *  from this set. Matching a ticker proves nothing; these were matched on the contract. */
const ARCSTOCKS_RESERVE = new Set(["AAPL", "AMZN", "GOOGL", "META", "NVDA", "QQQ", "SPY", "TSLA"]);

export default function RobinhoodPage() {
  const [q, setQ] = useState("");
  const { setChain } = useChain();
  const rh = CHAINS.find((c) => c.key === "robinhood") as LaunchpadChain | undefined;

  const stocks = useMemo(() => (rh?.quotes ?? []).filter((x) => !NOT_A_STOCK.has(x.symbol)), [rh]);
  const shown = useMemo(() => {
    const t = q.trim().toLowerCase();
    return t ? stocks.filter((s) => s.symbol.toLowerCase().includes(t)) : stocks;
  }, [stocks, q]);
  const dlmm = rh ? dlmmFor(rh) : null;
  const venues = rh
    ? [hasV3(rh) && "v3", hasV2(rh) && "v2", hasCurve(rh) && "curve", hasDlmm(rh) && "DLMM"].filter((v): v is string => !!v)
    : [];

  if (!rh) {
    return (
      <div className="mx-auto w-full max-w-[900px]">
        <div className="glass border-warn/40 p-5 text-[13px] text-warn">
          Robinhood Chain is not in this build&apos;s chain list. It is served when
          <span className="font-mono"> NEXT_PUBLIC_CHAINS </span> includes
          <span className="font-mono"> robinhood</span>, or when the filter is left empty.
        </div>
      </div>
    );
  }

  return (
    // Scoped brand tokens rather than globals: this is the only page that wears Robinhood's
    // palette, and leaking lime into the app's own accent would misattribute the product.
    <div className="mx-auto w-full max-w-[1000px] [--rh:#CCFF00] [--rh2:#22c55e]">
      <header className="mb-8">
        <div className="mb-3 flex items-center gap-2.5">
          <ChainLogo chainKey="robinhood" color="#CCFF00" size={26} />
          <span className="label !mb-0">Robinhood Chain · 4663</span>
        </div>
        <h1 className="font-display text-4xl font-semibold tracking-[-0.03em] text-white sm:text-5xl">
          The <span style={{ color: "var(--rh)" }}>stock</span> chain.
        </h1>
        <p className="mt-4 max-w-[62ch] text-[15px] leading-relaxed text-mut">
          Pair your launch with any of {stocks.length} tokenized equities on Robinhood Chain. <LearnMore to="pairing" />
        </p>
        <div className="mt-6 flex flex-wrap gap-2.5">
          <Link
            href="/create"
            onClick={() => setChain("robinhood")}
            style={{ background: "var(--rh)", color: "#0a1200" }}
            className="rounded-xl px-5 py-2.5 text-[13px] font-bold transition hover:opacity-90"
          >
            Launch on Robinhood
          </Link>
          <Link href="/" onClick={() => setChain("robinhood")} className="btn-ghost !px-5 !py-2.5 !text-[13px]">
            See what has launched
          </Link>
        </div>
      </header>

      <section className="mb-8 grid gap-3 sm:grid-cols-3" aria-label="Chain facts">
        <Fact k="Tokenized equities" v={String(stocks.length)} sub="usable as pairing assets" />
        <Fact k="Base asset" v={rh.baseSymbol} sub={`${rh.baseDecimals ?? 18} decimals`} />
        {/* Counted from what is deployed, not written down. The card said "v3 · v2 · curve"
            while Robinhood has no V2Launcher, so /create refused the venue this page advertised. */}
        <Fact k="Venues" v={String(venues.length)} sub={venues.join(" · ") || "none deployed yet"} />
      </section>

      <section aria-labelledby="stocks-heading">
        <div className="mb-3 flex items-end justify-between gap-4">
          <h2 id="stocks-heading" className="font-display text-lg font-semibold tracking-tight text-white">
            Pairing assets
          </h2>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder={`Search ${stocks.length} tickers…`}
            aria-label="Search pairing assets"
            className="input max-w-[220px] !py-1.5 text-xs"
          />
        </div>
        {shown.length === 0 ? (
          <p className="glass p-5 text-[13px] text-mut">No ticker matches “{q.trim()}”.</p>
        ) : (
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 lg:grid-cols-7">
            {shown.map((s) => (
              <a
                key={s.address}
                href={`${rh.explorer}/address/${s.address}`}
                target="_blank"
                rel="noopener noreferrer"
                title={s.address}
                // Inline, not a Tailwind arbitrary value: `border-[color:var(--rh)]/35` cannot
                // compute an alpha over a CSS variable, so it silently degrades to plain white
                // and the brand highlight disappears. It looked applied and was not.
                style={
                  ARCSTOCKS_RESERVE.has(s.symbol)
                    ? { borderColor: "rgba(204,255,0,0.45)", background: "rgba(204,255,0,0.08)" }
                    : undefined
                }
                className={clsx(
                  "rounded-xl border px-2.5 py-2 text-center transition",
                  ARCSTOCKS_RESERVE.has(s.symbol) ? "hover:brightness-125" : "border-white/[0.08] hover:border-white/25",
                )}
              >
                <span
                  className="block truncate text-[12px] font-bold"
                  style={{ color: ARCSTOCKS_RESERVE.has(s.symbol) ? "var(--rh)" : "#fff" }}
                >
                  {s.symbol}
                </span>
                <span className="block font-mono text-[9px] text-mut">{s.decimals}dp</span>
              </a>
            ))}
          </div>
        )}
        <p className="mt-3 text-[11px] text-mut">Matched by contract address, not ticker. Lime: in ArcStocks&apos; reserve. <LearnMore to="pairing" /></p>
      </section>

      {hasDlmm(rh) && dlmm && (
        <section className="glass mt-8 p-5" aria-labelledby="dlmm-heading">
          <h2 id="dlmm-heading" className="font-display text-lg font-semibold tracking-tight text-white">
            DLMM is live here
          </h2>
          <dl className="mt-4 grid gap-1.5 text-[11px] sm:grid-cols-2">
            <Addr k="LBFactory" v={dlmm.factory} explorer={rh.explorer} />
            <Addr k="LBRouter" v={dlmm.router} explorer={rh.explorer} />
            <Addr k="LBQuoter" v={dlmm.quoter} explorer={rh.explorer} />
            <Addr k="HoodLaunchpad" v={dlmm.launchpad} explorer={rh.explorer} />
          </dl>
        </section>
      )}

      <p className="mt-8 text-[11px] leading-relaxed text-mut">
        Not affiliated with Robinhood Markets, Inc.
      </p>

      <section className="glass mt-4 p-5" aria-labelledby="contracts-heading">
        <h2 id="contracts-heading" className="font-display text-lg font-semibold tracking-tight text-white">
          Launchpad contracts
        </h2>
        <dl className="mt-4 grid gap-1.5 text-[11px] sm:grid-cols-2">
          <Addr k="Launchpad" v={rh.contracts.launchpad} explorer={rh.explorer} />
          <Addr k="LaunchRouter" v={rh.contracts.router} explorer={rh.explorer} />
          <Addr k="Locker" v={rh.contracts.locker} explorer={rh.explorer} />
          {rh.contracts.bundler && <Addr k="Bundler" v={rh.contracts.bundler} explorer={rh.explorer} />}
          {rh.contracts.presaleVault && (
            <Addr k="PresaleVault" v={rh.contracts.presaleVault} explorer={rh.explorer} />
          )}
          <Addr k="v3 factory" v={rh.contracts.factory} explorer={rh.explorer} />
        </dl>
      </section>
    </div>
  );
}

function Fact({ k, v, sub }: { k: string; v: string; sub: string }) {
  return (
    <div className="glass relative overflow-hidden p-4">
      <span className="absolute inset-y-0 left-0 w-[3px]" style={{ background: "var(--rh)" }} aria-hidden />
      <div className="label !mb-1">{k}</div>
      <div className="font-display text-2xl font-semibold tabular-nums text-white">{v}</div>
      <div className="mt-0.5 text-[11px] text-mut">{sub}</div>
    </div>
  );
}

function Addr({ k, v, explorer }: { k: string; v?: string; explorer?: string }) {
  if (!v) return null;
  return (
    <div className="flex items-baseline justify-between gap-3 border-b border-white/[0.05] py-1.5 last:border-0">
      <dt className="shrink-0 text-mut">{k}</dt>
      <dd className="min-w-0 truncate font-mono text-white/75">
        {explorer ? (
          <a href={`${explorer}/address/${v}`} target="_blank" rel="noopener noreferrer" className="hover:text-white">
            {v}
          </a>
        ) : (
          v
        )}
      </dd>
    </div>
  );
}
