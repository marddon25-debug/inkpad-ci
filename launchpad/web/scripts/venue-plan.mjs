#!/usr/bin/env node

/**
 * Read-only deployment planner for the public /api/venues capability matrix.
 *
 * Safety properties:
 * - never reads or prints PRIVATE_KEY;
 * - never executes forge/cast or broadcasts a transaction;
 * - never emits a v4 deployment command while readiness is audit-blocked;
 * - leaves economic and authority decisions as deliberately invalid placeholders.
 */

const DEFAULT_API = "http://localhost:3100/api/venues";

function usage() {
  console.log(`0xVault venue planner (read-only)

Usage:
  npm run venues:plan -- --all
  npm run venues:plan -- --chain bsc-mainnet --venue v2
  npm run venues:plan -- --chain base-mainnet --venue v4
  npm run venues:plan -- --all --json

Options:
  --all                 list every configured chain (default when --chain is absent)
  --chain <key>         print an operator plan for one exact chain key
  --venue <v2|v4|all>   narrow the detailed plan (default: all)
  --api <url>           API base or /api/venues URL (default: ${DEFAULT_API})
  --json                print selected API data as JSON
  --help                show this help

This command does not inspect secrets, run Forge, or broadcast.`);
}

function parseArgs(argv) {
  const out = { chain: "", venue: "all", api: process.env.VENUE_API_URL || DEFAULT_API, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--all") continue;
    if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--chain") out.chain = argv[++i] || "";
    else if (arg === "--venue") out.venue = argv[++i] || "";
    else if (arg === "--api") out.api = argv[++i] || "";
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!out.api) throw new Error("--api requires a URL");
  if (!new Set(["v2", "v4", "all"]).has(out.venue)) throw new Error("--venue must be v2, v4, or all");
  return out;
}

function venueEndpoint(value) {
  const url = new URL(value);
  const path = url.pathname.replace(/\/$/, "");
  if (path === "/api") url.pathname = "/api/venues";
  else if (!path.endsWith("/api/venues")) url.pathname = `${path}/api/venues`.replace(/\/+/g, "/");
  return url.toString();
}

function stateMark(state) {
  return { live: "LIVE", deployable: "DEPLOY", "audit-blocked": "AUDIT", "adapter-required": "REDESIGN", unsupported: "N/A" }[state] || state.toUpperCase();
}

function printSummary(chains, upcomingMainnets = []) {
  const rows = chains.map((chain) => ({
    key: chain.key,
    id: chain.chainId || "-",
    vm: chain.vm,
    core: chain.launchpad === "live" ? "LIVE" : "PENDING",
    v2: stateMark(chain.v2.state),
    v4: stateMark(chain.v4.state),
  })).concat(upcomingMainnets.map((chain) => ({
    key: chain.key,
    id: chain.expectedChainId || "pending",
    vm: "evm",
    core: "SCHEDULED",
    v2: chain.compatibility?.v2?.state === "code-ready" ? "CODE" : "PENDING",
    v4: stateMark(chain.compatibility?.v4?.state || "unsupported"),
  })));
  console.table(rows);
  console.log("\nLegend: LIVE = our launcher is enabled; DEPLOY = verified venue, operator deploy needed; CODE = contract path is compatible but network data is pending; AUDIT = blocked; N/A = unsupported/unverified.");
  console.log("Detailed plan: npm run venues:plan -- --chain <key> --venue v2|v4");
}

function printUpcoming(chain) {
  console.log(`\n${chain.label} · ${chain.key} · ${chain.status}`);
  console.log(chain.venue);
  if (chain.expectedChainId) console.log(`Expected chain id: ${chain.expectedChainId} (venue registry; activation still waits for Circle's public network parameters)`);
  console.log(`Source: ${chain.sourceUrl}`);
  if (chain.technicalSourceUrl) console.log(`Technical source: ${chain.technicalSourceUrl}`);
  console.log("\nCompatibility:");
  for (const venue of ["v2", "v3", "v4"]) {
    const item = chain.compatibility?.[venue];
    if (item) console.log(`  ${venue.toUpperCase()} [${item.state}]: ${item.reason}`);
  }
  console.log("\nActivation blockers:");
  for (const item of chain.pending || []) console.log(`  - ${item}`);
  if (chain.prerequisites) {
    console.log("\nPublished venue prerequisites (addresses only; bytecode verification is still pending):");
    console.log(`  V3 factory: ${chain.prerequisites.v3?.factory || "-"}`);
    console.log(`  Arc USDC: ${chain.prerequisites.v3?.usdc || "-"}`);
    console.log(`  V3 fee tier: ${chain.prerequisites.v3?.feeTier ?? "-"}`);
    console.log(`  V2 factory: ${chain.prerequisites.v2?.factory || "-"}`);
    console.log(`  V2 router: ${chain.prerequisites.v2?.router || "-"}`);
    console.log(`  V4 PoolManager: ${chain.prerequisites.v4?.poolManager || "-"}`);
    console.log(`  V4 PositionManager: ${chain.prerequisites.v4?.positionManager || "-"}`);
  }
  console.log("\nReserved app settings:");
  for (const [name, value] of Object.entries(chain.operator || {})) console.log(`  ${name}: ${value}`);
  const reject = chain.rejectTestnetValues;
  if (reject) {
    console.log("\nHard stop — these are Arc TESTNET values and must not be reused for mainnet:");
    console.log(`  chain id: ${reject.chainId}`);
    for (const rpc of reject.rpcUrls || []) console.log(`  RPC: ${rpc}`);
    console.log(`  explorer: ${reject.explorer}`);
  }
  console.log("\nNo deployment command is emitted until a fresh write-capable mainnet RPC, audit approval, and release acknowledgement are present.");
}

