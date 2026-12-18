// EXACT AMOUNTS AND QUOTE PARITY FOR THE SUI LAUNCHPAD (release 2).
//
// A buy or a sell signs u64 amounts, so every amount here is a BigInt parsed from exact decimal
// text, and the panel's minimums come from the chain's own quote. Two sources of truth are replayed:
//   - quotes.json / graphql-recording.json: `quote_buy` / `quote_sell` SIMULATED on testnet against
//     the ARCT2 pool (market version pinned while recording);
//   - e2e-history.json: every trade the e2e run EXECUTED on the curve and in the pool, with the market
//     object at the version before it (execution and quote share `compute_buy` / `compute_sell`).
// The local replay (localQuoteBuy / localQuoteSell / suiOpeningBuy / suiNativeToGraduate) must equal
// both, including the capped sell-out buy with its refund, dust, zero outputs and u64 extremes.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64 } from "@mysten/sui/utils";
import { CFG, COIN, MARKET, lib as L, marketBcs, readFixture, replayFetch } from "./helpers/sui-launchpad-fixture.mjs";

const quotes = readFixture("quotes.json");
const history = readFixture("e2e-history.json");
const U64_MAX = (1n << 64n) - 1n;

test("SUI amounts parse exactly from decimal text, never through a float", () => {
  const sui = (t) => L.parseSuiAmount(t, 9);
  assert.equal(sui("1"), 1_000_000_000n);
  assert.equal(sui("0.000000001"), 1n);
  assert.equal(sui("1.5"), 1_500_000_000n);
  assert.equal(sui(".5"), 500_000_000n);
  assert.equal(sui("1."), 1_000_000_000n);
  assert.equal(sui("007"), 7_000_000_000n);
  assert.equal(sui("0.1"), 100_000_000n, "0.1 is exact here, unlike 0.1 * 1e9 in floating point");
  assert.equal(sui("0.3"), 300_000_000n);
  assert.equal(sui("18446744073.709551615"), U64_MAX, "u64::MAX exactly");
  assert.equal(L.parseSuiAmount("9007199254740993", 0), 9007199254740993n, "digits above 2^53 survive");
  assert.equal(L.parseSuiAmount("123.456789", 6), 123_456_789n, "token amounts at 6 decimals");
  for (const bad of ["", ".", "0", "0.0", "00", "0.000000000", "-1", "+1", "1e9", "1E9", " 1", "1 ", "1,000", "1_000", "0x10", "Infinity", "NaN",
    "1.0000000001", "18446744073.709551616", "99999999999999999999", "٣", "１", "9".repeat(21), "1".repeat(100)]) {
    assert.equal(sui(bad), null, JSON.stringify(bad));
  }
  assert.equal(L.parseSuiAmount("1.0000001", 6), null, "more fraction digits than the token has");
  for (const decimals of [-1, 1.5, 19, NaN]) assert.equal(L.parseSuiAmount("1", decimals), null);
  assert.equal(L.parseSuiAmount(1, 9), null, "only text is parsed");
});

test("amounts format back exactly; what the Max button writes parses to the same u64", () => {
  assert.equal(L.formatSuiAmount(1_234_567_890_123n, 9), "1,234.567890123");
  assert.equal(L.formatSuiAmount(1_234_567_890_123n, 9, 4), "1,234.5678");
  assert.equal(L.formatSuiAmount(1n, 9, 4), "0.000000001", "dust is never shown as 0");
  assert.equal(L.formatSuiAmount(0n, 9), "0");
  assert.equal(L.formatSuiAmount("542495892067691", 6, 2), "542,495,892.06");
  for (const [raw, decimals] of [[1n, 9], [10n ** 9n, 9], [123_456_789n, 6], [U64_MAX, 9], [U64_MAX, 6], [500n, 3]]) {
    assert.equal(L.parseSuiAmount(L.plainSuiAmount(raw, decimals), decimals), raw);
  }
  assert.equal(L.plainSuiAmount(0n, 9), "");
});

