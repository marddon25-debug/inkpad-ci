import "server-only";
// STARKPad stocks fast lane (design S v2 §5.6, §5.7): the solver PROCESS around the state machine. One leader at a
// time (a lease in the shared store, 10 s, renewed every 3 s), a heartbeat every pass, the kill switch read every
// pass, exponential backoff when a pass fails, and a graceful stop. Under the kill switch the passes keep running:
// the state machine itself stops accepting orders and still finishes (or unwinds) every order that has a purchase.
import { FAST } from "../../starknet/stockFast";
import { K, setKill, type FastBeat, type FastStore } from "./stockFastStore";
import { GAS, burnPerHour, floatPlan, gasPlan, reconcile, refillsToday, runFloatPlan, type FloatExecutor, type GasSample, type LedgerEntry } from "./stockFastFloat";
import { inFlight, pendingOut, solverPass, type FastJob, type PassResult, type SolverEnv, type SolverIo } from "./stockFastSolver";

export const BACKOFF_MIN_MS = 500, BACKOFF_MAX_MS = 30_000;
export const backoffMs = (fails: number) => (fails <= 0 ? 0 : Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** Math.min(fails - 1, 16)));

export interface WorkerDeps {
  now(): number;
  sleep(ms: number): Promise<void>;
  /** take = take or renew; false = another live solver holds it; a throw = the store can't say (treated as false). */
  lease: { take(): Promise<boolean>; drop(): Promise<void> };
  /** A reason = the switch is on. A throw = unread = on (fail closed). */
  killed(): Promise<string | null>;
  pass(): Promise<PassResult>;
  /** Balances, float and gas bookkeeping; returns what the heartbeat publishes. Run every `statsEvery` passes. */
  stats(kill: string | null): Promise<Omit<FastBeat, "at" | "by" | "leader" | "killed">>;
  beat(b: FastBeat): Promise<void>;
  log(row: Record<string, unknown>): void;
  owner: string;
  passMs?: number; statsEvery?: number;
}
export type WorkerExit = "stopped" | "not_leader";
const EMPTY: Omit<FastBeat, "at" | "by" | "leader" | "killed"> = { snUsdc6: null, rhUsdg6: null, strkRaw: null, ethWei: null, buysOff: true, sellsOff: true, buysInFlight: 0, buysByTicker: {}, sellsUnreleased: 0, sellsByTicker: {} };

/** Run until `signal` aborts. A second instance exits at once ("not_leader"); a leader that loses the lease stops
 *  stepping orders until it has it back (it never steps without it). */
export async function runSolver(d: WorkerDeps, signal: AbortSignal): Promise<WorkerExit> {
  const passMs = d.passMs ?? FAST.pollMs, statsEvery = d.statsEvery ?? 10, renewEvery = Math.max(1, Math.floor(FAST.leaderRenewMs / Math.max(1, passMs)));
  if (!(await d.lease.take().catch(() => false))) { d.log({ ev: "exit", why: "another solver holds the lease, or the store can't say" }); return "not_leader"; }
  d.log({ ev: "leader", by: d.owner });
  let pass = 0, fails = 0, waitUntil = 0, leaseAt = d.now(), stats = EMPTY;
  let leader: boolean = true;
  while (!signal.aborted) {
    const t0 = d.now();
    pass++;
    const kill = await d.killed().catch(() => "the kill switch couldn't be read");
    if (pass % renewEvery === 0 || !leader || t0 - leaseAt >= FAST.leaderRenewMs) {
      const had: boolean = leader;
      const got: boolean = await d.lease.take().catch(() => false);
      leader = got;
      if (leader) leaseAt = d.now();
      if (had !== leader) d.log({ ev: leader ? "leader" : "lease_lost", by: d.owner });
    }
    // a lease not renewed within its lifetime is not ours any more, whatever the last answer was
    if (d.now() - leaseAt >= FAST.leaderTtlMs) leader = false;
    if (leader && t0 >= waitUntil) {
      try { await d.pass(); fails = 0; }
      catch (e) { fails++; waitUntil = d.now() + backoffMs(fails); d.log({ ev: "pass_failed", error: String((e as Error)?.message ?? e).slice(0, 160), retry_ms: backoffMs(fails) }); }
    }
    if (pass % statsEvery === 1 || statsEvery === 1) stats = await d.stats(kill).catch(() => ({ ...stats, buysOff: true, sellsOff: true }));
    await d.beat({ at: d.now(), by: d.owner, leader, killed: kill, ...stats }).catch(() => {});
    await d.sleep(Math.max(0, passMs - (d.now() - t0)));
  }
  await d.lease.drop().catch(() => {});
  await d.beat({ at: d.now(), by: d.owner, leader: false, killed: "stopped", ...stats }).catch(() => {});
  d.log({ ev: "stopped", by: d.owner });
  return "stopped";
}

