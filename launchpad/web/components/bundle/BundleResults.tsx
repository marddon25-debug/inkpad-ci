"use client";
// The last bundle action. ONE status line (owner 2026-11-08: "Bought on 34/34 wallets in 1.2 s"): what it did, on how
// many wallets, how long it took, and what failed in plain words (each distinct reason once, with its count). The
// wallet-by-wallet list (sent / done with its tx / failed and why / skipped and why) shows under it, as it always did
// (owner 2026-11-08: "a lot of features gone"); "Hide details" folds it.
// "Retry failed" sends the failed wallets again.
// THE RUN SUMMARY (owner 2026-11-09: "make sure it tells how much spent in hype and dollars and fees"): a buy's spend or
// a sell's proceeds, the bundle fee and the gas, in the quote coin AND in dollars, live while the run lands and kept when
// it is done (until Clear). Only LANDED legs count (lib/bundleDesk.ts runMoney): a "sent" leg is in flight, never spent.
// Elysium measures each landed leg from its receipts (LegResult.cost); elsewhere the figures come from the order and say
// "about".
import { useRef, useState } from "react";
import { formatUnits, type Hex } from "viem";
import { tallyLegs, landedSpread, runMoney, scalePrice, type DeskSide, type MoneyLeg } from "@/lib/bundleDesk";
import type { LegState } from "@/lib/client/arcWalletBundle";
import { getChain } from "@/lib/chains";
import { fmtUsd, fmtWei } from "@/lib/format";

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const EXPLORER = `${getChain("arc-mainnet").explorer}/tx/`;
const arcTx = (h: string) => `${EXPLORER}${h as Hex}`;
const LABEL: Record<string, string> = { idle: "queued", funding: "funding", buying: "sent", selling: "sent", done: "done", failed: "failed", skipped: "skipped" };
const VERB: Record<string, [string, string]> = { buying: ["Buying", "Bought"], selling: ["Selling", "Sold"], funding: ["Funding", "Funded"] };
/** Dollars to the cent ($2,240.10, $0.30); under a cent and unknowns as lib/format's fmtUsd shows them. */
const dollars = (n: number) => (Number.isFinite(n) && Math.abs(n) >= 0.01 ? `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : fmtUsd(n));
const secs = (ms: number) => { const s = ms / 1000; return s < 10 ? `${s.toFixed(1)} s` : s < 120 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`; };

/** What the run summary prices a run with: the quote coin (symbol, decimals, USD price), the token's USD price, the bundle
 *  fee, and the run's order (the desk's DeskRun: side + each wallet's amount) for legs the chain didn't measure. */
export type ResultsMoney = {
  quote: string; decimals: number; quoteUsd: number; priceUsd: number; feeBps: number; symbol: string;
  plan?: { side: DeskSide; legs: readonly { address: string; amount: bigint }[] } | null;
};

/** `explorerTx`: the chain's tx link (Arc by default). `sweep`: the last action was a sweep (its legs read "selling").
 *  `money`: price the run (the summary of what it spent or received, fees and gas); without it the panel is as before. */
