// STARKPad pre-signed trigger orders (flag NEXT_PUBLIC_STARKNET_ORDERS_PRESIGNED, off by default): the pure rules.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/starknet/presigned.ts");
const ONE = 10n ** 18n;

test("off by default; trailing, recurring and brackets are never pre-signed, with a plain reason", () => {
  assert.equal(P.SN_PRESIGNED_ENABLED, false);
  assert.deepEqual(P.snPresignable({ kind: "limit", side: "sell" }), { ok: true });
  assert.deepEqual(P.snPresignable({ kind: "stop", side: "sell" }), { ok: true });
  assert.deepEqual(P.snPresignable({ kind: "move", side: "buy" }), { ok: true });
  for (const kind of ["trailing", "dca", "bracket"]) { const r = P.snPresignable({ kind, side: "sell" }); assert.equal(r.ok, false); assert.doesNotMatch(r.why, /—/); }
});

test("the trigger as a price: price, market cap (through the token's own supply), % move; unknown = 0", () => {
  const now = { priceUsd: 0.002, mcapUsd: 2_000_000 };
  assert.equal(P.snTriggerPriceUsd({ kind: "stop", limitPrice: 0.0015 }, now), 0.0015);
  assert.ok(Math.abs(P.snTriggerPriceUsd({ kind: "limit", basis: "mcap", limitPrice: 4_000_000 }, now) - 0.004) < 1e-12);
  assert.equal(P.snTriggerPriceUsd({ kind: "limit", basis: "mcap", limitPrice: 4_000_000 }, { priceUsd: 0.002, mcapUsd: 0 }), 0, "no market cap read: nothing to sign");
  assert.ok(Math.abs(P.snTriggerPriceUsd({ kind: "move", movePct: -20, refValue: 0.002 }, now) - 0.0016) < 1e-12);
  assert.equal(P.snTriggerPriceUsd({ kind: "move", movePct: -20, refValue: 0 }, now), 0);
});

test("the signed floor: amount x trigger / STRK price, less slippage, rounded down, exact on big amounts", () => {
  // sell 1,000 tokens (6 decimals) at $0.002 with STRK at $0.40 = 5 STRK, less 3% = 4.85 STRK
  const f = P.snFloorRaw({ side: "sell", amountRaw: 1_000n * 10n ** 6n, tokenDecimals: 6, triggerUsd: 0.002, strkUsd: 0.4, slippageBps: 300 });
  assert.equal(f, (485n * ONE) / 100n);
  // a buy of 5 STRK at that price = 1,000 tokens, less 3% = 970
  assert.equal(P.snFloorRaw({ side: "buy", amountRaw: 5n * ONE, tokenDecimals: 6, triggerUsd: 0.002, strkUsd: 0.4, slippageBps: 300 }), 970n * 10n ** 6n);
  // a position far past 2^53 raw keeps every unit (never through a float)
  const big = 123_456_789_012_345_678_901_234_567n;
  const fb = P.snFloorRaw({ side: "sell", amountRaw: big, tokenDecimals: 18, triggerUsd: 1, strkUsd: 1, slippageBps: 0 });
  assert.equal(fb, big);
  for (const bad of [{ triggerUsd: 0 }, { strkUsd: 0 }, { amountRaw: 0n }]) assert.equal(P.snFloorRaw({ side: "sell", amountRaw: 1n, tokenDecimals: 6, triggerUsd: 1, strkUsd: 1, slippageBps: 300, ...bad }), 0n);
});