function shellValue(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

function envLine(name, value, comment = "") {
  return `export ${name}=${shellValue(value)}${comment ? `  # ${comment}` : ""}`;
}

function printCommon(chain) {
  console.log(`\n${chain.label} · ${chain.key} · chain ${chain.chainId} · ${chain.network}`);
  console.log(`Core launchpad: ${chain.launchpad}`);
  console.log(`Preflight: curl -fsS ${shellValue(`http://localhost:3100/api/preflight?chain=${chain.key}`)} | jq '.ok, .checks[] | select(.status != "pass")'`);
  console.log(`RPC setting: ${chain.operator.rpcEnv} (use a dedicated archive-capable endpoint for production)`);
}

function printQuotes(chain) {
  const quotes = chain.operator.quotes || [];
  if (!quotes.length) return;
  console.log("\nQuote decisions (raw units; choose every minimum yourself):");
  quotes.slice(0, 4).forEach((quote, index) => {
    const n = index + 1;
    console.log(envLine(`QUOTE_${n}`, quote.address, `${quote.symbol}, ${quote.decimals} decimals`));
    console.log(envLine(`QUOTE_${n}_MIN`, `REQUIRED_${quote.symbol}_MIN_IN_RAW_UNITS`, "must be > 0"));
    console.log(envLine(`QUOTE_${n}_FEE`, "0", `change only if a ${quote.symbol} creation fee is intended`));
  });
}

function printV2(chain) {
  const venue = chain.v2;
  console.log(`\n[V2 · ${stateMark(venue.state)}] ${venue.label}`);
  console.log(venue.reason);
  if (venue.sourceUrl) console.log(`Source: ${venue.sourceUrl}`);

  if (venue.state === "unsupported") {
    console.log("No deployment command is available for this chain.");
    return;
  }
  if (venue.state === "live") {
    console.log(`Launcher: ${venue.launcher}`);
    console.log("Read-only validation:");
    console.log(`cast call ${venue.launcher} 'factory()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'locker()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'admin()(address)' --rpc-url "$RPC_URL"`);
    console.log(`App setting: ${chain.operator.v2LauncherEnv}=${venue.launcher}`);
    return;
  }

  const factory = venue.prerequisites?.factory;
  const router = venue.prerequisites?.router;
  if (!factory || !router) {
    console.log("Planner stopped: a complete verified factory/router pair is required.");
    return;
  }

  console.log("\nOperator config template (placeholders are intentionally invalid until you decide them):");
  console.log(envLine("EXPECT_CHAIN_ID", chain.chainId));
  console.log(envLine("RPC_URL", "REQUIRED_ARCHIVE_RPC_URL"));
  console.log(envLine("V2_FACTORY", factory));
  console.log(envLine("V2_ROUTER", router, "deploys the optional buy-side dividend route too"));
  console.log(envLine("FEE_RECIPIENT", "REQUIRED_TREASURY_OR_SAFE_ADDRESS", "immutable on the launcher"));
  console.log(envLine("PLATFORM_OWNER", "REQUIRED_SAFE_ADDRESS", "owns the LP locker"));
  console.log(envLine("PLATFORM_FEE_BPS", "REQUIRED_0_TO_200", "copied immutably into each new token"));
  printQuotes(chain);
  console.log("\nPRIVATE_KEY must already exist in your local shell or hardware-backed signing flow. This planner never reads or prints it.");
  console.log("Save the edited exports to contracts/.env.operator.local (gitignored), then:");
  console.log("cd ../contracts");
  console.log("source .env.operator.local");
  console.log('test -n "${PRIVATE_KEY:-}" || { echo "PRIVATE_KEY is not set" >&2; exit 1; }');
  console.log("\nDry run only — no transaction is sent:");
  console.log('forge script script/DeployV2.s.sol --rpc-url "$RPC_URL"');
  console.log("\nIRREVERSIBLE — type this only after the dry run, /owner preflight, address review, and explicit approval:");
  console.log('forge script script/DeployV2.s.sol --rpc-url "$RPC_URL" --broadcast --slow');
  console.log(`\nAfter deployment set ${chain.operator.v2LauncherEnv}=<V2Launcher>`);
  console.log(`If deployed, set ${chain.operator.v2DividendRouterEnv}=<V2DividendRouter>`);
}

function printV4(chain) {
  const venue = chain.v4;
  console.log(`\n[V4 · ${stateMark(venue.state)}] ${venue.label}`);
  console.log(venue.reason);
  if (venue.sourceUrl) console.log(`Source: ${venue.sourceUrl}`);

  if (venue.state === "unsupported") {
    console.log("No deployment command is available for this chain.");
    return;
  }
  if (venue.state === "audit-blocked") {
    console.log("No deploy or broadcast command is emitted while this gate is closed.");
    console.log("Close every finding in V4_HOOK_FROZEN.md, obtain the signed external report, update V4_DEPLOY_CHECKLIST.md, then flip the compile-time release fuse in an audited release.");
    return;
  }
  if (venue.state === "live") {
    console.log(`Launcher: ${venue.launcher}`);
    console.log("Read-only validation:");
    console.log(`cast call ${venue.launcher} 'poolManager()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'positionManager()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'hook()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'locker()(address)' --rpc-url "$RPC_URL"`);
    console.log(`cast call ${venue.launcher} 'admin()(address)' --rpc-url "$RPC_URL"`);
    console.log(`# Then prove hook.flagsOk(), hook.launchpad(), locker.launchpad(), and quoteAllowed(base); /api/preflight does all four.`);
    console.log(`App setting: ${chain.operator.v4LauncherEnv}=${venue.launcher}`);
    return;
  }

  const manager = venue.prerequisites?.poolManager;
  const positions = venue.prerequisites?.positionManager;
  const base = chain.operator.baseAsset;
  if (!manager || !positions || !base?.address) {
    console.log("Planner stopped: PoolManager, PositionManager, and wrapped base must all be verified.");
    return;
  }

  console.log("\nOperator config template:");
  console.log(envLine("EXPECT_CHAIN_ID", chain.chainId));
  console.log(envLine("RPC_URL", "REQUIRED_ARCHIVE_RPC_URL"));
  console.log(envLine("POOL_MANAGER", manager));
  console.log(envLine("POSITION_MANAGER", positions));
  console.log(envLine("WETH", base.address, base.symbol));
  console.log(envLine("PLATFORM", "REQUIRED_TREASURY_OR_SAFE_ADDRESS"));
  console.log(envLine("PLATFORM_OWNER", "REQUIRED_SAFE_ADDRESS"));
  console.log(envLine("PLATFORM_FEE_BPS", "REQUIRED_0_TO_200"));
  if (chain.network === "mainnet") {
    console.log(envLine("ALLOW_MAINNET_V4", "true", "only after the compile-time fuse and external-audit gate are closed"));
    console.log(envLine("V4_AUDIT_REPORT_SHA256", "REQUIRED_0X_PREFIXED_32_BYTE_SHA256", "digest of the final signed report"));
  }
  for (const symbol of ["USDC", "USDT"]) {
    const quote = (chain.operator.quotes || []).find((item) => item.symbol.toUpperCase() === symbol);
    if (quote) console.log(envLine(symbol, quote.address));
  }
  console.log("\nPRIVATE_KEY must already exist locally; this planner never reads or prints it.");
  console.log("Dry run only:");
  console.log('FOUNDRY_PROFILE=v4 forge script script-v4/DeployV4.s.sol --rpc-url "$RPC_URL"');
  console.log("\nIRREVERSIBLE — only after every audit/release/preflight gate is green:");
  console.log('FOUNDRY_PROFILE=v4 forge script script-v4/DeployV4.s.sol --rpc-url "$RPC_URL" --broadcast --slow');
  console.log("forge build --force  # restore default-profile artifacts afterward");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  let response;
  try {
    response = await fetch(venueEndpoint(args.api), { headers: { accept: "application/json" } });
  } catch (error) {
    throw new Error(`Cannot reach ${args.api}. Start the web app first. ${error.message}`);
  }
  if (!response.ok) throw new Error(`Venue API returned HTTP ${response.status} from ${venueEndpoint(args.api)}`);
  const payload = await response.json();
  const chains = Array.isArray(payload.chains) ? payload.chains : [];
  const upcomingMainnets = Array.isArray(payload.upcomingMainnets) ? payload.upcomingMainnets : [];

  if (!args.chain) {
    if (args.json) console.log(JSON.stringify(payload, null, 2));
    else printSummary(chains, upcomingMainnets);
    return;
  }

  const chain = chains.find((item) => item.key === args.chain);
  if (!chain) {
    const upcoming = upcomingMainnets.find((item) => item.key === args.chain);
    if (upcoming) {
      if (args.json) console.log(JSON.stringify(upcoming, null, 2));
      else printUpcoming(upcoming);
      return;
    }
    const known = [...chains, ...upcomingMainnets].map((item) => item.key).join(", ");
    throw new Error(`Unknown chain key "${args.chain}". Known keys: ${known}`);
  }
  if (args.json) {
    console.log(JSON.stringify(chain, null, 2));
    return;
  }

  printCommon(chain);
  if (args.venue === "all" || args.venue === "v2") printV2(chain);
  if (args.venue === "all" || args.venue === "v4") printV4(chain);
}

main().catch((error) => {
  console.error(`venue-plan: ${error.message}`);
  process.exitCode = 1;
});
