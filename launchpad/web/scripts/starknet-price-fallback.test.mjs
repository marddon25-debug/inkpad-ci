// 2026-12-06 12:49 UTC: AVNU, prod-api.ekubo.org/tokens and CoinGecko all answered the server's IP with HTTP 429; a
// fresh server had no last price, quoteUsd threw, every Starknet market read failed and every tape froze 30+ min.
// Ekubo's quoter (another host and quota) still answered: it is now the fallback after AVNU.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/server/starknet/prices.ts");
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";

test("every other price source 429s: Ekubo's quoter prices the token", async () => {
  const real = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url) => {
    const u = String(url);
    asked.push(u);
    if (u.startsWith(P.EKUBO_QUOTER_API)) return new Response(JSON.stringify({ total_calculated: "69418" }), { status: 200 });
    return new Response("rate limited", { status: 429 });
  };
  try {
    const usd = await P.quoteUsd(STRK, 18);
    assert.ok(Math.abs(usd - 0.069418) < 1e-9, `priced ${usd}`);
    assert.ok(asked.some((u) => u.includes("avnu")), "AVNU is still asked");
    assert.ok(asked.some((u) => u.startsWith(`${P.EKUBO_QUOTER_API}/1000000000000000000/${STRK}/`)), "one whole token into USDC");
  } finally {
    globalThis.fetch = real;
  }
});

test("all sources down and no last price: still an honest error, never $0", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("rate limited", { status: 429 });
  try {
    await assert.rejects(P.quoteUsd("0x0123", 18), /couldn't price/);
  } finally {
    globalThis.fetch = real;
  }
});

