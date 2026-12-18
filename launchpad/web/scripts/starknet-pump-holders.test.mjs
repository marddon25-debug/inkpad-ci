// pump.fun holders in the Holder book (owner 2026-12-12: "group pump.fun holders info from pump.fun itself"):
// detection from on-chain facts, grouping counts, the CSV columns, and fail-soft when pump.fun's API is down.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/starknet/pumpFun.ts");
const D = await import("../lib/starknet/pumpDetect.ts");
const R = await import("../lib/starknet/realTrader.ts");
const { holderCounts } = await import("../lib/starknet/holderCounts.ts");
const { holderReportCsv } = await import("../lib/starknet/holderReport.ts");
const { filterRows } = await import("../lib/starknet/holderPnl.ts");

const canon = (a) => "0x" + BigInt(a).toString(16);
const TOK = "0x05024cc1a8db991e8f2d232bf941261dc07d5b1f85279ea99c1bd3891a63cedd"; // STARKPerps
const RELAYER = "0x02ca20c433ba4e18012144c0e1a9def285bda1626929cde36a9cb7bb4924e446";
const OWNER = "0x0002ae841dfc5cb3d15b66fb2a0b9673a862c5bd4f60e130df76e3e5a55c39f3"; // owner's pump.fun account (not deployed)
const OWNER_EVM = "0x5023c546f824b94e6e5f2e311e4d95e108aef215";
const DEPLOYED = "0x044d0fc8479c1ddfbd2456df38df05558a018f8da157ff7dfc8718be4b2340a5"; // a deployed PumpKeyAccount (measured)
const NOW = 1_800_000_000;
const row = (x) => ({ address: "0xa", balance: 10, pct: 1, kind: "wallet", bought: 10, sold: 0, buys: 1, sells: 0, investedUsd: 5, investedStrk: null, soldUsd: null, avgEntryUsd: 0.5, entryMcapUsd: null, costUsd: 5, boughtHeld: 10, realizedUsd: 0, receivedTokens: 0, received: false, receivedOnly: false, allocation: 0, firstBuy: NOW - 60, since: NOW - 60, firstTrade: NOW - 60, lastTrade: NOW - 60, reentries: 0, ...x });

test("detection: PumpKeyAccount class, or a pump.fun trade of the token (the measured STARKPerps buy fixture)", () => {
  assert.equal(P.pumpHow({ classHash: "0x6d56db9771759b984ccac52e737641c9d670b10787d1835cbd6bc6f860ce72e" }), "class");
  assert.equal(P.pumpHow({ classHash: P.PUMP_KEY_ACCOUNT_CLASS }), "class");
  assert.equal(P.pumpHow({ classHash: "0x5b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564" }), null, "an OpenZeppelin account (the relayer's class) is not pump.fun's");
  assert.equal(P.pumpHow({ classHash: null }), null, "not deployed and no pump.fun trade: unknown, not tagged");
  assert.equal(P.pumpHow({ classHash: null, viaPump: true }), "trade", "an undeployed account named by the DepositPool");
  // the measured receipt: realTrader re-attributes to the owner's account via pump.fun; that row tags it
  const events = JSON.parse(readFileSync(new URL("./fixtures/starkperps-pumpfun-buy.json", import.meta.url), "utf8"));
  const r = R.realTrader(events, TOK, "buy", RELAYER);
  const trades = [{ trader: r.trader, via: r.via }, { trader: RELAYER, via: "pump.fun" }, { trader: "0xbeef" }, { trader: "0xcafe", via: "AVNU" }];
  const set = P.pumpTraders(trades, canon, (a) => R.isIntermediary(a));
  assert.deepEqual([...set], [canon(OWNER)], "the buyer, never the relayer, never a non-pump.fun row");
});

