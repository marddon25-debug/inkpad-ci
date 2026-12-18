import "server-only";
import { STRK, USDC } from "../../starknet/constants";
import { STARKPAD_TOKEN } from "../../starknet/featuredScrub";
import { starkpadRouterConfigured } from "../../starknet/aggregator";
import { recordProbe, routeHealth, ROUTE, type HealthEvent } from "../../starknet/routeHealth";
import { avnuBenchedForMs, noteAvnuAnswered, noteAvnuRefused } from "./avnuBench";
import { AVNU_API, EKUBO_QUOTER_API } from "./prices";
import { selector, snBackground, snNodeAnswered, snNodeRefused, starknetNodesConfigured } from "./rpc";

/**
 * STARKPad swap watchdog (owner rule: swaps and quotes must never fail). Once a minute, in the background lane, every
 * quote route is probed alone: each Starknet RPC node, AVNU's quote API, Ekubo's quoter and pool index, the StarkPad
 * Router's pathfinder, and the whole planner end to end (STRK -> USDC, STRK -> $STARKPAD). Each answer goes to
 * lib/starknet/routeHealth.ts: two failures in a row bench the route and routing skips it (rpc.ts orders a benched
 * node last, the AVNU gate (avnuGate.ts, where the tree has it) answers a local 429, starkpadRouter() is null,
 * ekuboPools keeps its cached pools); one good probe unbenches it. This file needs neither the gate nor any hook in
 * aggregator / swap / router / prices: without them a benched AVNU is only logged and shown in the stats.
 * Every bench / unbench is logged ([sn-swap-watchdog]); an end-to-end quote failing is logged as
 * an error. Read-only: quotes and starknet_call only, nothing is signed or sent. SWAP_WATCHDOG=0 turns it off.
 */
export const WATCH_EVERY_MS = 60_000;
const PROBE_MS = 6_000;

export type Probe = { route: string; run: () => Promise<unknown>; onPass?: (ms: number) => void; onFail?: () => void; skip?: () => boolean };

const timed = <T,>(p: Promise<T>, ms: number): Promise<T> => {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => { t = setTimeout(() => rej(new Error(`no answer in ${ms} ms`)), ms); })]).finally(() => clearTimeout(t));
};
const getJson = async (url: string, init?: RequestInit) => {
  const r = await fetch(url, { cache: "no-store", ...init, signal: AbortSignal.timeout(PROBE_MS) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
};
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what); };

/** The routes probed every minute. */
export function defaultProbes(): Probe[] {
  const out: Probe[] = [];
  const balanceOf = selector("balance_of");
  for (const url of starknetNodesConfigured()) {
    if (/^http:\/\//.test(url)) continue; // a local fork: not a route to bench
    out.push({
      route: ROUTE.rpc(url),
      run: async () => {
        const j = await getJson(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "starknet_call", params: { request: { contract_address: STRK.address, entry_point_selector: balanceOf, calldata: [STRK.address] }, block_id: "latest" } }) });
        need(Array.isArray(j?.result), j?.error ? `rpc ${j.error.code} ${String(j.error.message).slice(0, 60)}` : "no result");
      },
      onPass: (ms) => snNodeAnswered(url, ms),
      onFail: () => snNodeRefused(url),
    });
  }
  const tenStrk = 10n * 10n ** 18n;
  out.push({
    route: ROUTE.avnu,
    // AVNU asked this server to wait (429 + Retry-After, seen by this probe or by the request gate): the watchdog
    // adds no request to that wait
    skip: () => avnuBenchedForMs() > 0,
    run: async () => {
      const q = new URLSearchParams({ sellTokenAddress: STRK.address, buyTokenAddress: USDC.address, sellAmount: "0x" + tenStrk.toString(16), size: "1" });
      const r = await fetch(`${AVNU_API}/swap/v3/quotes?${q}`, { cache: "no-store", signal: AbortSignal.timeout(PROBE_MS) });
      if (r.status === 429) noteAvnuRefused(r.headers.get("retry-after"));
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      need(Array.isArray(j) && BigInt(j[0]?.buyAmount ?? 0) > 0n, "no quote");
      noteAvnuAnswered();
    },
  });
  out.push({
    route: ROUTE.ekuboQuoter,
    run: async () => {
      const j = await getJson(`${EKUBO_QUOTER_API}/${tenStrk}/${STRK.address}/${USDC.address}`);
      need(BigInt(j?.total_calculated ?? 0) > 0n, "no quote");
    },
  });
  out.push({
    route: ROUTE.ekuboIndex,
    run: async () => {
      const [a, b] = BigInt(STRK.address) < BigInt(USDC.address) ? [STRK.address, USDC.address] : [USDC.address, STRK.address];
      const j = await getJson(`https://prod-api.ekubo.org/pair/23448594291968334/${a}/${b}/pools`, { headers: { accept: "application/json" } });
      need(Array.isArray(j?.topPools) && j.topPools.length > 0, "no pools");
    },
  });
  const router = starkpadRouterConfigured();
  if (router) {
    out.push({
      route: ROUTE.router,
      run: async () => {
        const { planRoute } = await import("./aggregator");
        const p = await planRoute(STRK.address, STARKPAD_TOKEN, 1_000n * 10n ** 18n, router, { allowSingleAggregator: true });
        need(p && p.expected > 0n, "no plan");
      },
    });
  }
  // End to end, as a visitor's quote runs (every venue at once). Not a route to skip: a failure here is the alert.
  for (const [route, buy] of [["plan:STRK-USDC", USDC.address], ["plan:STRK-STARKPAD", STARKPAD_TOKEN]] as const) {
    out.push({
      route,
      run: async () => {
        const { planSwap, QUOTE_TAKER } = await import("./swap");
        const p = await planSwap({ taker: QUOTE_TAKER, sell: STRK.address, buy, amount: "10", quoteOnly: true });
        need(BigInt(p.buy.expected) > 0n, "quoted 0");
        (await import("./swapRescue")).markRouted(STRK.address, buy); // (a cold server knows these pairs route)
      },
    });
  }
  return out;
}

