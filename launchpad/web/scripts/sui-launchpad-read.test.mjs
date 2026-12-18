// THE SUI LAUNCHPAD READ MODEL, AGAINST WHAT TESTNET REALLY ANSWERED (release 2).
//
// lib/move/suiLaunchpad.ts lists markets from the live-object index (events are pruned after a few
// weeks, objects are not), decodes every object from its BCS, and derives the feed figures. These
// tests replay the responses scripts/sui-launchpad-record.mjs captured from Sui testnet for the
// deployed launchpad (package 0xd24b…1687, market 0x2bda…4546 / ARCT2) and check the parse against
// the chain's own numbers. Offline: no node, wallet or key is used.
import assert from "node:assert/strict";
import test from "node:test";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64, toBase64 } from "@mysten/sui/utils";
import { ARCT2, CFG, COIN, MARKET, MARKET_ISV, SENDER, fixedFetch, lib as L, marketBcs, readFixture, replayFetch, withAddressBalances } from "./helpers/sui-launchpad-fixture.mjs";

const history = readFixture("e2e-history.json");
const quotes = readFixture("quotes.json");
const MarketBcs = await marketBcs();
const Trade = bcs.struct("Trade", {
  market: bcs.Address, trader: bcs.Address, is_buy: bcs.bool(), sui_amount: bcs.u64(), token_amount: bcs.u64(),
  fee: bcs.u64(), v_n: bcs.u64(), v_t: bcs.u64(), real_n: bcs.u64(), real_t: bcs.u64(), graduated: bcs.bool(),
});
const tradeEvents = ["createPtb", "buy", "sell", "graduatingBuy", "poolBuy", "poolSell"].map((k) =>
  Trade.parse(fromBase64(history.transactions[k].events.find((e) => e.type.endsWith("::launchpad::Trade")).bcs)));
const marketAt = (version) => MarketBcs.parse(fromBase64(history.marketVersions.find((v) => v.version === version).bcs));

test("lists the launchpad's markets from the recorded testnet answers, decoded from BCS", async () => {
  L.clearSuiReadCache();
  const markets = await L.suiMarkets(CFG, replayFetch());
  assert.equal(markets.length, 1);
  const m = markets[0];
  assert.equal(m.market, MARKET);
  assert.equal(m.coinType, COIN, "the coin type comes from the Market<T> type, normalized");
  // Frozen metadata from the registry Currency<ARCT2> (the MetadataCap was deleted at launch).
  assert.equal(m.name, ARCT2.name);
  assert.equal(m.symbol, ARCT2.symbol);
  assert.equal(m.description, ARCT2.description);
  assert.equal(m.iconUrl, ARCT2.iconUrl);
  assert.equal(m.creator, SENDER);
  // Creation time = the create PTB's own timestamp (the market at its initial shared version).
  assert.equal(m.createdAtMs, Date.parse(history.transactions.createPtb.timestamp));
  assert.equal(m.created_checkpoint, String(history.transactions.createPtb.checkpoint));
  // State after the e2e run's last trade (the pool sell), as the chain reports it.
  const last = tradeEvents.at(-1);
  assert.equal(m.graduated, true);
  assert.equal(m.v_n, last.v_n);
  assert.equal(m.v_t, last.v_t);
  assert.equal(m.real_n, last.real_n);
  assert.equal(m.real_t, last.real_t);
  assert.equal(m.pool_reserve, m.real_n, "pool SUI reserve once graduated");
  assert.equal(m.pool_tokens, m.real_t, "pool token reserve once graduated");
  assert.equal(m.pool_allocation, "0");
  assert.equal(m.burned, "3664686628545", "the unused pool allocation removed at graduation");
  assert.equal(m.burn_pending, "0", "burn_remainder ran in the graduating PTB");
  // Release 2: the fee and the treasury live in the market, fixed at creation.
  assert.equal(m.fee_bps, "100");
  assert.equal(m.treasury, SENDER);
  assert.equal(m.market_version, "1");
  assert.equal(m.index, "0");
  assert.equal(m.initial_shared_version, MARKET_ISV);
  assert.equal(m.version, quotes.marketVersion);
});

