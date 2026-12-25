// The airdrop of a launch (lib/inkpad/drop.ts): who gets how much, and what the launch's opening buy costs for it.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const D = await import("../lib/inkpad/drop.ts"), P = await import("../lib/inkpad/pool.ts"), L = await import("../lib/inkpad/launch.ts");
const E = 10n ** 18n, w = (n) => `0x${n.toString(16).padStart(40, "0")}`, A = w(0xa1), B = w(0xb2), C = w(0xc3), ME = w(0x3e);
const plan = (text, pct = "", own = ME) => D.inkDropPlan({ text, pct }, own), at = { capRaw: 2n * E, feeBps: 100, cutBps: 30 };
const ETH = { address: w(0xee), symbol: "ETH", decimals: 18, unit: 5n * 10n ** 14n }, USDC = { address: w(0xcc), symbol: "USDC", decimals: 6, unit: 10n ** 6n };
/** What the pool gives for `paid` (contracts/src/v4/PadV4Venue.sol: all of its tokens on one side, from the opening price up), of which the fee is taken. */
const gives = (paid, { capRaw, feeBps, cutBps }) => { const inPool = (D.INK_LAUNCH_SUPPLY * BigInt(10_000 - cutBps)) / 10_000n, worth = (capRaw * BigInt(10_000 - cutBps)) / 10_000n; return ((inPool * paid) / (worth + paid)) * BigInt(10_000 - feeBps) / 10_000n; };

