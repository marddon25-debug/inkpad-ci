// Elysium (99901) on the unified bridge: its canonical Orbit bridge carries HyperEVM <-> Elysium (exits wait the rollup's
// challenge period - stated before signing); any other chain goes through HyperEVM on an ordinary engine. Since
// 2026-11-09 Relay serves Elysium's HYPE (live quotes: ~2 s, ~1% fee), so HYPE OUT of Elysium is INSTANT by default
// (owner: "sends hype directly and instantly from elysium to hyperevm and other chains"), Elysium's bridge one tap away.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const E = await import("../lib/bridge/elysium.ts");
const R = await import("../lib/bridge/route.ts");
const side = (c, s) => R.toRouteSide(R.findBridgeToken(c, s));
const route = (a, b) => R.pickRoute(side(...a), side(...b));

test("Elysium is in the picker with HYPE (native) and Elysium's bridged USDC", () => {
  const c = R.PICKER_CHAINS.find((x) => x.chainId === 99901);
  assert.ok(c, "Elysium offered");
  // (lower-case since Elysium USDC became a Relay origin on 2026-11-11, like every Relay-origin token)
  assert.deepEqual(c.tokens.map((t) => [t.symbol, t.currency.toLowerCase()]), [["HYPE", E.NATIVE], ["USDC", "0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65"]]);
});

test("HyperEVM <-> Elysium is the canonical leg alone; other chains are two steps through HyperEVM", () => {
  assert.deepEqual(E.elysiumPlan({ chainId: 999, symbol: "HYPE" }, { chainId: 99901, symbol: "HYPE" }), { leg: { dir: "in", symbol: "HYPE" }, hop: { chainId: 999, symbol: "HYPE" }, twoStep: false });
  assert.deepEqual(E.elysiumPlan({ chainId: 99901, symbol: "USDC" }, { chainId: 5042, symbol: "USDC" }), { leg: { dir: "out", symbol: "USDC" }, hop: { chainId: 999, symbol: "USDC" }, twoStep: true });
  assert.equal(E.elysiumPlan({ chainId: 99901, symbol: "HYPE" }, { chainId: 999, symbol: "USDC" }), null, "no swap on HyperEVM");
  assert.equal(E.elysiumPlan({ chainId: 8453, symbol: "USDC" }, { chainId: 1, symbol: "USDC" }), null);
  for (const [a, b] of [[[999, "HYPE"], [99901, "HYPE"]], [[99901, "USDC"], [999, "USDC"]], [[5042, "USDC"], [99901, "USDC"]], [[8453, "ETH"], [99901, "HYPE"]], [[792703809, "USDC"], [99901, "USDC"]], [[99901, "HYPE"], [5042, "USDC"]]]) {
    assert.equal(route(a, b).engine, "elysium", `${a} -> ${b}`);
  }
  assert.equal(route([99901, "HYPE"], [999, "USDC"]).engine, null);
});

