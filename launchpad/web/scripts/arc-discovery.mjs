#!/usr/bin/env node

/**
 * Read-only Arc mainnet discovery against Arc/Circle docs, Uniswap's registry and
 * the public RPC published by Argus. Infrastructure access is not a 0xVault deploy.
 * A detected change means "review candidates", never "deploy".
 */

const SOURCES = {
  index: "https://docs.arc.io/llms.txt",
  rpc: "https://docs.arc.io/arc/references/rpc-endpoints.md",
  contracts: "https://docs.arc.io/arc/references/contract-addresses.md",
  native: "https://docs.arc.io/arc/concepts/stablecoin-native-model.md",
  phase: "https://docs.arc.io/arc/concepts/deployment-model.md",
  uniswap: "https://raw.githubusercontent.com/Uniswap/contracts/main/deployments/json/5042.json",
  argus: "https://arguspad.io/argus-v4.json",
};

const PUBLIC_RPC = "https://rpc.arc-scan.org";
const EXPECTED = {
  chainId: 5042,
  usdc: "0x3600000000000000000000000000000000000000",
  v2Factory: "0x89e5db8b5aa49aa85ac63f691524311aeb649eba",
  v2Router: "0x1f7d7550b1b028f7571e69a784071f0205fd2efa",
  v3Factory: "0xf0db7b58379503491d857db50ac9ece64c653918",
  poolManager: "0x8366a39cc670b4001a1121b8f6a443a643e40951",
  positionManager: "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b",
  stateView: "0xf3334192d15450cdd385c8b70e03f9a6bd9e673b",
  v4Quoter: "0x8dc178efb8111bb0973dd9d722ebeff267c98f94",
};

function parseArgs(argv) {
  const unknown = argv.filter((arg) => arg !== "--json" && arg !== "--help" && arg !== "-h");
  if (unknown.length) throw new Error(`Unknown option: ${unknown[0]}`);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log("Usage: npm run arc:discover -- [--json]");
    process.exit(0);
  }
  return { json: argv.includes("--json") };
}

