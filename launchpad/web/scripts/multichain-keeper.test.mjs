// The price-alignment keeper's decisions (lib/multichain/keeper.ts): sizing from inventory and caps, floors, stop
// conditions, P&L, rebalancing. The chain side is proven on forks (multichain-keeper-fork.mjs) and testnets
// (multichain-keeper-testnet.mjs).
//   node --experimental-strip-types --test scripts/multichain-keeper.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

const A = await import("../lib/multichain/arb.ts");
const K = await import("../lib/multichain/keeper.ts");

const ARC = { buyFee: 0.01, sellFee: 0.01 };
const PCS = { buyFee: 0.0025, sellFee: 0.0025 };
const arc = (usd) => ({ tokens: usd / 0.0001, quote: usd, quoteUsd: 1, ...ARC });
const caps = (o = {}) => ({ ...K.DEFAULT_CAPS, ...o });

test("spend cap: the dear chain's tokens bound the buy (x*y=k inverted with the fee)", () => {
  const cheap = arc(10_000);
  const usd = K.spendCapUsd({ cheap, cheapQuoteInv: 1e9, dearTokenInv: 1_000_000, caps: caps({ inventoryUse: 1, maxTradeUsd: 1e9, maxDailyUsd: 1e12 }), spentTodayUsd: 0 });
  // spending exactly the cap buys exactly the dear chain's tokens
  assert.ok(Math.abs(A.buyOut(cheap, usd) - 1_000_000) < 1e-3, String(A.buyOut(cheap, usd)));
});

test("spend cap: quote inventory, per-trade cap, today's cap, the usable share", () => {
  const cheap = arc(10_000);
  const base = { cheap, cheapQuoteInv: 100, dearTokenInv: 1e12, spentTodayUsd: 0 };
  assert.equal(K.spendCapUsd({ ...base, caps: caps({ inventoryUse: 0.8 }) }), 80);
  assert.equal(K.spendCapUsd({ ...base, cheapQuoteInv: 1e6, caps: caps({ maxTradeUsd: 250 }) }), 250);
  assert.equal(K.spendCapUsd({ ...base, cheapQuoteInv: 1e6, spentTodayUsd: 4_900, caps: caps({ maxDailyUsd: 5_000 }) }), 100);
  assert.equal(K.spendCapUsd({ ...base, cheapQuoteInv: 1e6, spentTodayUsd: 6_000, caps: caps() }), 0, "over the daily cap: nothing");
  assert.equal(K.spendCapUsd({ ...base, dearTokenInv: 0, caps: caps() }), 0, "no tokens to sell on the dear chain: nothing");
});

test("a capped arb still closes as much of the gap as it may, and never exceeds the cap", () => {
  const a = arc(50_000);
  let b = A.seedAt(a, 10_000, 600, PCS);
  b = A.applyBuy(b, 2_000 / 600);
  const free = A.bestArb(a, b, 0.12);
  const capped = A.bestArb(a, b, 0.12, 250);
  assert.ok(free.spendUsd > 250 && capped.spendUsd <= 250 + 1e-9 && capped.profitUsd > 0);
});

test("floors: bps under the exact quote, rounded down, clamped", () => {
  assert.equal(K.floorOf(1_000_000n, 50), 995_000n);
  assert.equal(K.floorOf(999n, 50), 994n);
  assert.equal(K.floorOf(0n, 50), 0n);
  assert.equal(K.floorOf(100n, 20_000), 0n);
  assert.equal(K.floorOf(100n, -5), 100n);
});

test("pair problems: empty pools, thin pools and impossible gaps are never traded", () => {
  const home = arc(10_000);
  assert.match(K.pairProblem({ home, remote: { ...home, tokens: 0 }, caps: caps() }), /no price/);
  assert.match(K.pairProblem({ home, remote: A.seedAt(home, 20, 600, PCS), caps: caps() }), /under \$50/);
  const rug = { ...A.seedAt(home, 1_000, 600, PCS) };
  rug.quote *= 3; // remote 3x the home price
  assert.match(K.pairProblem({ home, remote: rug, caps: caps() }), /sanity bound/);
  assert.equal(K.pairProblem({ home, remote: A.seedAt(home, 1_000, 600, PCS), caps: caps() }), null);
});

