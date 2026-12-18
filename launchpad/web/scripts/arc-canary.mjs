#!/usr/bin/env node
// The capped canary on Arc mainnet, driven through viem instead of `forge script`.
//
// WHY NOT forge script: Arc's USDC proxy delegates into native precompiles at
// 0x1800...0000/0001 whose on-chain code is the single byte 0xef. `forge script` replays the
// whole transaction locally before broadcasting, hits that byte, and dies with OpcodeNotFound
// - so nothing touching USDC can ever be simulated that way on Arc. `eth_call` against the
// REAL node has no such problem, because the node implements those precompiles natively.
// So every step here is simulated on the node first, then sent.
//
// The key arrives on STDIN and never reaches argv (where `ps` would expose it), disk, or
// shell history, and its address is checked against the expected wallet before anything spends.
import { createWalletClient, createPublicClient, http, defineChain, parseAbi, decodeEventLog } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.ARC_RPC;
const PAD = "0x7d8089cb104325656f28D40aEa8CF309866Bf167";
const ROUTER = "0x47C00317Cc8ca7358223215497165Dca7F0E44D4";
const USDC = "0x3600000000000000000000000000000000000000";
const EXPECT = "0xa6274c9b22C127143B201294EDdc51C344444444".toLowerCase();
const MAX_SPEND = 5_000_000n;               // 5 USDC, 6dp - hard cap
const SPEND = BigInt(process.env.CANARY_SPEND || MAX_SPEND);
const DL = (1n << 256n) - 1n;
if (SPEND > MAX_SPEND) { console.error("STOP: spend above the hard cap"); process.exit(1); }

const arc = defineChain({
  id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
});

const padAbi = parseAbi([
  "function launch((string,string,string,uint8,uint8,uint16,uint8,uint16,uint32,address,uint32,uint16,uint16,address)) returns (address)",
  "function base() view returns (address)",
  "function router() view returns (address)",
  "function BASE_IS_18() view returns (bool)",
  "event Launched(address indexed token, address indexed creator, uint8 mode, address pool, string name, string symbol, string metadataURI, uint256 totalSupply, uint256 timestamp)",
]);
const routerAbi = parseAbi([
  "function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline) returns (uint256)",
]);
const erc20 = parseAbi([
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
]);

const usd = (v) => (Number(v) / 1e6).toFixed(6);

const key = await new Promise((res, rej) => {
  let s = ""; process.stdin.on("data", (d) => (s += d));
  process.stdin.on("end", () => res(s.trim())); process.stdin.on("error", rej);
});
if (!key) { console.error("STOP: no key on stdin"); process.exit(1); }
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
if (account.address.toLowerCase() !== EXPECT) {
  console.error(`STOP: key derives ${account.address}, expected ${EXPECT}`); process.exit(1);
}
console.log(`  key verified -> ${account.address}`);

const pub = createPublicClient({ chain: arc, transport: http(RPC) });
const wal = createWalletClient({ account, chain: arc, transport: http(RPC) });

// ---- refuse to spend against the wrong contracts -------------------------------------
const [base, rtr, is18] = await Promise.all([
  pub.readContract({ address: PAD, abi: padAbi, functionName: "base" }),
  pub.readContract({ address: PAD, abi: padAbi, functionName: "router" }),
  pub.readContract({ address: PAD, abi: padAbi, functionName: "BASE_IS_18" }),
]);
if (base.toLowerCase() !== USDC.toLowerCase()) throw new Error("pad base is not Arc USDC");
if (rtr.toLowerCase() !== ROUTER.toLowerCase()) throw new Error("pad router mismatch");
if (is18) throw new Error("pad is not the 6-decimal V3LP-only build");
console.log("  pad bindings verified (base=USDC, router, BASE_IS_18=false)");

const before = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log(`  USDC before : ${usd(before)}`);
if (before < SPEND) throw new Error("not enough USDC");

