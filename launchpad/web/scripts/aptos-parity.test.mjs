#!/usr/bin/env node
// APTOS ⇄ ARC PARITY (2026-10-27): the live tape reader, the multi-wallet bundle math, the owner publish path, the
// order rules and the fast confirm. Fixtures are REAL devnet reads of the v3 package (scripts/fixtures/
// aptos-v3-devnet.json: the launch transaction, the Market resource and on-chain quote_sell / quote_buy answers).
// Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const Live = await import("../lib/move/aptosLive.ts");
const WB = await import("../lib/move/aptosWalletBundle.ts");
const B = await import("../lib/move/aptosBundle.ts");
const L = await import("../lib/move/aptosLaunchpad.ts");
const O = await import("../lib/aptos/ownerAdmin.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = JSON.parse(readFileSync(path.join(here, "fixtures/aptos-v3-devnet.json"), "utf8"));
const pub = JSON.parse(readFileSync(path.join(here, "../lib/generated/aptos-launchpad-publish.json"), "utf8"));
const cfg = { rpcUrl: "https://api.devnet.aptoslabs.com/v1", moduleAddress: fx.module, module: "launchpad", decimals: 6, nativeDecimals: 8, abi: "v3" };
const b = (x) => BigInt(String(x));
function live() {
  const [g, vN, vT, realN, realT, poolNative, poolTokens] = fx.marketState;
  const p = fx.marketParams;
  return { graduated: g === true, vN: b(vN), vT: b(vT), realN: b(realN), realT: b(realT), poolNative: b(poolNative), poolTokens: b(poolTokens), creator: L.aptosAddress(p[0]), poolSupply: b(p[5]), graduationFee: b(p[6]), feeBps: b(p[9]) };
}

test("Market resource → live state (trades counter, reserves) and spot", () => {
  const s = Live.aptosMarketState(fx.marketResource);
  assert.equal(s.trades, 1n);
  assert.equal(s.vN, b(fx.marketState[1]));
  assert.equal(s.vT, b(fx.marketState[2]));
  assert.equal(s.creator, L.aptosAddress(fx.module));
  const spot = Live.aptosSpot(s, 6, 8);
  assert.ok(Math.abs(spot - (Number(s.vN) / 1e8) / (Number(s.vT) / 1e6)) < 1e-18);
  assert.equal(Live.aptosMarketState({ foo: 1 }), null);
  assert.equal(Live.aptosMarketResource(cfg, fx.token), `/accounts/${fx.token}/resource/${fx.module}::launchpad::Market`);
});

test("the launch transaction's Trade rows read exactly as the server tape reads them", () => {
  const rows = Live.aptosTradeRowsFromTx(cfg, fx.token, fx.createTx);
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.isBuy, true);
  assert.equal(r.hash, fx.createTx.hash);
  assert.equal(r.trader, L.aptosAddress(fx.module));
  // the opening buy was 0.05 APT gross; the curve state after it is the market's
  assert.equal(r.nativeAmount, 5_000_000n);
  assert.equal(r.vN, b(fx.marketState[1]));
  // a different token's events are ignored; a failed tx has none
  assert.equal(Live.aptosTradeRowsFromTx(cfg, "0x1234", fx.createTx).length, 0);
  assert.equal(Live.aptosTradeRowsFromTx(cfg, fx.token, { ...fx.createTx, success: false }).length, 0);
  const t = Live.aptosCommittedTrades(cfg, fx.token, fx.createTx);
  assert.equal(t.length, 1);
  assert.equal(t[0].txHash, fx.createTx.hash);
  assert.equal(t[0].venue, "curve");
});

test("a broadcast row is drawn from the quote and keyed by the hash", () => {
  const row = Live.aptosPendingTrade({ side: "buy", native: 10_000_000n, tokens: 184_606_981_729_117n, trader: "0x1", hash: "0xab", decimals: 6, nativeDecimals: 8, graduated: false, nowMs: 1_700_000_000_000 });
  assert.equal(row.txHash, "0xab");
  assert.equal(row.time, 1_700_000_000);
  assert.ok(Math.abs(row.priceBase - 0.1 / 184_606_981.729117) < 1e-15);
  assert.equal(Live.aptosPendingTrade({ side: "sell", native: 0n, tokens: 1n, trader: "0x1", hash: "0x", decimals: 6, nativeDecimals: 8, graduated: false }), null);
});

