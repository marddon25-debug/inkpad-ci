// Curve pad v4 deploy kit (cairo/scripts/curve-v4-lib.mjs + deploy-curve-v4.mjs; docs/STARKPAD_CURVE_V4_DEPLOY.md): the
// artifact guard (class hash AND compiled class hash pinned, superseded builds refused) and the constructor. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
const L = await import("../cairo/scripts/curve-v4-lib.mjs");
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const PINS = { classHash: "0x123", compiledClassHash: "0x456" };

test("guard: only the pinned class with the pinned compiled hash, Sierra 1.10.0; superseded builds never", () => {
  assert.deepEqual(L.curveV4Guard({ classHash: "0x123", compiledClassHash: "0x456", sierraVersion: "1.10.0" }, PINS), { ok: true });
  assert.match(L.curveV4Guard({ classHash: "0x124", compiledClassHash: "0x456" }, PINS).why, /class hash .* != pinned/);
  assert.match(L.curveV4Guard({ classHash: "0x123", compiledClassHash: "0x457" }, PINS).why, /compiled class hash/);
  assert.match(L.curveV4Guard({ classHash: "0x123", compiledClassHash: null }, PINS).why, /no CASM/);
  assert.match(L.curveV4Guard({ classHash: "0x123", compiledClassHash: "0x456", sierraVersion: "1.7.0" }, PINS).why, /1\.10\.0 only/);
  for (const h of L.CURVE_V4_NEVER_DECLARE) assert.match(L.curveV4Guard({ classHash: h, compiledClassHash: "0x456" }, { classHash: h, compiledClassHash: "0x456" }).why, /superseded/);
  assert.equal(L.curveV4Guard({ classHash: "0x123", compiledClassHash: "0x456" }, { classHash: null }).ok, false, "no pins = nothing declarable");
  // the committed pins are a hash pair, or unset (then the kit refuses everything)
  const p = L.CURVE_V4_PINNED;
  assert.ok((p.classHash === null && p.compiledClassHash === null) || (/^0x[0-9a-f]+$/.test(p.classHash) && /^0x[0-9a-f]+$/.test(p.compiledClassHash)));
  if (p.classHash) assert.ok(p.casmFelts > 0 && p.casmFelts <= 81_920);
});

test("constructor: 17 felts, the DECLARED token class, fee range checked", () => {
  const c = L.curveV4Ctor({ owner: "0x6c9", feeRecipient: "0x6c9", core: "0x5dd", positions: "0x2e0", quote: "0x471" });
  assert.equal(c.length, 17);
  assert.equal(BigInt(c[4]), BigInt(L.DECLARED_TOKEN_CLASS));
  assert.deepEqual(c.slice(5).map((x) => BigInt(x)), [3402823669209384634633746074317682114n, 19802n, 0x471n, 49_000n * 10n ** 18n, 0n, 12_250n * 10n ** 18n, 0n, 100n, 30n, 10000n, 100n, 600n]);
  assert.throws(() => L.curveV4Ctor({ owner: "0x1", feeRecipient: "0x1", core: "0x1", positions: "0x1", quote: "0x1", tokenClass: "0x99" }), /declared/);
  assert.throws(() => L.curveV4Ctor({ owner: "0x1", feeRecipient: "0x1", core: "0x1", positions: "0x1", quote: "0x1", maxBps: 700 }), /fee range/);
  // the same token class the app records for v1 (curvePad.json) and the fork test pins
  assert.equal(BigInt(JSON.parse(read("lib/starknet/curvePad.json")).tokenClass), BigInt(L.DECLARED_TOKEN_CLASS));
  assert.match(read("cairo/starkpad_curve/tests/test_v4_fork.cairo"), new RegExp(L.DECLARED_TOKEN_CLASS.slice(2)));
});

test("curvePad.json v4 record: the fields lib/starknet/curvePad.ts reads", () => {
  const r = L.curveV4Record({ pad: "0xabc", padClass: "0x123", deployBlock: 7 });
  for (const k of ["pad", "padClass", "tokenClass", "deployBlock", "padSalt", "protocolFeeBps", "protocolFeeMinBps", "protocolFeeMaxBps", "lpBaseFee", "tickSpacing", "platformSupplyBps", "maxLaunchFeeBps", "maxLaunchFeeWindow", "maxPremiumExempt"]) assert.ok(k in r, k);
  assert.equal(r.padSalt, "0x" + Buffer.from("StarkPadCurveV4a").toString("hex"));
});

test("kit: declares only --artifacts files with the pinned compiled hash, never target/", () => {
  const k = read("cairo/scripts/deploy-curve-v4.mjs");
  assert.match(k, /compiledClassHash: CURVE_V4_PINNED\.compiledClassHash/);
  assert.match(k, /a local build directory, not the CI artifact/);
  assert.doesNotMatch(k, /starkpad_curve\/target\/release/);
  assert.match(k, /--mainnet/);
});
