// Auto slippage + anti-MEV routing (owner 2026-11-09: "add auto, but it needs to be anti mev, sandwiches and
// frontrunning bots"): lib/autoSlippage.ts and lib/mevRoute.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { autoSlippage, quoteMoveBps, AUTO_CEILING_BPS, AUTO_MIN_BPS, SWAP_DEADLINE_S } from "../lib/autoSlippage.ts";
import { mevRouteFor, protectedRpcParams } from "../lib/mevRoute.ts";

test("an untaxed token on a deep, steady pool stays under 1%", () => {
  const a = autoSlippage({ impactBps: 15, volatilityBps: 5, taxBps: 0 });
  assert.ok(a.bps < 100, `got ${a.bps}`);
  assert.ok(a.bps >= AUTO_MIN_BPS);
  assert.equal(a.label, `Auto ${(a.bps / 100).toFixed(2).replace(/\.?0+$/, "")}%`);
  assert.equal(a.capped, false);
});

test("a trade with no impact or history sits on the floor, never below it", () => {
  assert.equal(autoSlippage({ impactBps: 0, volatilityBps: 0 }).bps, AUTO_MIN_BPS);
});

test("a taxed token's tax is included when the quote doesn't net it, not twice when it does", () => {
  const base = autoSlippage({ impactBps: 20, volatilityBps: 0 }).bps;
  assert.equal(autoSlippage({ impactBps: 20, volatilityBps: 0, taxBps: 500 }).bps, base + 500);
  assert.equal(autoSlippage({ impactBps: 20, volatilityBps: 0, taxBps: 500, taxInQuote: true }).bps, base);
  assert.match(autoSlippage({ impactBps: 20, taxBps: 500 }).reason, /5\.00% token tax/);
});

test("the ceiling holds for a wild market, and the reason says it was capped", () => {
  const a = autoSlippage({ impactBps: 4_000, volatilityBps: 900 });
  assert.equal(a.bps, AUTO_CEILING_BPS);
  assert.equal(a.capped, true);
  assert.match(a.reason, /^Capped at 3%/);
  // a known tax rides on top of the capped market part, but is itself bounded
  assert.equal(autoSlippage({ impactBps: 4_000, volatilityBps: 900, taxBps: 99_999 }).bps, AUTO_CEILING_BPS + 2_500);
});

test("unknown impact is said, not hidden", () => {
  assert.match(autoSlippage({ impactBps: null }).reason, /price impact unknown/);
});

test("quote movement between re-quotes, in bps", () => {
  assert.equal(quoteMoveBps(10_000n, 9_950n), 50);
  assert.equal(quoteMoveBps(10_000n, 10_050n), 50);
  assert.equal(quoteMoveBps(null, 5n), 0);
  assert.equal(SWAP_DEADLINE_S, 60);
});

test("MEV routing per chain: sequencers are private by default, public mempools say what's true", () => {
  for (const id of [5042, 4663, 8453, 42161, 10, 99901]) {
    const r = mevRouteFor(id);
    assert.equal(r.mode, "sequencer", String(id));
    assert.equal(r.label, "Private by default (sequencer)");
    assert.equal(r.protectedRpc, undefined);
  }
  const eth = mevRouteFor(1);
  assert.equal(eth.mode, "public-protectable");
  assert.equal(eth.protectedRpc?.url, "https://rpc.flashbots.net/fast");
  assert.equal(mevRouteFor(56).protectedRpc?.url, "https://rpc-bsc.48.club");
  for (const id of [137, 43114, 143, 999999]) {
    const r = mevRouteFor(id);
    assert.equal(r.mode, "public", String(id));
    assert.equal(r.protectedRpc, undefined);
  }
  // nothing ever claims protection it can't see
  for (const id of [1, 56, 137, 5042, 8453]) assert.doesNotMatch(mevRouteFor(id).label, /MEV-protected/);
});

test("the wallet_addEthereumChain params point at the protected endpoint, only where one exists", () => {
  const p = protectedRpcParams(1, { name: "Ethereum", nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 } });
  assert.deepEqual(p?.rpcUrls, ["https://rpc.flashbots.net/fast"]);
  assert.equal(p?.chainId, "0x1");
  assert.equal(protectedRpcParams(5042, { name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 } }), null);
});
