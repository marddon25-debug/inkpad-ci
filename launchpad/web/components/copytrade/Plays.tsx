"use client";
// Two panels of /copytrade beside the copier itself:
//   <PositionCards> - every open bag as a card with its live chart (value since the tab opened, the
//     cost line), market cap, P&L and one-click 25 / 50 / 100% sells.
//   <Plays> - "potential plays & holds": wallets watched for confluence (≥ N of them buying the
//     same coin within a window fires a signal, an alert, and optionally a buy).
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { copyEngine, type EngineView, type Position } from "@/lib/client/copytrade/engine";

type Act = (label: string, f: () => Promise<unknown> | unknown, ok?: string) => Promise<void>;
const B = (s: string | undefined) => { try { return BigInt(s || "0"); } catch { return 0n; } };
const sol = (l: bigint | number, dp = 3) => `${(typeof l === "number" ? l : Number(l) / 1e9).toFixed(dp)} SOL`;
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const ago = (t: number) => { const s = Math.max(0, Math.round((Date.now() - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

/** A wallet's public profiles (pump.fun, Solscan, GMGN), each in a new tab. */
export function ProfileLinks({ wallet, className }: { wallet: string; className?: string }) {
  const links: [string, string][] = [["pump.fun", `https://pump.fun/profile/${wallet}`], ["Solscan", `https://solscan.io/account/${wallet}`], ["GMGN", `https://gmgn.ai/sol/address/${wallet}`]];
  return (
    <span className={clsx("inline-flex gap-2 text-[11px] normal-case", className)}>
      {links.map(([name, href]) => <a key={name} className="tap text-mut underline-offset-2 hover:text-white hover:underline" href={href} target="_blank" rel="noreferrer">{name}</a>)}
    </span>
  );
}

function Spark({ pts, cost }: { pts: [number, number, number][]; cost: number }) {
  const W = 280, H = 72;
  if (pts.length < 2) return <div className="flex h-[72px] items-center justify-center text-[11px] text-mut">chart builds as prices arrive…</div>;
  const vals = pts.map((p) => p[1]);
  const lo = Math.min(cost, ...vals), hi = Math.max(cost, ...vals);
  const t0 = pts[0][0], t1 = pts[pts.length - 1][0];
  const x = (t: number) => (t1 > t0 ? ((t - t0) / (t1 - t0)) * W : 0);
  const y = (v: number) => (hi > lo ? H - 2 - ((v - lo) / (hi - lo)) * (H - 4) : H / 2);
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p[0]).toFixed(1)},${y(p[1]).toFixed(1)}`).join(" ");
  const up = vals[vals.length - 1] >= cost;
  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="h-[72px] w-full" preserveAspectRatio="none" role="img" aria-label="Value since bought">
      <line x1={0} x2={W} y1={y(cost)} y2={y(cost)} stroke="currentColor" strokeOpacity={0.35} strokeDasharray="4 4" />
      <path d={d} fill="none" strokeWidth={1.6} className={up ? "stroke-up" : "stroke-danger"} />
    </svg>
  );
}

export function PositionCards({ v, busy, act }: { v: EngineView; busy: string; act: Act }) {
  const e = copyEngine();
  const open = v.positions.filter((p) => B(p.tokens) > 0n);
  if (!open.length) return null;
  const label = (w: string) => v.targets.find((t) => t.wallet === w)?.label || (w ? short(w) : "manual");
  const card = (p: Position) => {
    const cost = B(p.costLamports), val = p.valueLamports ? B(p.valueLamports) : null;
    const pnl = val !== null ? val - cost : null;
    const pct = pnl !== null && cost > 0n ? (Number(pnl) / Number(cost)) * 100 : null;
    const b = v.traders[`${p.lastTarget}:${p.mint}`];
    const traderOut = b && B(b.remaining) === 0n && b.sells > 0;
    return (
      <div key={`${p.wallet}:${p.mint}`} className={clsx("rounded-xl border bg-black/20 p-3", traderOut ? "border-warn/40" : "border-white/10")}>
        <div className="flex items-start justify-between gap-2">
          <div>
            <a className="font-mono text-[13px] text-white hover:underline" href={`https://pump.fun/coin/${p.mint}`} target="_blank" rel="noreferrer">{short(p.mint)}</a>
            <div className="text-[11px] text-mut">{label(p.lastTarget)} · #{p.wallet + 1}{p.markedAt ? ` · ${ago(p.markedAt)} ago` : ""}</div>
          </div>
          <div className="text-right">
            <div className={clsx("font-mono text-[15px]", pct === null ? "text-mut" : pct >= 0 ? "text-up" : "text-danger")}>{pct === null ? "-" : `${pct >= 0 ? "+" : ""}${pct.toFixed(0)}%`}</div>
            <div className="font-mono text-[11px] text-mut">{p.mcapLamports && p.mcapLamports !== "0" ? `${Math.round(Number(p.mcapLamports) / 1e9).toLocaleString("en-US")} SOL mcap` : ""}</div>
          </div>
        </div>
        <Spark pts={v.charts[p.mint] ?? []} cost={Number(cost)} />
        <div className="mb-2 flex flex-wrap justify-between gap-1 font-mono text-[11px] text-mut">
          <span>cost {sol(cost)}</span>
          <span>value {val === null ? "-" : sol(val)}</span>
          <span className={pnl === null ? "" : pnl >= 0n ? "text-up" : "text-danger"}>{pnl === null ? "" : `${pnl >= 0n ? "+" : ""}${sol(pnl)}`}</span>
        </div>
        {b && <div className={clsx("mb-2 text-[11px]", traderOut ? "text-warn" : "text-mut")}>{traderOut ? "trader sold all" : b.sells ? `trader sold ${Math.round(Number((B(b.sold) * 100n) / (B(b.sold) + B(b.remaining) || 1n)))}%` : "trader holding"}</div>}
        <div className="grid grid-cols-3 gap-1">
          {[2500, 5000, 10_000].map((bps) => (
            <button key={bps} className={clsx("btn btn-sm", bps === 10_000 ? "btn-danger" : "btn-ghost")} disabled={!!busy || !v.unlocked}
              onClick={() => act(`sell${p.mint}${bps}`, () => e.sellPosition(p.wallet, p.mint, bps), bps === 10_000 ? "Sell all sent." : `Sell ${bps / 100}% sent.`)}>
              {busy === `sell${p.mint}${bps}` ? "…" : bps === 10_000 ? "Close" : `${bps / 100}%`}
            </button>
          ))}
        </div>
      </div>
    );
  };
  return (
    <section className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Open positions ({open.length})</h2>
        <button className="btn btn-danger btn-sm" disabled={!v.unlocked || !!busy} onClick={() => { if (confirm("Close every open position now?")) void act("sellall", () => e.sellAll(), "Sells sent."); }}>Close all</button>
      </div>
      <p className="hint mt-1">Each chart is the bag&apos;s value since this tab opened (dashed line = what you paid). Close sells it on its live venue at once.</p>
      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">{open.map(card)}</div>
    </section>
  );
}

