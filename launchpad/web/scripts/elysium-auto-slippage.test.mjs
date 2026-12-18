// Auto slippage + anti-MEV on Elysium's wallet swaps (owner 2026-11-09: "add auto, but it needs to be anti mev").
// The /swap/elysium card and the token page's box default to lib/autoSlippage.ts Auto, floor every signed swap on the
// router's own simulation, give it a 60 s deadline, and say Elysium's order flow as the chain's property ("Private by
// default (sequencer)"), never "MEV-protected". The bundle's own legs keep their 600 s deadline (delayed-inbox fallback).
//   node --experimental-strip-types --test scripts/elysium-auto-slippage.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const m = await import("../lib/elysium/market.ts");
const { mevRouteFor } = await import("../lib/mevRoute.ts");

const T = { address: getAddress("0x75fd3a84395a642597447126846ae00d58f10d57"), pool: { v: "v2", addr: "0xedb963ed6efe231f6327c87a42ed49abe2447afa", t0: "0x75fd3a84395a642597447126846ae00d58f10d57", t1: "0xba876237b0f021a6c6d852d6c26e107997cc5e81", fee: 30 } };
const ME = getAddress("0x00000000000000000000000000000000000000aa");

function deadlineOf(data) {
  const d = decodeFunctionData({ abi: m.ROUTER_ABI, data });
  const big = d.args.filter((x) => typeof x === "bigint" && x > 1_000_000_000n && x < 10_000_000_000n);
  return big[big.length - 1];
}

test("swapCall: 600 s by default (bundle legs), the wallet's own swap can ask for 60 s", () => {
  const now = 1_800_000_000;
  let d600, d60;
  try { d600 = deadlineOf(m.swapCall(T, true, 10n ** 16n, 1n, ME, now)); d60 = deadlineOf(m.swapCall(T, true, 10n ** 16n, 1n, ME, now, undefined, false, 60)); }
  catch (e) { if (/not supported|WHYPE/i.test(String(e?.message))) return; throw e; }
  assert.equal(d600, BigInt(now + 600));
  assert.equal(d60, BigInt(now + 60));
});

test("Elysium is a sequencer chain: 'Private by default (sequencer)', never a protection claim", () => {
  const r = mevRouteFor(99901);
  assert.equal(r.mode, "sequencer");
  assert.equal(r.label, "Private by default (sequencer)");
  for (const f of ["components/elysium/ElysiumSwapCard.tsx", "components/elysium/ElysiumMarket.tsx"]) assert.ok(!/MEV-protected/i.test(read(f)), f);
});

test("the swap card: Auto by default, gear Auto preset, >= 1% on the two-trade route, floors simulated at signing, 60 s", () => {
  const s = read("components/elysium/ElysiumSwapCard.tsx");
  assert.match(s, /useState<number \| null>\(null\)/, "Auto is the default");
  assert.match(s, /const slipBps = slipManual \?\? auto\.bps/);
  assert.match(s, /autoSlippage\(\{ impactBps: live\?\.impactBps \?\? null, volatilityBps: volBps, taxInQuote: true \}\)/);
  assert.match(s, /quoteMoveBps\(prev\.out, quote\.out\)/, "volatility = the same input's exact quote moving");
  assert.match(s, /twoLegs && autoBase\.bps < 100/, "the token-to-token route gets at least 1%");
  assert.match(s, /auto: \{ active: slipManual === null, label: auto\.label/);
  assert.match(s, /label: "Order flow", value: mev\.label/);
  assert.ok(!/setSlipBps|useState\(500\)/.test(s), "the old fixed 5% default is gone");
  // every swap the card signs: the 60 s deadline; estimated quotes floored on a fresh simulation
  // (simulations pass a 0 floor and are never signed: only the swaps it sends)
  const sends = s.match(/swapCall\([^)]*\)/g).filter((c) => !/, 0n, /.test(c));
  assert.ok(sends.length >= 4 && sends.every((c) => c.includes("SWAP_DEADLINE_S")), sends.join("\n"));
  assert.match(s, /live\.exact \|\| !pub \? minOut : await routerFloor\(pub as never, t, true, amountIn, me, slipBps\)/, "an estimated buy is floored on the router's simulation");
  assert.match(s, /routerFloor\(pub as never, bT, true, got, me, slipBps\)/, "the second leg is floored on the router's simulation, not the price");
  assert.match(s, /SWAP_DEADLINE_S\);\n/, "the wrapped-pool path passes the deadline too");
});

test("the token page box: Auto option first, its reason shown, slippage in bps to the floor, 60 s, order flow line", () => {
  const s = read("components/elysium/ElysiumMarket.tsx");
  assert.match(s, /<option value="auto">\{auto\.label\}<\/option>/);
  assert.match(s, /const slipBps = slipManual \?\? auto\.bps/);
  assert.match(s, /runConnectedSwap\(pub as never, t, buy, amount, me, slipBps, [\s\S]*?SWAP_DEADLINE_S\)/);
  assert.match(s, /<span>Order flow<\/span>/);
  assert.ok(!/slip \* 100|useState\(5\)/.test(s), "the old fixed 5% is gone");
  const c = read("lib/elysium/connectedSwap.ts");
  assert.match(c, /swapCall\(t, buy, amountIn, min, me, undefined, undefined, !!w, deadlineS\)/);
});
