// lib/tron/address.ts: base58check T-addresses <-> 0x41 hex <-> 20-byte ABI hex, and TVM CREATE2
// (keccak256(0x41 ++ factory ++ salt ++ initCodeHash)) for SunSwap v2 pairs. Every vector below
// was read from chain on 2026-10-12 (Router02.factory()/WETH(), factory.getPair / allPairs).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const a = await import("../lib/tron/address.ts");
const { TRON_STATIC } = await import("../lib/tron/deployments.ts");

const PAIRS = [
  ["TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY", "0x689abaeeed3f0bb3585773192e23224cac25dd41"], // mainnet SunSwap v2 factory
  ["TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR", "0x891cdb91d149f23b1a45d9c5ca78a88d0cb44c18"], // mainnet WTRX
  ["TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a", "0xfb3b3134f13ccd2c81f4012e53024e8135d58fee"], // Nile WTRX
  ["TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c"], // mainnet USDT
];

test("T-address <-> hex round trips (known pairs)", () => {
  for (const [t, hex] of PAIRS) {
    assert.equal(a.isTronAddress(t), true, t);
    assert.equal(a.tronToEvm(t), hex);
    assert.equal(a.tronToHex41(t), `41${hex.slice(2)}`);
    assert.equal(a.hexToTron(hex), t);
    assert.equal(a.hexToTron(`41${hex.slice(2)}`), t);
    assert.equal(a.hexToTron(`0x41${hex.slice(2)}`), t);
    assert.equal(a.hexToTron(hex.toUpperCase().replace("0X", "0x")), t);
    assert.equal(a.hexToTron(`0x${"0".repeat(24)}${hex.slice(2)}`), t, "32-byte ABI word");
    assert.equal(a.normalizeTron(hex), t);
    assert.equal(a.normalizeTron(t), t);
  }
});

test("invalid addresses are refused, never coerced", () => {
  const bad = [
    "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaZ", // checksum
    "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAa", // length
    "0x689abaeeed3f0bb3585773192e23224cac25dd41", // hex is not a T-address
    "tkwjdrqkqhisa1x8hudhefrevtzw4pmaay",
    "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMA0Y", // '0' is not base58
    "", null, undefined, 42,
  ];
  for (const b of bad) assert.equal(a.isTronAddress(b), false, String(b));
  assert.throws(() => a.tronToHex41("TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaZ"));
  assert.throws(() => a.hexToTron("0x1234"));
  assert.throws(() => a.hexToTron("42689abaeeed3f0bb3585773192e23224cac25dd41"));
  assert.equal(a.normalizeTron("nonsense"), null);
});

test("zero and dead sinks", () => {
  assert.equal(a.TRON_ZERO, "T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb");
  assert.equal(a.tronToEvm(a.TRON_DEAD), "0x000000000000000000000000000000000000dead");
});

test("base58 keeps leading zero bytes", () => {
  const bytes = Uint8Array.from([0, 0, 1, 2, 255]);
  assert.deepEqual(a.base58Decode(a.base58Encode(bytes)), bytes);
  assert.equal(a.base58Decode("0OIl"), null);
});

test("TVM CREATE2: mainnet WTRX/USDT pair", () => {
  const main = TRON_STATIC.find((c) => c.key === "tron-mainnet");
  assert.equal(main.sunswapV2InitCodeHash, a.SUNSWAP_V2_INIT_CODE_HASH_MAINNET);
  const pair = a.sunswapV2PairFor(main.sunswapV2Factory, main.wtrx, "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", main.sunswapV2InitCodeHash);
  assert.equal(pair, "TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ");
  // order-independent
  assert.equal(a.sunswapV2PairFor(main.sunswapV2Factory, "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", main.wtrx, main.sunswapV2InitCodeHash), pair);
});

test("TVM CREATE2: Nile uses a DIFFERENT init code hash (allPairs(0))", () => {
  const nile = TRON_STATIC.find((c) => c.key === "tron-nile");
  assert.equal(nile.sunswapV2InitCodeHash, a.SUNSWAP_V2_INIT_CODE_HASH_NILE);
  assert.notEqual(nile.sunswapV2InitCodeHash, a.SUNSWAP_V2_INIT_CODE_HASH_MAINNET);
  const t0 = "TF17BgPaZYbz8oxbjhriubPDsA7ArKoLX3";
  const t1 = "TLjjsD8yjxMrf117q1x8q6K7xjWpoV3GD8";
  assert.deepEqual(a.sortTokens(t1, t0), [t0, t1]);
  assert.equal(a.sunswapV2PairFor(nile.sunswapV2Factory, t0, t1, nile.sunswapV2InitCodeHash), "TQY61Qahwvmc3BVit5n6q9MQAraSDxgyKn");
  // the mainnet hash on Nile would compute a wrong (non-existent) pair
  assert.notEqual(a.sunswapV2PairFor(nile.sunswapV2Factory, t0, t1, a.SUNSWAP_V2_INIT_CODE_HASH_MAINNET), "TQY61Qahwvmc3BVit5n6q9MQAraSDxgyKn");
});

test("identical tokens have no pair", () => {
  assert.throws(() => a.sortTokens("TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t"));
});
