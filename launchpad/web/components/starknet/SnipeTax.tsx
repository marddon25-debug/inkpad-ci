"use client";
// STARKPad v7 anti-snipe buy tax in the app (the math: lib/starknet/snipeTax.ts; the chain read: /api/starknet/snipe).
// - SnipeTaxControls: the launch form's tax at open, window, tax-free list and a small preview of the tax falling to 0.
// - SnipeTaxBanner: a v7 token page's live banner while the window runs (current tax, countdown, the tax-free list).
// - SnipeQuoteNote / SnipeTaxLine: the note under a buy quote / an order ticket.
// Everything here is INERT until v7 is deployed: with V7 null (lib/starknet/v7.ts: flag off or v7.json empty) nothing
// fetches and nothing renders.
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import { withBase } from "@/lib/basePath";
import { fmtBps } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { V7 } from "@/lib/starknet/v7";
import {
  MAX_SNIPE_BPS, MAX_SNIPE_WHITELIST, SNIPE_WINDOWS, fmtSnipeLeft, scheduleRate, snipeCurve, snipeFormOut, snipePhase,
  type SnipeForm, type SnipeSchedule,
} from "@/lib/starknet/snipeTax";

/** What /api/starknet/snipe answers for a v7 token with the tax on (times unix s; `whitelist` null = unread). */
export type SnipeView = { bps: number; secs: number; opensAt: number; endsAt: number; whitelist: string[] | null; now: number };
/** The swap plan's `snipeTax` (lib/server/starknet/swap.ts SwapPlan). */
export type PlanSnipe = { bps: number | null; startBps: number; secs: number; opensAt: number; endsAt: number; now: number; tax: string; taxFree: boolean };

const schedOf = (s: SnipeView): SnipeSchedule => ({ bps: s.bps, secs: s.secs, opensAt: BigInt(s.opensAt), endsAt: BigInt(s.endsAt) });

// One read per token for every card on the page (banner + order ticket), kept 10 s.
const shared = new Map<string, { at: number; p: Promise<{ s: SnipeView | null; skew: number }> }>();
function readSnipe(token: string): Promise<{ s: SnipeView | null; skew: number }> {
  const k = token.toLowerCase();
  const hit = shared.get(k);
  if (hit && Date.now() - hit.at < 10_000) return hit.p;
  const p = fetch(withBase(`/api/starknet/snipe?token=${encodeURIComponent(token)}`), { cache: "no-store" })
    .then(async (r) => {
      if (!r.ok) throw new Error(`snipe ${r.status}`);
      const j = (await r.json()) as { snipe?: SnipeView | null };
      const s = j.snipe ?? null;
      // the server's clock vs this device's (the countdown follows the chain's, not a wrong local clock)
      return { s, skew: s ? s.now - Date.now() / 1000 : 0 };
    });
  shared.set(k, { at: Date.now(), p });
  p.catch(() => shared.delete(k));
  return p;
}

/** A v7 token's anti-snipe tax, re-read every 30 s while its window is ahead or running; null = none / not read. */
export function useSnipeTax(token: string | null | undefined): { s: SnipeView; skew: number } | null {
  const [st, setSt] = useState<{ s: SnipeView; skew: number } | null>(null);
  useEffect(() => {
    setSt(null);
    if (!V7 || !token) return;
    let dead = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () => {
      readSnipe(token).then((r) => {
        if (dead) return;
        setSt(r.s ? { s: r.s, skew: r.skew } : null);
        const over = !r.s || (r.s.opensAt > 0 && r.s.now >= r.s.endsAt);
        if (!over) timer = setTimeout(load, 30_000);
      }, () => { if (!dead) timer = setTimeout(load, 15_000); });
    };
    load();
    return () => { dead = true; clearTimeout(timer); };
  }, [token]);
  return st;
}

/** The chain's clock in seconds (this device's plus `skew`), ticking each second while `skew` is set. */
function useNowSec(skew: number | null): number {
  const [n, setN] = useState(() => Date.now() / 1000);
  useEffect(() => {
    if (skew === null) return;
    setN(Date.now() / 1000);
    const id = setInterval(() => setN(Date.now() / 1000), 1000);
    return () => clearInterval(id);
  }, [skew]);
  return n + (skew ?? 0);
}

