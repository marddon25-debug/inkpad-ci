// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition; same
// shape as lib/server/opsWalletsBoot.ts). Pings the bundle desk's tab-closed alert pass (POST /api/starknet/desk-push
// {action:"tick"}, lib/server/starknet/deskPush.ts) every 15 s on the leader. OFF unless STARKPAD_DESK_PUSH=1.
// The pass reads only stored data (KV, the stored tape, this server's cached STRK feed): no Starknet RPC.
import crypto from "node:crypto";

let started = false;
export function bootDeskPush(): void {
  if (started || process.env.STARKPAD_DESK_PUSH !== "1") return;
  started = true;
  if (!process.env.STARKPAD_DESK_PUSH_TICK_SECRET) process.env.STARKPAD_DESK_PUSH_TICK_SECRET = crypto.randomUUID();
  const secret = process.env.STARKPAD_DESK_PUSH_TICK_SECRET;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/starknet/desk-push`;
  let busy = false;
  const tick = () => {
    if (busy) return;
    busy = true;
    fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json", "x-internal-tick": secret! }, body: '{"action":"tick"}', signal: AbortSignal.timeout(30_000) })
      .catch(() => {}).finally(() => { busy = false; });
  };
  const first = setTimeout(tick, 45_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(tick, 15_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}
