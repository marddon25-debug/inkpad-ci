"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { Skeleton } from "@/components/ui";
import { Check, Close, Lock, Flame, Refresh, CaretDown } from "@/components/icons";
import { big, fmtUnits, fmtPriceWad, pct, fmtDur, short, ratio } from "@/lib/client/simFormat";
import type { CurveInput, CurveRun, CURVE_LIMITS as CLimits } from "@/lib/server/simulate";

/**
 * THE BONDING-CURVE SIMULATOR.
 *
 * Every number on this screen came out of an executed contract. This component does no tax
 * arithmetic, no price arithmetic and no curve arithmetic: it formats wei that
 * `contracts/script/SimulateCurve.s.sol` measured as balance deltas while launching a real
 * curve, filling it, migrating it into a real PancakeSwap pair and then trading that pair
 * through PancakeSwap's own router, on a forked BNB Chain.
 *
 * ── WHAT THIS PAGE IS ALLOWED TO SAY ────────────────────────────────────────────────────
 * Only what the run executed. Three rules, enforced by the code below rather than by care:
 *   1. A leg that did not run is reported as MISSING, never estimated. If the migration
 *      deferred, the graduation section says so and shows nothing else.
 *   2. A rate is shown where the engine measured one. The `wait` steps carry a rate because
 *      the engine sampled it by executing a probe buy inside a reverted snapshot, not
 *      because anything here interpolated between two trades.
 *   3. The two tax regimes are never merged. The pad charges during the bonding phase and
 *      the token charges afterwards, and the timeline draws the handover rather than
 *      smoothing over it, because the handover is where the surprise lives.
 */

// ---------------------------------------------------------------------------

type Status = {
  available: boolean;
  reason?: string;
  forkHost: string;
  forkAlive: boolean;
  forkBlock?: string;
  busy: number;
  curveLimits: typeof CLimits;
  curveDefaults: CurveInput;
};

const C_APPLIED = "rgb(var(--acc-rgb))";
const C_TIME = "#ffb020";
const C_SALES = "#ff5db1";
const C_PRICE = "#22d3ee";
const C_BASE = "#828b9e";

// ---------------------------------------------------------------------------
// Form primitives, in the app's existing language.
// ---------------------------------------------------------------------------

function Row({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={htmlFor} className="label block">
        {label}
      </label>
      {children}
      {hint && <p className="hint">{hint}</p>}
    </div>
  );
}

