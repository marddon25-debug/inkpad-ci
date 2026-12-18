// The unified bridge's engine picker: the SAME rules the card routes by. Offline - pure data.
// lib/bridge/route.ts imports lib/relayBuy.ts (extensionless ./appFee) and @/ specifiers, so the
// shared TS-ESM resolver hook loads it.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const {
  pickRoute, findBridgeToken, toRouteSide, BRIDGE_TOKENS, BRIDGE_CHAINS, ARC_ID, RELAY_SOLANA,
  isCctpLane, isRelayOrigin, isArcId, engineHint, whyLabel,
} = await import("../lib/bridge/route.ts");

// Coverage-first: a LI.FI-only pair is OFFERED whenever LI.FI can fill it, whether or not a fee
// integrator is configured. The fee (when collected) rides LI.FI's integrator share; a route is
// never hidden for lack of it. These tests run with the integrator unset to prove that.
delete process.env.LIFI_FEE_INTEGRATOR;

const tok = (chainId, symbol) => {
  const t = findBridgeToken(chainId, symbol);
  assert.ok(t, `catalog is missing ${symbol} on chain ${chainId}`);
  return toRouteSide(t);
};
const route = (from, to) => pickRoute(from, to).engine;

// ── CCTP: native USDC between an EVM CCTP lane and Arc, both directions ──
test("USDC Base <-> Arc routes through Circle (CCTP), both directions", () => {
  assert.equal(route(tok(8453, "USDC"), tok(ARC_ID, "USDC")), "cctp");
  assert.equal(route(tok(ARC_ID, "USDC"), tok(8453, "USDC")), "cctp");
});

test("USDC Ethereum/Arbitrum/OP <-> Arc all route CCTP", () => {
  for (const id of [1, 42161, 10, 137, 59144]) {
    assert.equal(route(tok(id, "USDC"), tok(ARC_ID, "USDC")), "cctp", `chain ${id} -> Arc`);
    assert.equal(route(tok(ARC_ID, "USDC"), tok(id, "USDC")), "cctp", `Arc -> chain ${id}`);
  }
});

test("a CCTP-only chain (Sei) is selectable as USDC and routes CCTP", () => {
  assert.ok(findBridgeToken(1329, "USDC"), "Sei USDC should be in the catalog");
  assert.equal(route(tok(1329, "USDC"), tok(ARC_ID, "USDC")), "cctp");
});

// ── Relay: Arc on one side, the other a verified Relay origin ──
test("Solana USDC <-> Arc routes through Relay, both directions", () => {
  assert.equal(route(tok(RELAY_SOLANA, "USDC"), tok(ARC_ID, "USDC")), "relay");
  assert.equal(route(tok(ARC_ID, "USDC"), tok(RELAY_SOLANA, "USDC")), "relay");
});

test("Solana SOL -> Arc routes Relay (non-USDC, non-EVM)", () => {
  assert.equal(route(tok(RELAY_SOLANA, "SOL"), tok(ARC_ID, "USDC")), "relay");
});

test("native ETH on Base/Arbitrum <-> Arc routes Relay (not USDC, so not CCTP)", () => {
  assert.equal(route(tok(8453, "ETH"), tok(ARC_ID, "USDC")), "relay");
  assert.equal(route(tok(ARC_ID, "USDC"), tok(42161, "ETH")), "relay");
});

test("BNB <-> Arc routes Relay (BNB Chain is not a CCTP Arc lane here)", () => {
  // BNB native is a verified Relay origin; CCTP must not claim it.
  assert.equal(route(tok(56, "BNB"), tok(ARC_ID, "USDC")), "relay");
});

// ── LI.FI: the breadth engine, OFFERED whenever it can fill a pair ──
test("a LI.FI-only pair (non-Arc EVM<->EVM) is OFFERED even with no fee integrator set", () => {
  delete process.env.LIFI_FEE_INTEGRATOR;
  const r = pickRoute(tok(8453, "USDC"), tok(42161, "USDC"));
  assert.equal(r.engine, "lifi", "coverage first - the route is offered, fee or no fee");
  assert.equal(r.why, "only");
});

