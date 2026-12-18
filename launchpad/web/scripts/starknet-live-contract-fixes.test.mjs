// STARKPad live-contract audit (2026-12-07), app-side fixes, offline:
//   H-1 untaxed v4/v5 (non-fee-locker, no tax-pool extension) launches: "locked" only when the locked range is the
//       launch's own range or holds the current tick; else "Not effectively locked" on boards + token page and off the
//       vetted / trending / TEK lists; unread = "-" (never claimed locked);
//   M-2 the listing reads the token's settings ON CHAIN (reward asset, locker, creator, real core / Positions / router /
//       locker excluded, the protection preset) and refuses a mismatch (a fake-core honeypot);
//   I-1 Ekubo Positions keeps 20% of collected fees: every "pending fees" read from get_token_info shows x0.8, exact.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "" });
globalThis.fetch = async () => { throw new Error("offline test: no network"); };

const S = await import("../lib/starknet/lockState.ts");
const B = await import("../lib/starknet/boardRows.ts");
const L = await import("../lib/server/starknet/launches.ts");
const src = (p) => fs.readFileSync(new URL("../" + p, import.meta.url), "utf8");

const TS = 39221, MAXT = Math.floor(88722883 / TS) * TS;
test("H-1: the launch's own range is locked; a dead range far from the price is not; a range holding the price is", () => {
  assert.equal(S.lockVerdict({ lower: 9_000_000, upper: MAXT, tick: -1, initialTick: 9_000_000, tickSpacing: TS, tokenIs0: true }), "locked");
  assert.equal(S.lockVerdict({ lower: -MAXT, upper: -9_000_000, tick: 5, initialTick: -9_000_000, tickSpacing: TS, tokenIs0: false }), "locked");
  // the audit's rug: 80% locked ~1000x above the opening price (+6.9M ticks), the tradable 20% unlocked
  assert.equal(S.lockVerdict({ lower: 9_000_000 + 6_903_000, upper: MAXT, tick: 9_000_100, initialTick: 9_000_000, tickSpacing: TS, tokenIs0: true }), "not-effective");
  assert.equal(S.lockVerdict({ lower: 9_000_000, upper: 9_100_000, tick: 9_050_000, initialTick: 9_000_000, tickSpacing: TS, tokenIs0: true }), "locked");
  assert.equal(S.lockVerdict({ lower: 9_000_000, upper: 9_100_000, tick: 9_100_000, initialTick: 9_000_000, tickSpacing: TS, tokenIs0: true }), "not-effective");
  const tax = ["0x00d8456e"];
  assert.equal(S.lockByConstruction({ feeLocker: true, pool: { extension: "0x7e64" } }, tax), true);
  assert.equal(S.lockByConstruction({ pool: { extension: "0x00d8456e" } }, tax), true);
  assert.equal(S.lockByConstruction({ pool: { extension: "0x0" } }, tax), false); // untaxed v4/v5 (and JOB: taxed, no ext)
  assert.equal(S.lockLabel("not-effective"), "Not effectively locked");
  assert.equal(S.lockLabel("unknown"), "-");
  assert.equal(S.lockLabel("locked"), null);
});

test("H-1: a not-effectively-locked launch is flagged on the board and never trending; unknown is not called locked", () => {
  const own = (token, lpLock) => ({ token, name: token, symbol: token.toUpperCase(), quoteSymbol: "STRK", createdAt: Date.now(), live: { priceUsd: 1, mcapUsd: 1000, liquidityUsd: 50, soldPct: 5 }, activity: { lastTradeAt: Math.floor(Date.now() / 1000), trades24h: 9, vol24Usd: 900 }, lpLock });
  const rows = B.boardRows([], [own("0xa", "not-effective"), own("0xb", "unknown"), own("0xc", undefined)], [], 0.1);
  const by = Object.fromEntries(rows.map((r) => [r.token, r]));
  assert.deepEqual([by["0xa"].lpLocked, by["0xa"].lpLock, by["0xb"].lpLocked, by["0xb"].lpLock, by["0xc"].lpLocked, by["0xc"].lpLock], [false, "not-effective", false, "unknown", true, undefined]);
  const f = { q: "", minLiq: 0, minVol: 0, maxAgeH: 0, hideNoLiq: false };
  assert.deepEqual(B.viewRows(rows, "trending", f, "trend", true).map((r) => r.token).sort(), ["0xb", "0xc"]);
  assert.ok(!B.trendingSplit(rows).organic.some((r) => r.token === "0xa"));
  assert.ok(B.viewRows(rows, "starkpad", f, "age", true).some((r) => r.token === "0xa")); // still listed, flagged
  const route = src("app/api/starknet/launches/route.ts");
  assert.match(route, /lpLock: locks\[i\], activity: locks\[i\] === "not-effective" \? null/);
  assert.match(route, /vetted: vettedShown/);
  assert.match(src("lib/server/starknet/tek.ts"), /lpLockOf\(.*=== "not-effective"\) return null/);
  assert.match(src("lib/server/terminal.ts"), /lpLock: lpLock \?\? "unknown"/);
  assert.match(src("components/starknet/LaunchBoard.tsx"), /<LockPill lock=\{l\.lpLock\} \/>/);
  assert.match(src("components/starknet/DiscoverSections.tsx"), /<LockPill lock=\{r\.lpLock\} \/>/);
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /<LockPill lock=\{d\.starknetLaunch\?\.lpLock\}/);
  assert.match(src("components/starknet/LaunchCard.tsx"), /"Not effectively locked"/);
});

