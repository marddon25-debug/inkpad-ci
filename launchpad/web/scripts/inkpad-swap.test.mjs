// lib/inkpad/swap/{route,sim,ways,race}.ts: the bytes of a trade, the one question that plays it, and how its answer is read.
// No node is asked here: the answers are made up. The same was played on Ink itself for every kind of way (nothing signed).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { encodeErrorResult, decodeAbiParameters, decodeFunctionData, encodeAbiParameters, maxUint256, parseAbi } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const R = await import("../lib/inkpad/swap/route.ts");
const M = await import("../lib/inkpad/swap/sim.ts");
const W = await import("../lib/inkpad/swap/ways.ts");
const O = await import("../lib/inkpad/oneStep.ts");
const { firstGood } = await import("../lib/inkpad/swap/race.ts");

const E = 10n ** 18n, ME = "0x1111111111111111111111111111111111111111", FEE = { bps: 30, recipient: "0xa6274c9b22C127143B201294EDdc51C344444444" };
const LOW = "0x27a9165A216545191aE86cAaA7eB2fD9E51A3CA4", HIGH = "0x99C7A1C652Ee73379b0292318603de5636187743", HOOK = "0xd167236F7853DAb7b3DddA66E6AC5ebE98252044";
const keyOf = (t, money, fee = 0, tickSpacing = 60, hooks = HOOK) => (BigInt(t) < BigInt(money) ? { currency0: t, currency1: money, fee, tickSpacing, hooks } : { currency0: money, currency1: t, fee, tickSpacing, hooks });
const pad = (t) => ({ via: "uni", token: t, hops: [{ v: 4, key: keyOf(t, R.WETH) }] });
const order = (o) => ({ amount: E, minOut: 5n, fee: FEE, deadline: 1_900_000_000n, who: ME, ...o });
/** What Uniswap's router is told to do. A sale goes through the one-approval contract, which hands the tokens to it first: `gives`. */
const parts = (call) => {
  const { args } = decodeFunctionData({ abi: call.to === O.SWAP_PROXY ? O.SWAP_PROXY_ABI : O.UNI_ROUTER_ABI, data: call.data }), [codes, inputs, deadline] = args.slice(-3);
  return { codes: codes.slice(2).match(/../g), inputs, deadline, gives: args.slice(0, -3) };
};
const list = (...types) => types.map((type) => ({ type })), AU = list("address", "uint256"), AAU = list("address", "address", "uint256"), AUB = list("address", "uint256", "bool"), read = decodeAbiParameters;
const CALLER = "0x0000000000000000000000000000000000000001", ITSELF = "0x0000000000000000000000000000000000000002", HELD = 1n << 255n;
const SWAP = [{ type: "tuple", components: [{ type: "tuple", components: list("address", "address", "uint24", "int24", "address") }, ...list("bool", "uint128", "uint128", "bytes")] }];
const inside = (input) => { const [codes, inputs] = decodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], input); return { codes: codes.slice(2).match(/../g), inputs }; };

for (const token of [LOW, HIGH]) test(`a pad token (${token.slice(0, 6)}): ETH in and tokens out, tokens in and ETH out, the site's fee in ETH; what its pool is held in never leaves the router`, () => {
  const { key } = pad(token).hops[0], money = token === HIGH; // (the pool's first coin is the one with the lower address)
  const buy = R.callOf(pad(token), order({ side: "buy" })), b = parts(buy), into = inside(b.inputs[2]);
  assert.equal(buy.to, O.UNI_ROUTER); assert.equal(buy.value, E); assert.equal(b.deadline, 1_900_000_000n); assert.deepEqual(b.codes, ["06", "0b", "10"]);
  assert.deepEqual(read(AAU, b.inputs[0]), [R.ETH, FEE.recipient, 30n]); assert.deepEqual(read(AU, b.inputs[1]), [ITSELF, HELD]);
  assert.deepEqual(into.codes, ["0b", "06", "0e"]); assert.deepEqual(read(AUB, into.inputs[0]), [R.WETH, HELD, false]);
  assert.deepEqual(read(SWAP, into.inputs[1])[0], [Object.values(key), money, 0n, 5n, "0x"]); assert.deepEqual(read(AAU, into.inputs[2]), [token, CALLER, 0n]);
  // one contract is allowed, once, and it is the one that is called: it takes the tokens to the router and calls it
  const sell = R.callOf(pad(token), order({ side: "sell" })), s = parts(sell), out = inside(s.inputs[0]);
  assert.equal(sell.to, O.SWAP_PROXY); assert.equal(sell.value, 0n); assert.deepEqual(s.gives, [O.UNI_ROUTER, token, E]); assert.equal(s.deadline, 1_900_000_000n); assert.deepEqual(s.codes, ["10", "0c", "06", "04"]);
  assert.deepEqual(out.codes, ["0b", "06", "0e"]); assert.deepEqual(read(AUB, out.inputs[0]), [token, HELD, false]);
  assert.deepEqual(read(SWAP, out.inputs[1])[0], [Object.values(key), !money, 0n, 0n, "0x"]); assert.deepEqual(read(AAU, out.inputs[2]), [R.WETH, ITSELF, 0n]);
  assert.deepEqual(read(AU, s.inputs[1]), [ITSELF, 0n]); assert.deepEqual(read(AAU, s.inputs[2]), [R.ETH, FEE.recipient, 30n]); assert.deepEqual(read(AAU, s.inputs[3]), [R.ETH, ME, 5n]);
  // no fee: its step is left out (the router refuses a fee of nothing)
  const none = { fee: { ...FEE, bps: 0 } }; assert.deepEqual(parts(R.callOf(pad(token), order({ side: "buy", ...none }))).codes, ["0b", "10"]); assert.deepEqual(parts(R.callOf(pad(token), order({ side: "sell", ...none }))).codes, ["10", "0c", "04"]);
});

