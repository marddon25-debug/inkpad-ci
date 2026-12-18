import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

// lib/*.ts uses extension-less relative imports (bundler resolution); teach plain node to resolve them to .ts.
register("data:text/javascript," + encodeURIComponent(`
export async function resolve(spec, ctx, next) {
  try { return await next(spec, ctx); } catch (e) {
    if (e.code === "ERR_MODULE_NOT_FOUND" && spec.startsWith(".") && !/\\.[mc]?[jt]s$/.test(spec)) return next(spec + ".ts", ctx);
    throw e;
  }
}`), import.meta.url);

const m = await import("../lib/arcFeeResolver.ts");
const { resolveArcTokenFees, ARC_DYN_FEE_HOOK, ARC_LEGACY_HOOK_TAXSPLIT, ARC_LEGACY_HOOK_V4, ArcFeeResolveError } = m;

const TOKEN = "0x1111111111111111111111111111111111111111";
const QUOTE = "0x2222222222222222222222222222222222222222";
const ZERO = "0x0000000000000000000000000000000000000000";
const is = (a, b) => a.toLowerCase() === b.toLowerCase();

// Mock chain: dyn token on the dyn hook; legacy token on a legacy hook (directional getters revert there).
function mockRead({ dyn = false, legacyHook = null } = {}) {
  const calls = [];
  const read = async ({ address, functionName }) => {
    calls.push(`${address}:${functionName}`);
    if (is(address, ARC_DYN_FEE_HOOK)) {
      if (functionName === "feeConfigOf") return dyn ? [100, 120, 300, 400, true] : [0, 0, 0, 0, false];
      if (functionName === "buyFeeBps") return [100n, 300n];
      if (functionName === "sellFeeBps") return [120n, 400n];
    }
    if (legacyHook && is(address, legacyHook)) {
      if (functionName === "quoteOf") return QUOTE;
      if (functionName === "feeBpsOf") return [100n, 250n];
    }
    if (functionName === "quoteOf") return ZERO;
    throw new Error("execution reverted");
  };
  return { read, calls };
}

test("dyn token returns directional buy/sell", async () => {
  const { read } = mockRead({ dyn: true });
  const r = await resolveArcTokenFees(read, TOKEN);
  assert.equal(r.shape, "dyn");
  assert.equal(r.hook, ARC_DYN_FEE_HOOK);
  assert.equal(r.buyBps, 400);
  assert.equal(r.sellBps, 520);
  assert.equal(r.feeBps, undefined);
});

test("legacy token returns symmetric feeBps and never calls directional getters", async () => {
  for (const hook of [ARC_LEGACY_HOOK_TAXSPLIT, ARC_LEGACY_HOOK_V4]) {
    const { read, calls } = mockRead({ legacyHook: hook });
    const r = await resolveArcTokenFees(read, TOKEN);
    assert.equal(r.shape, "legacy-symmetric");
    assert.equal(r.hook, hook);
    assert.equal(r.feeBps, 350);
    assert.equal(r.buyBps, undefined);
    assert.equal(r.sellBps, undefined);
    assert.ok(!calls.some((c) => /buyFeeBps|sellFeeBps/.test(c)));
  }
});

test("a known legacy hook hint skips the other hooks", async () => {
  const { read, calls } = mockRead({ legacyHook: ARC_LEGACY_HOOK_V4 });
  const r = await resolveArcTokenFees(read, TOKEN, { hooks: ARC_LEGACY_HOOK_V4 });
  assert.equal(r.feeBps, 350);
  assert.ok(!calls.some((c) => c.toLowerCase().startsWith(ARC_DYN_FEE_HOOK.toLowerCase())));
});

test("unknown token errors honestly (no silent 0)", async () => {
  const { read } = mockRead();
  await assert.rejects(() => resolveArcTokenFees(read, TOKEN), (e) => e instanceof ArcFeeResolveError && /Could not resolve fees/.test(e.message) && /Not a zero-fee token/.test(e.message));
});

test("dyn hint without a config errors", async () => {
  const { read } = mockRead();
  await assert.rejects(() => resolveArcTokenFees(read, TOKEN, ARC_DYN_FEE_HOOK), ArcFeeResolveError);
});