test("BundleBuy recipients come from the transaction's own events (DEV/BUNDLE disclosure)", () => {
  const tx = { success: true, events: [
    { type: `${fx.module.replace(/^0x0*/, "0x")}::launchpad::BundleBuy`, data: { token: fx.token, payer: "0xc0ffee", recipient: "0xbeef", native_amount: "1", token_amount: "1" } },
    { type: `${fx.module}::launchpad::BundleBuy`, data: { token: "0x99", payer: "0xc0ffee", recipient: "0xdead" } },
  ] };
  assert.deepEqual(Live.aptosBundleRecipients(cfg, fx.token, tx), [{ payer: L.aptosAddress("0xc0ffee"), recipient: L.aptosAddress("0xbeef") }]);
});

test("sell replay == the chain's quote_sell, to the octa (curve)", () => {
  for (const [amt, [out, fee]] of Object.entries(fx.quoteSell)) {
    const r = WB.aptosReplaySells(live(), [b(amt)]).legs[0];
    assert.equal(r.nativeOut, b(out), `out for ${amt}`);
    assert.equal(r.fee, b(fee), `fee for ${amt}`);
  }
});

test("buy replay == the chain's quote_buy, to the base unit (incl. the sell-out leg)", () => {
  for (const [amt, [tokens, fee, used]] of Object.entries(fx.quoteBuy)) {
    const r = B.aptosReplayBuys(live(), 0n, [b(amt)]).legs[0];
    assert.equal(r.tokensOut, b(tokens), `tokens for ${amt}`);
    assert.equal(r.grossUsed, b(used), `used for ${amt}`);
    assert.equal(r.fee, b(fee), `fee for ${amt}`);
  }
});

test("each leg's minimum holds in ANY order the chain runs the legs", () => {
  const amounts = [3_000_000n, 1_000_000n, 7_000_000n, 2_000_000n];
  const q = WB.aptosLegQuotes("buy", live(), amounts, 0);
  // every permutation: each leg receives at least its worst-case figure
  const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((p) => [x, ...p])));
  for (const order of perms([0, 1, 2, 3])) {
    const r = B.aptosReplayBuys(live(), 0n, order.map((i) => amounts[i])).legs;
    order.forEach((i, k) => assert.ok(r[k].tokensOut >= q[i].worst, `leg ${i} at position ${k}`));
  }
  q.forEach((x) => assert.ok(x.best >= x.worst && x.min <= x.worst));
  const sells = [10_000_000_000_000n, 40_000_000_000_000n, 25_000_000_000_000n];
  const qs = WB.aptosLegQuotes("sell", live(), sells, 100);
  for (const order of perms([0, 1, 2])) {
    const r = WB.aptosReplaySells(live(), order.map((i) => sells[i])).legs;
    order.forEach((i, k) => assert.ok(r[k].nativeOut >= qs[i].worst));
  }
  assert.ok(qs.every((x) => x.min === (x.worst * 9_900n) / 10_000n));
  // an app fee lowers a sell floor (it is taken from what the seller receives)
  const qa = WB.aptosLegQuotes("sell", live(), sells, 100, 0n, 50);
  qa.forEach((x, i) => assert.ok(x.worst < qs[i].worst));
});

test("keys: 0x-hex, bare hex and AIP-80 parse; anything else is refused", () => {
  const h = "11".repeat(32);
  assert.equal(WB.aptosKeyHex(`0x${h}`), `0x${h}`);
  assert.equal(WB.aptosKeyHex(h.toUpperCase()), `0x${h}`);
  assert.equal(WB.aptosKeyHex(`ed25519-priv-0x${h}`), `0x${h}`);
  assert.equal(WB.aptosKeyHex("0x1234"), null);
  assert.equal(WB.aptosKeyHex("0x" + "1".repeat(40)), null);
  assert.equal(WB.aptosPortion(1001n, 100), 1001n);
  assert.equal(WB.aptosPortion(1000n, 25), 250n);
});

