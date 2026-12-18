// Price reads back off (2026-12-06: hot tapes asked for prices every 2 s and a failed read was retried at once by the
// next caller, which kept AVNU, prod-api.ekubo.org and CoinGecko answering this server's IP with HTTP 429).
// Pinned: a price no source could give is answered at once for PRICE_FAIL_MS; a host that 429s is benched; the
// Ekubo token list is read once for many tokens; AVNU goes through avnuGate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const P = await import("../lib/server/starknet/prices.ts");

const withFetch = async (impl, f) => { const real = globalThis.fetch; globalThis.fetch = impl; try { return await f(); } finally { globalThis.fetch = real; } };

test("every source down: the next callers get the answer at once, no host asked again for PRICE_FAIL_MS", async () => {
  let asked = 0;
  await withFetch(async () => (asked++, new Response("rate limited", { status: 429 })), async () => {
    await assert.rejects(P.quoteUsd("0x0a01", 18), /couldn't price/);
    const first = asked;
    assert.ok(first >= 1);
    for (let i = 0; i < 20; i++) await assert.rejects(P.quoteUsd("0x0a01", 18), /couldn't price/);
    assert.equal(asked, first, "20 more asks sent nothing");
  });
  assert.equal(P.PRICE_FAIL_MS, 20_000);
});

test("hosts that 429 are benched for every token, new tokens included", async () => {
  const stats = P.priceHostStats();
  assert.ok(stats["ekubo-quoter"]?.benchedForMs > 0, "the quoter that 429'd is benched");
  assert.ok(stats["ekubo-api"]?.benchedForMs > 0, "the token list host that 429'd is benched");
  let asked = 0;
  await withFetch(async () => (asked++, new Response("rate limited", { status: 429 })), async () => {
    await assert.rejects(P.quoteUsd("0x0a02", 18), /couldn't price/);
    await assert.rejects(P.quoteUsd("0x0a03", 18), /couldn't price/);
    assert.equal(asked, 0, "AVNU, the quoter and the list are all benched: no request for new tokens either");
  });
});

test("source pins: AVNU through avnuGate, list memo, failures remembered and cleared on success", () => {
  const s = readFileSync(new URL("../lib/server/starknet/prices.ts", import.meta.url), "utf8");
  assert.match(s, /import \{ avnuFetch \} from "\.\/avnuGate";/);
  assert.doesNotMatch(s, /[^u]fetch\(`\$\{AVNU_API\}/);
  assert.match(s, /const list = await ekuboList\(\);/);
  assert.match(s, /failed\.set\(k, Date\.now\(\)\);/);
  assert.match(s, /failed\.delete\(k\);\n  cache\.set\(k, \{ at: Date\.now\(\), usd \}\);/);
  assert.match(s, /hostFetch\("coingecko"/);
  assert.match(s, /hostFetch\("ekubo-quoter"/);
});