export function BundleResults({ legs, busy, onRetry, onClear, explorerTx = arcTx, sweep, money }: { legs: (LegState & Pick<MoneyLeg, "cost" | "traded">)[]; busy: boolean; onRetry?: () => void; onClear: () => void; explorerTx?: (hash: string) => string; sweep?: boolean; money?: ResultsMoney }) {
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  // one run = one set of wallets: its clock starts when its legs first show and stops when none is in flight
  const run = useRef<{ key: string; t0: number; t1: number | null; phase: string | null; priceX: bigint; qUsd: number }>({ key: "", t0: 0, t1: null, phase: null, priceX: 0n, qUsd: 0 });
  const key = legs.map((l) => l.address).join(",");
  if (key !== run.current.key) run.current = { key, t0: Date.now(), t1: null, phase: null, priceX: 0n, qUsd: 0 };
  // the prices when the run started: a sell's "about" proceeds aren't re-priced by the drop the sell itself caused
  if (money && money.quoteUsd > 0) {
    if (run.current.priceX === 0n && money.priceUsd > 0) run.current.priceX = scalePrice(money.priceUsd / money.quoteUsd, money.decimals);
    if (!run.current.qUsd) run.current.qUsd = money.quoteUsd;
  }
  if (!legs.length) return null;
  const t = tallyLegs(legs);
  const all = legs.length - t.skipped;
  const sp = landedSpread(legs);
  const live = legs.find((l) => VERB[l.phase])?.phase;
  if (live && !run.current.phase) run.current.phase = live;
  if (!t.working && run.current.t1 === null) run.current.t1 = Date.now();
  // the money below prices a buy or sell run (never a sweep, a fund or an approve); a run whose legs arrive already landed
  // (no "sent" seen) takes its side from the order
  const inRun = new Set(legs.map((l) => l.address.toLowerCase()));
  const plan = money?.plan && money.plan.legs.some((l) => inRun.has(l.address.toLowerCase())) ? money.plan : null;
  const phaseSide: DeskSide | null = run.current.phase === "buying" ? "buy" : run.current.phase === "selling" ? "sell" : null;
  const side: DeskSide | null = sweep || !money ? null : phaseSide ?? (run.current.phase === null && plan ? plan.side : null);
  const [ing, ed] = sweep && run.current.phase === "selling" ? ["Sweeping", "Swept"]
    : VERB[run.current.phase ?? (side === "buy" ? "buying" : side === "sell" ? "selling" : "")] ?? ["Working", "Done"];
  const took = run.current.t1 !== null ? run.current.t1 - run.current.t0 : null;
  const reasons = new Map<string, number>();
  for (const l of legs) if (l.phase === "failed") reasons.set(l.note || "no reason given", (reasons.get(l.note || "no reason given") ?? 0) + 1);
  const status = t.working
    ? `${ing}… ${t.landed}/${all} wallets done`
    : `${ed} on ${t.landed}/${all} wallet${all === 1 ? "" : "s"}${took !== null && t.landed ? ` in ${secs(took)}` : ""}`;

  // ── the money ──
  const m = side && money ? runMoney(legs, {
    side, quoteDecimals: money.decimals, feeBps: money.feeBps, priceX: run.current.priceX,
    planned: plan && plan.side === side ? new Map(plan.legs.map((l) => [l.address.toLowerCase(), l.amount])) : undefined,
  }) : null;
  let summary: string[] = [];
  if (m && money) {
    const qUsd = run.current.qUsd || money.quoteUsd;
    const priced = m.measured + m.estimated > 0;
    const about = m.estimated > 0 ? "about " : "";
    const coin = (wei: bigint) => {
      if (!priced) return "-";
      const c = fmtWei(wei, 18, money.quote);
      return money.quote === "USDC" ? c : `${c} (${qUsd > 0 ? dollars(Number(formatUnits(wei, 18)) * qUsd) : "-"})`;
    };
    const gasAll = m.measured > 0 && m.measured === m.wallets;
    summary = [
      ...(side === "sell" && m.tokens > 0n ? [`sold ${fmtWei(m.tokens, 18, `$${money.symbol}`)}`] : []),
      `${side === "buy" ? "spent" : "received"} ${priced ? about : ""}${coin(m.quote)}`,
      `fees ${priced ? about : ""}${coin(m.fee)}`,
      `gas ${m.measured ? `${coin(m.gas)}${gasAll ? "" : ` on ${m.measured} of ${m.wallets} wallets`}` : "-"}`,
      ...(side === "sell" && priced ? [`you keep ${about}${coin(m.quote - m.fee - (gasAll ? m.gas : 0n))}${gasAll ? "" : " before gas"}`] : []),
    ];
  }
  const line = summary.join(" · "); // "spent 30 HYPE ($2,240.00) · fees 0.9 HYPE ($67.00) · gas 0.004 HYPE ($0.30)"
  return (
    <div className="glass space-y-2 p-3 text-[12px]" aria-live="polite">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
        <span className={`font-semibold ${t.failed ? "text-down" : t.working ? "text-fg" : "text-up"}`}>{status}</span>
        {t.failed > 0 && <span className="text-down">· {t.failed} failed</span>}
        {t.skipped > 0 && <span className="text-warn">· {t.skipped} skipped</span>}
        <span className="ml-auto flex gap-1.5 text-[11px]">
          {onRetry && t.failed > 0 && !t.working && (
            <button onClick={onRetry} disabled={busy} className="rounded-lg bg-acc px-2.5 py-1 font-semibold text-black hover:brightness-110 disabled:opacity-40">Retry {t.failed} failed</button>
          )}
          <button onClick={() => setOpen((o) => !o)} aria-expanded={open} className="rounded-lg border border-white/10 px-2 py-1 text-mut hover:text-fg">{open ? "Hide details" : "Details"}</button>
          {!t.working && <button onClick={onClear} disabled={busy} className="rounded-lg border border-white/10 px-2 py-1 text-mut hover:text-fg disabled:opacity-40">Clear</button>}
        </span>
      </div>
      {t.working > 0 && (
        <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full bg-acc transition-[width]" style={{ width: `${(100 * (t.landed + t.failed)) / Math.max(1, all)}%` }} /></div>
      )}
      {/* The run summary: what it spent or received, the bundle fee and the gas, in the quote coin and in dollars.
          Landed trades only; kept after the run until Clear. */}
      {m && (m.wallets > 0 || t.working > 0) && (
        <div className={`space-y-1 rounded-xl border px-3 py-2 ${t.working ? "border-white/[0.08] bg-black/20" : "border-acc/30 bg-acc/[0.06]"}`}>
          <div className="flex items-start gap-2">
            <p className="min-w-0 flex-1 font-mono text-[11.5px] leading-snug text-fg">
              {t.working ? <span className="text-mut">So far: </span> : null}
              {m.wallets > 0 ? (t.working ? line : line.replace(/^./, (c) => c.toUpperCase())) : "nothing landed yet"}
            </p>
            {!t.working && m.wallets > 0 && (
              <button type="button" onClick={() => { void navigator.clipboard?.writeText(`${status} · ${line}`).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }).catch(() => {}); }}
                className="shrink-0 rounded-md border border-white/10 px-1.5 py-0.5 text-[10px] text-mut hover:text-fg">{copied ? "Copied" : "Copy"}</button>
            )}
          </div>
          <div className="space-y-0.5 text-[10px] leading-snug text-mut">
            {t.working > 0 && <p>Counts landed trades only: {t.working} wallet{t.working === 1 ? " is" : "s are"} still in flight.</p>}
            {m.estimated > 0 && <p>About: {m.estimated} wallet{m.estimated === 1 ? " is" : "s are"} counted from the order{side === "sell" ? " at the price when the run started" : ""}, not read from receipts (no price impact{m.measured < m.wallets ? ", no gas" : ""}).</p>}
            {m.unknown > 0 && (side === "sell" && run.current.priceX === 0n
              ? <p>The price wasn&apos;t known when the run started, so what {m.unknown} wallet{m.unknown === 1 ? "" : "s"} received can&apos;t be shown here (the balances show it).</p>
              : <p>{m.unknown} landed wallet{m.unknown === 1 ? " has" : "s have"} no amount on record and {m.unknown === 1 ? "isn't" : "aren't"} in these totals.</p>)}
          </div>
        </div>
      )}
      {/* why it failed, once per reason (the list below has it per wallet) */}
      {reasons.size > 0 && !open && (
        <ul className="space-y-0.5 text-[11px] text-down">
          {[...reasons].slice(0, 3).map(([why, n]) => <li key={why}>{n} wallet{n === 1 ? "" : "s"}: {why}</li>)}
          {reasons.size > 3 && <li className="text-mut">and {reasons.size - 3} more reasons (Details)</li>}
        </ul>
      )}
      {open && (
        <>
          {sp.wallets > 0 && (
            <div className="font-mono text-[10px] text-mut" title="How the done wallets went out: separate transactions (each wallet its own sender) and how many blocks they spread over">
              {sp.wallets} wallet{sp.wallets === 1 ? "" : "s"} · {sp.txs} tx{sp.txs === 1 ? "" : "s"}{sp.blocks ? ` · ${sp.blocks} block${sp.blocks === 1 ? "" : "s"}` : ""}
            </div>
          )}
          <div className="max-h-56 space-y-0.5 overflow-y-auto text-[11px]">
            {legs.map((l) => (
              <div key={l.address} className="flex items-center justify-between gap-2 font-mono">
                <span className="shrink-0 text-mut">{short(l.address)}</span>
                <span className={`min-w-0 text-right ${l.phase === "failed" ? "whitespace-normal break-words" : "truncate"} ${l.phase === "done" ? "text-up" : l.phase === "failed" ? "text-down" : l.phase === "skipped" ? "text-warn" : "text-mut"}`} title={l.note}>
                  {LABEL[l.phase] ?? l.phase}{l.note ? ` · ${l.note}` : ""}
                  {l.hash && <> · <a href={explorerTx(l.hash)} target="_blank" rel="noreferrer" title={l.hash} className="underline decoration-dotted hover:text-fg">{l.hash.slice(0, 8)}…</a>{l.block != null ? <span className="text-mut"> #{l.block}</span> : null}</>}
                </span>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