test("the worst fill is a sentence with numbers; a stop-loss says it may not sell; unknown shows '-'", () => {
  const sl = P.snWorstFill({ side: "sell", role: "sl", amountRaw: 1_000n * 10n ** 6n, minOutRaw: (485n * ONE) / 100n, tokenDecimals: 6, symbol: "FOO", strkUsd: 0.4 });
  assert.match(sl, /^Sells 1000 \$FOO for at least 4\.85 STRK \(about \$1\.94 at today's STRK price\)\. If the market falls through that floor before it is sent, the stop-loss does not sell\.$/);
  assert.match(P.snWorstFill({ side: "sell", role: "tp", amountRaw: 1n, minOutRaw: 1n, tokenDecimals: 6, symbol: "FOO", strkUsd: 0 }), /nothing is sold\.$/);
  assert.match(P.snWorstFill({ side: "buy", amountRaw: 5n * ONE, minOutRaw: 970n * 10n ** 6n, tokenDecimals: 6, symbol: "FOO", strkUsd: 0.4 }), /^Spends 5 STRK for at least 970 \$FOO\./);
  assert.equal(P.snWorstFill({ side: "sell", amountRaw: 1n, minOutRaw: 0n, tokenDecimals: 6, symbol: "FOO", strkUsd: 1 }), "Worst fill: -");
});

test("ladder amounts: take-profits are shares of the position now; the stop-loss is signed per state and never oversells", () => {
  const pos = 1_000n * ONE;
  // 40 / 30 take-profits + a 100% stop: after 0, 1, 2 fills it sells 1000, 600, 300
  let v = P.snStopVariants(pos, [40, 30], 100);
  assert.deepEqual(v.tps, [400n * ONE, 300n * ONE]);
  assert.deepEqual(v.sl, [{ afterTps: 0, amountRaw: 1_000n * ONE }, { afterTps: 1, amountRaw: 600n * ONE }, { afterTps: 2, amountRaw: 300n * ONE }]);
  // 50 / 50: nothing is left after both, so there is no third stop to sign
  v = P.snStopVariants(pos, [50, 50], 100);
  assert.deepEqual(v.sl.map((x) => x.afterTps), [0, 1]);
  // a 50% stop under a 75% take-profit: 500, then only the 250 that is left
  v = P.snStopVariants(pos, [75], 50);
  assert.deepEqual(v.sl, [{ afterTps: 0, amountRaw: 500n * ONE }, { afterTps: 1, amountRaw: 250n * ONE }]);
  // every state: take-profits filled so far + the stop never exceed the position
  for (const [tps, sl] of [[[40, 30], 100], [[25, 25, 25, 25], 100], [[33.33, 33.33, 33.34], 60], [[10], 5]]) {
    const r = P.snStopVariants(pos, tps, sl);
    for (const s of r.sl) assert.ok(r.tps.slice(0, s.afterTps).reduce((a, b) => a + b, 0n) + s.amountRaw <= pos);
  }
  assert.deepEqual(P.snStopVariants(0n, [50], 100), { tps: [0n], sl: [] });
});

const sig = (extra = {}) => ({ typedData: { message: {} }, signature: ["0x1", "0x2"], parameters: { version: "0x1" }, gasToken: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", feeRaw: "1000", amountRaw: "500", minOutRaw: "400", after: 900, before: 5_000, ...extra });

test("the server sends the variant that matches the fills so far, inside its window, or none (tap-to-send)", () => {
  const set = [sig({ afterTps: 0, amountRaw: "1000" }), sig({ afterTps: 1, amountRaw: "600" })];
  assert.equal(P.snPickVariant(set, 0, 1_000).amountRaw, "1000");
  assert.equal(P.snPickVariant(set, 1, 1_000).amountRaw, "600");
  assert.equal(P.snPickVariant(set, 2, 1_000), null, "no signature for that state: never a bigger one");
  assert.equal(P.snPickVariant(set, 0, 5_000 - 10), null, "too close to its end");
  assert.equal(P.snPickVariant(set, 0, 800), null, "not usable yet");
  assert.equal(P.snPickVariant([sig()], 3, 1_000).amountRaw, "500", "a lone leg has no state");
  assert.equal(P.snPickVariant(undefined, 0, 1_000), null);
});

test("a manual sell in between: the signed size no longer fits, so it asks for a new signature instead of sending", () => {
  assert.equal(P.snNeedsResign(sig(), 500n, 1_000), null);
  assert.match(P.snNeedsResign(sig(), 499n, 1_000), /hold less than this order was signed for/);
  assert.equal(P.snNeedsResign(sig(), null, 1_000), null, "balance unread: the chain decides (a short balance reverts, nothing sells)");
  assert.match(P.snNeedsResign(sig(), 500n, 4_990), /expired/);
});

test("the window: the order's own deadline, at most 7 days, nothing under 2 minutes", () => {
  const now = 1_800_000_000_000;
  assert.deepEqual(P.snPresignWindow(now + 3_600_000, now), { after: 1_800_000_000 - 60, before: 1_800_000_000 + 3_600 });
  assert.equal(P.snPresignWindow(now + 30 * 86_400_000, now).before, 1_800_000_000 + 7 * 86_400);
  assert.equal(P.snPresignWindow(now + 60_000, now), null);
});

test("what the server accepts from the page: shapes and bounds; junk, an over-long window or an oversized blob is refused", () => {
  const exp = 6_000_000;
  assert.ok(P.snParsePresign(sig(), 1_000, exp));
  assert.equal(P.snParsePresign(sig({ afterTps: 2 }), 1_000, exp).afterTps, 2);
  for (const bad of [{ signature: ["0x1"] }, { signature: ["0x1", "zz"] }, { feeRaw: "0" }, { amountRaw: "-1" }, { minOutRaw: "1e9" }, { gasToken: "STRK" }, { after: 2_000 }, { before: 1_010 }, { before: 6_100 }, { afterTps: 11 }, { typedData: null }, { parameters: "x" }, { typedData: { x: "a".repeat(13_000) } }])
    assert.equal(P.snParsePresign(sig(bad), 1_000, exp), null, JSON.stringify(bad).slice(0, 40));
  assert.equal(P.snParsePresign(sig({ before: 1_000 + P.PRESIGN_MAX_WINDOW_S + 100 }), 1_000, 9e15), null);
  assert.equal(P.snParsePresign(null, 1_000, exp), null);
});

test("the signature never leaves the server: a redacted order carries only its public terms, and a label", () => {
  const o = { id: "x", status: "armed", presign: [sig({ afterTps: 0 })] };
  const r = P.snRedact(o);
  const text = JSON.stringify(r);
  assert.equal("presign" in r, false);
  assert.doesNotMatch(text, /signature|typedData|parameters/);
  assert.deepEqual(r.presigned, [{ amountRaw: "500", minOutRaw: "400", feeRaw: "1000", gasToken: sig().gasToken, before: 5_000, afterTps: 0 }]);
  assert.deepEqual(P.snRedact({ id: "y" }), { id: "y" });
  assert.equal(P.snPresignLabel(r, 1_000), "Runs with the tab closed");
  assert.equal(P.snPresignLabel(r, 4_990), "Signature expired: needs this tab open");
  assert.equal(P.snPresignLabel({}, 1_000), "Needs this tab open");
  assert.match(P.SN_PRESIGN_CANCEL_NOTE, /removed from STARKPad's server/);
  assert.match(P.SN_PRESIGN_CANCEL_NOTE, /not voided on chain/);
});

const PM = await import("../lib/starknet/paymaster.ts");
const src = (f) => readFileSync(new URL("../" + f, import.meta.url), "utf8");
const TOK = "0x" + "b".repeat(40), PAD = "0x" + "d".repeat(40), TAKER = "0x" + "a".repeat(40), ROUTER = "0x" + "e".repeat(40);
const u = (v) => ["0x" + (v & ((1n << 128n) - 1n)).toString(16), "0x" + (v >> 128n).toString(16)];

test("the signed calls: the planner's calls with ONLY the minimum out replaced; an unknown or ambiguous plan is refused", () => {
  const curve = [{ contract_address: TOK, entry_point: "approve", calldata: [PAD, ...u(500n)] }, { contract_address: PAD, entry_point: "sell", calldata: [TOK, ...u(500n), ...u(7n)] }];
  const r = P.snRefloorCalls(curve, { tokenOut: P.STRK_TOKEN, taker: TAKER, minOutRaw: (1n << 130n) + 9n });
  assert.deepEqual(r[1].calldata, [TOK, ...u(500n), ...u((1n << 130n) + 9n)]);
  assert.deepEqual(r[0], curve[0]);
  assert.deepEqual(curve[1].calldata[3], "0x7", "the plan itself is not touched");
  const pool = [{ contract_address: TOK, entry_point: "transfer", calldata: [ROUTER, ...u(500n)] }, { contract_address: ROUTER, entry_point: "swap", calldata: ["0x1"] }, { contract_address: ROUTER, entry_point: "clear_minimum_to_recipient", calldata: [P.STRK_TOKEN, ...u(7n), TAKER] }, { contract_address: ROUTER, entry_point: "clear", calldata: [TOK] }];
  assert.deepEqual(P.snRefloorCalls(pool, { tokenOut: P.STRK_TOKEN, taker: TAKER, minOutRaw: 42n })[2].calldata, [P.STRK_TOKEN, "0x2a", "0x0", TAKER]);
  assert.equal(P.snRefloorCalls(pool, { tokenOut: P.STRK_TOKEN, taker: PAD, minOutRaw: 42n }), null, "proceeds to someone else: refused");
  assert.equal(P.snRefloorCalls(pool, { tokenOut: TOK, taker: TAKER, minOutRaw: 42n }), null, "another output token: refused");
  assert.equal(P.snRefloorCalls([...pool, pool[2]], { tokenOut: P.STRK_TOKEN, taker: TAKER, minOutRaw: 42n }), null, "two minimums: refused");
  assert.equal(P.snRefloorCalls([{ contract_address: ROUTER, entry_point: "multi_route_swap", calldata: ["0x1"] }], { tokenOut: P.STRK_TOKEN, taker: TAKER, minOutRaw: 42n }), null, "an aggregator route: tap-to-send");
  assert.equal(P.snRefloorCalls(curve, { tokenOut: P.STRK_TOKEN, taker: TAKER, minOutRaw: 0n }), null);
  const buy = [{ contract_address: PAD, entry_point: "buy_exact_in", calldata: [TOK, ...u(5n), ...u(1n), TAKER] }];
  assert.deepEqual(P.snRefloorCalls(buy, { tokenOut: TOK, taker: TAKER, minOutRaw: 3n })[0].calldata, [TOK, ...u(5n), "0x3", "0x0", TAKER]);
  assert.equal(P.snRefloorCalls(buy, { tokenOut: TOK, taker: PAD, minOutRaw: 3n }), null);
});

test("a stored message is sent only if it is forwarder-only, inside its stored window, with the capped STRK fee last", () => {
  const calls = [{ contract_address: PAD, entry_point: "sell", calldata: [TOK, ...u(500n), ...u(7n)] }];
  const mk = (o = {}) => { const w = { after: 900, before: 5_000 }; const typedData = PM.outsideTypedData({ calls, gasToken: P.STRK_TOKEN, feeRaw: P.PRESIGN_FEE_STRK_RAW, nonce: 77n, ...w, ...o }); return { typedData, ...w, gasToken: P.STRK_TOKEN, feeRaw: String(o.feeRaw ?? P.PRESIGN_FEE_STRK_RAW) }; };
  assert.equal(P.snCheckMessage(mk(), PM.PAYMASTER_FORWARDER), true);
  assert.equal(P.snCheckMessage(mk(), TAKER), false, "another caller");
  assert.equal(P.snCheckMessage({ ...mk(), before: 9_000 }, PM.PAYMASTER_FORWARDER), false, "stored window differs from the signed one");
  assert.equal(P.snCheckMessage(mk({ feeRaw: P.PRESIGN_FEE_STRK_RAW + 1n }), PM.PAYMASTER_FORWARDER), false, "fee over the cap");
  assert.equal(P.snCheckMessage({ ...mk(), feeRaw: "1" }, PM.PAYMASTER_FORWARDER), false, "stored fee differs");
  assert.equal(P.snCheckMessage({ ...mk(), typedData: {} }, PM.PAYMASTER_FORWARDER), false);
  assert.deepEqual(P.snPresignParameters({ after: 1, before: 2 }), { version: "0x1", feeMode: { mode: "default", gasToken: P.STRK_TOKEN }, timeBounds: { executeAfter: 1, executeBefore: 2 } });
});

test("wiring: every path is behind the flag; the signature has its own key; one submit per claim; settlement rides the tick", () => {
  const srv = src("lib/server/starknet/conditions.ts"), sub = src("lib/server/starknet/presignedSubmit.ts"), card = src("components/starknet/orders/SnOrdersCard.tsx"), cli = src("lib/client/snPresign.ts");
  assert.match(srv, /if \(!SN_PRESIGNED_ENABLED\) refuse\("not found", 404\)/);
  assert.match(srv, /if \(SN_PRESIGNED_ENABLED && \(o as SnOrder\)\.presigned\?\.length\) void import\("\.\/presignedSubmit"\)/);
  assert.match(srv, /if \(SN_PRESIGNED_ENABLED\) void import\("\.\/presignedSubmit"\)\.then\(\(m\) => \{/);
  assert.match(srv, /void m\.settleSnPresigned\(m\.pendingServerSends\(ws\)\)/);
  assert.match(srv, /if \(action === "cancel"\) await dropSigs\(maker, \[id\]\);/, "the message is removed BEFORE the cancel is written");
  assert.match(srv, /const dropSigs = async .*SN_PRESIGNED_ENABLED && ids\.length/);
  assert.match(sub, /const sigKey = \(maker: string\) => `sn:cond2:sig:/);
  assert.doesNotMatch(srv, /presign: list|\.presign = |presign: p/, "the order blob never holds a signature");
  assert.equal(sub.split("d.execute(").length, 2, "exactly one submit");
  assert.match(sub, /f\.kind === "uncertain" \|\| f\.kind === "service" \? SN_PRESIGN_DELAY_NOTE/);
  assert.match(sub, /if \(retrying\) return;/, "never two retries at once");
  assert.match(srv, /void m\.retrySnPresigned\(m\.pendingRetries\(ws, Date\.now\(\)\)\)/);
  assert.match(cli, /Network fee: about \$\{rawToDecimal\(PRESIGN_FEE_ESTIMATE_STRK_RAW, 18\)\} STRK now, at most \$\{rawToDecimal\(PRESIGN_FEE_STRK_RAW, 18\)\} STRK/);
  assert.ok(sub.indexOf('"claim", { by: SERVER }') < sub.indexOf("d.execute("), "claim first");
  assert.doesNotMatch(sub, /setInterval|setTimeout/, "no loop of its own");
  assert.deepEqual([...sub.matchAll(/console\.\w+\(([^)]*)\)/g)].map((m) => m[1]), ["`[sn-presigned] not sent: ${f.kind}`", '"[sn-presigned] submit failed"'], "the only log lines: a failure kind, never a message");
  assert.match(card, /if \(!SN_PRESIGNED_ENABLED \|\| !address\) return null;/);
  assert.match(card, /\{presign && presign\.armed > 0 && \(/);
  assert.match(cli, /outsideTypedData\(\{ calls, gasToken: STRK_TOKEN, feeRaw: PRESIGN_FEE_STRK_RAW, nonce: randomNonce\(\), after: win\.after, before: win\.before \}\)/, "the message is built from our own values");
  assert.match(src("app/api/starknet/conditions/route.ts"), /b\.action === "presign"/);
});

test("no answer from the fee service: 2 s, 5 s, 15 s, then every 30 s; the row says so", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 40].map(P.snRetryDelayMs), [2_000, 5_000, 15_000, 30_000, 30_000, 30_000]);
  assert.equal(P.SN_PRESIGN_DELAY_NOTE, "Sending delayed: fee service not answering");
  assert.equal(P.PRESIGN_FEE_STRK_RAW, 3n * ONE);
  assert.ok(P.PRESIGN_FEE_ESTIMATE_STRK_RAW < P.PRESIGN_FEE_STRK_RAW);
});
