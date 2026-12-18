// lib/client/hyperBigBlocks.ts: the HyperCore evmUserModify action's MessagePack (hand-encoded: the app doesn't ship a
// msgpack library) equals @msgpack/msgpack's, so the phantom-agent hash Hyperliquid checks is the one signed.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { createRequire } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(import.meta.url);
const { encode } = require("@msgpack/msgpack");
const { packEvmUserModify } = await import("../lib/client/hyperBigBlocks.ts");

test("evmUserModify msgpack matches the reference encoder, on and off", () => {
  for (const on of [true, false]) assert.deepEqual([...packEvmUserModify(on)], [...encode({ type: "evmUserModify", usingBigBlocks: on })]);
});
