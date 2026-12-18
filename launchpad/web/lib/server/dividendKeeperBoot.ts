// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server
// condition; same shape as lib/server/live/conditionsBoot.ts). Pings the internal keeper route on an
// interval; the route runs one auto-payout pass (lib/server/dividendKeeper.ts). A per-process secret
// gates the route so only this pinger can drive it.
import crypto from "node:crypto";

let started = false;
export function bootDividendKeeper(): void {
  const arc = process.env.DIVIDEND_KEEPER !== "off" && !!process.env.DIVIDEND_KEEPER_KEY;
  // Starknet's keeper (lib/server/starknet/keeper.ts): its own gas-only account, same interval and rule.
  const starknet = process.env.STARKNET_KEEPER !== "off" && !!process.env.STARKNET_KEEPER_KEY && !!process.env.STARKNET_KEEPER_ADDRESS;
  if (started || (!arc && !starknet)) return;
  started = true;
  if (!process.env.DIVIDEND_TICK_SECRET) process.env.DIVIDEND_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.DIVIDEND_TICK_SECRET;
  const everyMs = Math.max(2, Number(process.env.DIVIDEND_AUTO_EVERY_MIN) || 60) * 60_000;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
  const urls = [...(arc ? [`http://127.0.0.1:${port}${base}/api/arc/dividends/keeper`] : []), ...(starknet ? [`http://127.0.0.1:${port}${base}/api/starknet/keeper`] : [])];
  const tick = () => {
    for (const url of urls) fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(170_000) }).catch(() => {});
  };
  const first = setTimeout(tick, 30_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(tick, everyMs);
  (timer as unknown as { unref?: () => void }).unref?.();
}
