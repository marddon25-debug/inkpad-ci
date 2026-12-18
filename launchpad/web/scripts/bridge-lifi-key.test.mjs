// /api/bridge must survive a LIFI_API_KEY that LI.FI stops accepting (2026-10-28: the live key drew
// "Unauthorized" on every /quote and /tokens, so every LI.FI route failed). It retries keyless and
// skips the key for a while. fetch is stubbed: nothing leaves the machine.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

process.env.LIFI_API_KEY = "rejected-key";
const calls = [];
globalThis.fetch = async (url, init = {}) => {
  const keyed = !!init.headers?.["x-lifi-api-key"];
  calls.push({ url: String(url), keyed });
  if (keyed) return new Response(JSON.stringify({ message: "Unauthorized" }), { status: 401 });
  return new Response(JSON.stringify({ tokens: { 56: [{ address: "0x55d398326f99059fF775485246999027B3197955", symbol: "USDT", name: "USDT", decimals: 18 }] } }), { status: 200 });
};
const { GET } = await import("../app/api/bridge/route.ts");

test("a rejected LI.FI key falls back to keyless, then stops sending the key", async () => {
  const r = await GET(new Request("http://x/api/bridge?action=tokens&chain=56", { headers: { "x-forwarded-for": "10.9.8.7" } }));
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.tokens[0].symbol, "USDT");
  assert.deepEqual(calls.map((c) => c.keyed), [true, false]); // one keyed try, one keyless retry
  calls.length = 0;
  await GET(new Request("http://x/api/bridge?action=tokens&chain=137", { headers: { "x-forwarded-for": "10.9.8.7" } }));
  assert.ok(calls.length >= 1 && calls.every((c) => !c.keyed), "the rejected key is skipped afterwards");
});
