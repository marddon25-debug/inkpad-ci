/** @type {import('next').NextConfig} */
// Serve the app under a sub-path when NEXT_PUBLIC_BASE_PATH is set (e.g. "/launchpad"
// so it lives at 0xvault.dev/launchpad). Unset (local dev / bare Vercel URL) = root.
const basePath = process.env.NEXT_PUBLIC_BASE_PATH || "";
// One stamp per build, baked into BOTH the server and the browser bundle: /api/health reports the server's, and an
// open page whose own stamp differs knows it is running an older build (components/UpdateWatcher.tsx).
const BUILD_STAMP = process.env.NEXT_PUBLIC_BUILD_STAMP || String(Date.now());
// STARKPad pages' CSP, sent REPORT-ONLY (headers() below). Scripts from this site only ('unsafe-inline': Next's own
// inline bootstrap/flight scripts, same as /tools); the network only to this site (Starknet RPC relay + APIs), the hosts
// the bridge / wallets call from the browser, and WalletConnect / Coinbase Wallet. No frame-ancestors here: browsers
// ignore it in report-only, and the site CSP already enforces frame-ancestors 'none'.
const STARKPAD_CSP_REPORT_ONLY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' https://api.relay.link https://aggregator-api.kyberswap.com https://lite-api.jup.ag https://api.mainnet-beta.solana.com " +
    "https://solana-rpc.publicnode.com https://sender.helius-rpc.com https://mainnet.base.org https://arb1.arbitrum.io https://iris-api.circle.com " +
    // AVNU's paymaster: the STARKPad account's network fee in USDC when it holds no STRK (lib/starknet/paymaster.ts)
    "https://starknet.paymaster.avnu.fi " +
    // Layerswap's swap record, read before a bridge-out is signed (lib/client/bridgeOutCheck.ts)
    "https://api.layerswap.io " +
    "https://*.walletconnect.com wss://*.walletconnect.com https://*.walletconnect.org wss://*.walletconnect.org https://*.reown.com wss://*.reown.com " +
    "https://*.coinbase.com wss://*.coinbase.com " +
    // read from the viewer's browser on terminal pages (audit 2026-12-07 #8): GeckoTerminal OHLCV (lib/terminalGt.ts, its quota
    // is per IP), Arc's RPCs (terminal trades on Arc), Starknet Sepolia (oracle testnet), Aptos and Hyperliquid reads
    "https://api.geckoterminal.com https://*.arc.io https://rpc.testnet.arc.network https://arc.gateway.tenderly.co " +
    "https://starknet-sepolia-rpc.publicnode.com https://api.mainnet.aptoslabs.com https://api.hyperliquid.xyz",
  // + TradingView's embeddable chart, as an iframe only (the bundle desk's STRK/USD card, components/bundle/DeskStrkChart.tsx;
  // no TradingView script runs on our pages, so script-src is unchanged)
  "frame-src 'self' https://verify.walletconnect.com https://verify.walletconnect.org https://keys.coinbase.com https://s.tradingview.com",
  "base-uri 'self'",
  "object-src 'none'",
  "form-action 'self'",
].join("; ");
/** INK Launcher's own build: it serves Ink and nothing else, on any host. */
const inkOnlyBuild = (served) => served.length === 1 && served[0] === "ink-mainnet";
/** On INK Launcher's own build every page runs scripts of this site alone: the Bundler and the bulk bridge hold private keys
 *  in the tab. Inline ones stay allowed (Next starts its pages with them), and so does what a wallet's extension or a
 *  worker of the page itself brings. Where a page may send to is not limited (a list too short would cut a wallet off), but
 *  for the Bundler: inkKeyPage().
 *  Not in `next dev`, which runs its pages through eval. */
const inkScripts = () => (process.env.NODE_ENV === "production" && inkOnlyBuild(String(process.env.NEXT_PUBLIC_CHAINS ?? "").split(",").map((k) => k.trim()).filter(Boolean))
  ? "; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob: chrome-extension: moz-extension: safari-web-extension:" : "");
/** INK Launcher's Bundler has the keys of many wallets in its page while it is open, imported ones among them, and the page that makes
 *  new wallets has theirs. So on INK's own build these two may also send only where they have to: to this site, to Ink's public nodes (lib/inkpad/nodes.ts, lib/chains.ts), to
 *  the node a build is given, and to WalletConnect where that is switched on. A script that got in all the same would have nowhere
 *  to send a key to. Each is opened and left as a document of its own (lib/inkpad/ownPage.ts), so this rule is always in force
 *  there and never on the others. What a wallet's extension puts into a page stays allowed. Tested in scripts/inkpad-secrets.test.mjs. */