test("through Permit2 the router takes the tokens itself, out of the wallet that calls it, and pays the same", () => {
  for (const token of [LOW, HIGH]) {
    const sell = R.callOf({ ...pad(token), permit2: true }, order({ side: "sell" })), s = parts(sell), out = inside(s.inputs[0]);
    assert.equal(sell.to, O.UNI_ROUTER); assert.equal(sell.value, 0n); assert.deepEqual(s.codes, ["10", "0c", "06", "04"]); assert.deepEqual(out.codes, ["06", "0b", "0e"]);
    assert.equal(read(SWAP, out.inputs[0])[0][2], E); assert.deepEqual(read(AUB, out.inputs[1]), [token, 0n, true]); assert.deepEqual(read(AAU, s.inputs[3]), [R.ETH, CALLER, 5n]);
    assert.equal(R.callOf({ ...pad(token), permit2: true }, order({ side: "buy" })).data, R.callOf(pad(token), order({ side: "buy" })).data, "a buy knows no difference");
    assert.equal(R.routeId({ ...pad(token), permit2: true }), R.routeId(pad(token)));
  }
});

test("on every kind of way: nobody is ever handed wrapped ETH, every fee is ETH, nobody is paid as \"whoever called\" when that is not the wallet, and no coin is left behind", () => {
  const v3 = (a, b, n) => ({ v: 3, pool: `0x${String(n).repeat(40)}`, a, b, fee: 500 }), v4 = (a, b) => ({ v: 4, key: keyOf(a, b, 3000) });
  const all = [pad(LOW), pad(HIGH), ...[[v4(HIGH, R.ETH)], [v3(R.WETH, HIGH, 1)], [v3(R.WETH, W.USDC, 1), v3(W.USDC, HIGH, 2)], [v4(W.USDC, R.ETH), v4(HIGH, W.USDC)], [v4(W.USDC, R.ETH), v3(W.USDC, HIGH, 3)], [v3(R.WETH, W.USDC, 1), v4(HIGH, W.USDC)]].map((hops) => ({ via: "uni", token: HIGH, hops }))];
  const isWeth = (c) => BigInt(c) === BigInt(R.WETH); let seen = 0;
  for (const way of all) for (const [side, form] of [["buy", {}], ["sell", {}], ["sell", { permit2: true }], ["sell", { taxed: true }], ["sell", { taxed: true, permit2: true }]]) {
    const route = { ...way, ...form }, call = R.callOf(route, order({ side })), p = parts(call), proxy = call.to === O.SWAP_PROXY, what = `${side} ${JSON.stringify(form)} ${R.routeId(way).slice(0, 60)}`, back = new Set(), paid = [];
    assert.equal(proxy, side === "sell" && !form.permit2, what);
    const to = (coin, whom) => { if (BigInt(whom) !== 2n) { assert.ok(!isWeth(coin), `${what}: wrapped ETH goes to ${whom}`); assert.ok(BigInt(whom) === BigInt(proxy ? ME : 1n), `${what}: ${coin} goes to ${whom}`); paid.push(coin.toLowerCase()); } };
    p.codes.forEach((code, i) => {
      const input = p.inputs[i];
      if (code === "06") { const [coin, whom, bps] = read(AAU, input); assert.deepEqual([coin, whom, bps], [R.ETH, FEE.recipient, 30n], what); seen++; }
      else if (code === "0b") assert.equal(read(AU, input)[0], ITSELF, what);
      else if (code === "0c") { const [whom] = read(AU, input); to(R.ETH, whom); if (BigInt(whom) !== 2n) back.add(R.WETH.toLowerCase()); }
      else if (code === "04") { const [coin, whom, least] = read(AAU, input); to(coin, whom); if (least === 0n) back.add(coin.toLowerCase()); }
      else if (code === "00") { const [whom, , , path, user] = read(list("address", "uint256", "uint256", "bytes", "bool"), input); to(`0x${path.slice(-40)}`, whom); assert.equal(user, side === "sell" && !!form.permit2 && i === 0, what); }
      else { assert.equal(code, "10", what); const { codes: acts, inputs } = inside(input); acts.forEach((a, k) => { if (a === "0e") { const [coin, whom] = read(AAU, inputs[k]); to(coin, whom); } else if (a === "0b") assert.equal(read(AUB, inputs[k])[2], side === "sell" && !!form.permit2 && i === 0, what); }); }
    });
    assert.ok(paid.includes(side === "buy" ? HIGH.toLowerCase() : R.ETH) || way.token === LOW, what);
    // what a v3 pool did not take goes back to its owner, in whatever coin it is
    for (const { coin } of R.restOf(route, side)) assert.ok(back.has(coin.toLowerCase()), `${what}: ${coin} may be left in the router`);
  }
  assert.equal(seen, all.length * 5, "the fee is there on every one of them, once");
});

