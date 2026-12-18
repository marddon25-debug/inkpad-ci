// THE TRANSACTIONS THE SUI PANELS ASK A WALLET TO SIGN (release 2).
//
// Structure (commands, arguments, type arguments, the transfer of EVERY returned coin, the
// burn_remainder on a graduating buy, registration only when needed, the market as the only shared
// object of a trade) is checked on the builders' output; the gas step is replayed against real
// testnet dry runs (recorded), and the creation PTB is compared with the transaction the e2e run
// EXECUTED on testnet (9r2SB…, recorded): given the same inputs, the builder produces that
// transaction's exact inputs and commands. Offline; nothing signs.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64, normalizeSuiAddress, toBase64 } from "@mysten/sui/utils";
import * as nodeTemplate from "@mysten/move-bytecode-template";
import { ARCT2, CFG, COIN, CONSUMED_PENDING, LAUNCHPAD_ISV, MARKET, MARKET_ISV, SENDER, lib as L, readFixture, replayFetch, withAddressBalances } from "./helpers/sui-launchpad-fixture.mjs";

const quotes = readFixture("quotes.json");
const history = readFixture("e2e-history.json");
const PKG = CFG.packageId;
const MK = { objectId: MARKET, initialSharedVersion: MARKET_ISV };
const CUR = { objectId: ARCT2.currency, initialSharedVersion: MARKET_ISV };
const u64At = (data, arg) => BigInt(bcs.u64().parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const addrAt = (data, arg) => normalizeSuiAddress(bcs.Address.parse(fromBase64(data.inputs[arg.Input].Pure.bytes)));
const shared = (data, arg) => data.inputs[arg.Input].Object.SharedObject;
const kinds = (data) => data.commands.map((c) => (c.MoveCall ? `${c.MoveCall.module}::${c.MoveCall.function}` : c.$kind));
const noLaunchpad = (data) => !data.inputs.some((i) => i.Object?.SharedObject && normalizeSuiAddress(i.Object.SharedObject.objectId) === CFG.launchpadObject);

test("buy: split the payment from gas, buy on the market alone, send BOTH returned coins to the buyer", () => {
  const data = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market: MK, payment: 10_000_000n, minTokensOut: 127_708_767_936_023n, maxSuiIn: 10_000_000n }).getData();
  assert.deepEqual(kinds(data), ["SplitCoins", "launchpad::buy", "TransferObjects"]);
  const [split, buy, transfer] = data.commands;
  assert.equal(split.SplitCoins.coin.$kind, "GasCoin");
  assert.equal(u64At(data, split.SplitCoins.amounts[0]), 10_000_000n);
  assert.equal(buy.MoveCall.package, PKG);
  assert.deepEqual(buy.MoveCall.typeArguments, [COIN]);
  const [market, pay, min, max] = buy.MoveCall.arguments;
  assert.equal(buy.MoveCall.arguments.length, 4, "buy(market, payment, min_tokens_out, max_sui_in)");
  assert.deepEqual(shared(data, market), { objectId: MK.objectId, initialSharedVersion: MK.initialSharedVersion, mutable: true }, "&mut Market");
  assert.deepEqual(pay, { $kind: "NestedResult", NestedResult: [0, 0] });
  assert.equal(u64At(data, min), 127_708_767_936_023n);
  assert.equal(u64At(data, max), 10_000_000n);
  assert.ok(noLaunchpad(data), "trades never touch the shared Launchpad");
  // Both results of `buy` (tokens AND the SUI refund) go to the sender; nothing is dropped.
  assert.deepEqual(transfer.TransferObjects.objects, [{ $kind: "NestedResult", NestedResult: [1, 0] }, { $kind: "NestedResult", NestedResult: [1, 1] }]);
  assert.equal(addrAt(data, transfer.TransferObjects.address), SENDER);
  assert.equal(data.sender, SENDER);
});

test("a graduating buy carries the quoted spend + slippage as max_sui_in and burns the remainder in the same PTB", () => {
  const q = { payment: 100_000_000n, tokensOut: 593_174_654_956_086n, suiIn: 52_090_700n, fee: 525_908n, refund: 47_383_392n, graduates: true };
  const bounds = L.suiBuyBounds(q, 100);
  const data = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market: MK, ...bounds, burnRemainder: CUR }).getData();
  assert.deepEqual(kinds(data), ["SplitCoins", "launchpad::buy", "TransferObjects", "launchpad::burn_remainder"]);
  assert.equal(u64At(data, data.commands[1].MoveCall.arguments[3]), bounds.maxSuiIn);
  assert.ok(bounds.maxSuiIn < q.payment, "a budget past the sell-out is never what may be spent");
  const burn = data.commands[3].MoveCall;
  assert.deepEqual(burn.typeArguments, [COIN]);
  assert.equal(burn.arguments[0].Input, data.commands[1].MoveCall.arguments[0].Input, "the same &mut Market input");
  assert.deepEqual(shared(data, burn.arguments[1]), { ...CUR, mutable: true }, "&mut Currency<T>");
});