test("slippage floors the quote and never produces a minimum above it", () => {
  assert.equal(L.withSlippage(1_000_000n, 50), 995_000n);
  assert.equal(L.withSlippage(1_000_000n, 100), 990_000n);
  assert.equal(L.withSlippage(1_000_000n, 200), 980_000n);
  assert.equal(L.withSlippage(1_000_000n, 500), 950_000n);
  assert.equal(L.withSlippage(999n, 100), 989n, "floor(989.01)");
  assert.equal(L.withSlippage(1n, 100), 0n, "a dust quote leaves no minimum: the panel refuses to send it");
  assert.equal(L.withSlippage(U64_MAX, 50), (U64_MAX * 9950n) / 10000n);
  for (const bad of [-1, 5001, 0.5, NaN]) assert.throws(() => L.withSlippage(1n, bad));
});

test("u64 inputs from the chain are exact or rejected", () => {
  assert.equal(L.exactU64("18446744073709551615"), U64_MAX);
  assert.equal(L.exactU64(1030585031), 1030585031n);
  for (const bad of ["18446744073709551616", "01", "-1", "1.0", 1.5, -1, 2 ** 53, null, undefined, {}]) assert.throws(() => L.exactU64(bad), undefined, String(bad));
});

test("on-chain quote_buy (recorded simulation) equals the local replay for every recorded payment", async () => {
  L.clearSuiReadCache();
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, replayFetch());
  assert.equal(ctx.market.version, quotes.marketVersion, "the quotes were recorded against this exact market state");
  for (const row of quotes.buys) {
    const payment = BigInt(row.payment);
    const chain = await L.quoteBuy(CFG, ctx, payment, replayFetch());
    const local = L.localQuoteBuy(ctx.market, ctx.market.feeBps, payment);
    assert.deepEqual(chain, local, `payment ${payment}`);
    assert.equal(chain.suiIn + chain.fee + chain.refund, payment, "payment == sui_in + fee + refund");
    assert.equal(String(chain.tokensOut), row.tokensOut);
  }
  // Dust: the whole 1 MIST is fee, nothing is bought, and `buy` would abort, which the panel shows.
  assert.equal(quotes.buys[0].tokensOut, "0");
});

test("on-chain quote_sell (recorded simulation) equals the local replay for every recorded amount", async () => {
  L.clearSuiReadCache();
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, replayFetch());
  for (const row of quotes.sells) {
    const amount = BigInt(row.amount);
    const chain = await L.quoteSell(CFG, ctx, amount, replayFetch());
    assert.deepEqual(chain, L.localQuoteSell(ctx.market, ctx.market.feeBps, amount), `amount ${amount}`);
    assert.equal(String(chain.suiOut), row.suiOut);
  }
});

