"use client";
// Top pump.fun traders worth copying: a ranked snapshot (lib/server/copytrade/topTraders.json, served
// to the platform owner only by app/api/copytrade/traders) of wallets
// from public leaderboards, re-measured on chain - realized P&L, hit rate, hold time, the market cap
// they buy at and how much of it is pump curve / PumpSwap (the only venues the copier copies).
// One click follows a wallet with the default settings.
import { Fragment, useMemo, useState } from "react";
import clsx from "clsx";
import { copyEngine, type EngineView } from "@/lib/client/copytrade/engine";
import { ProfileLinks } from "@/components/copytrade/Plays";

export interface TopTrader {
  wallet: string;
  name: string;
  source: string;
  pnlSol: number;
  hitRate: number | null;
  roundTrips: number;
  wins: number;
  winSol: number;
  lossSol: number;
  open: number;
  medianHoldS: number | null;
  medianBuySol: number | null;
  medianMcapSol: number | null;
  pumpShare: number;
  hoursCovered: number;
  copyable: boolean;
  why: string;
  leaderboard?: { daySol?: number; weekSol?: number; monthSol?: number };
  /** ROI per closed trade (pnl / SOL spent): median, equal-weight average (what fixed-size copies
   *  would earn before slippage), size-weighted, best and worst. */
  medianRoi: number | null;
  avgRoi: number | null;
  roiOnSpent: number | null;
  bestRoi: number | null;
  worstRoi: number | null;
  /** ROI grouped by how much SOL the trader put into the coin, and the "ignore buys under" floor
   *  from which their trades were profitable (null = no size range was). */
  sizes: { label: string; min: number; n: number; avgRoi: number; hit: number; pnlSol: number }[];
  suggest: { minTargetSol: number; n: number; avgRoi: number } | null;
  /** Day-by-day consistency (lib/server/copytrade/history.ts), on the "consistent" windows. */
  consistency?: Consistency;
  /** Up to 90 days of realized P&L by UTC day (scripts' daily90 job), when measured. */
  history?: {
    fromDay: string; toDay: string; coveredDays: number; truncated: boolean;
    daily: { day: string; pnlSol: number; closed: number; wins: number }[];
    totals: { pnlSol: number; greenDays: number; redDays: number; flatDays: number; bestDay: { day: string; pnlSol: number } | null; worstDay: { day: string; pnlSol: number } | null; longestGreenStreak: number; longestRedStreak: number; avgRoi: number | null; hitRate: number | null; trades: number };
  };
  trades: { mint: string; spentSol: number; pnlSol: number; roi: number | null; holdS: number | null; venue: string | null }[];
  /** SOL traded in the window (closed buys + sells + open buys). */
  volumeSol?: number;
  /** Share of closed trades that at least doubled (ROI ≥ +100%): the "right calls". */
  share2x?: number;
  /** Great-trader score: realized P&L × (0.4 + hit rate) × (1 + 2 × share ≥2x) × log10(10 + volume); 0 when it lost. */
  score?: number;
}
/** A wallet as the snapshot stores it: stats per scan window ("24h", "7d"). */
type StoredTrader = Pick<TopTrader, "wallet" | "name" | "source" | "leaderboard"> & { byWindow?: Record<string, Omit<TopTrader, "wallet" | "name" | "source" | "leaderboard">> } & Partial<TopTrader>;
export interface Consistency { activeDays: number; profitDays: number; coverageDays: number; requiredDays: number; longestLosingStreak: number; maxDrawdownSol: number; tradesPerDay: number | null; topDayShare: number | null; daily: { day: string; pnl: number; trips: number; active: boolean }[] }

