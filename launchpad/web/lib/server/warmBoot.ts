// Node only, not "server-only" (instrumentation.ts imports it; see dividendKeeperBoot.ts for the same shape).
import { candlesPath, initialChartTf, SEED_PAGE } from "../elysium/chartPages";
import { recentElysiumViews } from "../elysium/recentViewed";
import { warmScope } from "./deployScope";
// Keeps this server's caches warm so no visitor waits on a cold read: right after boot, then every 45 s, it
// asks itself for the board, the dividends answer and each listed token's page data. After a deploy the
// first visitor used to wait ~3 s for /api/discover alone.
let started = false;
export function bootWarmer(): void {
  // CACHE_WARMER=off: none; CACHE_WARMER=starknet (or STARKNET_ONLY=1): only STARKPad's board and page (lib/server/deployScope.ts)
  const scope = warmScope();
  if (started || scope === "off") return;
  started = true;
  const argv = process.argv;
  const flag = argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? argv[flag + 1] : "") || "3000";
  const base = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}`;
  const get = (p: string) => fetch(base + p, { cache: "no-store", signal: AbortSignal.timeout(60_000) }).then((r) => r.json()).catch(() => null);
  // Staggered (2026-11-02): a pass used to fire each token's ~10 reads at once, back to back, and a slow pass could
  // overlap the next 45 s tick - the warmer's own burst then competed with visitors' cold reads for Arc's per-IP RPC
  // budget. Now one pass at a time, every token's page-gating /api/token first, then the panels with a breather between tokens.
  let running = false;
  const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const warm = async () => {
    if (running) return;
    running = true;
    try { await warmPass(); } finally { running = false; }
  };
  // Elysium token pages (elysium.unipad.club, /token/<a>?chain=elysium-mainnet): the server seed takes the market
  // proxy's last good read (app/api/elysium/market, up to 2 min old) without waiting, so a token read here every pass
  // is never cold. The board's top tokens + every token opened on this server in the last 6 h (lib/elysium/recentViewed.ts),
  // the summary and the opening timeframe's candles (the same path the page computes). One at a time: elyspad-api is a
  // shared-CPU VM (2026-11-08 throttling). 2026-11-11 v441: BOXA's first two loads had no server-rendered header.
  let elysRunning = false;
  const warmElysium = async () => {
    if (elysRunning) return;
    elysRunning = true;
    try {
      const board = (await get("/api/elysium/market/tokens")) as { tokens?: { address?: string }[] } | null;
      const top = (board?.tokens ?? []).slice(0, 10).map((t) => String(t?.address ?? "").toLowerCase());
      const list = [...new Set([...recentElysiumViews().slice(0, 20), ...top])].filter((a) => /^0x[0-9a-f]{40}$/.test(a));
      for (const a of list) {
        const d = (await get(`/api/elysium/market/token/${a}`)) as { pool?: unknown; recent?: [number, ...unknown[]][]; created?: number } | null;
        if (d?.pool) {
          const tf = initialChartTf((d.recent ?? []).map((r) => r[0]), d.created, Date.now() / 1000);
          await get(`/api/elysium/market/${candlesPath(a, tf, { limit: SEED_PAGE })}`); // the page seed's exact URL
        }
        await pause(100);
      }
    } finally { elysRunning = false; }
  };
  // A STARKPad-only deploy: the board (its memo + the chain-to-store launch sync) and nothing of UniPad's other chains.
  const warmStarknet = async () => { await get("/api/starknet/launches?live=1"); };
  const warmPass = async () => {
    if (scope === "starknet") return warmStarknet();
    void warmElysium();
    const d = (await get("/api/discover")) as { tokens?: { address: string; chain: string }[] } | null;
    void get("/api/arc/dividends");
    // Every token page's fee-collection card reads this; it is ~9 s cold (measured 2026-11-02, v301). Asking it each pass
    // keeps its stale-while-revalidate memo (lib/server/creatorTax.ts, 1 h) from ever lapsing, so no visitor waits.
    void get("/api/arc/tax");
    void get("/api/fee-model?app=1");
    void get("/api/fee-model?chain=all"); // the owner dashboard + whitepaper fee tables (~4 s cold)
    void get("/api/stocks"); // the stock list (~2 s cold on each machine after a deploy)
    void get("/api/mirror/prices"); // the swap picker's Uni stock prices (12-14 s cold, measured 2026-11-02)
    void get("/api/recent-buys?chain=arc-mainnet");
    void get("/api/chains");
    void get("/api/starknet/launches?live=1"); // STARKPad board: keeps its memo warm and starts the chain-to-store launch sync at boot
    void get("/api/pairing?chain=arc-mainnet");
    void get("/api/wallets?chain=arc-mainnet");
    // + every Arc launch the token-info list knows, the ones Discover hides included (owner launches such as UNIPAD):
    // the token page's server seed (app/(site)/token/[address]/layout.tsx) waits at most 350 ms, so a cold summary or
    // market read there means a header without liquidity or holders (seen on v438). 20 Arc tokens as of 2026-11-11.
    const info = (await get("/api/token-info?chain=arc-mainnet")) as { tokens?: { address: string }[] } | { address: string }[] | null;
    const infoList = Array.isArray(info) ? info : info?.tokens ?? [];
    const seen = new Set<string>();
    const tokens = [...(d?.tokens ?? []).slice(0, 20), ...infoList.slice(0, 40).map((t) => ({ address: t.address, chain: "arc-mainnet" }))]
      .filter((t) => t?.address && !seen.has(`${t.chain}:${t.address.toLowerCase()}`) && seen.add(`${t.chain}:${t.address.toLowerCase()}`));
    // The token page renders nothing until /api/token answers: every token's summary first, one at a time (a cold one is
    // a few batched RPC requests), so all the pages are ready before the slower panels below start.
    // (with its market read: both feed the page's server seed)
    for (const t of tokens) { const q = `?chain=${encodeURIComponent(t.chain)}`; await Promise.all([get(`/api/token/${t.address}${q}`), get(`/api/token/${t.address}/market${q}`)]); }
    for (const t of tokens) {
      const q = `?chain=${encodeURIComponent(t.chain)}`;
      await Promise.all([
        get(`/api/token/${t.address}/trades${q}`),
        // The token page header's stats (~6 s cold on a brand-new launch, measured 2026-11-02 on a pair token).
        get(`/api/token-stats${q}&address=${t.address}`),
        ...(t.chain === "arc-mainnet" ? [get(`/api/arc/allocations?token=${t.address}`), get(`/api/dev-wallets${q}&address=${t.address}`), get(`/api/fees?chain=arc-mainnet&token=${t.address}`), get(`/api/token-info?chain=arc-mainnet&address=${t.address}&indexability=1`), get(`/api/arc/dividends?token=${t.address}`), get(`/api/arc/verify?token=${t.address}`)] : []),
      ]);
      await pause(250);
    }
  };
  // Pages, once per boot: a route's server code loads on its first request, so right after a deploy the first visitor
  // to each page waited 2.6-14 s (measured 2026-11-02 on /launchpad, /bundle, /tools, /stocks). Loading them here
  // before visitors arrive brings that first hit down to the cached ~0.2 s. Sequential, so boot stays light.
  const pages = async (tokens: { address: string; chain: string }[]) => {
    const list = ["", "/unipad", "/create", "/swap", "/bundle", "/bridge", "/tools", "/stocks", "/portfolio", "/otc", "/dev",
      ...tokens.slice(0, 1).map((t) => `/token/${t.address}?chain=${encodeURIComponent(t.chain)}`)];
    for (const p of list) await fetch(base + p, { cache: "no-store", signal: AbortSignal.timeout(60_000) }).then((r) => r.text()).catch(() => null);
  };
  const first = setTimeout(() => void (async () => {
    if (scope === "starknet") {
      await fetch(base + "/starknet", { cache: "no-store", signal: AbortSignal.timeout(60_000) }).then((r) => r.text()).catch(() => null);
      await warm();
      return;
    }
    const d = (await get("/api/discover")) as { tokens?: { address: string; chain: string }[] } | null;
    await Promise.all([pages(d?.tokens ?? []), warm()]);
  })(), 6_000);
  (first as unknown as { unref?: () => void }).unref?.();
  const timer = setInterval(() => void warm(), 45_000);
  (timer as unknown as { unref?: () => void }).unref?.();
}