test("buy bounds: min-out from the chain's quote and the slippage; max_sui_in is the QUOTED spend", async () => {
  L.clearSuiReadCache();
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, replayFetch());
  const q = await L.quoteBuy(CFG, ctx, 10_000_000n, replayFetch());
  // An ordinary buy spends its whole payment: max_sui_in = payment.
  const b = L.suiBuyBounds(q, 100);
  assert.deepEqual(b, { payment: 10_000_000n, minTokensOut: (q.tokensOut * 9900n) / 10000n, maxSuiIn: 10_000_000n });
  const tx = L.buildBuyTx(CFG, { coinType: COIN, sender: history.sender, market: { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion }, ...b });
  const data = tx.getData();
  const pure = (i) => BigInt(bcs.u64().parse(fromBase64(data.inputs[i].Pure.bytes)));
  const buy = data.commands[1].MoveCall;
  assert.equal(pure(data.commands[0].SplitCoins.amounts[0].Input), 10_000_000n);
  assert.equal(pure(buy.arguments[2].Input), b.minTokensOut);
  assert.equal(pure(buy.arguments[3].Input), b.maxSuiIn);
  // A buy that completes the curve: max_sui_in = ceil(quoted spend x (1 + slippage)), capped at the payment.
  const grad = { payment: 100_000_000n, tokensOut: 593_174_654_956_086n, suiIn: 52_090_700n, fee: 525_908n, refund: 47_383_392n, graduates: true };
  const g = L.suiBuyBounds(grad, 100);
  assert.equal(g.maxSuiIn, (52_616_608n * 10100n + 9999n) / 10000n, "quoted spend + 1%, rounded up");
  assert.equal(g.payment, 100_000_000n);
  assert.equal(L.suiBuyBounds({ ...grad, payment: 52_700_000n, refund: 83_392n }, 500).maxSuiIn, 52_700_000n, "never above the payment");
  // Dust: no minimum survives the slippage, so nothing is built.
  assert.throws(() => L.suiBuyBounds({ payment: 2n, tokensOut: 1n, suiIn: 1n, fee: 1n, refund: 0n, graduates: false }, 100), /too small/, "floor(1 x 0.99) = 0");
  assert.throws(() => L.suiBuyBounds({ payment: 1n, tokensOut: 0n, suiIn: 0n, fee: 1n, refund: 0n, graduates: false }, 0), /too small/, "a zero quote is never sent");
  assert.throws(() => L.suiSellMin({ amount: 1n, suiOut: 0n, fee: 0n }, 100), /too small/);
  assert.equal(L.suiSellMin({ amount: 1_000_000_000n, suiOut: 53n, fee: 1n }, 100), 52n);
});

// ---- the executed e2e history: curve, sell-out with refund, graduation, pool ----
const Trade = bcs.struct("Trade", {
  market: bcs.Address, trader: bcs.Address, is_buy: bcs.bool(), sui_amount: bcs.u64(), token_amount: bcs.u64(),
  fee: bcs.u64(), v_n: bcs.u64(), v_t: bcs.u64(), real_n: bcs.u64(), real_t: bcs.u64(), graduated: bcs.bool(),
});
const Market = await marketBcs();
const marketAt = (version) => Market.parse(fromBase64(history.marketVersions.find((v) => v.version === version).bcs));
const stateOf = (m) => ({ vN: BigInt(m.v_n), vT: BigInt(m.v_t), realN: BigInt(m.real_n.value), realT: BigInt(m.real_t.value), graduated: m.graduated });
const tradeOf = (name) => Trade.parse(fromBase64(history.transactions[name].events.find((e) => e.type.endsWith("::launchpad::Trade")).bcs));
/** The SUI a buy transaction split from gas for the payment, and its max_sui_in (release 2 buy args:
 *  market, payment, min_tokens_out, max_sui_in). */
