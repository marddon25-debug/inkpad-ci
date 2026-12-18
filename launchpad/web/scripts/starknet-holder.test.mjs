// $STARKPAD holder tier (lib/starknet/holder.ts): threshold math in BigInt, fail-closed fee, sender binding.
// Offline: no network, no wallet, no key.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { register, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const H = await import("../lib/starknet/holder.ts");

const ALICE = "0x0123abc";
const ALICE_PADDED = "0x" + "0".repeat(57) + "123abc";
const BOB = "0x0456def";

test("token facts: address, 18 decimals, 1B supply = 10^27 raw (matches on-chain total_supply)", () => {
  assert.equal(H.STARKPAD_TOKEN, "0x39db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779");
  assert.equal(H.STARKPAD_DECIMALS, 18);
  assert.equal(H.STARKPAD_SUPPLY_RAW, 10n ** 27n);
  assert.equal(H.STARKPAD_SUPPLY_RAW, BigInt("0x33b2e3c9fd0803ce8000000"));
  assert.equal(typeof H.STARKPAD_SUPPLY_RAW, "bigint");
});

test("toRaw is exact BigInt decimal parsing, no floats", () => {
  assert.equal(H.toRaw("1000000000", 18), 10n ** 27n);
  assert.equal(H.toRaw("0.1", 18), 10n ** 17n);
  assert.equal(H.toRaw("1000000.000000000000000001", 18), 10n ** 24n + 1n);
  assert.equal(H.toRaw("1.5", 0), null); // more decimals than the token has
  for (const bad of ["", "1e9", "-1", "1,000", "abc", "0x10"]) assert.equal(H.toRaw(bad, 18), null, bad);
  // a float would lose this: 9007199254740993 is not representable as a double
  assert.equal(H.toRaw("9007199254740993", 0), 9007199254740993n);
});

test("0.1% threshold = 1,000,000 STARKPAD = 10^24 raw; at least means >=", () => {
  const t = H.holderThresholdRaw();
  assert.equal(t, 10n ** 24n);
  assert.equal(t, H.toRaw("1000000", 18));
  assert.equal(H.meetsThreshold(t, t), true);
  assert.equal(H.meetsThreshold(t - 1n, t), false); // one wei short
  assert.equal(H.meetsThreshold(t + 1n, t), true);
  assert.equal(H.meetsThreshold(0n, t), false);
});

test("threshold rounds UP on a supply that doesn't divide evenly, and rejects bad input", () => {
  assert.equal(H.holderThresholdRaw(10_001n, 10), 11n); // 10.001 -> 11
  assert.equal(H.holderThresholdRaw(10_000n, 10), 10n);
  assert.throws(() => H.holderThresholdRaw(0n, 10));
  assert.throws(() => H.holderThresholdRaw(10n ** 27n, 0));
  assert.throws(() => H.holderThresholdRaw(10n ** 27n, 1.5));
  assert.throws(() => H.holderThresholdRaw(1e27, 10)); // a number, not a bigint
});

test("meetsThreshold refuses anything that isn't a non-negative bigint", () => {
  const t = H.holderThresholdRaw();
  for (const v of [1e30, "1000000000000000000000000000", null, undefined, -1n, NaN]) assert.equal(H.meetsThreshold(v, t), false, String(v));
});

test("holder rate: 50% off 30 bps = 15 bps; env clamps; never above normal; fee off stays off", () => {
  assert.equal(H.holderRateBps(30), 15);
  assert.equal(H.holderRateBps(30, 0), 30);
  assert.equal(H.holderRateBps(30, 100), 0);
  assert.equal(H.holderRateBps(25, 50), 12); // floors
  assert.equal(H.holderRateBps(0, 50), 0);
  assert.equal(H.holderDiscountPct(undefined), 50);
  assert.equal(H.holderDiscountPct("40"), 40);
  assert.equal(H.holderDiscountPct("250"), 100);
  assert.equal(H.holderDiscountPct("50%"), 50);
  assert.equal(H.holderMinBps(""), 10);
  assert.equal(H.holderMinBps("0"), 1);
});

const rich = async () => 10n ** 24n;
const poor = async () => 10n ** 24n - 1n;

test("fail closed: an RPC error, junk balance or bad address is the normal fee", async () => {
  const boom = H.createHolderChecker({ read: async () => { throw new Error("rpc down"); } });
  assert.equal(await boom.isHolder(ALICE), false);
  const junk = H.createHolderChecker({ read: async () => "1000000000000000000000000000" });
  assert.equal(await junk.isHolder(ALICE), false);
  const neg = H.createHolderChecker({ read: async () => -5n });
  assert.equal(await neg.isHolder(ALICE), false);
  const ok = H.createHolderChecker({ read: rich });
  assert.equal(await ok.isHolder("not an address"), false);
  assert.equal(await ok.isHolder("0x0"), false);
  assert.deepEqual(await H.decideHolderFee(30, ALICE, boom.isHolder), { bps: 30, normalBps: 30, holder: false });
  assert.deepEqual(await H.decideHolderFee(30, ALICE, async () => { throw new Error("x"); }), { bps: 30, normalBps: 30, holder: false });
  assert.deepEqual(await H.decideHolderFee(30, ALICE, H.createHolderChecker({ read: poor }).isHolder), { bps: 30, normalBps: 30, holder: false });
  assert.deepEqual(await H.decideHolderFee(30, ALICE, ok.isHolder), { bps: 15, normalBps: 30, holder: true });
  assert.deepEqual(await H.decideHolderFee(0, ALICE, ok.isHolder), { bps: 0, normalBps: 0, holder: false });
});

