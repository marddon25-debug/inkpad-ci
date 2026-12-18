// Every call to Circle's Iris API goes through here. Iris allows ~35 requests/s per IP and then blocks that IP for
// about 5 minutes: with every bridge status poll, both sweepers and the fee reads going straight out, ~40-50
// transfers watched at once tripped it, and EVERY bridge on the site went dark for 5 minutes.
//   - one token bucket per machine (IRIS_RPS, default 12/s, so 2 machines stay under 35/s); excess requests wait
//   - identical GETs share one in-flight request and a short cache (default 2 s), so N viewers polling one transfer
//     cost one Iris call
const RPS = Math.max(1, Number(process.env.IRIS_RPS) || 12);
// Small burst: in any 1 s window a machine sends at most RPS + BURST (12 + 3), so two stay under ~35.
const BURST = Math.max(1, Math.ceil(RPS / 4));
let tokens = BURST;
let refilled = Date.now();
const waiters: (() => void)[] = [];
function refill() {
  const now = Date.now();
  tokens = Math.min(BURST, tokens + ((now - refilled) / 1000) * RPS);
  refilled = now;
  while (tokens >= 1 && waiters.length) { tokens -= 1; waiters.shift()!(); }
  if (waiters.length) setTimeout(refill, Math.ceil(1000 / RPS));
}
function take(): Promise<void> {
  refill();
  if (tokens >= 1 && !waiters.length) { tokens -= 1; return Promise.resolve(); }
  // Bounded: past ~10 s of backlog, fail fast (callers treat it like Circle being unreachable).
  if (waiters.length > RPS * 10) return Promise.reject(new Error("iris busy"));
  return new Promise<void>((resolve) => { waiters.push(resolve); if (waiters.length === 1) setTimeout(refill, Math.ceil(1000 / RPS)); });
}

const cache = new Map<string, { at: number; status: number; body: string }>();
const flights = new Map<string, Promise<{ status: number; body: string }>>();

/** A rate-limited, coalesced Iris request. GETs are cached `ttlMs`; anything else only waits for the bucket. */
export async function irisFetch(url: string, init: RequestInit = {}, ttlMs = 2_000): Promise<Response> {
  const method = (init.method || "GET").toUpperCase();
  if (method !== "GET") { await take(); return fetch(url, { ...init, cache: "no-store" }); }
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return new Response(hit.body, { status: hit.status, headers: { "content-type": "application/json" } });
  let f = flights.get(url);
  if (!f) {
    f = (async () => {
      await take();
      const r = await fetch(url, { ...init, cache: "no-store" });
      const body = await r.text();
      // Only answers are cached; a 429/5xx is not kept beyond the in-flight window.
      if (r.status < 500 && r.status !== 429) {
        cache.set(url, { at: Date.now(), status: r.status, body });
        if (cache.size > 5_000) cache.delete(cache.keys().next().value!);
      }
      return { status: r.status, body };
    })().finally(() => flights.delete(url));
    flights.set(url, f);
  }
  const got = await f;
  return new Response(got.body, { status: got.status, headers: { "content-type": "application/json" } });
}
