"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { Skeleton, InfoTip } from "@/components/ui";
import { Bolt, Flame, Lock, Check, Close, Info, Refresh, CaretDown } from "@/components/icons";
import type { SimInput, SimRun, SimTradeRec, PlanStep, LIMITS as Limits } from "@/lib/server/simulate";

/**
 * The launch simulator.
 *
 * EVERY NUMBER ON THIS SCREEN CAME OUT OF AN EXECUTED CONTRACT. This component does no
 * tax arithmetic of its own: it formats wei that `contracts/script/Simulate.s.sol`
 * measured as balance deltas while trading a real launch against the real PancakeSwap
 * factory and router on a forked chain. The only maths below is wei -> decimal string and
 * bps -> percent for display.
 *
 * If that distinction seems pedantic: this repository has shipped four separate bugs where
 * a TypeScript copy of on-chain behaviour agreed with itself and disagreed with the chain.
 * A simulator that recomputed the tax would be a fifth, and it would be wrong exactly where
 * a creator most needs it right.
 */

// ---------------------------------------------------------------------------
// wei-safe formatting. Nothing here goes through a float: 1e27 wei does not survive one.
// ---------------------------------------------------------------------------

function big(v: unknown): bigint {
  try {
    const s = String(v ?? "0").trim();
    return s === "" ? 0n : BigInt(s);
  } catch {
    return 0n;
  }
}

/** wei -> grouped decimal string. `maxFrac` is the normal precision; when the whole part
 *  is zero we keep going until four significant digits so dust is still readable. */