test("owner publish: the patched bytes == a direct compile for that address (probe compiled by aptos CLI 9.5.0)", () => {
  // sha256 over the code hex of `aptos move build-publish-payload --named-addresses pad=PROBE` (2026-10-29,
  // supply cut paid at launch)
  const PROBE = "0x00a1b2c3d4e5f60718293a4b5c6d7e8f9001122334455667788990aabbccddee";
  const DIRECT = "2808c468b1d6cd55fc63ec2096148b3d81e347d4f8d53a05f8140876b5692986";
  const p = O.aptosPublishPayload(pub, PROBE);
  assert.equal(createHash("sha256").update(p.codeHex.join("")).digest("hex"), DIRECT);
  assert.equal(p.function, "0x1::code::publish_package_txn");
  assert.equal(p.functionArguments[1].length, 2);
  assert.equal(createHash("sha256").update(pub.code.join("")).digest("hex"), pub.codeSha256);
  assert.throws(() => O.aptosPublishPayload(pub, ""), /Connect/);
  assert.throws(() => O.aptosPublishPayload(pub, pub.placeholder), /placeholder/);
});

test("owner publish: the registry address and the move-mainnet.json entry", () => {
  // the live devnet deployment: registry_address() view answered 0x89db…5887 for module 0x3ef9…382f
  assert.equal(O.aptosRegistryFor(fx.module), "0x89db51293d096e9ae53a69505bd7e19be78a5dd1b554aae22413770219a85887");
  const e = O.aptosMainnetEntry(fx.module, "0x" + "ab".repeat(32), "2026-10-27T00:00:00.000Z");
  assert.equal(e.abi, "v3");
  assert.equal(e.registryAddress, O.aptosRegistryFor(fx.module));
  // the app accepts exactly this entry as the mainnet config
});

test("owner admin calls keep the module's bounds", async () => {
  const M = await import("../lib/move/mainnet.ts");
  const e = O.aptosMainnetEntry(fx.module, "0x" + "cd".repeat(32));
  const c = M.aptosMainnetConfig(e);
  assert.equal(c.moduleAddress, fx.module);
  assert.equal(c.aptosAbi, "v3");
  const call = O.aptosAdminCall(fx.module, { kind: "feeSplit", platformFeeBps: 100n, creatorFeeBps: 20n });
  assert.equal(call.function, `${fx.module}::launchpad::set_fee_split`);
  assert.deepEqual(call.functionArguments, ["100", "20"]);
  assert.throws(() => O.aptosAdminCall(fx.module, { kind: "feeSplit", platformFeeBps: 601n, creatorFeeBps: 0n }), /6%/);
  assert.throws(() => O.aptosAdminCall(fx.module, { kind: "platformShare", bps: 5001n }), /50%/);
  assert.throws(() => O.aptosAdminCall(fx.module, { kind: "supplyCut", bps: 101n }), /1%/);
  assert.throws(() => O.aptosAdminCall(fx.module, { kind: "treasury", treasury: "0x0" }), /not an Aptos address/);
  assert.deepEqual(O.aptosAdminCall(fx.module, { kind: "paused", paused: true }).functionArguments, [true]);
});

test("confirm: wait_by_hash first, then 250 ms re-asks; a failed tx throws its status", async () => {
  const calls = [];
  let n = 0;
  const f = async (url) => {
    calls.push({ url, at: Date.now() });
    n++;
    if (n < 3) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({ type: "user_transaction", success: true, hash: "0xaa", version: "7", events: [] }), { status: 200 });
  };
  const t0 = Date.now();
  const r = await L.confirmAptosTx("https://x/v1", "0xaa", { fetchImpl: f });
  assert.equal(r.version, "7");
  assert.ok(calls.every((c) => c.url.endsWith("/transactions/wait_by_hash/0xaa")));
  assert.ok(Date.now() - t0 < 1_200, "two 250 ms waits, not 1.5 s ones");
  const bad = async () => new Response(JSON.stringify({ type: "user_transaction", success: false, vm_status: "Move abort: E_SLIPPAGE" }), { status: 200 });
  await assert.rejects(L.confirmAptosTx("https://x/v1", "0xbb", { fetchImpl: bad }), /E_SLIPPAGE/);
});

