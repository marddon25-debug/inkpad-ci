#!/usr/bin/env node
// The atomic canary on pad v2: launch AND make the opening buy in ONE transaction, then exit.
//
// Canary #1 on pad v1 was sandwiched three blocks after its pool opened - a bot front-ran the
// separate opening buy and back-ran the exit, taking 86% of 5 USDC. `launchAndBuyV3` removes
// the window entirely: the token does not exist until the transaction that also buys it, so
// there is no earlier block to act in. This measures whether that holds with real money.
//
// Key on STDIN, never argv/disk/history; address checked before anything spends.
import { createWalletClient, createPublicClient, http, defineChain, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.ARC_RPC;
const PAD = "0x059A7842fa9a7167b9a4488be93DCf563c7aa897";   // v2
const ROUTER = "0x4888f5D9546C886d534327D0ac5d25Adc9A0FB46";
const USDC = "0x3600000000000000000000000000000000000000";
const EXPECT = "0xa6274c9b22C127143B201294EDdc51C344444444".toLowerCase();
const MAX_SPEND = 5_000_000n;
const SPEND = BigInt(process.env.CANARY_SPEND || MAX_SPEND);
const SLIP_BPS = BigInt(process.env.CANARY_SLIPPAGE_BPS || 200);
const DL = (1n << 256n) - 1n;
if (SPEND > MAX_SPEND) { console.error("STOP: spend above the hard cap"); process.exit(1); }

const arc = defineChain({ id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const padAbi = parseAbi([
  "function launchAndBuyV3((string,string,string,uint8,uint8,uint16,uint8,uint16,uint32,address,uint32,uint16,uint16,address) p, uint256 baseIn, uint256 minTokensOut, uint256 deadline) returns (address token, uint256 tokensOut)",
  "function base() view returns (address)",
  "function router() view returns (address)",
  "function BASE_IS_18() view returns (bool)",
]);
const routerAbi = parseAbi(["function sell(address,uint256,uint256,address,uint256) returns (uint256)"]);
const erc20 = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);
const usd = (v) => (Number(v) / 1e6).toFixed(6);

const key = await new Promise((res) => { let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => res(s.trim())); });
if (!key) { console.error("STOP: no key on stdin"); process.exit(1); }
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
if (account.address.toLowerCase() !== EXPECT) { console.error(`STOP: key derives ${account.address}`); process.exit(1); }
console.log(`  key verified -> ${account.address}`);

const pub = createPublicClient({ chain: arc, transport: http(RPC) });
const wal = createWalletClient({ account, chain: arc, transport: http(RPC) });

const [base, rtr, is18] = await Promise.all([
  pub.readContract({ address: PAD, abi: padAbi, functionName: "base" }),
  pub.readContract({ address: PAD, abi: padAbi, functionName: "router" }),
  pub.readContract({ address: PAD, abi: padAbi, functionName: "BASE_IS_18" }),
]);
if (base.toLowerCase() !== USDC.toLowerCase()) throw new Error("pad base is not Arc USDC");
if (rtr.toLowerCase() !== ROUTER.toLowerCase()) throw new Error("pad router mismatch");
if (is18) throw new Error("pad is not the 6-decimal V3LP-only build");
console.log("  pad v2 bindings verified");

const send = async (label, req) => {
  const hash = await wal.writeContract(req);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  console.log(`  ${label.padEnd(24)} ok  gas=${r.gasUsed}  ${hash}`);
  return r;
};

const before = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log(`  USDC before : ${usd(before)}`);

// Approve the PAD (it pulls the opening buy, then forwards through the router).
const allowance = await pub.readContract({ address: USDC, abi: erc20, functionName: "allowance", args: [account.address, PAD] });
if (allowance < SPEND) {
  const { request } = await pub.simulateContract({ account, address: USDC, abi: erc20, functionName: "approve", args: [PAD, DL] });
  await send("approve USDC -> pad", request);
}

// A floor is MANDATORY on this entry point - the contract reverts NoFloor() on 0. Quote by
// simulating the whole atomic call, then re-simulate with the real floor.
const params = ["Pad Atomic", "ATOMIC", "ipfs://pad-atomic", 0, 0, 0, 0, 0, 0,
  "0x0000000000000000000000000000000000000000", 0, 0, 0, "0x0000000000000000000000000000000000000000"];
const probe = await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "launchAndBuyV3", args: [params, SPEND, 1n, DL] });
const [predictedToken, quotedOut] = probe.result;
const floor = (quotedOut * (10000n - SLIP_BPS)) / 10000n;
console.log(`  simulated token  : ${predictedToken}`);
console.log(`  quoted tokens out: ${quotedOut}  floor @${SLIP_BPS}bps: ${floor}`);

const { request: atomicReq } = await pub.simulateContract({ account, address: PAD, abi: padAbi, functionName: "launchAndBuyV3", args: [params, SPEND, floor, DL] });
await send("ATOMIC LAUNCH + BUY", atomicReq);

const token = predictedToken;
const bought = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log(`  TOKEN ${token}`);
console.log(`  holding after atomic buy: ${bought}`);
if (bought === 0n) throw new Error("the atomic opening buy filled nothing");

// Exit, measured from the wallet - never from a simulated return value.
const { request: ap } = await pub.simulateContract({ account, address: token, abi: erc20, functionName: "approve", args: [ROUTER, DL] });
await send("approve token -> router", ap);
const usdcBeforeSell = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
const { result: quotedBack } = await pub.simulateContract({ account, address: ROUTER, abi: routerAbi, functionName: "sell", args: [token, bought, 0n, account.address, DL] });
const sellFloor = (quotedBack * (10000n - SLIP_BPS)) / 10000n;
const { request: sellReq } = await pub.simulateContract({ account, address: ROUTER, abi: routerAbi, functionName: "sell", args: [token, bought, sellFloor, account.address, DL] });
await send("FULL EXIT", sellReq);

const after = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
const left = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
const realBack = after - usdcBeforeSell;
const bps = (realBack * 10000n) / SPEND;
console.log("");
console.log(`  tokens left           : ${left}`);
console.log(`  ROUND TRIP (measured) : spent ${usd(SPEND)} -> got back ${usd(realBack)}  (${bps} bps)`);
console.log(`  net incl. gas         : ${usd(after - before)}`);
if (left !== 0n) throw new Error("position did not fully leave the wallet");
if (bps <= 8500n) throw new Error(`recovered only ${bps} bps`);
if (bps >= 10000n) throw new Error(`round trip profited (${bps} bps) with no price move`);
console.log("  ATOMIC CANARY OK - launched and bought in one transaction, and exited whole");
console.log(`  token ${token}`);
