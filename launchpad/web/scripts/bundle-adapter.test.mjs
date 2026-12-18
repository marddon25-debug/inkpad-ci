// BUNDLE CHAIN ADAPTER CONFORMANCE (lib/bundle/adapter.ts). Every chain registered in lib/bundle/specs/index.ts must pass
// this; a chain group adds its spec + a SAMPLES entry below (a real token/pool address of that chain and one of another
// chain's format) and its client adapter in lib/client/bundle/<chain>Adapter.ts (typechecked against BundleAdapter).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync, existsSync } from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
const A = await import("../lib/bundle/adapter.ts");
const { BUNDLE_SPECS } = await import("../lib/bundle/specs/index.ts");
const { referralSplit } = await import("../lib/bundleDesk.ts");

/** Per chain: addresses its spec MUST accept and ones it MUST refuse. */
const SAMPLES = {
  starknet: { yes: ["0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", "0x26a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb"], no: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  sui: { yes: ["0xb51e9104a3e113a9c07fc3f34209a9b93ef759e263d1d2a59c5db5a214b99714", "0x2::sui::SUI"], no: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs", "0x1234"] },
  aptos: { yes: ["0x3ef984832b1f47ba671d4efe9f80e74f43d368c46f934921e88dffc19525382f"], no: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "0x2::sui::SUI", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs", "0x1234"] },
  ton: { yes: ["kQDgXxERLQtlBENIerDx_e35xT8UAXDCadW3y21v-6jnjnQE", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs"], no: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "0x3ef984832b1f47ba671d4efe9f80e74f43d368c46f934921e88dffc19525382f", "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDX"] },
  "arc-mainnet": { yes: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "0x6a3bacaa6493734c1ac221ebf42cf530a96c1e02"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  // EVM chains (lib/bundle/specs/evm.ts, one client adapter: lib/client/bundle/evmAdapter.ts)
  robinhood: { yes: ["0xeCe5cA8bf9220718E5727754026757512212cb3c"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  "base-mainnet": { yes: ["0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  "bsc-mainnet": { yes: ["0x55d398326f99059fF775485246999027B3197955"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  "monad-mainnet": { yes: ["0x754704Bc059F8C67012fEd69BC8A327a5aafb603"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  "elysium-mainnet": { yes: ["0x9a9815af521149e8d982791703a31bca2f95f534"], no: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "0x2::sui::SUI", "0x1234"] },
  solana: { yes: ["GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", "So11111111111111111111111111111111111111112", "Gf7sXMoP8iRw4iiXmJ1nq4vxcRycbGXy5RL8a8LnTd3v"], no: ["0xeCe5cA8bf9220718E5727754026757512212cb3c", "0x2::sui::SUI", "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs", "0OIl0OIl0OIl0OIl0OIl0OIl0OIl0OIl"] },
};

test("every registered spec has samples and keeps the contract", () => {
  assert.ok(BUNDLE_SPECS.length >= 1);
  for (const s of BUNDLE_SPECS) {
    const sm = SAMPLES[s.chain];
    assert.ok(sm, `${s.chain}: add SAMPLES for it`);
    assert.ok(["evm", "svm", "sui", "aptos", "starknet", "ton"].includes(s.family), `${s.chain}: family`);
    assert.ok(s.label && typeof s.label === "string");
    const L = s.limits;
    assert.ok(Number.isInteger(L.maxWallets) && L.maxWallets >= 1 && L.maxWallets <= 300, `${s.chain}: maxWallets 1..300`);
    assert.ok(L.gasSymbol && L.quoteSymbol && Number.isInteger(L.quoteDecimals));
    assert.ok(Array.isArray(L.notes) && L.notes.every((n) => typeof n === "string" && n.length > 10), `${s.chain}: limits.notes are sentences`);
    for (const a of sm.yes) { assert.ok(s.detect(a), `${s.chain} should detect ${a}`); assert.equal(typeof s.normalize(a), "string"); }
    for (const a of sm.no) assert.ok(!s.detect(a), `${s.chain} must not claim ${a}`);
    assert.match(s.explorerTx("0xabc"), /^https:\/\/[^ ]+abc$/);
    assert.match(s.explorerAddress(sm.yes[0]), /^https:\/\//);
    assert.equal(A.specFor(s.chain), s, `${s.chain}: registered`);
  }
});

test("detectChains narrows a pasted address to the chains of its format", () => {
  assert.deepEqual(A.detectChains("0xeCe5cA8bf9220718E5727754026757512212cb3c").map((s) => s.family), A.detectChains("0xeCe5cA8bf9220718E5727754026757512212cb3c").map(() => "evm"));
  assert.equal(A.detectChains("not an address").length, 0);
  assert.ok(A.isSolanaAddress("GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe"));
  assert.ok(A.isMoveId("0x2::sui::SUI") && !A.isMoveId("0xeCe5cA8bf9220718E5727754026757512212cb3c"));
  assert.ok(A.isTonAddress("EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs"));
});

test("the shared fee rule every adapter uses: 20% referral out of (never on top of) the fee", () => {
  for (const fee of [1n, 3n, 29_999n, 10n ** 12n]) {
    const s = referralSplit(fee, true);
    assert.equal(s.platform + s.referral, fee);
    assert.equal(referralSplit(fee, false).referral, 0n);
  }
});

test("each registered chain has a client adapter file implementing BundleAdapter, separate tx per wallet", () => {
  const file = { "arc-mainnet": "arcAdapter.ts", sui: "suiAdapter.ts", aptos: "aptosAdapter.ts", ton: "tonAdapter.ts", starknet: "starknetAdapter.ts",
    robinhood: "evmAdapter.ts", "base-mainnet": "evmAdapter.ts", "bsc-mainnet": "evmAdapter.ts", "monad-mainnet": "evmAdapter.ts",
    "elysium-mainnet": "evmAdapter.ts" }; // Elysium = the shared EVM adapter with its router route (elysiumAdapter.ts)
  for (const s of BUNDLE_SPECS) {
    const f = new URL(`../lib/client/bundle/${file[s.chain] ?? `${s.chain}Adapter.ts`}`, import.meta.url);
    assert.ok(existsSync(f), `${s.chain}: lib/client/bundle/<chain>Adapter.ts`);
    const src = readFileSync(f, "utf8");
    assert.match(src, /: BundleAdapter( = \{| \{)/, `${s.chain}: typed as BundleAdapter`);
    assert.ok(!/oneTx: true/.test(src), `${s.chain}: never the batched one-transaction mode by default`);
  }
});

// ── Sui / Aptos / TON: the pure fee and per-wallet transaction planning their adapters sign ─────────────────────────
const SUI = await import("../lib/bundle/specs/sui.ts");
const APT = await import("../lib/bundle/specs/aptos.ts");
const TON = await import("../lib/bundle/specs/ton.ts");
const TREAS = "0x" + "aa".repeat(32), REF = "0x" + "bb".repeat(32), WAL = "0x" + "cc".repeat(32);

test("Move fee legs: 80/20 in one transaction, never to the owner or a bundle wallet", () => {
  const legs = SUI.moveFeeLegs(30_000n, TREAS, REF);
  assert.deepEqual(legs.map((l) => [l.to, l.amount, l.note]), [[TREAS, 24_000n, "platform fee"], [REF, 6_000n, "referral share"]]);
  assert.equal(SUI.moveFeeLegs(30_000n, TREAS, WAL, [WAL]).length, 1, "a bundle wallet as referrer is dropped");
  assert.equal(SUI.moveFeeLegs(30_000n, TREAS, WAL, [WAL])[0].amount, 30_000n, "its share stays with the platform");
  assert.equal(SUI.moveFeeLegs(30_000n, TREAS, "not-an-address").length, 1);
  assert.equal(SUI.moveFeeLegs(0n, TREAS, REF).length, 0);
  for (const fee of [1n, 7n, 123_457n]) assert.equal(SUI.moveFeeLegs(fee, TREAS, REF).reduce((a, l) => a + l.amount, 0n), fee);
});

test("buy fee comes out of the amount; sell fee on the quoted proceeds", () => {
  assert.deepEqual(SUI.buyLegSplit(1_000_000_000n, 300), { fee: 30_000_000n, trade: 970_000_000n });
  assert.deepEqual(SUI.buyLegSplit(0n, 300), { fee: 0n, trade: 0n });
  assert.equal(SUI.sellLegFee(2_000_000n, 600), 120_000n);
});

test("worst-order minimums: every leg priced as if all the others ran first", () => {
  // toy constant-product pool: x*y = k, quote = tokens out for `a` in
  const s0 = { x: 1_000_000n, y: 1_000_000n };
  const quote = (s, a) => s.y - (s.x * s.y) / (s.x + a);
  const apply = (s, a) => ({ x: s.x + a, y: s.y - quote(s, a) });
  const r = SUI.worstOrderMins(s0, [100_000n, 100_000n, 0n], 100, quote, apply);
  assert.ok(r.worst[0] < r.expected[0], "a leg landing last gets less");
  assert.equal(r.worst[0], quote(apply(s0, 100_000n), 100_000n));
  assert.equal(r.min[0], (r.worst[0] * 9_900n) / 10_000n);
  assert.equal(r.min[2], 0n);
});

test("Aptos: fee legs as ONE batch_transfer, trade then fee on consecutive sequence numbers", () => {
  const call = APT.aptosBatchTransferCall(APT.aptosFeeLegs(10_000n, TREAS, REF));
  assert.equal(call.function, "0x1::aptos_account::batch_transfer");
  assert.deepEqual(call.functionArguments, [[TREAS, REF], ["8000", "2000"]]);
  assert.equal(APT.aptosBatchTransferCall([]), null);
  assert.deepEqual(APT.aptosLegSequence(7n), { trade: 7n, fee: 8n });
  assert.equal(APT.aptosNormalize("0xA"), "0x" + "0".repeat(63) + "a");
});

test("TON: a wallet's buy and its fee transfers go out in ONE v5 external message", async () => {
  const curve = "kQDgXxERLQtlBENIerDx_e35xT8UAXDCadW3y21v-6jnjnQE";
  const treasury = "EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs";
  const ref = "0:" + "11".repeat(32);
  const { msgs, fee, tonIn } = TON.tonBuyMessages({ curve, amount: 1_000_000_000n, feeBps: 300, minTokensOut: 5n, deadline: 1, treasury, referrer: ref });
  assert.equal(fee, 30_000_000n);
  assert.equal(tonIn, 970_000_000n);
  assert.deepEqual(msgs.map((m) => m.note), ["buy", "platform fee", "referral share"]);
  assert.equal(msgs[0].value, tonIn + TON.TON_BUY_GAS);
  assert.equal(msgs[1].value + msgs[2].value, fee);
  const s = msgs[0].body.beginParse();
  assert.equal(s.loadUint(32), 0x554e0021);
  s.loadUint(64);
  assert.equal(s.loadCoins(), tonIn);
  const sell = TON.tonSellMessages({ jettonWallet: treasury, curve, owner: ref, amount: 10n, minTonOut: 1n, quotedOut: 1_000_000n, feeBps: 300, deadline: 1, treasury });
  assert.equal(sell.fee, 30_000n);
  assert.equal(sell.msgs[0].value, TON.TON_SELL_VALUE);
  assert.equal(TON.tonFeeMessages(100n, treasury, treasury).length, 1, "the treasury is never its own referrer");
  assert.equal(TON.tonNormalize(treasury), TON.tonNormalize("0:" + Buffer.from(Buffer.from(treasury.replace(/-/g, "+").replace(/_/g, "/"), "base64").subarray(2, 34)).toString("hex")));
});