test("buy amounts are exact u64s; a zero minimum, a zero or excessive spend limit, or a bad sender never builds", () => {
  const base = { coinType: COIN, sender: SENDER, market: MK, payment: 1n, minTokensOut: 1n, maxSuiIn: 1n };
  assert.doesNotThrow(() => L.buildBuyTx(CFG, base));
  const max = L.buildBuyTx(CFG, { ...base, payment: (1n << 64n) - 1n, maxSuiIn: (1n << 64n) - 1n }).getData();
  assert.equal(u64At(max, max.commands[0].SplitCoins.amounts[0]), (1n << 64n) - 1n, "u64::MAX survives exactly");
  for (const bad of [{ minTokensOut: 0n }, { payment: 0n }, { payment: 1n << 64n }, { minTokensOut: -1n }, { payment: 5 }, { maxSuiIn: 0n }, { maxSuiIn: 2n }, { sender: "0xz" }]) {
    assert.throws(() => L.buildBuyTx(CFG, { ...base, ...bad }), undefined, JSON.stringify(bad, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
  }
});

const coin = (id, balance, version = "7") => ({ objectId: `0x${id.repeat(64).slice(0, 64)}`, version, digest: "4tEiAGSJneGwAddAvQLg3M4WkMq8PY7RibhYu6cEj8Yj", balance });

test("sell: merge only the coins needed (largest first), split the exact amount, send the SUI to the seller", () => {
  const coins = [coin("1", 5n), coin("2", 50n), coin("3", 0n), coin("4", 30n), coin("5", 20n)];
  const data = L.buildSellTxFromCoins(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 70n, minSuiOut: 3n }, coins).getData();
  assert.deepEqual(kinds(data), ["MergeCoins", "SplitCoins", "launchpad::sell", "TransferObjects"]);
  const owned = (arg) => data.inputs[arg.Input].Object.ImmOrOwnedObject.objectId;
  const merge = data.commands[0].MergeCoins;
  assert.equal(owned(merge.destination), coins[1].objectId, "the largest coin receives the merge");
  assert.deepEqual(merge.sources.map(owned), [coins[3].objectId], "50 + 30 covers 70; the 20, 5 and the empty coin stay untouched");
  const split = data.commands[1].SplitCoins;
  assert.equal(owned(split.coin), coins[1].objectId);
  assert.equal(u64At(data, split.amounts[0]), 70n);
  const sell = data.commands[2].MoveCall;
  assert.equal(sell.arguments.length, 3, "sell(market, tokens, min_sui_out)");
  assert.deepEqual(sell.typeArguments, [COIN]);
  assert.deepEqual(shared(data, sell.arguments[0]), { ...MK, mutable: true });
  assert.deepEqual(sell.arguments[1], { $kind: "NestedResult", NestedResult: [1, 0] });
  assert.equal(u64At(data, sell.arguments[2]), 3n);
  assert.ok(noLaunchpad(data));
  assert.deepEqual(data.commands[3].TransferObjects.objects, [{ $kind: "NestedResult", NestedResult: [2, 0] }], "the SUI proceeds go to the seller");
  assert.equal(addrAt(data, data.commands[3].TransferObjects.address), SENDER);
});

test("selling exactly what the chosen coins hold sells the merged coin itself (no empty coin left behind)", () => {
  const coins = [coin("1", 40n), coin("2", 30n)];
  const data = L.buildSellTxFromCoins(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 70n, minSuiOut: 1n }, coins).getData();
  assert.deepEqual(kinds(data), ["MergeCoins", "launchpad::sell", "TransferObjects"]);
  assert.equal(data.commands[1].MoveCall.arguments[1].Input, data.commands[0].MergeCoins.destination.Input);
  const single = L.buildSellTxFromCoins(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 40n, minSuiOut: 1n }, [coin("1", 40n)]).getData();
  assert.deepEqual(kinds(single), ["launchpad::sell", "TransferObjects"]);
  assert.throws(() => L.buildSellTxFromCoins(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 71n, minSuiOut: 1n }, coins), /less of this token/);
  assert.throws(() => L.buildSellTxFromCoins(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 1n, minSuiOut: 0n }, coins), /minimum SUI out/);
});

test("the seller's coins are read page by page until the last page", async () => {
  const log = [];
  const tx = await L.buildSellTx(CFG, { coinType: COIN, sender: SENDER, market: MK, amount: 1_000_000_000n, minSuiOut: 52n }, replayFetch(undefined, { log }));
  assert.ok(log.some((b) => b.includes("getCoins")));
  assert.deepEqual(kinds(tx.getData()), ["SplitCoins", "launchpad::sell", "TransferObjects"]);
  const pages = pagedCoins([[coin("a", 10n)], [coin("b", 15n)]]);
  const coins = await L.listCoinObjects(CFG, SENDER, COIN, pages);
  assert.deepEqual(coins.map((c) => c.balance), [10n, 15n]);
  await assert.rejects(L.listCoinObjects(CFG, SENDER, COIN, pagedCoins([[coin("a", 1n)], [coin("b", 1n)], [coin("c", 1n)]], { stuck: true })), /did not advance/);
  await assert.rejects(L.listCoinObjects(CFG, SENDER, COIN, pagedCoins([[{ ...coin("a", 1n), type: "0x2::coin::Coin<0x2::sui::SUI>" }]])), /inconsistent coin objects/, "a coin of another type is an inconsistent answer");
});

test("a party-owned coin (which anyone can send to any address) is skipped, never an error", async () => {
  const party = { ...coin("d", 3_000_000n), ownerNode: { __typename: "ConsensusAddressOwner", address: { address: SENDER }, startVersion: 5 } };
  const foreign = { ...coin("f", 7n), owner: `0x${"9".repeat(64)}` };
  const coins = await L.listCoinObjects(CFG, SENDER, COIN, pagedCoins([[coin("a", 10n), party, foreign, coin("b", 15n)]]));
  assert.deepEqual(coins.map((c) => c.balance), [10n, 15n], "only coins the address owns outright are spendable here");
  const balances = await L.suiBalances(CFG, SENDER, COIN, pagedCoins([[coin("a", 10n), party]]));
  assert.deepEqual(balances, { sui: 10n, token: 10n }, "the party-owned 3,000,000 is not counted as spendable");
});

test("a seller whose coin objects fall short sells from coins + address balance (coinWithBalance); short of both, refused", async () => {
  const p = { coinType: COIN, sender: SENDER, market: MK, amount: 100n, minSuiOut: 1n };
  const fromCoins = await L.buildSellTx(CFG, p, pagedCoins([[coin("a", 60n), coin("b", 40n)]]));
  assert.deepEqual(kinds(fromCoins.getData()), ["MergeCoins", "launchpad::sell", "TransferObjects"], "coin objects that hold the amount: the coin path, unchanged");
  const drawn = (await L.buildSellTx(CFG, p, pagedCoins([[coin("a", 30n)]], { addressBalances: { [COIN]: 70n } }))).getData();
  assert.deepEqual(kinds(drawn), ["$Intent", "launchpad::sell", "TransferObjects"]);
  assert.equal(drawn.commands[0].$Intent.name, "CoinWithBalance");
  assert.equal(BigInt(drawn.commands[0].$Intent.data.balance), 100n, "exactly the amount sold");
  assert.deepEqual(drawn.commands[1].MoveCall.arguments[1], { $kind: "Result", Result: 0 }, "the drawn coin is what is sold");
  assert.equal(u64At(drawn, drawn.commands[1].MoveCall.arguments[2]), 1n);
  assert.equal(addrAt(drawn, drawn.commands[2].TransferObjects.address), SENDER);
  await assert.rejects(L.buildSellTx(CFG, p, pagedCoins([[coin("a", 30n)]], { addressBalances: { [COIN]: 69n } })), /less of this token/);
  const fee = L.buildSellTxFromBalance({ ...CFG, appFeeEntry: true }, { ...p, appFeeBps: 100 }).getData();
  assert.deepEqual(kinds(fee), ["$Intent", "launchpad::sell_with_app_fee", "TransferObjects"]);
  assert.throws(() => L.buildSellTxFromBalance(CFG, { ...p, appFeeBps: 100 }), /cannot take the app fee/);
  assert.throws(() => L.buildSellTxFromBalance(CFG, { ...p, minSuiOut: 0n }), /minimum SUI out/);
});