test("a pool held in ETH itself: nothing is wrapped, and the sale sweeps the ETH to the seller with the floor on it", () => {
  const r = { via: "uni", token: HIGH, hops: [{ v: 4, key: keyOf(HIGH, R.ETH, 3000) }] };
  const buy = parts(R.callOf(r, order({ side: "buy" }))), sell = parts(R.callOf(r, order({ side: "sell" })));
  assert.deepEqual(buy.codes, ["06", "10"]); assert.deepEqual(sell.codes, ["10", "06", "04"]);
  assert.deepEqual(decodeAbiParameters(AAU, buy.inputs[0]), [R.ETH, FEE.recipient, 30n]);
  assert.deepEqual(decodeAbiParameters(AAU, sell.inputs[1]), [R.ETH, FEE.recipient, 30n]);
  assert.deepEqual(decodeAbiParameters(AAU, sell.inputs[2]), [R.ETH, ME, 5n]);
});

test("a token paired with another coin: one command with every pool in it, the floor on the last pool only", () => {
  const stock = W.wayThrough(LOW, { v: 4, key: keyOf(LOW, W.WSPYX, 10_000, 200) });
  assert.equal(stock.hops.length, 4); // ETH -> USDC -> USDG -> wSPYx -> the token
  const buy = parts(R.callOf(stock, order({ side: "buy" })));
  assert.deepEqual(buy.codes, ["06", "0b", "10"]);
  const v4 = inside(buy.inputs[2]);
  assert.deepEqual(v4.codes, ["0b", "06", "06", "06", "06", "0e"]);
  const swaps = v4.inputs.slice(1, 5).map((i) => decodeAbiParameters(SWAP, i)[0]);
  assert.deepEqual(swaps.map((s) => s[2]), [0n, 0n, 0n, 0n]); // whatever is open from the pool before
  assert.deepEqual(swaps.map((s) => s[3]), [0n, 0n, 0n, 5n]);
  const sell = parts(R.callOf(stock, order({ side: "sell" }))), out = inside(sell.inputs[0]);
  assert.deepEqual(sell.codes, ["10", "0c", "06", "04"]);
  assert.deepEqual(out.codes, ["0b", "06", "06", "06", "06", "0e"]);
  assert.deepEqual(out.inputs.slice(1, 5).map((i) => decodeAbiParameters(SWAP, i)[0][2]), [0n, 0n, 0n, 0n]); // (all that the router was handed)
  const older = inside(parts(R.callOf({ ...stock, permit2: true }, order({ side: "sell" }))).inputs[0]);
  assert.deepEqual(older.codes, ["06", "06", "06", "06", "0b", "0e"]); assert.equal(decodeAbiParameters(SWAP, older.inputs[0])[0][2], E);
});

test("ETH from one pool, wrapped ETH for the next: the change is made in between, both ways", () => {
  const mixed = { via: "uni", token: LOW, hops: [{ v: 4, key: keyOf(W.USDC, R.ETH, 3000) }, { v: 4, key: keyOf(LOW, W.USDC, 3000) }] };
  assert.deepEqual(parts(R.callOf(mixed, order({ side: "buy" }))).codes, ["06", "10"]);
  const v3 = { via: "uni", token: LOW, hops: [{ v: 3, pool: HIGH, a: R.WETH, b: LOW, fee: 10_000 }] };
  assert.deepEqual(parts(R.callOf(v3, order({ side: "buy" }))).codes, ["06", "0b", "00", "0c"]); // (what the pool does not take comes back)
  assert.deepEqual(parts(R.callOf(v3, order({ side: "sell" }))).codes, ["00", "0c", "06", "04", "04"]); // (of the seller's tokens as well)
  assert.deepEqual(parts(R.callOf({ ...v3, permit2: true }, order({ side: "sell" }))).codes, ["00", "0c", "06", "04"]);
  assert.throws(() => R.legsOf({ via: "uni", token: LOW, hops: [{ v: 4, key: keyOf(HIGH, R.WETH) }] }, "buy"), /do not hand over/);
  assert.throws(() => R.legsOf({ via: "uni", token: LOW, hops: [{ v: 4, key: keyOf(LOW, HIGH) }] }, "buy"), /does not begin with ETH/);
});