/** The token page's banner: only while the window is ahead or running, only for a v7 token with the tax on. */
export function SnipeTaxBanner({ token }: { token: string }) {
  const { t } = useT();
  const st = useSnipeTax(token);
  const s = st?.s ?? null;
  const phase0 = s ? snipePhase(schedOf(s), s.now) : "off";
  const now = useNowSec(st && (phase0 === "live" || phase0 === "pending") ? st.skew : null);
  const [open, setOpen] = useState(false);
  if (!V7 || !s) return null;
  const sched = schedOf(s);
  const phase = snipePhase(sched, now);
  if (phase === "off" || phase === "over") return null;
  const rate = phase === "live" ? scheduleRate(sched, BigInt(Math.floor(now))) : s.bps;
  const wl = s.whitelist;
  return (
    <div className="mb-3 rounded-xl border border-warn/30 bg-warn/[0.06] px-3 py-2 text-[12px]" role="status" data-snipe-banner>
      <p className="flex flex-wrap items-baseline gap-x-2 font-semibold text-warn">
        {phase === "live" || s.opensAt === 0
          ? <span>{t("Anti-snipe tax {pct} (burned)", { pct: fmtBps(rate) })}</span>
          : <span>{t("Anti-snipe tax starts at {pct} in {time}", { pct: fmtBps(s.bps), time: fmtSnipeLeft(s.opensAt - now) })}</span>}
        {phase === "live" && <span className="num font-normal text-mut" data-snipe-countdown>{t("falls to 0% in {time}", { time: fmtSnipeLeft(s.endsAt - now) })}</span>}
      </p>
      <p className="mt-0.5 text-[10.5px] text-mut">{t("Buys only. The tax is burned. Fixed at launch, nobody can change it. The tax-free list is public.")}</p>
      <button type="button" className="mt-1 text-[11px] text-mut underline decoration-dotted hover:text-fg disabled:no-underline disabled:hover:text-mut" aria-expanded={open} disabled={!wl || wl.length === 0} onClick={() => setOpen((o) => !o)} data-snipe-list-toggle>
        {t("Tax-free list ({n})", { n: wl ? wl.length : "-" })}
      </button>
      {open && wl && wl.length > 0 && (
        <ul className="mt-1 max-h-40 space-y-0.5 overflow-y-auto font-mono text-[10.5px]" data-snipe-list>
          {wl.map((a) => <li key={a} className="break-all"><a href={voyager("contract", a)} target="_blank" rel="noreferrer" className="text-fg/80 hover:text-fg hover:underline">{a}</a></li>)}
        </ul>
      )}
    </div>
  );
}

/** Under a buy quote: the tax this buy pays (the planner's rate: the highest any block it can land in charges) and when
 *  it falls to 0. `seenAt`: when the quote arrived (ms), so the countdown runs from the server's clock. */
export function SnipeQuoteNote({ tax, seenAt }: { tax: PlanSnipe | null | undefined; seenAt?: number }) {
  const { t } = useT();
  const ticking = !!tax && tax.bps !== null && tax.bps > 0 && tax.endsAt > 0;
  const now = useNowSec(ticking ? tax!.now - (seenAt ?? Date.now()) / 1000 : null);
  if (!V7 || !tax) return null;
  if (tax.taxFree) return <p className="text-[11px] text-mut" data-snipe-quote>{t("No anti-snipe tax: this wallet is on the tax-free list")}</p>;
  if (tax.bps === 0) return null;
  const left = ticking ? Math.max(0, tax.endsAt - now) : 0;
  return (
    <p className="text-[12px] font-semibold text-warn" role="status" data-snipe-quote>
      {t("Anti-snipe tax {pct} (burned)", { pct: fmtBps(tax.bps) })}
      {left > 0 && <span className="num font-normal text-mut"> · {t("falls to 0% in {time}", { time: fmtSnipeLeft(left) })}</span>}
    </p>
  );
}

/** An order ticket's line (no quote there yet): the tax a buy would pay right now, while the window runs. */
export function SnipeTaxLine({ token }: { token: string }) {
  const { t } = useT();
  const st = useSnipeTax(token);
  const s = st?.s ?? null;
  const phase0 = s ? snipePhase(schedOf(s), s.now) : "off";
  const now = useNowSec(st && (phase0 === "live" || phase0 === "pending") ? st.skew : null);
  if (!V7 || !s) return null;
  const sched = schedOf(s);
  if (snipePhase(sched, now) !== "live") return null;
  return (
    <p className="mt-1 text-[11px] font-semibold text-warn" role="status" data-snipe-line>
      {t("Anti-snipe tax {pct} (burned)", { pct: fmtBps(scheduleRate(sched, BigInt(Math.floor(now)))) })}
      <span className="num font-normal text-mut"> · {t("falls to 0% in {time}", { time: fmtSnipeLeft(s.endsAt - now) })}</span>
    </p>
  );
}

