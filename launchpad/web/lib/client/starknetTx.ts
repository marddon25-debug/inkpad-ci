"use client";
import { withBase } from "@/lib/basePath";
import { nextPollDelay } from "@/lib/starknet/bundleSpeed";

/** Polls a Starknet transaction until it lands (pre-confirmed: usually under 2 s), or `timeoutMs`.
 *  Every 250 ms for the first 30 s (Arc's receipt cadence), then once a second. */
/** `fill`: also report how much of `fill.token` actually reached `fill.owner` (raw, from the receipt). */
export async function waitStarknetTx(hash: string, timeoutMs = 180_000, fill?: { token: string; owner: string }): Promise<{ state: "succeeded" | "reverted" | "timeout"; reason?: string; received?: string; preconfirmed?: boolean }> {
  const start = Date.now(), end = start + timeoutMs;
  const q = fill ? `&token=${fill.token}&owner=${fill.owner}` : "";
  while (Date.now() < end) {
    try {
      // bounded: a stalled request used to hold the loop past its own deadline (the bundle's "stuck" spinner)
      const r = await fetch(withBase(`/api/starknet/tx?hash=${hash}${q}`), { cache: "no-store", signal: AbortSignal.timeout(Math.max(1_000, Math.min(10_000, end - Date.now()))) });
      // rate-limited (many waits at once from one IP): back off instead of asking again at once
      if (r.status === 429) { await new Promise((res) => setTimeout(res, 1_500)); continue; }
      const j = await r.json();
      if (j.state === "succeeded" || j.state === "reverted") return j;
    } catch {
      /* retry */
    }
    await new Promise((res) => setTimeout(res, Date.now() - start < 30_000 ? 250 : 1_000));
  }
  return { state: "timeout" };
}

export type TxWait = (hash: string, timeoutMs?: number, fill?: { token: string; owner: string }) => ReturnType<typeof waitStarknetTx>;

/** One poll for a whole run (2026-12-12, owner: "take less time to confirm"): every transaction still pending is asked
 *  about in ONE POST /api/starknet/tx (up to 200 per request) about once a second, instead of one request per wallet every
 *  250 ms. Each wait resolves the moment its own transaction's success (or revert) status is in, never before. */
/** Pass 3 (2026-12-12): the next poll is timed from the START of the last one (a 100-wallet poll takes about a second on
 *  the server, which used to be added to every gap), every 400 ms while a transaction was added in the last 3 s, and a
 *  429 waits its Retry-After (lib/starknet/bundleSpeed.ts nextPollDelay). */
export function createTxWatch(everyMs = 900): TxWait {
  const pend = new Map<string, { fill?: { token: string; owner: string }; end: number; done: (v: Awaited<ReturnType<typeof waitStarknetTx>>) => void }[]>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false, lastAdd = 0;
  const first = () => nextPollDelay({ tickMs: 0, sinceLastAddMs: 0, everyMs });
  const tick = async () => {
    timer = null;
    running = true;
    const now = Date.now();
    let retryAfterMs = 0;
    // a wait past its deadline gets one last check of its own before it says "timeout" (a slow poll must never turn a
    // landed transaction into "status unknown": 2026-12-12 fork, 11 of 100 that had landed)
    for (const [h, ws] of pend) {
      const late = ws.filter((w) => w.end <= now), live = ws.filter((w) => w.end > now);
      for (const w of late) void waitStarknetTx(h, 4_000, w.fill).then(w.done, () => w.done({ state: "timeout" }));
      if (live.length) pend.set(h, live); else pend.delete(h);
    }
    const keys = [...pend.keys()];
    for (let i = 0; i < keys.length; i += 200) {
      const part = keys.slice(i, i + 200);
      try {
        const r = await fetch(withBase("/api/starknet/tx"), { method: "POST", headers: { "content-type": "application/json" }, cache: "no-store", body: JSON.stringify({ txs: part.map((h) => ({ hash: h, ...(pend.get(h)?.[0]?.fill ?? {}) })) }), signal: AbortSignal.timeout(10_000) });
        if (r.status === 429) { const ra = Number(r.headers.get("retry-after")); retryAfterMs = Math.max(retryAfterMs, (Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) : 2) * 1000); continue; }
        if (!r.ok) continue;
        const j = (await r.json()) as { states?: { state: string; reason?: string; received?: string; preconfirmed?: boolean }[] };
        (j.states ?? []).forEach((st, k) => {
          if (st?.state !== "succeeded" && st?.state !== "reverted") return;
          for (const w of pend.get(part[k]) ?? []) w.done(st as Awaited<ReturnType<typeof waitStarknetTx>>);
          pend.delete(part[k]);
        });
      } catch {
        /* next tick */
      }
    }
    running = false;
    if (pend.size && !timer) timer = setTimeout(() => void tick(), nextPollDelay({ tickMs: Date.now() - now, sinceLastAddMs: Date.now() - lastAdd, everyMs, retryAfterMs }));
  };
  return (hash, timeoutMs = 180_000, fill) => new Promise((done) => {
    const ws = pend.get(hash) ?? [];
    ws.push({ ...(fill ? { fill } : {}), end: Date.now() + timeoutMs, done });
    pend.set(hash, ws);
    lastAdd = Date.now();
    // one poll at a time: a wait added during a poll is picked up by the next one, which that poll schedules
    if (!timer && !running) timer = setTimeout(() => void tick(), first());
  });
}

export async function postJson<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const r = await fetch(withBase(path), { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error || `request failed (${r.status})`);
  return j as T;
}

/** Raw base units -> a readable number string. */
export function fmtUnits(raw: string | bigint, decimals: number, maxFrac = 6): string {
  const v = BigInt(raw);
  const neg = v < 0n;
  const a = neg ? -v : v;
  const base = 10n ** BigInt(decimals);
  const whole = a / base;
  let frac = (a % base).toString().padStart(decimals, "0").slice(0, maxFrac).replace(/0+$/, "");
  if (whole >= 1000n) frac = frac.slice(0, 2);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** Raw base units -> the exact decimal string (no rounding, no grouping): safe to send back. */
export function rawToDecimal(raw: string | bigint, decimals: number): string {
  const v = BigInt(raw);
  if (v <= 0n) return "0";
  const base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${v / base}${frac ? "." + frac : ""}`;
}

/** A typed amount -> raw base units, exactly as the server reads it; null when not a plain number. */
export function decimalToRawExact(s: string, decimals: number): bigint | null {
  const m = /^(\d*)(?:\.(\d*))?$/.exec(s.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
  return BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac || "0");
}