const EXTENSIONS = "chrome-extension: moz-extension: safari-web-extension:";
const inkKeyPage = () => {
  const scripts = inkScripts();
  if (!scripts) return [];
  let own = "";
  try { own = ` ${new URL(process.env.NEXT_PUBLIC_RPC_INK_MAINNET ?? "").origin}`; } catch { /* none given */ }
  const phone = (process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "").trim() ? ["walletconnect.com", "walletconnect.org", "reown.com"].map((h) => ` https://*.${h} wss://*.${h}`).join("") : "";
  return ["/ink/bundle", "/ink/wallets"].map((source) => ({
    source,
    headers: [{
      key: "Content-Security-Policy",
      value: [
        "default-src 'self'",
        scripts.slice(2),
        `style-src 'self' 'unsafe-inline' ${EXTENSIONS}`,
        `img-src 'self' data: blob: https://cdn.dexscreener.com ${EXTENSIONS}`,
        `font-src 'self' data: ${EXTENSIONS}`,
        "worker-src 'self' blob:",
        `connect-src 'self' https://rpc-gel.inkonchain.com https://rpc-qnd.inkonchain.com https://ink.gateway.tenderly.co https://ink.drpc.org${own}${phone} ${EXTENSIONS}`,
        `frame-src${phone ? " https://verify.walletconnect.com https://verify.walletconnect.org" : ""} ${EXTENSIONS}`,
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
        "upgrade-insecure-requests",
      ].join("; "),
    }],
  }));
};
/** The API that INK Launcher's pages use, beside its own routes (/api/ink-…) and /api/token/<address>/…. This code also
 *  serves other sites, and their routes (some open to anybody and heavy, some with another site's name in the answer) are
 *  not INK's to answer: on INK's own build everything that is not named here is a plain 404. Whole names: "health" does not
 *  open what lies below it. scripts/inkpad-rules.test.mjs walks INK's pages and fails when they name a route that is
 *  neither here nor on its list of what INK does not have. */
const INK_API = ["account-value", "bridge", "client-error", "dev/price", "fee-model", "health", "logo", "relay", "tokens", "wallet",
  // resting orders and referrals, in a build that has them (lib/live/flag.ts, lib/inkpad/site.ts)
  ...(process.env.NEXT_PUBLIC_LIVE_ORDERS === "1" ? ["live/conditions"] : []), ...(process.env.NEXT_PUBLIC_INK_REFERRALS === "1" ? ["referral"] : [])];