test("the exit wait is read from the rollup at runtime: no constant anywhere, \"-\" while unread, shown before signing", () => {
  assert.equal(E.EXIT_DELAY_S, undefined, "no fixed delay");
  assert.equal(E.exitDelayLabel, undefined);
  assert.equal(E.NET.confirmPeriodBlocks, null, "the live chain's period is not recorded in config");
  // unread -> "-", never a guess
  assert.equal(E.exitDelayText(null), "-");
  assert.equal(E.exitDelayText(undefined), "-");
  assert.equal(E.exitDelayText({ etaS: 0, floorS: 0, periodBlocks: 0, readAt: 0 }), "-");
  // read: today's 86,400-block period, and the 483,840-block one it replaced
  const d = (etaS, floorS = etaS) => ({ etaS, floorS, periodBlocks: 86_400, readAt: 1_000_000 });
  assert.equal(E.exitDelayText(d(88_000), 1_000_000), "24 hours");
  assert.equal(E.exitDelayText(d(3_000), 1_000_000), "1 hour");
  assert.equal(E.exitDelayText(d(483_840), 1_000_000), "5.6 days");
  // a line of older assertions shortens as time passes, down to the steady wait and no further
  assert.equal(E.exitEtaS(d(400_000, 88_000), 1_000_000 + 100_000), 300_000);
  assert.equal(E.exitEtaS(d(400_000, 88_000), 1_000_000 + 390_000), 88_000);
  assert.equal(E.exitDelayText(d(400_000, 88_000), 1_000_000 + 390_000), "24 hours");
  const ui = readFileSync(new URL("../components/bridge/ElysiumBridge.tsx", import.meta.url), "utf8");
  assert.match(ui, /const exitWait = exitDelayText\(exitDelay\);/);
  assert.match(ui, /Leaving Elysium through its own bridge takes about \{exitWait\}/);
  assert.match(ui, /Start withdrawal \(~\$\{exitWait\}\)/);
  assert.match(ui, /Claim on HyperEVM/);
  // no page still states the old fixed number
  for (const f of ["components/bridge/ElysiumBridge.tsx", "components/bridge/FastExitOrders.tsx", "components/UnifiedBridge.tsx", "components/cctpx/ElysiumChainRow.tsx", "components/mirrors/MoveToElysium.tsx", "components/mirror/MirrorHoldings.tsx", "app/(site)/owner/elysium/page.tsx", "lib/multichain/elysium.ts", "lib/bridge/elysium.ts"]) {
    assert.doesNotMatch(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"), /5\.6[ -]days?|483_840/, `${f}: the old fixed wait is gone`);
  }
});

test("when an exit becomes claimable: after everything already in line, each assertion waiting its PARENT's period", () => {
  const head = 1_000_000, gap = 2_500;
  // steady state: nothing older matters -> next assertion + the period
  assert.equal(E.exitClaimBlock(head, [{ createdAt: head - 80_000, waitBlocks: 86_400 }], 86_400, gap), head + gap + 86_400);
  // the period was just CUT (483,840 -> 86,400): assertions made under the old one are still in line and rule the wait
  const line = [{ createdAt: head - 40_000, waitBlocks: 483_840 }, { createdAt: head - 2_000, waitBlocks: 483_840 }, { createdAt: head - 500, waitBlocks: 86_400 }];
  assert.equal(E.exitClaimBlock(head, line, 86_400, gap), head - 2_000 + 483_840, "the last old-period assertion clears first");
  // the period was just RAISED: the exit's own wait is the longer one
  assert.equal(E.exitClaimBlock(head, [{ createdAt: head - 1_000, waitBlocks: 86_400 }], 1_000_000, gap), head + gap + 1_000_000);
  assert.equal(E.exitClaimBlock(head, [], 86_400, gap), head + gap + 86_400, "an empty line");
});

test("instant exit (2026-11-09): Elysium HYPE is a Relay origin, signed after adding/switching the network, and the default way out", () => {
  const relayBuy = readFileSync(new URL("../lib/relayBuy.ts", import.meta.url), "utf8");
  assert.match(relayBuy, /evmNative\(99901, "Elysium", "HYPE"\)/, "Relay origin + destination");
  const relay = readFileSync(new URL("../lib/client/relay.ts", import.meta.url), "utf8");
  assert.match(relay, /if \(s\.chainId === ELYSIUM_CHAIN\) \{[^}]*await ensureElysiumNetwork\(\)/, "a wallet without Elysium gets it added before signing");
  const ub = readFileSync(new URL("../components/UnifiedBridge.tsx", import.meta.url), "utf8");
  assert.match(ub, /const \[elyFast, setElyFast\] = useState\(true\)/, "instant is the default");
  assert.match(ub, /<RelayBridge key="ely-relay" embedded fromOrigin=\{elyOrigin!\} toOrigin=\{direct\} \/>/, "straight to the chosen token when Relay delivers it");
  assert.match(ub, /<RelayBridge key="ely-relay-hop" embedded fromOrigin=\{elyOrigin!\} toOrigin=\{hopOrigin!\} \/>/, "else HyperEVM first, then the ordinary leg");
  assert.match(ub, /Elysium bridge/, "the native exit stays one tap away");
  const eb = readFileSync(new URL("../components/bridge/ElysiumBridge.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(eb, /No faster bridge serves Elysium yet/);
  const block = ub.slice(ub.indexOf("const fastOut"), ub.indexOf("const native = <ElysiumBridge"));
  assert.ok(block.length > 200, "the instant block is found");
  assert.doesNotMatch(block, /[\u2013\u2014]/, "UnifiedBridge: no em/en dashes in the new copy");
  assert.doesNotMatch(eb.slice(eb.indexOf("challenge period. After that")), /For seconds instead[^"]*[\u2013\u2014]/, "ElysiumBridge: no em/en dashes in the new copy");
});

test("the Elysium site opens on Elysium HYPE -> HyperEVM HYPE (Instant); a link's ?from= / ?to= wins (owner 2026-11-09)", () => {
  const ub = readFileSync(new URL("../components/UnifiedBridge.tsx", import.meta.url), "utf8");
  assert.match(ub, /const f = pf \?\? \(ely \? findBridgeToken\(ELYSIUM_ID, "HYPE"\) : undefined\);/);
  assert.match(ub, /const t = pt \?\? \(ely \? findBridgeToken\(HYPEREVM_ID, "HYPE"\) : undefined\);/);
  assert.match(ub, /q\.get\("from"\)/); assert.match(ub, /q\.get\("to"\)/);
  assert.ok(ub.includes("match(/^(\\d+):(.+)$/)"), "<chainId>:<symbol or address>");
  // both tokens exist in the picker
  assert.ok(R.findBridgeToken(99901, "HYPE") && R.findBridgeToken(999, "HYPE"));
});
