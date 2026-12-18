"use client";
// Boxa score tracker (owner 2026-11-06: "build the boxa score tracker"): $ELYSPAD's place in boxa.club's Trending list,
// next to the current top 5, with each factor of Boxa's own score formula and what is holding it back. Data from
// ElysPad's indexer (/api/boxa-score: boxa.club's formula recomputed server-side, validated row for row against its
// table), refreshed every 60 s. Read-only.
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { fmtCompact, DASH } from "@/lib/format";
import { ELYSPAD_TOKEN, UNIPAD_ELYSIUM_TOKEN } from "@/lib/elysium/market";
import { hiddenOnHost } from "@/lib/elysium/brandHidden";

const ALL_TOKENS: [string, string][] = [[ELYSPAD_TOKEN, "ELYSPAD"], [UNIPAD_ELYSIUM_TOKEN, "UNIPAD"]];

type W = "5m" | "1h" | "6h" | "24h";
const WINDOWS: W[] = ["5m", "1h", "6h", "24h"];
type Row = { address: string; symbol: string; name: string; pad: string; score: number; mcap: number; holders: number; pinned?: boolean; trendRank?: number | null };
type Room = { factor: string; room: number; detail: string };
type Cap = { limiting: string; reason: string; room?: Room[]; needs: string[]; ceiling?: number };
type Focus = Row & { rank: number | null; shown: number | null; fifthScore: number; zero?: string; volTerm?: number; chg?: number; buy?: number; qHolders?: number; qMcap?: number; bar?: string; capping: Cap; toTop5: Cap | null };
type Res = { asOf: string | null; hypeUsd: number; window: W; trending: number; top: Row[]; focus: Focus | null; history: { t: number; rank: number | null; score: number }[] };

/** One factor's bar: how much of its maximum it reaches (the room is max/current). */
function FactorBar({ r, limiting }: { r: Room; limiting: boolean }) {
  const pct = Number.isFinite(r.room) && r.room > 0 ? Math.min(100, 100 / r.room) : 0;
  return (
    <div className={clsx("rounded-xl border px-3 py-2", limiting ? "border-warn/50 bg-warn/[0.07]" : "border-white/[0.06] bg-white/[0.02]")}>
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className={clsx("font-semibold capitalize", limiting && "text-warn")}>{r.factor}{limiting && " · holding it back"}</span>
        <span className="font-mono text-mut">{pct >= 99.5 ? "maxed" : `${pct.toFixed(0)}% of max`}</span>
      </div>
      <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-white/[0.06]"><div className={clsx("h-full rounded-full", limiting ? "bg-warn" : pct >= 99.5 ? "bg-up" : "bg-acc")} style={{ width: `${pct}%` }} /></div>
      <div className="mt-1 text-[11px] text-mut">{r.detail}</div>
    </div>
  );
}

/** Rank over the last 24 h (lower is better; drawn so higher on the chart = better), with the score as a faint line. */
function History({ pts }: { pts: Res["history"] }) {
  if (pts.length < 2) return <p className="text-xs text-mut">Collecting history: a point every minute, kept 24 h.</p>;
  const w = 600, h = 90;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
  const ranks = pts.map((p) => p.rank ?? 0).filter((r) => r > 0);
  const maxR = Math.max(10, ...ranks), maxS = Math.max(1, ...pts.map((p) => p.score));
  const x = (t: number) => ((t - t0) / Math.max(1, t1 - t0)) * w;
  const rankPath = pts.filter((p) => p.rank).map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${(((p.rank! - 1) / (maxR - 1)) * (h - 8) + 4).toFixed(1)}`).join(" ");
  const scorePath = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)},${(h - 4 - (p.score / maxS) * (h - 8)).toFixed(1)}`).join(" ");
  const top5 = ((5 - 1) / (maxR - 1)) * (h - 8) + 4;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="h-24 w-full" preserveAspectRatio="none" aria-label="Rank and score, last 24 h">
      <line x1="0" x2={w} y1={top5} y2={top5} stroke="currentColor" strokeOpacity="0.25" strokeDasharray="4 4" className="text-up" />
      <path d={scorePath} fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.5" className="text-mut" vectorEffect="non-scaling-stroke" />
      <path d={rankPath} fill="none" stroke="currentColor" strokeWidth="2" className="text-acc" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

