// 2026-11-08 orders speed + swap orders + Instant mode:
//  - kvMutate's one-round-trip path (CAS against the bytes this process last saw) is exactly as safe as GET + CAS:
//    a stale hint loses its CAS and replays on a fresh read; a read-only outcome or a refusal from a hint is never trusted.
//  - an order placed already past its trigger fires in the placement write (the watcher's own rule, tickWallet).
//  - the swap box's order token / side, and Instant mode's deterministic trading-wallet key.
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks, register } from "node:module";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

let instance = 0;
/** An in-memory Upstash that implements GET and the CAS EVAL the way the Lua script does. */
async function fakeUpstash(t) {
  process.env.KV_REST_API_URL = "https://offline-kv.invalid";
  process.env.KV_REST_API_TOKEN = "offline-fixture-not-a-credential";
  const store = new Map();
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const cmd = JSON.parse(init.body);
    calls.push(cmd[0]);
    if (cmd[0] === "GET") return Response.json({ result: store.has(cmd[1]) ? store.get(cmd[1]) : null });
    if (cmd[0] === "EVAL") {
      const [, , , key, hasExpected, expected, next] = cmd;
      const cur = store.has(key) ? store.get(key) : null;
      const ok = hasExpected === "0" ? cur === null : cur === expected;
      if (ok) store.set(key, next);
      return Response.json({ result: ok ? 1 : 0 });
    }
    if (cmd[0] === "SET") { store.set(cmd[1], cmd[2]); return Response.json({ result: "OK" }); }
    return Response.json({ result: null });
  });
  const kv = await import(`../lib/server/kv.ts?instant=${++instance}`);
  return { kv, store, calls };
}

test("kvMutate: the second write to a key is ONE round trip (no GET)", async (t) => {
  const { kv, calls } = await fakeUpstash(t);
  await kv.kvMutate("orders", () => [], (cur) => ({ next: [...cur, 1], result: cur.length }));
  assert.deepEqual(calls, ["GET", "EVAL"]);
  calls.length = 0;
  const r = await kv.kvMutate("orders", () => [], (cur) => ({ next: [...cur, 2], result: cur.length }));
  assert.equal(r, 1);
  assert.deepEqual(calls, ["EVAL"]);
});

test("kvMutate: a stale hint loses its CAS and replays on the winner's value (nothing lost)", async (t) => {
  const { kv, store, calls } = await fakeUpstash(t);
  await kv.kvMutate("orders", () => [], (cur) => ({ next: [...cur, "a"], result: null }));
  store.set("orders", JSON.stringify(["a", "other-machine"])); // another writer
  calls.length = 0;
  await kv.kvMutate("orders", () => [], (cur) => ({ next: [...cur, "b"], result: null }));
  assert.deepEqual(JSON.parse(store.get("orders")), ["a", "other-machine", "b"]);
  assert.deepEqual(calls, ["EVAL", "GET", "EVAL"]);
});

test("kvMutate: a read-only result or a refusal computed from the hint is re-checked on a fresh read", async (t) => {
  const { kv, store } = await fakeUpstash(t);
  await kv.kvMutate("k", () => ({ n: 0 }), () => ({ next: { n: 20 }, result: null }));
  store.set("k", JSON.stringify({ n: 3 })); // the truth moved under the hint
  // read-only: must report the store's 3, not the hint's 20
  assert.equal(await kv.kvMutate("k", () => ({ n: 0 }), (cur) => ({ result: cur.n })), 3);
  // a refusal on the hint (n >= 20) must not stand when the store says n = 3
  await kv.kvMutate("k", () => ({ n: 0 }), () => ({ next: { n: 20 }, result: null }));
  store.set("k", JSON.stringify({ n: 3 }));
  const ok = await kv.kvMutate("k", () => ({ n: 0 }), (cur) => { if (cur.n >= 20) throw new Error("full"); return { next: { n: cur.n + 1 }, result: "placed" }; });
  assert.equal(ok, "placed");
  assert.deepEqual(JSON.parse(store.get("k")), { n: 4 });
});

