"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { fmtUsdCompact } from "@/lib/format";
import { Skeleton } from "./ui";
import { CaretDown } from "./icons";

// Two views onto lib/server/feeModel.ts.
//
//   <LaunchCostLine>  - what a launch costs the CREATOR, right now. One line, one number.
//   <FeeBreakeven>    - the operator's view: per chain, what launches have cost and what
//                       the per-trade fee has earned back.
//
// Neither one charges anything or changes anything. The KYC application fee ($299 per token) is a
// different product entirely and is not shown, summed, or netted here.

export interface LaunchCost {
  mode: "V3LP" | "CURVE";
  gasUnits: number;
  l1DataFeeNative: number;
  gasNative: number;
  gasUsd: number;
  totalUsd: number;
  breakevenVolumeUsd: number;
}
export interface FeeModel {
  chain: string;
  label: string;
  chainId: number;
  nativeSymbol: string;
  mainnet: boolean;
  at: number;
  rpcLive: boolean;
  gasPriceGwei: number;
  nativeUsd: number;
  nativeUsdLive: boolean;
  creationFee: number;
  creationFeeSymbol: string;
  creationFeeUsd: number;
  poolFeeBps: number;
  curveFeeBps: number;
  costs: LaunchCost[];
  notes: string[];
}
export interface FeeLedger {
  chain: string;
  label: string;
  at: number;
  launches: number;
  measured: number;
  subsidised: number;
  launchGasUsd: number;
  platformGasUsd: number;
  tradesUnreadable: number;
  volumeUsd: number;
  feesUsd: number;
  netUsd: number;
  coverage: number;
  impliedBpsToCover: number;
  rows: { token: string; symbol: string; gasUsd: number; subsidised: boolean; volumeUsd: number; feesUsd: number; trades: number; tradesUnreadable: boolean }[];
  notes: string[];
}

/** Small money. Sub-cent gas is real on an L2, so it keeps four decimals rather than
 *  rounding to "$0.00" - which would read as free, a different claim - and rather than
 *  "<$0.01", which turns unreadable the moment the value is negative. */
function usd(n: number): string {
  if (!Number.isFinite(n)) return "-";
  if (n === 0) return "$0.00";
  const a = Math.abs(n);
  const s = a >= 1000 ? fmtUsdCompact(a) : a >= 0.01 ? `$${a.toFixed(2)}` : `$${a.toFixed(4)}`;
  return n < 0 ? `-${s}` : s;
}

const bps = (n: number) => (n < 0 ? "?" : `${(n / 100).toFixed(2)}%`);
const stamp = (ms: number) => new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

async function getJson(url: string): Promise<any> {
  const r = await fetch(withBase(url), { cache: "no-store" });
  const d = await r.json();
  if (d?.error) throw new Error(d.error);
  return d;
}

// ---------------------------------------------------------------------------
// Create flow: what this launch costs you
// ---------------------------------------------------------------------------

/**
 * One line, in the create flow, stating what the creator actually pays right now.
 *
 * The wallet quotes the binding number at signing; this is the up-front answer to "what is
 * this going to cost me", which is otherwise unknowable until the confirmation popup.
 */
