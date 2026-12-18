// A price read that never settles (2026-12-17: STRK's hung after hours of uptime, and every swap quote and bridge plan
// waited on it until a restart) is let go at the deadline: the last good price, and the next ask reads again.
import assert from "node:assert/strict";
import { test, mock } from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/server/starknet/prices.ts");
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); await new Promise((r) => setImmediate(r)); };

test("a hung read: last good price at 8 s, at once for 30 s after, then read again", async () => {
  const real = globalThis.fetch;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  let asks = 0, mode = "ok", out = "50000";
  // "hang": a fetch that ignores its abort signal, as seen live
  globalThis.fetch = (url) => { asks++; return mode === "hang" ? new Promise(() => {}) : Promise.resolve(String(url).startsWith(P.EKUBO_QUOTER_API) ? new Response(JSON.stringify({ total_calculated: out })) : new Response("", { status: 429 })); };
  try {
    assert.equal(await P.quoteUsd(STRK, 18), 0.05);
    mock.timers.tick(61_000); // the cached price is old
    mode = "hang";
    let got;
    const p = P.quoteUsd(STRK, 18).then((v) => { got = v; });
    await flush();
    mock.timers.tick(P.PRICE_DEADLINE_MS - 1); await flush();
    assert.equal(got, undefined, "not before the deadline");
    mock.timers.tick(1); await p;
    assert.equal(got, 0.05);
    const before = asks;
    assert.equal(await P.quoteUsd(STRK, 18), 0.05);
    assert.equal(asks, before, "no second wait right after a hang");
    mock.timers.tick(31_000);
    mode = "ok"; out = "60000";
    assert.equal(await P.quoteUsd(STRK, 18), 0.06, "a fresh read replaces it: the hung one no longer blocks");
  } finally { mock.timers.reset(); globalThis.fetch = real; }
});

test("a hung read with no last price ends in the usual error, and the next ask is not stuck on it", async () => {
  const real = globalThis.fetch;
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  globalThis.fetch = () => new Promise(() => {});
  try {
    const p = assert.rejects(P.quoteUsd("0x0456", 18), /couldn't price/);
    await flush();
    mock.timers.tick(P.PRICE_COLD_DEADLINE_MS); await p;
    globalThis.fetch = async (url) => (String(url).startsWith(P.EKUBO_QUOTER_API) ? new Response(JSON.stringify({ total_calculated: "70000" })) : new Response("", { status: 429 }));
    assert.equal(await P.quoteUsd("0x0456", 18), 0.07);
  } finally { mock.timers.reset(); globalThis.fetch = real; }
});