test("detection: the DepositPool's own events name undeployed accounts (fixture), only for this token", () => {
  const events = JSON.parse(readFileSync(new URL("./fixtures/starkperps-pumpfun-buy.json", import.meta.url), "utf8"));
  assert.deepEqual([...P.pumpPartiesOf(events, TOK)], [canon(OWNER)]);
  assert.equal(P.pumpPartiesOf(events, "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779").size, 0, "another token's event");
  const forged = events.map((e) => ({ ...e, from_address: "0x1234" }));
  assert.equal(P.pumpPartiesOf(forged, TOK).size, 0, "the same event from any other contract is not pump.fun's");
  assert.equal(P.pumpHow({ classHash: null, poolEvent: true }), "pool");
  assert.equal(P.pumpHow({ classHash: "0x5b4b537eaa2399e3aa99c4e2e0208ebd6c71bc1467938cd52c798c601e43564", poolEvent: false }), null);
});

test("class cache: each account read once, 'not deployed' kept, unanswered retried, a throwing reader never throws", async () => {
  let calls = 0, asked = [];
  const c = D.makeClassCache(async (a) => { calls++; asked.push(...a); return a.map((x) => (canon(x) === canon(DEPLOYED) ? P.PUMP_KEY_ACCOUNT_CLASS : canon(x) === canon(OWNER) ? null : undefined)); });
  await c.fill([DEPLOYED, OWNER, "0x123"]);
  await c.fill([DEPLOYED, OWNER, "0x123"]);
  assert.equal(c.get(DEPLOYED), canon(P.PUMP_KEY_ACCOUNT_CLASS));
  assert.equal(c.get(OWNER), null);
  assert.equal(c.get("0x123"), undefined);
  assert.equal(calls, 2);
  assert.deepEqual(asked.slice(3), [canon("0x123")], "the second fill asks only the unanswered one");
  const bad = D.makeClassCache(async () => { throw new Error("rpc down"); });
  await bad.fill([DEPLOYED]);
  assert.equal(bad.get(DEPLOYED), undefined);
});

test("profile: pump.fun's public answer -> username + linked wallets (the owner's pair), padded 64-hex lookup", async () => {
  const urls = [];
  const body = { address: OWNER, username: "0xvault", canonical_evm_wallet: "0x5023c546F824b94e6E5f2E311E4d95E108AeF215", canonical_svm_wallet: "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", bio: "x" };
  const c = D.makeProfileCache(async (u) => { urls.push(u); return { ok: true, status: 200, json: async () => body }; });
  await Promise.all([c.fill([canon(OWNER)]), c.fill([OWNER])]);
  assert.equal(urls.length, 1, "coalesced: one request per address");
  assert.equal(urls[0], "https://frontend-api-v3.pump.fun/users/" + OWNER);
  const p = c.get(OWNER);
  assert.deepEqual(p, { username: "0xvault", evm: OWNER_EVM, svm: "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe" });
  assert.equal(P.pumpLabel({ how: "trade", ...p }), "pump.fun: @0xvault, EVM 0x5023…f215, SOL GvTGoG…DhTe");
  await c.fill([OWNER]);
  assert.equal(urls.length, 1, "cached for the hour");
  assert.equal(P.parsePumpProfile({ ...body, address: DEPLOYED }, OWNER), null, "another account's profile is not this one's");
  assert.deepEqual(P.parsePumpProfile({ address: OWNER, username: "<script>" }, OWNER), {}, "odd values dropped");
});

test("fail-soft: API down, 500, or hanging past the timeout -> no profile, fast, cached briefly", async () => {
  let n = 0;
  const down = D.makeProfileCache(async () => { n++; throw new Error("ECONNREFUSED"); });
  await down.fill([OWNER]);
  assert.equal(down.get(OWNER), null);
  await down.fill([OWNER]);
  assert.equal(n, 1, "a failure is not asked again on every build");
  const e500 = D.makeProfileCache(async () => ({ ok: false, status: 503, json: async () => ({}) }));
  await e500.fill([OWNER]);
  assert.equal(e500.get(OWNER), null);
  const hang = D.makeProfileCache((u, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("timeout")))), { timeoutMs: 50 });
  const t0 = Date.now();
  await hang.fill([OWNER, DEPLOYED], 80);
  assert.ok(Date.now() - t0 < 1000, "the book never waits past the hard timeout");
  assert.equal(P.pumpLabel({ how: "class" }), "pump.fun", "no profile: the pill alone");
});

