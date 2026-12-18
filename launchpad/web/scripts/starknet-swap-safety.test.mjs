// The token page's trade safety, offline: exact amounts (Max never rounds above the balance,
// what is typed is what the server reads) and the pool shapes always tried for Launchy tokens.
import assert from "node:assert/strict";
import test from "node:test";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/client/starknetTx.ts");
const SW = await import("../lib/server/starknet/swap.ts");
const L = await import("../lib/server/starknet/launch.ts");

test("Max: the exact raw balance round-trips (a float overshoots)", () => {
  const raw = 4844275994076928930680314n; // a real holder: float formatting gave 4844275.994076929 (> balance)
  const s = C.rawToDecimal(raw, 18);
  assert.equal(s, "4844275.994076928930680314");
  assert.equal(C.decimalToRawExact(s, 18), raw);
  assert.equal(L.decimalToRaw(s, 18), raw); // what the server reads
  assert.ok(String(Number(raw) / 1e18) !== s);
});

test("tiny and whole balances format as plain numbers (never 1e-7)", () => {
  assert.equal(C.rawToDecimal(100000000000n, 18), "0.0000001");
  assert.equal(C.rawToDecimal(5n * 10n ** 18n, 18), "5");
  assert.equal(C.rawToDecimal(0n, 18), "0");
  assert.equal(C.rawToDecimal(-1n, 18), "0");
  assert.equal(C.rawToDecimal(1n, 6), "0.000001");
});

test("typed amounts parse exactly like the server", () => {
  for (const [s, d] of [["10", 18], [".5", 18], ["1.", 18], ["0.000001", 6], ["123.456789", 6]]) {
    const exp = L.decimalToRaw(s.startsWith(".") ? "0" + s : s.endsWith(".") ? s.slice(0, -1) : s, d);
    assert.equal(C.decimalToRawExact(s, d), exp, s);
  }
  assert.equal(C.decimalToRawExact("", 18), null);
  assert.equal(C.decimalToRawExact(".", 18), null);
  assert.equal(C.decimalToRawExact("1e5", 18), null);
  assert.equal(C.decimalToRawExact("1.2.3", 18), null);
});

test("Launchy's pool shapes: 1% fee in Ekubo's 0.128 fixed point, tick spacing 20000", () => {
  assert.equal(SW.LAUNCHY_POOL_SHAPES.length, 2);
  for (const s of SW.LAUNCHY_POOL_SHAPES) {
    assert.equal(s.fee, (2n ** 128n) / 100n);
    assert.equal(s.tickSpacing, 20000);
    assert.match(s.extension, /^0x[0-9a-f]{60,64}$/);
  }
});
