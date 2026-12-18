// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition; same
// shape as lib/server/dividendKeeperBoot.ts). Pings the internal pass of UniPad's fast-exit reserve
// (lib/server/fastExitFiller.ts) every few seconds; a per-process secret gates the route so only this pinger drives it.
// Off without FASTEXIT_FILLER_KEY, or with FASTEXIT_FILLER=off. Leader machine only (instrumentation.ts).
import crypto from "node:crypto";
import { warnInvalidKeyOnce } from "./fastExitKeyNotice";

let started = false;
export function bootFastExitFiller(): void {
  const key = process.env.FASTEXIT_FILLER_KEY?.trim();
  if (started || !key || process.env.FASTEXIT_FILLER === "off") return;
  started = true;
  // A secret that isn't a private key (a placeholder such as "...", a typo): stay off and say so once. Only the key's
  // shape is tested; its value is never printed. (lib/server/fastExitFiller.ts applies the same test.)
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) { warnInvalidKeyOnce(); return; }
  if (!process.env.FASTEXIT_TICK_SECRET) process.env.FASTEXIT_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.FASTEXIT_TICK_SECRET;
  const everyMs = Math.max(3, Number(process.env.FASTEXIT_EVERY_S) || 6) * 1000;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/elysium/fastexit/tick`;
  const tick = () => { fetch(url, { method: "POST", cache: "no-store", headers: { "x-internal-tick": secret! }, signal: AbortSignal.timeout(170_000) }).catch(() => {}); };
  const first = setTimeout(tick, 20_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(tick, everyMs);
  (timer as unknown as { unref?: () => void }).unref?.();
}