/** Daily realized P&L as bars (green up, red down, grey idle), height ∝ |P&L|. */
export function DayBars({ daily, h = 28 }: { daily: Consistency["daily"]; h?: number }) {
  const max = Math.max(1e-9, ...daily.map((d) => Math.abs(d.pnl)));
  const W = 5, G = 1;
  return (
    <svg width={daily.length * (W + G)} height={h} className="max-w-full" role="img" aria-label="Daily P&L">
      <line x1={0} x2={daily.length * (W + G)} y1={h / 2} y2={h / 2} stroke="currentColor" strokeOpacity={0.15} />
      {daily.map((d, i) => {
        const bh = d.active ? Math.max(1.5, (Math.abs(d.pnl) / max) * (h / 2 - 1)) : 1;
        return (
          <rect key={d.day} x={i * (W + G)} width={W} y={d.pnl >= 0 ? h / 2 - bh : h / 2} height={bh} rx={1} className={!d.active ? "fill-white/15" : d.pnl > 0 ? "fill-up" : d.pnl < 0 ? "fill-danger" : "fill-white/30"}>
            <title>{`${d.day}: ${d.active ? `${d.pnl >= 0 ? "+" : ""}${d.pnl.toFixed(2)} SOL, ${d.trips} closed` : "no trades"}`}</title>
          </rect>
        );
      })}
    </svg>
  );
}
/** Active / profitable days, streak, drawdown, pace: the consistency cell. */
export function ConsistencyCell({ c }: { c: Consistency }) {
  return (
    <div className="text-[11px]">
      <DayBars daily={c.daily} />
      <div className="font-mono"><span className="text-white">{c.activeDays}/{c.coverageDays}</span> active · <span className="text-up">{c.profitDays} green</span></div>
      <div className="font-mono text-mut">losing run {c.longestLosingStreak}d · max DD {c.maxDrawdownSol.toFixed(1)} · {c.tradesPerDay ?? "-"}/day{c.topDayShare !== null && c.topDayShare > 0.5 ? ` · best day ${Math.round(c.topDayShare * 100)}%` : ""}</div>
    </div>
  );
}

export interface TopTradersSnapshot {
  asOf: string; method: string; windows?: string[]; traders: StoredTrader[];
  /** The all-traders board streamed on the server (lib/server/copytrade/leaderboard.ts). */
  live?: { since: string; coverage: number; users: number; trades: number };
  history?: { tracked: number; ready: number; queued: number };
}
const WIN_LABEL: Record<string, string> = { "consistent 30d": "Consistent · 30d", "consistent 7d": "Consistent · 7d",  "all 24h": "All pump.fun · 24h", "all 7d": "All pump.fun · 7d", "7d": "Scanned · 7d", "24h": "Scanned · 24h" };