test("coin reading stops once the coins found cover the need, so dust cannot force a full scan", async () => {
  let calls = 0;
  const pages = pagedCoins([[coin("a", 60n)], [coin("b", 1n)], [coin("c", 1n)]]);
  const counted = async (u, i) => { calls++; return pages(u, i); };
  const coins = await L.listCoinObjects(CFG, SENDER, COIN, counted, { enough: 50n });
  assert.equal(calls, 1);
  assert.deepEqual(coins.map((c) => c.balance), [60n]);
});

test("waiting for transaction 1's gas coin survives a failed listing and waits for the new version", async () => {
  const gasId = coin("e", 0n).objectId;
  const executed = { digest: "D", epoch: null, eventTypes: [], objectTypes: {}, effects: { changedObjects: [], gasObject: { objectId: gasId, outputVersion: "9" } } };
  let calls = 0;
  const flaky = async (_u, init) => {
    calls++;
    if (calls === 1) throw new TypeError("fetch failed");
    const version = calls === 2 ? "7" : "9"; // stale once, then caught up
    return pagedCoins([[{ ...coin("e", 5n, version) }]])(_u, init);
  };
  const t0 = Date.now();
  await L.waitForGasCoin(CFG, SENDER, executed, flaky, 10_000);
  assert.equal(calls, 3, "retried after the failure and after the stale version");
  assert.ok(Date.now() - t0 >= 1900, "it waited between attempts");
});

/** A GraphQL answer to the SDK's getCoins query, one page per call. */
function pagedCoins(pages, { stuck = false, addressBalances = {} } = {}) {
  let i = 0;
  return withAddressBalances(async (_url, init) => {
    const body = JSON.parse(init.body);
    if (!body.query.includes("getCoins")) throw new Error("unexpected query");
    const page = pages[Math.min(i, pages.length - 1)];
    const last = i >= pages.length - 1;
    i++;
    return new Response(JSON.stringify({ data: { address: { objects: {
      pageInfo: { hasNextPage: !last, endCursor: stuck ? "same" : `c${i}` },
      nodes: page.map((c) => ({ address: c.objectId, version: Number(c.version), digest: c.digest,
        owner: c.ownerNode ?? { __typename: "AddressOwner", address: { address: c.owner ?? SENDER } },
        contents: { type: { repr: c.type ?? (body.variables.type ?? `0x2::coin::Coin<${COIN}>`) }, json: { balance: String(c.balance) } } })),
    } } } }), { headers: { "content-type": "application/json" } });
  }, addressBalances);
}

test("publish: the patched module with the template's dependencies, then make_immutable on its UpgradeCap", () => {
  const meta = { ...L.TEMPLATE_DEFAULTS, symbol: "PEPE", name: "Pepe", description: "" };
  const { tx, token } = L.publishTokenTx(CFG, nodeTemplate, meta, SENDER);
  const data = tx.getData();
  assert.deepEqual(kinds(data), ["Publish", "package::make_immutable"]);
  assert.equal(data.commands[0].Publish.modules[0], toBase64(token.bytes));
  assert.deepEqual(data.commands[0].Publish.dependencies, [...L.SUI_COIN_TEMPLATE.dependencies]);
  assert.equal(data.commands[1].MoveCall.package, normalizeSuiAddress("0x2"));
  assert.deepEqual(data.commands[1].MoveCall.arguments, [{ $kind: "NestedResult", NestedResult: [0, 0] }]);
  assert.deepEqual([token.moduleName, token.otwName], ["pepe", "PEPE"]);
  assert.throws(() => L.publishTokenTx(CFG, nodeTemplate, { ...meta, iconUrl: "http://e.com/a.png" }, SENDER), /image link/, "rules checked before building");
});

// The executed e2e creation PTB and the objects it consumed (recorded from testnet).
const e2eCreate = Transaction.from(history.transactions.createPtb.transactionBcs).getData();
const [REGISTRY_IN, RECEIVING_IN, LAUNCHPAD_IN, PENDING_IN] = history.createInputs;
const u64In = (i) => BigInt(bcs.u64().parse(fromBase64(history.createInputs[i].Pure.bytes)));
const e2eParams = {
  coinType: COIN, sender: SENDER,
  launchpad: { objectId: LAUNCHPAD_IN.Object.SharedObject.objectId, initialSharedVersion: LAUNCHPAD_IN.Object.SharedObject.initialSharedVersion },
  pending: PENDING_IN.Object.ImmOrOwnedObject,
  register: { registry: { objectId: REGISTRY_IN.Object.SharedObject.objectId, initialSharedVersion: REGISTRY_IN.Object.SharedObject.initialSharedVersion }, currency: RECEIVING_IN.Object.Receiving },
  maxCreateFee: u64In(4), initialBuy: u64In(5), minTokensOut: u64In(6), maxSuiIn: u64In(7),
};
const plain = (v) => JSON.parse(JSON.stringify(v, (k, x) => (k === "type" && (x === "object" || x === "pure") ? undefined : x)));

test("create: given the e2e run's inputs, the builder reproduces the creation PTB that executed on testnet", () => {
  assert.equal(e2eParams.launchpad.initialSharedVersion, LAUNCHPAD_ISV);
  const data = L.buildCreateMarketTx(CFG, e2eParams).getData();
  assert.deepEqual(kinds(data), ["coin_registry::finalize_registration", "launchpad::create", "SplitCoins", "launchpad::buy", "TransferObjects", "MergeCoins", "launchpad::share_market"]);
  // create(launchpad, pending, &mut gas coin, max_create_fee): no fee coin is split any more.
  const create = data.commands[1].MoveCall;
  assert.equal(create.arguments[2].$kind, "GasCoin");
  assert.equal(u64At(data, create.arguments[3]), 1_000_000n);
  // (The builder's in-memory arguments carry a `type` hint the serialized form does not have.)
  assert.deepEqual(plain(data.inputs), plain(e2eCreate.inputs), "same inputs, same order, same mutability");
  assert.deepEqual(plain(data.commands), plain(e2eCreate.commands), "same commands and arguments");
});

