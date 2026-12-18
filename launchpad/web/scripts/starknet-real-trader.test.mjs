// Real wallets only (owner 2026-12-12: "real addresses not a bridge or proxy or something"): a Starknet swap's trader is
// the end wallet, never a relayer / router / paymaster / pool it went through. lib/starknet/realTrader.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const R = await import("../lib/starknet/realTrader.ts");
const L = await import("../lib/tapeLegs.ts");
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const TR = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
const TOK = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd"; // STARKPerps (keys layout)
const OLD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779"; // STARKPAD (data layout)
const EKUBO = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
const EKR = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
const AVNU = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
const OURS = "0x03481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee";
const PAYM = "0x0127021a1b5a52d3174c2ab077c2b043c80369250d29428cee956d76ee51584f";
const PUMP_RELAYER = "0x02ca20c433ba4e18012144c0e1a9def285bda1626929cde36a9cb7bb4924e446";
const PUMP_POOL = "0x01a1f406c0d47ac495db3bb3d79d3cc7be8df12f6d4b89efcaea09b53dab0501";
const USER = "0x0002ae841dfc5cb3d15b66fb2a0b9673a862c5bd4f60e130df76e3e5a55c39f3";
const tk = (from, to, amt, token = TOK) => ({ from_address: token, keys: [TR, from, to], data: ["0x" + BigInt(amt).toString(16), "0x0"] });
const td = (from, to, amt, token = OLD) => ({ from_address: token, keys: [TR], data: [from, to, "0x" + BigInt(amt).toString(16), "0x0"] });

test("the measured pump.fun buy (STARKPerps tx 0x4f12ad54…): the buyer's own account, via pump.fun, never the relayer", () => {
  const events = JSON.parse(readFileSync(new URL("./fixtures/starkperps-pumpfun-buy.json", import.meta.url), "utf8"));
  const r = R.realTrader(events, TOK, "buy", PUMP_RELAYER);
  assert.equal(r.trader, pad(USER));
  assert.equal(r.via, "pump.fun");
  assert.notEqual(r.trader, pad(PUMP_RELAYER));
});

test("router multi-hop: Ekubo -> Ekubo router -> AVNU -> our router -> wallet is the wallet's buy", () => {
  const W = "0xabc";
  const ev = [tk(EKUBO, EKR, 500), tk(EKR, AVNU, 500), tk(AVNU, OURS, 500), tk(OURS, W, 500)];
  const r = R.realTrader(ev, TOK, "buy", W);
  assert.equal(r.trader, pad(W));
  assert.equal(r.via, "AVNU");
});

test("paymaster-sent sell: the token's source, not the paymaster that sent the tx (data layout too)", () => {
  const W = "0xbeef";
  const ev = [td(W, AVNU, 900), td(AVNU, EKUBO, 900)];
  const r = R.realTrader(ev, OLD, "sell", PAYM);
  assert.equal(r.trader, pad(W));
  assert.equal(r.via, "AVNU paymaster");
});

test("a contract the tokens only pass through is never the trader; the largest net receiver wins", () => {
  const W = "0x111", FEE = "0x222", HOP = "0x333";
  const ev = [tk(EKUBO, HOP, 1000), tk(HOP, W, 990), tk(HOP, FEE, 10)];
  assert.equal(R.realTrader(ev, TOK, "buy", W).trader, pad(W));
});

test("no wallet moved (tokens still in the pool contract): pump.fun's own SwapForwarded names the buyer", () => {
  const ev = [tk(EKUBO, PUMP_POOL, 1000), { from_address: PUMP_POOL, keys: ["0x" + R.PUMP_SWAP_FORWARDED.toString(16), "0x77", USER], data: [TOK, "0x3e8", "0x0"] }];
  const r = R.realTrader(ev, TOK, "buy", PUMP_RELAYER);
  assert.equal(r.trader, pad(USER));
  assert.equal(r.via, "pump.fun");
  // another token's event is not this trade's
  assert.equal(R.pumpParty(ev, OLD, "buy"), null);
});

test("nothing names a wallet and the sender is a relayer: unknown, never the relayer", () => {
  const r = R.realTrader([tk(EKUBO, AVNU, 5)], TOK, "buy", PUMP_RELAYER);
  assert.equal(r.trader, null);
  assert.equal(r.via, "pump.fun");
  // a plain wallet sender with no transfer read stays the trader
  assert.equal(R.realTrader([], TOK, "buy", "0x999").trader, pad("0x999"));
});

test("intermediaries are flagged; a wallet is not", () => {
  for (const a of [EKUBO, EKR, AVNU, OURS, PAYM, PUMP_POOL, PUMP_RELAYER]) assert.ok(R.isIntermediary(a), a);
  assert.ok(R.isIntermediary(pad(PUMP_RELAYER)));
  assert.ok(!R.isIntermediary(USER));
  assert.ok(R.needsRealTrader({ trader: PUMP_RELAYER }) && R.needsRealTrader({ trader: "0x0" }) && !R.needsRealTrader({ trader: USER }));
});

test("never double-counted: a re-attributed launch-read row beside the market read's row of the same tx counts once", () => {
  // the launch read stored the relayer (pool-less); the market read stored the user (pool-tagged): one row, the user's
  const launchRow = { time: 1, side: "buy", priceUsd: 7.5e-6, tokenAmount: 16_444_896.9, quoteAmount: 6000, valueUsd: 123.56, trader: pad(USER), via: "pump.fun", txHash: "0x4f12" };
  const marketRow = { ...launchRow, txHash: "0x04f12", pool: `${TOK}:0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d:0x1` };
  const rows = L.oneRowPerSwap([launchRow, marketRow]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].trader, pad(USER));
  // the same leg reached twice under the re-attributed wallet merges once, not summed
  const twice = L.oneRowPerSwap([launchRow, { ...launchRow }]);
  assert.equal(twice.length, 1);
  assert.equal(twice[0].tokenAmount, launchRow.tokenAmount);
});

test("wiring: the launch read, the market read, the tape guard and the holder book all use the end wallet", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  assert.match(read("lib/server/starknet/tape.ts"), /realTrader\(rc\.events, l\.token, side, bodies\[i\]\?\.sender_address/);
  assert.doesNotMatch(read("lib/server/starknet/tape.ts"), /trader: "0x" \+ BigInt\(bodies\[i\]\?\.sender_address/);
  assert.match(read("lib/server/starknet/market.ts"), /realTrader\(rc\.events, token, r\.side, null\)/);
  assert.match(read("lib/server/tradeIndexer.ts"), /realTradersNow\(tok, rows/);
  const hb = read("lib/server/starknet/holderBook.ts");
  assert.match(hb, /await realTradersResolved\(token, stored\.trades\)/);
  assert.match(hb, /filter\(\(x\) => !isIntermediary\(x\.trader\)\)/);
});
