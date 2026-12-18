// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the react-server condition; same
// shape as lib/server/warmBoot.ts). Starts the Elysium exit-wait read (lib/server/elysiumExitDelay.ts) on EVERY machine a
// few seconds after boot by asking this server's own GET /api/elysium/exit-delay, so no visitor is the one who starts
// it. The reader then keeps itself fresh on its own timer; the 10-minute ping here is only a second line.
// Why (2026-11-12, v463): the read used to start with the first visitor's request, and took 25-50 s, so the exit picker
// showed "-" on both machines for the first minutes after a deploy. It needs no key and no leader.
let started = false;
export function bootElysiumExitDelay(): void {
  if (started || process.env.ELYSIUM_EXIT_DELAY === "off") return;
  started = true;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const url = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}/api/elysium/exit-delay`;
  const ping = () => { fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30_000) }).catch(() => {}); };
  // (the server isn't listening yet when instrumentation runs: two early tries, then the slow second line)
  for (const ms of [5_000, 20_000]) (setTimeout(ping, ms) as unknown as { unref?: () => void }).unref?.();
  (setInterval(ping, 10 * 60_000) as unknown as { unref?: () => void }).unref?.();
}