/** Asked by the bridge page alone, to finish a transfer that was started on the page it had before. */
const INK_BRIDGE_API = ["arc/rpc", "cctp"];
/** Who asks for a token page only to show a link to it: X, Telegram, Discord, search engines, scripts. */
const LINK_READERS = ".*(?:[Bb]ot|[Cc]rawl|[Ss]pider|[Ss]lurp|[Pp]review|facebookexternalhit|facebookcatalog|Facebot|WhatsApp|Viber|Yeti|Google-|-Google|GoogleOther|Lighthouse|ia_archiver|bitly|tumblr|vkShare|quora|[Ee]mbedly|[Oo]pen[Gg]raph|[Uu]nfurl|curl/|[Ww]get|python|axios|node|undici|okhttp|Go-http|Java/).*";
const nextConfig = {
  reactStrictMode: true,
  // The site's CSS (~30 KB gz, Tailwind) goes into the HTML instead of a render-blocking <link>. Measured 2026-11-11 on
  // a throttled phone: the stylesheet shared the line with ~40 async chunks and the fonts and landed at ~3.8 s, so
  // nothing painted until then although the HTML (price included, server-seeded) had arrived at ~0.5 s.
  // The HTML is no-store anyway, so nothing cacheable is lost (node_modules/next/dist/docs/.../inlineCss.md).
  // INK Launcher's own build links it instead: its pages carried the sheet three times each (once as a style tag, twice in
  // the page data), and again on every page change. From the CDN it is one cached file for the whole visit.
  experimental: { inlineCss: String(process.env.NEXT_PUBLIC_CHAINS ?? "").trim() !== "ink-mainnet" },
  // no "X-Powered-By: Next.js" fingerprint on every response (audit 2026-11-02)
  poweredByHeader: false,
  env: {
    NEXT_PUBLIC_BUILD_STAMP: BUILD_STAMP,
    // Public on-chain addresses (never secrets), baked into the browser bundle at BUILD time so the STARKPad account's
    // signing guard (lib/starknet/signPolicy.ts) can recognise STARKPad's fee wallet and router without trusting a server
    // answer. Absent at build: those calls fall back to the confirm sheet (one extra click), never to auto-signing.
    NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT: process.env.NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT || process.env.STARKPAD_FEE_RECIPIENT || "",
    NEXT_PUBLIC_STARKPAD_ROUTER: process.env.NEXT_PUBLIC_STARKPAD_ROUTER || process.env.STARKPAD_ROUTER || "",
  },
  // A running dev server regenerates .next/dev/types independently. Production
  // validates its own generated routes without racing that development output.
  typescript: {
    // NEXT_TSCONFIG_PATH: an isolated build's own tsconfig (one that includes its NEXT_DIST_DIR types).
    tsconfigPath: process.env.NEXT_TSCONFIG_PATH || (process.env.NODE_ENV === "production" ? "tsconfig.build.json" : "tsconfig.json"),
    // Local isolated builds only (never set on Vercel): type-check separately with tsc while other
    // work-in-progress files are mid-edit.
    ...(process.env.NEXT_SKIP_TYPECHECK === "1" ? { ignoreBuildErrors: true } : {}),
  },
  // Next 16 defaults to Turbopack. Pin its root to this app so the parent workspace
  // lockfile is not mistaken for the build boundary. The webpack aliases below remain
  // available as a conservative fallback (`next build --webpack`).
  turbopack: { root: __dirname },
  // Self-hosted builds (fly/Dockerfile): a standalone server with only the files it needs.
  ...(process.env.NEXT_OUTPUT === "standalone" ? { output: "standalone" } : {}),
  // Isolated local builds (NEXT_DIST_DIR=.next-xyz next build / next start) never touch .next.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  ...(basePath ? { basePath } : {}),
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), browsing-topics=()",
          },
          { key: "Strict-Transport-Security", value: "max-age=31536000" },
          // No framing by other sites (clickjacking on pages that sign), and safe baselines that
          // don't restrict scripts or styles.
          { key: "Content-Security-Policy", value: `frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'; upgrade-insecure-requests${inkScripts()}` },
        ],
      },
      // The Solana ⇄ Arc tools hold the visitor's derived wallet keys in the tab: in production the page may load
      // scripts only from this site and talk only to the hosts it needs (Circle + the Solana and Arc RPCs, measured
      // 2026-10-31), so an injected or compromised script has nowhere to send a key. Overrides the site CSP above.
      ...(process.env.NODE_ENV === "production" ? [{
        source: "/tools",
        headers: [{
          key: "Content-Security-Policy",
          value: [
            "default-src 'self'",
            "script-src 'self' 'unsafe-inline'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "font-src 'self' data:",
            "worker-src 'self' blob:",
            // + every chain's RPC the "Any chain" mover calls (lib/bulk/chains.ts BULK_RPC_ORIGINS, pinned by scripts/bulk-route.test.mjs).
            "connect-src 'self' https://iris-api.circle.com https://solana-rpc.publicnode.com https://rpc.blockdaemon.mainnet.arc.io https://rpc.quicknode.mainnet.arc.io https://rpc.mainnet.arc.io " +
              "https://ethereum-rpc.publicnode.com https://mainnet.base.org https://arb1.arbitrum.io https://optimism.gateway.tenderly.co https://polygon-bor-rpc.publicnode.com " +
              "https://api.avax.network https://mainnet.unichain.org https://evm.cronos.org https://rpc.hyperliquid.xyz https://sentry.evm-rpc.injective.network " +
              "https://rpc-gel.inkonchain.com https://rpc.linea.build https://rpc.monad.xyz https://rpc.morph.network https://rpc.pharos.xyz https://rpc.plasma.to " +
              "https://rpc.plume.org https://evm-rpc.sei-apis.com https://rpc.soniclabs.com https://worldchain-mainnet.g.alchemy.com https://rpc.xinfin.network " +
              "https://bsc-rpc.publicnode.com https://rpc.mainnet.chain.robinhood.com https://mainnet.era.zksync.io https://rpc.mantle.xyz https://rpc.scroll.io " +
              "https://forno.celo.org https://mainnet.mode.network https://rpc.berachain.com https://api.mainnet.abs.xyz https://elyspad-api.fly.dev https://elysium-node.fly.dev " +
              // each chain's fallback RPCs (lib/cctp.ts RPC_ALTERNATES): blocked here, a throttled first endpoint failed the tool outright (audit r6-tools-4)
              "https://arc.gateway.tenderly.co https://arc-mainnet.drpc.org https://5042.rpc.thirdweb.com https://eth.drpc.org https://cloudflare-eth.com " +
              "https://base-rpc.publicnode.com https://base.drpc.org https://arbitrum-one-rpc.publicnode.com https://arbitrum.drpc.org https://optimism-rpc.publicnode.com " +
              "https://optimism.drpc.org https://polygon.drpc.org https://avalanche-c-chain-rpc.publicnode.com https://avalanche.drpc.org https://rpc.xdcrpc.com " +
              "https://zksync.drpc.org https://1rpc.io https://rpc-qnd.inkonchain.com https://ink.gateway.tenderly.co https://ink.drpc.org " +
              // Relay quotes + fill status from the visitor's browser (lib/client/relayDirect.ts): the server's shared quota was refused
              "https://api.relay.link",
            "frame-src 'none'",
            "frame-ancestors 'none'",
            "base-uri 'self'",
            "object-src 'none'",
            "form-action 'self'",
            "upgrade-insecure-requests",
          ].join("; "),
        }],
      }] : []),
      ...inkKeyPage(),
      // INK Launcher's own pictures carry a mark of their content in the address (?v=, lib/inkpad/art.ts): a changed picture
      // is a new address, so a browser keeps each one for good instead of asking about it on every visit.
      ...["/ink-icons/:path*", "/ink-stills/:path*"].map((source) => ({ source, has: [{ type: "query", key: "v" }], headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }] })),
      // The logo proxy serves third-party image bytes: sandboxed, no scripts, even if an SVG is
      // opened directly (a later matching rule overrides the site CSP above for this path).
      {
        source: "/api/logo",
        headers: [{ key: "Content-Security-Policy", value: "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox" }],
      },
      // STARKPad pages hold the STARKPad account's key in the tab (lib/client/virtualStarknet.ts). REPORT-ONLY first
      // (audit 2026-12-07 M1): violations show in the browser console, nothing is blocked; enforce once it reports clean.
      // frame-ancestors 'none' is already ENFORCED for every path by the site CSP above.
      ...["/starknet", "/starknet/:path*", "/terminal/:path*"].map((source) => ({ source, headers: [{ key: "Content-Security-Policy-Report-Only", value: STARKPAD_CSP_REPORT_ONLY }] })),
    ];
  },
  // Bare-domain visitors (0xvault.dev/) land on the Portfolio page rather than the app root.
  async redirects() {
    if (!basePath) return [];
    // STARKPad's own domain: starkpad.fun opens STARKPad, not the 0xvault portfolio.
    // + starkpad.unipad.club (owner 2026-11-03), the same product on UniPad's domain (lib/site.ts STARKPAD_HOST_RE)
    const starkpad = [{ type: "host", value: "(?:www\\.)?starkpad\\.fun|starkpad\\.unipad\\.club" }];
    // Pad's own domain: Pad only. STARKPad is its own product on starkpad.fun, so its pages
    // (and Starknet token pages) open there; the bare domain opens Pad's home.
    const pad = [{ type: "host", value: "(?:www\\.)?pad\\.(?:cc|club)" }];
    // ElysPad's own domain (lib/site.ts ELYSPAD_HOST_RE): UniPad's sister site on Elysium. Its home is Elysium's
    // launchpad page, and the Arc-only redirects below leave its Elysium chain page alone.
    // elyspad.unipad.club is its domain (owner 2026-11-03); elyspad.fun stays as an alias
    const elyspad = [{ type: "host", value: "(?:www\\.)?elyspad\\.(?:fun|club)|(?:elysium|elyspad)\\.unipad\\.club|(?:elysium|elyspad)\\.localhost" }];
    const elysHome = "/chain/elysium-mainnet";
    // Only while this build serves Elysium (named in NEXT_PUBLIC_CHAINS, which the release adds with the live pad):
    // before that its chain page is a 404, so elyspad.fun keeps the ordinary home and /chain/elysium-mainnet goes to Arc.
    const elysServed = (process.env.NEXT_PUBLIC_CHAINS ?? "").split(",").map((s) => s.trim()).includes("elysium-mainnet");
    // The extra launch chains (lib/arcOnly.ts parseLaunchExtra, same rules: opt-in, only these two keys) keep their chain
    // page too, once this build serves them (NEXT_PUBLIC_CHAINS). Mirrored here: next.config can't import the TS module.
    const served = (process.env.NEXT_PUBLIC_CHAINS ?? "").split(",").map((s) => s.trim());
    const extraRaw = (process.env.NEXT_PUBLIC_LAUNCH_EXTRA ?? "").trim().toLowerCase();
    const extraAll = ["robinhood", "bsc-mainnet"];
    const extraWant = ["", "0", "off", "false", "none"].includes(extraRaw) ? [] : ["1", "on", "true", "all"].includes(extraRaw) ? extraAll : extraAll.filter((k) => extraRaw.split(",").map((x) => x.trim()).includes(k));
    const extraKeep = extraWant.filter((k) => served.includes(k));
    const arcOnlyKeep = "(?:" + ["arc-mainnet", ...(elysServed ? ["elysium-mainnet"] : []), ...extraKeep].join("|") + ")";
    const stark = "https://starkpad.fun" + basePath;
    // Same default as lib/arcOnly.ts (on unless NEXT_PUBLIC_ARC_ONLY=0).
    const arcOnly = (process.env.NEXT_PUBLIC_ARC_ONLY ?? "1") !== "0";
    // UniPad Terminal cutover: on the UniPad / Pad brands (NOT starkpad.fun) /terminal IS the real
    // UniPad Terminal (terminal.unipad.club). The bare landing, and the token pages for the chains it
    // serves — arc, solana, starknet, base, ethereum (verified 2026-10-22: /api/market 200 + /coin
    // pages render) — redirect there; Solana's token URL omits the chain segment (/coin/<addr>). Every
    // OTHER chain (ton, tron, arbitrum, zksync, …), the no-chain case, and the explorer landing stay on
    // the launchpad explorer (the catch-all /terminal rules further down) — no broken pages.
    const uniBrand = [{ type: "host", value: "(?:www\\.)?(?:unipad\\.(?:club|family)|pad\\.(?:cc|club))" }];
    const term = "https://terminal.unipad.club";
    // launchpad chain param → real-terminal token URL (only chains the terminal is confirmed to serve).
    const termChain = [
      ["arc-mainnet", `${term}/coin/arc/:addr`],
      // starknet: NOT sent there (owner, 2026-10-27): Starknet token pages on unipad.club open the real STARKPad
      // trading page (swap, bundles, advanced orders, rewards) served by this app.
      ["solana", `${term}/coin/:addr`],
      ["base-mainnet", `${term}/coin/base/:addr`],
      ["ethereum-mainnet", `${term}/coin/ethereum/:addr`],
      ["ethereum", `${term}/coin/ethereum/:addr`],
    ];
    // Each chain gets a rule for the bare domain (/terminal/<addr>) and the /launchpad form.
    const termToken = termChain.flatMap(([chain, destination]) => [
      { source: "/terminal/:addr", has: [...uniBrand, { type: "query", key: "chain", value: chain }], destination, basePath: false, permanent: true },
      { source: "/terminal/:addr", has: [...uniBrand, { type: "query", key: "chain", value: chain }], destination, permanent: true },
    ]);
    // INK Launcher's own deployment (a build that serves Ink and nothing else, on any host) and its own domain on any
    // other build: every page there is INK Launcher's. The shared pages wear another site's name, so each one with an INK
    // page of its own opens that page and every other one opens INK's home. API routes, build files and public files
    // are untouched. Checked in a browser run by ci/inkpad-e2e.mjs.
    const inkHosts = (process.env.NEXT_PUBLIC_INKPAD_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h));
    const inkBuild = inkOnlyBuild(served);
    const inkHas = inkBuild ? {} : { has: [{ type: "host", value: inkHosts.map((h) => h.replace(/\./g, "\\.")).join("|") }] };
    const inkOnly = inkBuild || inkHosts.length ? [
      ...(inkBuild ? [{ source: "/", destination: `${basePath}/ink`, basePath: false, permanent: false }] : []),
      // what people type outside the basePath: inklauncher.fun/launch, /ink/launch, /token/0x…, /0x…, and anything mistyped
      ...(basePath ? [
        { source: "/:page(launch|terminal|bridge|tools|docs|portfolio|bundle|airdrop)", destination: `${basePath}/ink/:page` },
        { source: "/ink/:rest*", destination: `${basePath}/ink/:rest*` },
        ...["/token/:addr(0x[0-9a-fA-F]{40})", "/:addr(0x[0-9a-fA-F]{40})"].map((source) => ({ source, destination: `${basePath}/ink/token/:addr` })),
        { source: `/:path((?!${basePath.slice(1)}(?:/|$)|_next(?:/|$)|_vercel(?:/|$)|api(?:/|$))[^.]+)`, destination: `${basePath}/ink` },
      ].map((r) => ({ ...r, ...inkHas, basePath: false, permanent: false })) : []),
      { source: "/", ...inkHas, destination: "/ink", permanent: false },
      { source: "/token/:addr(0x[0-9a-fA-F]{40})", ...inkHas, destination: "/ink/token/:addr", permanent: false },
      { source: "/create", ...inkHas, destination: "/ink/launch", permanent: false },
      { source: "/:page(terminal|bridge|tools|docs|portfolio|bundle)/:rest*", ...inkHas, destination: "/ink/:page", permanent: false },
      { source: "/:path((?!ink(?:/|$)|api(?:/|$)|_next(?:/|$))[^.]+)", ...inkHas, destination: "/ink", permanent: false },
      // A dot further on makes no file of it: /u/a.b opened another site's page here. The folders of public/ are named, and
      // scripts/inkpad-rules.test.mjs holds this list against the folders, and this rule against every page there is.
      { source: "/:page((?!_|(?:ink|api|chains|ink-icons|ink-stills|logos)(?:/|$))[^./]+)/:rest*", ...inkHas, destination: "/ink", permanent: false },
    ] : [];
    return [
      // www.starkpad.fun -> starkpad.fun, every path (audit 2026-12-07 L1): the STARKPad account's signed SIWE/SIWS text
      // names starkpad.fun, so on www the wallet showed a domain-mismatch warning to real users. Redirecting keeps every
      // existing account (same text, same key); signing with the www host would have opened different accounts.
      // INK Launcher's own domain(s) (NEXT_PUBLIC_INKPAD_HOSTS, comma separated): the bare domain opens INK Launcher.
      ...((process.env.NEXT_PUBLIC_INKPAD_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)).length
        ? [{ source: "/", has: [{ type: "host", value: (process.env.NEXT_PUBLIC_INKPAD_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)).map((h) => h.replace(/\./g, "\\.")).join("|") }], destination: `${basePath}/ink`, basePath: false, permanent: false }]
        : []),
      ...inkOnly,
      { source: "/:path*", has: [{ type: "host", value: "www\\.starkpad\\.fun" }], destination: "https://starkpad.fun/:path*", basePath: false, permanent: false },
      { source: "/", has: starkpad, destination: `${basePath}/starknet`, basePath: false, permanent: false },
      // Listing forms point at starkpad.fun/docs (outside the basePath): STARKPad's docs and contracts page.
      { source: "/docs", has: starkpad, destination: `${basePath}/starknet/docs`, basePath: false, permanent: true },
      { source: "/", has: pad, destination: basePath, basePath: false, permanent: false },
      ...(elysServed ? [
        { source: "/", has: elyspad, destination: `${basePath}${elysHome}`, basePath: false, permanent: false },
        // (basePath applies: /launchpad on elyspad.fun opens Elysium too, not UniPad's Arc home)
        { source: "/", has: elyspad, destination: elysHome, permanent: false },
      ] : [{ source: "/", has: elyspad, destination: basePath, basePath: false, permanent: false }]),
      // ElysPad short links (elyspad.unipad.club/create, /bundle, /swap…) answered 404 outside the basePath: send them in.
      // /swap is Elysium's swap there (the nav's own link).
      { source: "/swap", has: elyspad, destination: `${basePath}/swap/elysium`, basePath: false, permanent: false },
      // ...and inside the basePath too (in-app links are /launchpad/swap): it opened the ARC swap on the Elysium site
      // (2026-11-11). Only without ?chain=: an explicit network still opens; Arc itself is sent to unipad.club (lib/site.ts).
      { source: "/swap", has: elyspad, missing: [{ type: "query", key: "chain" }], destination: "/swap/elysium", permanent: false },
      { source: "/:page(create|bundle|swap|portfolio|token|chain|owner|upcoming|whitepaper|terms|revoke)/:rest*", has: elyspad, destination: `${basePath}/:page/:rest*`, basePath: false, permanent: false },
      // unipad.family: the central site, every product on it; the bare domain opens the home page.
      { source: "/", has: [{ type: "host", value: "(?:www\\.)?unipad\\.(?:family|app|club)" }], destination: basePath, basePath: false, permanent: false },
      // UniPad's hub (app/(site)/unipad) is unipad.family's home, served at /launchpad by the rewrite
      // below; any other host asking for it directly gets that host's own home.
      { source: "/unipad", missing: [{ type: "host", value: "(?:www\\.)?unipad\\.(?:family|app|club)" }], destination: "/", permanent: false },
      // ARC-ONLY LAUNCHER (owner 2026-11-02: "for launcher, keep it for arc only"): every other chain's launch
      // page opens the Arc launcher instead, on every host but starkpad.fun (STARKPad is its own product, and
      // UniPad hosts send its pad there). Pages are kept, not deleted; NEXT_PUBLIC_ARC_ONLY=0 brings them back.
      // Bridge, Bulk send and the cross-chain tools are untouched. Token pages on other chains still open.
      ...(arcOnly ? [
        // /dev (Pro launch) is Arc-only itself since 2026-11-02 (components/dev/ProLaunch.tsx PRO_ARC_ONLY), so it stays.
        ...["/near", "/near/create", "/stellar", "/stellar/create", "/ton", "/ton/create"].map((source) =>
          ({ source, missing: starkpad, destination: "/create", permanent: false })),
        { source: "/chains", missing: starkpad, destination: "/chain/arc-mainnet", permanent: false },
        // Elysium is launchable next to Arc (lib/arcOnly.ts LAUNCH_KEYS) once served, so its chain page then stays on
        // every host. Anchored: "arc-mainnetfoo" is another key and goes to Arc too.
        { source: `/chain/:key((?!${arcOnlyKeep}$)[^/]+)`, missing: starkpad, destination: "/chain/arc-mainnet", permanent: false },
        { source: "/starknet", has: uniBrand, destination: `${stark}/starknet`, permanent: false },
        { source: "/starknet/curve", has: uniBrand, destination: `${stark}/starknet/curve`, permanent: false },
      ] : []),
      { source: "/starknet", has: pad, destination: `${stark}/starknet`, permanent: false },
      { source: "/starknet/:rest*", has: pad, destination: `${stark}/starknet/:rest*`, permanent: false },
      // --- UniPad Terminal cutover (must precede the pad→starkpad /terminal rule and the explorer
      // catch-alls below, so the UniPad/Pad brands reach the real terminal first). ---
      { source: "/terminal", has: uniBrand, destination: term, basePath: false, permanent: true },
      ...termToken,
      { source: "/terminal/:addr", has: [...pad, { type: "query", key: "chain", value: "starknet" }], destination: `${stark}/terminal/:addr`, permanent: false },
      // The whitepaper: STARKPad's own copy (its fees and contracts) on starkpad.fun.
      { source: "/whitepaper", has: starkpad, destination: "/starknet/whitepaper", permanent: false },
      { source: "/docs", has: starkpad, destination: "/starknet/docs", permanent: true },
      // starkpad.fun is STARKPad only: Pad's own pages (its bridge, swap, launch...) send a
      // visitor to STARKPad instead. (Data, assets and Starknet token pages are left alone.)
      // Except the stock route B deploy console (/owner/stocks-deploy, owner 2026-12-13): it is STARKPad's own page, gated by
      // its own build flag + runtime switch + wallet list (lib/stockDeploy/flag.ts); the rest of /owner still goes home.
      { source: "/:page((?!starknet|terminal|api|_next|starkpad|favicon|icon|robots|manifest|apple-touch|images|logos|chains|tokens|owner/stocks-deploy/?$|owner/stats/?$)[^/.]+)/:rest*", has: starkpad, destination: "/starknet", permanent: false },
      // (basePath applies to these: source and destination are both under /launchpad)
      { source: "/terminal", has: starkpad, destination: "/starknet", permanent: false },
      // STARKPad's terminal is Starknet's own (owner 2026-12-08: no other site's name on STARKPad). A token page asked
      // for on another chain (?chain=arc-mainnet) or by a non-Starknet address rendered the other site's terminal on
      // starkpad.fun; both open STARKPad's home instead. A Starknet address is 0x + 41 to 64 hex digits.
      { source: "/terminal/:addr", has: [...starkpad, { type: "query", key: "chain", value: "(?!starknet$).*" }], destination: "/starknet", permanent: false },
      { source: "/terminal/:addr((?!0x[0-9a-fA-F]{41,64}$)[^/]+)", has: starkpad, destination: "/starknet", permanent: false },
      // The other site's own image files (its link-preview card, its marks) are not served on STARKPad's domain.
      // (unipad-sw.js stays: it is the alerts service worker's address, which browsers already hold.)
      { source: "/:file(unipad-(?!sw\\.js$)[^/]+)", has: starkpad, destination: "/starknet", permanent: false },
      { source: "/", has: starkpad, destination: "/starknet", permanent: false },
      { source: "/", destination: `${basePath}/portfolio`, basePath: false, permanent: false },
      // 0xvault.dev/bridge is the short, shareable entry to the bridge. Next refuses an
      // internal REWRITE across a basePath ("rewrites urls outside of the basePath"), and
      // rewriting through an absolute URL would make the site proxy itself on every request -
      // an extra hop in front of a page that signs transactions. A redirect instead: one hop,
      // on entry only, and the address bar then shows the real path.
      { source: "/bridge", destination: `${basePath}/bridge`, basePath: false, permanent: false },
      // Browsers and wallets (Phantom shows it in its signing pop-up) ask the DOMAIN ROOT for these, not the
      // basePath: they answered 404 in every page's console.
      ...(basePath ? [
        { source: "/favicon.ico", destination: `${basePath}/favicon.ico`, basePath: false, permanent: true },
        { source: "/apple-touch-icon.png", destination: `${basePath}/apple-touch-icon.png`, basePath: false, permanent: true },
        { source: "/apple-touch-icon-precomposed.png", destination: `${basePath}/apple-touch-icon.png`, basePath: false, permanent: true },
      ] : []),
      // 0xvault.dev/dev: the pro launch page, same reasoning as /bridge.
      { source: "/dev", destination: `${basePath}/dev`, basePath: false, permanent: false },
      // 0xvault.dev/terminal/<token> and /communities: the shareable token pages, same reasoning.
      { source: "/terminal", destination: `${basePath}/terminal`, basePath: false, permanent: false },
      { source: "/terminal/:path*", destination: `${basePath}/terminal/:path*`, basePath: false, permanent: false },
      { source: "/communities", destination: `${basePath}/communities`, basePath: false, permanent: false },
      // unipad.club/otc: the OTC desk's short link, same reasoning as /bridge (query kept: ?tab=, ?listing=).
      { source: "/otc", destination: `${basePath}/otc`, basePath: false, permanent: false },
      { source: "/otc/:path*", destination: `${basePath}/otc/:path*`, basePath: false, permanent: false },
      // unipad.club/tools: the Solana ⇄ Arc bulk sender + vanity wallets, same short-link reasoning.
      { source: "/tools", destination: `${basePath}/tools`, basePath: false, permanent: false },
      // unipad.club/revoke: the all-chain approval revoker's short link.
      { source: "/revoke", destination: `${basePath}/revoke`, basePath: false, permanent: false },
      { source: "/starknet", destination: `${basePath}/starknet`, basePath: false, permanent: false },
      { source: "/starkpad", destination: `${basePath}/starknet`, basePath: false, permanent: false },
      // Crawlers only ever ask the ORIGIN for /robots.txt, and this app is the origin: without
      // this the file existed at /launchpad/robots.txt where nothing reads it, and the root
      // answered 404. Google and Bing follow a same-host redirect for robots.txt.
      { source: "/robots.txt", destination: `${basePath}/robots.txt`, basePath: false, permanent: false },
      // Same for the other origin-level files: AI engines look for /llms.txt at the root (llmstxt.org).
      ...["/llms.txt", "/llms-full.txt", "/sitemap.xml"].map((source) => ({ source, destination: `${basePath}${source}`, basePath: false, permanent: false })),
      // LAST, so every rule above wins: any other address outside the basePath on STARKPad's domain opens STARKPad's
      // home. It answered the shared 404 page, whose link-preview tags are the other site's (owner 2026-12-08).
      { source: "/:path((?!launchpad\\b|\\.well-known/).*)", has: starkpad, destination: `${basePath}/starknet`, basePath: false, permanent: false },
    ];
  },
  // 0xvault.dev/guard is a separate app (0xvault.guard wallet-security scanner)
  // deployed on its own Vercel project. Proxy the path across so both live on
  // one domain. basePath:false = these are absolute paths, not /launchpad/*.
  async rewrites() {
    const homeChain = (process.env.NEXT_PUBLIC_HOME_CHAIN ?? "").trim();
    const served = (process.env.NEXT_PUBLIC_CHAINS ?? "").split(",").map((x) => x.trim());
    const homeChainDest = /^[a-z0-9-]+$/.test(homeChain) && served.includes(homeChain) ? `/chain/${homeChain}` : "/unipad";
    if (inkOnlyBuild(served)) {
      return {
        beforeFiles: [
          // (the shared file at this address describes another site)
          ...["/llms.txt", "/llms-full.txt"].map((source) => ({ source, destination: "/ink/llms.txt" })),
          { source: `/api/:path((?!(?:${[...INK_API, ...INK_BRIDGE_API].join("|")})$|(?:ink-[a-z-]+|token)(?:/|$)).+)`, destination: "/api/closed" },
          // not an address at all
          { source: "/ink/token/:path((?!0x[0-9a-fA-F]{40}(?:/|$)).+)", destination: "/ink/lost" },
          // A token page is one kept copy for people. A link preview gets the token as it reads at that moment: X keeps the
          // first one it sees for days, and a link is often shared a second after the launch.
          { source: "/ink/token/:address(0x[0-9a-fA-F]{40})", has: [{ type: "header", key: "user-agent", value: LINK_READERS }], destination: "/ink/token/:address/preview" },
        ],
        afterFiles: [],
        // Nothing matched (a mistyped address, an old link): INK Launcher's own "not found" page, with a 404.
        fallback: [{ source: "/:path((?!api/|_next/).*)", destination: "/ink/lost" }],
      };
    }
    const guard = "https://drainer-guard.vercel.app";
    // (same hosts as redirects() above and lib/site.ts STARKPAD_HOST_RE)
    const starkpad = [{ type: "host", value: "(?:www\\.)?starkpad\\.fun|starkpad\\.unipad\\.club" }];
    return {
      // unipad.family/launchpad is UniPad's multichain hub, and the address bar keeps that URL.
      // beforeFiles: otherwise the home page (app/(site)/page.tsx) answers "/" first.
      beforeFiles: [
        // NEXT_PUBLIC_HOME_CHAIN (owner 2026-11-06: "make elysium as the main landing page there"): that chain's page is
        // unipad.club's home instead (UniPad-branded; Arc stays in the chain picker, the hub at /launchpad/unipad).
        // Reversible: unset it and the hub is the home again. Only a chain this build serves.
        { source: "/", has: [{ type: "host", value: "(?:www\\.)?unipad\\.(?:family|app|club)" }], destination: homeChainDest },
        // STARKPad's own llms.txt on its own domain (the shared one describes the other site). beforeFiles: the
        // app's /llms.txt route would answer first otherwise.
        { source: "/llms.txt", has: starkpad, destination: "/starkpad-llms.txt" },
        { source: "/llms-full.txt", has: starkpad, destination: "/starkpad-llms.txt" },
      ],
      afterFiles: inkOnlyBuild(served) ? [] : [
        { source: "/guard", destination: `${guard}/guard`, basePath: false },
        { source: "/guard/:path*", destination: `${guard}/guard/:path*`, basePath: false },
      ],
      // Nothing matched (a mistyped address, an old link): on STARKPad's domain that opens STARKPad's home instead of
      // the shared 404 page, whose title and link-preview tags are the other site's. API and build files keep their
      // own 404 (app/api/[...missing] answers JSON).
      fallback: [
        { source: "/:path((?!api/|_next/).*)", has: starkpad, destination: "/starknet" },
      ],
    };
  },
  // viem ships ESM; nothing special needed for Next 14 app router
  webpack: (config) => {
    // wagmi's connector barrel references optional wallet SDKs we don't use
    // (porto, Coinbase, Safe…). Stub their deep imports so the bundle builds;
    // we only ever construct injected / walletConnect / mock connectors.
    //
    // ⚠ `@walletconnect/ethereum-provider` is deliberately NOT in this list any more.
    // It is a real dependency now (lib/wagmi.ts), and the connector reaches it through a
    // dynamic `import()`, so aliasing it to `false` resolved that import to nothing and
    // every WalletConnect attempt died with `dependency "@walletconnect/ethereum-provider"
    // not found`. Same for `@walletconnect/modal`: the QR modal lives in @reown/appkit,
    // which the provider lazy-imports, and stubbing that path would break the QR screen
    // and nothing else - a silent failure only reachable from a phone. Both stay
    // resolvable; both are lazy chunks, so an unset project id costs nothing.
    config.resolve.alias = {
      ...config.resolve.alias,
      "porto/internal": false,
      porto: false,
      "@base-org/account": false,
      "@coinbase/wallet-sdk": false,
      "@metamask/connect-evm": false,
      "@safe-global/safe-apps-sdk": false,
      "@safe-global/safe-apps-provider": false,
      accounts: false,
    };
    return config;
  },
};
module.exports = nextConfig;
