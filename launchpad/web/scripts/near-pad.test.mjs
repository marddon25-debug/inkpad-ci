#!/usr/bin/env node
// lib/near/padNear.ts against the NEAR pad's own Rust crate (contracts/near/pad_launch).
// scripts/fixtures/near-pad/fixtures.json is printed by the generator next to it, which links
// `pad_common` itself: fee_on / gross_for_net / swap_out / input_for_output / linear_decay /
// curve_raise from math.rs and validate.rs, and the market's compute_buy / compute_sell copied
// verbatim onto that math (incl. the sell-out clamp and the gross > real_n refusal). Plus an
// independent reference port here for a randomized sweep, and the Rust tests' own properties.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const n = await import("../lib/near/padNear.ts");
const fx = JSON.parse(readFileSync(new URL("./fixtures/near-pad/fixtures.json", import.meta.url), "utf8"));
const B = (s) => BigInt(s);

test("constants match the contract", () => {
  const c = fx.constants;
  for (const k of ["ONE_NEAR", "TOTAL_SUPPLY", "CURVE_SUPPLY", "POOL_SUPPLY", "VIRTUAL_TOKEN", "ABS_MIN_VIRTUAL_NEAR", "MAX_VIRTUAL_NEAR", "HOLDER_STORAGE_DEPOSIT"]) {
    assert.equal(n[k], B(c[k]), k);
  }
  for (const k of ["MAX_ANTI_SNIPE_BPS", "MAX_ANTI_SNIPE_DURATION_MS", "MAX_RULE_WINDOW_MS", "MAX_ALLOWLIST_LEN", "MIN_MAX_BUY_BPS"]) assert.equal(n[k], c[k], k);
});

test("fee_on (rounds up) and gross_for_net equal the Rust crate on 200 vectors", () => {
  for (const f of fx.fees) {
    assert.equal(n.feeOn(B(f.amount), f.bps), B(f.fee), `fee ${f.amount} @${f.bps}`);
    assert.equal(n.grossForNet(B(f.amount), f.bps), B(f.grossForNet), `gross ${f.amount} @${f.bps}`);
  }
  assert.equal(n.feeOn(1n, 100), 1n);
  assert.equal(n.feeOn(0n, 100), 0n);
  assert.throws(() => n.feeOn(1n, 10_000), /fee rate/);
});

test("swap_out (ceil k / new_in) and input_for_output equal the Rust crate on 200 vectors", () => {
  for (const s of fx.swaps) {
    assert.deepEqual(n.swapOut(B(s.rIn), B(s.rOut), B(s.amountIn)), [B(s.out), B(s.newIn), B(s.newOut)]);
    assert.deepEqual(n.inputForOutput(B(s.rIn), B(s.rOut), B(s.wantOut)), [B(s.inputFor), B(s.inputNewIn)]);
  }
});

test("compute_buy equals the market's on 400 states, incl. the sell-out clamp and refund", () => {
  let graduating = 0;
  for (const b of fx.buys) {
    const r = n.computeBuy({ vN: B(b.vN), vT: B(b.vT), realT: B(b.realT), realN: 0n }, b.feeBps, B(b.payment), b.premiumBps);
    const e = b.result;
    assert.deepEqual(
      { ...r },
      { tokensOut: B(e.tokensOut), nearIn: B(e.nearIn), fee: B(e.fee), premium: B(e.premium), refund: B(e.refund), newVN: B(e.newVN), newVT: B(e.newVT), graduates: e.graduates },
      `payment ${b.payment} on vN ${b.vN}`,
    );
    // payment == near_in + fee + premium + refund, always
    assert.equal(r.nearIn + r.fee + r.premium + r.refund, B(b.payment));
    if (r.graduates) { graduating++; assert.equal(r.tokensOut, B(b.realT)); }
  }
  assert.ok(graduating >= 50, `only ${graduating} sell-out cases`);
});

test("compute_sell equals the market's on 300 states, incl. the refusal past the curve's NEAR", () => {
  let refused = 0;
  for (const s of fx.sells) {
    const r = n.computeSell({ vN: B(s.vN), vT: B(s.vT), realN: B(s.realN), realT: 0n }, s.feeBps, B(s.amount));
    if (s.result === null) { refused++; assert.equal(r, null); continue; }
    assert.deepEqual({ ...r }, { nearOut: B(s.result.nearOut), gross: B(s.result.gross), fee: B(s.result.fee), newVN: B(s.result.newVN), newVT: B(s.result.newVT) });
  }
  assert.ok(refused >= 20, `only ${refused} refusals`);
});