test("a list with amounts gives exactly those; wallets alone share out what is picked", () => {
  const n = plan(`${A} 1000\n${B} 2500.5`); assert.deepEqual([n.wallets, n.named, n.problem, n.total], [2, true, "", 35005n * E / 10n]); assert.deepEqual(n.rows.map((r) => r.tokens), [1000n * E, 25005n * E / 10n]);
  const e = plan(`${A}\n${B}\n\n${C}`, "5"); assert.deepEqual([e.wallets, e.named, e.problem], [3, false, ""]); assert.deepEqual(e.rows.map((r) => r.tokens), Array(3).fill(16_666_666n * E), "whole tokens"); assert.deepEqual(e.rows.map((r) => r.line), [1, 2, 4]);
  assert.equal(plan(`${A} 1000`, "5").total, 1000n * E, "what is picked counts only for wallets alone"); assert.deepEqual(plan(""), { wallets: 0, rows: [], total: 0n, named: false, problem: "" }); assert.equal(plan(A, "0.01").total, 100_000n * E);
});
test("what is wrong with it is said, by its line", () => {
  assert.equal(plan(`${A}\n${B}`).problem, "Pick how much of the supply these wallets get."); assert.equal(plan(A).problem, "Pick how much of the supply this wallet gets."); assert.equal(plan(A).wallets, 1); assert.equal(plan(A, "0").problem, plan(A).problem);
  assert.equal(plan(`${A} 5\n${B}`).problem, "Line 2: no amount. Give every wallet an amount, or none of them."); assert.deepEqual(D.inkDropCure(`${A} 5\n${B}`), [{ label: "Give everybody the same", text: `${A}\n${B}` }]); assert.deepEqual(D.inkDropCure(`${A} 5\n${B} 6`), []); assert.deepEqual(D.inkDropCure(`${A}\n${B}`), []);
  for (const t of [`500 ${A}\n${B}`, `500; ${A}\n${B}\n${C} 7`]) assert.deepEqual(D.inkDropCure(t), [], "what stands in front of a wallet is no wallet");
  assert.equal(plan(`${A} 5\n${ME.toUpperCase().replace("0X", "0x")} 5`).problem, 'Line 2: that is your own wallet. Use "Your first buy" for yourself.'); assert.match(plan(`${A} 600000000\n${B} 400000000`).problem, /more than the whole supply/); assert.match(plan(`${A} 5\n0x12 4`).problem, /^Line 2: that is not a wallet address/);
  assert.match(plan(Array.from({ length: 501 }, (_, i) => w(i + 1)).join("\n"), "5").problem, /up to 500 wallets/);
});
test("the opening buy gets everybody's amount, with or without a first buy of the creator's own, and hardly more", () => {
  for (const pct of ["0.05", "1", "5", "10", "30"]) for (const own of [0n, E / 100n, E / 2n]) for (const o of [at, { ...at, feeBps: 700 }, { ...at, cutBps: 3030 }]) {
    const p = plan(Array.from({ length: 500 }, (_, i) => w(i + 1_000)).join("\n"), pct), cost = D.inkDropCost(p.total, o, own), legs = D.inkDropLegs(p, cost, 18), raw = legs.map((l) => P.inkPairAmount(l.amountText, 18)), sum = raw.reduce((a, b) => a + b, 0n);
    assert.equal(legs.length, 500); assert.ok(sum >= cost && sum - cost <= 500n); const got = gives(own + sum, o), theirs = (got * sum) / (own + sum); assert.ok(theirs >= p.total, `${pct}% beside ${own}: ${theirs} of ${p.total}`); assert.ok(theirs < p.total + p.total / 900n, `${pct}%: not much more`);
    const s = P.inkPoolShares(got, own, legs.map((l, i) => ({ wallet: l.wallet, raw: raw[i], tokens: l.tokens }))); assert.equal(s.total, p.total, "each gets what the list says"); assert.equal(s.kept, got - p.total); assert.ok(s.rows.every((r, i) => r.amount === p.rows[i].tokens));
  }
  assert.equal(D.inkDropCost(D.INK_LAUNCH_SUPPLY, at, 0n), 0n, "no buy gets all of it"); assert.equal(D.inkDropCost(0n, at, 0n), 0n); assert.deepEqual(D.inkDropLegs(plan(A, "5"), 0n, 18), []);
});
test("a first buy picked as a share of the supply is that share beside the airdrop, too", () => {
  for (const [mine, theirs] of [[1, "5"], [5, "10"], [2, "0.5"]]) {
    const p = plan(`${A}\n${B}`, theirs), own = D.inkOwnBuyFor(mine * 100, p.total, at), cost = D.inkDropCost(p.total, at, own), got = gives(own + cost, at), left = got - p.total;
    assert.ok(Math.abs(Number((left * 1_000_000n) / D.INK_LAUNCH_SUPPLY) / 10_000 / mine - 1) < 0.03, `${mine}% beside ${theirs}%: ${left / E}`); assert.ok(Math.abs(P.inkShareOfBuy(at.capRaw, own, at.feeBps, at.cutBps, cost) / mine - 1) < 0.002);
  }
  assert.equal(D.inkOwnBuyFor(500, 0n, at), P.inkBuyForShare(at.capRaw, 500, at.feeBps, at.cutBps), "without an airdrop as before"); assert.equal(D.inkOwnBuyFor(0, 5n, at), 0n); assert.equal(D.inkOwnBuyFor(NaN, 0n, at), 0n);
});
test("the launch is made with them: the terms carry what each gets, in the pair's coin and in tokens", () => {
  const d = { ...L.INK_DRAFT, name: "Proof", symbol: "PROOF", logo: L.INK_PREVIEW_LOGO, website: "example.com" };
  for (const [pair, cap] of [[ETH, "2"], [USDC, "5000"]]) {
    const p = plan(`${A} 5000000\n${B} 1`), cost = D.inkDropCost(p.total, { ...at, capRaw: pair === ETH ? 2n * E : 5_000_000_000n }, 0n), t = P.inkPoolTerms({ ...d, bundle: D.inkDropLegs(p, cost, pair.decimals) }, { capText: cap, buyText: "" }, pair, L.INK_LIMITS, ME);
    assert.equal(t.legs.length, 2, pair.symbol); assert.deepEqual(t.legs.map((l) => l.tokens), p.rows.map((r) => r.tokens)); assert.ok(t.legs.every((l) => l.raw > 0n)); assert.ok(t.buyRaw >= cost && t.buyRaw - cost <= 2n); assert.equal(t.ownRaw, 0n);
  }
});
test("less was bought than the list adds up to: each gets its part of it, and the creator his", () => {
  const legs = [{ wallet: A, raw: 20n, tokens: 2_000n }, { wallet: B, raw: 30n, tokens: 3_000n }], s = P.inkPoolShares(4_000n, 50n, legs); assert.deepEqual(s.rows.map((r) => r.amount), [800n, 1_200n]); assert.equal(s.kept, 2_000n);
  assert.deepEqual(P.inkPoolShares(5_000n, 50n, legs).rows.map((r) => r.amount), [2_000n, 3_000n]);
});
test("how many transactions send it", () => { assert.deepEqual([[0, true], [1, false], [500, false], [250, true], [251, true], [500, true]].map((x) => D.inkDropParts(...x)), [0, 1, 1, 1, 2, 2]); });