test("stop: kill switch first, then the daily loss limit, then failures in a row; a good arb resets failures", () => {
  const t0 = Date.parse("2026-10-29T10:00:00Z");
  let h = { consecutiveFailures: 0, day: K.freshDay(t0) };
  const guard = { maxDailyLossUsd: 10, maxConsecutiveFailures: 3 };
  assert.equal(K.stopReason({ killed: true, health: h, guard }), "kill switch on");
  assert.equal(K.stopReason({ killed: false, health: h, guard }), null);
  h = K.bookArb(h, { token: "0xA", spendUsd: 100, pnlUsd: -4, failedLegs: 1 }, t0);
  h = K.bookArb(h, { token: "0xa", spendUsd: 50, pnlUsd: -7, failedLegs: 1 }, t0);
  assert.equal(h.day.spentUsd["0xa"], 150, "per token, case-insensitive");
  assert.match(K.stopReason({ killed: false, health: h, guard }), /daily loss \$11\.00/);
  const next = K.bookArb(h, { token: "0xa", spendUsd: 10, pnlUsd: 1, failedLegs: 0 }, t0 + 86_400_000);
  assert.equal(next.day.lossUsd, 0, "rolls over at UTC midnight");
  assert.equal(next.consecutiveFailures, 0);
  let f = { consecutiveFailures: 0, day: K.freshDay(t0) };
  for (let i = 0; i < 3; i++) f = K.bookArb(f, { token: "0xa", spendUsd: 0, pnlUsd: 0, failedLegs: 1 }, t0);
  assert.match(K.stopReason({ killed: false, health: f, guard }), /3 failed legs/);
});

test("P&L: quote out minus quote in, the token imbalance valued at the price, minus gas; a failed leg books nothing", () => {
  const fill = {
    buy: { ok: true, quoteIn: 100, tokensOut: 1_000_000, quoteUsd: 1, gasUsd: 0.01 },
    sell: { ok: true, tokensIn: 1_000_000, quoteOut: 0.18, quoteUsd: 600, gasUsd: 0.1 },
    priceUsd: 0.0001,
  };
  const p = K.arbPnl(fill);
  assert.ok(Math.abs(p.pnlUsd - (108 - 100 - 0.11)) < 1e-9);
  assert.equal(p.tokenDelta, 0);
  const half = K.arbPnl({ ...fill, sell: { ...fill.sell, ok: false } });
  // bought 1M tokens worth $100 at $0.0001: only gas is lost, the tokens are inventory
  assert.ok(Math.abs(half.pnlUsd - -0.11) < 1e-9, String(half.pnlUsd));
  assert.equal(half.tokenDelta, 1_000_000);
});

test("rebalance: refill a dry chain from the largest surplus, alert when nobody has any, skip moves in flight", () => {
  const target = { 5042: { tokens: 1000, quoteUsd: 500 }, 56: { tokens: 1000, quoteUsd: 500 }, 8453: { tokens: 1000, quoteUsd: 500 } };
  const inv = [
    { chainId: 5042, tokens: 2500, quote: 600, quoteUsd: 1 },
    { chainId: 56, tokens: 100, quote: 1, quoteUsd: 600 },
    { chainId: 8453, tokens: 1200, quote: 0.05, quoteUsd: 3000 },
  ];
  const plan = K.planRebalance(inv, target);
  assert.deepEqual(plan.find((a) => a.kind === "moveTokens"), { kind: "moveTokens", from: 5042, to: 56, tokens: 900 });
  assert.deepEqual(plan.filter((a) => a.kind === "lowQuote").map((a) => a.chainId), [8453], "$150 on Base is under 35% of $500; BSC's $600 is fine");
  assert.equal(K.planRebalance(inv, target, 0.35, new Set([56])).some((a) => a.kind === "moveTokens"), false, "a move in flight waits");
  const dry = K.planRebalance([{ chainId: 56, tokens: 0, quote: 1, quoteUsd: 600 }, { chainId: 5042, tokens: 900, quote: 600, quoteUsd: 1 }], target);
  assert.deepEqual(dry.find((a) => a.kind === "lowTokens"), { kind: "lowTokens", chainId: 56, have: 0, want: 1000 });
});