test("curve_raise and linear_decay equal the Rust crate", () => {
  for (const r of fx.raises) assert.equal(n.curveRaise(B(r.virtualNear)), B(r.raise));
  for (const d of fx.decays) assert.equal(n.linearDecay(d.start, d.elapsed, d.duration), d.value, JSON.stringify(d));
});

// ── an independent reference port (written from math.rs, not from padNear.ts) ────────────

const ref = (() => {
  const BPS = 10_000n;
  const cdiv = (a, b) => (a + b - 1n) / b; // a >= 0
  const fee = (a, bps) => cdiv(a * BigInt(bps), BPS);
  const gfn = (net, bps) => cdiv(net * BPS, BPS - BigInt(bps));
  const swap = (ri, ro, x) => { const k = ri * ro; const ni = ri + x; const no = cdiv(k, ni); return [ro - no, ni, no]; };
  const iff = (ri, ro, out) => { const ni = cdiv(ri * ro, ro - out); return [ni - ri, ni]; };
  function buy(s, feeBps, pay, prem) {
    const f = fee(pay, feeBps), p = fee(pay - f, prem), x = pay - f - p;
    const [o, nn, nt] = swap(s.vN, s.vT, x);
    if (o >= s.realT) {
      const [need, needN] = iff(s.vN, s.vT, s.realT);
      const af = gfn(need, prem), g = gfn(af, feeBps);
      return { tokensOut: s.realT, nearIn: need, fee: g - af, premium: af - need, refund: pay - g, newVN: needN, newVT: s.vT - s.realT, graduates: true };
    }
    return { tokensOut: o, nearIn: x, fee: f, premium: p, refund: 0n, newVN: nn, newVT: nt, graduates: false };
  }
  return { buy, swap };
})();

test("randomized sweep: compute_buy, sell round trip and k never decreasing (2,000 cases)", () => {
  let seed = 0x1234_5678n;
  const rnd = (max) => { seed = (seed * 6364136223846793005n + 1442695040888963407n) & ((1n << 64n) - 1n); return max === 0n ? 0n : ((seed << 64n) | (seed ^ 0x9e3779b97f4a7c15n)) % max; };
  for (let i = 0; i < 2_000; i++) {
    const v0 = [n.ABS_MIN_VIRTUAL_NEAR, n.ONE_NEAR, 190n * n.ONE_NEAR, 5_000n * n.ONE_NEAR][i % 4];
    const raise = n.curveRaise(v0);
    const [sold, vN, vT] = ref.swap(v0, n.VIRTUAL_TOKEN, rnd(raise));
    const realT = n.CURVE_SUPPLY - sold;
    if (realT <= 0n) continue;
    const s = { vN, vT, realT, realN: vN - v0 };
    const feeBps = [0, 30, 100][i % 3], prem = [0, 1, 777, 3000][i % 4];
    const pay = i % 5 === 0 ? rnd(raise * 3n) : rnd(n.ONE_NEAR * 5n);
    const got = n.computeBuy(s, feeBps, pay, prem);
    assert.deepEqual({ ...got }, ref.buy(s, feeBps, pay, prem));
    assert.ok(got.newVN * got.newVT >= vN * vT, "k decreased on a buy");
    if (!got.graduates && got.tokensOut > 0n) {
      // selling what was bought back right away never returns more than went in
      const after = { vN: got.newVN, vT: got.newVT, realT: realT - got.tokensOut, realN: s.realN + got.nearIn };
      const back = n.computeSell(after, feeBps, got.tokensOut);
      assert.ok(back && back.gross <= got.nearIn, "round trip profit");
      assert.ok(back.newVN * back.newVT >= after.vN * after.vT, "k decreased on a sell");
    }
  }
});

