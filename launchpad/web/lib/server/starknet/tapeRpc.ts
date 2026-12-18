import "server-only";
import { isRateLimit, snNodeAnswered, snNodeRefused, starknetNodes, StarknetRpcError } from "./rpc";

// The trade tape's own small RPC lane (2026-12-08 tape-lag fix). The tape used to arrive only through the whole terminal
// compute (market + Dexscreener + holders + launch reads), queued in rpc.ts's background lane (BG_MAX 6 slots shared by
// every followed stream, keeper and warmer). Under load that queue held $STARKPAD's tape 10-17 min behind the chain.
// The chain-wide swap watch and the tape's catch-ups read here instead: a few calls a second, never queued behind other
// work. Each call: a per-call timeout, hedged on a second node when the first is slow, failover across every node
// rpc.ts has not benched (refusals and answers are reported back, so both lanes skip a node whose quota is spent).

const CALL_MS = 4_000;
const HEDGE_MS = 1_200;
const MAX_INFLIGHT = 6;
/** Per node, well under rpc.ts's NODE_CAP (that lane's own calls run beside these). */
const CAP: Record<string, number> = { "https://starknet-rpc.publicnode.com": 2, "https://starknet-mainnet.g.alchemy.com/starknet/version/rpc/v0_10/demo": 4, "https://api.zan.top/public/starknet-mainnet/rpc/v0_10": 1, "https://starknet.api.onfinality.io/public": 1 };

type S = { inflight: number; wait: (() => void)[]; perNode: Map<string, number>; ms: Map<string, number>; calls: number; fails: number; hedges: number };
const g = globalThis as { __snTapeRpc?: S };
const s = (): S => (g.__snTapeRpc ??= { inflight: 0, wait: [], perNode: new Map(), ms: new Map(), calls: 0, fails: 0, hedges: 0 });

async function slot<T>(f: () => Promise<T>): Promise<T> {
  const x = s();
  if (x.inflight >= MAX_INFLIGHT) await new Promise<void>((r) => x.wait.push(r));
  x.inflight++;
  try { return await f(); } finally { x.inflight--; x.wait.shift()?.(); }
}

/** Nodes for one call: not benched, with room in this lane, fastest (EWMA) first. */
function order(): string[] {
  const x = s();
  const ms = (u: string) => x.ms.get(u) ?? 500;
  return starknetNodes().filter((u) => (x.perNode.get(u) ?? 0) < (CAP[u] ?? 2)).sort((a, b) => ms(a) - ms(b));
}

class Refused extends Error {}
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
    if (r.status === 429) { snNodeRefused(url); throw new Refused(`HTTP 429`); }
    if (!r.ok) throw new Refused(`HTTP ${r.status}`);
    const j = (await r.json()) as { result?: T; error?: { code?: number; message?: string; data?: unknown } };
    if (j?.error && isRateLimit(j.error)) { snNodeRefused(url); throw new Refused(String(j.error.message)); }
    const dt = Date.now() - t0;
    snNodeAnswered(url, dt);
    x.ms.set(url, x.ms.has(url) ? x.ms.get(url)! * 0.7 + dt * 0.3 : dt);
    // a JSON-RPC error is the chain's answer: no failover
    if (j?.error) throw new StarknetRpcError(Number(j.error.code), String(j.error.message ?? "error"), j.error.data);
    return j.result as T;
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) x.ms.set(url, Math.max(x.ms.get(url) ?? 0, timeoutMs));
    throw e;
  } finally {
    x.perNode.set(url, (x.perNode.get(url) ?? 1) - 1);
  }
}

/** One read: the fastest free node; a second node raced in after HEDGE_MS; then every other node in turn.
 *  Throws StarknetRpcError for the chain's own error, else a plain Error once every node failed or timed out. */
export function tapeRpc<T = unknown>(method: string, params: unknown, opts: { timeoutMs?: number } = {}): Promise<T> {
  const timeoutMs = opts.timeoutMs ?? CALL_MS;
  return slot(async () => {
    const x = s();
    x.calls++;
    const nodes = order();
    if (!nodes.length) nodes.push(...starknetNodes());
    const ctl = new AbortController();
    let last: unknown = new Error("no Starknet node answered");
    try {
      // first two raced (the second after HEDGE_MS unless the first already failed), then the rest one by one
      const first = nodes.slice(0, 2);
      const raced = await new Promise<{ ok: true; v: T } | { ok: false }>((resolve) => {
        let running = 0;
        let done = false;
        let hedge: ReturnType<typeof setTimeout> | null = null;
        const finish = (r: { ok: true; v: T } | { ok: false }) => { if (done) return; done = true; if (hedge) clearTimeout(hedge); hedge = null; resolve(r); };
        const run = (u: string) => {
          running++;
          one<T>(u, method, params, ctl, timeoutMs).then((v) => finish({ ok: true, v }), (e) => {
            running--;
            last = e;
            if (e instanceof StarknetRpcError) return finish({ ok: false });
            // the first failed before the hedge fired: the second goes now
            if (hedge && first[1]) { clearTimeout(hedge); hedge = null; return run(first[1]); }
            if (running <= 0 && !hedge) finish({ ok: false });
          });
        };
        if (!first.length) return finish({ ok: false });
        run(first[0]);
        if (first[1]) hedge = setTimeout(() => { hedge = null; x.hedges++; run(first[1]); }, HEDGE_MS);
      });
      if (raced.ok) return raced.v;
      if (last instanceof StarknetRpcError) throw last;
      for (const u of nodes.slice(2)) {
        try { return await one<T>(u, method, params, ctl, timeoutMs); } catch (e) { if (e instanceof StarknetRpcError) throw e; last = e; }
      }
      x.fails++;
      throw Object.assign(new Error(`tape read ${method}: no Starknet node answered`), { cause: last });
    } finally {
      ctl.abort(); // the losing hedge
    }
  });
}

/** Many reads at once (each its own tapeRpc call, MAX_INFLIGHT at a time); a failed one is `undefined`. */
export async function tapeRpcMany<T = unknown>(calls: { method: string; params: unknown }[]): Promise<(T | undefined)[]> {
  return Promise.all(calls.map((c) => tapeRpc<T>(c.method, c.params).catch(() => undefined)));
}

export const tapeRpcStats = () => { const x = s(); return { inflight: x.inflight, queued: x.wait.length, calls: x.calls, fails: x.fails, hedges: x.hedges }; };