test("create: the builder's transaction kind is byte-identical to the executed one", async () => {
  const kindOf = async (d) => toBase64(await Transaction.from(JSON.stringify({ ...d, gasData: { budget: null, price: null, owner: null, payment: null }, expiration: null })).build({ onlyTransactionKind: true }));
  assert.equal(await kindOf(L.buildCreateMarketTx(CFG, e2eParams).getData()), await kindOf(e2eCreate));
});

test("create: no registration when the currency is registered, no buy when none is asked, bounded fee", () => {
  const plainCreate = L.buildCreateMarketTx(CFG, { ...e2eParams, register: null, initialBuy: 0n, minTokensOut: 0n, maxSuiIn: 0n, maxCreateFee: 0n }).getData();
  assert.deepEqual(kinds(plainCreate), ["launchpad::create", "launchpad::share_market"]);
  assert.deepEqual(shared(plainCreate, plainCreate.commands[0].MoveCall.arguments[0]), { ...e2eParams.launchpad, mutable: true }, "&mut Launchpad");
  assert.equal(u64At(plainCreate, plainCreate.commands[0].MoveCall.arguments[3]), 0n, "max_create_fee = the fee shown (0 here)");
  assert.deepEqual(plainCreate.commands[1].MoveCall.arguments, [{ $kind: "NestedResult", NestedResult: [0, 0] }], "the market reaches share_market");
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...e2eParams, minTokensOut: 0n }), /minimum/, "an opening buy always carries its minimum");
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...e2eParams, maxSuiIn: e2eParams.initialBuy + 1n }), /spend limit/);
  assert.throws(() => L.buildCreateMarketTx(CFG, { ...e2eParams, maxCreateFee: L.SUI_MAX_CREATE_FEE + 1n }), /between 0 and 10 SUI/);
});

test("create: an opening buy that graduates burns the remainder when the currency was registered before", () => {
  const data = L.buildCreateMarketTx(CFG, { ...e2eParams, register: null, burnRemainder: CUR }).getData();
  assert.deepEqual(kinds(data), ["launchpad::create", "SplitCoins", "launchpad::buy", "TransferObjects", "MergeCoins", "launchpad::burn_remainder", "launchpad::share_market"]);
  assert.deepEqual(data.commands[5].MoveCall.arguments[0], { $kind: "NestedResult", NestedResult: [0, 0] }, "the unshared market, by &mut");
});

test("create from chain state: a finished launch is detected and never recreated; the pause rule is the chain's", async () => {
  const status = await L.suiLaunchStatus(CFG, { pendingLaunchId: CONSUMED_PENDING, coinType: COIN }, replayFetch());
  assert.equal(status.market, MARKET, "the market for this coin type exists");
  assert.equal(status.pending, null, "the PendingLaunch was consumed by create");
  assert.deepEqual(status.currency, { objectId: ARCT2.currency, initialSharedVersion: quotes.status.currency.initialSharedVersion });
  assert.equal(status.registryCurrency, null);
  await assert.rejects(L.createMarketTx(CFG, { coinType: COIN, pendingLaunchId: CONSUMED_PENDING, sender: SENDER, initialBuy: 0n, maxCreateFee: 1_000_000n }, replayFetch()), /already exists/);
  // A pause blocks only tokens minted AFTER the pause epoch (the e2e run created ARCT2 while paused).
  assert.equal(L.pauseBlocksCreate({ paused: true, pausedEpoch: 1234n }, 1234n), false, "minted in the pause epoch: launches");
  assert.equal(L.pauseBlocksCreate({ paused: true, pausedEpoch: 1234n }, 1233n), false);
  assert.equal(L.pauseBlocksCreate({ paused: true, pausedEpoch: 1234n }, 1235n), true, "minted after the pause: refused");
  assert.equal(L.pauseBlocksCreate({ paused: false, pausedEpoch: 1234n }, 9999n), false);
  assert.equal(history.transactions.pause.status, "SUCCESS");
  assert.ok(history.transactions.pause.checkpoint < history.transactions.createPtb.checkpoint, "the create PTB ran after the pause and succeeded");
});

test("the gas step, replayed against the recorded testnet dry runs, yields the exact bytes the wallet would sign", async () => {
  L.clearSuiReadCache();
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, replayFetch());
  const market = { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion };
  const qb = await L.quoteBuy(CFG, ctx, 10_000_000n, replayFetch());
  const bounds = L.suiBuyBounds(qb, 100);
  const buy = await L.prepareSuiTx(CFG, L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, ...bounds }), { sender: SENDER, spend: bounds.payment, fetchImpl: replayFetch() });
  assert.equal(toBase64(buy.bytes), quotes.prepared.buy.bytes);
  assert.equal(String(buy.budget), quotes.prepared.buy.budget);
  const qs = await L.quoteSell(CFG, ctx, 1_000_000_000n, replayFetch());
  const sellTx = await L.buildSellTx(CFG, { coinType: COIN, sender: SENDER, market, amount: 1_000_000_000n, minSuiOut: L.suiSellMin(qs, 100) }, replayFetch());
  const sell = await L.prepareSuiTx(CFG, sellTx, { sender: SENDER, spend: 0n, fetchImpl: replayFetch() });
  assert.equal(toBase64(sell.bytes), quotes.prepared.sell.bytes);
  const publish = await L.prepareSuiTx(CFG, L.publishTokenTx(CFG, nodeTemplate, quotes.publishMeta, SENDER).tx, { sender: SENDER, spend: 0n, fetchImpl: replayFetch() });
  assert.equal(toBase64(publish.bytes), quotes.prepared.publish.bytes);
  for (const p of [buy, sell, publish]) {
    const data = Transaction.from(p.bytes).getData();
    assert.equal(data.sender, SENDER);
    assert.equal(data.gasData.owner, SENDER);
    assert.equal(data.expiration.$kind, "None", "coin-paid gas: no epoch-bound expiration for the wallet to refuse");
    assert.ok(data.gasData.payment.length >= 1 && data.gasData.payment.every((c) => c.version !== "0"), "real coin objects, no address-balance reservation");
    assert.equal(data.gasData.price, "1000");
    assert.equal(JSON.parse(p.json).gasData.budget, String(p.budget), "the JSON handed to the wallet is the same transaction");
  }
  // The SDK's budget rule on the simulated run: computation + 1000 x price + storage - rebate (floored).
  assert.equal(L.suiGasBudget({ computationCost: "1000000", storageCost: "6650000", storageRebate: "6252444" }, 1000n), 2_397_556n);
  assert.equal(L.suiGasBudget({ computationCost: "1000000", storageCost: "6650000", storageRebate: "7561620" }, 1000n), 2_000_000n);
});