test("the Rust tests' properties: gross_for_net minimal, input_for_output minimal, pool fits", () => {
  for (const net of [1n, 7n, 99n, 100n, 101n, 12_345_678_901_234_567_890n, 3n * n.ONE_NEAR + 17n]) {
    for (const bps of [0, 1, 50, 100, 300, 3000, 9999]) {
      const g = n.grossForNet(net, bps);
      assert.equal(g - n.feeOn(g, bps), net);
      if (g > 0n) assert.ok(g - 1n - n.feeOn(g - 1n, bps) < net);
    }
  }
  const vN = 800n * n.ONE_NEAR;
  const [need, newN] = n.inputForOutput(vN, n.VIRTUAL_TOKEN, n.CURVE_SUPPLY);
  assert.ok(n.swapOut(vN, n.VIRTUAL_TOKEN, need)[0] >= n.CURVE_SUPPLY);
  assert.ok(n.swapOut(vN, n.VIRTUAL_TOKEN, need - 1n)[0] < n.CURVE_SUPPLY);
  assert.equal(newN, vN + need);
  for (const v of [n.ABS_MIN_VIRTUAL_NEAR, n.ONE_NEAR, 190n * n.ONE_NEAR, n.MAX_VIRTUAL_NEAR]) {
    const raise = n.curveRaise(v);
    assert.ok(n.mulDiv(raise, n.VIRTUAL_TOKEN - n.CURVE_SUPPLY, v + raise) <= n.POOL_SUPPLY);
    assert.ok(raise >= (v * 28n) / 10n);
  }
});

test("quote_buy locally: registration taken first; a deposit at or below it quotes nothing", () => {
  const s = { vN: n.ONE_NEAR, vT: n.VIRTUAL_TOKEN, realT: n.CURVE_SUPPLY, realN: 0n };
  assert.equal(n.quoteBuyLocal(s, 100, n.HOLDER_STORAGE_DEPOSIT, false, 0), null);
  const q = n.quoteBuyLocal(s, 100, n.ONE_NEAR, false, 0);
  assert.equal(q.storageFee, n.HOLDER_STORAGE_DEPOSIT);
  // no app fee asked for (appBps default 0): the curve quote, plus appFee 0
  assert.deepEqual({ ...q, storageFee: undefined }, { ...n.computeBuy(s, 100, n.ONE_NEAR - n.HOLDER_STORAGE_DEPOSIT, 0), appFee: 0n, storageFee: undefined });
  assert.equal(n.quoteBuyLocal(s, 100, n.ONE_NEAR, true, 0).storageFee, 0n);
  // the opening buy: no premium, no registration
  assert.equal(n.devBuyTokens(n.ONE_NEAR, 100, n.ONE_NEAR / 2n), n.computeBuy(s, 100, n.ONE_NEAR / 2n, 0).tokensOut);
});

test("slippage, units (exact, never float) and price", () => {
  assert.equal(n.withSlippage(10_000n, 100), 9_900n);
  assert.equal(n.withSlippage(999n, 100), 989n); // floor
  assert.equal(n.withSlippage(5n, 0), 5n);
  assert.equal(n.parseUnits("1.5", 24), 1_500_000_000_000_000_000_000_000n);
  assert.equal(n.parseUnits(".000001", 6), 1n);
  assert.equal(n.parseUnits("0.0000001", 6), null);
  for (const bad of ["", ".", "-1", "1e3", "1,000", "0x10", " 1 2", "١"]) assert.equal(n.parseUnits(bad, 6), null, bad);
  // sell-all: an odd balance survives toPlain -> parseUnits exactly
  const bal = 123_456_789_012_345_677n;
  assert.equal(n.parseUnits(n.toPlain(bal, 6), 6), bal);
  assert.equal(n.toPlain(10n ** 24n, 24), "1");
  assert.equal(n.formatUnits(1_234_567_891n, 6, 2), "1,234.56");
  // price = (v_n / 1e24) / (v_t / 1e6)
  assert.ok(Math.abs(n.priceNear(n.ONE_NEAR, n.VIRTUAL_TOKEN) - 1 / 1_073_000_000) < 1e-20);
  assert.ok(Math.abs(n.mcapNear(n.ONE_NEAR, n.VIRTUAL_TOKEN, n.TOTAL_SUPPLY) - 1e9 / 1_073_000_000) < 1e-9);
});