test("an order placed past its trigger fires in the placement write; one short of it stays armed", async () => {
  const { newCondition } = await import("../lib/live/conditionTypes.ts");
  const { tickWallet } = await import("../lib/live/conditionWatch.ts");
  const base = { maker: "0x1111111111111111111111111111111111111111", chain: "arc-mainnet", token: "0x2222222222222222222222222222222222222222", symbol: "FOO", amount: "100", slippageBps: 300 };
  const now = Date.now();
  const at = (price) => (t) => (t === base.token ? { price, mcap: 0 } : undefined);
  const sellLimit = newCondition({ ...base, side: "sell", kind: "limit", limitPrice: 1 }, now);
  assert.equal(tickWallet([sellLimit], at(1.2), now).fired.length, 1);
  assert.equal(sellLimit.status, "triggered");
  const notYet = newCondition({ ...base, side: "sell", kind: "limit", limitPrice: 1 }, now);
  assert.equal(tickWallet([notYet], at(0.9), now).fired.length, 0);
  assert.equal(notYet.status, "armed");
  const stop = newCondition({ ...base, side: "sell", kind: "stop", trigger: "below", limitPrice: 1 }, now);
  assert.equal(tickWallet([stop], at(0.8), now).fired.length, 1);
  // a trailing stop seeded at the price can't fire on placement
  const trail = newCondition({ ...base, side: "sell", kind: "trailing", trail: 10 }, now, 1);
  assert.equal(tickWallet([trail], at(1), now).fired.length, 0);
});

test("swap box: the order is on the non-quote side, pointing the way the swap does", async () => {
  const { orderTokenOf } = await import("../lib/live/swapOrder.ts");
  const usdc = { address: "0xUSDC", symbol: "USDC" }, foo = { address: "0xFOO", symbol: "FOO" };
  const isQuote = (a) => a === "0xUSDC";
  assert.deepEqual(orderTokenOf(usdc, foo, isQuote), { token: foo, side: "buy" });
  assert.deepEqual(orderTokenOf(foo, usdc, isQuote), { token: foo, side: "sell" });
  assert.equal(orderTokenOf(usdc, null, isQuote), null);
  assert.equal(orderTokenOf(usdc, usdc, isQuote), null);
});

test("Instant trading wallet: same signature, same key; a different signature, a different key", async () => {
  const { instantSecretOf } = await import("../lib/instantKey.ts");
  const sig = `0x${"ab".repeat(65)}`;
  assert.equal(instantSecretOf(sig), instantSecretOf(sig));
  assert.notEqual(instantSecretOf(sig), instantSecretOf(`0x${"cd".repeat(65)}`));
  assert.match(instantSecretOf(sig), /^0x[0-9a-f]{64}$/);
  assert.notEqual(instantSecretOf(sig).slice(2), sig.slice(2, 66)); // never the signature's own bytes
  assert.throws(() => instantSecretOf("0x1234"));
});

test("stock orders: the watcher prices Uni stocks read-only (never pushes the oracle) and before the slow pad read", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../lib/server/account/livePrice.ts", import.meta.url), "utf8");
  const stock = src.slice(src.indexOf("async function stockQuote"), src.indexOf("const V3_QUOTER_ABI"));
  assert.match(stock, /confirmedPrices/);
  assert.doesNotMatch(stock, /ensureFresh|priceOnDemand|writeContract|push\(/); // a poll every 3 s must never spend reporter gas
  assert.match(stock, /r\[2\]/); // the on-chain fallback only while the oracle says fresh
  const compute = src.slice(src.indexOf("async function computeQuote"));
  assert.ok(compute.indexOf("mirrorByAddress(token)") < compute.indexOf("getToken("), "stocks are priced before the pad reader");
  assert.ok(compute.indexOf("isArcQuoteAsset(token)") < compute.indexOf("getToken("), "pairing assets skip the pad reader");
});

test("/swap snaps a site-wide pick it doesn't serve (Elysium) back to its own chain", async () => {
  const fs = await import("node:fs");
  const page = fs.readFileSync(new URL("../app/(site)/swap/page.tsx", import.meta.url), "utf8");
  assert.match(page, /SWAP_CHAIN_KEYS/);
  assert.match(page, /if \(!swapOk\) setChain\(swapKeys\[0\]\)/);
  assert.match(page, /if \(!swapOk\) return/); // nothing of another chain renders for that frame
  const picker = fs.readFileSync(new URL("../components/NetworkPicker.tsx", import.meta.url), "utf8");
  assert.match(picker, /c\.key !== "elysium-mainnet"\)\);\n[^\n]*\nexport const SWAP_CHAIN_KEYS/);
});