type Key = "rank" | "score" | "volumeSol" | "share2x" | "pnlSol" | "avgRoi" | "medianRoi" | "hitRate" | "roundTrips" | "medianHoldS" | "medianMcapSol" | "pumpShare";
const pct = (r: number | null | undefined) => (r === null || r === undefined || !Number.isFinite(r) ? "-" : `${r >= 0 ? "+" : ""}${Math.round(r * 100)}%`);
const tone = (r: number | null | undefined) => (r === null || r === undefined ? "" : r >= 0 ? "text-up" : "text-danger");
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const hold = (s: number | null) => (s === null ? "-" : s < 90 ? `${Math.round(s)}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
const num = (v: number | null | undefined, dp = 1) => (v === null || v === undefined || !Number.isFinite(v) ? "-" : v.toFixed(dp));

export function TopTraders({ v, snap: SNAP }: { v: EngineView; snap: TopTradersSnapshot }) {
  const e = copyEngine();
  const windows = SNAP.windows?.length ? SNAP.windows : [""];
  const [win, setWin] = useState(windows[0]);
  const [sort, setSort] = useState<{ k: Key; desc: boolean }>({ k: "score", desc: true });
  const [showAll, setShowAll] = useState(false);
  const [onlyCopyable, setOnlyCopyable] = useState(true);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const following = new Set(v.targets.map((t) => t.wallet));
  const watching = new Set(v.watch.wallets.map((w) => w.wallet));
  /** What a watched row shows on hover: this window's numbers, as of the snapshot. */
  const statsOf = (t: TopTrader) => `${WIN_LABEL[win] ?? win} as of ${SNAP.asOf.slice(0, 16).replace("T", " ")} UTC: ${t.roundTrips} trips · P&L ${t.pnlSol >= 0 ? "+" : ""}${num(t.pnlSol, 1)} SOL · ROI ${pct(t.roiOnSpent)} · hit ${t.hitRate === null ? "-" : `${Math.round(t.hitRate * 100)}%`} · 2x+ ${t.share2x === undefined ? "-" : `${Math.round(t.share2x * 100)}%`} · hold ${hold(t.medianHoldS)} · vol ${num(t.volumeSol, 0)} SOL`;
  const watch = (list: TopTrader[]) => {
    setErr("");
    let added = 0;
    for (const t of list) {
      if (watching.has(t.wallet)) continue;
      try { e.addWatch(t.wallet, t.name.slice(0, 32), { group: "Leaderboard picks", stats: statsOf(t) }); added++; }
      catch (x) { setErr((x as Error).message); break; }
    }
    return added;
  };
  const rows = useMemo(() => {
    // The chosen window's stats, ranked by score; rank stays the score rank whatever the sort.
    const flat = SNAP.traders.flatMap((t) => {
      const w = win ? t.byWindow?.[win] : undefined;
      if (win && !w) return [];
      return [{ ...t, ...(w ?? {}) } as TopTrader];
    }).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).map((t, i) => ({ ...t, rank: i + 1 }));
    let list = flat.filter((t) => !onlyCopyable || t.copyable);
    if (sort.k !== "rank" && sort.k !== "score") {
      const val = (t: TopTrader) => (t[sort.k as keyof TopTrader] as number | null) ?? -Infinity;
      list = [...list].sort((a, b) => (sort.desc ? val(b) - val(a) : val(a) - val(b)));
    } else if (!sort.desc === (sort.k === "score")) list = [...list].reverse();
    return showAll ? list : list.slice(0, 20);
  }, [sort, onlyCopyable, SNAP, win, showAll]);
  const th = (k: Key, label: string) => (
    <th className="py-1 pr-3 font-normal">
      <button className={clsx("hover:text-white", sort.k === k && "text-white")} onClick={() => setSort((s) => ({ k, desc: s.k === k ? !s.desc : k !== "rank" && k !== "medianMcapSol" }))}>
        {label}{sort.k === k ? (sort.desc ? " ↓" : " ↑") : ""}
      </button>
    </th>
  );
  // UTC, so the server's render matches the browser's (a locale date would not hydrate).
  const asOf = `${SNAP.asOf.slice(0, 16).replace("T", " ")} UTC`;
  return (
    <section className="glass mb-5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display text-lg font-semibold text-white">Great pump.fun traders</h2>
        <div className="flex flex-wrap items-center gap-3">
          {windows.length > 1 && (
            <div className="flex gap-1" role="group" aria-label="Window">
              {windows.map((w) => <button key={w} className={clsx("btn btn-sm", w === win ? "btn-violet" : "btn-ghost")} onClick={() => setWin(w)}>{WIN_LABEL[w] ?? w}</button>)}
            </div>
          )}
          <label className="flex items-center gap-2 text-[12px] text-mut"><input type="checkbox" checked={showAll} onChange={(x) => setShowAll(x.target.checked)} /> All, not top 20</label>
        <label className="flex items-center gap-2 text-[12px] text-mut">
          <input type="checkbox" checked={onlyCopyable} onChange={(x) => setOnlyCopyable(x.target.checked)} /> Copyable only
        </label>
        <button className="btn btn-ghost btn-sm" title="Add every wallet in this list to the copytrade watch list (alerts only, nothing is copied)" onClick={() => watch(rows)}>Watch all shown</button>
        </div>
      </div>
      {win.startsWith("consistent") && (
        <p className="mt-2 text-[12px] text-white">
          Consistent traders only: each wallet&apos;s own pump.fun trades over up to 30 days (backfilled from chain, then followed live), ranked by the great-trader score × consistency (profitable share of active days × share of the window it traded), with a penalty when one day made over half the profit. Needs activity on ≥5 of 7 / ≥20 of 30 days, ≥5 / ≥10 closed trades and a profit; others are left out as not enough history.
          {SNAP.history ? ` ${SNAP.history.ready} of ${SNAP.history.tracked} candidates backfilled${SNAP.history.queued ? `, ${SNAP.history.queued} queued` : ""}.` : ""}
        </p>
      )}
      {SNAP.live && win.startsWith("all") && (
        <p className="mt-2 text-[12px] text-white">
          Every pump.fun trader (bonding curve + PumpSwap, SOL pairs) streamed live since {SNAP.live.since.slice(0, 16).replace("T", " ")} UTC: {SNAP.live.trades.toLocaleString("en-US")} trades by {SNAP.live.users.toLocaleString("en-US")} wallets, ~{Math.round(SNAP.live.coverage * 100)}% of slots seen (the keyless stream drops some). Ranked: wallets with 5+ closed round trips and a profit in the window.
        </p>
      )}
      <p className="hint mt-1">
        Ranked by a great-trader score: realized profit that came from many right calls (hit rate, share of trades that at least doubled) and real pump.fun volume; a wallet that lost money in the window scores 0. Measured on chain from each wallet&apos;s own transactions ({SNAP.method}), as of {asOf}. P&amp;L is realized SOL on coins bought and sold in the window, fees included; open bags are not counted as wins. ROI per trade = that coin&apos;s P&amp;L ÷ SOL spent on it. Avg ROI weighs every trade equally, which is what fixed-size copies earn before their own slippage; &quot;on size&quot; weighs by what the trader spent. Copy sizes = from which of their position sizes their trades paid; Follow sets your &quot;Ignore buys under&quot; filter to it (the filter reads each buy, the size groups the whole position, so it is a guide). Copyable = trades low-cap pump coins on the curve or PumpSwap and holds long enough for a copy landing a few slots later. Past results say nothing certain about the next trade.
      </p>
      {err && <p className="mt-2 text-[12px] text-danger">{err}</p>}
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-[1400px] text-[13px]">
          <thead className="text-left text-mut">
            <tr>
              {th("rank", "#")}
              <th className="py-1 pr-3 font-normal">Trader</th>
              {th("score", "Score")}
              {th("pnlSol", "P&L (SOL)")}
              {th("volumeSol", "Volume (SOL)")}
              {th("share2x", "2x+ calls")}
              {th("avgRoi", "Avg ROI / trade")}
              {th("medianRoi", "Median ROI")}
              <th className="py-1 pr-3 font-normal">Copy sizes</th>
              {th("hitRate", "Hit rate")}
              {th("roundTrips", "Trades")}
              <th className="py-1 pr-3 font-normal">Won / lost</th>
              {th("medianHoldS", "Hold")}
              <th className="py-1 pr-3 font-normal">Buy size</th>
              {th("medianMcapSol", "Buy mcap")}
              {th("pumpShare", "Pump venue")}
              <th className="py-1 pr-3 font-normal">Consistency (daily P&amp;L)</th>
              <th className="py-1 pr-3 font-normal">Leaderboard 7d / 30d</th>
              <th className="py-1 pr-3 font-normal">Copy?</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (<Fragment key={t.wallet}>
              <tr className="border-t border-white/5 align-top">
                <td className="py-2 pr-3 text-mut">{t.rank}</td>
                <td className="pr-3">
                  <div className="text-white">{t.name}</div>
                  <a className="font-mono text-[11px] text-mut hover:text-white" href={`https://pump.fun/profile/${t.wallet}`} target="_blank" rel="noreferrer">{short(t.wallet)}</a>
                  <div><ProfileLinks wallet={t.wallet} /></div>
                </td>
                <td className="pr-3 font-mono text-white">{num(t.score, 0)}</td>
                <td className={clsx("pr-3 font-mono", t.pnlSol >= 0 ? "text-up" : "text-danger")}>{t.pnlSol >= 0 ? "+" : ""}{num(t.pnlSol, 2)}<div className="text-[11px] text-mut">{num(t.hoursCovered, 0)}h scanned</div></td>
                <td className="pr-3 font-mono">{num(t.volumeSol, 0)}</td>
                <td className="pr-3 font-mono">{t.share2x === undefined ? "-" : `${Math.round(t.share2x * 100)}%`}<div className="text-[11px] text-mut">{t.share2x === undefined ? "" : `${Math.round(t.share2x * t.roundTrips)} of ${t.roundTrips}`}</div></td>
                <td className={clsx("pr-3 font-mono", tone(t.avgRoi))}>{pct(t.avgRoi)}<div className="text-[11px] text-mut">on size {pct(t.roiOnSpent)}</div></td>
                <td className={clsx("pr-3 font-mono", tone(t.medianRoi))}>{pct(t.medianRoi)}<div className="text-[11px] text-mut"><span className="text-up">{pct(t.bestRoi)}</span> / <span className="text-danger">{pct(t.worstRoi)}</span></div></td>
                <td className="pr-3 text-[12px]">{t.suggest
                  ? <><span className="text-up">their {t.suggest.minTargetSol > 0 ? `${t.suggest.minTargetSol}+ SOL` : "every"} buys</span><div className="text-[11px] text-mut">{pct(t.suggest.avgRoi)} avg on {t.suggest.n}</div></>
                  : <span className="text-danger">no size profitable</span>}</td>
                <td className="pr-3 font-mono">{t.hitRate === null ? "-" : `${Math.round(t.hitRate * 100)}%`}<div className="text-[11px] text-mut">{t.wins}/{t.roundTrips}</div></td>
                <td className="pr-3 font-mono">{t.roundTrips}{t.open ? <div className="text-[11px] text-mut">{t.open} open</div> : null}</td>
                <td className="pr-3 font-mono text-[12px]"><span className="text-up">+{num(t.winSol, 1)}</span> / <span className="text-danger">{num(t.lossSol, 1)}</span></td>
                <td className="pr-3 font-mono">{hold(t.medianHoldS)}</td>
                <td className="pr-3 font-mono">{num(t.medianBuySol, 2)}</td>
                <td className="pr-3 font-mono">{t.medianMcapSol === null ? "-" : `${Math.round(t.medianMcapSol)} SOL`}</td>
                <td className="pr-3 font-mono">{Math.round(t.pumpShare * 100)}%</td>
                <td className="pr-3 font-mono text-[12px]">{t.consistency ? <ConsistencyCell c={t.consistency} /> : t.history ? <>
                  <span className={tone(t.history.totals.pnlSol)}>{t.history.totals.pnlSol >= 0 ? "+" : ""}{num(t.history.totals.pnlSol, 0)} SOL</span>
                  <div className="text-[11px]"><span className="text-up">{t.history.totals.greenDays} up</span> · <span className="text-danger">{t.history.totals.redDays} down</span></div>
                  <div className="text-[11px] text-mut">{t.history.coveredDays}d{t.history.truncated ? " (capped)" : ""}</div>
                </> : <span className="text-mut" title="Not measured yet">-</span>}</td>
                <td className="pr-3 font-mono text-[12px] text-mut">{t.leaderboard?.weekSol !== undefined ? num(t.leaderboard.weekSol, 0) : "-"} / {t.leaderboard?.monthSol !== undefined ? num(t.leaderboard.monthSol, 0) : "-"}</td>
                <td className="pr-3 text-[12px]"><span className={clsx("chip", t.copyable ? "chip-ok" : "chip-warn")}>{t.copyable ? "yes" : "no"}</span><div className="mt-1 max-w-[220px] text-[11px] text-mut">{t.why}</div></td>
                <td className="py-1 text-right">
                  {t.trades.length > 0 && <button className="btn btn-ghost btn-sm mb-1 mr-1" onClick={() => setOpen(open === t.wallet ? null : t.wallet)}>{open === t.wallet ? "Hide trades" : `Trades (${t.trades.length})`}</button>}
                  {watching.has(t.wallet) ? <span className="chip chip-mut mb-1 mr-1">watching</span> : <button className="btn btn-ghost btn-sm mb-1 mr-1" title="Add to the copytrade watch list: alerts on their buys, nothing copied" onClick={() => watch([t])}>Watch</button>}
                  {following.has(t.wallet) ? <span className="chip chip-mut">following</span> : (
                    <button className="btn btn-sm btn-primary" title={t.suggest?.minTargetSol ? `Follows with "Ignore buys under" = ${t.suggest.minTargetSol} SOL` : undefined} onClick={() => { try { setErr(""); e.addTarget(t.wallet, t.name.slice(0, 32)); if (t.suggest?.minTargetSol) e.updateTarget(t.wallet, { minTargetSol: t.suggest.minTargetSol }); } catch (x) { setErr((x as Error).message); } }}>{t.suggest?.minTargetSol ? `Follow ${t.suggest.minTargetSol}+ SOL` : "Follow"}</button>
                  )}
                </td>
              </tr>
              {open === t.wallet && (
                <tr className="bg-black/20">
                  <td colSpan={20} className="px-3 py-2">
                    {t.history && <History h={t.history} />}
                    <table className="mb-3 text-[12px]">
                      <thead className="text-left text-mut"><tr>{["Their size on the coin", "Trades", "Avg ROI", "Hit rate", "P&L", ""].map((h) => <th key={h} className="py-1 pr-4 font-normal">{h}</th>)}</tr></thead>
                      <tbody>
                        {t.sizes.map((b) => {
                          const good = b.n >= 3 && b.avgRoi > 0;
                          return (
                            <tr key={b.label} className="border-t border-white/5">
                              <td className="py-1 pr-4 font-mono">{b.label}</td>
                              <td className="pr-4 font-mono">{b.n}</td>
                              <td className={clsx("pr-4 font-mono", tone(b.avgRoi))}>{pct(b.avgRoi)}</td>
                              <td className="pr-4 font-mono">{Math.round(b.hit * 100)}%</td>
                              <td className={clsx("pr-4 font-mono", tone(b.pnlSol))}>{b.pnlSol >= 0 ? "+" : ""}{num(b.pnlSol, 2)}</td>
                              <td><span className={clsx("chip", b.n < 3 ? "chip-mut" : good ? "chip-ok" : "chip-warn")}>{b.n < 3 ? "too few" : good ? "copy" : "skip"}</span></td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                    <div className="max-h-72 overflow-y-auto">
                      <table className="w-full text-[12px]">
                        <thead className="text-left text-mut"><tr>{["Coin", "Spent", "P&L", "ROI", "Held", "Venue"].map((h) => <th key={h} className="py-1 pr-3 font-normal">{h}</th>)}</tr></thead>
                        <tbody>
                          {t.trades.map((x) => (
                            <tr key={x.mint} className="border-t border-white/5">
                              <td className="py-1 pr-3 font-mono"><a className="hover:text-white" href={`https://pump.fun/coin/${x.mint}`} target="_blank" rel="noreferrer">{short(x.mint)}</a></td>
                              <td className="pr-3 font-mono">{num(x.spentSol, 3)} SOL</td>
                              <td className={clsx("pr-3 font-mono", tone(x.pnlSol))}>{x.pnlSol >= 0 ? "+" : ""}{num(x.pnlSol, 3)}</td>
                              <td className={clsx("pr-3 font-mono", tone(x.roi))}>{pct(x.roi)}</td>
                              <td className="pr-3 font-mono">{hold(x.holdS)}</td>
                              <td className="pr-3 text-mut">{x.venue === "pumpswap" ? "PumpSwap" : x.venue === "pump" ? "curve" : x.venue ?? "-"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>))}
            {rows.length === 0 && <tr><td colSpan={20} className="py-3 text-mut">No trader in this snapshot passes the copyable filter.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** 90-day view: one bar per UTC day (green up, red down, height ∝ |P&L|), and the day counts. */
function History({ h }: { h: NonNullable<TopTrader["history"]> }) {
  const max = Math.max(1e-9, ...h.daily.map((d) => Math.abs(d.pnlSol)));
  const W = 4, GAP = 1, H = 60;
  const t = h.totals;
  return (
    <div className="mb-3">
      <div className="mb-1 flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
        <span>{h.fromDay} → {h.toDay} ({h.coveredDays} days{h.truncated ? ", trade cap hit" : ""})</span>
        <span className={tone(t.pnlSol)}>P&amp;L {t.pnlSol >= 0 ? "+" : ""}{num(t.pnlSol, 1)} SOL</span>
        <span className="text-up">{t.greenDays} profitable days</span>
        <span className="text-danger">{t.redDays} losing days</span>
        {t.flatDays > 0 && <span className="text-mut">{t.flatDays} flat</span>}
        {t.bestDay && <span>best {t.bestDay.day} <span className="text-up">+{num(t.bestDay.pnlSol, 1)}</span></span>}
        {t.worstDay && <span>worst {t.worstDay.day} <span className="text-danger">{num(t.worstDay.pnlSol, 1)}</span></span>}
        <span className="text-mut">streaks: {t.longestGreenStreak} up / {t.longestRedStreak} down</span>
        {t.hitRate !== null && <span className="text-mut">hit {Math.round(t.hitRate * 100)}% · avg ROI {pct(t.avgRoi)} · {t.trades} trades</span>}
      </div>
      <svg width={h.daily.length * (W + GAP)} height={H} className="max-w-full" role="img" aria-label="Daily P&L">
        <line x1={0} x2={h.daily.length * (W + GAP)} y1={H / 2} y2={H / 2} stroke="currentColor" strokeOpacity={0.2} />
        {h.daily.map((d, i) => {
          const bh = Math.max(1, (Math.abs(d.pnlSol) / max) * (H / 2 - 2));
          return (
            <rect key={d.day} x={i * (W + GAP)} width={W} y={d.pnlSol >= 0 ? H / 2 - bh : H / 2} height={bh} rx={1}
              className={d.pnlSol > 0 ? "fill-up" : d.pnlSol < 0 ? "fill-danger" : "fill-white/20"}>
              <title>{`${d.day}: ${d.pnlSol >= 0 ? "+" : ""}${d.pnlSol.toFixed(2)} SOL, ${d.wins}/${d.closed} closed trades won`}</title>
            </rect>
          );
        })}
      </svg>
    </div>
  );
}