test("the same LI.FI-only pair still routes LI.FI when a fee integrator IS configured", () => {
  process.env.LIFI_FEE_INTEGRATOR = "pad";
  const r = pickRoute(tok(8453, "USDC"), tok(42161, "USDC"));
  assert.equal(r.engine, "lifi");
  assert.equal(r.why, "only");
  delete process.env.LIFI_FEE_INTEGRATOR;
});

test("an obscure EVM token <-> Arc (not curated by Relay/CCTP) is OFFERED via LI.FI", () => {
  // A token that is not a CCTP USDC lane and not a curated Relay origin -> LI.FI territory, and
  // Arc is an EVM chain this app can sign from, so the pair is carried.
  delete process.env.LIFI_FEE_INTEGRATOR;
  const obscure = { chainId: 8453, symbol: "DEGEN", vm: "evm", isArc: false };
  assert.equal(pickRoute(obscure, tok(ARC_ID, "USDC")).engine, "lifi");
  assert.equal(pickRoute(tok(ARC_ID, "USDC"), obscure).engine, "lifi", "both directions");
});

test("no LI.FI-only pair reports the retired no-fee-route reason", () => {
  const r = pickRoute(tok(8453, "USDC"), tok(42161, "USDC"));
  assert.notEqual(r.reason, "no-fee-route");
});

test("cross-asset ETH -> USDC on Arc falls to Relay when the pair is a Relay origin", () => {
  // Base ETH is a Relay origin and Arc is one side -> Relay carries the swap+bridge.
  assert.equal(route(tok(8453, "ETH"), tok(ARC_ID, "USDC")), "relay");
});

// ── no route ──
test("same chain + same token -> no route", () => {
  assert.equal(pickRoute(tok(8453, "USDC"), tok(8453, "USDC")).engine, null);
  assert.equal(pickRoute(tok(8453, "USDC"), tok(8453, "USDC")).reason, "same");
});

test("Solana <-> a non-Arc chain routes via Relay (cross-VM, both curated) - the global bridge", () => {
  // Solana -> Base and Base -> Solana both carried by Relay now (one deposit, EVM or SVM source).
  assert.equal(pickRoute(tok(RELAY_SOLANA, "USDC"), tok(8453, "USDC")).engine, "relay");
  assert.equal(pickRoute(tok(8453, "USDC"), tok(RELAY_SOLANA, "USDC")).engine, "relay");
  // EVM<->EVM is unchanged (still LI.FI), and an unsupported pair is still refused.
  assert.equal(pickRoute(tok(8453, "USDC"), tok(42161, "USDC")).engine, "lifi");
});

// ── catalog sanity ──
test("the catalog puts Arc first and includes Arc USDC + Solana", () => {
  assert.ok(isArcId(ARC_ID));
  assert.equal(BRIDGE_CHAINS[0].chainId, ARC_ID);
  assert.ok(findBridgeToken(ARC_ID, "USDC"));
  assert.ok(findBridgeToken(RELAY_SOLANA, "USDC"));
  assert.ok(BRIDGE_TOKENS.length > 20);
});

test("capability predicates line up with the lists", () => {
  assert.ok(isCctpLane(8453));            // Base is a CCTP Arc lane
  assert.ok(!isCctpLane(RELAY_SOLANA));   // Solana is not
  assert.ok(isRelayOrigin(RELAY_SOLANA, "USDC"));
  assert.ok(isRelayOrigin(8453, "ETH"));
  assert.equal(engineHint("cctp"), "via Circle");
  assert.equal(engineHint("relay"), "via Relay");
  assert.equal(engineHint("lifi"), "via LI.FI");
});

test("the fastest+cheapest selection labels each chosen route honestly", () => {
  // USDC EVM<->Arc: both CCTP and Relay can carry it; CCTP is picked because it is cheapest.
  const cctp = pickRoute(tok(8453, "USDC"), tok(ARC_ID, "USDC"));
  assert.equal(cctp.engine, "cctp");
  assert.equal(cctp.why, "cheapest");
  // Non-USDC / Solana <-> Arc: CCTP can't, Relay is the fast path.
  assert.equal(pickRoute(tok(RELAY_SOLANA, "SOL"), tok(ARC_ID, "USDC")).why, "fastest");
  assert.equal(pickRoute(tok(8453, "ETH"), tok(ARC_ID, "USDC")).why, "fastest");
  assert.equal(whyLabel("cheapest"), "cheapest route");
  assert.equal(whyLabel("fastest"), "fastest route");
  assert.equal(whyLabel("only"), "only route");
});