// ───────────────────────────── float and gas bookkeeping (one cycle) ─────────────────────────────

interface Expected { sn6: string; rh6: string; asOf: number; outsideSince: number | null; lastSweepAt: number }
const EXPECTED_KEY = "snf:expected";
const activeJobs = async (store: FastStore): Promise<FastJob[]> => {
  const out: FastJob[] = [];
  for (const id of (await store.get<string[]>(K.active)).v ?? []) { const j = (await store.get<FastJob>(K.job(id))).v; if (j) out.push(j); }
  return out;
};
/** Read the hot balances, reconcile them with the ledger (a shortfall above $1 alarms, above $25 kills; a surplus only
 *  moves the expectation), plan rebalances, sweeps and gas refills, and return the heartbeat's numbers. Transfers are
 *  executed only with STOCK_FAST_EXECUTE_TRANSFERS=1 and an executor; otherwise they are logged as planned. */
export async function floatCycle(io: SolverIo, _env: SolverEnv, kill: string | null, exec?: FloatExecutor): Promise<Omit<FastBeat, "at" | "by" | "leader" | "killed">> {
  const now = io.now();
  const [sn, rh, jobs] = await Promise.all([io.snBalances().catch(() => null), io.rhBalances().catch(() => null), activeJobs(io.store).catch(() => [] as FastJob[])]);
  const fly = inFlight(jobs);
  const ledger = (await io.store.get<LedgerEntry[]>(K.ledger).catch(() => ({ v: null }))).v ?? [];
  // gas burn rate from the solver's own readings (one per stats cycle, an hour kept), refills from the ledger
  let burn = { strk: 0n, eth: 0n };
  if (sn && rh) {
    const samples = await io.store.mutate<GasSample[], GasSample[]>(K.gasSamples, () => [], (cur) => { const next = [...cur.filter((x) => now - x.at <= 3_600_000), { at: now, strk: String(sn.strk), eth: String(rh.eth) }].slice(-720); return { next, result: next }; }).catch(() => [] as GasSample[]);
    burn = burnPerHour(samples, now);
  }
  const refills = refillsToday(ledger, now);
  const gas = gasPlan({ strk: sn?.strk ?? null, eth: rh?.eth ?? null, strkBurnHour: burn.strk, ethBurnHour: burn.eth, strkRefillsToday: refills.strk, ethRefillsToday: refills.eth, killed: !!kill });
  const out = { snUsdc6: sn ? String(sn.usdc6) : null, rhUsdg6: rh ? String(rh.usdg6) : null, strkRaw: sn ? String(sn.strk) : null, ethWei: rh ? String(rh.eth) : null, buysOff: gas.buysOff, sellsOff: gas.sellsOff, ...fly, strkBurnHour: String(burn.strk), ethBurnHour: String(burn.eth), strkRefills: refills.strk, ethRefills: refills.eth };
  if (!sn || !rh) return { ...out, buysOff: true, sellsOff: true };
  const prev = (await io.store.get<Expected>(EXPECTED_KEY).catch(() => ({ v: null }))).v;
  let expSn = prev ? BigInt(prev.sn6) : sn.usdc6, expRh = prev ? BigInt(prev.rh6) : rh.usdg6;
  if (prev) for (const e of ledger) if (e.at > prev.asOf && e.at <= now) { expSn += BigInt(e.usdc6); expRh += BigInt(e.usdg6); }
  const pend = pendingOut(jobs);
  const a = reconcile({ expected6: expSn, actual6: sn.usdc6, pendingOut6: pend.sn6 }), b = reconcile({ expected6: expRh, actual6: rh.usdg6, pendingOut6: pend.rh6 });
  for (const [side, r] of [["Starknet USDC", a], ["Robinhood USDG", b]] as const) {
    if (r.surplus6 > 0n && prev) io.log({ ev: "unsolicited_credit", side, amount6: String(r.surplus6) });
    if (r.action === "none") continue;
    io.log({ ev: "float_shortfall", side, shortfall6: String(r.shortfall6), action: r.action });
    await io.alarm({ key: `fast:ledger:${side}`, level: "page", text: `Fast lane: ${side} is ${r.shortfall6} (raw, 6 dp) under the ledger.` }).catch(() => {});
    if (r.action === "kill") await setKill(io.store, `${side} is short of the ledger by more than $25`, "solver", now).catch(() => {});
  }
  const owedSn = jobs.filter((j) => j.side === "buy" && ["LOCKED", "SIGNED", "FILL_SENT"].includes(j.state)).reduce((x, j) => x + BigInt(j.amountIn), 0n);
  const plan = floatPlan({ sn6: sn.usdc6 + owedSn, rh6: rh.usdg6, moving: null, outsideSince: prev?.outsideSince ?? null, ordersInTransit: fly.buysInFlight + fly.sellsUnreleased, lastSweepAt: prev?.lastSweepAt ?? 0, killed: !!kill, now });
  const ran = await runFloatPlan([...plan.actions, ...gas.actions], { log: io.log, alarm: io.alarm, exec });
  const swept = ran.some((r) => r.type === "sweep" && r.outcome === "executed");
  await io.store.set<Expected>(EXPECTED_KEY, { sn6: String(a.expected6), rh6: String(b.expected6), asOf: now, outsideSince: plan.outsideSince, lastSweepAt: swept ? now : prev?.lastSweepAt ?? 0 }).catch(() => {});
  return out;
}
export { GAS };