function buyArgsOf(name) {
  const data = Transaction.from(history.transactions[name].transactionBcs).getData();
  const buy = data.commands.find((c) => c.MoveCall?.function === "buy").MoveCall;
  const split = data.commands[buy.arguments[1].NestedResult[0]].SplitCoins;
  const u64 = (arg) => BigInt(bcs.u64().parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
  return { payment: u64(split.amounts[0]), minTokensOut: u64(buy.arguments[2]), maxSuiIn: u64(buy.arguments[3]) };
}
const paymentOf = (name) => buyArgsOf(name).payment;
const maxSuiInOf = (name) => buyArgsOf(name).maxSuiIn;
/** Release 2: every trade uses the market's OWN fee, fixed at creation (the e2e run raised the
 *  Launchpad's fee to 2.5% before these trades; the market kept 1%). */
const feeOf = (m) => BigInt(m.fee_bps);

test("the opening buy on a fresh market replays the e2e create PTB exactly", () => {
  const fresh = marketAt("1030585041"); // parameters are snapshotted at create
  const lp = { feeBps: feeOf(fresh), virtualNative: BigInt(fresh.virtual_native), virtualToken: BigInt(fresh.virtual_token), curveSupply: BigInt(fresh.curve_supply) };
  const payment = paymentOf("createPtb");
  assert.equal(payment, 2_000_000n);
  const q = L.suiOpeningBuy(lp, payment);
  const e = tradeOf("createPtb");
  assert.equal(q.tokensOut, BigInt(e.token_amount));
  assert.equal(q.tokensOut, 96_657_870_791_628n);
  assert.equal(q.suiIn, BigInt(e.sui_amount));
  assert.equal(q.fee, BigInt(e.fee));
  assert.equal(q.refund, 0n);
  assert.equal(q.graduates, false);
  // The executed PTB carried min-out = the quote - 1% (tools default) and max_sui_in = the payment.
  assert.equal(BigInt(bcs.u64().parse(fromBase64(history.createInputs[6].Pure.bytes))), (q.tokensOut * 9900n) / 10000n);
  assert.equal(BigInt(bcs.u64().parse(fromBase64(history.createInputs[7].Pure.bytes))), payment);
});

test("every executed curve and pool trade equals the local replay from the market state before it", () => {
  const steps = [
    ["buy", "1030585041"], ["sell", "1030585043"], ["graduatingBuy", "1030585044"], ["poolBuy", "1030585045"], ["poolSell", "1030585046"],
  ];
  for (const [name, before] of steps) {
    const m = marketAt(before);
    assert.equal(m.fee_bps, "100", `${name}: the market's own fee`);
    const s = stateOf(m);
    const e = tradeOf(name);
    if (e.is_buy) {
      const payment = paymentOf(name);
      const q = L.localQuoteBuy(s, feeOf(m), payment);
      assert.equal(q.tokensOut, BigInt(e.token_amount), `${name} tokens`);
      assert.equal(q.suiIn, BigInt(e.sui_amount), `${name} sui_in`);
      assert.equal(q.fee, BigInt(e.fee), `${name} fee`);
      assert.equal(q.graduates, name === "graduatingBuy", `${name} graduates`);
      // The executed buy's max_sui_in covered what it spent (the chain checked sui_in + fee <= max).
      assert.ok(maxSuiInOf(name) >= q.suiIn + q.fee, `${name} max_sui_in`);
    } else {
      const q = L.localQuoteSell(s, feeOf(m), BigInt(e.token_amount));
      assert.equal(q.suiOut + q.fee, BigInt(e.sui_amount), `${name} gross`);
      assert.equal(q.fee, BigInt(e.fee), `${name} fee`);
    }
  }
});

test("the sell-out buy: capped at the remaining curve, charged the minimal gross, the rest refunded", () => {
  const m = marketAt("1030585044");
  const s = stateOf(m);
  const payment = paymentOf("graduatingBuy");
  assert.equal(payment, 100_000_000n);
  const q = L.localQuoteBuy(s, feeOf(m), payment);
  assert.equal(q.graduates, true);
  assert.equal(q.tokensOut, s.realT, "exactly the tokens left on the curve");
  assert.equal(q.tokensOut, 593_174_654_956_086n);
  assert.equal(q.refund, 47_383_392n, "the README's refund");
  assert.equal(q.suiIn + q.fee + q.refund, payment);
  // The executed graduating buy carried max_sui_in = quoted spend + 1% (the recipe), which the panel reproduces.
  assert.equal(maxSuiInOf("graduatingBuy"), L.suiBuyBounds(q, 100).maxSuiIn);
  // Paying only the quoted spend still buys exactly the rest, with no refund; one MIST less does not sell out.
  const spend = L.quotedSpend(q);
  const exact = L.localQuoteBuy(s, feeOf(m), spend);
  assert.deepEqual({ ...exact, payment: 0n }, { ...q, payment: 0n, refund: 0n });
  assert.equal(L.localQuoteBuy(s, feeOf(m), spend - 1n).graduates, false);
  assert.equal(L.suiNativeToGraduate(s, feeOf(m)), spend);
});

test("the post-trade state in each Trade event is the next object version", () => {
  const order = [["createPtb", "1030585041"], ["buy", "1030585043"], ["sell", "1030585044"], ["poolBuy", "1030585046"], ["poolSell", "1030585047"]];
  for (const [name, after] of order) {
    const e = tradeOf(name);
    const m = marketAt(after);
    assert.deepEqual([e.v_n, e.v_t, e.real_n, e.real_t], [m.v_n, m.v_t, m.real_n.value, m.real_t.value], name);
  }
});

test("the local replay aborts where the Move code aborts", () => {
  const FEE = 100n;
  const curve = stateOf(marketAt("1030585044"));
  assert.throws(() => L.localQuoteSell(curve, FEE, curve.vT * 1000n), (e) => e instanceof L.SuiMoveAbort && e.code === 10, "a sell beyond the SUI raised: EInsufficientLiquidity");
  assert.throws(() => L.localQuoteBuy(curve, 10_000n, 1n), (e) => e.module === "math" && e.code === 102, "fee rate 100%: EFeeRate");
  assert.throws(() => L.localQuoteBuy({ ...curve, vN: 0n }, FEE, 1n), (e) => e.code === 103, "empty reserve");
  assert.throws(() => L.localQuoteSell({ vN: 5n, vT: U64_MAX, realN: 5n, realT: U64_MAX, graduated: true }, FEE, 10n), (e) => e.code === 101, "v_t + amount overflows u64");
  assert.throws(() => L.localQuoteBuy(curve, FEE, U64_MAX + 1n), /u64/);
  assert.throws(() => L.localQuoteBuy(curve, FEE, -1n), /u64/);
  assert.equal(L.explainSuiError(new L.SuiMoveAbort("launchpad", 9, "ESlippage")), "The price moved past your slippage limit, so nothing was traded. Try again or raise the tolerance.");
});

test("chain errors read as sentences: aborts by module and code, gas, and wallet refusals", () => {
  const simulated = { $kind: "MoveAbort", message: "MoveAbort in 2nd command, abort code: 9, in '0xb1a2::launchpad::buy' (instruction 40)", MoveAbort: { abortCode: "9", location: { module: "launchpad", functionName: "buy" } } };
  assert.match(L.explainSuiError(simulated), /slippage limit/);
  assert.match(L.explainSuiError("MoveAbort in 1st command, abort code: 2, in '0xb1a2::launchpad::create'"), /paused/);
  assert.match(L.explainSuiError("MoveAbort ... abort code: 101, in '0xb1a2::math::to_u64'"), /outside what the market can process/);
  assert.match(L.explainSuiError(new Error("InsufficientCoinBalance in command 0")), /Not enough SUI/);
  assert.match(L.explainSuiError(new Error("User rejected the request.")), /cancelled/);
  assert.match(L.explainSuiError("MoveAbort in 2nd command, abort code: 14, in '0xd24b::launchpad::buy'"), /more SUI than the quote allowed/);
  assert.match(L.explainSuiError("MoveAbort in 1st command, abort code: 17, in '0xd24b::launchpad::new_token'"), /image link/);
  assert.match(L.explainSuiError("MoveAbort in 2nd command, abort code: 3, in '0xd24b::launchpad::create'"), /launch fee/);
  // The network cancelling a sequenced transaction is not the user refusing in the wallet.
  assert.match(L.explainSuiError({ $kind: "ExecutionCancelledDueToSharedObjectCongestion", message: "ExecutionCancelledDueToSharedObjectCongestion" }), /congested/);
  assert.match(L.explainSuiError(new Error("CertificateDenied: transaction was cancelled")), /congested/);
  assert.doesNotMatch(L.explainSuiError({ $kind: "SomethingDenied", message: "denied" }), /cancelled the request/, "an execution error is never worded as a wallet refusal");
  // Several GraphQL errors arrive as an AggregateError with an empty message: explain the first.
  assert.match(L.explainSuiError(new AggregateError([new Error("InsufficientCoinBalance in command 0"), new Error("x")])), /Not enough SUI/);
  assert.equal(L.explainSuiError(""), "The Sui transaction failed.");
});