/** The launch form's anti-snipe controls (v7 launches only; the form renders this only then). */
export function SnipeTaxControls({ value, onChange, creator }: { value: SnipeForm; onChange: (v: SnipeForm) => void; creator?: string }) {
  const { t } = useT();
  const out = useMemo(() => snipeFormOut(value, creator), [value, creator]);
  const on = value.secs > 0;
  const pct = value.bps / 100;
  const setPct = (p: number) => onChange({ ...value, bps: Math.max(0, Math.min(MAX_SNIPE_BPS, Math.round((Number.isFinite(p) ? p : 0) * 100))) });
  const curve = on ? snipeCurve(value.bps, value.secs, 30) : [];
  const pts = curve.map((c) => `${(2 + (c.t / value.secs) * 196).toFixed(1)},${(46 - (c.bps / MAX_SNIPE_BPS) * 42).toFixed(1)}`).join(" ");
  const list = out.list;
  return (
    <div data-snipe-controls>
      <span className="text-[11px] text-mut">{t("Anti-snipe tax")}</span>
      <div className="mt-1 grid grid-cols-5 gap-1.5" role="radiogroup" aria-label={t("Window")}>
        {SNIPE_WINDOWS.map((w) => (
          <button key={w} type="button" role="radio" aria-checked={value.secs === w} onClick={() => onChange({ ...value, secs: w })}
            className={clsx("min-h-[36px] rounded-lg border px-1 py-1.5 text-center text-xs font-bold", value.secs === w ? "border-[#EC796B]/60 bg-[#EC796B]/10 text-[#EC796B]" : "border-white/[0.08] text-fg hover:border-white/20")}>
            {w === 0 ? t("Off") : t("{n} min", { n: w / 60 })}
          </button>
        ))}
      </div>
      {on && (
        <div className="mt-2 space-y-2">
          <div className="grid grid-cols-[auto_1fr_auto] items-center gap-2 text-[11px]">
            <span className="text-mut">{t("Tax at open")}</span>
            <input type="range" min={0} max={MAX_SNIPE_BPS / 100} step={1} value={pct} onChange={(e) => setPct(Number(e.target.value))} className="h-11 w-full accent-[#EC796B]" aria-label={t("Tax at open")} />
            <span className="relative">
              <input className="input num w-16 py-1 pe-5 text-right text-xs" inputMode="decimal" type="number" min={0} max={MAX_SNIPE_BPS / 100} step={0.5} value={pct} onChange={(e) => setPct(Number(e.target.value))} aria-label={`${t("Tax at open")} %`} />
              <span className="pointer-events-none absolute end-1.5 top-1/2 -translate-y-1/2 text-[10.5px] text-mut">%</span>
            </span>
          </div>
          {value.bps === 0 ? <p className="text-[10.5px] text-mut">{t("0% = off")}</p> : (
            <div data-snipe-preview>
              <svg viewBox="0 0 200 48" className="h-12 w-full" role="img" aria-label={`${fmtBps(value.bps)} - 0% · ${fmtSnipeLeft(value.secs)}`}>
                <line x1="2" y1="46" x2="198" y2="46" stroke="currentColor" className="text-white/10" />
                <polyline points={pts} fill="none" stroke="#EC796B" strokeWidth="1.5" />
              </svg>
              <div className="num flex justify-between text-[10.5px] text-mut"><span>0:00 · {fmtBps(value.bps)}</span><span>{fmtSnipeLeft(value.secs)} · 0%</span></div>
            </div>
          )}
          {value.bps > 0 && (
            <label className="block">
              <span className="text-[11px] text-mut">{t("Tax-free list (optional)")}</span>
              <textarea className={clsx("input mt-1 min-h-[64px] w-full py-1.5 font-mono text-[11px]", out.problem && "border-danger/60")} placeholder={t("Paste Starknet addresses, up to 50")} autoComplete="off" spellCheck={false}
                value={value.text} onChange={(e) => onChange({ ...value, text: e.target.value })} aria-invalid={!!out.problem} data-snipe-whitelist />
              <span className="mt-0.5 flex flex-wrap justify-between gap-x-2 text-[10.5px]">
                <span className={clsx("num", list && list.list.length > MAX_SNIPE_WHITELIST ? "text-danger" : "text-mut")} data-snipe-count>{t("{n} of 50 addresses", { n: list ? list.list.length : 0 })}</span>
                {list && list.dupes > 0 && <span className="text-mut">{t("{n} duplicates removed", { n: list.dupes })}</span>}
              </span>
              {out.problem && <span className="mt-0.5 block text-[11px] text-danger" role="alert">{t(out.problem.key, out.problem.vars)}</span>}
            </label>
          )}
        </div>
      )}
      <p className="mt-1 text-[10.5px] text-mut" data-snipe-rules>{t("Buys only. The tax is burned. Fixed at launch, nobody can change it. The tax-free list is public.")}</p>
    </div>
  );
}
