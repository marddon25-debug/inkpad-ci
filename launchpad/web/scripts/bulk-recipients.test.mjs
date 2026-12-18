import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

// Resolve extensionless relative imports and the @/ alias (Next/tsc style) to .ts.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  if (spec.startsWith(".") && !/\\.[cm]?[jt]s$/.test(spec)) { try { return await next(spec + ".ts", ctx); } catch {} }
  if (spec.startsWith("@/")) return next(${JSON.stringify(new URL("../", import.meta.url).href)} + spec.slice(2) + ".ts", ctx);
  return next(spec, ctx);
}`));

const { parseRecipients } = await import("../lib/bulkRecipients.ts");

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";

test("parses comma, space and tab separated lines", () => {
  const { rows, errors } = parseRecipients(`${A}, 25\n${B} 10.5\n${A.replace(/1/g, "3")}\t100`, 100);
  assert.equal(errors.length, 0);
  assert.deepEqual(rows.map((r) => r.amount), ["25", "10.5", "100"]);
  assert.equal(rows[0].address, "0x1111111111111111111111111111111111111111");
});

test("skips a CSV header row without an error", () => {
  const { rows, errors } = parseRecipients(`address,amount\n${A},5`, 100);
  assert.equal(rows.length, 1);
  assert.equal(errors.length, 0);
});

test("rejects bad addresses and non-positive / non-numeric amounts", () => {
  const { rows, errors } = parseRecipients(`0xnope,5\n${A},0\n${B},abc\n${A},-1`, 100);
  assert.equal(rows.length, 0);
  assert.equal(errors.length, 4);
});

test("de-duplicates by address (case-insensitive)", () => {
  const { rows, errors } = parseRecipients(`${A},5\n${A.toUpperCase().replace("0X", "0x")},9`, 100);
  assert.equal(rows.length, 1);
  assert.match(errors[0], /duplicate/);
});

test("caps at max and reports the overflow", () => {
  const many = Array.from({ length: 5 }, (_, i) => `0x${String(i + 1).repeat(40)},1`).join("\n");
  const { rows, errors } = parseRecipients(many, 3);
  assert.equal(rows.length, 3);
  assert.match(errors.at(-1), /first 3 rows/);
});

test("checksums the returned address", () => {
  const lower = "0xabcdef0123456789abcdef0123456789abcdef01";
  const { rows } = parseRecipients(`${lower},1`, 100);
  assert.notEqual(rows[0].address, lower); // mixed-case EIP-55 checksum, not the all-lower input
  assert.equal(rows[0].address.toLowerCase(), lower);
});

test("a public-key wallet or burn address in the list is refused (lib/recipientSafety.ts)", () => {
  const { rows, errors } = parseRecipients(`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266, 5\n${A}, 1`, 10);
  assert.equal(rows.length, 1);
  assert.match(errors[0], /^Line 1: That is a public test wallet/);
});