// ── LI.FI's view of Arc USDC, logos, and the picker's chain list (2026-10-28 bridge fix) ──
const { lifiSide, ARC_USDC_ERC20, bridgeTokenLogo, bridgeChainLogo, PICKER_CHAINS } = await import("../lib/bridge/route.ts");

test("Arc USDC goes to LI.FI as its 6-dp ERC-20, everything else unchanged", () => {
  const arc = findBridgeToken(ARC_ID, "USDC");
  assert.equal(arc.decimals, 18); // the catalog (Relay) carries the 18-dp native gas coin
  const l = lifiSide(arc);
  assert.equal(l.currency, ARC_USDC_ERC20);
  assert.equal(l.decimals, 6); // LI.FI quotes and answers Arc USDC in 6 dp
  const base = findBridgeToken(8453, "USDC");
  assert.deepEqual(lifiSide(base), base);
  const bnb = findBridgeToken(56, "BNB");
  assert.deepEqual(lifiSide(bnb), bnb);
});

test("every curated token and every picker chain has a logo URL", () => {
  for (const t of BRIDGE_TOKENS) assert.ok(bridgeTokenLogo(t), `no logo for ${t.symbol} on ${t.chainName}`);
  // Arc and Elysium draw their own marks (UnifiedBridge ChainGlyph): no provider logo exists for Elysium.
  for (const c of PICKER_CHAINS) if (!c.isArc && c.chainId !== 99901) assert.ok(c.logoURI, `no logo for chain ${c.name}`);
  assert.ok(bridgeChainLogo(RELAY_SOLANA), "Solana's logo is keyed under Relay's id too");
  // A long-tail token with no logo anywhere stays undefined (the avatar draws a lettered disc).
  assert.equal(bridgeTokenLogo({ chainId: 8453, symbol: "ZZZ", currency: "0x1111111111111111111111111111111111111111" }), undefined);
});

test("the picker never offers a chain LI.FI has retired", () => {
  const ids = new Set(PICKER_CHAINS.map((c) => c.chainId));
  for (const id of [204, 232, 288, 1284, 60808, 81457]) assert.ok(!ids.has(id), `retired chain ${id} still offered`);
  assert.ok(ids.has(ARC_ID) && ids.has(56) && ids.has(RELAY_SOLANA));
  assert.equal(PICKER_CHAINS[0].chainId, ARC_ID);
});

test("an EVM chain Relay doesn't list reaches Solana through LI.FI; the reverse stays unrouted", () => {
  const seiUsdc = { chainId: 1329, symbol: "USDC", vm: "evm", isArc: false }; // not on Relay
  assert.equal(route(seiUsdc, tok(RELAY_SOLANA, "USDC")), "lifi");
  assert.equal(route(tok(RELAY_SOLANA, "USDC"), seiUsdc), null); // would need a Solana signature via LI.FI
  // Curated on both sides still prefers Relay.
  assert.equal(route(tok(8453, "USDC"), tok(RELAY_SOLANA, "USDC")), "relay");
});

test("Solana reaches the chains Relay was verified on 2026-10-28 (Scroll, Ronin, Cronos…)", () => {
  for (const [id, sym] of [[534352, "ETH"], [2020, "USDC"], [25, "USDC"], [1868, "USDC.e"], [1088, "WETH"]]) {
    assert.equal(route(tok(RELAY_SOLANA, "USDC"), tok(id, sym)), "relay", `Solana -> ${id} ${sym}`);
    assert.equal(route(tok(id, sym), tok(RELAY_SOLANA, "USDC")), "relay", `${id} ${sym} -> Solana`);
  }
  // Cronos USDC <-> Arc USDC stays on Circle (cheapest), though Relay now lists it too.
  assert.equal(route(tok(25, "USDC"), tok(ARC_ID, "USDC")), "cctp");
});