export function Plays({ v, busy, act }: { v: EngineView; busy: string; act: Act }) {
  const e = copyEngine();
  const w = v.watch;
  const [addr, setAddr] = useState("");
  const [label, setLabel] = useState("");
  const [buySol, setBuySol] = useState("0.05");
  const num = (k: "minBuyers" | "windowMin" | "buySol" | "maxMcapSol" | "bigBuyUsd" | "minBuySol" | "slippageBps", lab: string, step: string, scale = 1, hint = "") => (
    <label className="flex flex-col gap-1" title={hint}>
      <span className="label">{lab}</span>
      <input className="input w-28" type="number" step={step} min="0" defaultValue={Number(w[k]) / scale} onBlur={(x) => { const n = Number(x.target.value); if (Number.isFinite(n)) e.setWatch({ [k]: n * scale }); }} />
    </label>
  );
  return (
    <section className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Potential plays &amp; holds <Link className="ml-2 align-middle text-[12px] font-normal text-mut underline-offset-2 hover:text-white hover:underline" href="/copytrade/picks">open the picks dashboard →</Link></h2>
        <label className="flex items-center gap-2 text-[12px] text-mut">
          <input type="checkbox" checked={v.alerts.enabled} onChange={(x) => void e.setAlerts(x.target.checked)} /> Alerts {v.alerts.permission === "denied" ? "(blocked in browser settings)" : v.alerts.permission === "default" ? "(click to allow)" : ""}
        </label>
      </div>
      <p className="hint mt-1">Alert when {w.minBuyers}+ buy the same coin within {w.windowMin >= 120 ? `${Math.round(w.windowMin / 60)} h` : `${w.windowMin} min`} ({w.minBuySol}+ SOL each){w.bigBuyUsd > 0 ? ` or one buys $${w.bigBuyUsd.toLocaleString("en-US")}+` : ""}{w.autoBuy ? `; auto-buys ${w.buySol} SOL from wallet #${w.walletIndex + 1}` : ""}.</p>
      {[...new Set(w.wallets.map((x) => x.group ?? ""))].map((g) => (
        <div key={g || "mine"} className="mt-3">
          <div className="label mb-1">{g || "Your wallets"} ({w.wallets.filter((x) => (x.group ?? "") === g).length})</div>
          <div className="flex flex-wrap gap-2">
            {w.wallets.filter((x) => (x.group ?? "") === g).map((x) => (
              <span key={x.wallet} className="chip chip-mut flex items-center gap-2" title={x.stats ? `${x.wallet}\n${x.stats}` : x.wallet}>
                <a className="tap hover:text-white" href={`https://pump.fun/profile/${x.wallet}`} target="_blank" rel="noreferrer">{x.label || short(x.wallet)}</a>
                <ProfileLinks wallet={x.wallet} />
                {x.stats && <span className="hidden font-mono text-[10px] normal-case text-mut sm:inline">{(/P&L ([+-][\d.]+)/.exec(x.stats)?.[1] ?? "")}{/P&L/.test(x.stats) ? " SOL" : ""}</span>}
                <button className="-my-2 grid min-h-9 min-w-9 place-items-center rounded-lg text-[15px] text-mut hover:bg-white/[0.06] hover:text-danger" aria-label={`Stop watching ${x.label || x.wallet}`} onClick={() => e.removeWatch(x.wallet)}>×</button>
              </span>
            ))}
          </div>
        </div>
      ))}
      <form className="mt-3 flex flex-wrap gap-2" onSubmit={(x) => { x.preventDefault(); void act("watch", () => { e.addWatch(addr, label.trim()); setAddr(""); setLabel(""); }); }}>
        <input className="input min-w-[260px] flex-1" value={addr} onChange={(x) => setAddr(x.target.value)} placeholder="Wallet or pump.fun profile link" />
        <input className="input w-36" value={label} onChange={(x) => setLabel(x.target.value)} placeholder="Label" />
        <button className="btn btn-ghost btn-sm" disabled={!addr.trim()}>Watch</button>
      </form>
      {/* Settings fold away: nine fields up front buried the signals they configure. */}
      <details className="mt-3 group">
        <summary className="cursor-pointer list-none text-[12px] text-mut hover:text-white [&::-webkit-details-marker]:hidden">
          Settings <span aria-hidden="true" className="inline-block transition group-open:rotate-90">›</span>
        </summary>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6">
        {num("minBuyers", "Buyers needed", "1", 1, "How many watched wallets must buy the same coin.")}
        {num("windowMin", "Within (min)", "10", 1, "How far apart their buys may be.")}
        {num("minBuySol", "Count buys from (SOL)", "0.1", 1, "Smaller buys don't count as a buyer.")}
        {num("bigBuyUsd", "Big buy alone ($)", "500", 1, "One watched buy this big is a signal by itself. 0 = off.")}
        {num("maxMcapSol", "Auto-buy max mcap (SOL)", "100", 1, "No auto-buy above this market cap. 0 = any.")}
        {num("buySol", "Auto-buy size (SOL)", "0.01")}
        {num("slippageBps", "Buy slippage (%)", "1", 100)}
        <label className="flex flex-col gap-1">
          <span className="label">Auto-buy on</span>
          <select className="input" value={w.autoOn} onChange={(x) => e.setWatch({ autoOn: x.target.value as typeof w.autoOn })}>
            <option value="both">Shared or big buys</option>
            <option value="confluence">Shared buys only</option>
            <option value="big">Big buys only</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="label">From wallet</span>
          <select className="input" value={w.walletIndex} onChange={(x) => e.setWatch({ walletIndex: Number(x.target.value) })}>
            {Array.from({ length: Math.max(1, v.wallets.length) }, (_, i) => <option key={i} value={i}>#{i + 1}</option>)}
          </select>
        </label>
        <label className="flex items-end gap-2 pb-2 text-[12px] text-white"><input type="checkbox" checked={w.autoBuy} onChange={(x) => e.setWatch({ autoBuy: x.target.checked })} /> Auto-buy</label>
      </div>
      </details>
      <div className="mt-4">
        <div className="flex items-center justify-between"><span className="label">Signals</span>{v.signals.length > 0 && <button className="text-[12px] text-mut hover:text-white" onClick={() => e.clearSignals()}>clear</button>}</div>
        {v.signals.length === 0 ? <p className="hint mt-1">No signal yet.</p> : (
          <div className="mt-2 flex flex-col gap-2">
            {v.signals.map((s) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-white/10 bg-black/20 px-3 py-2 text-[13px]">
                <div>
                  <span className={clsx("chip mr-2", s.kind === "big" ? "chip-warn" : "chip-ok")}>{s.kind === "big" ? `big buy${s.usd ? ` $${s.usd.toLocaleString("en-US")}` : ""}` : `${s.buyers.length} bought`}</span>
                  <a className="font-mono text-white hover:underline" href={`https://pump.fun/coin/${s.mint}`} target="_blank" rel="noreferrer">{short(s.mint)}</a>
                  <span className="ml-2 text-mut">{s.buyers.map((b) => `${b.label || short(b.wallet)} ${b.sol.toFixed(2)}`).join(" · ")}</span>
                  <span className="ml-2 font-mono text-[12px] text-mut">{s.mcapSol !== null ? `${s.mcapSol.toLocaleString("en-US")} SOL mcap` : ""} · {ago(s.at)} ago</span>
                  {s.bought && <span className="ml-2 text-up">bought</span>}
                  {s.error && <span className="ml-2 text-danger">{s.error}</span>}
                </div>
                <div className="flex items-center gap-1">
                  <input className="input w-20" value={buySol} onChange={(x) => setBuySol(x.target.value)} inputMode="decimal" aria-label="SOL to buy" />
                  <button className="btn btn-primary btn-sm" disabled={!!busy || !v.unlocked || !(Number(buySol) > 0)}
                    onClick={() => act(`play${s.id}`, () => e.buyMint(w.walletIndex, s.mint, BigInt(Math.round(Number(buySol) * 1e9)), "signal buy", w.slippageBps), "Buy sent.")}>
                    {busy === `play${s.id}` ? "…" : `Buy ${buySol} SOL`}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
