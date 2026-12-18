// How closely a multi-chain token's pools track each other (lib/multichain/arb.ts), measured on simulated flow:
// an Arc home pool (1% buy / 1% sell launch fee) and a BNB Chain v2 pool (PancakeSwap 0.25%), random retail trades on
// both, and the UniPad keeper arbitraging from inventory. Deterministic (seeded) so the numbers are reproducible:
//   node --experimental-strip-types --test scripts/multichain-arb.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const A = await import("../lib/multichain/arb.ts");

function rng(seed) { // mulberry32
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const ARC = { buyFee: 0.01, sellFee: 0.01 };
const PCS = { buyFee: 0.0025, sellFee: 0.0025 };
const GAS_USD = 0.12; // Arc leg ~0.01 + BSC leg ~0.1

function simulate({ arcDepth, remoteDepth, trades, meanUsd, remoteShare, keeperEvery, seed }) {
  const r = rng(seed);
  let a = { tokens: arcDepth / 0.0001, quote: arcDepth, quoteUsd: 1, ...ARC }; // $0.0001 a token, USDC
  let b = A.seedAt(a, remoteDepth, 600, PCS); // BNB at $600
  const gaps = [];
  let keeper = 0, arbs = 0;
  for (let i = 0; i < trades; i++) {
    const usd = -Math.log(1 - r()) * meanUsd; // exponential sizes
    const onRemote = r() < remoteShare;
    const buy = r() < 0.5;
    if (onRemote) b = buy ? A.applyBuy(b, usd / b.quoteUsd) : A.applySell(b, usd / A.priceUsd(b));
    else a = buy ? A.applyBuy(a, usd / a.quoteUsd) : A.applySell(a, usd / A.priceUsd(a));
    if ((i + 1) % keeperEvery === 0) {
      const x = A.bestArb(a, b, GAS_USD);
      if (x) { [a, b] = A.applyArb(a, b, x); keeper += x.profitUsd; arbs++; }
    }
    gaps.push(Math.abs(A.gap(a, b)));
  }
  gaps.sort((x, y) => x - y);
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  return { mean, p95: gaps[Math.floor(gaps.length * 0.95)], max: gaps[gaps.length - 1], keeper, arbs };
}

const pct = (x) => `${(x * 100).toFixed(2)}%`;

test("no-arbitrage band: Arc 1%/1% vs PancakeSwap 0.25% = about 1.25% either way", () => {
  const a = { tokens: 1e9, quote: 1e5, quoteUsd: 1, ...ARC };
  const bnd = A.band(a, A.seedAt(a, 1e4, 600, PCS));
  assert.ok(bnd.below > 0.012 && bnd.below < 0.013, String(bnd.below));
  assert.ok(bnd.above > 0.012 && bnd.above < 0.0128, String(bnd.above));
});

test("one big buy on the thin chain: the keeper pulls it back inside the band, at a profit", () => {
  let a = { tokens: 50_000 / 0.0001, quote: 50_000, quoteUsd: 1, ...ARC };
  let b = A.seedAt(a, 10_000, 600, PCS);
  b = A.applyBuy(b, 2_000 / 600); // a $2k buy on BSC
  const before = A.gap(a, b);
  const x = A.bestArb(a, b, GAS_USD);
  assert.ok(x && x.buyOn === "a" && x.profitUsd > 0, "buy on Arc, sell on BSC, for a profit");
  [a, b] = A.applyArb(a, b, x);
  const after = A.gap(a, b);
  const bnd = A.band(a, b);
  console.log(`  $2k buy on a $10k BSC pool: gap ${pct(before)} -> ${pct(after)} after one keeper arb (spend $${x.spendUsd.toFixed(0)}, profit $${x.profitUsd.toFixed(2)})`);
  assert.ok(before > 0.3);
  assert.ok(after <= bnd.above + 1e-6 && after >= -bnd.below - 1e-6, "inside the band");
  assert.equal(A.bestArb(a, b, GAS_USD), null, "nothing left to take");
});

test("random flow: how close the two prices stay (deterministic table)", () => {
  const rows = [
    ["keeper after every trade", { arcDepth: 50_000, remoteDepth: 10_000, trades: 3000, meanUsd: 150, remoteShare: 0.3, keeperEvery: 1, seed: 7 }],
    ["keeper every 5th trade", { arcDepth: 50_000, remoteDepth: 10_000, trades: 3000, meanUsd: 150, remoteShare: 0.3, keeperEvery: 5, seed: 7 }],
    ["thin remote ($2k), every trade", { arcDepth: 50_000, remoteDepth: 2_000, trades: 3000, meanUsd: 150, remoteShare: 0.3, keeperEvery: 1, seed: 7 }],
    ["no keeper (pools drift)", { arcDepth: 50_000, remoteDepth: 10_000, trades: 3000, meanUsd: 150, remoteShare: 0.3, keeperEvery: 1e9, seed: 7 }],
  ];
  const out = rows.map(([name, cfg]) => [name, simulate(cfg)]);
  for (const [name, s] of out) console.log(`  ${name.padEnd(32)} mean ${pct(s.mean)}  p95 ${pct(s.p95)}  max ${pct(s.max)}  keeper +$${s.keeper.toFixed(2)} in ${s.arbs} arbs`);
  const [every, fifth, thin, none] = out.map((x) => x[1]);
  assert.ok(every.p95 < 0.02, "with the keeper on every trade, 95% of the time within 2%");
  assert.ok(every.mean < fifth.mean && fifth.mean < none.mean, "slower keeper = wider gaps; no keeper = drift");
  assert.ok(thin.max > every.max, "a thinner remote pool swings further between arbs");
  assert.ok(every.keeper > 0 && every.arbs > 0, "the keeper pays for itself from the gaps");
});