test("a fee raised on the Launchpad after creation does not reach the market's figures", () => {
  // The e2e run raised the Launchpad fee to 2.5% (tx 3WSAN…) BEFORE the market's trades; the market
  // kept its own 1%: every historical market version says so.
  for (const v of history.marketVersions) assert.equal(marketAt(v.version).fee_bps, "100", v.version);
  const raise = history.transactions.unpauseRaiseFee;
  assert.ok(raise && raise.status === "SUCCESS");
});

test("trade count and volume come from the Trade events, and match the e2e run exactly", async () => {
  L.clearSuiReadCache();
  const [m] = await L.suiMarkets(CFG, replayFetch());
  assert.equal(tradeEvents.length, 6);
  assert.equal(m.trades, "6");
  // Buyers paid sui_amount + fee; sellers' gross left the reserves as sui_amount.
  const volume = tradeEvents.reduce((s, e) => s + (e.is_buy ? BigInt(e.sui_amount) + BigInt(e.fee) : BigInt(e.sui_amount)), 0n);
  assert.equal(m.volume_native, volume.toString());
});

test("one market by id equals its list entry; ids are normalized and validated", async () => {
  L.clearSuiReadCache();
  const [listed] = await L.suiMarkets(CFG, replayFetch());
  const one = await L.suiMarket(CFG, MARKET, replayFetch());
  assert.deepEqual(one, listed);
  const upper = await L.suiMarket(CFG, MARKET.toUpperCase().replace("0X", "0x"), replayFetch());
  assert.equal(upper.market, MARKET);
  for (const bad of ["", "0x", "0xZZ", "not-an-id", `0x${"1".repeat(65)}`, 42, null]) {
    await assert.rejects(L.suiMarket(CFG, bad, replayFetch()), /not a Sui object id/, String(bad));
  }
});

test("a market of another launchpad, a foreign type or a missing object is never listed as ours", async () => {
  L.clearSuiReadCache();
  const elsewhere = `0x${"ab".repeat(32)}`;
  // The Launchpad object that answered is not the configured one: refuse rather than mix markets.
  const wrongLaunchpad = replayFetch(undefined, { mutate: (_b, res) => { if (res.data?.launchpad) res.data.launchpad.address = elsewhere; return res; } });
  await assert.rejects(L.suiMarkets(CFG, wrongLaunchpad), /not a UniPad Launchpad/);
  // A Market<T> of this package whose `launchpad` field names another Launchpad: skipped.
  const foreignLaunchpad = replayFetch(undefined, {
    mutate: (_b, res) => {
      for (const n of res.data?.markets?.nodes ?? []) {
        const m = MarketBcs.parse(fromBase64(n.asMoveObject.contents.bcs));
        m.launchpad = elsewhere;
        n.asMoveObject.contents.bcs = toBase64(MarketBcs.serialize(m).toBytes());
      }
      return res;
    },
  });
  assert.deepEqual(await L.suiMarkets(CFG, foreignLaunchpad), []);
  const foreignType = replayFetch(undefined, {
    mutate: (_body, res) => {
      for (const n of res.data?.markets?.nodes ?? []) n.asMoveObject.contents.type.repr = n.asMoveObject.contents.type.repr.replace("::launchpad::Market<", "::launchpad::Other<");
      if (res.data?.market) res.data.market.asMoveObject.contents.type.repr = "0x2::coin::Coin<0x2::sui::SUI>";
      return res;
    },
  });
  assert.deepEqual(await L.suiMarkets(CFG, foreignType), []);
  await assert.rejects(L.suiMarket(CFG, MARKET, foreignType), /not a market on this launchpad/);
  const missing = replayFetch(undefined, { mutate: (_b, res) => { if (res.data && "market" in res.data) res.data.market = null; return res; } });
  await assert.rejects(L.suiMarket(CFG, MARKET, missing), /not a market on this launchpad/);
});

test("a GraphQL endpoint of another network, an HTTP error or a GraphQL error fails the read", async () => {
  L.clearSuiReadCache();
  const mainnetAnswer = replayFetch(undefined, { mutate: (_b, res) => { if (res.data?.chainIdentifier) res.data.chainIdentifier = L.SUI_GENESIS.mainnet; return res; } });
  await assert.rejects(L.suiMarkets(CFG, mainnetAnswer), /not Sui testnet/);
  await assert.rejects(L.suiMarkets(CFG, fixedFetch({ error: "down" }, 503)), /HTTP 503/);
  await assert.rejects(L.suiMarkets(CFG, fixedFetch({ errors: [{ message: "Query timed out" }] })), /Query timed out/);
  await assert.rejects(L.suiMarkets(CFG, fixedFetch({ data: null })), /no data/);
});

