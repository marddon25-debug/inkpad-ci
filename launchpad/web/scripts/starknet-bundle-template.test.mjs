// The bundle desk's own swap calls for a pool-token run (2026-12-12, owner: "needs to be working instantly"; 100 wallets
// went stale planning one venue plan + server dry run per wallet). Pinned: the calls are the swap planner's direct-pool
// route byte for byte (lib/server/starknet/swap.ts ekuboCalls: app fee share of the input, then Ekubo's router swap of
// the rest), they pass the signing guard as the planner's do, the review's first/last spread and its bold warning, a run
// the pool can't fill is refused before signing, the stale re-quote, the per-wallet plan retry, and the one-poll receipt
// watch. No network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const T = await import("../lib/starknet/bundleTemplate.ts");
const G = await import("../lib/starknet/bundleGuard.ts");
const EK = await import("../lib/starknet/ekubo.ts");
const C = await import("../lib/starknet/constants.ts");
const V2M = await import("../lib/starknet/v2.ts");

const STRK = C.STRK.address, TOKEN = "0x0487ac27fb034ba336328c23018d920fa68c02c5290eb94d14b4143a53d33d63";
const SELF = "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c", FEE = V2M.V2.platformRecipient;
const key = { token0: STRK, token1: TOKEN, fee: 10208471007628153903901238222953046342n, tickSpacing: 58269, extension: "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8" };
const pool = { key, fee: { bps: C.SN_SWAP_FEE_BPS, to: FEE } };
const E18 = 10n ** 18n;

test("template calls = the planner's direct-pool route: app fee transfer, then swapCalls of the rest (pinned to swap.ts)", () => {
  const amountIn = 1_350n * E18, min = 123n;
  const c = T.templateSwapCalls({ pool, sell: STRK, buy: TOKEN, amountIn, minOut: min, taker: SELF });
  const fee = T.appFeeOf(amountIn, pool.fee.bps);
  const want = [
    ...(fee > 0n ? [{ contract_address: STRK, entry_point: "transfer", calldata: ["0x" + BigInt(FEE).toString(16), ...["0x" + fee.toString(16), "0x0"]] }] : []),
    ...EK.swapCalls({ key, tokenIn: STRK, tokenOut: TOKEN, amountIn: amountIn - fee, minOut: min, recipient: SELF, refundIn: true }),
  ];
  assert.deepEqual(c, want);
  // the planner builds exactly this (if swap.ts changes its direct-pool route, this pin fails and the template must follow)
  const S = read("lib/server/starknet/swap.ts");
  assert.match(S, /const ekuboFee = feeOf\(amountIn, fee\.bps\);\n\s+const ekIn = amountIn - ekuboFee;/);
  assert.match(S, /\.\.\.\(ekuboFee > 0n \? \[\{ contract_address: sellA, entry_point: "transfer", calldata: \[hexFelt\(BigInt\(fee\.starknet\)\), \.\.\.u256\(ekuboFee\)\] \}\] : \[\]\),\n\s+\.\.\.\(pool!\.path\.length === 1 \? swapCalls\(\{ key: pool!\.path\[0\], tokenIn: sellA, tokenOut: buyA, amountIn: ekIn, minOut, recipient: taker, refundIn \}\)/);
  assert.match(read("lib/server/starknet/fees.ts"), /export const feeOf = \(raw: bigint, bps: number\) => \(raw \* BigInt\(bps\)\) \/ 10_000n;/);
  // the route quotes each amount after that same fee, and only offers the template outside launch windows / snipe tax
  const R = read("app/api/starknet/swap/pool-quotes/route.ts");
  assert.match(R, /const into = amounts\.map\(\(a\) => \(fee \? a - feeOf\(a, fee\.bps\) : a\)\);/);
  assert.match(R, /protection\.until \* 1000 > Date\.now\(\) - 60_000\) return \{ ok: false, why: "launch window" \}/);
  assert.match(R, /if \(tax\) return \{ ok: false, why: "anti-snipe tax" \}/);
});

