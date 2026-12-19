// Node only, and NOT `import "server-only"` (instrumentation.ts is not compiled under the
// react-server condition, where that guard throws; see lib/server/net.ts).
//
// THE TRADE INDEXER STARTS AT BOOT, not on the first visitor (lib/server/tradeIndexer.ts): it lives
// in the route bundles (it needs the server-only readers, which instrumentation cannot import), so
// once the server listens this asks its status route, which starts it. A restart then resumes every
// follower and backfill from the store's checkpoints without waiting for a page view.
export function bootTradeIndexer(): void {
  // (on Vercel nothing runs between requests: unless TRADE_INDEXER is set, the store and its follower stay off there)
  if (process.env.TRADE_INDEXER === "off" || (!process.env.TRADE_INDEXER && !!process.env.VERCEL)) return;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const base = process.env.NEXT_PUBLIC_BASE_PATH || "";
  const url = `http://127.0.0.1:${port}${base}/api/trade-index`;
  let tries = 0;
  const ask = () => {
    tries++;
    fetch(url, { cache: "no-store", signal: AbortSignal.timeout(10_000) })
      .then((r) => { if (!r.ok && tries < 10) setTimeout(ask, 3_000); })
      .catch(() => { if (tries < 10) setTimeout(ask, 3_000); });
  };
  const t = setTimeout(ask, 2_000);
  (t as unknown as { unref?: () => void }).unref?.();
}
