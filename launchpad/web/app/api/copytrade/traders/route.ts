// POST /api/copytrade/traders {owner, signature, chain, at} - the ranked top-traders snapshot
// (lib/server/copytrade/topTraders.json), for the platform owner only: the body must carry the
// owner's signature of tradersMessage(at), signed within the last 12 hours. Anyone else gets 403
// and the list never ships in a public bundle. "Owner" = the platform fee-owner wallet (the …4444
// smart account the owner panels use, verified on Arc like app/api/referral) or PLATFORM_OWNER.
import { PLATFORM_OWNER, verifySignature } from "@/lib/server/verify";
import { PLATFORM_FEE_OWNER, isFeeOwner, recoverSettingSigner } from "@/lib/platformFees";
import { TRADERS_SIG_TTL_MS, tradersMessage } from "@/lib/copytrade/tradersAuth";
import scanned from "@/lib/server/copytrade/topTraders.json";
import { pumpLeaderboard, type LiveTrader } from "@/lib/server/copytrade/leaderboard";
import { traderHistory, type ConsistencyStats } from "@/lib/server/copytrade/history";
import { leaderReplay } from "@/lib/server/leader";
import { readJsonCapped } from "@/lib/server/apiError";

/** The scanned snapshot plus the live all-traders board, as one snapshot: the live windows come
 *  first ("all 24h", "all 7d"), merged by wallet into the scanned traders' byWindow. */
