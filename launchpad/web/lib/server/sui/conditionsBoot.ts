// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server
// condition). The Sui advanced-order watcher: pings /api/sui/conditions/tick every 250 ms while any order is
// armed (1 s idle), serialized so ticks never pile up; a newly placed order is checked at once.
// Same flag as UniPad's other orders (NEXT_PUBLIC_LIVE_ORDERS=1); SUI_CONDITION_WATCHER=off stops it.
import crypto from "node:crypto";
import { watcherOff } from "../deployScope";

let started = false;
export function bootSuiConditionWatcher(): void {
  // SUI_CONDITION_WATCHER=off, or STARKNET_ONLY=1 (lib/server/deployScope.ts)
  if (process.env.NEXT_PUBLIC_LIVE_ORDERS !== "1" || started || watcherOff("sui")) return;
  started = true;
  if (!process.env.SUI_CONDITION_TICK_SECRET) process.env.SUI_CONDITION_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.SUI_CONDITION_TICK_SECRET;
  const armedMs = Math.max(150, Number(process.env.SUI_CONDITION_TICK_MS) || 250);
  const idleMs = Math.max(armedMs, Number(process.env.SUI_CONDITION_IDLE_MS) || 1_000);
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/sui/conditions/tick`;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false, again = false;
  const loop = async () => {
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    let delay = idleMs;
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(20_000) });
      const d = (await r.json().catch(() => null)) as { wallets?: number } | null;
      if (r.ok && (d?.wallets ?? 0) > 0) delay = armedMs;
    } catch {
      /* not listening yet / a slow pass: the idle delay */
    }
    running = false;
    if (again) { again = false; delay = 0; }
    timer = setTimeout(loop, delay);
    (timer as unknown as { unref?: () => void }).unref?.();
  };
  (globalThis as { __unipadSuiConditionKick?: () => void }).__unipadSuiConditionKick = () => { void loop(); };
  timer = setTimeout(loop, 6_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}