test("an unregistered currency falls back to the type name instead of inventing metadata", async () => {
  L.clearSuiReadCache();
  const unregistered = replayFetch(undefined, {
    mutate: (body, res) => {
      if (body.query.includes("multiGetObjects")) res.data.multiGetObjects = res.data.multiGetObjects.map((o) => (o && o.asMoveObject?.contents?.type?.repr?.includes("coin_registry::Currency") ? null : o));
      return res;
    },
  });
  const [m] = await L.suiMarkets(CFG, unregistered);
  assert.equal(m.symbol, "ARCT2");
  assert.equal(m.name, "ARCT2");
  assert.equal(m.description, "");
  assert.equal(m.iconUrl, "");
  L.clearSuiReadCache();
});

test("trades and volume stay unknown unless the event window covers the market's whole life", async () => {
  // The event index starts AFTER the market was created: its early trades may be pruned.
  L.clearSuiReadCache();
  const pruned = replayFetch(undefined, {
    mutate: (_b, res) => {
      if (res.data?.serviceConfig) res.data.serviceConfig.availableRange.first.sequenceNumber = history.transactions.createPtb.checkpoint + 1;
      return res;
    },
  });
  const [m] = await L.suiMarkets(CFG, pruned);
  assert.equal(m.trades, undefined);
  assert.equal(m.volume_native, undefined);
  const f = L.suiMarketFigures(m, CFG);
  assert.equal(f.trades, 0);
  assert.equal(f.volumeNative, 0);
  // More (older) events exist than were scanned, and the market is not newer than the oldest scanned one.
  L.clearSuiReadCache();
  const unscanned = replayFetch(undefined, {
    mutate: (_b, res) => {
      if (res.data?.trades) res.data.trades.pageInfo = { hasPreviousPage: true, startCursor: null };
      return res;
    },
  });
  const [n] = await L.suiMarkets(CFG, unscanned, { tradePages: 1 });
  assert.equal(n.trades, undefined);
});

test("feed figures: price from the reserves, supply net of the burn, graduation and the market's fee", async () => {
  L.clearSuiReadCache();
  const [m] = await L.suiMarkets(CFG, replayFetch());
  const f = L.suiMarketFigures(m, CFG);
  const price = (Number(m.v_n) / 1e9) / (Number(m.v_t) / 1e6);
  assert.equal(f.priceNative, price);
  const supply = Number(10n ** 15n - 3664686628545n) / 1e6;
  assert.equal(f.supply, supply, "1B minted minus the graduation burn");
  assert.equal(f.mcapNative, price * supply);
  assert.equal(f.realNative, Number(m.real_n) / 1e9, "pool SUI once graduated");
  assert.equal(f.progressBps, 10000);
  assert.equal(f.graduated, true);
  assert.equal(f.soldTokens, 793_100_000);
  assert.equal(f.nativeToGraduate, 0);
  assert.equal(f.feeBps, 100);
  assert.equal(f.trades, 6);
  assert.equal(f.createdAt, Math.floor(Date.parse(history.transactions.createPtb.timestamp) / 1000));
});

test("feed figures on the curve: progress, raised SUI and the exact SUI that graduates the market", () => {
  // The same market before its graduating buy, from the recorded history.
  const before = marketAt("1030585044");
  const view = viewOf(before);
  const f = L.suiMarketFigures(view, CFG);
  const sold = 793_100_000_000_000n - BigInt(before.real_t.value);
  assert.equal(f.graduated, false);
  assert.equal(f.progressBps, Number((sold * 10000n) / 793_100_000_000_000n));
  assert.equal(f.soldTokens, Number(sold) / 1e6);
  assert.equal(f.realNative, Number(before.real_n.value) / 1e9, "SUI raised so far");
  assert.equal(f.priceNative, (Number(before.v_n) / 1e9) / (Number(before.v_t) / 1e6));
  // What the graduating buy really charged (sui_amount + fee of its Trade event) is exactly the
  // figure: the page's "to graduate" number is the chain's own sell-out price.
  const graduating = tradeEvents[3];
  assert.equal(graduating.graduated, true);
  assert.equal(BigInt(Math.round(f.nativeToGraduate * 1e9)), BigInt(graduating.sui_amount) + BigInt(graduating.fee));
  assert.equal(L.suiNativeToGraduate(stateOf(before), 100n), BigInt(graduating.sui_amount) + BigInt(graduating.fee));
});