const send = async (label, req) => {
  const hash = await wal.writeContract(req);
  const r = await pub.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  console.log(`  ${label.padEnd(22)} ok  gas=${r.gasUsed}  ${hash}`);
  return r;
};

// 1. LAUNCH -----------------------------------------------------------------------------
// CANARY_TOKEN resumes against a token this script already launched, so a failure in a LATER
// step never costs a second launch. The first mainnet run proved why: the launch landed and
// the run then aborted on event decoding, which would otherwise have meant paying ~7.4M gas
// again to reach the step that actually needed testing.
let token = process.env.CANARY_TOKEN || null;
if (token) {
  console.log(`  resuming against existing token ${token}`);
} else {
  // launchTaxBps stays 0 here ON PURPOSE, and it is worth being precise about why, because
  // the first canary was sandwiched with it off and the obvious lesson is the wrong one.
  // The anti-snipe tax is NOT the fix for what happened: `launchAndBuy`'s creator exemption
  // is CURVE-only (`if (p.mode != Mode.CURVE) revert NotCurve()`), so on Arc's V3LP path the
  // creator's own opening buy pays the launch tax like anyone else - a 30% tax would swamp
  // the very number this canary exists to measure. What actually defeats the sandwich is the
  // real minOut below: a bot that moves the price past tolerance makes the trade REVERT
  // instead of filling at its price. Cost of being sandwiched then is gas, not principal.
  // The launch tax is a product recommendation for real creators, not a test parameter.
  const params = ["Pad Canary III", "CANARY3", "ipfs://pad-canary-3", 0, 0, 0, 0, 0, 0,
    "0x0000000000000000000000000000000000000000", 0, 0, 0, "0x0000000000000000000000000000000000000000"];
  const { request: launchReq, result: predicted } = await pub.simulateContract({
    account, address: PAD, abi: padAbi, functionName: "launch", args: [params],
  });
  console.log(`  simulated token address: ${predicted}`);
  const launchRcpt = await send("launch", launchReq);
  for (const log of launchRcpt.logs) {
    if (log.address.toLowerCase() !== PAD.toLowerCase()) continue;
    try { const d = decodeEventLog({ abi: padAbi, ...log }); if (d.eventName === "Launched") token = d.args.token; } catch {}
  }
  // The event ABI is a convenience, not the source of truth. `launch` RETURNS the address and
  // the simulation already gave it to us; a topic0 that does not match our local ABI must not
  // strand a launch that actually succeeded on chain.
  if (!token) { token = predicted; console.log("  (Launched event did not decode; using the simulated return value)"); }
}
if (!token) throw new Error("no token address");
console.log(`  TOKEN ${token}`);