type W = { timer: ReturnType<typeof setInterval> | null; busy: boolean; runs: number; lastAt: number };
const g = globalThis as unknown as { __snSwapWatchdog?: W };
const W = (): W => (g.__snSwapWatchdog ??= { timer: null, busy: false, runs: 0, lastAt: 0 });

const say = (ev: HealthEvent) => {
  const msg = `[sn-swap-watchdog] ${ev.kind === "bench" ? "BENCHED" : "back"} ${ev.route}: ${ev.why}`;
  if (ev.kind === "bench") console.warn(msg);
  else console.log(msg);
};

/** One round: every probe at once, each boxed; returns each route's verdict. */
export async function runSwapWatchdog(probes: Probe[] = defaultProbes(), log: (ev: HealthEvent) => void = say, probeMs = PROBE_MS): Promise<{ route: string; ok: boolean; ms: number; err: string; skipped?: boolean }[]> {
  const w = W();
  if (w.busy) return [];
  w.busy = true;
  try {
    const res = await Promise.all(probes.map(async (p) => {
      if (p.skip?.()) return { route: p.route, ok: true, ms: 0, err: "", skipped: true };
      const t0 = Date.now();
      let ok = true, err = "";
      try { await timed(Promise.resolve().then(p.run), probeMs); } catch (e) { ok = false; err = String((e as Error)?.message ?? e).slice(0, 140); }
      const ms = Date.now() - t0;
      try { (ok ? p.onPass?.(ms) : p.onFail?.()); } catch { /* a hook never stops the round */ }
      const ev = recordProbe(p.route, ok, ms, err);
      if (ev) log(ev);
      if (!ok && p.route.startsWith("plan:")) console.error(`[sn-swap-watchdog] quote ${p.route.slice(5)} failed: ${err}`);
      return { route: p.route, ok, ms, err };
    }));
    w.runs++;
    w.lastAt = Date.now();
    return res;
  } finally {
    w.busy = false;
  }
}

export function bootSwapWatchdog(): void {
  const w = W();
  if (w.timer || process.env.SWAP_WATCHDOG === "0") return;
  const tick = () => void snBackground(() => runSwapWatchdog()).catch(() => {});
  setTimeout(tick, 20_000).unref?.();
  w.timer = setInterval(tick, WATCH_EVERY_MS);
  (w.timer as { unref?: () => void }).unref?.();
}

/** For the owner's ops view and tests: each route's state and the recent bench / unbench events. */
export const swapWatchdogStats = () => ({ ...routeHealth(), avnuBenchedForMs: avnuBenchedForMs(), runs: W().runs, lastAt: W().lastAt });