test("a buy the chain would refuse (price past the minimum, or spend above max_sui_in) stops before any wallet", async () => {
  L.clearSuiReadCache();
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, replayFetch());
  const market = { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion };
  const qb = await L.quoteBuy(CFG, ctx, 10_000_000n, replayFetch());
  const bounds = L.suiBuyBounds(qb, 100);
  const greedy = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, payment: bounds.payment, minTokensOut: qb.tokensOut * 2n, maxSuiIn: bounds.maxSuiIn });
  await assert.rejects(L.prepareSuiTx(CFG, greedy, { sender: SENDER, spend: bounds.payment, fetchImpl: replayFetch() }), (e) => e.message === quotes.refusedBuy && /slippage/.test(e.message));
  const capped = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, payment: bounds.payment, minTokensOut: bounds.minTokensOut, maxSuiIn: bounds.payment - 1n });
  await assert.rejects(L.prepareSuiTx(CFG, capped, { sender: SENDER, spend: bounds.payment, fetchImpl: replayFetch() }), (e) => e.message === quotes.refusedMaxSuiIn && /more SUI than the quote allowed/.test(e.message));
  // Not enough SUI for the amount plus gas: refused before simulating.
  const poor = replayFetch(undefined, {
    mutate: (body, res) => {
      if (body.query.includes("getCoins")) for (const n of res.data.address.objects.nodes) n.contents.json.balance = "1000";
      return res;
    },
  });
  const log = [];
  const tx = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, payment: 10_000_000n, minTokensOut: 1n, maxSuiIn: 10_000_000n });
  // Coins short, and the address balance (SUI outside coin objects) does not make up the rest either.
  const poorAb = withAddressBalances(async (u, i) => { log.push(i.body); return poor(u, i); }, { "0x2::sui::SUI": 1000n });
  await assert.rejects(L.prepareSuiTx(CFG, tx, { sender: SENDER, spend: 10_000_000n, fetchImpl: poorAb }), /Not enough SUI/);
  assert.ok(log.some((b) => b.includes("getCoins")), "the coin objects were read first");
  assert.ok(!log.some((b) => b.includes("simulateTransaction")), "no simulation was attempted");
});

test("wallet hand-off: the signed bytes must be ours (gas may differ), for our account", async () => {
  const built = fromBase64(quotes.prepared.buy.bytes);
  assert.doesNotThrow(() => L.assertSignedMatches(built, quotes.prepared.buy.bytes, SENDER));
  const regas = Transaction.from(built);
  regas.setGasBudget(9_999_999n);
  const regasBytes = toBase64(await regas.build());
  assert.doesNotThrow(() => L.assertSignedMatches(built, regasBytes, SENDER), "a wallet may re-budget gas");
  assert.throws(() => L.assertSignedMatches(built, quotes.prepared.buy.bytes, `0x${"1".repeat(64)}`), /different account/);
  const data = Transaction.from(built).getData();
  const payment = u64At(data, data.commands[0].SplitCoins.amounts[0]);
  const tampered = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market: MK, payment, minTokensOut: 1n, maxSuiIn: payment });
  tampered.setGasPayment(data.gasData.payment);
  tampered.setGasPrice(1000n);
  tampered.setGasBudget(data.gasData.budget);
  const tamperedBytes = toBase64(await tampered.build());
  assert.throws(() => L.assertSignedMatches(built, tamperedBytes, SENDER), /changed the transaction/, "a lower minimum is a different transaction");
  assert.throws(() => L.assertSignedMatches(built, "not-base64-bytes", SENDER), /unreadable/);
});

test("execution: only a success in the effects counts; an on-chain abort is an error, never a toast", () => {
  const effects = { status: { success: true, error: null }, changedObjects: [], gasObject: null };
  assert.equal(L.assertExecuted({ $kind: "Transaction", Transaction: { digest: "D", epoch: "1234", status: { success: true, error: null }, effects, objectTypes: {} } }).digest, "D");
  const abort = { success: false, error: { $kind: "MoveAbort", message: "MoveAbort in 2nd command, abort code: 14, in '0xd24b::launchpad::buy'", MoveAbort: { abortCode: "14", location: { module: "launchpad" } } } };
  assert.throws(() => L.assertExecuted({ $kind: "FailedTransaction", FailedTransaction: { digest: "D", status: abort, effects: { ...effects, status: abort } } }), /more SUI than the quote allowed/);
  assert.throws(() => L.assertExecuted({ $kind: "Transaction", Transaction: { digest: "D", status: { success: true }, effects: { ...effects, status: abort } } }), /more SUI/, "effects decide, not the envelope");
  assert.throws(() => L.assertExecuted({ $kind: "Transaction", Transaction: { digest: "D", status: { success: true } } }), /failed on chain|no effects/);
});

