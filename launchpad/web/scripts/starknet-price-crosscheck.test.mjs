// Price cross-check: AVNU vs Ekubo's own quote (own file: the fallback tests bench hosts for 30 s in-process).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/server/starknet/prices.ts");

// 2026-12-07 ~04:20 UTC: AVNU quoted 1 STRK at $0.0815 while Ekubo's quoter, CoinGecko and GeckoTerminal read $0.0558,
// and every Starknet market cap and tape showed 46% high. Two sources more than 5% apart: the lower one.
test("AVNU far above Ekubo's own quote: the lower (Ekubo) price is used", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("avnu")) return new Response(JSON.stringify([{ buyAmount: "0x13e8a" }]), { status: 200 }); // 81546 = $0.081546
    if (u.startsWith(P.EKUBO_QUOTER_API)) return new Response(JSON.stringify({ total_calculated: "55636" }), { status: 200 });
    return new Response("no", { status: 404 });
  };
  try {
    const usd = await P.quoteUsd("0x0abc01", 18);
    assert.ok(Math.abs(usd - 0.055636) < 1e-9, `priced ${usd}`);
  } finally {
    globalThis.fetch = real;
  }
});

test("AVNU and Ekubo within 5%: AVNU's executable quote is kept", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("avnu")) return new Response(JSON.stringify([{ buyAmount: "56000" }]), { status: 200 });
    if (u.startsWith(P.EKUBO_QUOTER_API)) return new Response(JSON.stringify({ total_calculated: "55636" }), { status: 200 });
    return new Response("no", { status: 404 });
  };
  try {
    const usd = await P.quoteUsd("0x0abc02", 18);
    assert.ok(Math.abs(usd - 0.056) < 1e-9, `priced ${usd}`);
  } finally {
    globalThis.fetch = real;
  }
});