function snapshot() {
  const base = scanned as { asOf: string; method: string; windows?: string[]; traders: { wallet: string; name: string; byWindow?: Record<string, unknown> }[] };
  const live = pumpLeaderboard().get();
  if (!live) return base;
  const byWallet = new Map(base.traders.map((t) => [t.wallet, { ...t, byWindow: { ...(t.byWindow ?? {}) } }]));
  const toStats = (x: LiveTrader, hours: number) => ({
    pnlSol: x.pnlSol, volumeSol: x.volumeSol, roundTrips: x.roundTrips, wins: x.wins, hitRate: x.hitRate, share2x: x.share2x, winSol: x.winSol, lossSol: x.lossSol,
    open: x.open, medianHoldS: x.avgHoldS, medianBuySol: x.avgBuySol, medianMcapSol: null, pumpShare: 1, hoursCovered: hours, score: x.score,
    copyable: !x.bot && (x.avgHoldS ?? 0) >= 10, why: x.bot ? "bot-like: seconds-long holds or hundreds of trades a day" : (x.avgHoldS ?? 0) < 10 ? `holds ~${x.avgHoldS}s: gone before a copy lands` : `~${x.avgHoldS}s average hold, ${Math.round(x.hitRate * 100)}% hit`,
    avgRoi: null, medianRoi: null, roiOnSpent: x.roiOnSpent, bestRoi: null, worstRoi: null, sizes: [], suggest: null, trades: [],
  });
  const hours = Math.round((Date.now() - live.since) / 3_600_000);
  // Consistent windows: backfilled 30-day histories that pass the activity bar, ranked by score × consistency.
  const hist = traderHistory().board();
  const fromHist = (x: ConsistencyStats) => ({
    pnlSol: x.pnlSol, volumeSol: x.volumeSol, roundTrips: x.trips, wins: Math.round((x.hitRate ?? 0) * x.trips), hitRate: x.hitRate, share2x: x.share2x, winSol: 0, lossSol: 0,
    open: 0, medianHoldS: x.avgHoldS, medianBuySol: x.avgBuySol, medianMcapSol: null, pumpShare: 1, hoursCovered: x.coverageDays * 24, score: x.score,
    copyable: (x.avgHoldS ?? 0) >= 10, why: x.why, avgRoi: null, medianRoi: null, roiOnSpent: x.roiOnSpent, bestRoi: null, worstRoi: null, sizes: [], suggest: null, trades: [],
    consistency: { activeDays: x.activeDays, profitDays: x.profitDays, coverageDays: x.coverageDays, requiredDays: x.requiredDays, longestLosingStreak: x.longestLosingStreak, maxDrawdownSol: x.maxDrawdownSol, tradesPerDay: x.tradesPerDay, topDayShare: x.topDayShare, daily: x.daily },
  });
  for (const [win, key] of [["30d", "consistent 30d"], ["7d", "consistent 7d"]] as const) {
    for (const x of hist.windows[win]) {
      const e = byWallet.get(x.wallet) ?? { wallet: x.wallet, name: `${x.wallet.slice(0, 4)}…${x.wallet.slice(-4)}`, byWindow: {} };
      e.byWindow[key] = fromHist(x);
      byWallet.set(x.wallet, e);
    }
  }
  for (const [win, key, h] of [["24h", "all 24h", Math.min(24, hours)], ["7d", "all 7d", Math.min(168, hours)]] as const) {
    for (const x of live.windows[win]) {
      const e = byWallet.get(x.wallet) ?? { wallet: x.wallet, name: `${x.wallet.slice(0, 4)}…${x.wallet.slice(-4)}`, byWindow: {} };
      e.byWindow[key] = toStats(x, h);
      byWallet.set(x.wallet, e);
    }
  }
  return {
    asOf: new Date(live.at).toISOString(), method: base.method,
    windows: [...(hist.tracked ? ["consistent 7d", "consistent 30d"] : []), "all 24h", "all 7d", ...(base.windows ?? [])],
    live: { since: new Date(live.since).toISOString(), coverage: live.coverage, users: live.users, trades: live.trades },
    history: { tracked: hist.tracked, ready: hist.ready, queued: hist.queued },
    traders: [...byWallet.values()],
  };
}

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  // Served by the leader machine only (lib/server/leader.ts): the pump.fun leaderboard and trader history are the leader's own stream and /data snapshots. A no-op on a single machine.
  const replay = leaderReplay(); if (replay) return replay;

  let b: { owner?: unknown; signature?: unknown; chain?: unknown; at?: unknown; picks?: unknown };
  try { b = await readJsonCapped(req, 65_536); } catch { return Response.json({ error: "bad body" }, { status: 400 }); }
  const at = Number(b.at);
  const who = typeof b.owner === "string" ? b.owner.toLowerCase() : "";
  const owner = isFeeOwner(who) && who === PLATFORM_FEE_OWNER.toLowerCase() ? PLATFORM_FEE_OWNER : who === PLATFORM_OWNER.toLowerCase() ? PLATFORM_OWNER : null;
  const short = (a: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "none");
  if (!owner) return Response.json({ error: `owner only: the connected wallet is ${short(who)}, connect ${short(PLATFORM_FEE_OWNER)}` }, { status: 403 });
  if (!Number.isFinite(at) || Math.abs(Date.now() - at) > TRADERS_SIG_TTL_MS) return Response.json({ error: "signature expired (check your computer's clock), sign again" }, { status: 403 });
  // The same offline check the owner fee controls use (recover the personal_sign signer), so it
  // never depends on an RPC; only a smart-account signature (ERC-1271 / 6492) needs the chain.
  const msg = tradersMessage(at);
  const signer = await recoverSettingSigner(msg, b.signature);
  const ok = (signer !== null && signer.toLowerCase() === owner.toLowerCase()) || (await verifySignature(owner, msg, b.signature, "arc-mainnet"));
  if (!ok) {
    console.warn("[copytrade/traders] signature refused", { owner, recovered: signer, sigLen: typeof b.signature === "string" ? b.signature.length : null });
    return Response.json({ error: signer ? `the signature came from ${short(signer.toLowerCase())}, not ${short(owner.toLowerCase())}: sign with the owner wallet` : "the wallet's signature could not be verified (send a screenshot of this message)" }, { status: 403 });
  }
  // `picks`: the page asks for live stats of the owner's chosen wallets (the picks dashboard).
  if (Array.isArray(b.picks)) {
    const ws = b.picks.filter((x): x is string => typeof x === "string" && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x));
    const lb = pumpLeaderboard();
    traderHistory().addPicks(ws);
    return Response.json({ at: Date.now(), history: traderHistory().metricsFor(ws), live: lb.get() ? { since: new Date(lb.get()!.since).toISOString(), coverage: lb.get()!.coverage } : null, stats: lb.statsFor(ws) }, { headers: { "cache-control": "no-store" } });
  }
  return Response.json(snapshot(), { headers: { "cache-control": "no-store" } });
}

/** DEV ONLY (`next dev`): the snapshot without a signature, for checking the page locally. 404 elsewhere. */
export async function GET(req: Request) {
  // Served by the leader machine only (lib/server/leader.ts): the pump.fun leaderboard and trader history are the leader's own stream and /data snapshots. A no-op on a single machine.
  const replay = leaderReplay(); if (replay) return replay;

  if (process.env.NODE_ENV !== "development") return new Response("not found", { status: 404 });
  const picks = new URL(req.url).searchParams.get("picks");
  if (picks !== null) { traderHistory().addPicks(picks.split(",").filter(Boolean)); }
  if (picks !== null) return Response.json({ at: Date.now(), history: traderHistory().metricsFor(picks.split(",").filter(Boolean)), live: null, stats: pumpLeaderboard().statsFor(picks.split(",").filter(Boolean)) }, { headers: { "cache-control": "no-store" } });
  return Response.json(snapshot(), { headers: { "cache-control": "no-store" } });
}