test("the keeper loop on simulated flow, with inventory and caps: the band holds and the books balance", () => {
  // the arb.ts simulation, but every arb is capped by inventory the keeper really holds, and inventory moves
  let a = arc(50_000), b = A.seedAt(a, 10_000, 600, PCS);
  let seed = 7;
  const r = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const inv = { a: { tokens: 5_000 / 0.0001, quote: 5_000 }, b: { tokens: 5_000 / 0.0001, quote: 5_000 / 600 } };
  const start = 5_000 + 5_000 + 5_000 + 5_000;
  let pnl = 0;
  const gaps = [];
  for (let i = 0; i < 3000; i++) {
    const usd = -Math.log(1 - r()) * 150;
    const onRemote = r() < 0.3, buy = r() < 0.5;
    if (onRemote) b = buy ? A.applyBuy(b, usd / b.quoteUsd) : A.applySell(b, usd / A.priceUsd(b));
    else a = buy ? A.applyBuy(a, usd / a.quoteUsd) : A.applySell(a, usd / A.priceUsd(a));
    const cheapIsA = A.priceUsd(a) < A.priceUsd(b);
    const cheap = cheapIsA ? a : b, dearInv = cheapIsA ? inv.b : inv.a, cheapInv = cheapIsA ? inv.a : inv.b;
    const cap = K.spendCapUsd({ cheap, cheapQuoteInv: cheapInv.quote, dearTokenInv: dearInv.tokens, caps: caps({ maxDailyUsd: 1e12 }), spentTodayUsd: 0 });
    const x = A.bestArb(a, b, 0.12, cap);
    if (x) {
      const q = x.spendUsd / cheap.quoteUsd;
      const dear = cheapIsA ? b : a;
      const out = A.sellOut(dear, x.tokens);
      cheapInv.quote -= q; cheapInv.tokens += x.tokens; dearInv.tokens -= x.tokens; dearInv.quote += out;
      [a, b] = A.applyArb(a, b, x);
      pnl += x.profitUsd;
      assert.ok(dearInv.tokens >= -1e-6 && cheapInv.quote >= -1e-9, "never sells or spends what it does not hold");
    }
    // the route refills tokens when one side drops under 35% of its start (inventory moves, value does not)
    for (const [x1, x2] of [[inv.a, inv.b], [inv.b, inv.a]]) if (x1.tokens < 0.35 * 5e7 && x2.tokens > 5e7) { const m = x2.tokens - 5e7; x2.tokens -= m; x1.tokens += m; }
    gaps.push(Math.abs(A.gap(a, b)));
  }
  gaps.sort((x, y) => x - y);
  const mean = gaps.reduce((s, g) => s + g, 0) / gaps.length, p95 = gaps[Math.floor(gaps.length * 0.95)];
  const end = inv.a.quote + inv.b.quote * 600 + (inv.a.tokens + inv.b.tokens) * A.priceUsd(a);
  console.log(`  inventory-capped keeper: mean ${(mean * 100).toFixed(2)}% p95 ${(p95 * 100).toFixed(2)}%, arb P&L $${pnl.toFixed(2)}, book $${start} -> $${end.toFixed(2)} (token price moved)`);
  assert.ok(p95 < 0.025, `p95 ${p95}`);
  assert.ok(pnl > 0);
});