export default function BoxaScorePage() {
  const [w, setW] = useState<W>("24h");
  // unipad.club tracks $UNIPAD only ($ELYSPAD is ElysPad's, lib/elysium/brandHidden.ts); the ElysPad site starts on $ELYSPAD.
  const [TOKENS, setTokens] = useState<[string, string][]>(() => ALL_TOKENS.filter(([a]) => !hiddenOnHost(null, a)));
  const [tok, setTok] = useState(UNIPAD_ELYSIUM_TOKEN);
  useEffect(() => {
    const list = ALL_TOKENS.filter(([a]) => !hiddenOnHost(window.location.hostname, a));
    setTokens(list);
    setTok(list[0][0]);
  }, []);
  const sym = TOKENS.find(([a]) => a === tok)?.[1] ?? "token";
  const [d, setD] = useState<Res | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(() => {
    fetch(withBase(`/api/elysium/market/boxa-score?window=${w}&token=${tok}`), { cache: "no-store" })
      .then(async (r) => { const j = await r.json(); if (!r.ok) throw new Error(j?.error || `HTTP ${r.status}`); setD(j); setErr(""); })
      .catch((e) => setErr((e as Error).message || "Couldn't read Boxa's list."));
  }, [w, tok]);
  useEffect(() => { load(); const iv = setInterval(load, 60_000); return () => clearInterval(iv); }, [load]);

  const f = d?.focus;
  const cap = f?.toTop5 ?? f?.capping;
  const usd = (hype: number) => (d?.hypeUsd ? `$${fmtCompact(hype * d.hypeUsd)}` : `${fmtCompact(hype)} HYPE`);
  return (
    <div className="mx-auto max-w-5xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl font-extrabold">Boxa score tracker</h1>
          <p className="text-xs text-mut">${sym} in boxa.club&rsquo;s Trending list, with Boxa&rsquo;s own scoring, refreshed every minute{d?.asOf ? ` · data ${new Date(d.asOf).toLocaleTimeString()}` : ""}.</p>
        </div>
        <div className="flex flex-wrap gap-2">
        <div className="flex rounded-lg border border-line p-0.5 text-sm">
          {TOKENS.map(([a, l]) => <button key={a} type="button" onClick={() => { setTok(a); setD(null); }} className={clsx("rounded-md px-3 py-1", tok === a ? "bg-white/10 text-fg" : "text-mut hover:text-fg")}>${l}</button>)}
        </div>
        <div className="flex rounded-lg border border-line p-0.5 text-sm">
          {WINDOWS.map((k) => <button key={k} type="button" onClick={() => setW(k)} className={clsx("rounded-md px-3 py-1", w === k ? "bg-white/10 text-fg" : "text-mut hover:text-fg")}>{k}</button>)}
        </div>
        </div>
      </header>

      {err && !d && <div className="glass p-4 text-sm text-mut">{err}</div>}
      {!d && !err && <div className="glass p-4 text-sm text-mut">Reading Boxa&rsquo;s list…</div>}

      {d && f && (
        <section className="glass grid gap-4 p-4 md:grid-cols-[220px_1fr]">
          <div className="space-y-1">
            <div className="label">{sym} on Boxa · {w}</div>
            <div className="font-display text-4xl font-extrabold tabular-nums">{f.shown ? `#${f.shown}` : DASH}</div>
            <div className="text-xs text-mut">{f.score > 0 ? <>score <span className="font-mono text-fg">{f.score.toFixed(1)}</span> · row 5 is <span className="font-mono text-fg">{f.fifthScore.toFixed(1)}</span></> : f.zero}</div>
            <div className="text-xs text-mut">{d.trending} tokens have a trending score · BOXA is pinned to row 1</div>
            <Link href={`/token/${tok}?chain=elysium-mainnet`} className="btn-ghost btn-sm mt-2 inline-flex">Chart &amp; trades</Link>
          </div>
          <div className="space-y-2">
            {cap?.room ? cap.room.map((r) => <FactorBar key={r.factor} r={r} limiting={r.factor === cap.limiting} />) : <p className="text-sm text-warn">{cap?.reason}</p>}
          </div>
        </section>
      )}

      {d && f && cap && cap.needs.length > 0 && (
        <section className="glass space-y-2 p-4">
          <div className="text-sm font-semibold">{f.toTop5 ? "To reach the top 5" : "To pass the token above"} (each change on its own)</div>
          <ul className="space-y-1 text-sm">{cap.needs.map((n) => <li key={n} className="flex gap-2"><span className="text-acc">›</span><span>{n}</span></li>)}</ul>
        </section>
      )}

      {d && (
        <section className="glass overflow-x-auto p-0">
          <table className="w-full text-sm">
            <thead className="text-[11px] uppercase tracking-wide text-mut"><tr className="border-b border-line"><th className="px-3 py-2 text-left">#</th><th className="px-3 py-2 text-left">Token</th><th className="px-3 py-2 text-left">Launchpad</th><th className="px-3 py-2 text-right">Score</th><th className="px-3 py-2 text-right">Holders</th><th className="px-3 py-2 text-right">Market cap</th></tr></thead>
            <tbody>
              {d.top.slice(0, 5).map((r, i) => (
                <tr key={r.address} className={clsx("border-b border-line/50", r.address === tok && "bg-acc/[0.08]")}>
                  <td className="px-3 py-2 font-mono">{i + 1}</td>
                  <td className="px-3 py-2"><span className="font-medium">{r.symbol}</span>{r.pinned && <span className="ml-2 rounded-full border border-white/10 px-1.5 text-[10px] text-mut">pinned by Boxa</span>}</td>
                  <td className="px-3 py-2 text-mut capitalize">{r.pad}</td>
                  <td className="px-3 py-2 text-right font-mono">{r.score > 0 ? r.score.toFixed(1) : DASH}</td>
                  <td className="px-3 py-2 text-right font-mono">{r.holders.toLocaleString()}</td>
                  <td className="px-3 py-2 text-right font-mono">{usd(r.mcap)}</td>
                </tr>
              ))}
              {f && (f.shown ?? 99) > 5 && (
                <tr className="bg-acc/[0.08]">
                  <td className="px-3 py-2 font-mono">{f.shown ?? DASH}</td>
                  <td className="px-3 py-2 font-medium">{f.symbol}</td>
                  <td className="px-3 py-2 text-mut capitalize">{f.pad}</td>
                  <td className="px-3 py-2 text-right font-mono">{f.score > 0 ? f.score.toFixed(1) : DASH}</td>
                  <td className="px-3 py-2 text-right font-mono">{f.holders.toLocaleString()}</td>
                  <td className="px-3 py-2 text-right font-mono">{usd(f.mcap)}</td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      )}

      {d && (
        <section className="glass space-y-1 p-4">
          <div className="flex items-baseline justify-between text-xs"><span className="font-semibold">Last 24 h · {w}</span><span className="text-mut"><span className="text-acc">━</span> row on Boxa (top = better) · <span className="text-mut">━</span> score · dashed = row 5</span></div>
          <History pts={d.history} />
        </section>
      )}

      <p className="text-[11px] text-mut">Boxa&rsquo;s score, from its own site code: min(weighted volume, ½ market cap) × price-change factor (0.5-2, from the {w === "5m" ? "5-minute" : "1-hour"} bar) × buy-pressure factor (0.5-1.5) × √(holders/100, max 1) × √(market cap/1,200 HYPE, max 1). Zero when that bar had no volume. Paid promotion is switched off on Boxa today.</p>
    </div>
  );
}