test("a template buy and sell pass the signing guard as planner plans do", () => {
  const contracts = { [C.EKUBO.router]: "ekuboRouter" };
  const deskFees = (f) => (f > 0n ? [{ contract_address: STRK, entry_point: "transfer", calldata: [FEE, "0x" + f.toString(16), "0x0"] }] : []);
  const size = 1_000n * E18, deskFee = (size * 300n) / 10_000n, spend = size - deskFee, worst = 5_000_000n * E18;
  const buy = T.templateSwapCalls({ pool, sell: STRK, buy: TOKEN, amountIn: spend, minOut: G.floorOf(worst, 300), taker: SELF });
  const g = G.checkTradeLeg({ side: "buy", self: SELF, token: TOKEN, strk: STRK, curveQuote: STRK, calls: buy, sellRaw: spend, expected: worst, slipBps: 300, buyFee: deskFee, feeBps: 300, feeCalls: deskFees, contracts, feeRecipients: [FEE], feeCapBps: 300 + C.SN_SWAP_FEE_BPS });
  assert.equal(g.ok, true, g.why);
  const toks = 4_000_000n * E18, strkWorst = 900n * E18;
  const sell = T.templateSwapCalls({ pool, sell: TOKEN, buy: STRK, amountIn: toks, minOut: G.floorOf(strkWorst, 300), taker: SELF });
  const s = G.checkTradeLeg({ side: "sell", self: SELF, token: TOKEN, strk: STRK, curveQuote: STRK, calls: sell, sellRaw: toks, expected: strkWorst, slipBps: 300, buyFee: 0n, feeBps: 300, feeCalls: deskFees, contracts, feeRecipients: [FEE], feeCapBps: 300 + C.SN_SWAP_FEE_BPS });
  assert.equal(s.ok, true, s.why);
  // a minimum above what the worst position allows is still caught by nothing here (the chain enforces it); one BELOW
  // the floor is refused
  const low = T.templateSwapCalls({ pool, sell: STRK, buy: TOKEN, amountIn: spend, minOut: 1n, taker: SELF });
  assert.equal(G.checkTradeLeg({ side: "buy", self: SELF, token: TOKEN, strk: STRK, curveQuote: STRK, calls: low, sellRaw: spend, expected: worst, slipBps: 300, buyFee: deskFee, feeBps: 300, feeCalls: deskFees, contracts, feeRecipients: [FEE], feeCapBps: 300 + C.SN_SWAP_FEE_BPS }).ok, false);
});

test("review spread and pool-short refusal", () => {
  assert.equal(T.runSpread(10n, 100n, 49n).halfOrWorse, true);
  assert.equal(T.runSpread(10n, 100n, 50n).halfOrWorse, false);
  assert.equal(T.poolShort(100n, 99n), true);
  assert.equal(T.poolShort(100n, 100n), false);
  assert.equal(T.poolShort(100n, null), true);
  const D = read("components/bundle/StarknetDesk.tsx");
  assert.match(D, /landing first, \$\{fmt\(c\.spread\.lastOut/);
  assert.match(D, /c\.spread\?\.halfOrWorse && <div className="text-\[12px\] font-bold text-down" data-desk-spread-warning>/);
});

test("adapter wiring: template first, pool-short refused before signing, stale re-quote, plan retry, one-poll receipts", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.ok(A.indexOf("await runPool(runSell, runBuy, tplAsk)") < A.indexOf("plans = await planBatch<Plan>(sized.map(planLeg))"), "the template is tried before per-wallet planning");
  assert.match(A, /if \(!qT \|\| poolShort\(net\(runTotal\), qT\.used\)\) \{[\s\S]{0,700}for \(const x of sized\) put\(x\.i, \{ phase: "failed", note: why \}\);\n\s+return states;/);
  assert.match(A, /the pool's STRK side can't pay this whole sale/);
  // stale: re-quoted once; refused when any wallet's fresh worst is below the reviewed one by more than the slippage
  assert.match(A, /if \(yes && stale && tpl\) \{[\s\S]{0,400}n \* 10_000n < o \* BigInt\(10_000 - slip\)/);
  assert.match(A, /the price moved against this run by more than your slippage since the review/);
  assert.match(A, /const g = checkTradeLeg\(\{ side: p\.side, self: x\.l\.wallet\.address[\s\S]{0,400}if \(!g\.ok\) \{ r\.js = \[\];/, "re-quoted calls pass the guard again");
  assert.match(A, /const again = sized\.map\(\(_, k\) => k\)\.filter\(\(k\) => !plans\[k\]\?\.ok\);/);
  const X = read("lib/client/starknetTx.ts");
  assert.match(X, /export function createTxWatch\(everyMs = 900\)/);
  assert.match(X, /if \(st\?\.state !== "succeeded" && st\?\.state !== "reverted"\) return;/, "landed only from its own status");
  const R = read("app/api/starknet/tx/route.ts");
  assert.match(R, /export async function POST\(req: Request\)/);
  assert.match(R, /const BATCH_MAX = 200;/);
});
