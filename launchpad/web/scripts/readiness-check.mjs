#!/usr/bin/env node

/**
 * Read-only consistency check for the public venue, V4 and deploy-preflight APIs.
 * It never reads secrets, connects a wallet, signs, or sends a transaction.
 */

const DEFAULT_API = "http://localhost:3100/api";

function parseArgs(argv) {
  let api = process.env.READINESS_API_URL || DEFAULT_API;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--api") api = argv[++index] || "";
    else if (arg === "--help" || arg === "-h") {
      console.log(`Usage: npm run readiness:check -- --api ${DEFAULT_API}`);
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (!api) throw new Error("--api requires a URL");
  return api.replace(/\/$/, "");
}

function assert(ok, message) {
  if (!ok) throw new Error(message);
}

function unique(items, label) {
  const keys = items.map((item) => item?.key).filter(Boolean);
  assert(new Set(keys).size === keys.length, `${label} contains duplicate chain keys`);
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function main() {
  const api = parseArgs(process.argv.slice(2));
  const [venues, v4, preflightIndex] = await Promise.all([
    fetchJson(`${api}/venues`),
    fetchJson(`${api}/v4`),
    fetchJson(`${api}/preflight`),
  ]);

  const venueChains = Array.isArray(venues.chains) ? venues.chains : [];
  const upcoming = Array.isArray(venues.upcomingMainnets) ? venues.upcomingMainnets : [];
  const v4Chains = Array.isArray(v4.chains) ? v4.chains : [];
  const v4Upcoming = Array.isArray(v4.upcomingMainnets) ? v4.upcomingMainnets : [];
  const preflightTargets = Array.isArray(preflightIndex.targets) ? preflightIndex.targets : [];

  unique(venueChains, "/api/venues chains");
  unique(upcoming, "/api/venues upcoming mainnets");
  unique(v4Chains, "/api/v4 chains");
  unique(v4Upcoming, "/api/v4 upcoming mainnets");
  unique(preflightTargets, "/api/preflight targets");

  const venueKeys = new Set(venueChains.map((chain) => chain.key));
  for (const chain of v4Chains) {
    assert(venueKeys.has(chain.key), `/api/v4 exposes ${chain.key}, but /api/venues does not`);
  }

  for (const chain of upcoming) {
    assert(chain.status === "deployment-pending", `${chain.key} must stay deployment-pending until activation`);
    assert(chain.networkStatus === "rpc-observed" && chain.launchpad === "not-deployed" && chain.writeEnabled === false, `${chain.key} must separate known network infrastructure from disabled launch writes`);
    assert(!venueKeys.has(chain.key), `${chain.key} appears as both scheduled and configured`);
    assert(v4Upcoming.some((item) => item.key === chain.key), `${chain.key} is missing from /api/v4 upcoming mainnets`);
    assert(Array.isArray(chain.rejectTestnetValues?.rpcUrls) && chain.rejectTestnetValues.rpcUrls.length > 0, `${chain.key} has no testnet RPC denylist`);

    if (chain.key === "arc-mainnet") {
      assert(chain.compatibility?.v3?.state === "code-ready", "Arc V3 launcher must retain its local code-ready status without implying mainnet deployment");
      assert(/external audit.*mainnet deployment remain/i.test(chain.compatibility?.v3?.reason || ""), "Arc V3 status must retain audit and deployment blockers");
      assert(chain.compatibility?.v4?.state === "adapter-required", "Arc V4 must remain redesign-blocked without a wrapped-native contract");
      assert(/no (?:wrapped-native contract|wrapper)/i.test(chain.compatibility?.v4?.reason || ""), "Arc V4 does not explain the official no-wrapper constraint");
      assert(chain.expectedChainId === 5042, "Arc mainnet must expose Uniswap's published chain id candidate 5042");
      assert(chain.rpcEvidence?.url === "https://rpc.arc-scan.org" && chain.rpcEvidence?.batch === false, "Arc must expose the verified public RPC evidence without enabling JSON-RPC batching");
      assert(/Transaction submission was not tested/i.test(chain.rpcEvidence?.scope || ""), "Arc RPC observation must not imply verified transaction submission");
      assert(/current V4 platform is not implemented/i.test(chain.compatibility?.v3?.reason || ""), "Arc experimental V3 must not imply parity with the current Argus platform");
      assert(chain.prerequisites?.v3?.factory?.toLowerCase() === "0xf0db7b58379503491d857db50ac9ece64c653918", "Arc V3 factory does not match Uniswap's registry");
      assert(chain.prerequisites?.v3?.usdc?.toLowerCase() === "0x3600000000000000000000000000000000000000", "Arc V3 USDC does not match Arc's system predeploy");
      assert(chain.prerequisites?.v3?.feeTier === 10000, "Arc V3 must retain the tested 1% tier");
      assert(chain.prerequisites?.v2?.factory?.toLowerCase() === "0x89e5db8b5aa49aa85ac63f691524311aeb649eba", "Arc V2 factory does not match Uniswap's registry");
      assert(chain.prerequisites?.v2?.router?.toLowerCase() === "0x1f7d7550b1b028f7571e69a784071f0205fd2efa", "Arc V2 router does not match Uniswap's registry");
      assert(chain.prerequisites?.v4?.poolManager?.toLowerCase() === "0x8366a39cc670b4001a1121b8f6a443a643e40951", "Arc V4 PoolManager does not match Uniswap's registry");
      assert(chain.prerequisites?.v4?.positionManager?.toLowerCase() === "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b", "Arc V4 PositionManager does not match Uniswap's registry");
      assert(/github\.com\/Uniswap\/contracts\/blob\/main\/deployments\/json\/5042\.json/i.test(chain.prerequisites?.v4?.sourceUrl || ""), "Arc V4 has no canonical registry source");
    }

    const target = preflightTargets.find((item) => item.key === chain.key);
    assert(target?.scheduled === true, `${chain.key} is missing its scheduled preflight target`);
    assert(target.chainId === null, `${chain.key} exposed an active deployment target before activation`);

    const report = await fetchJson(`${api}/preflight?chain=${encodeURIComponent(chain.key)}`);
    assert(report.scheduled === true, `${chain.key} preflight is not marked scheduled`);
    assert(report.chainId === null, `${chain.key} preflight exposed a deployment target before activation`);
    assert(report.activationPending === true && report.expectedChainId === chain.expectedChainId, `${chain.key} must retain its known network identity without enabling a deployment`);
    assert(report.ok === false && report.failed > 0, `${chain.key} preflight did not fail closed`);
    assert(Object.keys(report.nextSeq || {}).length === 0, `${chain.key} exposed attestation sequencing before activation`);

    const checks = new Map((report.checks || []).map((check) => [check.id, check.status]));
    assert(checks.get("testnet-guard") === "pass", `${chain.key} testnet-reuse guard is missing`);
    assert(checks.get("network-identity") === "fail", `${chain.key} network identity is not blocking`);
    assert(checks.get("mainnet-contracts") === "fail", `${chain.key} mainnet contracts are not blocking`);
    assert(checks.get("v4-release") === "fail", `${chain.key} V4 release is not blocking`);
  }

  console.log(`readiness-check: ${venueChains.length} configured chains and ${upcoming.length} scheduled mainnet(s) are consistent; every scheduled network fails closed.`);
}

main().catch((error) => {
  console.error(`readiness-check: ${error.message}`);
  process.exitCode = 1;
});
