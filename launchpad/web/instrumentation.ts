// Runs once per server process, before the first request (Next instrumentation convention).
export async function register() {
  // Node only: the shared outbound Agent (DNS cache, keep-alive, per-host limit, IPv6-first on
  // Fly) behind every server fetch, viem's JSON-RPC transport included. See lib/server/net.ts.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { installServerNet } = await import("./lib/server/net");
    installServerNet();
    // A Vercel server lives for a request, not for a day: the jobs below (watchers, keepers, warmers of every site this code
    // serves) would start again with each one, spend its CPU and the nodes' quota, and stop half way.
    if (process.env.VERCEL) return;
    // INK Launcher's own machine: none of the other sites' jobs, only its own pages kept ready. (No trade store either: the
    // pad's history, lib/inkpad/padHistory.ts, is read and kept the same way everywhere.)
    if ((process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet") {
      const { bootInkWarmer } = await import("./lib/inkpad/server/warmBoot");
      return bootInkWarmer();
    }
    // The trade indexer (lib/server/tradeIndexer.ts) starts once the server listens.
    const { bootTradeIndexer } = await import("./lib/server/tradeBoot");
    bootTradeIndexer();
    // The jobs that ACT run on ONE machine only (lib/server/leader.ts: FLY_MACHINE_ID === KEEPER_MACHINE_ID, or a
    // single machine with no KEEPER_MACHINE_ID): two would double-send, double-notify or double-stream. The indexer
    // above and the warmer below run on every machine.
    const { isLeader } = await import("./lib/server/leader");
    const leader = isLeader();
    console.log(`[boot] ${leader ? "leader: indexer + watchers + keepers + warmer" : "follower: indexer + warmer only (keepers run on KEEPER_MACHINE_ID)"}`);
    if (leader) {
    // The conditional-order watcher (stop / TP-SL / trailing): re-prices armed orders on an
    // interval and flags the crossings. Non-custodial — it only arms/flags; the user signs.
    const { bootConditionWatcher } = await import("./lib/server/live/conditionsBoot");
    bootConditionWatcher();
    // Starknet's advanced orders: the same watcher, its own store and price reader (lib/server/starknet/conditions.ts).
    const { bootSnConditionWatcher } = await import("./lib/server/starknet/conditionsBoot");
    bootSnConditionWatcher();
    // Sui's advanced orders: the same watcher, its own store and price reader (lib/server/sui/conditions.ts).
    const { bootSuiConditionWatcher } = await import("./lib/server/sui/conditionsBoot");
    bootSuiConditionWatcher();
    // Holder dividends auto-payout keeper (claimFor → the holder). Off without DIVIDEND_KEEPER_KEY.
    const { bootDividendKeeper } = await import("./lib/server/dividendKeeperBoot");
    bootDividendKeeper();
    // The all-traders pump.fun leaderboard (owner-only /copytrade/traders): streams every pump trade.
    const { bootPumpLeaderboard } = await import("./lib/server/copytrade/leaderboard");
    bootPumpLeaderboard();
    // Ops wallets: alerts the owner once when a gas wallet crosses its refill line (lib/server/opsWallets.ts).
    const { bootOpsWalletsWatch } = await import("./lib/server/opsWalletsBoot");
    bootOpsWalletsWatch();
    // STARKPad bundle desk alerts by Web Push while the tab is closed (lib/server/starknet/deskPush.ts): stored data
    // only, no Starknet RPC. Off unless STARKPAD_DESK_PUSH=1.
    const { bootDeskPush } = await import("./lib/server/starknet/deskPushBoot");
    bootDeskPush();
    // UniPad's own reserve for the zero-fee Elysium exit (lib/server/fastExitFiller.ts): pays exit orders, cancels
    // expired ones, brings its inventory home. Off without FASTEXIT_FILLER_KEY.
    const { bootFastExitFiller } = await import("./lib/server/fastExitFillerBoot");
    bootFastExitFiller();
    // The tab-closed TWAP keeper (lib/server/twapOnchain.ts): runs each due slice of a signed order through
    // UniTwapExecutor with a gas-only key. Off without TWAP_KEEPER_KEY or NEXT_PUBLIC_TWAP_EXECUTOR_ARC.
    const { bootTwapKeeper } = await import("./lib/server/twapOnchainBoot");
    bootTwapKeeper();
    }
    // The Elysium exit wait (the rollup's challenge period, lib/server/elysiumExitDelay.ts): read at boot on every
    // machine, no key needed, so the bridge never opens showing "-".
    const { bootElysiumExitDelay } = await import("./lib/server/elysiumExitDelayBoot");
    bootElysiumExitDelay();
    // Starknet swap quotes: $STARKPAD + the 5 busiest board tokens planned once after boot, then every 4 min, so the
    // first quote after a restart isn't 4-9 s (lib/server/starknet/quoteWarm.ts; read-only, STARKNET_QUOTE_WARM=0 off).
    const { bootQuoteWarm } = await import("./lib/server/starknet/quoteWarm");
    bootQuoteWarm();
    // STARKPad swap watchdog: every quote route probed once a minute; a route failing twice in a row is benched and
    // routing skips it until it answers again (lib/server/starknet/swapWatchdog.ts; read-only, SWAP_WATCHDOG=0 off).
    const { bootSwapWatchdog } = await import("./lib/server/starknet/swapWatchdog");
    bootSwapWatchdog();
    // Keep this server's caches warm (board, dividends, every listed token's page data).
    const { bootWarmer } = await import("./lib/server/warmBoot");
    bootWarmer();
    // STARKPad v7 early-buy permits: which key signs them (its variable and address only, never the key).
    const { bootEarlySignerLog } = await import("./lib/server/starknet/earlySignerBoot");
    bootEarlySignerLog();
  }
}