test("bridge: Circle's Aptos scripts are the recorded bytes; burn / mint arguments are typed for the script", async () => {
  const C = await import("../lib/aptos/cctp.ts");
  const g = JSON.parse(readFileSync(path.join(here, "../lib/generated/aptos-cctp.json"), "utf8"));
  for (const k of ["depositForBurnWithHook", "depositForBurn", "receiveMessage"]) {
    assert.equal(createHash("sha256").update(Buffer.from(g[k].hex.slice(2), "hex")).digest("hex"), g[k].sha256);
    assert.ok(g[k].hex.startsWith("0xa11ceb0b"), "Move bytecode magic");
    // the scripts call Circle's documented mainnet TokenMessengerMinterV2 package
    assert.ok(g[k].hex.includes(g.tokenMessengerMinterPackage.slice(2)));
  }
  assert.equal(C.cctpRecipient32("0x00000000000000000000000000000000000000Ab"), "0x" + "0".repeat(62) + "ab");
  const b = C.aptosBurnScript({ amount: 5_000_000n, destDomain: 26, recipient: "0x1111111111111111111111111111111111111111", maxFee: 20_000n, finality: 1000, forward: true });
  assert.equal(b.functionArguments.length, 8, "8 args after the signer, the last = Circle's forward hook");
  assert.throws(() => C.aptosBurnScript({ amount: 100n, destDomain: 26, recipient: "0x1", maxFee: 100n, finality: 1000, forward: true }), /whole amount/);
  assert.throws(() => C.aptosBurnScript({ amount: 100n, destDomain: 9, recipient: "0x1", maxFee: 0n, finality: 1000, forward: true }), /not a bridge/);
  assert.equal(C.aptosBurnScript({ amount: 5n, destDomain: 0, recipient: "0x1", maxFee: 0n, finality: 2000, forward: false }).functionArguments.length, 7);
  // 10 USDC to Arc: 1% platform fee, Circle forward fee 17,696 (+10%) => at least 9.880534 USDC arrives
  const s = C.aptosOutSplit(10_000_000n, 100, 17_696n);
  assert.deepEqual(s, { fee: 100_000n, burn: 9_900_000n, maxFee: 19_466n, receivesAtLeast: 9_880_534n });
  assert.equal(C.aptosOutSplit(10_000_000n, 0, 17_696n).fee, 0n, "no fee without an Aptos fee wallet");
  assert.throws(() => C.aptosOutSplit(10_000n, 0, 17_696n), /Too small/);
  assert.equal(C.aptosMintScript("0x01", "0x02").functionArguments.length, 2);
});

test("a reset Aptos test network reads as a reset in words, never a 500 'read failed'", async () => {
  const R = await import("../lib/aptos/resetState.ts");
  const n = R.aptosResetVerdict("devnet", 200, 404);
  assert.match(n, /^Aptos devnet was reset, relaunching/);
  assert.equal(R.aptosResetVerdict("devnet", 200, 200), null, "module present: not a reset");
  assert.equal(R.aptosResetVerdict("devnet", 0, 404), null, "node down: an outage, not a reset");
  assert.equal(R.aptosResetVerdict("devnet", 429, 404), null);
  assert.equal(R.aptosResetVerdict("mainnet", 200, 404), null, "mainnet is never 'reset'");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const list = readFileSync(path.join(here, "../app/api/tokens/route.ts"), "utf8");
  assert.match(list, /tokens: \[\], reset: true, notice: reset/, "the list answers empty + the notice");
  const one = readFileSync(path.join(here, "../app/api/token/[address]/route.ts"), "utf8");
  assert.equal((one.match(/aptosResetState\(chain\)/g) || []).length, 2, "token API checks on a failed read and on not-found");
  const page = readFileSync(path.join(here, "../app/(site)/token/[address]/TokenPageClient.tsx"), "utf8");
  assert.match(page, /cfg\.kind === "move"\) return <div[^>]*>\{err\}<\/div>/, "the token page shows the words");
});