test("transaction 1's effects give transaction 2 its objects; transaction 2's give the market", () => {
  const pkg = `0x${"7e".repeat(32)}`;
  const coinType = `${pkg}::pepe::PEPE`;
  const created = (id, owner, state = "ObjectWrite") => ({ objectId: id, outputState: state, outputVersion: "9", outputDigest: "4tEiAGSJneGwAddAvQLg3M4WkMq8PY7RibhYu6cEj8Yj", outputOwner: owner, idOperation: "Created" });
  const P = `0x${"50".repeat(32)}`;
  const C = `0x${"c0".repeat(32)}`;
  const executed = {
    digest: "D", epoch: "1234",
    effects: { gasObject: null, changedObjects: [
      created(pkg, null, "PackageWrite"),
      created(P, { $kind: "AddressOwner", AddressOwner: SENDER }),
      created(C, { $kind: "AddressOwner", AddressOwner: "0xc" }),
    ] },
    // Real effects type the new package as "package" (not a struct tag); it must not break the parse.
    objectTypes: { [pkg]: "package", [P]: `${PKG}::launchpad::PendingLaunch<${coinType}>`, [C]: `0x2::coin_registry::Currency<${coinType}>` },
  };
  const out = L.parsePublishEffects(CFG, executed, SENDER, { moduleName: "pepe", otwName: "PEPE" });
  assert.equal(out.packageId, pkg);
  assert.equal(out.coinType, `${pkg}::pepe::PEPE`);
  assert.deepEqual(out.pending, { objectId: P, version: "9", digest: "4tEiAGSJneGwAddAvQLg3M4WkMq8PY7RibhYu6cEj8Yj" });
  assert.equal(out.registryCurrency.objectId, C);
  const stolen = structuredClone(executed);
  stolen.effects.changedObjects[1].outputOwner = { $kind: "AddressOwner", AddressOwner: `0x${"1".repeat(64)}` };
  assert.throws(() => L.parsePublishEffects(CFG, stolen, SENDER, { moduleName: "pepe", otwName: "PEPE" }), /lack the PendingLaunch/);
  const M = `0x${"aa".repeat(32)}`;
  const tx2 = { digest: "E", epoch: null, effects: { gasObject: null, changedObjects: [created(M, { $kind: "Shared" })] }, objectTypes: { [M]: `${PKG}::launchpad::Market<${coinType}>` } };
  assert.equal(L.marketIdFromEffects(CFG, tx2, coinType), M);
  assert.throws(() => L.marketIdFromEffects(CFG, { ...tx2, objectTypes: {} }, coinType), /no market/);
});

test("between the two transactions only public ids are kept, and only well-formed ones are read back", () => {
  const pkg = `0x${"7e".repeat(32)}`;
  const good = { packageId: pkg, pendingLaunchId: `0x${"50".repeat(32)}`, coinType: `${pkg}::pepe::PEPE` };
  assert.deepEqual(L.parsePendingLaunch(JSON.stringify(good)), good);
  assert.equal(L.pendingLaunchStorageKey(CFG, SENDER), `pad:sui:pending-launch:v1:testnet:${CFG.launchpadObject}:${SENDER}`);
  // One slot per account: another account using the same browser never displaces (or reads) it.
  assert.notEqual(L.pendingLaunchStorageKey(CFG, SENDER), L.pendingLaunchStorageKey(CFG, `0x${"1".repeat(64)}`));
  assert.equal(L.pendingLaunchStorageKey(CFG, "0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64"), L.pendingLaunchStorageKey(CFG, SENDER));
  for (const bad of [
    { ...good, privateKey: "suiprivkey1..." }, // anything beyond the three ids is refused wholesale
    { ...good, coinType: `0x${"11".repeat(32)}::pepe::PEPE` }, // coin type of another package
    { ...good, coinType: `${pkg}::pepe::DOGE` }, // witness is not the module upper-cased
    { ...good, packageId: "0x7e" }, // not canonical
    { packageId: pkg, coinType: good.coinType },
  ]) assert.equal(L.parsePendingLaunch(JSON.stringify(bad)), null, JSON.stringify(bad));
  assert.equal(L.parsePendingLaunch("{not json"), null);
  assert.equal(L.parsePendingLaunch(null), null);
});

test("every launchpad call is built in one place with release 2's argument lists", () => {
  const tx = new Transaction();
  const market = tx.object(MK.objectId);
  L.SUI_CALLS.quoteBuy(tx, PKG, COIN, market, 1n);
  L.SUI_CALLS.quoteSell(tx, PKG, COIN, market, 1n);
  L.SUI_CALLS.buy(tx, PKG, COIN, market, tx.gas, 1n, 1n);
  L.SUI_CALLS.sell(tx, PKG, COIN, market, tx.gas, 1n);
  L.SUI_CALLS.burnRemainder(tx, PKG, COIN, market, tx.object(CUR.objectId));
  L.SUI_CALLS.create(tx, PKG, COIN, tx.object(CFG.launchpadObject), tx.object(CONSUMED_PENDING), tx.gas, 1n);
  L.SUI_CALLS.shareMarket(tx, PKG, COIN, tx.gas);
  L.SUI_CALLS.finalizeRegistration(tx, COIN, tx.object("0xc"), tx.object(CUR.objectId));
  L.SUI_CALLS.constants(tx, PKG);
  const fns = tx.getData().commands.map((c) => [c.MoveCall.function, c.MoveCall.arguments.length]);
  assert.deepEqual(fns, [["quote_buy", 2], ["quote_sell", 2], ["buy", 4], ["sell", 3], ["burn_remainder", 2], ["create", 4], ["share_market", 1],
    ["finalize_registration", 2], ["decimals", 0], ["total_supply", 0], ["max_create_fee", 0]]);
});

// A real (simulated) success, in the shape the SDK's getTransaction query returns.
function recordedSuccess() {
  const rec = readFixture("graphql-recording.json");
  const sim = rec.requests.find((r) => r.body.includes("simulateTransaction") && JSON.parse(r.body).variables.checksEnabled && r.response.data.simulateTransaction.effects.transaction.effects.status === "SUCCESS");
  return sim.response.data.simulateTransaction.effects.transaction;
}

test("execution whose answer is lost is looked up by digest, so a retry cannot double the trade", async () => {
  const found = recordedSuccess();
  let executes = 0;
  let lookups = 0;
  const lostAnswer = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("mutation executeTransaction")) { executes++; throw new TypeError("fetch failed"); }
    if (body.query.includes("query getTransactionBlock")) {
      lookups++;
      return new Response(JSON.stringify({ data: { transaction: found } }), { headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected query");
  };
  const done = await L.executeSuiTx(CFG, quotes.prepared.buy.bytes, "AA==", lostAnswer, 3000);
  assert.equal(executes, 1, "sent once, never re-sent");
  assert.ok(lookups >= 1, "then looked up by its digest");
  assert.equal(done.digest, found.digest);
  const digest = await Transaction.from(fromBase64(quotes.prepared.buy.bytes)).getDigest();
  const vanished = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("mutation executeTransaction")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: { transaction: null } }), { headers: { "content-type": "application/json" } });
  };
  await assert.rejects(L.executeSuiTx(CFG, quotes.prepared.buy.bytes, "AA==", vanished, 800), (e) => e.message.includes(digest) && /did not confirm/.test(e.message));
  const aborted = structuredClone(found);
  aborted.effects.status = "FAILURE";
  aborted.effects.executionError = { message: "MoveAbort in 2nd command, abort code: 9, in '0xd24b::launchpad::buy'", abortCode: "9", module: { name: "launchpad", package: { address: CFG.packageId } }, function: { name: "buy" } };
  const abortedLookup = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("mutation executeTransaction")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: { transaction: aborted } }), { headers: { "content-type": "application/json" } });
  };
  await assert.rejects(L.executeSuiTx(CFG, quotes.prepared.buy.bytes, "AA==", abortedLookup, 3000), /slippage limit/);
});