export function LaunchCostLine({ chain, mode }: { chain: string; mode: "V3LP" | "CURVE" | "V4HOOK" }) {
  const [m, setM] = useState<FeeModel | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    setM(null);
    setFailed(false);
    getJson(`/api/fee-model?chain=${encodeURIComponent(chain)}`)
      .then((d) => alive && setM(d.models?.[0] ?? null))
      .catch(() => alive && setFailed(true));
    return () => { alive = false; };
  }, [chain]);

  // The v4 venue is its own launcher with no estimate of its own; the v3 figure is the
  // closest honest answer, so show it as the v3 number rather than inventing a v4 one.
  const cost = m?.costs.find((c) => c.mode === (mode === "CURVE" ? "CURVE" : "V3LP"));

  if (failed) return null; // never block the launch button on a cost label
  if (!m || !cost) return <Skeleton className="h-8 w-full" />;

  const hasFee = m.creationFee > 0;
  const gasKnown = m.rpcLive && cost.gasUnits > 0;
  const gasText = m.nativeUsdLive ? usd(cost.gasUsd) : `${cost.gasNative.toFixed(6)} ${m.nativeSymbol}`;
  const value = hasFee
    ? `${m.creationFee} ${m.creationFeeSymbol} + ${gasKnown ? `~${gasText}` : "network gas"}`
    : gasKnown ? `~${gasText}` : "Estimate in wallet";
  const tip = !gasKnown ? "A reliable gas estimate is not available. Review the final cost in your wallet; trading fees are separate." :
    `${cost.gasUnits.toLocaleString("en-US")} gas at ${m.gasPriceGwei.toFixed(4)} gwei` +
    (m.nativeUsdLive ? ` - ${m.nativeSymbol} $${m.nativeUsd.toLocaleString("en-US")}` : " - no live USD price, shown in native units") +
    `. Platform fee ${bps(mode === "CURVE" ? m.curveFeeBps : m.poolFeeBps)} per trade. Quoted ${stamp(m.at)}.`;

  return (
    <div title={tip} className="flex items-center justify-between gap-2 rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2 text-[11px]">
      <span className="text-mut">Estimated cost</span>
      <span className="num font-semibold">
        {value}{gasKnown && <span className="font-normal text-mut"> {hasFee ? "fee + gas" : "gas only"}</span>}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Owner dashboard: does the free launch pay for itself
// ---------------------------------------------------------------------------

function Verdict({ l }: { l: FeeLedger }) {
  if (l.launchGasUsd <= 0) return <span className="chip chip-mut">not measured</span>;
  // An incomplete fee side cannot produce a verdict. "0% covered" would read as a finding
  // about the business when it is really a finding about the RPC.
  if (l.tradesUnreadable > 0) return <span className="chip chip-mut" title={`Trade history unreadable for ${l.tradesUnreadable} launch(es)`}>fees unmeasured</span>;
  if (l.coverage >= 1) return <span className="chip chip-ok">pays for itself {l.coverage.toFixed(1)}x</span>;
  if (l.feesUsd > 0) return <span className="chip chip-warn">{(l.coverage * 100).toFixed(0)}% covered</span>;
  return <span className="chip chip-warn">no fees yet</span>;
}

/**
 * The breakeven view. Per chain: what a launch costs, how much volume repays it, and what
 * the launches so far have actually cost versus earned.
 *
 * The ledger is the expensive half (event scan + a receipt per launch + trade history per
 * token), so chains are requested one at a time in parallel and each row fills in as its
 * chain answers, instead of every row waiting on the slowest.
 */
export function FeeBreakeven() {
  const [models, setModels] = useState<FeeModel[] | null>(null);
  const [ledgers, setLedgers] = useState<Record<string, FeeLedger>>({});
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [err, setErr] = useState("");
  const [expanded, setExpanded] = useState(false);
  const alive = useRef(true);
  const ledgerStarted = useRef(false);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const loadLedger = useCallback(async (key: string, retries = 2) => {
    try {
      const d = await getJson(`/api/fee-model?chain=${encodeURIComponent(key)}&ledger=1`);
      if (!alive.current) return;
      const l: FeeLedger | undefined = d.ledgers?.[0];
      if (l) {
        setLedgers((p) => ({ ...p, [key]: l }));
        setPending((p) => { const n = new Set(p); n.delete(key); return n; });
        return;
      }
      // Still counting server-side. The scan keeps running and warms the cache, so a retry
      // in a moment is cheap - but bounded, so a permanently unreadable chain stops asking.
      if (retries > 0) setTimeout(() => alive.current && loadLedger(key, retries - 1), 12_000);
      else setPending((p) => { const n = new Set(p); n.delete(key); return n; });
    } catch {
      if (alive.current) setPending((p) => { const n = new Set(p); n.delete(key); return n; });
    }
  }, []);

  useEffect(() => {
    getJson("/api/fee-model?chain=all")
      .then((d) => {
        if (!alive.current) return;
        const ms: FeeModel[] = d.models ?? [];
        setModels(ms);
      })
      .catch((e) => alive.current && setErr(e?.message || "could not load"));
  }, []);

  useEffect(() => {
    if (!expanded || !models || ledgerStarted.current) return;
    ledgerStarted.current = true;
    const live = models.filter((model) => model.rpcLive);
    setPending(new Set(live.map((model) => model.chain)));
    live.forEach((model) => loadLedger(model.chain));
  }, [expanded, loadLedger, models]);

  if (err) return <div className="glass border-danger/40 p-4 text-sm text-danger">Launch economics unavailable - {err}</div>;
  if (!models) return <Skeleton className="h-40 rounded-xl" />;

  const totGas = Object.values(ledgers).reduce((s, l) => s + l.launchGasUsd, 0);
  const totFees = Object.values(ledgers).reduce((s, l) => s + l.feesUsd, 0);
  const totSubsidised = Object.values(ledgers).reduce((s, l) => s + l.platformGasUsd, 0);
  const ledgerCount = Object.keys(ledgers).length;
  // Any unreadable trade log makes the fee total a floor, and the header must say so.
  const feeFloor = Object.values(ledgers).some((l) => l.tradesUnreadable > 0);
  const dataNotes = Object.values(ledgers).flatMap((ledger) => ledger.notes.map((note) => `${ledger.label}: ${note}`));

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <h2 className="font-display font-bold">Launch economics</h2>
        <span className="chip chip-mut">
          {!expanded
            ? "details on demand"
            : pending.size > 0 && ledgerCount === 0
              ? "loading ledgers"
              : <>gas {usd(totGas)} · fees {feeFloor ? "≥" : ""}{usd(totFees)}</>}
        </span>
        {totSubsidised > 0 && <span className="chip chip-warn">we paid {usd(totSubsidised)} of it</span>}
      </div>
      <p className="hint mb-3">Gas-only launch costs and the trading volume needed to recover them.</p>

      <details onToggle={(event) => event.currentTarget.open && setExpanded(true)} className="polish-disclosure rounded-xl border border-white/[0.07] bg-black/15">
        <summary className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-2.5 text-sm font-semibold">
          <span className="min-w-0 flex-1">Network breakdown</span>
          <span className="chip-mut">{models.length} networks</span>
          <CaretDown size={14} className="disclosure-caret shrink-0 text-mut transition-transform" />
        </summary>
        <div className="overflow-x-auto border-t border-white/[0.06] px-3 pb-2">
        <table className="w-full min-w-[640px] text-left text-xs">
          <thead>
            <tr className="text-mut">
              <th className="label py-1.5 pr-3 font-normal">Chain</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Launch</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Breakeven</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Launches</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Gas spent</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Fees earned</th>
              <th className="label py-1.5 pr-3 text-right font-normal">Net</th>
              <th className="label py-1.5 text-right font-normal">Verdict</th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => {
              const c = m.costs.find((x) => x.mode === "V3LP") ?? m.costs[0];
              const l = ledgers[m.chain];
              const waiting = pending.has(m.chain);
              return (
                <tr key={m.chain} className="border-t border-white/[0.06]">
                  <td className="py-2 pr-3">
                    <span className="font-semibold">{m.label}</span>
                    {!m.rpcLive && <span className="ml-1.5 text-mut">offline</span>}
                  </td>
                  <td className="num py-2 pr-3 text-right" title={c ? `${c.gasUnits.toLocaleString("en-US")} gas at ${m.gasPriceGwei.toFixed(4)} gwei` : ""}>
                    {c && c.gasUsd > 0 ? usd(c.gasUsd) : c && c.gasNative > 0 ? `${c.gasNative.toFixed(5)} ${m.nativeSymbol}` : "-"}
                  </td>
                  <td className="num py-2 pr-3 text-right text-acc" title={`${bps(m.poolFeeBps)} per trade`}>
                    {c && c.breakevenVolumeUsd > 0 ? fmtUsdCompact(c.breakevenVolumeUsd) : "-"}
                  </td>
                  <td className="num py-2 pr-3 text-right">{l ? l.launches : waiting ? "…" : "-"}</td>
                  <td className="num py-2 pr-3 text-right">{l ? usd(l.launchGasUsd) : waiting ? "…" : "-"}</td>
                  <td className="num py-2 pr-3 text-right" title={l && l.tradesUnreadable ? "at least - some trade history is unreadable" : ""}>
                    {l ? `${l.tradesUnreadable ? "≥" : ""}${usd(l.feesUsd)}` : waiting ? "…" : "-"}
                  </td>
                  <td className={clsx("num py-2 pr-3 text-right", l && (l.netUsd >= 0 ? "text-up" : "text-down"))}>
                    {l ? usd(l.netUsd) : waiting ? "…" : "-"}
                  </td>
                  <td className="py-2 text-right">{l ? <Verdict l={l} /> : waiting ? <span className="text-mut">…</span> : "-"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
      </details>

      {/* The decision input, stated as arithmetic and nothing more. Changing the fee is the
          operator's call and is not wired to anything here. */}
      {Object.values(ledgers)
        .filter((l) => l.impliedBpsToCover > 0)
        .map((l) => (
          <p key={l.chain} className="mt-2 text-[11px] leading-snug text-warn">
            {l.label}: covering launch gas at the volume traded so far needs {bps(l.impliedBpsToCover)} per trade. Charged today: {bps(models.find((m) => m.chain === l.chain)?.poolFeeBps ?? -1)}.
          </p>
        ))}

      {dataNotes.length > 0 && (
        <details className="polish-disclosure mt-3 rounded-xl border border-white/[0.06] bg-white/[0.02] text-[13px] text-mut">
          <summary className="flex min-h-10 cursor-pointer items-center gap-3 px-3 py-2 font-semibold transition hover:text-fg">
            <span className="min-w-0 flex-1">Data notes</span>
            <span className="chip-mut">{dataNotes.length}</span>
            <CaretDown size={13} className="disclosure-caret shrink-0 transition-transform" />
          </summary>
          <ul className="space-y-1 border-t border-white/[0.06] px-3 py-3 leading-relaxed">
            {dataNotes.map((note, index) => <li key={`${index}:${note}`}>· {note}</li>)}
          </ul>
        </details>
      )}
      <p className="mt-3 text-[13px] text-mut">
        Updated {models[0] ? stamp(models[0].at) : "-"} · gas and asset prices move · KYC fees excluded.
      </p>
    </div>
  );
}
