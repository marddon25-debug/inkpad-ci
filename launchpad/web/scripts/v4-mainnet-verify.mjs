#!/usr/bin/env node

/**
 * Read-only V4 mainnet release prerequisite.
 *
 * Compares the app's pinned V4 addresses with Uniswap's official deployment
 * registry, then confirms that every contract has bytecode on the expected
 * chain. It never reads a key, connects a wallet, signs, or broadcasts.
 */

import { externalV4For } from "../lib/externalVenues.ts";

const REGISTRY = "https://raw.githubusercontent.com/Uniswap/contracts/main/deployments/json";
const FIELDS = {
  poolManager: "PoolManager",
  positionManager: "PositionManager",
  stateView: "StateView",
  quoter: "V4Quoter",
};
const MAINNETS = [
  { chainId: 1, label: "Ethereum", rpcs: ["https://ethereum-rpc.publicnode.com"] },
  { chainId: 56, label: "BNB Chain", rpcs: ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed.binance.org"] },
  { chainId: 143, label: "Monad", rpcs: ["https://rpc.monad.xyz"] },
  { chainId: 4663, label: "Robinhood Chain", rpcs: ["https://rpc.mainnet.chain.robinhood.com"] },
  { chainId: 8453, label: "Base", rpcs: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"] },
];

function parseArgs(argv) {
  const options = { registryOnly: false, json: false, chainId: 0 };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--registry-only") options.registryOnly = true;
    else if (arg === "--json") options.json = true;
    else if (arg === "--chain") options.chainId = Number(argv[++index] || 0);
    else if (arg === "--help" || arg === "-h") {
      console.log("Usage: npm run v4:verify-mainnets -- [--registry-only] [--chain <id>] [--json]");
      process.exit(0);
    } else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.chainId && !MAINNETS.some((chain) => chain.chainId === options.chainId)) {
    throw new Error(`Unsupported V4 mainnet chain id: ${options.chainId}`);
  }
  return options;
}

function sameAddress(left, right) {
  return /^0x[0-9a-f]{40}$/i.test(left || "") && left.toLowerCase() === String(right || "").toLowerCase();
}

async function fetchJson(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return response.json();
}

async function rpc(url, method, params = []) {
  const payload = await fetchJson(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (payload.error) throw new Error(payload.error.message || `RPC ${method} failed`);
  return payload.result;
}

async function verifyRpc(chain, addresses) {
  const failures = [];
  for (const url of chain.rpcs) {
    try {
      const id = Number.parseInt(await rpc(url, "eth_chainId"), 16);
      if (id !== chain.chainId) throw new Error(`reported chain ${id}`);
      const codes = await Promise.all(addresses.map((address) => rpc(url, "eth_getCode", [address, "latest"])));
      for (let index = 0; index < codes.length; index += 1) {
        if (!codes[index] || codes[index] === "0x") throw new Error(`${addresses[index]} has no code`);
      }
      return { rpc: url, code: `${codes.length}/${codes.length}` };
    } catch (error) {
      failures.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(failures.join("; "));
}

async function verifyChain(chain, registryOnly) {
  const local = externalV4For(chain.chainId);
  if (!local) throw new Error(`${chain.label}: no local V4 deployment is pinned`);

  const registryUrl = `${REGISTRY}/${chain.chainId}.json`;
  const official = await fetchJson(registryUrl);
  if (Number(official.chainId) !== chain.chainId) throw new Error(`${chain.label}: official registry returned chain ${official.chainId}`);

  const mismatches = [];
  for (const [localField, officialField] of Object.entries(FIELDS)) {
    const expected = official.latest?.[officialField]?.address;
    if (!sameAddress(local[localField], expected)) mismatches.push(`${officialField}: local ${local[localField]} / official ${expected || "missing"}`);
  }
  if (mismatches.length) throw new Error(`${chain.label}: ${mismatches.join("; ")}`);

  const addresses = Object.keys(FIELDS).map((field) => local[field]);
  const onchain = registryOnly ? null : await verifyRpc(chain, addresses);
  return {
    chain: chain.label,
    chainId: chain.chainId,
    registry: "4/4",
    bytecode: onchain?.code ?? "skipped",
    rpc: onchain?.rpc ?? "not queried",
    reviewedAt: local.reviewedAt,
    source: local.sourceUrl,
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const selected = MAINNETS.filter((chain) => !options.chainId || chain.chainId === options.chainId);
  const results = await Promise.all(selected.map((chain) => verifyChain(chain, options.registryOnly)));
  if (options.json) console.log(JSON.stringify({ ok: true, results }, null, 2));
  else {
    console.table(results.map(({ chain, chainId, registry, bytecode, reviewedAt }) => ({ chain, chainId, registry, bytecode, reviewedAt })));
    console.log(`v4-mainnet-verify: ${results.length}/${results.length} canonical mainnet stacks matched; no transaction was sent.`);
  }
}

main().catch((error) => {
  console.error(`v4-mainnet-verify: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