test("the market list survives an event-index error; trade counts become unknown, never zero", async () => {
  L.clearSuiReadCache();
  // Testnet answers an error in these non-null fields with `data: null` for the whole request.
  const eventsDown = replayFetch(undefined, {
    mutate: (body, res) => {
      if (body.query.includes("trades:events")) return { data: null, errors: [{ message: "Request timed out", path: ["serviceConfig", "availableRange"] }] };
      return res;
    },
  });
  const [m] = await L.suiMarkets(CFG, eventsDown);
  assert.equal(m.market, MARKET);
  assert.equal(m.trades, undefined);
  assert.equal(m.volume_native, undefined);
  const one = await L.suiMarket(CFG, MARKET, eventsDown);
  assert.equal(one.trades, undefined, "the token page read survives it too");
  L.clearSuiReadCache();
  const marketsDown = replayFetch(undefined, {
    mutate: (body, res) => {
      if (body.query.includes("markets:objects")) res.errors = [{ message: "Request timed out", path: ["markets"] }];
      return res;
    },
  });
  await assert.rejects(L.suiMarkets(CFG, marketsDown), /timed out/);
});

test("unfinished launches are found on chain (another browser, cleared storage, a lost answer after step 1)", async () => {
  const Pending = bcs.struct("PendingLaunch", { id: bcs.Address, version: bcs.u64(), minted_epoch: bcs.u64(), tokens: bcs.struct("B", { value: bcs.u64() }), name: bcs.string(), symbol: bcs.string() });
  const node = (id, pkg, mod, version, digest) => ({
    address: id, version, previousTransaction: { digest },
    contents: {
      type: { repr: `${PKG}::launchpad::PendingLaunch<${pkg}::${mod}::${mod.toUpperCase()}>` },
      bcs: toBase64(Pending.serialize({ id, version: 1n, minted_epoch: 1234n, tokens: { value: L.SUI_TOTAL_SUPPLY }, name: `Coin ${mod}`, symbol: mod.toUpperCase() }).toBytes()),
    },
  });
  const pkgA = `0x${"a1".repeat(32)}`;
  const pkgB = `0x${"b2".repeat(32)}`;
  const answer = {
    chainIdentifier: L.SUI_GENESIS.testnet,
    address: { objects: { nodes: [
      node(`0x${"11".repeat(32)}`, pkgA, "pepe", 10, "DigestA"),
      node(`0x${"22".repeat(32)}`, pkgB, "doge", 12, "DigestB"),
      // Not a coin from the Pad template (witness is not the module upper-cased): ignored.
      { ...node(`0x${"33".repeat(32)}`, pkgB, "x", 11, "DigestC"), contents: { ...node(`0x${"33".repeat(32)}`, pkgB, "x", 11, "DigestC").contents, type: { repr: `${PKG}::launchpad::PendingLaunch<${pkgB}::x::Y>` } } },
    ] } },
  };
  const log = [];
  const found = await L.suiOwnedPendingLaunches(CFG, SENDER, async (_u, init) => { log.push(JSON.parse(init.body).variables); return new Response(JSON.stringify({ data: answer })); });
  assert.deepEqual(log[0], { a: SENDER, t: `${PKG}::launchpad::PendingLaunch` }, "one query, filtered by this package's PendingLaunch type");
  assert.deepEqual(found.map((f) => [f.symbol, f.coinType, f.publishedBy]), [
    ["DOGE", `${pkgB}::doge::DOGE`, "DigestB"],
    ["PEPE", `${pkgA}::pepe::PEPE`, "DigestA"],
  ], "newest first");
  assert.equal(found[0].packageId, pkgB);
  assert.equal(found[0].mintedEpoch, 1234n);
  assert.deepEqual(L.parsePendingLaunch({ packageId: found[0].packageId, pendingLaunchId: found[0].pendingLaunchId, coinType: found[0].coinType }), { packageId: pkgB, pendingLaunchId: `0x${"22".repeat(32)}`, coinType: `${pkgB}::doge::DOGE` });
});

test("a success toast only says 'graduated' when the transaction emitted Graduated", () => {
  assert.equal(L.suiGraduatedIn(CFG, { eventTypes: [`${PKG}::launchpad::Trade`, `${PKG}::launchpad::Graduated`] }), true);
  assert.equal(L.suiGraduatedIn(CFG, { eventTypes: [`${PKG}::launchpad::Trade`] }), false);
  assert.equal(L.suiGraduatedIn(CFG, { eventTypes: ["0xb1a2759819e190bbf1cbe958631ae93ec150b2c30ebf190f640d66f3f45f3099::launchpad::Graduated"] }), false, "another package's event");
});

// The recorded launch status of the e2e coin, rewritten as if its market did not exist yet and its
// PendingLaunch (owned by SENDER) were still waiting: transaction 2 can then be built offline.
function waitingLaunch() {
  const Pending = bcs.struct("PendingLaunch", { id: bcs.Address, version: bcs.u64(), minted_epoch: bcs.u64(), tokens: bcs.struct("B", { value: bcs.u64() }), name: bcs.string(), symbol: bcs.string() });
  return replayFetch(undefined, {
    mutate: (body, res) => {
      if (!body.query.includes("waiting:address")) return res;
      res.data.markets.nodes = [];
      res.data.pending = {
        address: CONSUMED_PENDING, version: 1030585040, digest: "5jVdQTMrcuC1b9cXGd7RAhS2WCs3bmm96R5dAUVFHtDw",
        owner: { __typename: "AddressOwner", address: { address: SENDER } },
        asMoveObject: { contents: { type: { repr: `${PKG}::launchpad::PendingLaunch<${COIN}>` }, bcs: toBase64(Pending.serialize({ id: CONSUMED_PENDING, version: 1n, minted_epoch: 1234n, tokens: { value: L.SUI_TOTAL_SUPPLY }, name: ARCT2.name, symbol: ARCT2.symbol }).toBytes()) } },
      };
      return res;
    },
  });
}