// 2. APPROVE + FIRST BUY ----------------------------------------------------------------
const allowance = await pub.readContract({ address: USDC, abi: erc20, functionName: "allowance", args: [account.address, ROUTER] });
if (allowance < SPEND) {
  const { request } = await pub.simulateContract({ account, address: USDC, abi: erc20, functionName: "approve", args: [ROUTER, DL] });
  await send("approve USDC", request);
}
// Quote at 0, then sign with a REAL floor. Signing the trade itself with minOut = 0 is
// "fill me at any price", which on a public mempool is an invitation - and is exactly how
// the first canary lost 86% of its principal. The shipped app never does this (exec.ts
// derives minOut from the quote at DEFAULT_SLIPPAGE_BPS = 200); only this script did.
const SLIP_BPS = BigInt(process.env.CANARY_SLIPPAGE_BPS || 200);
const { result: quotedOut } = await pub.simulateContract({
  account, address: ROUTER, abi: routerAbi, functionName: "buy", args: [token, SPEND, 0n, account.address, DL],
});
const minTokensOut = (quotedOut * (10000n - SLIP_BPS)) / 10000n;
console.log(`  quoted tokens out: ${quotedOut}  minOut @${SLIP_BPS}bps: ${minTokensOut}`);
const ATTEMPTS = Number(process.env.CANARY_ATTEMPTS || 4);
let filled = false;
for (let i = 1; i <= ATTEMPTS && !filled; i++) {
  // Re-quote each attempt: a bot that moved the price changed what a fair fill even is.
  const { result: q } = await pub.simulateContract({
    account, address: ROUTER, abi: routerAbi, functionName: "buy", args: [token, SPEND, 0n, account.address, DL],
  });
  const floor = (q * (10000n - SLIP_BPS)) / 10000n;
  try {
    const { request } = await pub.simulateContract({
      account, address: ROUTER, abi: routerAbi, functionName: "buy", args: [token, SPEND, floor, account.address, DL],
    });
    await send(`FIRST BUY (try ${i})`, request);
    filled = true;
  } catch (e) {
    const why = String(e?.shortMessage || e?.message || e).split("\n")[0];
    console.log(`  try ${i} did not fill: ${why}`);
    if (i === ATTEMPTS) throw new Error(
      `the opening buy could not fill in ${ATTEMPTS} attempts at ${SLIP_BPS}bps. On Arc that means a ` +
      `sandwich bot is taking every fresh pool, and a separate-transaction opening buy is not ` +
      `safely executable here - it needs atomic launch+buy.`);
    await new Promise(r => setTimeout(r, 4000));
  }
}
const bought = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log(`  holding after buy: ${bought}`);
if (bought === 0n) throw new Error("the first buy filled nothing");

// 3. FULL EXIT --------------------------------------------------------------------------
const { request: apReq } = await pub.simulateContract({ account, address: token, abi: erc20, functionName: "approve", args: [ROUTER, DL] });
await send("approve token", apReq);
const { result: quotedBack } = await pub.simulateContract({
  account, address: ROUTER, abi: routerAbi, functionName: "sell", args: [token, bought, 0n, account.address, DL],
});
const minBaseOut = (quotedBack * (10000n - SLIP_BPS)) / 10000n;
console.log(`  quoted quote back: ${quotedBack}  minOut @${SLIP_BPS}bps: ${minBaseOut}`);
const usdcBeforeSell = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
const { request: sellReq } = await pub.simulateContract({
  account, address: ROUTER, abi: routerAbi, functionName: "sell", args: [token, bought, minBaseOut, account.address, DL],
});
await send("FULL EXIT", sellReq);

const left = await pub.readContract({ address: token, abi: erc20, functionName: "balanceOf", args: [account.address] });
const after = await pub.readContract({ address: USDC, abi: erc20, functionName: "balanceOf", args: [account.address] });
console.log("");
console.log(`  tokens left in wallet : ${left}`);
console.log(`  USDC after            : ${usd(after)}`);
console.log(`  net change incl. gas  : ${usd(after - before)}`);
// MEASURED, not simulated. The first canary printed the simulateContract return value as
// though it were the outcome and declared success at "10561 bps" while the wallet had in
// fact recovered 384 bps. A number that never touched the chain cannot be evidence.
const realBack = after - usdcBeforeSell;
const bps = (realBack * 10000n) / SPEND;
console.log(`  ROUND TRIP (measured) : spent ${usd(SPEND)} -> got back ${usd(realBack)}  (${bps} bps)`);
if (realBack !== quotedBack) console.log(`  NOTE: quote said ${usd(quotedBack)}, chain paid ${usd(realBack)}`);
if (left !== 0n) throw new Error("position did not fully leave the wallet");
if (realBack === 0n) throw new Error("THE FIRST BUYER COULD NOT EXIT");
if (bps <= 8500n) throw new Error(`first buyer recovered only ${bps} bps - investigate`);
// The bound the fork test had and the first mainnet script dropped. A round trip with no
// price movement that PROFITS means something is mispriced or double-credited.
if (bps >= 10000n) throw new Error(`round trip profited (${bps} bps) with no price move - investigate`);
console.log("  CANARY OK - the first buyer on an empty pool got out");
console.log(`  token ${token}`);
