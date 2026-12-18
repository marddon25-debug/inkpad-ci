// STARKPad bulk send (lib/starknet/bulkSend.ts): the pasted list → exact raw amounts, every bad line named, chunks of
// BULK_PER_TX transfers with canonical felts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const B = await import("../lib/starknet/bulkSend.ts");

const A1 = "0x05a2f7dd43695287e838d7b9f7892f25a07bd4e0ca4fec1fea9d99af8c6c45fb";
const A2 = "0x150113cc96960219410032dbf24e7fdb7f522818541a03f5c62178a292c44f0";

test("exact decimal amounts, no float rounding", () => {
  assert.equal(B.toRaw("1.5", 18), 1_500_000_000_000_000_000n);
  assert.equal(B.toRaw("0.000001", 6), 1n);
  assert.equal(B.toRaw("0.0000001", 6), null);
  assert.equal(B.toRaw("0", 6), null);
  assert.equal(B.toRaw("1e3", 6), null);
  assert.equal(B.toRaw("-1", 6), null);
});

test("lines with their own amounts, separators, comments and an amount for everyone", () => {
  const p = B.parseBulk(`${A1} 25\n# team\n\n${A2},10.5\n${A1}`, 6, "1");
  assert.deepEqual(p.errors, []);
  assert.equal(p.rows.length, 3);
  assert.equal(p.rows[0].raw, 25_000_000n);
  assert.equal(p.rows[1].raw, 10_500_000n);
  assert.equal(p.rows[2].raw, 1_000_000n);
  assert.equal(p.total, 36_500_000n);
  assert.equal(p.duplicates, 1);
  assert.equal(p.rows[1].to, "0x0" + A2.slice(2));
});

test("every bad line is named; no amount and no default is an error", () => {
  const p = B.parseBulk(`0xZZ 1\nnot-an-address 2\n${A1} 1.1234567\n${A2}\n${A1} 1 2`, 6);
  assert.equal(p.rows.length, 0);
  assert.equal(p.errors.length, 5);
  assert.match(p.errors[2], /Line 3/);
  assert.match(p.errors[3], /no amount/);
  assert.ok(B.parseBulk(A1, 6, "x").errors.some((e) => /isn't an amount/.test(e)));
});

test("the fewest even chunks of at most BULK_PER_TX transfers, u256 calldata", () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ line: i + 1, to: A1, raw: BigInt(i + 1) << 130n }));
  const c = B.bulkCalls("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", rows);
  assert.equal(B.BULK_PER_TX, 135);
  assert.deepEqual(c.map((x) => x.length), [125, 125]);
  assert.deepEqual(B.bulkCalls("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", rows, 700).map((x) => x.length), [250]);
  assert.equal(c[0][0].entry_point, "transfer");
  assert.equal(c[0][0].calldata.length, 3);
  assert.equal(BigInt(c[0][0].calldata[1]) + (BigInt(c[0][0].calldata[2]) << 128n), 1n << 130n);
  assert.throws(() => B.bulkCalls("nope", rows));
});