test("transaction 2 is refused when the launchpad's terms moved since the page showed them", async () => {
  const fetchImpl = waitingLaunch();
  const status = await L.suiLaunchStatus(CFG, { pendingLaunchId: CONSUMED_PENDING, coinType: COIN }, fetchImpl);
  assert.equal(status.market, null);
  assert.equal(status.pending.symbol, "ARCT2", "the symbol for the page comes from the chain, not the struct name");
  const live = status.launchpad;
  const base = { coinType: COIN, pendingLaunchId: CONSUMED_PENDING, sender: SENDER, initialBuy: 2_000_000n, maxCreateFee: live.createFee };
  // Shown == live: builds, with the opening buy priced by exactly those terms.
  const ok = await L.createMarketTx(CFG, { ...base, shown: live }, fetchImpl);
  assert.equal(ok.openingBuy.tokensOut, L.suiOpeningBuy(live, 2_000_000n).tokensOut);
  // A lower launch fee than shown is not a change to re-confirm (the chain charges the live fee).
  await L.createMarketTx(CFG, { ...base, shown: { ...live, createFee: live.createFee + 1n }, maxCreateFee: live.createFee + 1n }, fetchImpl);
  // Anything the market keeps for life (or a higher fee) is refused, carrying the live terms to show.
  for (const [shown, what] of [
    [{ ...live, feeBps: 500n }, /trade fee 5% to 1%/],
    [{ ...live, createFee: live.createFee - 1n }, /launch fee 0\.000999999 to 0\.001 SUI/],
    [{ ...live, virtualNative: live.virtualNative + 1n }, /curve settings/],
    [{ ...live, creatorShareBps: live.creatorShareBps + 50n }, /creator share/],
    [{ ...live, treasury: `0x${"9".repeat(64)}` }, /fee recipient/],
  ]) {
    await assert.rejects(L.createMarketTx(CFG, { ...base, shown }, fetchImpl), (e) => {
      assert.ok(e instanceof L.SuiTermsChangedError, e.message);
      assert.match(e.message, what);
      assert.equal(e.launchpad.feeBps, live.feeBps, "the live terms, for the page to show instead");
      assert.equal(L.explainSuiError(e), e.message, "shown whole, never cut");
      return true;
    });
  }
  assert.equal(L.suiLaunchTermsChanged(live, { ...live }), null);
  assert.equal(L.suiLaunchTermsChanged({ ...live, feeBps: 150n }, { ...live, feeBps: 105n }), "trade fee 1.5% to 1.05%");
});

test("a signed transaction whose answer is lost is a typed, unconfirmed outcome carrying its digest", async () => {
  const digest = await Transaction.from(fromBase64(quotes.prepared.buy.bytes)).getDigest();
  const vanished = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("mutation executeTransaction")) throw new TypeError("fetch failed");
    return new Response(JSON.stringify({ data: { transaction: null } }), { headers: { "content-type": "application/json" } });
  };
  let seen = null;
  await assert.rejects(L.executeSuiTx(CFG, quotes.prepared.buy.bytes, "AA==", vanished, 500, (d) => { seen = d; }), (e) => {
    assert.ok(e instanceof L.SuiUnconfirmedError);
    assert.equal(e.digest, digest);
    assert.ok(L.explainSuiError(e).includes(digest), "the digest survives the page's error text");
    return true;
  });
  assert.equal(seen, null, "nothing is reported as executed");
});

test("successful effects reach the caller before the wait for the index (the creator saves its resume point there)", async () => {
  const found = recordedSuccess();
  const order = [];
  const slowIndex = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("mutation executeTransaction")) {
      order.push("executed");
      return new Response(JSON.stringify({ data: { executeTransaction: { effects: { transaction: found } } } }), { headers: { "content-type": "application/json" } });
    }
    order.push("index wait");
    return new Response(JSON.stringify({ data: { transaction: null } }), { headers: { "content-type": "application/json" } });
  };
  const done = await L.executeSuiTx(CFG, quotes.prepared.buy.bytes, "AA==", slowIndex, 500, (d) => order.push(`onExecuted ${d.digest}`));
  assert.equal(done.digest, found.digest);
  assert.deepEqual(order.slice(0, 2), ["executed", `onExecuted ${found.digest}`], "the callback runs before any index lookup");
  assert.ok(order.length >= 3 && order.slice(2).every((o) => o === "index wait"));
});

test("a lost publish is resolved from the chain: published (by that digest), failed, or still unknown", async () => {
  const Pending = bcs.struct("PendingLaunch", { id: bcs.Address, version: bcs.u64(), minted_epoch: bcs.u64(), tokens: bcs.struct("B", { value: bcs.u64() }), name: bcs.string(), symbol: bcs.string() });
  const pkg = `0x${"a1".repeat(32)}`;
  const owned = (digest) => ({
    chainIdentifier: L.SUI_GENESIS.testnet,
    address: { objects: { nodes: [{
      address: `0x${"11".repeat(32)}`, version: 7, previousTransaction: { digest },
      contents: { type: { repr: `${PKG}::launchpad::PendingLaunch<${pkg}::pepe::PEPE>` }, bcs: toBase64(Pending.serialize({ id: `0x${"11".repeat(32)}`, version: 1n, minted_epoch: 9n, tokens: { value: L.SUI_TOTAL_SUPPLY }, name: "Pepe", symbol: "PEPE" }).toBytes()) },
    }] } },
  });
  const chain = (status, digestOfPending) => async (_u, init) => {
    const body = JSON.parse(init.body);
    if (body.query.includes("transaction(digest")) return new Response(JSON.stringify({ data: { transaction: status ? { effects: { status } } : null } }));
    return new Response(JSON.stringify({ data: owned(digestOfPending) }));
  };
  const published = await L.suiPublishOutcome(CFG, SENDER, "TheDigest", chain("SUCCESS", "TheDigest"));
  assert.equal(published.state, "published");
  assert.equal(published.launch.coinType, `${pkg}::pepe::PEPE`);
  assert.deepEqual(await L.suiPublishOutcome(CFG, SENDER, "TheDigest", chain("SUCCESS", "AnotherDigest")), { state: "unknown" }, "only the launch THAT transaction created");
  assert.deepEqual(await L.suiPublishOutcome(CFG, SENDER, "TheDigest", chain("FAILURE", "TheDigest")), { state: "failed" });
  assert.deepEqual(await L.suiPublishOutcome(CFG, SENDER, "TheDigest", chain(null, "TheDigest")), { state: "unknown" }, "not indexed (or never executed): never 'failed'");
});
