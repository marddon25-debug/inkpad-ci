#!/usr/bin/env node
// RECORDS the Sui testnet responses the sui-launchpad-*.test.mjs suites replay offline.
//
//   node --experimental-strip-types scripts/sui-launchpad-record.mjs
//
// READ-ONLY: GraphQL queries and simulations (dry runs) against Sui testnet. Nothing is signed or
// submitted, no key is read. Every request the app's own code sends (lib/move/suiLaunchpad.ts) is
// captured with its exact body, so a test that replays it proves the parser against what the chain
// really answered, and fails loudly ("unrecorded request") if the code starts asking something else.
import { register } from "node:module";
import { writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/move/suiLaunchpad.ts");
const template = await import("@mysten/move-bytecode-template");
const { Transaction } = await import("@mysten/sui/transactions");

const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(here, "fixtures", "sui-launchpad");
mkdirSync(OUT, { recursive: true });

// Release 2 (contracts/sui/pad_launch/frontend.json). Release 1 (0xb1a2…) is superseded.
export const CFG = {
  network: "testnet", graphqlUrl: "https://graphql.testnet.sui.io/graphql", rpcUrl: "https://sui-testnet-rpc.publicnode.com",
  packageId: "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687",
  launchpadObject: "0xb51e9104a3e113a9c07fc3f34209a9b93ef759e263d1d2a59c5db5a214b99714", decimals: 6, nativeDecimals: 9,
};
const MARKET = "0x2bdade7c1d829755d6917668e136f4097a81ca8a8b1123c96a660e12f9634546";
const COIN = "0x2d87cf6dfb114d4a00e6855da6f997df0e626af11b908b6faef176a54da03f35::arct2::ARCT2";
const SENDER = "0xc645c49715d1d45b5c1054c5a9c8c15f03396b40775cad30854a7eeee4786a64";
const CONSUMED_PENDING = "0x002e07caac4f6538f785bf50867714792dc1ab8a5cc950eefe28a4f9af3c3da6"; // ARCT2's PendingLaunch, consumed by create
const E2E = {
  publishToken: "FfjurzcHipCT2Mc118A9xcquXc9KasaopaNQQsCMHiz1", pause: "CJ8SzFhi9HQdpoBwaAVKay3NJSXjWFsAnbAVPsVubMdx",
  createPtb: "9r2SBPipegr7EwCf3sYn16PQwHJFPpAWtKGLm7r12q7K", unpauseRaiseFee: "3WSANbhDzpX1x4hKPvop2UT9hFUnvHfwcHFg4vDzCwZk",
  buy: "C3UasRVtBGU6oDtLLbPz6JPc97r9vJnGT4eW6jojwei6", sell: "GTEx3cJH8zWNipVQd29t9RCqFTr63sP7FmxZMAVKUiee",
  graduatingBuy: "12v5Jp9jxgmfWVBsBEeBTCw1uiAQkNmcfGox3uxtNfKp", poolBuy: "9eYYsNYFfdaFneEx9289dwTucj1nuxzbvuS9BDqNHTvH",
  poolSell: "14k52ZHtWyAYodUVmxd85HDFUPhkAK4cr4yUwUQZa7pq",
};
export const BUY_AMOUNTS = [1n, 99n, 100n, 101n, 1_000n, 10_000_000n, 123_456_789n, 5_000_000_000n, 10n ** 18n, (1n << 64n) - 1n];
export const SELL_AMOUNTS = [1n, 20n, 1_000n, 1_000_000_000n, 453_839_421_303_763n, 542_495_892_067_691n, 10n ** 18n, 10n ** 19n];

const requests = [];
async function recording(url, init) {
  const response = await fetch(url, init);
  const text = await response.text();
  requests.push({ body: String(init?.body ?? ""), status: response.status, response: JSON.parse(text) });
  return new Response(text, { status: response.status, headers: { "content-type": "application/json" } });
}
async function gql(query, variables) {
  const r = await fetch(CFG.graphqlUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}
const big = (x) => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === "bigint" ? v.toString() : v)));

