"use client";
// STARKPad curve pad v4's premium-free list in the app (the rules: lib/starknet/curveV4.ts; the quote math:
// lib/starknet/curveQuote.ts premiumFor). The same look and wording as the v7 anti-snipe tax (components/starknet/
// SnipeTax.tsx), so both launch types feel the same:
// - PremiumFreeBox: the curve launch form's box, shown only when the launch goes to v4 with the premium on.
// - CurvePremiumNote: under a v4 buy quote while the premium window runs: the premium this buy pays and its countdown,
//   or why it pays none.
// - PremiumFreeList: a v4 token page's read-only "Premium-free list (N)" while the window runs ("-" when unread).
// Everything here renders only for v4 launches: the callers pass nothing for any other launch.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import { fmtBps } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { fmtSnipeLeft } from "@/lib/starknet/snipeTax";
import { PREMIUM_FREE_MAX, premiumFreeFormOut } from "@/lib/starknet/curveV4";

/** The chain's clock in seconds (this device's plus `skew`), ticking each second while `skew` is set. */
function useChainNow(skew: number | null): number {
  const [n, setN] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (skew === null) return;
    setN(Date.now() / 1000);
    const id = setInterval(() => setN(Date.now() / 1000), 1000);
    return () => clearInterval(id);
  }, [skew]);
  return n + (skew ?? 0);
}

/** The chain's clock minus this device's (seconds), re-taken only when a new chain reading (`chainNow`, or a new `key`)
 *  arrives: a later re-render never moves it. null: no reading. `at`: when the reading arrived (ms; default now). */
function useSkew(chainNow: number | null | undefined, key?: unknown, at?: number): number | null {
  const take = () => ({ chainNow, key, skew: chainNow == null ? null : chainNow - (at ?? Date.now()) / 1000 });
  const [s, setS] = useState(take);
  if (s.chainNow !== chainNow || s.key !== key) {
    const next = take();
    setS(next);
    return next.skew;
  }
  return s.skew;
}

/** The launch form's premium-free box (v4 launches with the anti-snipe premium on; the form renders it only then). */
export function PremiumFreeBox({ text, onChange, creator }: { text: string; onChange: (v: string) => void; creator?: string }) {
  const { t } = useT();
  const out = premiumFreeFormOut(text, creator, true);
  const n = out.parsed?.list.length ?? 0;
  return (
    <label className="block" data-premium-free>
      <span className="text-[10.5px] uppercase tracking-wide text-mut">{t("Premium-free list (optional)")}</span>
      <textarea className={clsx("input mt-1 min-h-[60px] w-full resize-y py-1.5 font-mono text-[11px]", out.problem && "border-danger/60")} placeholder={t("Paste Starknet addresses, up to 50")} autoComplete="off" spellCheck={false}
        value={text} onChange={(e) => onChange(e.target.value)} aria-invalid={!!out.problem} aria-label={t("Premium-free list (optional)")} data-premium-free-box />
      <span className={clsx("num mt-0.5 block text-[10.5px]", n > PREMIUM_FREE_MAX ? "text-danger" : "text-mut")} data-premium-free-count>{t("{n} of 50 addresses", { n })}</span>
      {out.problem && <span className="mt-0.5 block text-[11px] text-danger" role="alert">{t(out.problem.key, out.problem.vars)}</span>}
      <span className="mt-1 block text-[10.5px] text-mut" data-premium-free-rules>{t("Listed wallets pay no anti-snipe premium when they send their own transaction. They lose it through a paymaster or a router. They still follow the allowlist and max buy.")}</span>
    </label>
  );
}

/** A v4 buy plan's premium (lib/server/starknet/curve.ts CurveTradePlan.premium). */
export type PlanPremium = { bps: number; startBps: number; endsAt: number; now: number; listed: boolean; ownTx: boolean };

/** Under a v4 buy quote: the premium this buy pays (the quote's rate) and when it falls to 0, or why it pays none.
 *  `seenAt`: when the quote arrived (ms), so the countdown runs from the chain's clock. */
export function CurvePremiumNote({ premium, seenAt }: { premium: PlanPremium | null | undefined; seenAt?: number }) {
  const { t } = useT();
  const ticking = !!premium && premium.endsAt > premium.now;
  const skew = useSkew(premium?.now, premium, seenAt);
  const now = useChainNow(ticking ? skew : null);
  if (!premium) return null;
  const left = ticking ? Math.max(0, premium.endsAt - now) : 0;
  if (premium.listed && premium.ownTx) return <p className="text-[11px] text-mut" data-premium-quote>{t("No anti-snipe premium: this wallet is on the premium-free list")}</p>;
  return (
    <div data-premium-quote>
      <p className="text-[12px] font-semibold text-warn" role="status">
        {t("Anti-snipe premium {pct} (to STARKPad)", { pct: fmtBps(premium.bps) })}
        {left > 0 && <span className="num font-normal text-mut"> · {t("falls to 0% in {time}", { time: fmtSnipeLeft(left) })}</span>}
      </p>
      {premium.listed && !premium.ownTx && <p className="text-[11px] text-mut">{t("On the premium-free list, but this buy may go through a paymaster, so it is quoted with the premium")}</p>}
    </div>
  );
}

/** A v4 token page's premium-free list, read-only, only while the launch's premium window runs. `list` null = unread. */
export function PremiumFreeList({ list, createdAt, secs, chainNow }: { list: string[] | null; createdAt: number; secs: number; chainNow?: number }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const endsAt = createdAt + secs;
  const skew = useSkew(chainNow) ?? 0;
  const [startedLive] = useState(() => secs > 0 && (chainNow ?? Date.now() / 1000) < endsAt);
  const now = useChainNow(startedLive ? skew : null);
  if (!(secs > 0) || now >= endsAt) return null;
  return (
    <div className="mt-2 text-[11px]" data-premium-free-page>
      <button type="button" className="text-mut underline decoration-dotted hover:text-fg disabled:no-underline disabled:hover:text-mut" aria-expanded={open} disabled={!list || list.length === 0} onClick={() => setOpen((o) => !o)} data-premium-free-toggle>
        {t("Premium-free list ({n})", { n: list ? list.length : "-" })}
      </button>
      <span className="num text-mut"> · {t("falls to 0% in {time}", { time: fmtSnipeLeft(endsAt - now) })}</span>
      {open && list && list.length > 0 && (
        <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto font-mono text-[10.5px]" data-premium-free-items>
          {list.map((a) => <li key={a} className="break-all"><a href={voyager("contract", a)} target="_blank" rel="noreferrer" className="text-fg/80 hover:text-fg hover:underline">{a}</a></li>)}
        </ul>
      )}
    </div>
  );
}