test("cache: one read per address per <= 60 s, failures not cached, one read in flight", async () => {
  let now = 0, reads = 0, fail = true;
  const c = H.createHolderChecker({ now: () => now, ttlMs: 600_000, read: async () => { reads++; if (fail) throw new Error("x"); return 10n ** 24n; } });
  assert.equal(await c.isHolder(ALICE), false);
  fail = false;
  assert.equal(await c.isHolder(ALICE), true); // the failure was not cached
  assert.equal(reads, 2);
  await Promise.all([c.isHolder(ALICE), c.isHolder(ALICE_PADDED)]);
  assert.equal(reads, 2); // cached, and the padded spelling is the same key
  now = 59_999; await c.isHolder(ALICE); assert.equal(reads, 2);
  now = 60_000; await c.isHolder(ALICE); assert.equal(reads, 3); // ttl capped at 60 s even when asked for more
  const d = H.createHolderChecker({ read: async () => { reads++; await new Promise((r) => setTimeout(r, 5)); return 1n; } });
  const r0 = reads; await Promise.all([d.isHolder(BOB), d.isHolder(BOB), d.isHolder(BOB)]); assert.equal(reads - r0, 1);
});

test("sender binding: only the signer's own balance counts; someone else's holder address gives nothing", async () => {
  const seen = [];
  const check = async (a) => { seen.push(a); return a === H.holderKey(ALICE); }; // Alice holds, Bob doesn't
  // Bob signs but names Alice as the holder: no discount, and Alice's balance is never even read
  assert.deepEqual(await H.decideHolderFee(30, BOB, check, { holder: ALICE }), { bps: 30, normalBps: 30, holder: false });
  assert.deepEqual(seen, []);
  // Bob signs as himself: his own balance decides
  assert.equal((await H.decideHolderFee(30, BOB, check)).bps, 30);
  // Alice signs (any spelling of her address): discount
  assert.equal((await H.decideHolderFee(30, ALICE_PADDED, check, { holder: ALICE })).bps, 15);
  assert.equal((await H.decideHolderFee(30, ALICE, check)).bps, 15);
  assert.equal(H.boundHolder(BOB, ALICE), "");
  assert.equal(H.boundHolder("", ALICE), "");
  assert.equal(H.boundHolder(ALICE, ALICE_PADDED), "0x123abc");
});

test("vetted early preview: holders see a mark at once, everyone else after the window", () => {
  const now = 100 * 3_600_000;
  const fresh = now - 3_600_000, old = now - 25 * 3_600_000;
  assert.equal(H.vetVisible(fresh, true, now, 24), true);
  assert.equal(H.vetVisible(fresh, false, now, 24), false);
  assert.equal(H.vetVisible(old, false, now, 24), true);
  assert.equal(H.vetVisible(undefined, false, now, 24), true);
  assert.equal(H.vetVisible(fresh, false, now, 0), true);
});

test("server wiring: every Starknet app-fee path passes its signer to the holder rate", () => {
  const fees = read("lib/server/starknet/fees.ts");
  assert.match(fees, /export async function swapFeeFor\(tokens: string\[\], sender\?: string\)/);
  assert.match(fees, /export async function bundleAppFeeFor\(legsTotal: bigint, payer: string\)/);
  const curve = read("lib/server/starknet/curve.ts");
  // bundles (audit 2026-12-07 #2): the holder rate only for a payer proven by signature; else the normal rate
  assert.match(curve, /holderOk \? await bundleAppFeeFor\(spend, payer\) : bundleAppFee\(spend, payer\)/);
  assert.match(curve, /swapFeeFor\(\[token\], holderOk \? payer : undefined\)/);
  // (curve pad v4 added the payer's own-transaction flag after it: the holder proof stays the 7th argument)
  assert.match(curve, /planCurveBundle\(payer, token, r, entries, done, slip, o\.holderAuth === true, b\.ownTx !== false\)/);
  assert.match(curve, /async function planCurveBundle\(payer: string, token: string, [^)]*, slip: number, holderOk = false, ownTx = true\)/);
  assert.match(curve, /planEkuboBundle\(payer, token, entries, done, slip, o\.holderAuth === true\)/);
  // the launch's bundle fee stays holder-aware: its calls only work for the creator (the pad's create is the caller's)
  assert.match(curve, /bundleAppFeeFor\(inTx\.reduce/);
  const route = read("app/api/starknet/curve/route.ts");
  assert.match(route, /snConditionAuthorized\(req, String\(body\.payer \?\? ""\)\)/);
  assert.match(route, /planBundle\(body, \{ holderAuth \}\)/);
  // a slow holder read: the normal rate, the on-chain fee line kept (#6)
  assert.match(fees, /withinMs\(holderRate\(base\.bps, sender\), HOLDER_READ_MS\)/);
  assert.match(read("lib/server/starknet/launch.ts"), /holderRate\(p\.platform\.buyBps, p\.creator\)/);
  const srv = read("lib/server/starknet/holder.ts");
  assert.match(srv, /^import "server-only";/);
  assert.match(srv, /"balance_of", \[address\], "latest"/);
});

test("holder read deadline: a slow read answers null (normal rate) in time; a fast one passes through", async () => {
  const F = await import("../lib/server/starknet/fees.ts");
  assert.ok(F.HOLDER_READ_MS > 0 && F.HOLDER_READ_MS < 1_500, "inside planSwap's 1.5 s box around swapFeeFor");
  const t0 = Date.now();
  assert.equal(await F.withinMs(new Promise(() => {}), 50), null);
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(await F.withinMs(Promise.resolve({ bps: 15 }), 50), { bps: 15 });
  assert.equal(await F.withinMs(Promise.reject(new Error("rpc down")), 50), null);
});