test("metadata validators equal validate.rs (unicode look-alikes, zero-width, NBSP refused)", () => {
  const v = fx.validators;
  for (const c of v.symbols) assert.equal(n.validSymbol(c.s), c.ok, `symbol ${JSON.stringify(c.s)}`);
  for (const c of v.names) assert.equal(n.validName(c.s), c.ok, `name ${JSON.stringify(c.s)}`);
  for (const c of v.urls) assert.equal(n.validUrl(c.s), c.ok, `url ${JSON.stringify(c.s.slice(0, 40))}`);
  for (const c of v.descriptions) assert.equal(n.validDescription(c.s), c.ok, `desc ${JSON.stringify(c.s.slice(0, 20))}`);
  for (const c of v.metadata) assert.equal(n.metadataProblem({ ...c.meta, reference: null }), c.error ?? null, JSON.stringify(c.meta));
  for (const c of v.rules) assert.equal(n.rulesProblem(c.rules), c.error ?? null, JSON.stringify(c.rules));
  // look-alikes the Rust fixtures also carry, asserted by name so a regenerated fixture can't hide them
  assert.equal(n.validSymbol("РEPE"), false);
  assert.equal(n.validName("Pеpe"), false);
  assert.equal(n.validUrl("https://exаmple.com"), false);
  assert.equal(n.rulesProblem({ anti_snipe_bps: 0, anti_snipe_duration_ms: 0, allowlist: ["Alice.testnet"], allowlist_duration_ms: 1, max_buy_bps: 0, max_buy_duration_ms: 0 }), 'bad allowlist rule: "Alice.testnet" is not a NEAR account');
});

test("transactions: create_token args, 300 TGas buys, 1 yocto sells", () => {
  const tx = n.createTokenTx("pad-near-r2.testnet", {
    meta: { name: "Pepe", symbol: "PEPE", description: "", icon: "", reference: null }, virtualNear: null,
    rules: { anti_snipe_bps: 0, anti_snipe_duration_ms: 0, allowlist: [], allowlist_duration_ms: 0, max_buy_bps: 0, max_buy_duration_ms: 0 },
    devBuy: 5n, devMinTokensOut: 4n, maxCreateFee: 0n,
  }, 99n);
  assert.equal(tx.receiverId, "pad-near-r2.testnet");
  assert.deepEqual(tx.actions[0], {
    methodName: "create_token", gas: 300_000_000_000_000n, deposit: 99n,
    args: { args: { meta: { name: "Pepe", symbol: "PEPE", description: "", icon: null, reference: null }, virtual_near: null, rules: null, dev_buy: "5", dev_min_tokens_out: "4", max_create_fee: "0" } },
  });
  const b = n.buyTx("pepe.f.testnet", 10n, 7n).actions[0];
  assert.deepEqual([b.methodName, b.args, b.gas, b.deposit], ["buy", { min_tokens_out: "10" }, n.GAS_MAX, 7n]);
  const s = n.sellTx("pepe.f.testnet", 3n, 2n).actions[0];
  assert.deepEqual([s.methodName, s.args, s.deposit], ["sell", { amount: "3", min_near_out: "2" }, 1n]);
  assert.equal(n.continueGraduationTx("t.f").actions[0].gas, n.GAS_MAX);
});

test("outcomes: failures in any receipt, return value, logs, plain errors", () => {
  const ok = { status: { SuccessValue: btoa('"pepe.f.testnet"') }, transaction: { hash: "H" }, receipts_outcome: [{ outcome: { executor_id: "f.testnet", logs: ["a"], status: { SuccessValue: "" } } }, { outcome: { executor_id: "x", logs: ["b"], status: {} } }] };
  assert.equal(n.outcomeFailure(ok), null);
  assert.equal(n.outcomeValue(ok), "pepe.f.testnet");
  assert.deepEqual(n.outcomeLogs(ok, "f.testnet"), ["a"]);
  assert.equal(n.outcomeHash(ok), "H");
  const bad = { status: { SuccessValue: "" }, receipts_outcome: [{ outcome: { status: { Failure: { ActionError: { kind: { FunctionCallError: { ExecutionError: "Smart contract panicked: slippage: tokens out below min_tokens_out" } } } } } } }] };
  assert.match(n.outcomeFailure(bad), /slippage/);
  assert.match(n.explainNearError(new Error(n.outcomeFailure(bad))), /slippage setting/);
  assert.match(n.explainNearError("User rejected the request"), /cancelled/);
});