/** The live worker's parts: refuses to exist unless both flags are on and the pinned files are filled. */
export async function liveWorkerDeps(log: (row: Record<string, unknown>) => void): Promise<WorkerDeps> {
  const live = await import("./stockFastLive");
  const lease = await import("./stockRouteBLease");
  const env = live.fastEnv();
  if (!env) throw new Error("The fast lane is off (STARKNET_STOCK_FAST, NEXT_PUBLIC_STARKNET_STOCKS_FAST, STARKNET_STOCK_ROUTE_B) or lib/starknet/stockFast.json is not filled.");
  const conflict = live.keyConflict();
  if (conflict) throw new Error(conflict);
  const io = live.liveSolverIo(env, { log, alarm: async (a) => log({ ev: "alarm", ...a }) });
  return {
    now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    lease: { take: () => lease.takeLease("fast:leader", FAST.leaderTtlMs, { owner: live.OWNER }), drop: () => lease.dropLease("fast:leader", { owner: live.OWNER }) },
    killed: live.liveKill,
    // the order path's pass, then (instant mode pinned and this process holding the inventory role) the inventory pass
    pass: async () => {
      const r = await solverPass(io, env);
      const inv = live.liveInventoryIo(env, io);
      const band = live.liveBandIo(env, io);
      if (band) await (await import("./stockFastBand")).bandPass(band).then((x) => { if (x.set.length) log({ ev: "band_pass", ...x }); }, () => {});
      if (inv) await (await import("./stockFastInventory")).inventoryPass(inv).then((x) => { if (x.started.length || x.advanced.length || x.moved.length || x.mismatches.length) log({ ev: "inventory_pass", ...x }); }, (e) => log({ ev: "inventory_pass_failed", error: String((e as Error)?.message ?? e).slice(0, 160) }));
      return r;
    },
    stats: (kill) => floatCycle(io, env, kill, live.liveFloatExecutor()),
    beat: (b) => io.store.set(K.beat, b, 3_600),
    log, owner: live.OWNER,
  };
}
