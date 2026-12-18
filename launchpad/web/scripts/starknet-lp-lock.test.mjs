// STARKPad LP lock (cairo/lp_lock, lib/starknet/lpTimeLock.ts, components/starknet/LpLockCard.tsx), offline:
// durations (presets, custom date, 10-year cap, extend only later), the full-range deposit, the one-transaction
// add-and-lock calls, the decoders, and that the contract has no admin path and the card shows rows only from reads.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import fs from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const LOCK = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcde";
Object.assign(process.env, { NEXT_PUBLIC_STARKPAD_LP_LOCK: LOCK, KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
globalThis.fetch = async () => { throw new Error("offline test: no network"); };

const T = await import("../lib/starknet/lpTimeLock.ts");
const C = await import("../lib/starknet/constants.ts");
const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

const NOW = 1_800_000_000, DAY = 86_400;
const KEY = { token0: "0x111", token1: "0x222", fee: 3402823669209384634633746074317682114n, tickSpacing: 19802, extension: "0x0" };

test("on with the deployed address, off without", () => {
  assert.equal(T.lpTimeLockOn(), true);
  assert.equal(BigInt(T.LP_TIME_LOCK), BigInt(LOCK));
});

test("durations: presets, custom date, past / under an hour / over 10 years refused, extend only later", () => {
  assert.deepEqual(T.LOCK_PRESETS.map((p) => p.days), [30, 90, 180, 365]);
  assert.equal(T.unlockAtFor({ days: 30 }, NOW), NOW + 30 * DAY);
  assert.equal(T.unlockAtFor({ days: 365 }, NOW), NOW + 365 * DAY);
  assert.equal(T.unlockAtFor({ date: "2027-03-01" }, NOW), Date.UTC(2027, 2, 1) / 1000);
  assert.equal(T.unlockAtFor({ date: "2020-01-01" }, NOW), null);
  assert.equal(T.unlockAtFor({ date: "not a date" }, NOW), null);
  assert.equal(T.unlockAtFor({ days: 0 }, NOW), null);
  assert.equal(T.unlockAtFor({ days: 1 / 48 }, NOW), null, "30 minutes is under the hour of slack");
  assert.equal(T.unlockAtFor({ days: 3650 }, NOW), null, "the contract's cap, minus slack");
  assert.equal(T.unlockAtFor({ days: 3649 }, NOW), NOW + 3649 * DAY);
  // extend: days count from the current unlock; a custom date at or before it is refused
  assert.equal(T.unlockAtFor({ days: 30 }, NOW, NOW + 10 * DAY), NOW + 40 * DAY);
  assert.equal(T.unlockAtFor({ date: "2027-01-15" }, NOW, Date.UTC(2027, 0, 15) / 1000), null);
});

test("only extension-free pools take outside liquidity", () => {
  assert.equal(T.poolTakesLiquidity("0x0"), true);
  assert.equal(T.poolTakesLiquidity(""), true);
  assert.equal(T.poolTakesLiquidity("0x5ab"), false);
  assert.equal(T.poolTakesLiquidity("junk"), false);
});

test("full-range deposit: the other side follows the price, min liquidity under the estimate", () => {
  const sp = 2n ** 128n * 3n; // price (token1 per token0, raw) = 9
  const d = T.fullRangeDeposit({ sqrtRatioX128: sp, tickSpacing: 19802, side: 1, amountRaw: 9_000_000n });
  assert.ok(d);
  assert.equal(d.amount1, 9_000_000n);
  assert.ok(Math.abs(Number(d.amount0) - 1_000_000) <= 2, `amount0 ${d.amount0}`);
  // L = amount1 / (sp - sl) ~ 3,000,000; 2% under it
  assert.ok(d.minLiquidity > 2_930_000n && d.minLiquidity < 2_950_000n, `minL ${d.minLiquidity}`);
  const d0 = T.fullRangeDeposit({ sqrtRatioX128: sp, tickSpacing: 19802, side: 0, amountRaw: 1_000_000n });
  assert.ok(Math.abs(Number(d0.amount1) - 9_000_000) <= 20);
  assert.equal(T.fullRangeDeposit({ sqrtRatioX128: 0n, tickSpacing: 19802, side: 0, amountRaw: 1n }), null);
  assert.equal(T.fullRangeDeposit({ sqrtRatioX128: sp, tickSpacing: 19802, side: 0, amountRaw: 0n }), null);
  const r = T.fullRange(19802);
  assert.equal(r.upper % 19802, 0);
  assert.equal(r.lower, -r.upper);
  assert.ok(r.upper <= 88722883);
});

test("add and lock is ONE transaction: both tokens to Positions, mint_and_lock, both cleared back", () => {
  const b = T.fullRange(19802);
  const calls = T.addAndLockCalls({ key: KEY, bounds: b, amount0: 5n, amount1: 7n, minLiquidity: 3n, unlockAt: NOW + DAY });
  assert.deepEqual(calls.map((c) => c.entry_point), ["transfer", "transfer", "mint_and_lock", "clear", "clear"]);
  assert.equal(calls[0].calldata[0], C.EKUBO.positions);
  assert.equal(calls[1].calldata[0], C.EKUBO.positions);
  assert.equal(BigInt(calls[2].contract_address), BigInt(LOCK));
  // PoolKey 5 + Bounds 4 + min_liquidity + unlock_at
  assert.equal(calls[2].calldata.length, 11);
  assert.equal(BigInt(calls[2].calldata[9]), 3n);
  assert.equal(Number(BigInt(calls[2].calldata[10])), NOW + DAY);
  assert.equal(calls[2].calldata[6], "0x1", "lower bound negative");
  assert.ok(calls.slice(3).every((c) => c.contract_address === C.EKUBO.positions));
  assert.throws(() => T.addAndLockCalls({ key: { ...KEY, extension: "0x99" }, bounds: b, amount0: 5n, amount1: 7n, minLiquidity: 1n, unlockAt: NOW + DAY }), /no outside liquidity/);
  assert.throws(() => T.addAndLockCalls({ key: KEY, bounds: b, amount0: 0n, amount1: 0n, minLiquidity: 1n, unlockAt: NOW + DAY }), /nothing/);
});

test("lock an NFT already held: approve the lock for that id, then lock; owner calls take the id", () => {
  const calls = T.lockExistingCalls({ id: 42n, key: KEY, bounds: { lower: -100, upper: 100 }, unlockAt: NOW + DAY });
  assert.deepEqual(calls.map((c) => c.entry_point), ["approve", "lock"]);
  assert.equal(calls[0].contract_address, C.EKUBO.positionsNft);
  assert.equal(BigInt(calls[0].calldata[0]), BigInt(LOCK));
  assert.equal(BigInt(calls[1].calldata[0]), 42n);
  assert.deepEqual(T.claimFeesCall(42n).calldata, ["0x2a"]);
  assert.deepEqual(T.withdrawCall(42n).calldata, ["0x2a"]);
  assert.deepEqual(T.extendCall(42n, 100).calldata, ["0x2a", "0x64"]);
});

test("decoders: get_lock, locks_of, get_token_info", () => {
  const f = ["0xa11", "0x111", "0x222", "0x5", "0x4d5a", "0x0", "0x64", "0x1", "0xc8", "0x0", hexN(NOW + DAY), hexN(NOW)];
  const l = T.decodeLock(f);
  assert.equal(BigInt(l.owner), 0xa11n);
  assert.deepEqual(l.bounds, { lower: -100, upper: 200 });
  assert.equal(l.key.tickSpacing, 19802);
  assert.equal(l.unlockAt, NOW + DAY);
  assert.equal(T.decodeLock(["0x0", ...f.slice(1)]), null, "no lock");
  assert.equal(T.decodeLock(f.slice(0, 5)), null);
  assert.deepEqual(T.decodeIds(["0x2", "0x7", "0x9"]), [7n, 9n]);
  assert.deepEqual(T.decodeIds([]), []);
  const info = T.decodeTokenInfo(["0x1", "0x0", "0x5", "0x0", "0x63", "0xa", "0xb", "0xc", "0xd"]);
  assert.deepEqual(info, { liquidity: 99n, amount0: 10n, amount1: 11n, fees0: 12n, fees1: 13n });
  assert.equal(T.lockPhase(NOW, NOW - 1), "locked");
  assert.equal(T.lockPhase(NOW, NOW), "unlocked");
});
const hexN = (n) => "0x" + n.toString(16);

test("the contract has no owner / admin / upgrade path and only the lock owner moves a lock", () => {
  const c = src("cairo/lp_lock/src/lp_lock.cairo");
  assert.doesNotMatch(c, /fn (set_|admin|upgrade|transfer_ownership|rescue|sweep|pause)/);
  assert.doesNotMatch(c, /replace_class_syscall|library_call/);
  for (const f of ["claim_fees", "extend", "withdraw"]) assert.match(c, new RegExp(`fn ${f}\\(ref self: ContractState[^]*?self\\._own\\(id\\)`), f);
  assert.match(c, /assert\(get_block_timestamp\(\) >= l\.unlock_at, Errors::STILL_LOCKED\)/);
  assert.match(c, /assert\(unlock_at > l\.unlock_at, Errors::NOT_LATER\)/);
});

test("the card: hidden until deployed, rows only from reads, unknown '-', no emojis, mounted on the terminal", () => {
  const card = src("components/starknet/LpLockCard.tsx");
  assert.match(card, /if \(!on \|\| !v\?\.enabled \|\| !v\.pool\) return null/);
  assert.match(card, /r\.state === "succeeded"/);
  assert.doesNotMatch(card, /setLocks|optimistic/i, "rows come only from the read after the receipt");
  assert.doesNotMatch(card, /\p{Extended_Pictographic}/u);
  assert.doesNotMatch(card, /Pad/);
  assert.match(card, /STARKPad LP lock/);
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /<LpLockCard token=\{d\.address\} \/>/);
});

// 2026-12-09: "claim button gone from locker". The pool details behind Collect fees came only from Ekubo's index and
// lived in memory: after a restart, while Ekubo answered 429, every LP lock lost its button.
test("LP lock pool details persist on disk, Ekubo 429 backs off, and a lock without them says why", () => {
  const v = readFileSync(new URL("../lib/server/starknet/vault.ts", import.meta.url), "utf8");
  assert.match(v, /const POS_KV = "starknet:lp-positions:v1";/);
  assert.match(v, /await loadPositions\(\);/);
  assert.match(v, /savePositions\(held\);/);
  assert.match(v, /if \(r\.status === 429\) ekuboBlockedUntil = Date\.now\(\) \+ EKUBO_BACKOFF_MS;/);
  const t = readFileSync(new URL("../components/starknet/Tools.tsx", import.meta.url), "utf8");
  assert.match(t, /Collect fees \(reading pool, retrying…\)/);
});
