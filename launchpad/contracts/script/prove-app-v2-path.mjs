#!/usr/bin/env node
/**
 * THE WEB APP'S OWN SELL ARITHMETIC, AGAINST PANCAKESWAP'S REAL ROUTER, ON A LOCAL FORK.
 *
 *   ~/.foundry/bin/anvil --fork-url https://bsc-dataseed.bnbchain.org --port 8557 --silent &
 *   MIN_CURVE_VIRTUAL_BASE=1350000000000000000 ~/.foundry/bin/forge script script/BscAppPath.s.sol --rpc-url http://127.0.0.1:8557 \
 *       --broadcast --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
 *   node script/prove-app-v2-path.mjs
 *
 * WHAT MAKES THIS DIFFERENT FROM THE SOLIDITY TEST. `test/BscGraduation.t.sol` asserts the same
 * numbers, but it computes them in Solidity - a hand copy of the app's formula that agrees with
 * the app only while somebody keeps the two in step by eye. Here the minOut is produced by
 * `web/lib/client/v2Math.ts` itself: compiled with the app's own tsc, imported, called. If that
 * module nets the tax off the wrong leg, this script signs the wrong number and PancakeSwap
 * rejects it, which is exactly what a user would have seen.
 *
 * Four assertions, in the order they matter:
 *   1. the plain `swapExactTokensForTokens` REVERTS (`Pancake: K`) - so the fee-on-transfer
 *      entry point is mandatory and not a preference;
 *   2. the app's `expectedOut` is the fill EXACTLY - not an estimate, to the wei;
 *   3. the naive quote (`getAmountsOut` on the GROSS, the thing a caller who has not thought
 *      about fee-on-transfer writes) produces a minOut the trade CANNOT clear at the app's own
 *      2% default, and the router refuses it;
 *   4. the app's minOut clears, and the tokens really left the wallet.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own default account.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8557";
/// anvil account #0. A publicly known throwaway key; it exists in every anvil, and nowhere else.
const ANVIL_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
/// `DEFAULT_SLIPPAGE_BPS` in web/lib/client/exec.ts.
const DEFAULT_SLIPPAGE_BPS = 200;

const fail = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};

// ── 1. compile the app's module with the app's own compiler, and import it ────────────
const outDir = mkdtempSync(join(tmpdir(), "v2math-"));
execFileSync(
  "npx",
  ["tsc", "lib/client/v2Math.ts", "--outDir", outDir, "--module", "es2020", "--target", "es2020", "--moduleResolution", "bundler"],
  { cwd: WEB, stdio: "inherit" },
);
// tsc emits ES module syntax; node decides CJS-vs-ESM for a bare .js by the nearest
// package.json, and a temp dir has none. One line, and the app's module loads as written.
writeFileSync(join(outDir, "package.json"), '{"type":"module"}');
const appMath = await import(`file://${join(outDir, "v2Math.js")}`);
const { v2SellPairInput, v2BuyReceived, applySlippageBps } = appMath;
if (typeof v2SellPairInput !== "function") fail("web/lib/client/v2Math.ts did not export v2SellPairInput");

// ── 2. the staged fork state ─────────────────────────────────────────────────────────
const fx = JSON.parse(readFileSync(resolve(CONTRACTS, "deployments/bsc-fork-apppath.json"), "utf8"));
const { createPublicClient, createWalletClient, http, parseAbi } = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const { privateKeyToAccount } = await import(`file://${join(WEB, "node_modules/viem/_esm/accounts/index.js")}`);

const chain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const account = privateKeyToAccount(ANVIL_KEY);
const wallet = createWalletClient({ account, chain, transport: http(RPC) });

const bal = await pub.getBalance({ address: account.address });
if (bal < 1000n * 10n ** 18n) fail(`${RPC} is not a local anvil fork (anvil #0 holds ${bal} wei) - refusing to sign`);
if (account.address.toLowerCase() !== String(fx.holder).toLowerCase()) fail("the staged holder is not anvil #0");

// The app's own ABI shapes, kept to what this path uses.
const routerAbi = parseAbi([
  "function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)",
  "function swapExactTokensForTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline) returns (uint256[])",
  "function swapExactTokensForTokensSupportingFeeOnTransferTokens(uint256 amountIn, uint256 amountOutMin, address[] path, address to, uint256 deadline)",
]);
const tokenAbi = parseAbi([
  "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function v2Venue() view returns (bool)",
  "function taxExempt(address) view returns (bool)",
]);
const erc20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);

const { token, quote, v2Router } = fx;
const sellPath = [token, quote];
const DL = 2n ** 255n;

if (!(await pub.readContract({ address: token, abi: tokenAbi, functionName: "v2Venue" }))) {
  fail("the staged token is not on a v2 venue - the fixture is stale");
}
// THE PREMISE. With no fee split a launch's treasury is its creator, and the treasury is
// `taxExempt` - so a creator selling their own token pays nothing, the pair is credited the
// gross, and every number below collapses into the naive one. An earlier fixture had the
// creator sell and the proof went vacuous in exactly that way, silently.
if (await pub.readContract({ address: token, abi: tokenAbi, functionName: "taxExempt", args: [account.address] })) {
  fail("the seller is tax-exempt - this fixture cannot prove anything about a taxed sell");
}

// ── 3. the numbers, produced by the APP'S module ─────────────────────────────────────
const amt = await pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [account.address] });
if (amt <= 0n) fail("the staged holder has nothing to sell");
// exec.ts's creatorTaxBps(): element 0 of antiSnipe() is the rate in force right now.
const taxBps = BigInt((await pub.readContract({ address: token, abi: tokenAbi, functionName: "antiSnipe" }))[0]);

const pairInput = v2SellPairInput(amt, taxBps); // <- the app's function
const expectedOut = (await pub.readContract({ address: v2Router, abi: routerAbi, functionName: "getAmountsOut", args: [pairInput, sellPath] }))[1];
const minOut = applySlippageBps(expectedOut, DEFAULT_SLIPPAGE_BPS); // <- the app's function

const naiveOut = (await pub.readContract({ address: v2Router, abi: routerAbi, functionName: "getAmountsOut", args: [amt, sellPath] }))[1];
const naiveMinOut = applySlippageBps(naiveOut, DEFAULT_SLIPPAGE_BPS);

console.log(`tax ${taxBps} bps   selling ${amt}`);
console.log(`  app  expectedOut ${expectedOut}   minOut ${minOut}`);
console.log(`  naive (gross)    ${naiveOut}   minOut ${naiveMinOut}`);

// FIXTURE SIZING, NOT THE ASSERTION. Deliberately computed here rather than through the app:
// this only decides whether the position and the tax rate are big enough for the naive quote
// to be unreachable at all (on a whale-sized sell, price impact swallows the tax and the two
// quotes converge - the first draft of this script was accidentally in that regime). If it
// came from the app, a mutated app would move the yardstick along with the measurement and
// this check would pass while proving nothing.
const refExpected = (await pub.readContract({
  address: v2Router, abi: routerAbi, functionName: "getAmountsOut", args: [amt - (amt * taxBps) / 10000n, sellPath],
}))[1];
if (naiveMinOut <= refExpected) fail("the naive quote is reachable at this size - re-stage with a smaller position or a higher tax");

await wallet.writeContract({ address: token, abi: tokenAbi, functionName: "approve", args: [v2Router, amt] });

const reverts = async (label, req) => {
  try {
    await pub.simulateContract({ account, ...req });
  } catch (e) {
    console.log(`  ok - ${label} reverted: ${(e.shortMessage ?? e.message).split("\n")[0]}`);
    return;
  }
  fail(`${label} did NOT revert`);
};

// (1) the plain entry point cannot be used at all.
await reverts("plain swapExactTokensForTokens", {
  address: v2Router, abi: routerAbi, functionName: "swapExactTokensForTokens", args: [amt, 0n, sellPath, account.address, DL],
});
// (3) the right route with the naive number: refused at the user's own tolerance.
await reverts("fee-on-transfer swap with the NAIVE minOut", {
  address: v2Router, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [amt, naiveMinOut, sellPath, account.address, DL],
});

// (2) + (4) the app's route with the app's number.
const before = await pub.readContract({ address: quote, abi: erc20, functionName: "balanceOf", args: [account.address] });
const hash = await wallet.writeContract({
  address: v2Router, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [amt, minOut, sellPath, account.address, DL],
});
const rc = await pub.waitForTransactionReceipt({ hash });
if (rc.status !== "success") fail("the app's own sell reverted on chain");
const got = (await pub.readContract({ address: quote, abi: erc20, functionName: "balanceOf", args: [account.address] })) - before;
const left = await pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [account.address] });

console.log(`  received ${got}`);
if (got !== expectedOut) fail(`the app's quote is not the fill: expected ${expectedOut}, received ${got}`);
if (got < minOut) fail("the fill is under the app's own minOut");
if (left !== 0n) fail(`the sell did not move the whole position (${left} left)`);

// ── 4. and the BUY, where the tax lands on the other leg ─────────────────────────────
// Same module, mirrored: the pair pays its full quote and the token levies the transfer OUT
// of the pair, so the app's number is `getAmountsOut(GROSS)` net of the tax. Getting these two
// the same way round is the whole of `v2Quote`, and only running one of them would leave the
// other free to be wrong.
const buyIn = 100000000000000000n; // 0.1 of the quote, from the WBNB the fixture left behind
const wbnbAbi = parseAbi(["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const quoteHeld = await pub.readContract({ address: quote, abi: wbnbAbi, functionName: "balanceOf", args: [account.address] });
if (quoteHeld < buyIn) fail("the fixture left no quote asset to buy with");
await wallet.writeContract({ address: quote, abi: wbnbAbi, functionName: "approve", args: [v2Router, buyIn] });

const buyPath = [quote, token];
const buyTax = BigInt((await pub.readContract({ address: token, abi: tokenAbi, functionName: "antiSnipe" }))[0]);
const buyGross = (await pub.readContract({ address: v2Router, abi: routerAbi, functionName: "getAmountsOut", args: [buyIn, buyPath] }))[1];
const buyExpected = v2BuyReceived(buyGross, buyTax); // <- the app's function
const buyMinOut = applySlippageBps(buyExpected, DEFAULT_SLIPPAGE_BPS); // <- the app's function
console.log(`buy ${buyIn}: pair quotes ${buyGross}, app expects ${buyExpected}, minOut ${buyMinOut}`);
// Fixture sizing again, and independent of the app for the same reason as on the sell side.
if (applySlippageBps(buyGross, DEFAULT_SLIPPAGE_BPS) <= buyGross - (buyGross * buyTax) / 10000n) {
  fail("the gross buy quote is reachable at this tax rate - the buy leg would prove nothing");
}
// The same mistake on this side: a minOut taken from the pair's own quote, unnetted.
await reverts("fee-on-transfer BUY with the un-netted minOut", {
  address: v2Router, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [buyIn, applySlippageBps(buyGross, DEFAULT_SLIPPAGE_BPS), buyPath, account.address, DL],
});
const buyHash = await wallet.writeContract({
  address: v2Router, abi: routerAbi, functionName: "swapExactTokensForTokensSupportingFeeOnTransferTokens",
  args: [buyIn, buyMinOut, buyPath, account.address, DL],
});
if ((await pub.waitForTransactionReceipt({ hash: buyHash })).status !== "success") fail("the app's own buy reverted on chain");
const bought = await pub.readContract({ address: token, abi: tokenAbi, functionName: "balanceOf", args: [account.address] });
console.log(`  received ${bought}`);
if (bought !== buyExpected) fail(`the app's buy quote is not the fill: expected ${buyExpected}, received ${bought}`);

rmSync(outDir, { recursive: true, force: true });
console.log("\nPASS - web/lib/client/v2Math.ts priced a taxed sell AND a taxed buy exactly, on PancakeSwap's real router.");