// ---- 1. the app's reads, quotes and dry runs, exactly as lib/move/suiLaunchpad.ts sends them ----
let attempt = 0;
let quotes;
for (;;) {
  requests.length = 0;
  const markets = await L.suiMarkets(CFG, recording);
  const one = await L.suiMarket(CFG, MARKET, recording);
  const ctx = await L.suiTradeContext(CFG, MARKET, COIN, recording);
  const buys = [];
  for (const p of BUY_AMOUNTS) buys.push(big({ payment: p, ...(await L.quoteBuy(CFG, ctx, p, recording).catch((e) => ({ error: e.message }))) }));
  const sells = [];
  for (const a of SELL_AMOUNTS) sells.push(big({ amount: a, ...(await L.quoteSell(CFG, ctx, a, recording).catch((e) => ({ error: e.message }))) }));
  const balances = await L.suiBalances(CFG, SENDER, COIN, recording);
  const status = await L.suiLaunchStatus(CFG, { pendingLaunchId: CONSUMED_PENDING, coinType: COIN }, recording);
  const constants = await L.suiLaunchConstants(CFG, recording);
  const launchpad = await L.suiLaunchpadState(CFG, recording);
  // Dry runs with the gas logic: a buy, a sell and a publish (the wallet would be asked to sign these bytes).
  const market = { objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion };
  const qb = await L.quoteBuy(CFG, ctx, 10_000_000n, recording);
  const bounds = L.suiBuyBounds(qb, 100);
  const buyTx = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, ...bounds, burnRemainder: qb.graduates ? ctx.currency : null });
  const buy = await L.prepareSuiTx(CFG, buyTx, { sender: SENDER, spend: bounds.payment, fetchImpl: recording });
  const qs = await L.quoteSell(CFG, ctx, 1_000_000_000n, recording);
  const sellTx = await L.buildSellTx(CFG, { coinType: COIN, sender: SENDER, market, amount: 1_000_000_000n, minSuiOut: L.suiSellMin(qs, 100) }, recording);
  const sell = await L.prepareSuiTx(CFG, sellTx, { sender: SENDER, spend: 0n, fetchImpl: recording });
  // Buys the chain must refuse before a wallet sees them: a minimum it cannot meet (ESlippage), and a
  // spend limit below what the buy spends (EMaxSuiIn).
  const greedyTx = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, payment: bounds.payment, minTokensOut: qb.tokensOut * 2n, maxSuiIn: bounds.maxSuiIn });
  const refused = await L.prepareSuiTx(CFG, greedyTx, { sender: SENDER, spend: bounds.payment, fetchImpl: recording }).then(() => null, (e) => e.message);
  if (!refused) throw new Error("the greedy buy was not refused");
  const cappedTx = L.buildBuyTx(CFG, { coinType: COIN, sender: SENDER, market, payment: bounds.payment, minTokensOut: bounds.minTokensOut, maxSuiIn: bounds.payment - 1n });
  const refusedMax = await L.prepareSuiTx(CFG, cappedTx, { sender: SENDER, spend: bounds.payment, fetchImpl: recording }).then(() => null, (e) => e.message);
  if (!refusedMax) throw new Error("the over-limit buy was not refused");
  const meta = { symbol: "SIMX", name: "Simulated Launch", description: "read-only simulation", iconUrl: "https://example.com/simx.png" };
  const { tx: pubTx } = L.publishTokenTx(CFG, template, meta, SENDER);
  const publish = await L.prepareSuiTx(CFG, pubTx, { sender: SENDER, spend: 0n, fetchImpl: recording });
  // The market must not have moved while recording, or the quotes would describe two states.
  const after = await L.suiTradeContext(CFG, MARKET, COIN);
  if (after.market.version === ctx.market.version) {
    quotes = { marketVersion: ctx.market.version, feeBps: ctx.market.feeBps.toString(), launchpadFeeBps: launchpad.feeBps.toString(), buys, sells, markets: markets.length, one: one.market,
      balances: big(balances), status: big({ market: status.market, pending: status.pending, currency: status.currency }), constants: big(constants),
      prepared: { buy: { budget: String(buy.budget), bytes: Buffer.from(buy.bytes).toString("base64") }, sell: { budget: String(sell.budget), bytes: Buffer.from(sell.bytes).toString("base64") }, publish: { budget: String(publish.budget), bytes: Buffer.from(publish.bytes).toString("base64") } },
      publishMeta: meta, refusedBuy: refused, refusedMaxSuiIn: refusedMax };
    break;
  }
  if (++attempt > 3) throw new Error("the market kept changing while recording");
}
writeFileSync(path.join(OUT, "graphql-recording.json"), JSON.stringify({ recordedAt: new Date().toISOString(), network: CFG.network, graphqlUrl: CFG.graphqlUrl, requests }, null, 1) + "\n");
writeFileSync(path.join(OUT, "quotes.json"), JSON.stringify({ recordedAt: new Date().toISOString(), market: MARKET, coinType: COIN, sender: SENDER, ...quotes }, null, 1) + "\n");

// ---- 2. the e2e run's history: every executed trade with the market state before it ----
const versions = (await gql(`query($a:SuiAddress!){objectVersions(address:$a,first:50){nodes{version previousTransaction{digest} asMoveObject{contents{bcs}}}}}`, { a: MARKET })).objectVersions.nodes;
const txs = {};
for (const [name, digest] of Object.entries(E2E)) {
  const t = (await gql(`query($d:String!){transaction(digest:$d){digest transactionBcs effects{status timestamp checkpoint{sequenceNumber} events{nodes{contents{type{repr} bcs}}}}}}`, { d: digest })).transaction;
  txs[name] = { digest: t.digest, transactionBcs: t.transactionBcs, status: t.effects.status, timestamp: t.effects.timestamp, checkpoint: t.effects.checkpoint.sequenceNumber,
    events: t.effects.events.nodes.map((n) => ({ type: n.contents.type.repr, bcs: n.contents.bcs })) };
}
// Where the registry's Receiving<Currency<ARCT>> and the PendingLaunch stood when the create PTB ran.
const createData = Transaction.from(txs.createPtb.transactionBcs).getData();
writeFileSync(path.join(OUT, "e2e-history.json"), JSON.stringify({
  recordedAt: new Date().toISOString(), market: MARKET, coinType: COIN, sender: SENDER, feeBps: "100",
  marketVersions: versions.map((v) => ({ version: String(v.version), previousTransaction: v.previousTransaction.digest, bcs: v.asMoveObject.contents.bcs })),
  transactions: txs, createInputs: createData.inputs,
}, null, 1) + "\n");
console.log(JSON.stringify({ requests: requests.length, marketVersion: quotes.marketVersion, transactions: Object.keys(txs).length, versions: versions.length }));