test("inventory targets follow the thinnest pool, in each chain's own tokens and USD", () => {
  const home = { tokens: 1e10, quote: 1e6, quoteUsd: 1, ...ARC }; // deep (a v4 pool's virtual reserves)
  const remote = A.seedAt(home, 2_000, 600, PCS);
  const t = K.inventoryTargets({ 5042: home, 56: remote }, 0.5);
  assert.equal(t[5042].quoteUsd, 1_000);
  assert.equal(t[56].quoteUsd, 1_000);
  assert.ok(Math.abs(t[5042].tokens - 1_000 / 0.0001) < 1e-3 && Math.abs(t[56].tokens - 1_000 / 0.0001) < 1e-3);
});

test("the gap sanity bound is symmetric (review F8) and empty pools never zero the targets (F7)", () => {
  const home = arc(10_000);
  const above = { ...A.seedAt(home, 1_000, 600, PCS) }; above.quote *= 1.65;
  const below = { ...A.seedAt(home, 1_000, 600, PCS) }; below.quote /= 2.4;
  assert.match(K.pairProblem({ home, remote: above, caps: caps() }), /sanity bound/);
  assert.match(K.pairProblem({ home, remote: below, caps: caps() }), /sanity bound/);
  const t = K.inventoryTargets({ 5042: home, 56: { ...home, tokens: 0, quote: 0 } }, 0.5);
  assert.deepEqual(Object.keys(t), ["5042"]);
  assert.ok(t[5042].quoteUsd > 0);
});

test("floors from the margin: the worst fill both legs accept still breaks even (review IO F2)", () => {
  for (const [profit, proceeds] of [[0.05, 250.15], [3, 260], [40, 1_000]]) {
    const spend = proceeds - profit - 0.1, tokens = 1_000_000, price = spend / tokens;
    const bps = K.safeSlippageBps({ profitUsd: profit, proceedsUsd: proceeds, tokensValueUsd: tokens * price, capBps: 50 });
    const worst = K.arbPnl({
      buy: { ok: true, quoteIn: spend, tokensOut: tokens * (1 - bps / 1e4), quoteUsd: 1, gasUsd: 0.05 },
      sell: { ok: true, tokensIn: tokens, quoteOut: proceeds * (1 - bps / 1e4), quoteUsd: 1, gasUsd: 0.05 },
      priceUsd: price,
    }).pnlUsd;
    assert.ok(worst >= -1e-9, `profit ${profit}: ${bps} bps -> worst $${worst}`);
    assert.ok(bps <= 50);
  }
  assert.equal(K.safeSlippageBps({ profitUsd: 0, proceedsUsd: 100, tokensValueUsd: 100, capBps: 50 }), 0);
});

test("routesOf reads the creator's route however many junk routes come first (review IO F3)", async () => {
  const IO = await import("../lib/multichain/keeperIo.ts");
  const { pad, toHex } = await import("viem");
  const creator = "0x00000000000000000000000000000000000000cc";
  const salts = Array.from({ length: 40 }, (_, i) => pad(toHex(i + 1), { size: 32 }));
  const read = [];
  const pub = {
    readContract: async ({ functionName, args }) => {
      if (functionName === "routesOf") return salts;
      if (functionName === "deployerOf") return args[0] === salts[39] ? creator : "0x00000000000000000000000000000000000000dd";
      if (functionName === "deployedAt") { read.push(args[0]); return 0n; }
      throw new Error(functionName);
    },
  };
  await IO.routesOf({ chain: { chainId: 5042 }, pub, account: creator }, "0x00000000000000000000000000000000000000aa", "0x00000000000000000000000000000000000000bb", creator);
  assert.ok(read.includes(salts[39]), "the creator's 40th route is read");
  assert.ok(read.length <= 12, "junk is bounded");
});
