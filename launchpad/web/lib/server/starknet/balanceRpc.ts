import "server-only";
import { isRateLimit, snNodeAnswered, snNodeRefused, starknetNodes, StarknetRpcError } from "./rpc";

// A wallet's balance read has its own small RPC lane (2026-12-09, owner: "the balance needs to be shown fast and
// directly .. when swapping"). Through snRpc the read waited in the 20-slot pool beside every page poll and the
// indexer's reads, asked ONE node at a time and gave each node 10 s: a slow first node alone used up the balances
// route's whole 6 s (the 504s in the server log). Here (the trade tape's lane, tapeRpc.ts, is the model):
//   - a read someone is waiting on (first paint, after a swap, Max) asks the two fastest nodes AT ONCE; the first
//     answer wins and the other request is dropped;
//   - a routine poll asks one node and adds the second only after `hedgeMs` (half the node calls when all is well);
//   - each node gets NODE_MS (1.5 s), then every other node in turn;
//   - never queued behind other work: at most MAX_INFLIGHT of these run at once, and a caller past that waits only
//     for another balance read. Per node it stays well under rpc.ts's NODE_CAP (CAP below), and refusals and answers
//     are reported back to rpc.ts, so every lane skips a node whose quota is spent.

const NODE_MS = 1_500;
const MAX_INFLIGHT = 8;
/** Requests this lane keeps in flight per node (the shared pool's and the tape lane's own calls run beside these;
 *  measured 2026-12-06: publicnode refuses the 5th+ concurrent call, zan and OnFinality the 2nd or 3rd). */
const CAP: Record<string, number> = { "https://starknet-rpc.publicnode.com": 2, "https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo": 4, "https://api.zan.top/public/starknet-mainnet/rpc/v0_10": 1, "https://starknet.api.onfinality.io/public": 1 };
/** A node this lane has not measured yet ranks as this fast (ms): the configured order decides among those. */
const UNMEASURED_MS = 400;
/** A node that failed or timed out here is this lane's last choice for this long, then back at its measured rank. */
const AVOID_MS = 15_000;

type S = { inflight: number; wait: (() => void)[]; perNode: Map<string, number>; ms: Map<string, number>; bad: Map<string, number>; calls: number; fails: number; races: number; hedges: number };
const g = globalThis as { __snBalanceRpc?: S };
const s = (): S => (g.__snBalanceRpc ??= { inflight: 0, wait: [], perNode: new Map(), ms: new Map(), bad: new Map(), calls: 0, fails: 0, races: 0, hedges: 0 });

async function slot<T>(f: () => Promise<T>): Promise<T> {
  const x = s();
  if (x.inflight >= MAX_INFLIGHT) await new Promise<void>((r) => x.wait.push(r));
  x.inflight++;
  try { return await f(); } finally { x.inflight--; x.wait.shift()?.(); }
}

/** The nodes rpc.ts has not benched, fastest first (this lane's own average of their answers), the configured order
 *  among equals; a node that just failed here goes last. `lead`: the one or two asked first, among the nodes with room
 *  under CAP (any two when none has room); `rest`: every other node, tried in turn after them. */
function order(): { lead: string[]; rest: string[] } {
  const x = s();
  const now = Date.now();
  const all = starknetNodes().map((u, i) => ({ u, i, ms: (x.bad.get(u) ?? 0) > now ? Infinity : x.ms.get(u) ?? UNMEASURED_MS })).sort((a, b) => (a.ms === b.ms ? a.i - b.i : a.ms - b.ms)).map((n) => n.u);
  const free = all.filter((u) => (x.perNode.get(u) ?? 0) < (CAP[u] ?? 2));
  const lead = (free.length ? free : all).slice(0, 2);
  return { lead, rest: all.filter((u) => !lead.includes(u)) };
}

