"use client";
// THE ANTI-SNIPE DISCLOSURE on a token page, for a launch from the anti-snipe pad: what a buy pays right now, the
// whole schedule, when it ends, who is on the tax-free whitelist, and the rules that cannot change. Rendered from
// the /api/token seed (`token.antiSnipeQuote`), so it is in the first HTML; only the clock ticks on the client.
import { useEffect, useState } from "react";
import { curveTaxAt, taxSchedule, type AntiSnipeQuote } from "@/lib/padAntiSnipeMath";
import { shortAddr } from "@/lib/format";

const pct = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 1)}%`;
const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
const hhmmss = (t: number) => new Date(t * 1000).toLocaleTimeString("en-US", { hour12: false });

export function AntiSnipePanel({ a, coin, explorer }: { a: AntiSnipeQuote; coin: string; explorer?: string }) {
  // The seed's own clock for the first paint (server and client then render the same thing), the real one after.
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Math.floor(Date.now() / 1000));
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  const [showList, setShowList] = useState(false);
  const live = now !== null && now < a.endsAt;
  const total = now === null ? null : curveTaxAt(a.startBps, a.baseBps, a.durationSec, now - a.startedAt);
  const steps = taxSchedule(a.startBps, a.baseBps, a.durationSec);
  const known = a.exemptKnown ?? [];
  const complete = a.exemptCount !== null && known.length === a.exemptCount;

  return (
    <section className="glass p-4" data-panel="anti-snipe" aria-label="Anti-snipe launch tax">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-display text-sm font-bold">Anti-snipe launch tax</h3>
        <span className={`rounded-full border px-2 py-0.5 text-[11px] font-semibold ${live ? "border-warn/40 bg-warn/10 text-warn" : "border-up/40 bg-up/10 text-up"}`}>
          {now === null ? "Scheduled" : live ? `Live · ends in ${clock(a.endsAt - now)}` : "Ended"}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
        <dt className="text-mut">Buy tax now</dt>
        <dd className="text-right font-mono font-semibold text-fg">{total === null ? "-" : pct(total)}</dd>
        <dt className="text-mut">Of that, taken in {coin}</dt>
        <dd className="text-right font-mono text-fg">{total === null ? "-" : pct(Math.max(0, total - a.baseBps))}</dd>
        <dt className="text-mut">Started at</dt>
        <dd className="text-right font-mono text-fg">{pct(a.startBps)}</dd>
        <dt className="text-mut">{live || now === null ? "Ends" : "Ended"}</dt>
        <dd className="text-right font-mono text-fg" suppressHydrationWarning>{hhmmss(a.endsAt)}</dd>
        <dt className="text-mut">Sell tax</dt>
        <dd className="text-right font-mono text-fg">{pct(a.baseBps)} (never raised)</dd>
      </dl>

      <div className="mt-3">
        <div className="mb-1 text-[11px] text-mut">Schedule (steps down, never up)</div>
        <div className="flex flex-wrap items-center gap-1">
          {steps.map((s, i) => {
            const on = now !== null && now - a.startedAt >= s.fromSec && (i === steps.length - 1 || now - a.startedAt < steps[i + 1].fromSec);
            return (
              <span key={s.fromSec} className={`chip ${on ? "border-warn/60 bg-warn/15 text-warn" : s.totalBps === a.baseBps ? "border-up/40 bg-up/10 text-up" : "border-white/10 text-mut"}`} title={`from ${clock(s.fromSec)} after launch`}>
                {pct(s.totalBps)}<span className="ml-1 opacity-60">{clock(s.fromSec)}</span>
              </span>
            );
          })}
        </div>
      </div>

      <div className="mt-3 border-t border-white/[0.06] pt-2 text-[12px]">
        <div className="flex items-center justify-between gap-2">
          <span className="text-mut">Tax-free whitelist</span>
          <span className="font-mono text-fg">{a.exemptCount === null ? "-" : `${a.exemptCount} wallet${a.exemptCount === 1 ? "" : "s"}`} <span className="text-mut">(max {a.exemptCap})</span></span>
        </div>
        {a.exemptCount !== null && a.exemptCount > 0 && (
          <>
            <p className="mt-1 text-[11px] leading-snug text-mut">
              These wallets buy without the anti-snipe part during the window. The list was fixed before the first buy and can only shrink.
              {known.length > 0 && !complete && ` ${known.length} of ${a.exemptCount} are listed here; every one is on the pad's own record.`}
              {known.length === 0 && " The creator has not published the addresses; the count is the pad's own."}
            </p>
            {known.length > 0 && (
              <button type="button" onClick={() => setShowList((v) => !v)} className="mt-1 text-[11px] text-acc hover:underline">
                {showList ? "Hide" : "Show"} {complete ? "the whole list" : "the listed wallets"}
              </button>
            )}
            {showList && (
              <ul className="mt-1 max-h-40 overflow-y-auto rounded-lg bg-black/20 p-2 font-mono text-[11px]">
                {known.map((w) => (
                  <li key={w}>{explorer ? <a href={`${explorer}/address/${w}`} target="_blank" rel="noreferrer" className="hover:underline">{shortAddr(w)}</a> : shortAddr(w)}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>

      <p className="mt-3 text-[11px] leading-snug text-mut">
        Set once at launch: nobody can raise it, extend it or start it again. Buys only: selling is never blocked and never pays
        this tax. The {coin} it takes goes to the platform. The buy box shows the exact tax and the minimum you receive before you sign.
      </p>
    </section>
  );
}

/** The line the buy box shows above its button while the window is open. */
export function AntiSnipeBuyNotice({ premiumBps, totalBps, exempt, left, coin, coinTax, included }: {
  premiumBps: number; totalBps: number; exempt: boolean | null; left: number; coin: string;
  /** The tax on the amount typed, already formatted in the coin; null when no amount is entered. */
  coinTax: string | null;
  /** True when the "You receive" figure above is the wallet's own simulated buy (the tax is in it). */
  included: boolean;
}) {
  if (exempt === true) {
    return (
      <p className="mt-2.5 rounded-lg border border-up/30 bg-up/[0.07] px-2.5 py-2 text-[12px] leading-relaxed text-up" role="status" data-notice="anti-snipe-exempt">
        Your wallet is on this launch&apos;s tax-free whitelist: no anti-snipe tax on your buy. The window ends in {clock(left)}.
      </p>
    );
  }
  if (!(premiumBps > 0)) return null;
  return (
    <p className="mt-2.5 rounded-lg border border-warn/40 bg-warn/[0.08] px-2.5 py-2 text-[12px] leading-relaxed text-warn" role="alert" data-notice="anti-snipe-tax">
      <b>Anti-snipe tax now: {pct(totalBps)}.</b> {pct(premiumBps)} of the {coin} you pay is taken as tax{coinTax ? ` (${coinTax} ${coin})` : ""} before the rest buys tokens.
      It steps down and ends in {clock(left)}; selling is never taxed this way.{" "}
      {included ? "The amounts above already include it." : "The amounts above are an estimate with this tax applied; the exact figure is checked again before you sign."}
    </p>
  );
}
