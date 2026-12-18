// Solana bundle math (lib/bundle/solanaPlan.ts) and the shape of what the adapter sends (lib/client/bundle/solanaAdapter.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/bundle/solanaPlan.ts");
const { bundleFeeBps } = await import("../lib/arcWalletBundle.ts");
const { quoteBuy, quoteSell } = await import("../lib/copytrade/sizing.ts");
const T = await import("../lib/copytrade/pumpTx.ts");
const kit = await import("@solana/kit");

// A fresh pump.fun curve: 30 SOL / 1.073B tokens virtual.
const CURVE = { quote: 30_000_000_000n, base: 1_073_000_000_000_000n };

test("bundle fee: a flat 3%, 20% of it to the referrer, out of (never on top of) the fee", () => {
  assert.equal(bundleFeeBps(10), 300);
  assert.equal(bundleFeeBps(11), 300);
  const b = P.buyFee(1_000_000_000n, 300, true);
  assert.equal(b.fee, 30_000_000n);
  assert.equal(b.net, 970_000_000n);
  assert.equal(b.referral, 6_000_000n);
  assert.equal(b.platform + b.referral, b.fee);
  assert.equal(P.buyFee(1_000_000_000n, 300, false).referral, 0n);
  const s = P.sellFee(500_000_000n, 300, true);
  assert.equal(s.fee, 15_000_000n);
  assert.equal(s.referral, 3_000_000n);
});

test("every buy leg's minimum holds even when it lands LAST (the other legs priced in first)", () => {
  const amounts = Array.from({ length: 20 }, (_, i) => 100_000_000n + BigInt(i) * 7_000_000n);
  const plans = P.planPoolLegs({ side: "buy", amounts, reserves: CURVE, feeBps: 600, hasReferrer: false, slipBps: 0 });
  // Worst order for leg i: all others first, then i. Simulate it exactly with the venue's own math.
  for (let i = 0; i < amounts.length; i++) {
    let r = { ...CURVE };
    for (const j of [...amounts.keys()].filter((j) => j !== i).concat(i)) {
      const net = plans[j].amountIn, out = quoteBuy(r, net, P.PUMP_TRADE_FEE_BPS);
      if (j === i) assert.ok(out >= plans[i].minOut, `leg ${i}: ${out} < min ${plans[i].minOut}`);
      r = { quote: r.quote + (net * 10_000n) / BigInt(10_000 + P.PUMP_TRADE_FEE_BPS), base: r.base - out };
    }
    assert.equal(plans[i].amountIn + plans[i].fee, amounts[i]);
  }
  // and the minimum is not absurdly loose: the first-to-land quote beats it by less than the other legs' impact
  const alone = quoteBuy(CURVE, plans[0].amountIn, P.PUMP_TRADE_FEE_BPS);
  assert.ok(plans[0].minOut < alone && plans[0].minOut > alone / 2n);
});

test("every sell leg's minimum holds even when it lands last; the fee comes off the minimum", () => {
  const r0 = { quote: 80_000_000_000n, base: 500_000_000_000_000n };
  const amounts = [10_000_000_000_000n, 3_000_000_000_000n, 0n, 7_500_000_000_000n];
  const plans = P.planPoolLegs({ side: "sell", amounts, reserves: r0, feeBps: 300, hasReferrer: true });
  assert.equal(plans[2].amountIn, 0n);
  for (const i of [0, 1, 3]) {
    const others = amounts.reduce((a, b, j) => (j === i ? a : a + b), 0n);
    const gross = (r0.quote * others) / (r0.base + others);
    const out = quoteSell({ quote: r0.quote - gross, base: r0.base + others }, amounts[i], P.PUMP_TRADE_FEE_BPS);
    assert.ok(out >= plans[i].minOut);
    assert.equal(plans[i].fee, (plans[i].minOut * 300n) / 10_000n);
    assert.equal(plans[i].referral, (plans[i].fee * 20n) / 100n);
  }
});

test("funding: one transfer in, 0.5% fee on what's credited, hub gas for its payout transactions", () => {
  const amounts = Array.from({ length: 45 }, () => 100_000_000n);
  const f = P.planSolanaFund(amounts, true);
  const credited = amounts.reduce((a, b) => a + b + P.SOL_GAS_EACH, 0n);
  assert.equal(f.fee, (credited * 50n) / 10_000n);
  assert.equal(f.platform + f.referral, f.fee);
  assert.equal(f.txs, Math.ceil((44 + 2) / P.HUB_TRANSFERS_PER_TX));
  assert.equal(f.total, credited + f.fee + f.hubGas);
  assert.equal(P.planSolanaFund([0n, 0n], false).fee, 0n);
});

test("sweep leaves the wallet at exactly zero (dust below rent would be refused)", () => {
  assert.equal(P.sweepLamports({ lamports: 10_000_000n, rentBack: 2_039_280n, destAtaRent: 0n, priority: P.SOL_LEG_PRIORITY }), 10_000_000n + 2_039_280n - 5_000n - P.SOL_LEG_PRIORITY);
  assert.equal(P.sweepLamports({ lamports: 4_000n, rentBack: 0n, destAtaRent: 0n }), 0n);
  // the adapter's sweep budget: 50k units at the price it sets costs exactly SOL_LEG_PRIORITY
  const price = (P.SOL_LEG_PRIORITY * 1_000_000n) / 50_000n;
  assert.equal((price * 50_000n) / 1_000_000n, P.SOL_LEG_PRIORITY);
  assert.equal((price * 50_000n) % 1_000_000n, 0n);
});

test("a signed curve buy with fee + referral + tip fits one transaction for a brand-new wallet", async () => {
  const kp = await kit.generateKeyPair();
  const user = await kit.getAddressFromPublicKey(kp.publicKey);
  const mint = "9vMJfxuKxXBoEa7rM12mYLMwTacLMLDJqHozw96WQL8i";
  const leg = { user, venue: { kind: "curve", mint, tokenProgram: T.TOKEN_PROGRAM }, side: "buy", amountIn: 97_000_000n, minOut: 1n, initVolume: true, buyback: T.CURVE_BUYBACK_WALLETS[0] };
  const tx = await T.buildCopyTx({ leg, blockhash: { blockhash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG", lastValidBlockHeight: 1n }, computeUnits: T.unitsFor(leg), priorityLamports: P.SOL_LEG_PRIORITY,
    tip: { to: T.SENDER_TIP_ACCOUNTS[0], lamports: P.SOL_LEG_TIP }, appFee: { to: "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", lamports: 2_400_000n }, refFee: { to: "B5TrL7PsRUwCTL5bVcueieht5QchTw4TWLQDKqEaxEzi", lamports: 600_000n } });
  const signed = await kit.signTransaction([kp], tx);
  const bytes = kit.getTransactionEncoder().encode(signed);
  assert.ok(bytes.length <= 1232, `${bytes.length} bytes`);
});

test("the adapter keeps the shared rules: own tx per wallet, fee + referral in the same tx, never a batched mode", () => {
  const src = readFileSync(new URL("../lib/client/bundle/solanaAdapter.ts", import.meta.url), "utf8");
  assert.match(src, /export const solanaAdapter: BundleAdapter = \{/);
  assert.ok(!/oneTx/.test(src));
  assert.match(src, /signTransaction\(\[await signer\(l\.wallet\)\]/); // each leg signed by its own wallet only
  assert.match(src, /refFee: ref && pl\.referral > 0n/);
  assert.match(src, /wallets\.includes\(referrer\)/); // a bundle wallet is never the referrer
});
