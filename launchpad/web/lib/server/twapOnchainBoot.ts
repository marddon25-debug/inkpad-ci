// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition; same
// shape as lib/server/fastExitFillerBoot.ts). Pings the tab-closed TWAP keeper's internal route (lib/server/twapOnchain.ts)
// every few seconds; a per-process secret gates the route so only this pinger drives it. Off without TWAP_KEEPER_KEY or
// NEXT_PUBLIC_TWAP_EXECUTOR_ARC, or with TWAP_KEEPER=off. Leader machine only (instrumentation.ts).
import crypto from "node:crypto";

let started = false;
export function bootTwapKeeper(): void {
  const key = process.env.TWAP_KEEPER_KEY?.trim();
  if (started || !key || !process.env.NEXT_PUBLIC_TWAP_EXECUTOR_ARC?.trim() || process.env.TWAP_KEEPER === "off") return;
  started = true;
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) { console.log("[twap-keeper] key is not a valid private key; keeper off"); return; }
  if (!process.env.TWAP_TICK_SECRET) process.env.TWAP_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.TWAP_TICK_SECRET;
  const everyMs = Math.max(5, Number(process.env.TWAP_KEEPER_EVERY_S) || 10) * 1000;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/twap/onchain/tick`;
  const tick = () => { fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(170_000) }).catch(() => {}); };
  const first = setTimeout(tick, 25_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(tick, everyMs);
  (timer as unknown as { unref?: () => void }).unref?.();
}