async function readSource(url) {
  const response = await fetch(url, {
    headers: { accept: "text/markdown,application/json;q=0.9,text/plain;q=0.8" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.text();
}

const has = (text, pattern) => pattern.test(text);
const sameAddress = (left, right) => typeof left === "string" && left.toLowerCase() === right.toLowerCase();

// Argus documents that this endpoint rejects JSON-RPC batches. Each request is one
// object, with bounded retries for its intermittent upstream-unreachable response.
async function rpc(method, params = []) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await fetch(PUBLIC_RPC, {
        method: "POST",
        headers: { "content-type": "application/json", "cache-control": "no-cache" },
        body: JSON.stringify({ jsonrpc: "2.0", id: Date.now(), method, params }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      if (payload.error) throw new Error(`${payload.error.code}: ${payload.error.message}`);
      if (payload.result === undefined || payload.result === null) throw new Error("RPC returned no result");
      return payload.result;
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
}

async function probePublicRpc() {
  const evidence = { url: PUBLIC_RPC, chainId: null, block: null, blockAt: null, ageSeconds: null, fresh: false, code: {}, errors: [] };
  try {
    evidence.chainId = Number(await rpc("eth_chainId"));
    if (evidence.chainId !== EXPECTED.chainId) throw new Error(`Wrong chain: ${evidence.chainId}`);
    const block = await rpc("eth_getBlockByNumber", ["latest", false]);
    const timestamp = Number(block.timestamp);
    evidence.block = Number(block.number);
    if (!Number.isSafeInteger(timestamp) || !Number.isSafeInteger(evidence.block)) throw new Error("Malformed block identity");
    evidence.blockAt = new Date(timestamp * 1000).toISOString();
    evidence.ageSeconds = Math.floor(Date.now() / 1000) - timestamp;
    evidence.fresh = evidence.ageSeconds >= -30 && evidence.ageSeconds <= 180;
    if (!evidence.fresh) throw new Error(`Latest block is not current (${evidence.ageSeconds}s old)`);
    // Pin all code reads to the observed block. Nonempty code proves presence only;
    // deployment simulation and exact contract wiring checks remain separate gates.
    for (const [name, address] of Object.entries(EXPECTED).filter(([key]) => key !== "chainId")) {
      try {
        const code = await rpc("eth_getCode", [address, block.number]);
        if (typeof code !== "string" || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) throw new Error("No contract bytecode");
        evidence.code[name] = { address, bytes: (code.length - 2) / 2 };
      } catch (error) {
        evidence.errors.push(`${name}: ${error.message}`);
      }
    }
  } catch (error) {
    evidence.errors.push(error.message);
  }
  return evidence;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const entries = Object.entries(SOURCES);
  const pages = Object.fromEntries(await Promise.all(entries.map(async ([key, url]) => [key, await readSource(url)])));
  const registry = JSON.parse(pages.uniswap);
  const latest = registry?.latest || {};
  const argus = JSON.parse(pages.argus);
  // Never follow a new RPC URL supplied by remote content automatically.
  const argusRpcMatches = Number(argus?.chain?.chainId) === EXPECTED.chainId && argus?.chain?.rpc === PUBLIC_RPC;
  const rpcEvidence = argusRpcMatches ? await probePublicRpc() : null;

  const rpcPending = has(pages.rpc, /Mainnet endpoints and\s+parameters are published separately when available/i);
  const contractsPending = has(pages.contracts, /Mainnet addresses are not\s+yet available/i);
  const testnetOnly = has(pages.index, /Arc is currently available on Testnet only/i)
    || has(pages.phase, /Public Mainnet\s*\|\s*Upcoming/i);
  const noWrapper = has(pages.native, /No wrapper is deployed or supported/i)
    && has(pages.contracts, /There is no wrapped USDC address on Arc/i);

  const rpcUrls = [...new Set(pages.rpc.match(/https:\/\/rpc(?:\.[a-z0-9-]+)+/gi) || [])];
  const testnetRpcUrls = rpcUrls.filter((url) => /testnet/i.test(url));
  const mainnetRpcCandidates = [...new Set([
    ...rpcUrls.filter((url) => !/testnet/i.test(url)),
    ...(argusRpcMatches ? [PUBLIC_RPC] : []),
  ])];
  const registryReady = Number(registry?.chainId) === EXPECTED.chainId
    && sameAddress(latest.UniswapV2Factory?.address, EXPECTED.v2Factory)
    && sameAddress(latest.UniswapV2Router02?.address, EXPECTED.v2Router)
    && sameAddress(latest.UniswapV3Factory?.address, EXPECTED.v3Factory)
    && sameAddress(latest.PoolManager?.address, EXPECTED.poolManager)
    && sameAddress(latest.PositionManager?.address, EXPECTED.positionManager)
    && sameAddress(latest.StateView?.address, EXPECTED.stateView)
    && sameAddress(latest.V4Quoter?.address, EXPECTED.v4Quoter);
  const infrastructureObserved = registryReady && rpcEvidence?.fresh === true;
  const venueObserved = (...names) => infrastructureObserved && names.every((name) => rpcEvidence.code[name]?.bytes > 0);

  const report = {
    ready: false,
    decision: infrastructureObserved
      ? "public mainnet reads are available; 0xVault deployment, audit and canary gates remain closed"
      : "mainnet RPC is published, but this run did not establish fresh access; retain deployment gates and inspect probe errors",
    network: infrastructureObserved ? "mainnet-rpc-observed" : "mainnet-read-verification-pending",
    rpc: rpcEvidence?.fresh ? "fresh-public-read-access" : "read-verification-pending",
    contracts: "0xVault-not-deployed",
    transactions: "not-tested-no-transactions-sent",
    documentation: {
      mainnetRpc: rpcPending ? "Circle-endpoints-pending" : "changed-review-required",
      mainnetContracts: contractsPending ? "Circle-address-page-pending" : "changed-review-required",
      publicPhase: testnetOnly ? "public-opening-still-upcoming" : "changed-review-required",
    },
    wrappedNative: noWrapper ? "unsupported-by-Arc" : "changed-review-required",
    mainnetChainIdCandidate: Number(registry?.chainId) || null,
    v2Venue: venueObserved("v2Factory", "v2Router") ? "registry-matched-bytecode-present" : "bytecode-verification-pending",
    v3Venue: venueObserved("usdc", "v3Factory") ? "registry-matched-bytecode-present" : "bytecode-verification-pending",
    v4Venue: venueObserved("poolManager", "positionManager", "stateView", "v4Quoter") ? "registry-matched-bytecode-present" : "bytecode-verification-pending",
    canonical: registryReady ? EXPECTED : null,
    rpcEvidence,
    testnetRpcUrls,
    mainnetRpcCandidates,
    sources: SOURCES,
    checkedAt: new Date().toISOString(),
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log("Arc source and public RPC discovery (read-only)");
  console.table([
    { gate: "public mainnet", state: report.network },
    { gate: "mainnet RPC", state: report.rpc },
    { gate: "0xVault contracts", state: report.contracts },
    { gate: "wrapped native", state: report.wrappedNative },
    { gate: "mainnet chain candidate", state: report.mainnetChainIdCandidate || "pending" },
    { gate: "Uniswap V2 registry", state: report.v2Venue },
    { gate: "Uniswap V3 registry", state: report.v3Venue },
    { gate: "Uniswap V4 registry", state: report.v4Venue },
  ]);
  console.log(`Decision: ${report.decision}.`);
  for (const error of rpcEvidence?.errors || []) console.log(`Probe: ${error}`);
  console.log("No configuration was changed and no deployment command was emitted.");
}

main().catch((error) => {
  console.error(`arc-discovery: ${error.message}`);
  process.exitCode = 1;
});