async function one<T>(url: string, method: string, params: unknown, ctl: AbortController, timeoutMs: number): Promise<T> {
  const x = s();
  x.perNode.set(url, (x.perNode.get(url) ?? 0) + 1);
  const t0 = Date.now();
  try {
    const r = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (r.status === 429) { snNodeRefused(url); throw new Error("Starknet node HTTP 429"); }
    if (!r.ok) throw new Error(`Starknet node HTTP ${r.status}`);
    const j = (await r.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
    if (j?.error && isRateLimit(j.error)) { snNodeRefused(url); throw new Error(`Starknet node busy: ${String(j.error.message)}`); }
    const dt = Date.now() - t0;
    snNodeAnswered(url, dt);
    x.bad.delete(url);
    x.ms.set(url, x.ms.has(url) ? x.ms.get(url)! * 0.7 + dt * 0.3 : dt);
    // a JSON-RPC error is the chain's answer (a revert, an unknown block tag): not a reason to try the next node
    if (j?.error) throw new StarknetRpcError(Number(j.error.code), String(j.error.message ?? "error"), j.error.data);
    if (j?.result === undefined) throw new Error("Starknet node sent no result");
    return j.result as T;
  } catch (e) {
    // (a request this lane dropped itself, the loser of a race, says nothing about its node)
    if (!(e instanceof StarknetRpcError) && !ctl.signal.aborted) x.bad.set(url, Date.now() + AVOID_MS);
    throw e;
  } finally {
    x.perNode.set(url, (x.perNode.get(url) ?? 1) - 1);
  }
}

/**
 * One read for a wallet's balances. `hedgeMs` 0 (default): the two fastest nodes at once. `hedgeMs` > 0: the fastest
 * node, the second one added after that long or as soon as the first fails. Then every other node in turn.
 * Throws StarknetRpcError for the chain's own error (only when no node gave a result), else a 503 once every node
 * failed or ran past `timeoutMs`.
 */
export function balanceRpc<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number; hedgeMs?: number } = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? NODE_MS;
  const hedgeMs = Math.max(0, opts.hedgeMs ?? 0);
  return slot(async () => {
    const x = s();
    x.calls++;
    const { lead, rest } = order();
    const ctl = new AbortController();
    const seen: { chain: StarknetRpcError | null; last: unknown } = { chain: null, last: new Error("no Starknet node answered") };
    const ask = (u: string) => one<T>(u, method, params, ctl, timeoutMs).catch((e: unknown) => {
      if (e instanceof StarknetRpcError) seen.chain ??= e;
      else seen.last = e;
      throw e;
    });
    let hedge: ReturnType<typeof setTimeout> | null = null;
    try {
      const first = ask(lead[0]);
      let second: Promise<T> | null = null;
      if (lead[1] && hedgeMs <= 0) {
        x.races++;
        second = ask(lead[1]);
      } else if (lead[1]) {
        second = new Promise<T>((ok, no) => {
          let started = false;
          const go = () => {
            if (started) return;
            started = true;
            if (hedge) clearTimeout(hedge);
            hedge = null;
            x.hedges++;
            ask(lead[1]).then(ok, no);
          };
          hedge = setTimeout(go, hedgeMs);
          first.catch(go); // the first failed before the hedge was due: the second goes now
        });
      }
      try {
        return await Promise.any(second ? [first, second] : [first]);
      } catch {
        /* neither gave a result */
      }
      if (seen.chain) throw seen.chain;
      for (const u of rest) {
        try { return await one<T>(u, method, params, ctl, timeoutMs); } catch (e) { if (e instanceof StarknetRpcError) throw e; seen.last = e; }
      }
      x.fails++;
      throw Object.assign(new Error("couldn't reach Starknet - try again"), { status: 503, expose: true, cause: seen.last });
    } finally {
      if (hedge) clearTimeout(hedge);
      ctl.abort(); // the race's loser, a hedge still out
    }
  });
}

/** For tests and /api/health-style probes: this lane's load and counters. */
export const balanceRpcStats = () => { const x = s(); return { inflight: x.inflight, queued: x.wait.length, calls: x.calls, fails: x.fails, races: x.races, hedges: x.hedges }; };
