// STARKPad stock route B speed pass (docs/STOCK_ROUTE_B_SPEED.md): every change is web / keeper only, on mocked
// transports. S1 kept wakes, S2 relay-settled wakes, S3 the order view's short cache, S4 relay poll cadence, S6 the
// keeper send's parallel reads + pinned chain id, S7 the Starknet tip cache, S8 fast Layerswap payout reads for sales.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
delete process.env.STARKNET_STOCK_ROUTE_B;
const S = await import("../lib/server/starknet/stockRouteB.ts");
const R = await import("../lib/server/starknet/stockRouteBRelay.ts");
const KV = await import("../lib/server/kv.ts");
const T = await import("../components/starknet/stocks/timeline.ts");
const { createWalletClient, custom, parseAbi, parseTransaction } = await import("viem");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const tick = () => new Promise((r) => setImmediate(r));

// ───────────────────────────── S6: the keeper send ─────────────────────────────

test("S6: nonce, fee and gas estimate are read at once; failures surface in the old order (nonce, fee ceiling, revert)", async () => {
  const started = [];
  const gate = (name, v, fail) => () => { started.push(name); return new Promise((ok, no) => setTimeout(() => (fail ? no(new Error(name)) : ok(v)), 20)); };
  const t0 = Date.now();
  const r = await R.keeperSendReads({ nonce: gate("nonce", 7), fees: gate("fees", { maxFeePerGas: 1n }), estimate: gate("estimate", 100n) }, () => {});
  assert.deepEqual(r, [7, { maxFeePerGas: 1n }, 100n]);
  assert.deepEqual(started, ["nonce", "fees", "estimate"], "all three started before any answered");
  assert.ok(Date.now() - t0 < 55, "one round trip, not three");
  // the fee ceiling wins over a revert in the estimate (it was checked first before)
  await assert.rejects(R.keeperSendReads({ nonce: gate("n", 1), fees: gate("f", { maxFeePerGas: 9n }), estimate: gate("e", 0n, true) }, () => { throw new Error("gas price far above normal"); }), /far above normal/);
  await assert.rejects(R.keeperSendReads({ nonce: gate("n", 1, true), fees: gate("f", {}), estimate: gate("e", 0n, true) }, () => {}), /^Error: n$/);
  await assert.rejects(R.keeperSendReads({ nonce: gate("n", 1), fees: gate("f", {}), estimate: gate("e", 0n, true) }, () => {}), /^Error: e$/);
  // an unreadable fee is null, as before (estimateFeesPerGas().catch(() => null))
  let seen;
  assert.deepEqual(await R.keeperSendReads({ nonce: gate("n", 1), fees: gate("f", 0, true), estimate: gate("e", 5n) }, (f) => { seen = f; }), [1, null, 5n]);
  assert.equal(seen, null);
});

