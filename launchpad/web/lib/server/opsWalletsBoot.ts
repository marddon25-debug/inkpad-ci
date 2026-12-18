// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition; same
// shape as lib/server/dividendKeeperBoot.ts). Pings the internal alert pass of /api/ops-wallets on an interval, so the
// owner hears about a wallet that needs gas even when nobody has /owner open. Off with OPS_WALLETS_WATCH=off.
import crypto from "node:crypto";

let started = false;
export function bootOpsWalletsWatch(): void {
  if (started || process.env.OPS_WALLETS_WATCH === "off") return;
  started = true;
  if (!process.env.OPS_WALLETS_TICK_SECRET) process.env.OPS_WALLETS_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.OPS_WALLETS_TICK_SECRET;
  const everyMs = Math.max(2, Number(process.env.OPS_WALLETS_EVERY_MIN) || 10) * 60_000;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/ops-wallets`;
  const tick = () => { fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(60_000) }).catch(() => {}); };
  const first = setTimeout(tick, 60_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(tick, everyMs);
  (timer as unknown as { unref?: () => void }).unref?.();
}
