// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the
// react-server condition, where that guard throws; see lib/server/tradeBoot.ts for the same shape).
//
// The conditional-order watcher runs on the long-lived server process (Fly), not per visitor: this
// pings an internal tick route on an interval, and the route re-prices every armed stop/TP-SL/
// trailing order and flags the ones whose trigger has crossed (lib/server/live/conditions.ts). The
// route needs the server-only readers, which instrumentation cannot import — hence the HTTP hop, the
// same indirection the trade indexer uses. A per-process secret (shared via process.env, which is
// one object across the whole Node process) gates the route so only this pinger can drive it.
import crypto from "node:crypto";
import { watcherOff } from "../deployScope";

let started = false;
export function bootConditionWatcher(): void {
  // OFF by default: the advanced-orders feature must ship dark until the operator flips the flag.
  if (process.env.NEXT_PUBLIC_LIVE_ORDERS !== "1") return;
  if (started || watcherOff("evm")) return; // CONDITION_WATCHER=off, or STARKNET_ONLY=1 (lib/server/deployScope.ts)
  started = true;
  if (!process.env.CONDITION_TICK_SECRET) process.env.CONDITION_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.CONDITION_TICK_SECRET;
  // Cadence: ~1.5 s while any order is armed, 5 s idle (CONDITION_TICK_MS / CONDITION_IDLE_MS
  // override). Serialized: the next tick is scheduled only after the previous one answered, so a
  // slow RPC can never pile ticks up (setInterval used to stack them every 20 s).
  const armedMs = Math.max(150, Number(process.env.CONDITION_TICK_MS) || 250);
  const idleMs = Math.max(armedMs, Number(process.env.CONDITION_IDLE_MS) || 1_000);
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
  const url = `http://127.0.0.1:${port}${base}/api/live/conditions/tick`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, again = false;
  const loop = async () => {
    // Serialized: a kick that lands mid-tick runs one more tick straight after, never two at once.
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    let delay = idleMs;
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(20_000) });
      const d = (await r.json().catch(() => null)) as { wallets?: number } | null;
      if (r.ok && (d?.wallets ?? 0) > 0) delay = armedMs;
    } catch {
      /* the server is not up yet / a slow tick: try again after the idle delay */
    }
    running = false;
    if (again) { again = false; delay = 0; }
    timer = setTimeout(loop, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  // A newly placed order is checked at once instead of after the idle wait (lib/server/live/conditions.ts).
  (globalThis as { __unipadConditionKick?: () => void }).__unipadConditionKick = () => { void loop(); };
  // Give the server a moment to start listening.
  timer = setTimeout(loop, 5_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}
