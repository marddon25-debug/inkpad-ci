// Relay /quote/v3 (keyed) answers in the v2 shape (lib/relayQuoteV3.ts), and the bridge using it when RELAY_API_KEY
// is set (owner 2026-12-17: "not all chains are working for the bridges ... make sure they all work perfectly").
// Relay throttles keyless /quote since 2026-12-11 and retires it 2027-02-23.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const R = await import("../lib/relayQuoteV3.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const USER = "0x1111111111111111111111111111111111111111";
const v3 = {
  requestId: "0xabc",
  steps: [
    { id: "approve", action: "Approve", kind: "transaction", status: "incomplete", data: { from: USER, to: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", data: "0x095ea7b3", value: "0", chainId: 42161 } },
    { id: "deposit", action: "Confirm", kind: "transaction", status: "incomplete", data: { from: USER, to: "0xf70da97812cb96acdf810712aa562db8dfa3dbef", data: "0x1234", value: "0", chainId: 42161 } },
  ],
  fees: {
    execution: { usd: "0.02", amount: "1", amountFormatted: "0.000001" },
    swap: { usd: "0.01", amount: "1", amountFormatted: "0.000001" },
    platform: { usd: "0.03", amount: "1", amountFormatted: "0.000001" },
    app: { usd: null, amount: null, amountFormatted: null },
    sponsored: { usd: "0", amount: "0", amountFormatted: "0" },
    currency: { chainId: 42161, symbol: "USDC", decimals: 6 },
  },
  originGas: { amountUsd: "0.004", amount: "1" },
  details: { currencyOut: { amount: "19900000", minimumAmount: "19800000", amountUsd: "19.9", currency: { decimals: 6 } }, timeEstimate: 4 },
};

test("v3 flat steps become v2 steps with one item each and the top-level requestId", () => {
  const o = R.relayV3ToV2(v3);
  assert.equal(o.steps.length, 2);
  assert.deepEqual(o.steps.map((s) => s.id), ["approval", "deposit"]);
  for (const s of o.steps) {
    assert.equal(s.kind, "transaction");
    assert.equal(s.requestId, "0xabc");
    assert.equal(s.items.length, 1);
    assert.equal(s.items[0].data.chainId, 42161);
  }
  assert.equal(o.steps[1].items[0].data.to, "0xf70da97812cb96acdf810712aa562db8dfa3dbef");
  assert.equal(o.requestId, "0xabc");
});

test("v3 fees map to v2: relayer = execution + platform, gas = originGas, app only when priced", () => {
  const o = R.relayV3ToV2(v3);
  assert.equal(Number(o.fees.relayer.amountUsd).toFixed(2), "0.05");
  assert.equal(o.fees.gas.amountUsd, "0.004");
  assert.equal(o.fees.app, undefined);
  assert.deepEqual(o.details, v3.details);
});

test("a step still in the v2 shape passes through; error bodies keep their message; junk gives no steps", () => {
  const o = R.relayV3ToV2({ steps: [{ id: "deposit", kind: "transaction", requestId: "0x1", items: [{ data: { to: "0x2" } }, { data: { to: "0x3" } }] }] });
  assert.equal(o.steps[0].items.length, 2);
  assert.equal(R.relayV3ToV2({ message: "Amount too low", errorCode: "AMOUNT_TOO_LOW" }).message, "Amount too low");
  assert.equal(R.relayV3ToV2(null).steps, undefined);
  assert.equal(R.relayV3ToV2("x").steps, undefined);
  assert.equal(R.relayV3ToV2({ steps: [{ id: "deposit", kind: "transaction" }] }).steps[0].items.length, 0);
});

test("v3 request bodies drop the fields Relay removed; topupGas stays", () => {
  const b = R.v3Body({ user: USER, amount: "1", useExternalLiquidity: true, useFallbacks: true, protocolVersion: "v2", topupGas: true, topupGasAmount: "250000" });
  assert.equal(b.useExternalLiquidity, undefined);
  assert.equal(b.useFallbacks, undefined);
  assert.equal(b.protocolVersion, undefined);
  assert.equal(b.topupGas, true);
  assert.equal(b.topupGasAmount, "250000");
});

test("a refused key is told apart from a refused route", () => {
  assert.equal(R.relayKeyRejected(401, {}), true);
  assert.equal(R.relayKeyRejected(403, {}), true);
  assert.equal(R.relayKeyRejected(400, { errorCode: "UNAUTHORIZED_QUOTE" }), true);
  assert.equal(R.relayKeyRejected(400, { message: "Invalid API key" }), true);
  assert.equal(R.relayKeyRejected(400, { errorCode: "NO_SWAP_ROUTES_FOUND", message: "no routes" }), false);
  assert.equal(R.relayKeyRejected(429, { message: "rate limit" }), false);
  assert.equal(R.relayKeyRejected(200, {}), false);
});

test("the bridge quotes Relay through /quote/v3 with the server-only key, keyless /quote as the fallback", () => {
  const s = read("lib/server/starknet/srcswap.ts");
  assert.match(s, /relayQuoteCall\(body, ms\)/);
  assert.match(s, /\$\{RELAY\}\/quote\/v3`[^\n]*"x-api-key": key/);
  assert.match(s, /process\.env\.RELAY_API_KEY/);
  assert.match(s, /relayV3ToV2\(r\.json\)/);
  assert.match(s, /return call\(`\$\{RELAY\}\/quote`, \{ method: "POST"/);
  assert.doesNotMatch(read("lib/relayQuoteV3.ts"), /NEXT_PUBLIC_|RELAY_API_KEY\s*=/);
});