test("grouping: counts strip, pump.fun filter chip, mini-summary and CSV columns", () => {
  const tag = { how: "trade", username: "0xvault", evm: OWNER_EVM };
  const rows = [
    row({ address: OWNER, balance: 32_100_000, pct: 3.21, investedUsd: 247, costUsd: 247, boughtHeld: 32_100_000, pumpFun: tag }),
    row({ address: DEPLOYED, balance: 0, exited: true, sells: 1, sold: 10, realizedUsd: 2, boughtHeld: 0, costUsd: null, pumpFun: { how: "class" } }),
    row({ address: "0xb", balance: 50 }),
    row({ address: "0xf00", kind: "pool", pumpFun: { how: "class" } }),
  ];
  const c = holderCounts(rows, { key: canon, mine: new Set(), insiders: new Set(), nowSec: NOW });
  assert.equal(c.pumpNow, 1);
  assert.equal(c.pumpExited, 1);
  const kept = filterRows(rows, { mine: new Set(), insiders: new Set(), hideOurs: false, hideReceived: false, hideContracts: false, pumpOnly: true, minBalance: 0, minInvestedUsd: 0, key: canon });
  assert.deepEqual(kept.map((r) => r.address), [OWNER, DEPLOYED, "0xf00"]);
  const s = P.pumpSummary(rows, 1e-5, 1e9);
  assert.equal(s.holders, 1);
  assert.equal(s.exited, 1);
  assert.equal(s.held, 32_100_000);
  assert.ok(Math.abs(s.heldPct - 3.21) < 1e-9);
  assert.equal(s.investedUsd, 252);
  assert.ok(Math.abs(s.totalUsd - (321 - 247 + 2)) < 1e-6);
  const csv = holderReportCsv(rows, { token: TOK, priceUsd: 1e-5, nowSec: NOW, key: canon, mine: new Set(), insiders: new Set() }).trim().split("\n");
  assert.match(csv[1], /,reentries,pump_fun,pump_fun_user,pump_fun_evm,pump_fun_solana$/);
  const own = csv.find((l) => l.includes(OWNER));
  assert.match(own, /pump\.fun/);
  assert.match(own, /,pump\.fun trade,0xvault,0x5023c546f824b94e6e5f2e311e4d95e108aef215,$/);
  assert.match(csv.find((l) => l.includes(DEPLOYED)), /,account class,,,$/);
  assert.match(csv.find((l) => l.includes(",0xb,")), /,,,,$/);
});

test("wiring: the holder book tags rows from pumpAccounts; the panel shows the pill, chip, count and summary", () => {
  const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
  const hb = read("lib/server/starknet/holderBook.ts");
  assert.match(hb, /await pumpTags\(rows\.filter\(\(r\) => r\.kind === "wallet"\)/);
  assert.match(hb, /hex, \{ token, fromBlock \}\)/);
  assert.match(hb, /\.catch\(\(\) => new Map\(\)\)/);
  const ui = read("components/bundle/DeskHolders.tsx");
  for (const m of ["data-pump-fun", "data-pump-fun-profile", "data-pump-summary", '"pump.fun holders", "pumpfun"', 'cell("pump.fun holders"']) assert.ok(ui.includes(m), m);
  const pa = read("lib/server/starknet/pumpAccounts.ts");
  assert.match(pa, /snBackground/);
  assert.doesNotMatch(pa, /aggregator|swap"|router"|prices|outputValue/);
});