test("a token that keeps a part of every transfer: the wallet's balance is checked after a buy, and a sale swaps what arrived", () => {
  const r = { ...pad(LOW), taxed: true };
  const buy = parts(R.callOf(r, order({ side: "buy", holdAtLeast: 77n })));
  assert.equal(buy.codes.at(-1), "0e");
  assert.deepEqual(decodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint256" }], buy.inputs.at(-1)), [ME, LOW, 77n]);
  for (const way of [r, { ...r, permit2: true }]) assert.deepEqual(inside(parts(R.callOf(way, order({ side: "sell" }))).inputs[0]).codes, ["0b", "06", "0e"]); // paid in first
});

test("the curve goes through the site's own router; a small exchange through its own", () => {
  const curve = { via: "curve", token: LOW, pad: HIGH, router: HOOK };
  const buy = R.callOf(curve, order({ side: "buy" })), d = decodeFunctionData({ abi: R.CURVE_ROUTER, data: buy.data });
  assert.equal(buy.to, HOOK); assert.equal(buy.value, 0n); assert.equal(d.functionName, "curveBuy");
  assert.deepEqual(d.args, [HIGH, LOW, E, 5n, ME, 1_900_000_000n]);
  assert.equal(decodeFunctionData({ abi: R.CURVE_ROUTER, data: R.callOf(curve, order({ side: "sell" })).data }).functionName, "curveSell");
  assert.equal(R.feeOn(curve, FEE).bps, 0); assert.equal(R.feeOn(pad(LOW), FEE).bps, 30);
  const v2 = W.wayThrough(LOW, { v: 2, pair: HIGH, a: LOW, b: R.WETH, factory: "0x458c5d5b75ccba22651d2c5b61cb1ea1e0b0f95d" });
  assert.equal(v2.router, "0xA8C1C38FF57428e5C3a34E0899Be5Cb385476507"); assert.deepEqual(v2.path, [R.WETH, LOW]);
  assert.equal(R.callOf(v2, order({ side: "buy" })).value, E); assert.equal(R.callOf(v2, order({ side: "sell" })).value, 0n);
  assert.equal(W.wayThrough(LOW, { v: 2, pair: HIGH, a: LOW, b: R.WETH, factory: HOOK }), null, "an exchange nobody knows");
});

test("no way is made up: a coin nothing leads to, a pool the token is not in, the same pool twice", () => {
  assert.equal(W.wayThrough(LOW, { v: 4, key: keyOf(LOW, HIGH) }), null);
  assert.equal(W.wayThrough(LOW, { v: 4, key: keyOf(HIGH, R.WETH) }), null);
  assert.equal(W.wayThrough(W.USDC, { v: 4, key: keyOf(W.USDC, W.USDG) }), null); // (the way to USDG goes through USDC)
  assert.equal(W.wayToCoin(W.USDG).hops.length, 2); assert.equal(W.wayToCoin(LOW), null);
  assert.equal(W.wayThrough(LOW, { v: 4, key: keyOf(LOW, R.ETH) }).hops.length, 1);
});

test("amounts that cannot be traded are refused before anything is encoded", () => {
  for (const o of [{ amount: 0n }, { amount: 1n << 127n }, { minOut: 0n }]) assert.throws(() => R.callOf(pad(LOW), order({ side: "buy", ...o })), /cannot be traded/);
});

test("only the steps that are missing are asked for", () => {
  const NOW = 1_800_000_000, none = { token: 0n, router: 0n, until: 0, weth: 0n }, all = { token: maxUint256, router: O.ALLOW_MAX, until: NOW + 86_400, weth: 0n };
  const steps = (r, side, s, amount = E) => R.preludes(r, side, amount, s, NOW).map((p) => [p.step, p.to, p.value]);
  assert.deepEqual(steps(pad(LOW), "buy", none), []);
  assert.deepEqual(steps(pad(LOW), "sell", none), [["allow", LOW, 0n]], "one allowance, once"); assert.deepEqual(steps(pad(LOW), "sell", { ...none, token: E }), []);
  const old = { ...pad(LOW), permit2: true };
  assert.deepEqual(steps(old, "sell", none), [["allow", LOW, 0n], ["allow", O.PERMIT2, 0n]]);
  assert.deepEqual(steps(old, "sell", all), []);
  assert.deepEqual(steps(old, "sell", { ...all, until: NOW + 60 }), [["allow", O.PERMIT2, 0n]], "about to run out");
  const curve = { via: "curve", token: LOW, pad: HIGH, router: HOOK };
  assert.deepEqual(steps(curve, "buy", { ...none, weth: E / 4n }), [["wrap", R.WETH, (E * 3n) / 4n], ["allow", R.WETH, 0n]], "only what is short is wrapped");
  assert.deepEqual(steps(curve, "buy", { ...all, weth: E }), []);
  assert.deepEqual(steps(curve, "sell", none), [["allow", LOW, 0n]]);
  // a small exchange gets the amount of this one sale, our own router and Uniswap's two are allowed for good
  const given = (p) => decodeFunctionData({ abi: parseAbi(["function approve(address, uint256) returns (bool)"]), data: p.data }).args, amountOf = (p) => given(p)[1];
  assert.deepEqual(given(R.preludes(pad(LOW), "sell", E, none, NOW)[0]), [O.SWAP_PROXY, maxUint256]); assert.deepEqual(given(R.preludes(old, "sell", E, none, NOW)[0]), [O.PERMIT2, maxUint256]);
  const v2 = { via: "v2", token: LOW, router: HOOK, pair: HIGH, path: [R.WETH, LOW] };
  assert.equal(amountOf(R.preludes(v2, "sell", E, none, NOW)[0]), E); assert.equal(amountOf(R.preludes(curve, "sell", E, none, NOW)[0]), maxUint256);
});

// ------------------------------------------------------------------------------------------------------- the one question
const u = (...n) => encodeAbiParameters(n.map(() => ({ type: "uint256" })), n.map(BigInt)), ok = (returnData) => ({ status: "0x1", returnData, gasUsed: "0x186a0" });
const Q96 = 2 ** 96, root = (p) => BigInt(Math.round(Math.sqrt(p) * 2 ** 48)) << 48n;
const slot = (p) => encodeAbiParameters([{ type: "uint160" }, { type: "int24" }, { type: "uint24" }, { type: "uint24" }], [root(p), 0, 0, 0]);
/** Plays the node: answers every call of the question by what it asks. */
function node(q, { price = 1e-3, priceAfter = price, out = 0n, held = 0n, sold, trade, permit = [0n, 0, 0], allowed = 0n, older } = {}) {
  const calls = q.params[0].blockStateCalls[0].calls, seen = { getSlot0: 0, balance: 0, eth: 0 };
  const at = calls.findIndex((c) => [O.UNI_ROUTER, O.SWAP_PROXY, HOOK].includes(c.to));
  return [{ number: "0x64", timestamp: "0x6b49d200", calls: calls.map((c, i) => {
    const s = c.data.slice(2, 10);
    if (i === at) return trade ?? ok("0x");
    if (s === "c815641c") return ok(slot(i < at ? price : priceAfter));
    if (s === "4d2301cc") return ok(u(i < at ? 0n : out));
    if (s === "70a08231") return ok(u(i < at ? held : sold !== undefined ? held - sold : held + out));
    if (s === "dd62ed3e") return ok(u(c.data.toLowerCase().endsWith(O.PERMIT2.slice(2).toLowerCase()) ? older ?? allowed : allowed));
    if (s === "927da105") return ok(encodeAbiParameters([{ type: "uint160" }, { type: "uint48" }, { type: "uint48" }], permit));
    void seen; return ok(u(1n));
  }) }];
}

const NOW = 0x6b49d200;
test("a buy: what arrives, how far the price moved, what the fees took, the gas to send with", () => {
  const token = LOW, q = M.ask({ route: pad(token), side: "buy", amount: E, who: ME, fee: FEE });
  assert.equal(q.params[1], "latest");
  const call = q.params[0].blockStateCalls[0]; assert.equal(call.stateOverrides[ME].balance, `0x${(2n * E).toString(16)}`);
  assert.equal(call.calls.filter((c) => c.value).length, 1); assert.ok(call.calls.every((c) => c.from === ME));
  // the token is the first coin of the pool: 0.001 ETH each. The buy moves that to 0.00104 and fees take 7%.
  const moved = Math.sqrt(1e-3 / 1.04e-3), out = BigInt(Math.round(1000 * moved * 0.93 * 1e6)) * 10n ** 12n;
  const a = q.read(node(q, { price: 1e-3, priceAfter: 1.04e-3, out, held: 3n * E }));
  assert.equal(a.out, out); assert.equal(a.used, E); assert.equal(a.gas, 200_000n); assert.equal(a.held, 3n * E);
  assert.equal(a.impactBps, Math.round((1 - moved) * 10_000)); assert.equal(a.feesBps, 700);
  assert.equal(a.chainNow, 0x6b49d200); assert.equal(a.block, 100);
});

test("a pool that makes its price some other way shows no impact instead of a made-up one", () => {
  const q = M.ask({ route: pad(LOW), side: "buy", amount: E, who: ME, fee: FEE });
  const a = q.read(node(q, { price: 1e-3, out: 5000n * E })); // five times what the pool's price says
  assert.equal(a.impactBps, null); assert.equal(a.feesBps, null); assert.equal(a.out, 5000n * E);
});

test("a sale: what it is allowed already comes with the answer; too few tokens is said as such", () => {
  const old = { ...pad(LOW), permit2: true }, amount = 1000n * E, q = M.ask({ route: old, side: "sell", amount, who: ME, fee: FEE }), sale = { price: 1e-3, out: (E * 9n) / 10n, held: 2000n * E, sold: amount };
  const a = q.read(node(q, { ...sale, allowed: 7n, permit: [9n, 1_900_000_000, 0] }));
  assert.equal(a.out, (E * 9n) / 10n); assert.equal(a.feesBps, 1000); assert.equal(a.impactBps, 0);
  assert.deepEqual(a.stands, { token: 7n, router: 9n, until: 1_900_000_000, weth: 0n }); assert.equal(a.permit2, false);
  // one allowance decides, and a wallet that has given both of Permit2's before, for as much and for long enough, is told
  const one = M.ask({ route: pad(LOW), side: "sell", amount, who: ME, fee: FEE }), late = 1_900_000_000, all = [O.ALLOW_MAX, late, 0], says = (has) => one.read(node(one, { ...sale, ...has }));
  assert.deepEqual(R.preludes(pad(LOW), "sell", amount, says({ allowed: amount }).stands, NOW), []); assert.equal(R.preludes(pad(LOW), "sell", amount, says({ allowed: amount - 1n }).stands, NOW).length, 1);
  assert.equal(says({ older: maxUint256, permit: all }).permit2, true);
  for (const has of [{ older: maxUint256, permit: all, allowed: amount }, { older: 7n, permit: all }, { older: maxUint256, permit: [7n, late, 0] }, { older: maxUint256, permit: [O.ALLOW_MAX, NOW + 60, 0] }, {}]) assert.equal(says(has).permit2, false, JSON.stringify(has, (_, v) => String(v)));
  assert.throws(() => q.read(node(q, { held: 999n * E, trade: { status: "0x0", error: { message: "execution reverted" } } })), (e) => M.isRefused(e) && e.why === "short");
});

test("a pool that takes only a part of the tokens is not a sale", () => {
  const q = M.ask({ route: pad(LOW), side: "sell", amount: 1000n * E, who: ME, fee: FEE });
  assert.throws(() => q.read(node(q, { out: 5n, held: 2000n * E, sold: 990n * E })), (e) => e.why === "empty");
});

test("lent tokens: for somebody who holds none, from the pool the token is traded in", () => {
  const q = M.ask({ route: pad(LOW), side: "sell", amount: E, who: ME, fee: FEE, lend: true }), [first] = q.params[0].blockStateCalls[0].calls;
  assert.equal(first.from, M.POOL_MANAGER); assert.equal(first.to, LOW);
  const said = node(q, { out: 5n, held: E, sold: E }); said[0].calls[0] = { status: "0x0" };
  assert.throws(() => q.read(said), (e) => e.why === "empty", "more than the pool has");
});

test("the chain's reasons, in the words a person can act on", () => {
  const w = (t, floor) => { const r = M.refusal(t, floor); return [r.why, r.code]; };
  // as the router really wraps them: ExecutionFailed(index, reason), and a hook's own inside WrappedError(hook, selector, reason, details)
  const router = (x) => encodeErrorResult({ abi: [{ type: "error", name: "ExecutionFailed", inputs: [{ type: "uint256" }, { type: "bytes" }] }], args: [2n, x] });
  const hook = (x) => encodeErrorResult({ abi: [{ type: "error", name: "WrappedError", inputs: [{ type: "address" }, { type: "bytes4" }, { type: "bytes" }, { type: "bytes" }] }], args: [HOOK, "0x575e24b4", x, "0xa9e35b2f"] });
  assert.equal(router("0x7a5ed734").slice(0, 10), "0x2c4029e9"); assert.equal(hook("0x12345678").slice(0, 10), "0x90bfb865");
  assert.deepEqual(w(router("0x7a5ed734")), ["empty", "0x7a5ed734"]);
  assert.deepEqual(w(router(hook("0x1454dc60"))), ["limit", "0x1454dc60"]);
  // MaxTxExceeded, as $I/ACC and three more of the 300 busiest answered to a buy of more than a hundredth of their supply
  assert.deepEqual(w(router(hook("0x4db0008c"))), ["limit", "0x4db0008c"]); assert.match(M.refusal("0x4db0008c").message, /^This token lets one trade move only so many tokens right now\. Try a smaller amount\.$/);
  assert.deepEqual(w(router(hook("0xdeadbeef"))), ["refused", "0xdeadbeef"]);
  assert.deepEqual(w(hook("0xaf3ae003")), ["soon", "0xaf3ae003"]); // as LEWT's hook answered on the chain: a second trade in the block of the first
  assert.deepEqual(w(router("0xbe8b8507")), ["nothing", "0xbe8b8507"]);
  assert.deepEqual(w(`execution reverted ${router("0x8b063d73" + "0".repeat(128))}`, true), ["slipped", "0x8b063d73"]);
  // cut short or made up: no reason, and no crash
  assert.equal(w(router("0x"))[1], "0x2c4029e9"); assert.equal(w(`0x2c4029e9${"f".repeat(200)}`)[0], "refused");
  assert.equal(w("0x8b063d73")[0], "empty"); assert.equal(w("0x8b063d73", true)[0], "slipped");
  assert.equal(w("0x7dd37f70", true)[0], "slipped"); assert.equal(w("0x061c2b25")[0], "gone"); assert.equal(w("0x1454dc60")[0], "limit");
  assert.equal(w("execution reverted: UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT", true)[0], "slipped");
  assert.equal(w("0x90bfb865")[0], "refused"); assert.equal(w("")[0], "refused");
});

test("a curve that is nearly sold out: only what it takes is counted", () => {
  const route = { via: "curve", token: LOW, pad: HIGH, router: HOOK }, q = M.ask({ route, side: "buy", amount: 10n * E, who: ME, fee: FEE });
  const calls = q.params[0].blockStateCalls[0].calls, at = calls.findIndex((c) => c.to === HOOK);
  // the pad's answer: 17 words, the two virtual reserves in the 14th and 15th
  const launch = (eth, mine) => u(...Array.from({ length: 17 }, (_, i) => (i === 13 ? eth : i === 14 ? mine : 0n)));
  const weths = calls.map((c, i) => [c, i]).filter(([c]) => c.to === R.WETH && c.data.startsWith("0x70a08231")).map(([, i]) => i);
  assert.equal(weths.length, 2);
  const a = q.read([{ number: "0x1", timestamp: "0x1", calls: calls.map((c, i) => {
    if (c.to === HIGH) return ok(launch(i < at ? 2n * E : 10n * E, i < at ? 1000n * E : 200n * E));
    if (i === weths[0]) return ok(u(0n));
    if (i === weths[1]) return ok(u(2n * E - E / 50n)); // 1.98 of the 10 ETH come back
    if (c.to === LOW) return ok(u(i < at ? 0n : 780n * E));
    return ok(u(1n));
  }) }]);
  // paying `used` buys the same: the site's 0.3% is taken first, and what is left fills the curve to the last crumb
  assert.ok((a.used * 9_970n) / 10_000n >= (10n * E * 9_970n) / 10_000n - (2n * E - E / 50n) && a.used < 8n * E + E / 50n, String(a.used)); assert.equal(a.out, 780n * E);
  assert.equal(a.impactBps, 8000); // from 2/1000 to 10/200: the root of 25 is 5, a fifth is left
  assert.ok(a.feesBps > 200 && a.feesBps < 300, String(a.feesBps));
});

// ----------------------------------------------------------------------------------------------------- who is asked first
test("the next node joins in when the first is silent or broken; the chain's own no ends it", async () => {
  const wait = (ms, v, bad) => () => new Promise((y, n) => setTimeout(() => (bad ? n(v) : y(v)), ms));
  const calls = []; const seen = (name, f) => () => { calls.push(name); return f(); };
  assert.equal(await firstGood([seen("a", wait(5, "a")), seen("b", wait(1, "b"))], 60), "a"); assert.deepEqual(calls, ["a"]);
  assert.equal(await firstGood([wait(300, "slow"), wait(5, "quick")], 20), "quick");
  const t = Date.now(); assert.equal(await firstGood([wait(1, new Error("out"), true), wait(5, "b")], 5_000), "b"); assert.ok(Date.now() - t < 1_000);
  await assert.rejects(firstGood([wait(1, new Error("first"), true), wait(2, new Error("second"), true)], 5_000), /first/);
  const no = Object.assign(new Error("no"), { final: true }); calls.length = 0;
  await assert.rejects(firstGood([seen("a", wait(1, no, true)), seen("b", wait(1, "b"))], 5_000, (e) => e.final), /no/); assert.deepEqual(calls, ["a"]);
  await assert.rejects(firstGood([], 10), /Nobody/);
});
const B = await import("../lib/inkpad/swap/box.ts");
const { PriceMoved } = await import("../lib/inkpad/liveQuote.ts");
const { NotSeenYet, TurnedBack } = await import("../lib/inkpad/swap/receipt.ts");

test("the amount field: a preset keeps the exact balance behind a short text", () => {
  const all = 123456789012345678901234n;
  assert.equal(B.asTyped(all, 18), "123456.78901234"); assert.equal(B.unitsTyped({ text: B.asTyped(all, 18), exact: all }, 18), all);
  assert.equal(B.asTyped(12n, 18), "0.000000000000000012"); assert.equal(B.asTyped(123456789n, 18), "0.0000000001234"); // a crumb keeps its first figures
  assert.equal(B.asTyped(10n ** 18n, 18), "1"); assert.equal(B.asTyped(0n, 18), "0"); assert.equal(B.asTyped(5n, 0), "5"); assert.equal(B.asTyped(1_500_000n, 6), "1.5");
  assert.ok(B.unitsTyped({ text: B.asTyped(all, 18) }, 18) <= all); // never more than there is
  assert.equal(B.unitsTyped({ text: "1." }, 18), 10n ** 18n); assert.equal(B.unitsTyped({ text: "" }, 18), 0n); assert.equal(B.unitsTyped({ text: "." }, 18), 0n);
});

test("the fee lines: whose part is whose, and together they are what was measured", () => {
  const of = (...a) => B.feesOf(...a).map((p) => p.bps);
  // a pad token with a 3% creator tax: the site takes 0.3% first, the pool 1% and the creator 3% of what is left
  const all = Math.round((1 - 0.997 * 0.96) * 10_000);
  assert.deepEqual(of(all, 30, { creatorBps: 300 }), [300, 0, 30, 100]);
  assert.deepEqual(of(30, 30), [0, 0, 30, 0]); assert.deepEqual(of(0, 0), [0, 0, 0, 0]); assert.deepEqual(of(10, 30), [0, 0, 10, 0]);
  assert.deepEqual(of(130, 30, { creatorBps: 500 }), [100, 0, 30, 0]); // a creator tax can never be more than what is missing
  // the first minutes of a launch: 20% on top of the creator's 2%
  assert.deepEqual(of(Math.round((1 - 0.997 * 0.77) * 10_000), 30, { creatorBps: 200, openingBps: 2000 }), [200, 2000, 30, 100]);
  assert.equal(B.feesOf(null, 30, { creatorBps: 100 }), null); assert.equal(B.feesOf(229, 30, { own: false }).at(-1).label, "Pool and token");
});

test("while the next answer is on its way: another amount's figure along the same pool", () => {
  // a pool of 2 ETH and 1,000,000 tokens without fees
  const out = (a) => (1_000_000n * E * a) / (2n * E + a), played = (a) => ({ amount: a, out: out(a), impactBps: Math.round((Number(a) / (2e18 + Number(a))) * 10_000) });
  const near = (a, b, bps) => assert.ok(Math.abs(Number(a) / Number(b) - 1) < bps / 10_000, `${a} is not near ${b}`);
  for (const [from, to] of [[E / 10n, E / 5n], [E / 10n, E], [E, E / 20n], [E / 100n, E / 50n]]) near(B.guessOf(played(from), to), out(to), 60);
  assert.equal(B.guessOf(played(E), E), out(E)); // the same amount: the same figure
  assert.equal(B.guessOf(null, E), null); assert.equal(B.guessOf(played(E), 0n), null); assert.equal(B.guessOf({ ...played(E), impactBps: null }, 2n * E), null);
  assert.equal(B.guessOf(played(E / 100n), E), null); assert.equal(B.guessOf(played(E), E / 100n), null); // too far to tell
});

test("how a trade ended, in words: a no from the owner, a moved price, not known yet, turned back", () => {
  const says = (e, side = "buy") => B.saidOf(e, side);
  assert.match(says(new PriceMoved()).text, /nothing was bought.*press Buy again/); assert.equal(says(new PriceMoved(), "sell").again, true);
  assert.equal(says(new M.Refused("0x061c2b25", "gone")).gone, true);
  assert.match(says(new M.Refused("", "empty"), "sell").text, /does not hold enough ETH/); assert.match(says(new M.Refused("", "nothing"), "sell").text, /Nothing would arrive/);
  for (const e of [{ code: 4001 }, { name: "TransactionExecutionError", message: "x", cause: { name: "UserRejectedRequestError" } }, { message: "MetaMask Tx Signature: User denied transaction signature." }, { cause: { cause: { code: 5000 } } }]) { assert.equal(B.refusedByOwner(e), true); assert.match(says(e).text, /Cancelled in your wallet/); }
  for (const e of [null, undefined, new Error("the block was rejected by the network"), { code: -32000, message: "insufficient funds" }]) assert.equal(B.refusedByOwner(e), false);
  assert.match(says({ code: -32000, message: "insufficient funds for gas * price + value" }).text, /Not enough ETH on Ink/);
  assert.equal(says({ name: "Stopped" }), null);
  const waiting = says(new NotSeenYet("0xabc", false)); assert.equal(waiting.hash, "0xabc"); assert.equal(waiting.kind, "info"); assert.equal(waiting.stays, true); assert.doesNotMatch(waiting.text, /fail/i);
  assert.equal(says(new TurnedBack("0xabc", "Nothing was bought.")).hash, "0xabc");
  assert.match(says(new TypeError("Failed to fetch")).text, /could not be reached/);
  assert.ok(says(new Error("x".repeat(900))).text.length <= 180); assert.equal(says({}).text, "The trade did not go through."); assert.equal(says(new Error("one line\nRequest body: {…}")).text, "one line");
  assert.match(B.noFigure(new Error("socket hang up"), "buy"), /Trying again/); assert.match(B.noFigure(new M.Refused("", "limit"), "buy"), /Try a smaller amount/); assert.match(B.noFigure(new M.Refused("", "nothing"), "buy"), /Nothing would arrive/);
});