function Num({
  id,
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
}: {
  id: string;
  value: number | string;
  onChange: (v: string) => void;
  min?: number;
  max?: number;
  step?: number | string;
  suffix?: string;
}) {
  return (
    <div className="relative">
      {/* `step` drives the arrow keys and nothing else - the form is noValidate, because
          native constraint validation refuses to submit on a step mismatch and does it
          silently. Bounds are enforced on the server, which is the only place they can be. */}
      <input id={id} type="number" inputMode="decimal" className="input num pr-14" value={value} min={min} max={max} step={step} onChange={(e) => onChange(e.target.value)} />
      {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-semibold text-mut">{suffix}</span>}
    </div>
  );
}

function Seg<T extends string | number>({ value, onChange, options, label }: { value: T; onChange: (v: T) => void; options: { v: T; label: string }[]; label?: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="flex gap-1 rounded-xl border border-white/[0.08] bg-black/30 p-1">
      {options.map((o) => (
        <button
          key={String(o.v)}
          type="button"
          role="radio"
          aria-checked={value === o.v}
          onClick={() => onChange(o.v)}
          className={clsx(
            "flex-1 rounded-lg px-2 py-1.5 text-xs font-semibold transition",
            value === o.v ? "bg-white/[0.10] text-fg shadow-[0_1px_0_0_rgba(255,255,255,0.08)_inset]" : "text-mut hover:text-fg",
          )}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Tile({ label, value, sub, tone }: { label: string; value: React.ReactNode; sub?: React.ReactNode; tone?: "warn" | "ok" }) {
  return (
    <div className={clsx("tile", tone === "warn" && "border-warn/30", tone === "ok" && "border-up/30")}>
      <div className="label">{label}</div>
      <div className="num mt-0.5 text-sm font-semibold text-fg">{value}</div>
      {sub && <div className="hint mt-0.5">{sub}</div>}
    </div>
  );
}

function Legend({ color, label, dashed }: { color: string; label: string; dashed?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-mut">
      <span className="h-0.5 w-4 rounded" style={{ background: dashed ? `repeating-linear-gradient(90deg, ${color} 0 4px, transparent 4px 7px)` : color }} />
      {label}
    </span>
  );
}

// ---------------------------------------------------------------------------
// THE TIMELINE.
//
// One picture of the whole lifecycle, because that is the thing a creator cannot get
// anywhere else: a bonding curve, the migration, and the pair afterwards are three different
// venues with two different tax regimes, and reading them as three tables is how the
// interesting part gets missed.
//
// The x axis is ORDINAL, one slot per executed step, not linear time. That is a deliberate
// distortion and it is labelled as one: the migration and both PancakeSwap legs happen in
// the same second, so on a time axis they would collapse into a single pixel at the right
// edge - which is exactly the part of the run worth looking at. Real elapsed time is printed
// under each slot.
//
// Nothing is interpolated between slots. Every vertex is a value the engine measured at that
// step; the segments between them are there to be followed by eye, and the dots are the data.
// ---------------------------------------------------------------------------

interface Slot {
  label: string;
  atSec: number;
  phase: "curve" | "grad" | "pair";
  /** base wei per whole token, as of the end of this step */
  priceWad: string;
  /** what was actually charged here, in bps, or null on a step that charged nothing */
  applied: number | null;
  /** the two axes of the TOKEN's own schedule, which only charges after the migration */
  timeAxis: number;
  salesAxis: number;
  axesKnown: boolean;
  levyLive: boolean;
  detail: string;
}

function Timeline({ slots, baseBps, gradIndex, dec, sym }: { slots: Slot[]; baseBps: number; gradIndex: number; dec: number; sym: string }) {
  const W = 720;
  const H = 320;
  const PADL = 52;
  const PADR = 14;
  const PRICE_T = 18;
  const PRICE_B = 150;
  const RATE_T = 186;
  const RATE_B = 292;
  if (slots.length < 2) return null;

  const x = (i: number) => PADL + (i * (W - PADL - PADR)) / Math.max(1, slots.length - 1);
  const maxPrice = slots.reduce((m, s) => (big(s.priceWad) > m ? big(s.priceWad) : m), 1n);
  const minPrice = slots.reduce((m, s) => (big(s.priceWad) > 0n && big(s.priceWad) < m ? big(s.priceWad) : m), maxPrice);
  /**
   * The price band is LOGARITHMIC, and the axis says so.
   *
   * A bonding curve is a curve: this run opened at 2.1 gwei per token and graduated at 50, a
   * 24x, and one buy accounts for a 10x of it. On a linear axis the entire early phase - which
   * is where a creator's first buyers actually are - is a flat line pinned to the floor, and
   * the chart shows a single cliff instead of the shape it is supposed to be showing. A log
   * axis is the standard reading of a price series for exactly this reason.
   *
   * Both ends are labelled rather than only the top, because a log axis with one label is a
   * chart somebody can misread by an order of magnitude.
   */
  const rMin = ratio(minPrice.toString(), maxPrice);
  const logSpan = rMin > 0 && rMin < 1 ? -Math.log(rMin) : 0;
  const yPrice = (wad: string) => {
    const r = ratio(wad, maxPrice);
    if (r <= 0) return PRICE_B;
    // A flat price has no span to spread over; draw it on the mid line rather than dividing by
    // zero and drawing it off the top of the band.
    const p = logSpan <= 0 ? 0.5 : Math.min(1, Math.max(0, 1 + Math.log(r) / logSpan));
    return PRICE_B - p * (PRICE_B - PRICE_T);
  };
  const maxBps = Math.max(baseBps, ...slots.flatMap((s) => [s.applied ?? 0, s.axesKnown ? s.timeAxis : 0, s.axesKnown ? s.salesAxis : 0])) * 1.12 || 100;
  const yRate = (b: number) => RATE_B - (b / maxBps) * (RATE_B - RATE_T);

  const priceLine = slots.map((s, i) => `${x(i).toFixed(1)},${yPrice(s.priceWad).toFixed(1)}`).join(" ");
  // The applied-rate line only connects slots that actually charged something. A `wait`
  // charges nothing but still carries a measured rate, so it is drawn as a point on the line
  // rather than as a gap: the rate WAS that, at that moment, and the probe proved it.
  const appliedPts = slots.map((s, i) => ({ i, v: s.applied })).filter((p) => p.v != null) as { i: number; v: number }[];
  const appliedLine = appliedPts.map((p) => `${x(p.i).toFixed(1)},${yRate(p.v).toFixed(1)}`).join(" ");
  const salesLine = slots.map((s, i) => `${x(i).toFixed(1)},${yRate(s.axesKnown ? s.salesAxis : 0).toFixed(1)}`).join(" ");
  const timeLine = slots.map((s, i) => `${x(i).toFixed(1)},${yRate(s.axesKnown ? s.timeAxis : 0).toFixed(1)}`).join(" ");
  const gx = gradIndex >= 0 ? x(gradIndex) : -1;

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full min-w-[560px]" role="img" aria-label="The whole lifecycle: price, the migration, and the tax on both sides of it.">
        <defs>
          <linearGradient id="cvfill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={C_PRICE} stopOpacity="0.26" />
            <stop offset="100%" stopColor={C_PRICE} stopOpacity="0" />
          </linearGradient>
        </defs>

        {/* the migration, as a band rather than a line: everything to its right is a
            different venue with a different tax function. */}
        {gx >= 0 && (
          <>
            <rect x={gx - 1.5} y={PRICE_T - 6} width={3} height={RATE_B - PRICE_T + 6} fill="rgb(var(--acc2-rgb))" opacity="0.22" />
            <text x={gx} y={PRICE_T - 9} textAnchor="middle" fontSize="9" fontWeight="700" fill="rgb(var(--acc2-rgb))">
              GRADUATES
            </text>
          </>
        )}

        {/* ── price band ── */}
        <text x={PADL - 8} y={PRICE_T + 4} textAnchor="end" fontSize="9" fill={C_BASE} className="num">
          {fmtPriceWad(maxPrice.toString(), dec, 2)}
        </text>
        <line x1={PADL} y1={PRICE_B} x2={W - PADR} y2={PRICE_B} stroke="#1c2130" strokeWidth="1" />
        <text x={PADL - 8} y={PRICE_B + 3} textAnchor="end" fontSize="9" fill={C_BASE} className="num">
          {fmtPriceWad(minPrice.toString(), dec, 2)}
        </text>
        <polygon points={`${x(0).toFixed(1)},${PRICE_B} ${priceLine} ${x(slots.length - 1).toFixed(1)},${PRICE_B}`} fill="url(#cvfill)" />
        <polyline points={priceLine} fill="none" stroke={C_PRICE} strokeWidth="2" strokeLinejoin="round" />
        {slots.map((s, i) => (
          <circle key={`p${i}`} cx={x(i)} cy={yPrice(s.priceWad)} r={s.phase === "grad" ? 4.5 : 2.6} fill={s.phase === "grad" ? "rgb(var(--acc2-rgb))" : C_PRICE} stroke="#06060a" strokeWidth={s.phase === "grad" ? 2 : 0}>
            <title>{`${s.label} at +${fmtDur(s.atSec)}\nprice ${fmtPriceWad(s.priceWad, dec)} ${sym} per token\n${s.detail}`}</title>
          </circle>
        ))}
        <text x={PADL} y={PRICE_T + 4} fontSize="9" fill={C_PRICE} fontWeight="700">
          price per token
          <tspan fill={C_BASE} fontWeight="400">
            {"  "}log scale
          </tspan>
        </text>

        {/* ── rate band ── */}
        <line x1={PADL} y1={yRate(baseBps)} x2={W - PADR} y2={yRate(baseBps)} stroke={C_BASE} strokeWidth="1" strokeDasharray="2 3" opacity="0.7" />
        <text x={PADL - 8} y={yRate(baseBps) + 3} textAnchor="end" fontSize="9" fill={C_BASE} className="num">
          {pct(baseBps)}
        </text>
        <text x={PADL - 8} y={yRate(maxBps / 1.12) + 3} textAnchor="end" fontSize="9" fill={C_BASE} className="num">
          {pct(maxBps / 1.12)}
        </text>
        <line x1={PADL} y1={RATE_B} x2={W - PADR} y2={RATE_B} stroke="#1c2130" strokeWidth="1" />
        {slots.every((s) => s.axesKnown) && (
          <>
            <polyline points={salesLine} fill="none" stroke={C_SALES} strokeWidth="1.25" strokeDasharray="4 3" opacity="0.9" />
            <polyline points={timeLine} fill="none" stroke={C_TIME} strokeWidth="1.25" strokeDasharray="4 3" opacity="0.9" />
          </>
        )}
        <polyline points={appliedLine} fill="none" stroke={C_APPLIED} strokeWidth="2.25" strokeLinejoin="round" />
        {appliedPts.map((p) => (
          <circle key={`r${p.i}`} cx={x(p.i)} cy={yRate(p.v)} r={slots[p.i].phase === "pair" ? 4 : 2.6} fill={slots[p.i].phase === "pair" ? "rgb(var(--acc2-rgb))" : C_APPLIED} stroke="#06060a" strokeWidth={slots[p.i].phase === "pair" ? 2 : 0}>
            <title>{`${slots[p.i].label} at +${fmtDur(slots[p.i].atSec)}\ncharged ${pct(p.v)}\n${slots[p.i].levyLive ? "levied by the token, on the pair" : "levied by the launchpad, on the curve"}`}</title>
          </circle>
        ))}
        <text x={PADL} y={RATE_T - 4} fontSize="9" fill={C_APPLIED} fontWeight="700">
          tax charged
        </text>

        {/* ── x labels: first, the migration, and last. Any more is noise at this width, and
            the migration's own label is dropped when it would just repeat the last one, which
            it does whenever nothing waits between graduating and trading the new pair. ── */}
        {slots.map((s, i) => {
          const last = slots.length - 1;
          const isEnd = i === 0 || i === last;
          if (!isEnd && !(s.phase === "grad" && s.atSec !== slots[last].atSec)) return null;
          return (
            <text key={`x${i}`} x={x(i)} y={H - 8} textAnchor={i === 0 ? "start" : i === last ? "end" : "middle"} fontSize="9" fill={C_BASE} className="num">
              +{fmtDur(s.atSec)}
            </text>
          );
        })}
        <text x={W / 2} y={H - 8} textAnchor="middle" fontSize="8" fill={C_BASE} opacity="0.8">
          one slot per executed step, not to scale in time
        </text>
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------

export function CurveSim() {
  const [status, setStatus] = useState<Status | null>(null);
  const [statusErr, setStatusErr] = useState("");
  const [cfg, setCfg] = useState<CurveInput | null>(null);
  const [run, setRun] = useState<CurveRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let alive = true;
    fetch(withBase("/api/simulate/curve"))
      .then((r) => r.json())
      .then((j) => {
        if (!alive) return;
        if (j?.error) {
          setStatusErr(String(j.error));
          return;
        }
        setStatus(j);
        setCfg(j.curveDefaults);
      })
      .catch(() => alive && setStatusErr("could not reach the simulator"));
    return () => {
      alive = false;
    };
  }, []);

  const go = useCallback(async () => {
    if (!cfg) return;
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setBusy(true);
    setErr("");
    try {
      const r = await fetch(withBase("/api/simulate/curve"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cfg),
        signal: ctl.signal,
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error || `the run failed (${r.status})`);
      setRun(j);
    } catch (e: any) {
      if (e?.name !== "AbortError") setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, [cfg]);

  if (statusErr) {
    return (
      <div className="glass border-danger/40 p-4">
        <p className="text-sm font-semibold text-danger">The simulator is not reachable</p>
        <p className="hint mt-1">{statusErr}</p>
      </div>
    );
  }
  if (!status || !cfg) return <Skeleton className="h-64 w-full" />;

  const set = <K extends keyof CurveInput>(k: K, v: CurveInput[K]) => setCfg({ ...cfg, [k]: v });
  const premium = cfg.launchTaxBps > cfg.taxBps && cfg.launchTaxDurationSec > 0;

  return (
    <div className="space-y-4">
      {!status.available && (
        <div className="glass border-warn/40 p-4">
          {/* The reason names server paths: useful to us, noise to a visitor, so it is the tooltip. */}
          <p className="text-sm font-semibold text-warn" title={status.reason}>Simulation is offline on this server</p>
          <p className="hint mt-1">Every figure here comes from running the real contracts on a fork, and this server has no fork tooling. Nothing below is estimated.</p>
        </div>
      )}

      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void go();
        }}
        className="glass p-4"
      >
        <div className="grid gap-4 md:grid-cols-3">
          <Row label="Creator tax" hint={`steady state, after the premium has decayed. ${cfg.category === 0 ? "MEME caps at 2%" : "UTILITY caps at 6%"}`} htmlFor="c-tax">
            <Num id="c-tax" value={cfg.taxBps} onChange={(v) => set("taxBps", Number(v))} min={0} max={600} step={50} suffix="bps" />
          </Row>
          <Row label="Category" hint="the cap the contracts enforce on the tax above">
            <Seg
              label="Category"
              value={cfg.category}
              onChange={(v) => set("category", v)}
              options={[
                { v: 0 as const, label: "MEME" },
                { v: 1 as const, label: "UTILITY" },
              ]}
            />
          </Row>
          <Row label="Anti-snipe premium" hint={premium ? `starts at ${pct(cfg.launchTaxBps)} and steps down to ${pct(cfg.taxBps)}` : "off"} htmlFor="c-lt">
            <Num id="c-lt" value={cfg.launchTaxBps} onChange={(v) => set("launchTaxBps", Number(v))} min={0} max={3000} step={100} suffix="bps" />
          </Row>

          <Row label="Premium window" hint="how long the timer takes to run out" htmlFor="c-ltd">
            <Num id="c-ltd" value={cfg.launchTaxDurationSec} onChange={(v) => set("launchTaxDurationSec", Number(v))} min={0} max={604800} step={300} suffix="sec" />
          </Row>
          <Row label="To holders" hint="share of the creator tax paid out as dividends" htmlFor="c-hold">
            <Num id="c-hold" value={cfg.holdersBps} onChange={(v) => set("holdersBps", Number(v))} min={0} max={10000} step={500} suffix="bps" />
          </Row>
          <Row label="To marketing" hint="share of the creator tax to the marketing wallet" htmlFor="c-mkt">
            <Num id="c-mkt" value={cfg.marketingBps} onChange={(v) => set("marketingBps", Number(v))} min={0} max={10000} step={500} suffix="bps" />
          </Row>

          <Row label="LP at graduation" hint={cfg.lpMode === 0 ? "timelocked to you, minimum 90 days" : "burned to 0x...dEaD, nobody can pull it"}>
            <Seg
              value={cfg.lpMode}
              onChange={(v) => set("lpMode", v)}
              options={[
                { v: 0 as const, label: "Lock" },
                { v: 1 as const, label: "Burn" },
              ]}
            />
          </Row>
          <Row label="Somebody parks the pair first" hint="an LP already parked in your pair. 0 to skip." htmlFor="c-park">
            <Num id="c-park" value={cfg.parkQuote} onChange={(v) => set("parkQuote", v)} min={0} max={100} step="0.5" suffix="BNB" />
          </Row>
          <Row label="First buy on the new pair" hint="sent through PancakeSwap's own router the moment the pool opens" htmlFor="c-post">
            <Num id="c-post" value={cfg.postBuy} onChange={(v) => set("postBuy", v)} min={0} max={50} step="0.05" suffix="BNB" />
          </Row>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <button type="submit" className="btn-primary btn-sm" disabled={busy || !status.available}>
            {busy ? "executing on a fork..." : run ? "Run again" : "Run the whole lifecycle"}
          </button>
          <button type="button" className="btn-ghost btn-sm" onClick={() => setCfg(status.curveDefaults)} disabled={busy}>
            <Refresh size={13} /> Reset
          </button>
          <span className="chip-mut">fork: {status.forkHost}</span>
          {status.forkAlive && <span className="chip-ok">warm at block {status.forkBlock}</span>}
        </div>
        {err && <p className="mt-3 text-xs font-semibold text-danger">{err}</p>}
      </form>

      {busy && <Skeleton className="h-72 w-full" />}
      {!busy && !run && <Idle />}
      {!busy && run && <Result run={run} />}
    </div>
  );
}

function Idle() {
  return (
    <div className="glass p-5">
      <h2 className="font-display text-base font-bold">Nothing is shown until something is executed</h2>
      <p className="hint mt-2 max-w-prose">
        Press run: a forge script launches a bonding curve, fills it with your trades, migrates it into a real PancakeSwap pair, then trades that pair
        through PancakeSwap&apos;s own router.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Result({ run }: { run: CurveRun }) {
  const { report, meta, input } = run;
  const dec = report.venue.baseDecimals;
  const sym = report.venue.baseSymbol;
  const g = report.graduation;
  const failed = report.assertions.filter((a) => !a.passed);

  const slots: Slot[] = useMemo(() => {
    const out: Slot[] = [];
    for (const s of report.curve) {
      out.push({
        label: s.kind === "wait" ? "wait" : s.kind === "gradBuy" ? "the buy that fills the curve" : s.kind,
        atSec: s.atSec,
        phase: "curve",
        priceWad: s.priceAfterWad,
        applied: s.padRateBps > 0 || s.kind === "wait" ? s.padRateBps : s.padRateBps,
        timeAxis: s.tokenTimeAxisBps,
        salesAxis: s.tokenVolumeAxisBps,
        axesKnown: s.tokenAxesKnown,
        levyLive: s.tokenLevyLive,
        detail:
          s.kind === "wait"
            ? "no trade: rate sampled by a probe buy in a reverted snapshot"
            : s.kind === "sell"
              ? `${fmtUnits(s.grossBaseWei, dec)} ${sym} out of the curve, ${fmtUnits(s.taxWei, dec)} of it taxed`
              : `${fmtUnits(s.baseInWei, dec)} ${sym} in, ${pct(s.progressBps)} of the raise filled`,
      });
    }
    if (g.happened) {
      out.push({
        label: "migration into PancakeSwap",
        atSec: g.atSec,
        phase: "grad",
        priceWad: g.openPriceWad,
        applied: null,
        timeAxis: report.post[0]?.timeAxisBps ?? 0,
        salesAxis: report.post[0]?.volumeAxisBps ?? 0,
        axesKnown: report.post[0]?.axesKnown ?? false,
        levyLive: true,
        detail: `the pool opens at ${fmtPriceWad(g.openPriceWad, dec)} ${sym} per token`,
      });
      for (const p of report.post) {
        out.push({
          label: `${p.kind} on PancakeSwap`,
          atSec: p.atSec,
          phase: "pair",
          priceWad: p.spotAfterWad,
          applied: p.ok ? p.rateBps : null,
          timeAxis: p.timeAxisBps,
          salesAxis: p.volumeAxisBps,
          axesKnown: p.axesKnown,
          levyLive: true,
          detail: p.ok ? `${pct(p.rateBps)} levied, through a router that is not ours` : `rejected: ${p.failure}`,
        });
      }
    }
    return out;
  }, [report, g, dec, sym]);

  const gradIndex = slots.findIndex((s) => s.phase === "grad");

  return (
    <>
      <Provenance run={run} />

      {!report.ok && (
        <div className="glass border-danger/40 p-4">
          <p className="text-sm font-semibold text-danger">
            {failed.length} of {report.assertions.length} on-chain assertions FAILED
          </p>
          <p className="hint mt-1">
            Every number below still came from this run. Read the failures first: a failed assertion means don’t take the rest at face value.
          </p>
          <ul className="mt-2 space-y-1">
            {failed.map((a) => (
              <li key={a.name} className="num text-[11px] text-danger">
                {a.name}: {a.detail}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="glass p-4">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-display text-sm font-bold">The whole lifecycle</h3>
          <div className="flex flex-wrap gap-2">
            <Legend color={C_PRICE} label="price" />
            <Legend color={C_APPLIED} label="tax charged" />
            <Legend color={C_TIME} label="time axis" dashed />
            <Legend color={C_SALES} label="sales axis" dashed />
          </div>
        </div>
        <Timeline slots={slots} baseBps={Number(report.config.baseTaxBps)} gradIndex={gradIndex} dec={dec} sym={sym} />
        <p className="hint mt-2 max-w-prose">
          Left of the marker the <b className="text-fg">launchpad</b> charges, on a bonding curve, and its premium comes down on elapsed time alone. Right of it
          the <b className="text-fg">token</b> charges, on a PancakeSwap pair, and its premium is the higher of two axes.
        </p>
      </div>

      <SniperPanel report={report} />
      <GraduationPanel report={report} dec={dec} sym={sym} />
      <Dividends report={report} dec={dec} sym={sym} />
      <Steps report={report} dec={dec} sym={sym} />
      <Honesty run={run} />
    </>
  );
}

// ---------------------------------------------------------------------------
// The single most surprising measured result in the run, given its own panel because a
// creator setting a 30% anti-snipe premium has no other way to find it out.
// ---------------------------------------------------------------------------

function SniperPanel({ report }: { report: CurveReportT }) {
  const first = report.post.find((p) => p.kind === "buy" && p.ok);
  const lastCurve = [...report.curve].reverse().find((s) => s.padRateFromTrade);
  if (!first || !lastCurve || !report.graduation.happened) return null;
  const base = Number(report.config.baseTaxBps);
  const launch = Number(report.config.launchTaxBps);
  if (launch <= base) return null;

  const rearmed = first.rateBps > lastCurve.padRateBps;
  return (
    <div className={clsx("glass p-4", rearmed && "border-warn/35")}>
      <h3 className="font-display text-sm font-bold">What the first buyer on your new pair pays</h3>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Last buy on the curve" value={pct(lastCurve.padRateBps)} sub={`at +${fmtDur(lastCurve.atSec)}, charged by the launchpad`} />
        <Tile label="First buy on the pair" value={pct(first.rateBps)} sub="charged by the token, through PancakeSwap's own router" tone={rearmed ? "warn" : undefined} />
        <Tile label="Timer says" value={first.axesKnown ? pct(first.timeAxisBps) : "unknown"} sub="the time axis, at that instant" />
        <Tile label="Sales axis says" value={first.axesKnown ? pct(first.volumeAxisBps) : "unknown"} sub="the axis that had never moved" tone={rearmed ? "warn" : undefined} />
      </div>
      {rearmed ? (
        <p className="hint mt-3 max-w-prose text-warn">
          <b className="text-fg">The premium re-arms when the pair opens.</b> The token&apos;s sales axis decays over the first tokens bought off a pool, and
          there is no pool during the bonding phase, so it sat at its ceiling the whole time. The first buyer on the new pair pays{" "}
          <b className="num text-fg">{pct(first.rateBps)}</b> even though the timer has already run down to{" "}
          <b className="num text-fg">{first.axesKnown ? pct(first.timeAxisBps) : "its floor"}</b>.
        </p>
      ) : (
        <p className="hint mt-3 max-w-prose">
          The rate didn’t step up when the pair opened: the sales axis had already come down to meet the timer by graduation.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function GraduationPanel({ report, dec, sym }: { report: CurveReportT; dec: number; sym: string }) {
  const g = report.graduation;
  if (!g.happened) {
    return (
      <div className="glass border-danger/40 p-4">
        <h3 className="font-display text-sm font-bold text-danger">The migration did not happen</h3>
        <p className="hint mt-2 max-w-prose">
          The curve filled, but <code className="text-fg">CurveGraduator.graduate</code> deferred and the launch is still bonding. The pool, the opening price
          and the locked LP are <b className="text-fg">missing</b> from this report rather than estimated: none of it was executed.
        </p>
      </div>
    );
  }
  const locked = g.lockedLpBps;
  const diluted = locked < 10000;
  const gradStep = report.curve.find((s) => s.graduatedHere);
  const parked = big(report.config.parkQuoteWei) > 0n;

  return (
    <div className="glass p-4">
      <h3 className="font-display text-sm font-bold">The graduation</h3>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Raised" value={`${fmtUnits(g.raiseWei, dec)} ${sym}`} sub={`target ${fmtUnits(report.config.gradBaseTargetWei, dec)} ${sym}`} />
        <Tile label="Pool opens at" value={fmtPriceWad(g.openPriceWad, dec)} sub={`${sym} per token, the price fixed at launch`} />
        <Tile
          label="LP at graduation"
          value={
            <span className="inline-flex items-center gap-1.5">
              {report.config.lpMode === "BURN" ? <Flame size={12} className="text-danger" /> : <Lock size={12} className="text-up" />}
              {fmtUnits(g.lpMintedWei, 18, 2)}
            </span>
          }
          sub={report.config.lpMode === "BURN" ? "to 0x...dEaD, beyond everyone" : `until ${new Date(Number(g.unlockTime) * 1000).toISOString().slice(0, 10)}`}
        />
        <Tile
          label="Share of the pool that is locked"
          value={pct(locked)}
          sub={diluted ? "the rest is somebody else's liquidity and can be pulled" : "nobody can pull this pool"}
          tone={diluted ? "warn" : "ok"}
        />
      </div>

      <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Opened on the price fixed at launch" value={g.pairSqrtAfter === g.gradSqrt ? "yes" : "NO"} sub="the pair's own reserves, re-encoded and compared" tone={g.pairSqrtAfter === g.gradSqrt ? "ok" : "warn"} />
        <Tile label="Handed back to the last buyer" value={`${fmtUnits(gradStep?.refundWei ?? "0", dec)} ${sym}`} sub="base the curve had no supply left to sell" />
        <Tile label="Surplus paid out" value={`${fmtUnits(g.surplusQuoteWei, dec)} ${sym}`} sub={`to ${short(g.surplusTo)}, the platform fee recipient`} />
        <Tile label="Of that, your own raise" value={`${g.raiseNotInPoolWei} wei`} sub="rounding the pool could not absorb" />
      </div>

      {g.openVsCurveLastBps > 0 && g.openVsCurveLastBps !== 10000 && (
        <p className="hint mt-3 max-w-prose">
          <b className="text-fg">The price steps at the migration, and that is structural.</b> The curve&apos;s last marginal price was{" "}
          <b className="num text-fg">{fmtPriceWad(g.curveLastPriceWad, dec)}</b> and the pool opened at{" "}
          <b className="num text-fg">{fmtPriceWad(g.openPriceWad, dec)}</b>, which is <b className="num text-fg">{pct(g.openVsCurveLastBps)}</b> of it. It does
          not mean the last buyer is under water:{" "}
          {gradStep && big(gradStep.execPriceWad) > 0n ? (
            <>
              they paid an average of <b className="num text-fg">{fmtPriceWad(gradStep.execPriceWad, dec)}</b> across their whole fill.
            </>
          ) : (
            <>the average price across a fill decides that, and it is lower than either figure here.</>
          )}
        </p>
      )}

      {parked && (
        <p className="hint mt-3 max-w-prose">
          <b className="text-fg">Somebody parked {fmtUnits(report.config.parkQuoteWei, dec)} {sym} in your pair before you got there.</b> The migration traded
          the pair back onto the price your launch fixed at birth, the {fmtUnits(g.surplusQuoteWei, dec)} {sym} left over went to the platform rather than the
          parker, and they ended this run holding {fmtUnits(g.parkerLpWei, 18, 2)} LP out of {fmtUnits(g.lpTotalSupplyWei, 18, 2)}. The pool still took the
          whole graduation target first.
        </p>
      )}
      {diluted && (
        <p className="hint mt-2 max-w-prose text-warn">
          <b className="text-fg">Read the locked share, not the locked amount.</b> Anyone may mint into a PancakeSwap pair. This run measured {pct(locked)}{" "}
          locked; the remainder belongs to whoever minted it and can be withdrawn at will.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function Dividends({ report, dec, sym }: { report: CurveReportT; dec: number; sym: string }) {
  const d = report.dividends;
  if (!d) {
    return (
      <div className="glass p-4">
        <h3 className="font-display text-sm font-bold">Holder dividends</h3>
        <p className="hint mt-2">None. The whole creator tax goes to the creator, so no vault was deployed.</p>
      </div>
    );
  }
  const tokPaid = d.holders.reduce((s, h) => s + big(h.claimedWei), 0n);
  const quoPaid = d.holders.reduce((s, h) => s + big(h.claimedQuoteWei), 0n);
  return (
    <div className="glass p-4">
      <h3 className="font-display text-sm font-bold">Holder dividends, accrued and claimed</h3>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="To holders, in token" value={fmtUnits(d.tokenToHoldersWei, 18, 0)} sub="from the tax on the pair, after graduation" />
        <Tile label="To holders, in base" value={`${fmtUnits(d.quoteToHoldersWei, dec)} ${sym}`} sub="from the tax on curve sells, before graduation" />
        <Tile label="To the creator" value={fmtUnits(d.tokenToCreatorWei, 18, 0)} sub="token" />
        <Tile label="To marketing" value={fmtUnits(d.tokenToMarketingWei, 18, 0)} sub="token" />
      </div>
      <p className="hint mt-3 max-w-prose">
        Both buckets were <b className="text-fg">claimed in this run</b>, not just accrued: {report.dividends?.holders.length} holders withdrew{" "}
        <b className="num text-fg">{fmtUnits(tokPaid, 18, 0)}</b> token and <b className="num text-fg">{fmtUnits(quoPaid, dec)} {sym}</b>. On this venue the
        creator tax arrives as the launch token, so holders are paid in the token itself: no swap, and nothing moves to or from your pair.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Steps({ report, dec, sym }: { report: CurveReportT; dec: number; sym: string }) {
  return (
    <details className="glass p-4">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
        <span className="font-display text-sm font-bold">Exactly what was executed</span>
        <CaretDown size={14} className="text-mut" />
      </summary>
      <ol className="mt-2 space-y-1">
        {report.curve.map((s) => (
          <li key={`c${s.index}`} className="flex flex-wrap items-baseline gap-x-2 border-t border-white/[0.05] py-1.5 text-[11px]">
            <span className="num w-8 shrink-0 text-mut">#{s.index}</span>
            <span className={clsx("chip shrink-0", s.kind === "gradBuy" ? "border-acc/40 bg-acc/10 text-acc" : "chip-mut")}>{s.kind}</span>
            <span className="num shrink-0 text-mut">+{fmtDur(s.atSec)}</span>
            {s.ok ? (
              <span className="num shrink-0 text-mut">{pct(s.padRateBps)}</span>
            ) : (
              <span className="chip-bad shrink-0">{s.failure || "reverted"}</span>
            )}
            <span className="min-w-0 flex-1 text-mut">
              {s.kind === "wait"
                ? "time passes. The rate came from a probe buy in a reverted snapshot; this step moved nothing."
                : s.kind === "sell"
                  ? `sold ${fmtUnits(s.tokensInWei, 18, 0)} token back to the curve for ${fmtUnits(s.toTraderBaseWei, dec)} ${sym}`
                  : `spent ${fmtUnits(s.baseInWei, dec)} ${sym}${big(s.refundWei) > 0n ? ` (${fmtUnits(s.refundWei, dec)} refunded)` : ""}, received ${fmtUnits(s.toTraderTokenWei, 18, 0)} token`}
            </span>
          </li>
        ))}
        {report.post.map((p) => (
          <li key={`p${p.index}`} className="flex flex-wrap items-baseline gap-x-2 border-t border-white/[0.05] py-1.5 text-[11px]">
            <span className="num w-8 shrink-0 text-mut">-</span>
            <span className="chip shrink-0 border-acc2/40 bg-acc2/10 text-acc2">pancake {p.kind}</span>
            <span className="num shrink-0 text-mut">+{fmtDur(p.atSec)}</span>
            <span className="num shrink-0 text-mut">{pct(p.rateBps)}</span>
            <span className="min-w-0 flex-1 text-mut">
              {p.ok
                ? p.kind === "buy"
                  ? `${fmtUnits(p.quoteInWei, dec)} ${sym} through PancakeSwap's own router; ${fmtUnits(p.toVaultWei, 18, 0)} token levied out of the pool's output`
                  : `sold ${fmtUnits(p.grossTokenWei, 18, 0)} token for ${fmtUnits(p.quoteOutWei, dec)} ${sym}; ${fmtUnits(p.toVaultWei, 18, 0)} levied on the way INTO the pool`
                : `rejected: ${p.failure}`}
            </span>
          </li>
        ))}
      </ol>
      <details className="mt-3">
        <summary className="cursor-pointer text-[11px] font-semibold text-mut hover:text-fg">all {report.assertions.length} assertions</summary>
        <ul className="mt-2 space-y-1">
          {report.assertions.map((a) => (
            <li key={a.name} className="flex gap-2 text-[11px]">
              {a.passed ? <Check size={11} className="mt-0.5 shrink-0 text-up" /> : <Close size={11} className="mt-0.5 shrink-0 text-danger" />}
              <span className="num min-w-0 break-words">
                <b className={a.passed ? "text-fg" : "text-danger"}>{a.name}</b> <span className="text-mut">{a.detail}</span>
              </span>
            </li>
          ))}
        </ul>
      </details>
    </details>
  );
}

function Provenance({ run }: { run: CurveRun }) {
  const { report, meta } = run;
  const passed = report.assertions.filter((a) => a.passed).length;
  return (
    <div className="flex flex-wrap items-center gap-2 text-[11px]">
      <span className={report.ok ? "chip-ok" : "chip-bad"}>
        {passed}/{report.assertions.length} on-chain assertions
      </span>
      <span className="chip-mut">chain {report.chainId}, block {report.blockNumber}</span>
      <span className="chip-mut">{meta.cached ? `re-used from a run ${fmtDur(Math.round((Date.now() - meta.ranAt) / 1000))} ago` : `executed in ${(meta.durationMs / 1000).toFixed(1)}s`}</span>
      <span className="chip-mut num">{meta.scriptPath}</span>
    </div>
  );
}

function Honesty({ run }: { run: CurveRun }) {
  const { report } = run;
  return (
    <div className="glass border-warn/25 p-4">
      <h3 className="font-display text-sm font-bold text-warn">What this is, and what it is not</h3>
      <ul className="hint mt-2 max-w-prose list-disc space-y-1 pl-4">
        <li>One fork, one block, one set of trades, nothing else is buying your curve.</li>
        <li>No snipers, sandwichers, MEV, reorgs, or other order flow between the steps.</li>
        <li>The x axis is one slot per step, not elapsed time.</li>
        <li>Gas is a <code className="text-fg">gasleft()</code> delta: it excludes the 21,000 intrinsic cost and calldata, so a wallet will quote more.</li>
        <li>Simulates the contracts in this repository, not any deployed address.</li>
      </ul>
      {report.notes.map((n) => (
        <p key={n} className="hint mt-2 max-w-prose">
          {n}
        </p>
      ))}
    </div>
  );
}

type CurveReportT = CurveRun["report"];