test("balances are the spendable coin balances the PTBs can use", async () => {
  const b = await L.suiBalances(CFG, SENDER, COIN, withAddressBalances(replayFetch()));
  assert.deepEqual({ sui: b.sui.toString(), token: b.token.toString() }, quotes.balances);
  // An address balance (funds outside coin objects) is spendable too, so it counts.
  const ab = await L.suiBalances(CFG, SENDER, COIN, withAddressBalances(replayFetch(), { [L.SUI_COIN_TYPE]: 5n, [COIN]: 7n }));
  assert.deepEqual({ sui: ab.sui - b.sui, token: ab.token - b.token }, { sui: 5n, token: 7n });
  await assert.rejects(L.suiBalances(CFG, "0xnot", COIN, replayFetch()), /not a Sui address/);
});

test("the launchpad state: config for new markets, the pause epoch, and the supply constant", async () => {
  const lp = await L.suiLaunchpadState(CFG, replayFetch());
  assert.equal(lp.id, CFG.launchpadObject);
  assert.equal(lp.initialSharedVersion, "1030585037");
  assert.equal(lp.createFee, 1_000_000n);
  assert.equal(String(lp.feeBps), quotes.launchpadFeeBps);
  assert.equal(lp.paused, false);
  assert.equal(lp.pausedEpoch > 0n, true, "the e2e run paused once, so the epoch is recorded");
  assert.equal(lp.totalSupply, L.SUI_TOTAL_SUPPLY);
  const c = await L.suiLaunchConstants(CFG, replayFetch());
  assert.deepEqual({ decimals: c.decimals, totalSupply: String(c.totalSupply), maxCreateFee: String(c.maxCreateFee) }, quotes.constants);
  assert.equal(c.totalSupply, L.SUI_TOTAL_SUPPLY, "launchpad::total_supply() is the supply the page shows");
  assert.equal(c.maxCreateFee, L.SUI_MAX_CREATE_FEE);
});

test("the currency id is the registry-derived object the e2e run registered", () => {
  assert.equal(L.currencyObjectId(COIN), ARCT2.currency);
  assert.equal(L.currencyObjectId("0x2::sui::SUI"), L.currencyObjectId(`0x${"0".repeat(63)}2::sui::SUI`), "the type is normalized first");
});

test("the coin type is taken only from this package's Market<T>", () => {
  assert.equal(L.marketCoinType(CFG, `${CFG.packageId}::launchpad::Market<${COIN}>`), COIN);
  assert.equal(L.marketCoinType(CFG, `0x3::launchpad::Market<${COIN}>`), null);
  assert.equal(L.marketCoinType(CFG, `0xb1a2759819e190bbf1cbe958631ae93ec150b2c30ebf190f640d66f3f45f3099::launchpad::Market<${COIN}>`), null, "release 1 markets are not this launchpad's");
  assert.equal(L.marketCoinType(CFG, `${CFG.packageId}::launchpad::PendingLaunch<${COIN}>`), null);
  assert.equal(L.marketCoinType(CFG, "garbage"), null);
});

const stateOf = (m) => ({ vN: BigInt(m.v_n), vT: BigInt(m.v_t), realN: BigInt(m.real_n.value), realT: BigInt(m.real_t.value), graduated: m.graduated });
const viewOf = (m) => ({
  market: MARKET, coinType: COIN, name: "ARCT2", symbol: "ARCT2", description: "", iconUrl: "", creator: SENDER, createdAtMs: 0,
  graduated: m.graduated, v_n: m.v_n, v_t: m.v_t, real_n: m.real_n.value, real_t: m.real_t.value, pool_reserve: "0", pool_tokens: "0",
  circulating: m.circulating, burned: m.burned, fee_bps: m.fee_bps, curve_supply: m.curve_supply, total_supply: m.total_supply,
});