const SUPPLY = 10n ** 27n;
const want = { reward: "0x4718", locker: "0x7e64", creator: "0xc0ffee", supply: SUPPLY, protectSecs: 600, maxWalletBps: 100, maxTxBps: 50 };
const prot = (secs, wBps, tBps) => ["0x10", "0x" + (16 + secs).toString(16), "0x" + ((SUPPLY * BigInt(wBps)) / 10_000n).toString(16), "0x0", "0x" + ((SUPPLY * BigInt(tBps)) / 10_000n).toString(16), "0x0"];
const good = { reward: "0x4718", locker: "0x7e64", creator: "0xc0ffee", excluded: [true, true, true, true], protection: prot(600, 100, 50) };
test("M-2: the token's on-chain settings must be STARKPad's (fake core, other reward / locker, other anti-snipe refused)", () => {
  assert.equal(L.tokenConfigProblem(good, want), "");
  assert.match(L.tokenConfigProblem({ ...good, excluded: [false, true, true, true] }, want), /fake core/);
  assert.match(L.tokenConfigProblem({ ...good, excluded: [true, true, true] }, want), /fake core/);
  assert.match(L.tokenConfigProblem({ ...good, reward: "0x1" }, want), /on-chain settings/);
  assert.match(L.tokenConfigProblem({ ...good, locker: "0x0" }, want), /on-chain settings/);
  assert.match(L.tokenConfigProblem({ ...good, protection: prot(3600, 100, 50) }, want), /anti-snipe/);
  assert.match(L.tokenConfigProblem({ ...good, protection: prot(600, 10_000, 50) }, want), /anti-snipe/);
  const l = src("lib/server/starknet/launches.ts");
  assert.match(l, /ex\(EKUBO\.core\), ex\(EKUBO\.positions\), ex\(EKUBO\.router\), ex\(locker\)/);
  assert.match(l, /if \(cfg\) throw bad\(`not listed: \$\{cfg\}`\)/);
});

test("I-1: pending fees from get_token_info are shown as what arrives (x0.8, exact bigint)", () => {
  assert.equal(S.ekuboPayable(75n * 10n ** 18n), 60n * 10n ** 18n); // the audit's measured collect
  assert.equal(S.ekuboPayable(10n ** 30n + 7n), (10n ** 30n + 7n) * 8n / 10n);
  assert.equal(S.ekuboPayable(1n), 0n);
  assert.match(src("lib/server/fees.ts"), /ekuboPayable\(BigInt\(ti\[7\]\)\), f1 = ekuboPayable\(BigInt\(ti\[8\]\)\)/);
  assert.match(src("lib/server/starknet/rewards.ts"), /const keepNum = fl \? 10n : 8n;/);
  assert.match(src("lib/server/starknet/rewards.ts"), /pending: \{ quote: String\(\(\(tokenIs0 \? fees1 : fees0\) \* keepNum\) \/ 10n\)/);
  // no other server / UI code reads get_token_info's fees (tape.ts reads only its amounts, fields 5 and 6)
  for (const f of ["lib/server/starknet/tape.ts"]) assert.doesNotMatch(src(f), /info\[7\]|info\[8\]/);
});