test("S6: with chainId given viem signs for Robinhood Chain (4663) and sends with ONE round trip (no eth_fillTransaction / eth_chainId)", async () => {
  const calls = [];
  let raw;
  const transport = custom({ request: async ({ method, params }) => { calls.push(method); if (method === "eth_sendRawTransaction") { raw = params[0]; return `0x${"ab".repeat(32)}`; } throw new Error(`unexpected ${method}`); } });
  const account = privateKeyToAccount(generatePrivateKey());
  await createWalletClient({ account, transport }).writeContract({ chain: null, chainId: 4663, address: "0x0000000000000000000000000000000000000001", abi: parseAbi(["function f(uint256)"]), functionName: "f", args: [1n], value: 0n, nonce: 5, gas: 100_000n, maxFeePerGas: 10n, maxPriorityFeePerGas: 1n });
  assert.deepEqual(calls, ["eth_sendRawTransaction"]);
  assert.equal(parseTransaction(raw).chainId, 4663);
  const rl = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(rl, /chain: null, chainId: RH_CHAIN_ID, address: p\.address/);
  assert.match(rl, /const \[n, fees, est\] = await keeperSendReads\(/);
  // still under the send lease and the kill switches, in that order
  assert.ok(rl.indexOf("const no = await sendRefused();") < rl.indexOf("await keeperSendReads("));
});

// ───────────────────────────── S7: the Starknet relayer's tip ─────────────────────────────

test("S7: the tip is read once per SN_TIP_FRESH_MS, refreshed in the background after SN_TIP_REFRESH_MS; a failure is not kept", async () => {
  const c = R.freshCache(R.SN_TIP_FRESH_MS, R.SN_TIP_REFRESH_MS);
  let reads = 0;
  const read = async () => { reads++; return BigInt(reads); };
  assert.equal(await c.get(read, 0), 1n);
  assert.equal(await c.get(read, 1_000), 1n);
  assert.equal(reads, 1, "fresh: no read");
  assert.equal(await c.get(read, R.SN_TIP_REFRESH_MS + 1), 1n, "the cached tip answers at once ...");
  await tick();
  assert.equal(reads, 2, "... and a refresh runs behind it");
  assert.equal(await c.get(read, R.SN_TIP_REFRESH_MS + 2), 2n);
  assert.equal(await c.get(read, R.SN_TIP_REFRESH_MS + R.SN_TIP_FRESH_MS + 10), 3n, "stale: read and waited for");
  const f = R.freshCache(1_000, 500);
  await assert.rejects(f.get(async () => { throw new Error("node down"); }, 0));
  assert.equal(await f.get(async () => 9n, 1), 9n, "a failed read is not cached");
  const rl = src("lib/server/starknet/stockRouteBRelay.ts");
  // u108: one cached account per node; the send walks the nodes (overSnNodes) instead of only the first
  assert.match(rl, /const \{ provider, acct \} = relayerAccount\(node, address, signer\);/);
  assert.match(rl, /acct\.execute\(\[\{ contractAddress: W\.mailbox, entrypoint: "process", calldata: processCalldata\(meta, m\) \}\], tip === undefined \? \{\} : \{ tip \}\)/);
  assert.match(rl, /deps\.warm\?\.\(\);/);
});

// ───────────────────────────── S4: relay cadence ─────────────────────────────

test("S4: the poll gap is 400 ms less the time the poll took (never negative)", () => {
  assert.equal(R.pollGap(1_000, 1_000), R.RELAY_POLL_MS);
  assert.equal(R.pollGap(1_000, 1_150), R.RELAY_POLL_MS - 150);
  assert.equal(R.pollGap(1_000, 2_000), 0);
});

// ───────────────────────────── S1 / S2: wakes ─────────────────────────────

test("S1: a wake is kept until a pass STARTS after it, retried only at the TICK_MIN_MS pace, dropped after WAKE_KEEP_MS", () => {
  const q = new S.WakeQueue();
  const last = new Map();
  const at = (h) => last.get(h);
  q.add("0xAA", 10_000);
  last.set("0xaa", 9_500); // a pass started 500 ms before the USDG landed (it read a zero balance)
  assert.deepEqual(q.due(10_100, at), [], "inside the pace: kept, not retried yet");
  assert.deepEqual(q.due(10_500, at), ["0xaa"], "pace over: retried (it used to wait for the 3 s Layerswap tick)");
  last.set("0xaa", 10_600);
  assert.deepEqual(q.due(10_700, at), [], "a pass started after the wake: done");
  assert.equal(q.size, 0);
  q.add("0xbb", 1);
  assert.deepEqual(q.due(2, at), ["0xbb"], "never ticked: at once");
  assert.deepEqual(q.due(1 + S.WAKE_KEEP_MS + 1, at), [], "expired");
  q.add("0xcc", 100); q.add("0xcc", 50);
  last.set("0xcc", 80);
  assert.deepEqual(q.due(2_000, at), ["0xcc"], "the latest wake counts");
});

test("S2: a finished relay wakes the order it belongs to (by its Robinhood transaction, or by the sale's box)", () => {
  const orders = [
    { hash: "0x01", box: "0x00000000000000000000000000000000000000B1", txs: { buy: "0xAbC" } },
    { hash: "0x02", box: "0x00000000000000000000000000000000000000B2", txs: {} },
  ];
  assert.deepEqual(S.relayOwners("rs:0xabc", orders), ["0x01"]);
  assert.deepEqual(S.relayOwners("sr:5f:0x00000000000000000000000000000000000000b2", orders), ["0x02"]);
  assert.deepEqual(S.relayOwners("rs:0xdead", orders), []);
  assert.deepEqual(S.relayOwners("junk", orders), []);
});

test("S2: onRelaySettled is told when a relay run ends, with its key; the keeper loop wires it and the kept wakes", async () => {
  R.resetRelays();
  const seen = [];
  const off = R.onRelaySettled((key, v) => seen.push([key, v.delivered]));
  const deps = { now: () => 0, sleep: async () => {}, rhReceiptLogs: async () => [], buckets: { rh: [], sn: [] } };
  R.relayRhToSn({ stocks: {}, usdg: { router: "0x1", sToken: "0x1" }, snIsmValidators: [] }, "0xF00", deps);
  for (let i = 0; i < 50 && !seen.length; i++) await tick();
  off();
  assert.deepEqual(seen, [["rs:0xf00", false]]);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const loop = sv.slice(sv.indexOf("export async function stockRouteBLoop("), sv.indexOf("export async function drainRouteBPasses("));
  assert.match(loop, /onRelaySettled\(\(key\) => \{ for \(const h of relayOwners\(key, known\)\) wakes\.add\(h, Date\.now\(\)\); \}\)/);
  assert.match(loop, /if \(h\) \{ wakes\.add\(h, Date\.now\(\)\); void stockRouteBTick\(h, io\)/);
  assert.match(loop, /for \(const h of wakes\.due\(Date\.now\(\), lastPassStart\)\) void stockRouteBTick\(h, io\)/);
  assert.match(sv, /o\.tickedAt = io\.now\(\);\n\s+notePassStart\(h, o\.tickedAt\);/, "a pass's start is recorded only once it really steps");
});

// ───────────────────────────── S8: sale payouts ─────────────────────────────

const ord = (o) => ({ hash: o.hash, side: "sell", state: "sold", snUser: o.snUser ?? `0x${o.hash.slice(2)}`, created: 1, tickedAt: o.tickedAt, sell: { deadline: "9999999999", lsExpiry: "9999999999" }, txs: {}, ...o });
test("S8: a proven sale waiting on Layerswap's payout is read every second; unsigned and other Layerswap waits keep 3 s", () => {
  const now = 100_000, at = now - 1_200;
  const fast = ord({ hash: "0x0a", burnTx: "0x1", tickedAt: at });
  const lsPend = ord({ hash: "0x0b", burnTx: "0x1", state: "ls_pending", tickedAt: at });
  const unsigned = ord({ hash: "0x0c", state: "confirmed", tickedAt: at });
  const buyWait = { ...ord({ hash: "0x0d", side: "buy", state: "ls_pending", snTx: "0x2", tickedAt: at }), buy: { deadline: "9999999999", keeperFee: "0" } };
  const failed = ord({ hash: "0x0e", burnTx: "0x1", state: "ls_failed", tickedAt: at });
  assert.deepEqual(S.routeBSchedule([fast, lsPend, unsigned, buyWait, failed], now).sort(), ["0x0a", "0x0b"]);
  assert.equal(S.lsFast(fast), true);
  assert.equal(S.lsFast(ord({ hash: "0x0f", tickedAt: at })), false, "not proven");
  assert.deepEqual(S.routeBSchedule([unsigned, buyWait, failed], now + S.LS_TICK_MS).sort(), ["0x0c", "0x0d", "0x0e"]);
});

// ───────────────────────────── S3: the page's order read ─────────────────────────────

test("S3: kvRead honours a shorter maxAgeMs (another process's save shows within it); the default 3 s cache is unchanged", async () => {
  const key = `test:speed:${process.pid}:${Date.now()}`;
  await KV.kvSave(key, { v: 1 });
  assert.deepEqual(await KV.kvLoad(key, null), { v: 1 });
  // another process (the keeper) writes the row: this process's cache doesn't know
  const f = path.join(process.cwd(), ".data", `${key}.json`);
  fs.writeFileSync(f, JSON.stringify({ v: 2 }));
  assert.deepEqual(await KV.kvLoad(key, null), { v: 1 }, "default: the cached copy (TTL 3 s)");
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(await KV.kvLoad(key, null, { maxAgeMs: 20 }), { v: 2 }, "maxAgeMs: read again");
  assert.deepEqual(await KV.kvLoad(key, null, { maxAgeMs: 60_000 }), { v: 2 }, "a maxAgeMs above TTL is TTL");
  fs.rmSync(f, { force: true });
  assert.ok(S.ORDER_VIEW_MAX_AGE_MS > 0 && S.ORDER_VIEW_MAX_AGE_MS < 1_000, "under the page's 1 s poll");
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const view = sv.slice(sv.indexOf("export async function stockRouteBOrder("), sv.indexOf("export const ORDER_VIEW_MAX_AGE_MS"));
  assert.match(view, /kvLoad<RouteBOrder \| null>\(okey\(h\), null, \{ maxAgeMs: ORDER_VIEW_MAX_AGE_MS \}\)/);
});

// ───────────────────────────── honest timers ─────────────────────────────

test("ETA: the page shows the measured live times (buy ~1 min, sale ~45 s plus any release wait)", () => {
  assert.equal(T.etaSeconds("buy"), 60);
  assert.equal(T.etaSeconds("sell", 40), 85);
  assert.deepEqual(S.OUR_LEGS_S, { buy: 14, sell: 14 });
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.equal((sv.match(/seconds: q\.seconds \+ OUR_LEGS_S\.buy,/g) ?? []).length, 2, "quote and confirm");
  assert.match(sv, /seconds: q\.seconds \+ OUR_LEGS_S\.sell \+ room\.waitS,/);
});

test("the relayer account never reads its class before a delivery (2026-12-15: that read failed on every live delivery)", async () => {
  const { readFileSync } = await import("node:fs");
  const rl = readFileSync(new URL("../lib/server/starknet/stockRouteBRelay.ts", import.meta.url), "utf8");
  assert.match(rl, /new Account\(\{ provider, address, signer, cairoVersion: "1" \}\)/);
  assert.doesNotMatch(rl, /new Account\(\{ provider, address, signer \}\)/);
});

test("2026-12-19: previews reuse a fresh nearby price (10 s); confirm prices live; hidden tabs stop re-quoting", () => {
  const last = { at: 1_000_000, amountIn: 10_000_000n, out: 40_000n };
  assert.equal(S.KYBER_PREVIEW_FRESH_MS, 10_000);
  assert.equal(S.previewFromLast(last, 10_200_000n, 1_009_000, S.KYBER_PREVIEW_FRESH_MS), 40_800n);
  assert.equal(S.previewFromLast(last, 10_000_000n, 1_010_001, S.KYBER_PREVIEW_FRESH_MS), null, "older than 10 s: asks again");
  assert.equal(S.previewFromLast(last, 10_000_000n, 1_030_000), 40_000n, "the 45 s fallback on a throttle is unchanged");
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /const fresh = previewFromLast\(kyberLast\.get\(pair\), amountIn, Date\.now\(\), KYBER_PREVIEW_FRESH_MS\);/);
  assert.match(sv, /const k = await kyberRouteLive\(USDG, s\.token, kin, null\); \/\/ confirm: the live price/);
  const tb = src("components/starknet/stocks/TradeBox.tsx");
  assert.equal((tb.match(/if \(!document\.hidden\) void (preview|payPreview)\(\);/g) ?? []).length, 2);
});
