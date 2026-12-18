// The stock deploy console's Robinhood transport (2026-12-14). Every request has a hard timeout (it also ends a CORS
// preflight that never answers), and a host that times out, rate-limits (429) or fails (5xx / network) is BENCHED for a
// minute: the next calls go straight to the other host instead of paying the timeout again on every call. (u62's
// viem fallback started each call on the first host, so a hung primary cost ~16 s per call and minutes per refresh.)
// A JSON-RPC error from a host that answered (a revert, a bad request) is the chain's answer: it is thrown as is.
import { custom } from "viem";

/** Hard bound on one request to one host. */
export const RH_CALL_TIMEOUT_MS = 6_000;
/** How long a failing host is skipped before it is tried first again. */
export const RH_BENCH_MS = 60_000;
// a host's own limits (rate, plan, block range) are not the chain's answer: the next host is asked
// (2026-12-14: drpc's free plan refuses eth_getLogs over 100 blocks, which turned the final check red)
const RATE = /rate|limit|too many|capacity|busy|not supported|free plan|range|exceed/i;

/** The request function (EIP-1193 style), exported for tests. `fetchImpl`/`now` are injectable. */
export function rhRequester(urls, { timeoutMs = RH_CALL_TIMEOUT_MS, benchMs = RH_BENCH_MS, fetchImpl = (...a) => fetch(...a), now = () => Date.now() } = {}) {
  const benched = new Map();
  let id = 0;
  const live = (u) => !((benched.get(u) ?? 0) > now());
  const bench = (u) => benched.set(u, now() + benchMs);
  const request = async ({ method, params }) => {
    // hosts not benched first, in their order; benched ones only as a last resort
    const order = [...urls.filter(live), ...urls.filter((u) => !live(u))];
    let last = null;
    for (const u of order) {
      let j;
      try {
        const r = await fetchImpl(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params: params ?? [] }), cache: "no-store", signal: AbortSignal.timeout(timeoutMs) });
        if (r.status === 429 || r.status >= 500) { bench(u); last = new Error(`${new URL(u).host}: HTTP ${r.status}`); continue; }
        j = await r.json();
      } catch (e) { bench(u); last = new Error(`${new URL(u).host}: ${e?.name === "TimeoutError" || e?.name === "AbortError" ? `no answer in ${timeoutMs / 1000} s` : e?.message ?? e}`); continue; }
      if (j && j.error) {
        if (j.error.code === 429 || j.error.code === -32005 || RATE.test(String(j.error.message ?? ""))) { bench(u); last = new Error(`${new URL(u).host}: ${j.error.message}`); continue; }
        throw Object.assign(new Error(String(j.error.message ?? "RPC error")), { code: j.error.code, data: j.error.data });
      }
      benched.delete(u);
      return j?.result;
    }
    throw last ?? new Error("no Robinhood RPC configured");
  };
  return { request, benched };
}
/** viem transport: one retry of the whole round after a short pause (every host failed once). */
export function rhTransport(urls, opts) {
  return custom({ request: rhRequester(urls, opts).request }, { retryCount: 1, retryDelay: 500 });
}