function fmtUnits(wei: unknown, decimals: number, maxFrac = 4): string {
  let v = big(wei);
  const neg = v < 0n;
  if (neg) v = -v;
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  let frac = (v % base).toString().padStart(decimals, "0");
  if (whole === 0n) {
    const firstSig = frac.search(/[1-9]/);
    const keep = firstSig < 0 ? maxFrac : Math.min(decimals, firstSig + 4);
    frac = frac.slice(0, Math.max(maxFrac, keep));
  } else {
    frac = frac.slice(0, maxFrac);
  }
  frac = frac.replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? `.${frac}` : ""}`;
}

/** A price, as quote units per whole token. Fixed significant digits and NO trailing-zero
 *  trim, so a before/after pair lines up character for character and a move is visible
 *  rather than inferred from two differently-shaped strings. */
function fmtPriceWad(wad: unknown, decimals: number, sig = 6): string {
  const v = big(wad);
  if (v === 0n) return "0";
  const base = 10n ** BigInt(decimals);
  const whole = v / base;
  if (whole > 0n) return `${whole.toLocaleString("en-US")}.${(v % base).toString().padStart(decimals, "0").slice(0, sig)}`;
  const frac = (v % base).toString().padStart(decimals, "0");
  const firstSig = frac.search(/[1-9]/);
  return `0.${frac.slice(0, Math.min(decimals, (firstSig < 0 ? 0 : firstSig) + sig))}`;
}

const pct = (bps: number | string): string => `${(Number(bps) / 100).toFixed(2)}%`;

function fmtDur(s: number): string {
  if (!Number.isFinite(s) || s < 0) return "-";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.round(s / 60)}m`;
  if (s < 86400) {
    const h = Math.floor(s / 3600);
    const m = Math.round((s % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  const d = Math.floor(s / 86400);
  const h = Math.round((s % 86400) / 3600);
  return h ? `${d}d ${h}h` : `${d}d`;
}

const short = (a: string): string => (a && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || "-");

// ---------------------------------------------------------------------------
// Small form primitives, in the app's existing language (label / input / hint / chip)
// ---------------------------------------------------------------------------

function Row({ label, hint, htmlFor, children, muted }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode; muted?: boolean }) {
  return (
    <div className={clsx("space-y-1", muted && "opacity-55")}>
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
  disabled,
}: {
  id: string;
  value: number | string;
  onChange: (v: string) => void;
  min?: number;
  max?: number;
  step?: number | string;
  suffix?: string;
  disabled?: boolean;
}) {
  return (
    <div className="relative">
      <input
        id={id}
        type="number"
        inputMode="decimal"
        className="input num pr-14"
        value={value}
        min={min}
        max={max}
        // `step` drives the arrow keys and NOTHING else: the form carries noValidate, because
        // native constraint validation refuses to submit on a step mismatch and does it
        // SILENTLY when the offending field is scrolled out of view. A 0.05 size against a
        // 0.1 step, or a 300 bps burn against a 250 step, would leave the run button doing
        // visibly nothing. Bounds are enforced on the server, which is the only place they can
        // be enforced anyway.
        step={step}
        disabled={disabled}
        onChange={(e) => onChange(e.target.value)}
      />
      {suffix && <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-semibold text-mut">{suffix}</span>}
    </div>
  );
}

function Seg<T extends string | number>({
  value,
  onChange,
  options,
  id,
  label,
}: {
  value: T;
  onChange: (v: T) => void;
  options: { v: T; label: string }[];
  id?: string;
  label?: string;
}) {
  return (
    <div id={id} role="radiogroup" aria-label={label} className="flex gap-1 rounded-xl border border-white/[0.08] bg-black/30 p-1">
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

// ---------------------------------------------------------------------------
// The waterfall. The centrepiece: gross in, every cut, what the trader is left with.
// Widths come from the engine's measured `bpsOfGross`, not from the configured rate,
// which is the whole point - a bar drawn from the config would agree with the config
// even when the chain disagreed.
// ---------------------------------------------------------------------------

interface Cut {
  key: string;
  label: string;
  wei: string;
  bps: number;
  color: string;
  note?: string;
}

function Bar({ segments }: { segments: { key: string; bps: number; color: string; label: string }[] }) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.bps), 0) || 1;
  return (
    <div className="flex h-4 w-full overflow-hidden rounded-lg bg-white/[0.06]">
      {segments
        .filter((s) => s.bps > 0)
        .map((s) => (
          <span
            key={s.key}
            title={`${s.label} ${pct(s.bps)}`}
            style={{ width: `${(s.bps / total) * 100}%`, background: s.color }}
            className="h-full transition-[width] duration-500 first:rounded-l-lg last:rounded-r-lg"
          />
        ))}
    </div>
  );
}

function CutRow({ cut, decimals, symbol }: { cut: Cut; decimals: number; symbol: string }) {
  const zero = big(cut.wei) === 0n;
  return (
    <div className={clsx("flex flex-wrap items-baseline gap-x-3 gap-y-0.5 border-t border-white/[0.05] py-1.5", zero && "opacity-60")}>
      <span className="h-2 w-2 shrink-0 self-center rounded-full" style={{ background: cut.color }} />
      <span className="min-w-0 flex-1 text-xs font-medium text-fg">
        {cut.label}
        {cut.note && (
          <>
            {" "}
            <InfoTip text={cut.note} />
          </>
        )}
      </span>
      <span className="num text-xs text-mut">
        {zero ? "" : "-"}
        {fmtUnits(cut.wei, decimals)} {symbol}
      </span>
      <span className="num w-16 shrink-0 text-right text-xs font-semibold text-fg">{pct(cut.bps)}</span>
    </div>
  );
}

function Stage({
  title,
  inLabel,
  inWei,
  outLabel,
  outWei,
  outBps,
  cuts,
  decimals,
  symbol,
  outColor,
  footnote,
}: {
  title: string;
  inLabel: string;
  inWei: string;
  outLabel: string;
  outWei: string;
  outBps: number;
  cuts: Cut[];
  decimals: number;
  symbol: string;
  outColor: string;
  footnote?: React.ReactNode;
}) {
  // Taken = everything that did not survive to the out leg. Derived from the ONE measured
  // share that matters rather than by summing the rows: each row's bps is floored
  // independently, so five floors add up to a couple of bps short of the truth.
  const takenBps = 10000 - outBps;
  return (
    <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
      <div className="mb-2 flex items-baseline justify-between gap-2">
        <span className="label">{title}</span>
        <span className="num text-[11px] text-mut">{takenBps > 0 ? `${pct(takenBps)} taken` : "nothing taken here"}</span>
      </div>

      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-xs text-mut">{inLabel}</span>
        <span className="num text-sm font-semibold text-fg">
          {fmtUnits(inWei, decimals)} <span className="text-mut">{symbol}</span>
        </span>
      </div>

      <div className="my-2">
        <Bar segments={[{ key: "keep", bps: outBps, color: outColor, label: outLabel }, ...cuts]} />
      </div>

      <div>
        {cuts.map((c) => (
          <CutRow key={c.key} cut={c} decimals={decimals} symbol={symbol} />
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-baseline justify-between gap-2 border-t border-white/10 pt-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold" style={{ color: outColor }}>
          <span className="h-2 w-2 rounded-full" style={{ background: outColor }} />
          {outLabel}
        </span>
        <span className="num text-base font-bold" style={{ color: outColor }}>
          {fmtUnits(outWei, decimals)} <span className="text-mut text-xs font-semibold">{symbol}</span>
          <span className="ml-2 text-xs font-semibold text-mut">{pct(outBps)}</span>
        </span>
      </div>

      {footnote && <p className="hint mt-2">{footnote}</p>}
    </div>
  );
}

const C_TRADER = "linear-gradient(90deg, rgb(var(--acc-rgb)), rgb(var(--acc2-rgb)))";
const C_HOLDERS = "#22d3ee";
const C_CREATOR = "#7c8cff";
const C_MARKETING = "#ff5db1";
const C_PLATFORM = "#ffb020";
const C_BURN = "#ff5f6d";
const C_SKIM = "#14f195";

// ---------------------------------------------------------------------------
// The anti-snipe decay, sampled by execution.
//
// Each point is `currentTaxBps()` read off the live token at that timestamp during the
// same run. The sample is taken by a sell from an account holding nothing: it reverts,
// the engine asserts it moved nothing, and the rate it read on the way in is recorded.
// So this is a shape the contract drew, not a curve fitted to the config.
// ---------------------------------------------------------------------------

interface Pt {
  atSec: number;
  applied: number;
  time: number;
  vol: number;
  known: boolean;
  binding: string;
  isTrade: boolean;
}

function DecayChart({ pts, baseBps, symbolTip }: { pts: Pt[]; baseBps: number; symbolTip: string }) {
  const W = 660;
  const H = 168;
  const PADL = 40;
  const PADR = 12;
  const PADT = 14;
  const PADB = 26;
  if (pts.length < 2) return null;
  const maxT = Math.max(...pts.map((p) => p.atSec), 1);
  const maxY = Math.max(baseBps, ...pts.flatMap((p) => [p.applied, p.known ? p.time : 0, p.known ? p.vol : 0])) * 1.12 || 100;
  const x = (t: number) => PADL + (t / maxT) * (W - PADL - PADR);
  const y = (b: number) => PADT + (1 - b / maxY) * (H - PADT - PADB);
  const line = (get: (p: Pt) => number) => pts.map((p) => `${x(p.atSec).toFixed(1)},${y(get(p)).toFixed(1)}`).join(" ");
  const known = pts.every((p) => p.known);
  const trade = pts.find((p) => p.isTrade);
  const area = `${x(pts[0].atSec).toFixed(1)},${y(0).toFixed(1)} ${line((p) => p.applied)} ${x(pts[pts.length - 1].atSec).toFixed(1)},${y(0).toFixed(1)}`;

  return (
    <div className="overflow-x-auto">
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full min-w-[420px]" role="img" aria-label={`Tax rate over time. ${symbolTip}`}>
        <defs>
          <linearGradient id="simfill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgb(var(--acc-rgb))" stopOpacity="0.30" />
            <stop offset="100%" stopColor="rgb(var(--acc-rgb))" stopOpacity="0" />
          </linearGradient>
        </defs>
        {/* base-rate floor */}
        <line x1={PADL} y1={y(baseBps)} x2={W - PADR} y2={y(baseBps)} stroke="#828b9e" strokeWidth="1" strokeDasharray="2 3" opacity="0.7" />
        <text x={PADL - 6} y={y(baseBps) + 3} textAnchor="end" fontSize="9" fill="#828b9e" className="num">
          {pct(baseBps)}
        </text>
        <text x={PADL - 6} y={y(maxY / 1.12) + 3} textAnchor="end" fontSize="9" fill="#828b9e" className="num">
          {pct(maxY / 1.12)}
        </text>
        {/* baseline */}
        <line x1={PADL} y1={y(0)} x2={W - PADR} y2={y(0)} stroke="#1c2130" strokeWidth="1" />

        <polygon points={area} fill="url(#simfill)" />
        {known && (
          <>
            <polyline points={line((p) => p.vol)} fill="none" stroke="#ff5db1" strokeWidth="1.25" strokeDasharray="4 3" opacity="0.85" />
            <polyline points={line((p) => p.time)} fill="none" stroke="#ffb020" strokeWidth="1.25" strokeDasharray="4 3" opacity="0.85" />
          </>
        )}
        <polyline points={line((p) => p.applied)} fill="none" stroke="rgb(var(--acc-rgb))" strokeWidth="2.25" strokeLinejoin="round" />

        {pts.map((p) => (
          <circle key={p.atSec} cx={x(p.atSec)} cy={y(p.applied)} r={p.isTrade ? 4.5 : 2.4} fill={p.isTrade ? "rgb(var(--acc2-rgb))" : "rgb(var(--acc-rgb))"} stroke="#06060a" strokeWidth={p.isTrade ? 2 : 0}>
            <title>{`${fmtDur(p.atSec)}: ${pct(p.applied)} applied${p.known ? ` (time ${pct(p.time)}, volume ${pct(p.vol)})` : ""}`}</title>
          </circle>
        ))}
        {trade && (
          <>
            <line x1={x(trade.atSec)} y1={y(trade.applied)} x2={x(trade.atSec)} y2={y(0)} stroke="rgb(var(--acc2-rgb))" strokeWidth="1" strokeDasharray="2 2" opacity="0.6" />
            <text x={x(trade.atSec)} y={PADT - 3} textAnchor="middle" fontSize="9" fill="rgb(var(--acc2-rgb))" fontWeight="700">
              your trade
            </text>
          </>
        )}
        <text x={PADL} y={H - 8} fontSize="9" fill="#828b9e" className="num">
          launch
        </text>
        <text x={W - PADR} y={H - 8} textAnchor="end" fontSize="9" fill="#828b9e" className="num">
          +{fmtDur(maxT)}
        </text>
      </svg>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Types the API hands back (server module is import-type only - it is server-only)
// ---------------------------------------------------------------------------

type Status = {
  available: boolean;
  reason?: string;
  forkHost: string;
  anvilPort: number;
  forkAlive: boolean;
  forkBlock?: string;
  contractsDir: string;
  limits: typeof Limits;
  defaults: SimInput;
  busy: number;
};

const ROLE_COPY: Record<PlanStep["role"], string> = {
  prime: "priming buy: trader 0 buys first so there's something to sell. Real, taxed, moves the price.",
  trade: "the trade you asked about",
  probe: "rate probe: a sell from an empty account. It reverts, recording the rate read on the way in.",
  "close-buy": "closing round trip (buy)",
  "close-sell": "closing round trip (sell), routed by PancakeSwap itself, after every window has expired.",
};

// ---------------------------------------------------------------------------

export function SimDashboard() {
  const [status, setStatus] = useState<Status | null>(null);
  const [statusErr, setStatusErr] = useState("");
  const [cfg, setCfg] = useState<SimInput | null>(null);
  const [run, setRun] = useState<SimRun | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    let live = true;
    fetch(withBase("/api/simulate"))
      .then((r) => r.json())
      .then((s) => {
        if (!live) return;
        if (s?.error) throw new Error(s.error);
        setStatus(s);
        setCfg(s.defaults);
      })
      .catch((e) => live && setStatusErr(String(e?.message ?? e)));
    return () => {
      live = false;
      abort.current?.abort();
    };
  }, []);

  const set = useCallback(<K extends keyof SimInput>(k: K, v: SimInput[K]) => setCfg((c) => (c ? { ...c, [k]: v } : c)), []);
  const setTrade = useCallback(
    <K extends keyof SimInput["trade"]>(k: K, v: SimInput["trade"][K]) => setCfg((c) => (c ? { ...c, trade: { ...c.trade, [k]: v } } : c)),
    [],
  );

  const go = useCallback(async () => {
    if (!cfg) return;
    abort.current?.abort();
    const ctl = new AbortController();
    abort.current = ctl;
    setBusy(true);
    setErr("");
    try {
      const r = await fetch(withBase("/api/simulate"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(cfg),
        signal: ctl.signal,
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j?.error ?? `simulation failed (${r.status})`);
      setRun(j);
      // Adopt what the server actually ran. It clamps out-of-range input rather than
      // rejecting it, and a form still showing a number that was not the number executed
      // would be the page contradicting its own premise.
      if (j?.input) setCfg(j.input);
    } catch (e: any) {
      if (e?.name !== "AbortError") setErr(String(e?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, [cfg]);

  // The anti-snipe pair rule lives in the launcher (_validate: an elevated tax and its
  // decay window are set together or not at all). Rather than silently repairing input,
  // the form mirrors the shape of the control and lets the CONTRACT be the authority -
  // if a config slips through, its revert is what gets shown.
  const antiSnipeOn = !!cfg && cfg.launchTaxBps > cfg.taxBps && cfg.launchTaxDurationSec > 0;

  if (statusErr) {
    return (
      <div className="glass border-danger/30 p-5">
        <h2 className="font-display text-sm font-bold text-danger">The simulator could not be reached</h2>
        <p className="hint mt-1">{statusErr}</p>
      </div>
    );
  }
  if (!status || !cfg) {
    return (
      <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
        <Skeleton className="h-[36rem]" />
        <Skeleton className="h-[36rem]" />
      </div>
    );
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
      {/* ------------------------------------------------------------------ */}
      {/* CONFIG                                                              */}
      {/* ------------------------------------------------------------------ */}
      <form
        noValidate
        className="glass space-y-5 self-start p-4"
        onSubmit={(e) => {
          e.preventDefault();
          go();
        }}
      >
        <section className="space-y-3">
          <h2 className="font-display text-sm font-bold">The launch</h2>
          <Row label="Opening liquidity" htmlFor="s-seed" hint={`Both legs of the pair. The whole ${"1B"} supply goes in against this.`}>
            <Num id="s-seed" value={cfg.seedQuote} onChange={(v) => set("seedQuote", v)} min={status.limits.seedQuote.min} max={status.limits.seedQuote.max} step="0.1" suffix="WBNB" />
          </Row>
          <Row label="Category" htmlFor="s-cat" hint="MEME caps the creator tax at 2%, UTILITY at 6%.">
            <Seg
              id="s-cat"
              label="Category"
              value={cfg.category}
              onChange={(v) => set("category", v)}
              options={[
                { v: 0, label: "Meme" },
                { v: 1, label: "Utility" },
              ]}
            />
          </Row>
          <div className="grid grid-cols-2 gap-3">
            <Row label="Creator tax" htmlFor="s-tax">
              <Num id="s-tax" value={cfg.taxBps} onChange={(v) => set("taxBps", Number(v))} min={0} max={10000} step={25} suffix="bps" />
            </Row>
            <Row label="Platform fee" htmlFor="s-plat">
              <Num id="s-plat" value={cfg.platformFeeBps} onChange={(v) => set("platformFeeBps", Number(v))} min={0} max={200} step={25} suffix="bps" />
            </Row>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="font-display text-sm font-bold">Anti-snipe</h2>
          <div className="grid grid-cols-2 gap-3">
            <Row label="Launch tax" htmlFor="s-ltax">
              <Num id="s-ltax" value={cfg.launchTaxBps} onChange={(v) => set("launchTaxBps", Number(v))} min={0} max={3000} step={100} suffix="bps" />
            </Row>
            <Row label="Decays over" htmlFor="s-ldur">
              <Num id="s-ldur" value={cfg.launchTaxDurationSec} onChange={(v) => set("launchTaxDurationSec", Number(v))} min={0} max={status.limits.launchTaxDurationSec.max} step={300} suffix="sec" />
            </Row>
          </div>
          <p className="hint">
            {antiSnipeOn
              ? `${pct(cfg.launchTaxBps)} decays to ${pct(cfg.taxBps)} over ${fmtDur(cfg.launchTaxDurationSec)}, or sooner if enough volume trades.`
              : "Off. Set a launch tax above the creator tax AND a decay window; the launcher rejects one without the other."}
          </p>
          <div className="grid grid-cols-2 gap-3">
            <Row label="Max buy" htmlFor="s-mbb" hint="bps of supply, per transaction">
              <Num id="s-mbb" value={cfg.maxBuyBps} onChange={(v) => set("maxBuyBps", Number(v))} min={0} max={10000} step={10} suffix="bps" />
            </Row>
            <Row label="Max-buy window" htmlFor="s-mbw" hint="0 turns the cap off">
              <Num id="s-mbw" value={cfg.maxBuyWindowSec} onChange={(v) => set("maxBuyWindowSec", Number(v))} min={0} max={status.limits.maxBuyWindowSec.max} step={300} suffix="sec" />
            </Row>
          </div>
          <Row label="Max sell" htmlFor="s-msell" muted hint="No max-sell here: buys are capped, sells are not, at any size.">
            <div className="relative">
              <input id="s-msell" disabled value="not implemented on-chain" className="input line-through opacity-50" readOnly />
              <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-semibold text-mut">n/a</span>
            </div>
          </Row>
        </section>

        <section className="space-y-3">
          <h2 className="font-display text-sm font-bold">Where the tax goes</h2>
          <div className="grid grid-cols-2 gap-3">
            <Row label="Burn" htmlFor="s-burn" hint="share of the levy sent to dEaD">
              <Num id="s-burn" value={cfg.burnBps} onChange={(v) => set("burnBps", Number(v))} min={0} max={5000} step={250} suffix="bps" />
            </Row>
            <Row label="Quote skim" htmlFor="s-skim" hint="buy-side cut, in quote">
              <Num id="s-skim" value={cfg.quoteSkimBps} onChange={(v) => set("quoteSkimBps", Number(v))} min={0} max={500} step={25} suffix="bps" />
            </Row>
            <Row label="Holders" htmlFor="s-hold">
              <Num id="s-hold" value={cfg.holdersBps} onChange={(v) => set("holdersBps", Number(v))} min={0} max={10000} step={250} suffix="bps" />
            </Row>
            <Row label="Marketing" htmlFor="s-mkt">
              <Num id="s-mkt" value={cfg.marketingBps} onChange={(v) => set("marketingBps", Number(v))} min={0} max={10000} step={250} suffix="bps" />
            </Row>
          </div>
        </section>

        <section className="space-y-3">
          <h2 className="font-display text-sm font-bold">LP</h2>
          <Seg
            label="LP disposition"
            value={cfg.lpMode}
            onChange={(v) => set("lpMode", v)}
            options={[
              { v: 0, label: "Lock" },
              { v: 1, label: "Burn" },
            ]}
          />
          {cfg.lpMode === 0 ? (
            <Row label="Lock for" htmlFor="s-lock" hint="floored to the locker's 90-day minimum">
              <Num id="s-lock" value={cfg.lockDurationDays} onChange={(v) => set("lockDurationDays", Number(v))} min={90} max={3650} step={30} suffix="days" />
            </Row>
          ) : (
            <p className="hint">LP goes to 0x…dEaD. Nobody can pull it, including us.</p>
          )}
        </section>

        <section className="space-y-3 border-t border-white/[0.07] pt-4">
          <h2 className="font-display text-sm font-bold">The trade to model</h2>
          <Seg
            label="Trade side"
            value={cfg.trade.side}
            onChange={(v) => setTrade("side", v)}
            options={[
              { v: "buy", label: "Buy" },
              { v: "sell", label: "Sell" },
            ]}
          />
          <Row label="Route" hint={cfg.trade.route === "platform" ? "Our V2DividendRouter. The only path that can take the quote skim." : "Straight to PancakeSwap. No skim is possible."}>
            <Seg
              label="Route"
              value={cfg.trade.route}
              onChange={(v) => setTrade("route", v)}
              options={[
                { v: "venue", label: "PancakeSwap" },
                { v: "platform", label: "Our router" },
              ]}
            />
          </Row>
          {cfg.trade.side === "buy" ? (
            <Row label="Size" htmlFor="s-size" hint="quote sent in">
              <Num id="s-size" value={cfg.trade.size} onChange={(v) => setTrade("size", v)} min={status.limits.tradeSize.min} max={status.limits.tradeSize.max} step="0.1" suffix="WBNB" />
            </Row>
          ) : (
            <div className="grid grid-cols-2 gap-3">
              <Row label="Priming buy" htmlFor="s-size" hint="how they got the bag">
                <Num id="s-size" value={cfg.trade.size} onChange={(v) => setTrade("size", v)} min={status.limits.tradeSize.min} max={status.limits.tradeSize.max} step="0.1" suffix="WBNB" />
              </Row>
              <Row label="Sells" htmlFor="s-pct" hint="of their balance">
                <Num id="s-pct" value={cfg.trade.sellPct} onChange={(v) => setTrade("sellPct", Number(v))} min={1} max={100} step={5} suffix="%" />
              </Row>
            </div>
          )}
          <Row label="Happens at" htmlFor="s-at" hint={cfg.trade.atSec === 0 ? "at launch, in the opening block" : `${fmtDur(cfg.trade.atSec)} after launch`}>
            <Num id="s-at" value={cfg.trade.atSec} onChange={(v) => setTrade("atSec", Number(v))} min={0} max={status.limits.atSec.max} step={60} suffix="sec" />
          </Row>
        </section>

        <button type="submit" disabled={busy || !status.available} className="btn-primary w-full">
          {busy ? (
            <>
              <Refresh size={14} /> Executing…
            </>
          ) : (
            <>
              <Bolt size={14} /> Run it on a fork
            </>
          )}
        </button>
        {!status.available && <p className="hint text-warn">{status.reason}</p>}
        {busy && <p className="hint">One run at a time. A cold start boots the fork first, about ten seconds.</p>}
      </form>

      {/* ------------------------------------------------------------------ */}
      {/* RESULT                                                              */}
      {/* ------------------------------------------------------------------ */}
      <div className="min-w-0 space-y-4">
        {err && (
          <div className="glass border-danger/40 p-4">
            <div className="flex items-start gap-2">
              <Close size={14} className="mt-0.5 shrink-0 text-danger" />
              <div>
                <p className="text-sm font-semibold text-danger">The run did not produce a report</p>
                <p className="hint mt-1">{err}</p>
              </div>
            </div>
          </div>
        )}

        {!run && !err && <Idle available={status.available} forkHost={status.forkHost} forkAlive={status.forkAlive} forkBlock={status.forkBlock} />}

        {run && <Result run={run} />}
      </div>
    </div>
  );
}

function Idle({ available, forkHost, forkAlive, forkBlock }: { available: boolean; forkHost: string; forkAlive: boolean; forkBlock?: string }) {
  return (
    <div className="glass p-5">
      <h2 className="font-display text-base font-bold">Nothing is shown until something is executed</h2>
      <p className="hint mt-2 max-w-prose">
        Press run: a forge script launches a token on the real PancakeSwap factory, trades the real router, and reports the balance deltas.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <span className="chip-mut">fork: {forkHost}</span>
        <span className={forkAlive ? "chip-ok" : "chip-mut"}>{forkAlive ? `fork warm at block ${forkBlock}` : "fork cold, first run boots it"}</span>
        {!available && <span className="chip-bad">engine unavailable here</span>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Result({ run }: { run: SimRun }) {
  const { report, meta, input } = run;
  const dec = report.venue.quoteDecimals;
  const sym = report.venue.quoteSymbol;
  const TOK = "SIM";

  const idx = useMemo(() => {
    const by = (role: PlanStep["role"]) => meta.plan.filter((p) => p.role === role);
    return {
      trade: by("trade")[0],
      prime: by("prime")[0],
      probes: by("probe"),
      closeSell: by("close-sell")[0],
    };
  }, [meta.plan]);

  const t: SimTradeRec | undefined = idx.trade ? report.trades[idx.trade.index] : undefined;
  const prime = idx.prime ? report.trades[idx.prime.index] : undefined;
  const closeSell = idx.closeSell ? report.trades[idx.closeSell.index] : undefined;

  const pts: Pt[] = useMemo(() => {
    const all = [...idx.probes, ...(idx.trade ? [idx.trade] : [])]
      .map((p) => ({ p, r: report.trades[p.index] }))
      .filter((x) => !!x.r)
      .map(({ p, r }) => ({
        atSec: p.atSec,
        applied: r.appliedTaxBps,
        time: r.timeAxisBps,
        vol: r.volumeAxisBps,
        known: r.axesKnown,
        binding: r.bindingAxis,
        isTrade: p.role === "trade",
      }));
    return all.sort((a, b) => a.atSec - b.atSec);
  }, [idx, report.trades]);

  const failed = report.assertions.filter((a) => !a.passed);
  // A flat line AT THE BASE RATE is not a chart worth drawing. A flat line ABOVE it is the
  // most important thing on the page (the volume axis pinning the premium at its ceiling
  // because nothing has been bought), so only the first case is suppressed.
  const noPremium = pts.length > 0 && pts.every((p) => p.applied === (t?.configuredBaseTaxBps ?? -1));

  return (
    <>
      <Provenance run={run} />

      {!report.ok && (
        <div className="glass border-danger/40 p-4">
          <p className="text-sm font-semibold text-danger">
            {failed.length} of {report.assertions.length} on-chain assertions FAILED
          </p>
          <p className="hint mt-1">
            Every number below still came from this run. Read what failed first: a failed assertion means don’t take the rest at face value.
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

      {t && !t.ok && <Rejected t={t} prime={prime} dec={dec} sym={sym} />}
      {t && t.ok && <Waterfall t={t} dec={dec} sym={sym} tok={TOK} route={input.trade.route} venueFeeBps={report.venue.swapFeeBps} config={report.config} />}
      {t && <RatePanel t={t} atSec={idx.trade?.atSec ?? 0} />}
      {t && t.ok && <PricePanel t={t} dec={dec} sym={sym} tok={TOK} />}

      <div className="glass p-4">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="font-display text-sm font-bold">How the launch tax decays</h3>
          <div className="flex flex-wrap gap-2">
            <Legend color="rgb(var(--acc-rgb))" label="applied" />
            <Legend color="#ffb020" label="time axis" dashed />
            <Legend color="#ff5db1" label="volume axis" dashed />
            <Legend color="#828b9e" label="base rate" dashed />
          </div>
        </div>
        {pts.length > 1 && !noPremium ? (
          <>
            <DecayChart pts={pts} baseBps={t?.configuredBaseTaxBps ?? 0} symbolTip="Sampled by executing a probe at each point." />
            <p className="hint mt-2">
              Each dot is <code className="text-fg">currentTaxBps()</code> read off the token during this run. The applied rate is the{" "}
              <b className="text-fg">higher</b> of the two axes, so the premium only ends when both have.
            </p>
            {(() => {
              const last = pts[pts.length - 1];
              if (!last?.known) return null;
              const stuck = last.applied > (t?.configuredBaseTaxBps ?? 0) && last.vol >= last.time;
              return (
                <p className="hint mt-1.5 text-warn">
                  {stuck ? (
                    <>
                      The clock reaches {pct(last.time)} but the rate does not: the volume axis is still at {pct(last.applied)}, and it only moves when tokens
                      are bought. <b className="text-fg">Waiting does not finish this decay. Trading does.</b>
                    </>
                  ) : (
                    <>The probes do not trade, so the volume axis is frozen where your trade left it.</>
                  )}
                </p>
              );
            })()}
          </>
        ) : (
          <p className="hint">
            Nothing to draw: the rate was <b className="num text-fg">{pct(t?.appliedTaxBps ?? 0)}</b> at all {pts.length} points sampled this run, the base rate.
            No premium on this token.
          </p>
        )}
      </div>

      <Lifecycle report={report} dec={dec} sym={sym} tok={TOK} closeSell={closeSell} prime={prime} />
      <Scenario run={run} />
      <Honesty run={run} />
    </>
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

function Provenance({ run }: { run: SimRun }) {
  const { report, meta } = run;
  const passed = report.assertions.filter((a) => a.passed).length;
  return (
    <div className="glass flex flex-wrap items-center gap-2 p-3">
      <span className={report.ok ? "chip-ok" : "chip-bad"}>
        {report.ok ? <Check size={11} /> : <Close size={11} />}
        {passed}/{report.assertions.length} assertions
      </span>
      <span className="chip-mut">chain {report.chainId}</span>
      <span className="chip-mut">block {report.blockNumber}</span>
      <span className="chip-mut">venue fee {pct(report.venue.swapFeeBps)}</span>
      <span className="chip-mut">quote {report.venue.quoteSymbol}</span>
      <span className={meta.cached ? "chip-warn" : "chip-ok"}>
        {meta.cached ? `re-used from a run ${fmtDur(Math.round((Date.now() - meta.ranAt) / 1000))} ago` : `executed in ${(meta.durationMs / 1000).toFixed(1)}s`}
      </span>
      <span className="hint ml-auto">
        {meta.scriptPath} · fork of {meta.forkHost}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Rejected({ t, prime, dec, sym }: { t: SimTradeRec; prime?: SimTradeRec; dec: number; sym: string }) {
  // A sell whose PRIMING buy was itself rejected leaves the seller holding nothing, so the
  // sell reverts on a zero amount and the revert string names the wrong culprit. Say which
  // leg actually failed, or the creator debugs the symptom instead of the cause.
  const primeFailed = !!prime && !prime.ok;
  return (
    <div className="glass border-warn/40 p-4">
      <div className="flex items-start gap-2">
        <Info size={16} className="mt-0.5 shrink-0 text-warn" />
        <div className="min-w-0">
          <h3 className="font-display text-sm font-bold text-warn">The chain rejected this trade</h3>
          <p className="hint mt-1">A result, not an error: the trade reverted, reserves unchanged.</p>
          {primeFailed && (
            <p className="hint mt-2 text-warn">
              Read the priming buy first: the {fmtUnits(prime!.quote.inWei, dec)} {sym} buy meant to give the seller a bag was itself rejected, so the sell
              reverted on a zero amount. The cause is: <span className="num">{prime!.failure}</span>
            </p>
          )}
          <p className="num mt-2 break-words rounded-lg border border-white/[0.06] bg-black/30 p-2 text-[11px] text-fg">{t.failure}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <span className="chip-mut">rate that would have applied {pct(t.appliedTaxBps)}</span>
            {t.maxBuyCapLive && <span className="chip-warn">max-buy cap live</span>}
            <span className="chip-mut">gas burned {t.gas.toLocaleString("en-US")}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

function Waterfall({
  t,
  dec,
  sym,
  tok,
  route,
  venueFeeBps,
  config,
}: {
  t: SimTradeRec;
  dec: number;
  sym: string;
  tok: string;
  route: "venue" | "platform";
  venueFeeBps: number;
  config: Record<string, string | number>;
}) {
  const d = t.destinations;
  const TOKEN_DEC = 18;
  const vaultWired = Number(config.holdersBps ?? 0) > 0 || Number(config.marketingBps ?? 0) > 0;
  const vaultNote = vaultWired
    ? "The creator levy accrues to the RewardsVault first, and only splits into creator / marketing / holders later, at distribute(), so this line can read zero on the leg itself."
    : undefined;

  const cuts: Cut[] = [
    { key: "holders", label: "Rewards vault (the creator levy)", wei: d.holdersVault.wei, bps: d.holdersVault.bpsOfGross, color: C_HOLDERS, note: vaultNote },
    { key: "creator", label: "Creator, directly", wei: d.creator.wei, bps: d.creator.bpsOfGross, color: C_CREATOR, note: vaultNote },
    { key: "marketing", label: "Marketing wallet", wei: d.marketing.wei, bps: d.marketing.bpsOfGross, color: C_MARKETING, note: vaultNote },
    {
      key: "platform",
      label: "Platform fee",
      wei: d.platform.wei,
      bps: d.platform.bpsOfGross,
      color: C_PLATFORM,
      note: "While the anti-snipe premium is live, the platform takes 100% OF THAT PREMIUM, so this can exceed the configured platform fee. Once it decays, the rate is exactly as configured for the rest of the token's life.",
    },
    { key: "burn", label: "Burned to 0x…dEaD", wei: d.burn.wei, bps: d.burn.bpsOfGross, color: C_BURN },
  ].filter((c) => big(c.wei) > 0n || c.key === "holders" || c.key === "creator");

  // The share that never reached the trader (buy) or the pair (sell). One measured number,
  // not a sum of independently floored rows.
  const takenBps = 10000 - (t.isBuy ? d.trader.bpsOfGross : d.pair.bpsOfGross);

  const skimNote =
    route === "platform"
      ? "Taken by our V2DividendRouter off the incoming quote, BEFORE the swap, and handed to the holders vault. Buys only, and only through our router: the same buyer going straight to PancakeSwap pays no skim, and holders get nothing."
      : "Zero, and inherently so: a raw pair swap has nothing in the path but the pair, so nothing can cut the quote. Only a buy routed through our own router can be skimmed.";

  // ── the quote that left but landed nowhere we measured ──────────────────────────────
  // in - skim - reachedThePair, three measured wei. When it is non-zero the money is real
  // and it went somewhere neither line above accounts for, so it gets its own row instead
  // of quietly making the arithmetic on screen not add up. It is non-zero in exactly one
  // situation and the contracts document it: with no eligible share base yet (the first buy
  // into a launch), RewardsVault._accrue passes the round straight to the creator rather
  // than stranding it, so the vault's NET balance never moves and the skim never reaches a
  // holder. A creator who set a 3% skim for their holders should see that.
  const inW = big(t.quote.inWei);
  const toPairW = big(t.quote.receivedByPairWei);
  const elsewhereW = inW - big(t.quote.skimToHoldersWei) - toPairW;
  const bpsOfIn = (w: bigint) => (inW > 0n ? Number((w * 10000n) / inW) : 0);
  const quoteCuts: Cut[] = [
    { key: "skim", label: "Quote skim to holders", wei: t.quote.skimToHoldersWei, bps: t.quote.skimBpsOfIn, color: C_SKIM, note: skimNote },
  ];
  if (elsewhereW > 0n) {
    quoteCuts.push({
      key: "elsewhere",
      label: "Skimmed, but not to holders",
      wei: elsewhereW.toString(),
      bps: bpsOfIn(elsewhereW),
      color: C_PLATFORM,
      note:
        "Measured, not inferred: this much left you, never reached the pair, and the vault's net quote balance didn't move, the contracts' no-eligible-holders path. With too small a share base, RewardsVault._accrue hands the round to the creator instead of stranding it: the first buy into a launch, before anybody holds the token. Set a skim for holders, and this is the buy where they get none.",
    });
  }

  return (
    <div className="glass p-4">
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 className="font-display text-sm font-bold">Where the money goes</h3>
          <p className="hint mt-0.5">Balance deltas across the call: what landed, not what was configured.</p>
        </div>
        <div className="text-right">
          <div className="num font-display text-3xl font-extrabold leading-none text-fg">{pct(takenBps)}</div>
          <div className="label mt-1">taken from the {t.isBuy ? "pool's output" : "tokens you send"}</div>
        </div>
      </div>

      {t.isBuy ? (
        <div className="space-y-2">
          <Stage
            title="1 · the quote you send"
            inLabel="You send"
            inWei={t.quote.inWei}
            cuts={quoteCuts}
            outLabel="Reaches the pair"
            outWei={t.quote.receivedByPairWei}
            outBps={bpsOfIn(toPairW)}
            decimals={dec}
            symbol={sym}
            outColor="#eef1f7"
            footnote={
              <>
                PancakeSwap&apos;s own {pct(venueFeeBps)} swap fee is not a row here: it never leaves the pool, so it lands in the execution price, not as
                a transfer.
              </>
            }
          />
          <Stage
            title="2 · the tokens the pool pays out"
            inLabel="The pool pays out"
            inWei={t.grossTokenWei}
            cuts={cuts}
            outLabel="You receive"
            outWei={t.destinations.trader.wei}
            outBps={t.destinations.trader.bpsOfGross}
            decimals={TOKEN_DEC}
            symbol={tok}
            outColor="rgb(var(--acc2-rgb))"
            footnote={<>These destinations sum to the gross, asserted on-chain as <code className="text-fg">leg_destinations_sum_to_gross</code>.</>}
          />
        </div>
      ) : (
        <div className="space-y-2">
          <Stage
            title="1 · the tokens you send"
            inLabel="You send"
            inWei={t.grossTokenWei}
            cuts={cuts}
            outLabel="Reaches the pair"
            outWei={t.destinations.pair.wei}
            outBps={t.destinations.pair.bpsOfGross}
            decimals={TOKEN_DEC}
            symbol={tok}
            outColor="#eef1f7"
            footnote={
              <>
                This leg went through PancakeSwap&apos;s own router and the levy still landed: the pair priced the <b className="text-fg">net</b>.
              </>
            }
          />
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <span className="label">2 · the quote the pool pays out</span>
              <span className="num text-[11px] text-mut">venue fee {pct(venueFeeBps)}, inside the price</span>
            </div>
            <div className="flex flex-wrap items-baseline justify-between gap-2 border-t border-white/10 pt-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-acc2">
                <span className="h-2 w-2 rounded-full bg-acc2" />
                You receive
              </span>
              <span className="num text-base font-bold text-acc2">
                {fmtUnits(t.quote.outToTraderWei, dec)} <span className="text-xs font-semibold text-mut">{sym}</span>
              </span>
            </div>
            {big(t.quote.skimToHoldersWei) === 0n && <p className="hint mt-2">No skim on this side: the router&apos;s dividend cut is buy-side only.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------

function RatePanel({ t, atSec }: { t: SimTradeRec; atSec: number }) {
  const premium = t.appliedTaxBps > t.configuredBaseTaxBps;
  const binding = t.bindingAxis;
  const axis =
    !t.axesKnown
      ? { chip: "chip-warn", text: "the engine could not recover the two axes for this run, so it says so rather than guessing" }
      : binding === "time"
        ? { chip: "chip-warn", text: "the clock is holding the rate up. Enough volume has already traded that the sales schedule would allow a lower rate." }
        : binding === "volume"
          ? { chip: "chip-warn", text: "volume is holding the rate up. The timer would allow a lower rate; not enough supply has been bought yet." }
          : binding === "both"
            ? { chip: "chip-warn", text: "both schedules agree at this instant." }
            : { chip: "chip-ok", text: "the premium has fully decayed. This is the steady-state rate." };

  return (
    <div className="glass p-4">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="font-display text-sm font-bold">The rate that was actually applied</h3>
          <p className="hint mt-0.5">
            Read from <code className="text-fg">currentTaxBps()</code> just before the trade, when the token&apos;s own transfer hook reads it.
          </p>
        </div>
        <div className="text-right">
          <div className="num font-display text-2xl font-extrabold leading-none">{pct(t.appliedTaxBps)}</div>
          <div className="label mt-1">{atSec === 0 ? "applied, at launch" : `applied, ${fmtDur(atSec)} in`}</div>
        </div>
      </div>

      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Configured base" value={pct(t.configuredBaseTaxBps)} sub={premium ? "not what this trade paid" : "in force"} />
        <Tile label="Platform fee" value={pct(t.platformFeeBps)} sub="configured" />
        <Tile label="Total levy" value={pct(t.totalLevyBps)} sub="creator + platform" />
        <Tile label="Token quotes the split as" value={`${t.quotedTreasuryBps}/${t.quotedPlatformBps}/${t.quotedBurnBps}`} sub="treasury / platform / burn bps, from taxSplitBps()" />
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <span className={axis.chip}>binding axis: {t.axesKnown ? binding : "unknown"}</span>
        {t.axesKnown && (
          <>
            <span className="chip-mut">time axis {pct(t.timeAxisBps)}</span>
            <span className="chip-mut">volume axis {pct(t.volumeAxisBps)}</span>
          </>
        )}
        {t.maxBuyCapLive && <span className="chip-warn">max-buy cap live (buys only)</span>}
        <span className="chip-mut">gas {t.gas.toLocaleString("en-US")}</span>
      </div>
      <p className="hint mt-2">{axis.text}</p>
    </div>
  );
}

function Tile({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div className="tile">
      <div className="label">{label}</div>
      <div className="num mt-0.5 text-sm font-semibold text-fg">{value}</div>
      {sub && <div className="hint mt-0.5">{sub}</div>}
    </div>
  );
}

function PricePanel({ t, dec, sym, tok }: { t: SimTradeRec; dec: number; sym: string; tok: string }) {
  const p = t.pool;
  const impact = Number(p.priceImpactBps);
  return (
    <div className="glass p-4">
      <h3 className="font-display text-sm font-bold">Price and reserves</h3>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Price impact" value={`${impact} bps`} sub="execution vs the mid before, venue fee included" />
        <Tile label="Mid price move" value={`${Number(p.midPriceMoveBps)} bps`} sub="the pure reserve effect" />
        <Tile
          label="Mid price"
          value={
            <span className="block">
              {fmtPriceWad(p.spotBeforeWad, dec)}
              <br />
              {fmtPriceWad(p.spotAfterWad, dec)}
            </span>
          }
          sub={`before, then after. ${sym} per ${tok}`}
        />
        <Tile
          label="Your all-in price"
          value={fmtPriceWad(p.traderAllInPriceWad, dec)}
          sub="what you spent divided by what you got, levy and skim included"
        />
      </div>
      <div className="mt-2 grid gap-2 sm:grid-cols-2">
        <Tile
          label={`${tok} reserve`}
          value={`${fmtUnits(p.reserveTokenBeforeWei, 18, 0)} → ${fmtUnits(p.reserveTokenAfterWei, 18, 0)}`}
          sub="pair reserves either side of the call"
        />
        <Tile label={`${sym} reserve`} value={`${fmtUnits(p.reserveQuoteBeforeWei, dec)} → ${fmtUnits(p.reserveQuoteAfterWei, dec)}`} sub="pair reserves either side of the call" />
      </div>
      <p className="hint mt-2">
        Mid price to all-in is the whole cost of the trade: venue fee, your size, the levy, and the skim if you routed through us.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------

function Lifecycle({
  report,
  dec,
  sym,
  tok,
  t,
  closeSell,
  prime,
}: {
  report: SimRun["report"];
  dec: number;
  sym: string;
  tok: string;
  t?: SimTradeRec;
  closeSell?: SimTradeRec;
  prime?: SimTradeRec;
}) {
  const L = report.launch as any;
  const locked = String(L.lpHeldBy ?? "").toLowerCase() !== "0x000000000000000000000000000000000000dead";
  return (
    <div className="glass p-4">
      <h3 className="font-display text-sm font-bold">The launch itself</h3>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        <Tile label="Launch gas" value={Number(L.gas ?? 0).toLocaleString("en-US")} sub="token deploy, pair, both legs, LP, vault" />
        <Tile
          label="LP"
          value={
            <span className="inline-flex items-center gap-1.5">
              {locked ? <Lock size={12} /> : <Flame size={12} />}
              {locked ? "locked" : "burned"}
            </span>
          }
          sub={locked ? `held by ${short(String(L.lpHeldBy))}` : "sent to 0x…dEaD"}
        />
        <Tile label="Opening price" value={fmtPriceWad(L.openingPriceQuotePerTokenWad, dec)} sub={`${sym} per ${tok}`} />
        <Tile label="Pair" value={short(String(L.pair ?? ""))} sub={`token ${short(String(L.token ?? ""))}`} />
      </div>

      {closeSell?.ok && (
        <div className="mt-3 rounded-xl border border-white/[0.06] bg-white/[0.02] p-3">
          <div className="label">A sell, later, once the clock has run out</div>
          <p className="hint mt-1">
            After every time window expired, that sell paid <b className="num text-fg">{pct(closeSell.appliedTaxBps)}</b> creator tax plus{" "}
            <b className="num text-fg">{pct(closeSell.platformFeeBps)}</b> platform.{" "}
            {closeSell.bindingAxis.startsWith("none")
              ? "Both axes are exhausted, so this is the steady state."
              : `Still above your ${pct(closeSell.configuredBaseTaxBps)} base: the ${closeSell.bindingAxis} axis has not finished, and waiting alone will not finish it.`}
          </p>
        </div>
      )}

      {prime && (
        <p className="hint mt-2">
          Trader 0 bought {fmtUnits(prime.quote.inWei, dec)} {sym} at launch, paying {pct(prime.appliedTaxBps)}, giving your seller a bag and moving the price before your sell.
        </p>
      )}

      {report.notes.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {report.notes.map((n) => (
            <li key={n} className="flex gap-2 text-[11px] leading-snug text-warn">
              <Info size={12} className="mt-0.5 shrink-0" />
              <span>{n}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Scenario({ run }: { run: SimRun }) {
  const { meta, report } = run;
  return (
    <details className="glass p-4">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
        <span className="font-display text-sm font-bold">Exactly what was executed</span>
        <CaretDown size={14} className="text-mut" />
      </summary>
      <p className="hint mt-2">{report.trades.length} legs, in this order, probes and closing round trip included.</p>
      <ol className="mt-2 space-y-1">
        {meta.plan.map((p) => {
          const r = report.trades[p.index];
          return (
            <li key={`${p.index}-${p.role}`} className="flex flex-wrap items-baseline gap-x-2 border-t border-white/[0.05] py-1.5 text-[11px]">
              <span className="num w-8 shrink-0 text-mut">#{p.index}</span>
              <span className={clsx("chip shrink-0", p.role === "trade" ? "border-acc/40 bg-acc/10 text-acc" : "chip-mut")}>{p.role}</span>
              <span className="num shrink-0 text-mut">+{fmtDur(p.atSec)}</span>
              <span className="num shrink-0 text-mut">{r ? r.kind : "?"}</span>
              {r && !r.ok && <span className="chip-mut shrink-0">reverted</span>}
              <span className="min-w-0 flex-1 text-mut">{ROLE_COPY[p.role]}</span>
            </li>
          );
        })}
      </ol>
      <details className="mt-3">
        <summary className="cursor-pointer text-[11px] font-semibold text-mut hover:text-fg">
          all {report.assertions.length} assertions
        </summary>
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

function Honesty({ run }: { run: SimRun }) {
  const { report, meta } = run;
  return (
    <div className="glass border-warn/25 p-4">
      <h3 className="font-display text-sm font-bold text-warn">What this is, and what it is not</h3>
      <p className="hint mt-2 max-w-prose">
        <b className="text-fg">One fork, at one block, with one set of trades</b>, executed by the real contracts at block {report.blockNumber} of chain{" "}
        {report.chainId}. Not a guarantee of behaviour in every market.
      </p>
      <ul className="hint mt-2 max-w-prose list-disc space-y-1 pl-4">
        <li>Nothing else trades the pair: price impact and the volume axis moved only from this scenario.</li>
        <li>No snipers, sandwichers, MEV, reorgs, or other order flow between the legs.</li>
        <li>Gas is a <code className="text-fg">gasleft()</code> delta: it excludes the 21,000 intrinsic cost and calldata, so a wallet will quote more.</li>
        <li>Every price is quote-per-token at the pool. No oracle, no fiat valuation.</li>
        <li>Simulates the contracts as they stand in this repository, not a deployed address, unless it holds the same bytecode.</li>
      </ul>
      <p className="hint mt-2 max-w-prose">
        {meta.cached ? "Re-used from an identical run minutes ago: the same execution, not a new one." : "Executed just now."}
      </p>
    </div>
  );
}
