// LIVE, READ-ONLY CHECKS OF THE SUI LAUNCHPAD CLIENT AGAINST SUI TESTNET.
//
//   SUI_LAUNCHPAD_LIVE=1 node --experimental-strip-types --test scripts/sui-launchpad-live.test.mjs
//
// Skipped (visibly) unless SUI_LAUNCHPAD_LIVE=1, so `npm test` stays offline. When enabled it only
// READS and SIMULATES: markets, the ARCT market, on-chain quotes against the local replay, and dry
// runs of a buy, a sell, a token publish and a market creation (release 2) built exactly as the panels build
// them, for the e2e deployer account. Nothing is signed or submitted and no key is read.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64 } from "@mysten/sui/utils";
import * as nodeTemplate from "@mysten/move-bytecode-template";
import { CFG, COIN, CONSUMED_PENDING, MARKET, SENDER, lib as L, readFixture } from "./helpers/sui-launchpad-fixture.mjs";

const live = process.env.SUI_LAUNCHPAD_LIVE === "1" ? false : "set SUI_LAUNCHPAD_LIVE=1 to run the read-only testnet checks";
const report = (label, value) => console.log(`[live] ${label}: ${JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
const marketOf = (ctx) => ({ objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion });

/** Re-simulates the exact bytes a wallet would be asked to sign (with the budget the gas step chose). */
async function dryRun(bytes) {
  const r = await L.suiClient(CFG).core.simulateTransaction({ transaction: bytes, include: { effects: true, balanceChanges: true, objectTypes: true } });
  const t = r.Transaction ?? r.FailedTransaction;
  return { kind: r.$kind, status: t.effects.status, gasUsed: t.effects.gasUsed, balanceChanges: t.balanceChanges, effects: t.effects, objectTypes: t.objectTypes, digest: t.digest };
}

test("lists the launchpad's markets and reads the ARCT2 market", { skip: live }, async () => {
  L.clearSuiReadCache();
  const markets = await L.suiMarkets(CFG);
  assert.ok(markets.length >= 1);
  const arct = markets.find((m) => m.market === MARKET);
  assert.ok(arct, "the e2e market is listed");
  assert.equal(arct.coinType, COIN);
  assert.equal(arct.symbol, "ARCT2");
  assert.equal(arct.graduated, true);
  assert.equal(arct.fee_bps, "100", "the market's own fee");
  const one = await L.suiMarket(CFG, MARKET);
  assert.equal(one.market, MARKET);
  assert.equal(one.v_n, arct.v_n);
  const constants = await L.suiLaunchConstants(CFG);
  assert.equal(constants.totalSupply, L.SUI_TOTAL_SUPPLY, "launchpad::total_supply() is the supply the page shows");
  assert.equal(constants.decimals, 6);
  const lp = await L.suiLaunchpadState(CFG);
  report("markets", markets.map((m) => ({ market: m.market, symbol: m.symbol, graduated: m.graduated, index: m.index, trades: m.trades, fee_bps: m.fee_bps })));
  report("ARCT2 figures", L.suiMarketFigures(one, CFG));
  report("launchpad", { paused: lp.paused, pausedEpoch: lp.pausedEpoch, createFee: lp.createFee, feeBpsForNewMarkets: lp.feeBps, constants });
});

test("on-chain quotes equal the local replay at the same market version", { skip: live }, async () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    const ctx = await L.suiTradeContext(CFG, MARKET, COIN);
    const buys = [];
    for (const p of [1n, 1_000n, 10_000_000n, 123_456_789n, 5_000_000_000n]) buys.push(await L.quoteBuy(CFG, ctx, p));
    const sells = [];
    for (const a of [1_000n, 1_000_000_000n, 542_495_892_067_691n]) sells.push(await L.quoteSell(CFG, ctx, a));
    const after = await L.suiTradeContext(CFG, MARKET, COIN);
    if (after.market.version !== ctx.market.version) continue; // traded meanwhile: quote again
    for (const q of buys) assert.deepEqual(q, L.localQuoteBuy(ctx.market, ctx.market.feeBps, q.payment));
    for (const q of sells) assert.deepEqual(q, L.localQuoteSell(ctx.market, ctx.market.feeBps, q.amount));
    report("quote_buy 0.01 SUI", buys[2]);
    report("quote_sell 1,000 ARCT2", sells[1]);
    return;
  }
  assert.fail("the market kept changing");
});

test("a buy, as the panel builds it, dry-runs successfully for the deployer", { skip: live }, async () => {
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN);
  const q = await L.quoteBuy(CFG, ctx, 10_000_000n);
  const bounds = L.suiBuyBounds(q, 100);
  const tx = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market: marketOf(ctx), ...bounds, burnRemainder: q.graduates ? ctx.currency : null });
  const prepared = await L.prepareSuiTx(CFG, tx, { sender: SENDER, spend: bounds.payment });
  const run = await dryRun(prepared.bytes);
  assert.equal(run.kind, "Transaction");
  assert.equal(run.status.success, true);
  const got = run.balanceChanges.find((b) => b.coinType === COIN && b.address === SENDER);
  assert.ok(BigInt(got.amount) >= bounds.minTokensOut, "the simulated buy delivers at least the minimum");
  report("buy dry run", { status: run.status, gasUsed: run.gasUsed, budget: prepared.budget, tokens: got.amount, ...bounds });
});

test("a sell, as the panel builds it, dry-runs successfully for the deployer", { skip: live }, async () => {
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN);
  const q = await L.quoteSell(CFG, ctx, 1_000_000_000n);
  const tx = await L.buildSellTx(CFG, { coinType: COIN, sender: SENDER, market: marketOf(ctx), amount: 1_000_000_000n, minSuiOut: L.suiSellMin(q, 100) });
  const prepared = await L.prepareSuiTx(CFG, tx, { sender: SENDER, spend: 0n });
  const run = await dryRun(prepared.bytes);
  assert.equal(run.kind, "Transaction");
  assert.equal(run.status.success, true);
  const sold = run.balanceChanges.find((b) => b.coinType === COIN && b.address === SENDER);
  assert.equal(sold.amount, "-1000000000");
  report("sell dry run", { status: run.status, gasUsed: run.gasUsed, budget: prepared.budget, suiOut: q.suiOut });
});

test("publishing a patched coin dry-runs successfully and yields what transaction 2 needs", { skip: live }, async () => {
  const lp = await L.suiLaunchpadState(CFG);
  assert.equal(lp.paused, false, "step 1 is refused while paused; the live launchpad is open");
  const meta = { symbol: "SIMX", name: "Simulated Launch", description: "read-only simulation", iconUrl: "https://example.com/simx.png" };
  const { tx, token } = L.publishTokenTx(CFG, nodeTemplate, meta, SENDER);
  const prepared = await L.prepareSuiTx(CFG, tx, { sender: SENDER, spend: 0n });
  const run = await dryRun(prepared.bytes);
  assert.equal(run.kind, "Transaction");
  assert.equal(run.status.success, true);
  const published = L.parsePublishEffects(CFG, { digest: run.digest, effects: run.effects, objectTypes: run.objectTypes }, SENDER, token);
  assert.match(published.coinType, /::simx::SIMX$/);
  report("publish dry run", { status: run.status, gasUsed: run.gasUsed, budget: prepared.budget, simulated: published });
});

test("market creation: the builder reproduces the executed e2e creation PTB; its own dry run needs transaction 1 on chain", { skip: live }, async () => {
  // (1) Byte-identical to the creation PTB that EXECUTED on testnet (re-read from the chain now).
  const data = await L.suiGraphql(CFG, "query($d:String!){transaction(digest:$d){transactionBcs effects{status}}}", { d: readFixture("e2e-history.json").transactions.createPtb.digest });
  assert.equal(data.transaction.effects.status, "SUCCESS");
  const executed = Transaction.from(data.transaction.transactionBcs).getData();
  const [registry, receiving, launchpad, pending] = executed.inputs;
  const u64 = (i) => BigInt(bcs.u64().parse(fromBase64(executed.inputs[i].Pure.bytes)));
  const ours = L.buildCreateMarketTx(CFG, {
    coinType: COIN, sender: SENDER,
    launchpad: { objectId: launchpad.Object.SharedObject.objectId, initialSharedVersion: launchpad.Object.SharedObject.initialSharedVersion },
    pending: pending.Object.ImmOrOwnedObject,
    register: { registry: { objectId: registry.Object.SharedObject.objectId, initialSharedVersion: registry.Object.SharedObject.initialSharedVersion }, currency: receiving.Object.Receiving },
    maxCreateFee: u64(4), initialBuy: u64(5), minTokensOut: u64(6), maxSuiIn: u64(7),
  });
  const kind = async (d) => Buffer.from(await Transaction.from(JSON.stringify({ ...d, gasData: { budget: null, price: null, owner: null, payment: null }, expiration: null })).build({ onlyTransactionKind: true })).toString("base64");
  assert.equal(await kind(ours.getData()), await kind(executed));
  // (2) From the chain's current state the builder refuses to recreate an existing market.
  await assert.rejects(L.createMarketTx(CFG, { coinType: COIN, pendingLaunchId: CONSUMED_PENDING, sender: SENDER, initialBuy: 0n, maxCreateFee: 1_000_000n }), /already exists/);
  // (3) Built from a SIMULATED transaction 1, transaction 2 cannot dry-run: its coin package does not
  //     exist until transaction 1 really executes. That is the limit of what a read-only check proves.
  const lp = await L.suiLaunchpadState(CFG);
  const { tx: pub, token } = L.publishTokenTx(CFG, nodeTemplate, { symbol: "SIMX", name: "Simulated Launch", description: "", iconUrl: "https://example.com/simx.png" }, SENDER);
  const p1 = await L.prepareSuiTx(CFG, pub, { sender: SENDER, spend: 0n });
  const run1 = await dryRun(p1.bytes);
  const out = L.parsePublishEffects(CFG, { digest: run1.digest, effects: run1.effects, objectTypes: run1.objectTypes }, SENDER, token);
  const reg = await L.suiGraphql(CFG, `query{object(address:"${L.SUI_COIN_REGISTRY}"){owner{__typename ...on Shared{initialSharedVersion}}}}`, {});
  const opening = L.suiOpeningBuy(lp, 2_000_000n);
  const tx2 = L.buildCreateMarketTx(CFG, {
    coinType: out.coinType, sender: SENDER, launchpad: { objectId: lp.id, initialSharedVersion: lp.initialSharedVersion }, pending: out.pending,
    register: { registry: { objectId: L.SUI_COIN_REGISTRY, initialSharedVersion: String(reg.object.owner.initialSharedVersion) }, currency: out.registryCurrency },
    maxCreateFee: lp.createFee, initialBuy: opening.payment, minTokensOut: opening.tokensOut, maxSuiIn: L.quotedSpend(opening),
  });
  const refused = await L.prepareSuiTx(CFG, tx2, { sender: SENDER, spend: lp.createFee + opening.payment }).then(() => null, (e) => e.message);
  assert.match(refused ?? "", /Dependent package not found|not found|does not exist/i);
  report("create: kind equals executed e2e PTB", true);
  report("create from simulated tx1", { expectedRefusal: refused });
});
