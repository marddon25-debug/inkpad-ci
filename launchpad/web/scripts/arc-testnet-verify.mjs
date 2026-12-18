#!/usr/bin/env node

/** Read-only Arc Testnet identity and predeploy verification. Never signs or broadcasts. */

import { createPublicClient, defineChain, getAddress, http } from "viem";

const RPC = "https://rpc.testnet.arc.io";
const CHAIN_ID = 5_042_002;
const PREDEPLOYS = {
  usdc: "0x3600000000000000000000000000000000000000",
  create2: "0x4e59b44847b379578588920cA78FbF26c0B4956C",
  multicall3: "0xcA11bde05977b3631167028862bE2a173976CA11",
  permit2: "0x000000000022D473030F116dDEE9F6B43aC78BA3",
};
const erc20 = [
  { type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] },
  { type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] },
];

const chain = defineChain({
  id: CHAIN_ID,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});
const client = createPublicClient({ chain, transport: http(RPC, { timeout: 15_000 }) });

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function main() {
  const [actualChain, block, codes, symbol, decimals] = await Promise.all([
    client.getChainId(),
    client.getBlockNumber(),
    Promise.all(Object.values(PREDEPLOYS).map((address) => client.getBytecode({ address: getAddress(address) }))),
    client.readContract({ address: getAddress(PREDEPLOYS.usdc), abi: erc20, functionName: "symbol" }),
    client.readContract({ address: getAddress(PREDEPLOYS.usdc), abi: erc20, functionName: "decimals" }),
  ]);
  check(actualChain === CHAIN_ID, `expected chain ${CHAIN_ID}, received ${actualChain}`);
  Object.keys(PREDEPLOYS).forEach((name, index) => check(Boolean(codes[index] && codes[index] !== "0x"), `${name} predeploy has no bytecode`));
  check(symbol === "USDC", `expected USDC symbol, received ${symbol}`);
  check(Number(decimals) === 6, `expected 6-decimal ERC-20 interface, received ${decimals}`);
  console.log(`Arc Testnet ${actualChain}: verified at block ${block}`);
  console.log(`USDC interface: ${PREDEPLOYS.usdc} (${symbol}, ${decimals} decimals)`);
  console.log(`Predeploy bytecode: ${Object.keys(PREDEPLOYS).join(", ")}`);
  console.log("Read-only verification complete; no key was read and no transaction was sent.");
}

main().catch((error) => {
  console.error(`arc-testnet-verify: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
