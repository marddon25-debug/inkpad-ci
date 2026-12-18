#!/usr/bin/env node
// EVERY PER-TOKEN ACTION USES THE PAD THAT LAUNCHED THE TOKEN.
//
// A chain carries its current launchpad and the ones a redeploy replaced (`legacyLaunchpads`).
// Each pad has its own router, locker and graduator, and they only recognise that pad's
// tokens: LaunchRouter authenticates a pool by asking ITS pad `poolOf(token)`. Measured on
// production 2026-09-26: after the Robinhood / BNB Chain / Monad redeploy, every earlier token
// resolved against the new pad, which answers `getLaunch` with a zero struct for a token it
// did not launch - so trades were signed against a router that reverts and lock proofs asked a
// locker that had never held the position. lib/padWiring.ts resolves the owner; these tests pin
// it, and pin that the trade, lock, fee, scanner, holder and referral paths go through it.
//
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { padsOf, wiringOf, allWirings, ownerPadOf } = await import("../lib/padWiring.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "..");
const read = (p) => readFileSync(path.join(web, p), "utf8");

const A = (n) => `0x${String(n).repeat(40)}`.slice(0, 42);
const ZERO = "0x0000000000000000000000000000000000000000";
const CURRENT = A(1), LEGACY = A(2), OLDEST = A(3);
const ROUTER = A(4), LOCKER = A(5), OLD_ROUTER = A(6), OLD_LOCKER = A(7), OLD_GRAD = A(8), OLD_V2LOCKER = A(9);
const TOKEN = "0x" + "ab".repeat(20), POOL = "0x" + "cd".repeat(20);

const revert = () => Object.assign(new Error("execution reverted"), { name: "ContractFunctionRevertedError" });
const outage = () => Object.assign(new Error("HTTP request failed. Status: 429"), { name: "HttpRequestError" });

/** A fake chain: `table["<address>.<fn>"]` is the answer, an Error is thrown, absent reverts. */
function chainReader(table) {
  const calls = [];
  const fn = async ({ address, functionName }) => {
    const key = `${address.toLowerCase()}.${functionName}`;
    calls.push(key);
    if (!(key in table)) throw revert();
    const v = table[key];
    if (typeof v === "function") return v();
    return v;
  };
  return { fn, calls };
}
const abiAt = async () => [];
const chain = (chainId, legacy = [LEGACY]) => ({
  chainId,
  contracts: { launchpad: CURRENT, router: ROUTER, locker: LOCKER, curveGraduator: "", curveV2Locker: "", legacyLaunchpads: legacy },
});

test("pads: current first, then the replaced ones, deduplicated and without blanks", () => {
  const c = chain(1, [LEGACY, CURRENT.toUpperCase().replace("0X", "0x"), "", ZERO, OLDEST, LEGACY]);
  assert.deepEqual(padsOf(c).map((a) => a.toLowerCase()), [CURRENT, LEGACY, OLDEST]);
});

test("the current pad's wiring comes from the config and costs no reads", async () => {
  const r = chainReader({});
  const w = await wiringOf(chain(2), CURRENT, r.fn);
  assert.equal(w.current, true);
  assert.equal(w.router.toLowerCase(), ROUTER);
  assert.equal(w.locker.toLowerCase(), LOCKER);
  assert.equal(r.calls.length, 0);
});

test("a replaced pad's wiring is read from the pad itself, graduator and its v2 locker included, then cached", async () => {
  const r = chainReader({
    [`${LEGACY}.router`]: OLD_ROUTER,
    [`${LEGACY}.locker`]: OLD_LOCKER,
    [`${LEGACY}.graduator`]: OLD_GRAD,
    [`${OLD_GRAD}.locker`]: OLD_V2LOCKER,
  });
  const w = await wiringOf(chain(3), LEGACY, r.fn);
  assert.equal(w.current, false);
  assert.equal(w.router.toLowerCase(), OLD_ROUTER);
  assert.equal(w.locker.toLowerCase(), OLD_LOCKER);
  assert.equal(w.curveGraduator.toLowerCase(), OLD_GRAD);
  assert.equal(w.curveV2Locker.toLowerCase(), OLD_V2LOCKER);
  const n = r.calls.length;
  await wiringOf(chain(3), LEGACY, r.fn);
  assert.equal(r.calls.length, n, "fixed at construction: read once");
});

test("a pad older than the v2 venue (graduator() reverts) has no v2 locker, and that is not an error", async () => {
  const r = chainReader({ [`${LEGACY}.router`]: OLD_ROUTER, [`${LEGACY}.locker`]: OLD_LOCKER });
  const w = await wiringOf(chain(4), LEGACY, r.fn);
  assert.equal(w.curveGraduator, "");
  assert.equal(w.curveV2Locker, "");
});

test("an outage reading a replaced pad's router is thrown, never a guessed router", async () => {
  const r = chainReader({ [`${LEGACY}.router`]: () => { throw outage(); }, [`${LEGACY}.locker`]: OLD_LOCKER });
  await assert.rejects(wiringOf(chain(5), LEGACY, r.fn), /429/);
  const r2 = chainReader({ [`${LEGACY}.router`]: OLD_ROUTER, [`${LEGACY}.locker`]: OLD_LOCKER, [`${LEGACY}.graduator`]: () => { throw outage(); } });
  await assert.rejects(wiringOf(chain(6), LEGACY, r2.fn), /429/, "an unanswered graduator is not 'no graduator'");
});

test("the owner is the pad whose getLaunch has a pool, not the first pad that answers", async () => {
  const r = chainReader({
    [`${CURRENT}.getLaunch`]: { pool: ZERO, quote: A(4) }, // the new pad: a zero struct for a token it never launched
    [`${LEGACY}.getLaunch`]: { pool: POOL, quote: A(4) },
    [`${LEGACY}.router`]: OLD_ROUTER,
    [`${LEGACY}.locker`]: OLD_LOCKER,
  });
  const got = await ownerPadOf(chain(7), TOKEN, r.fn, abiAt);
  assert.ok(got);
  assert.equal(got.wiring.pad.toLowerCase(), LEGACY);
  assert.equal(got.wiring.router.toLowerCase(), OLD_ROUTER, "trades go to the router that authenticates this pool");
  assert.equal(got.wiring.locker.toLowerCase(), OLD_LOCKER);
  assert.equal(String(got.launch.pool).toLowerCase(), POOL);
  const before = r.calls.filter((k) => k.endsWith(".getLaunch")).length;
  await ownerPadOf(chain(7), TOKEN, r.fn, abiAt);
  const asked = r.calls.filter((k) => k.endsWith(".getLaunch")).slice(before);
  assert.deepEqual(asked, [`${LEGACY}.getLaunch`], "the known owner is asked first and alone");
});

test("a current-pad token resolves to the current wiring", async () => {
  const r = chainReader({ [`${CURRENT}.getLaunch`]: { pool: POOL } });
  const got = await ownerPadOf(chain(8), TOKEN, r.fn, abiAt);
  assert.equal(got.wiring.current, true);
  assert.equal(got.wiring.router.toLowerCase(), ROUTER);
});

test("a pad that reverts is skipped; no pad claiming the token is null", async () => {
  const r = chainReader({ [`${LEGACY}.getLaunch`]: { pool: ZERO } }); // current reverts (absent)
  assert.equal(await ownerPadOf(chain(9), TOKEN, r.fn, abiAt), null);
});

test("an outage is thrown, never read as 'no pad launched this'", async () => {
  const r = chainReader({ [`${CURRENT}.getLaunch`]: () => { throw outage(); } });
  await assert.rejects(ownerPadOf(chain(10), TOKEN, r.fn, abiAt), /429/);
});

test("allWirings keeps the current pad when a replaced one cannot be read", async () => {
  const r = chainReader({}); // LEGACY.router reverts
  const ws = await allWirings(chain(11), r.fn);
  assert.deepEqual(ws.map((w) => w.pad.toLowerCase()), [CURRENT]);
});

// ── the paths that must go through the resolver ─────────────────────────────

const body = (src, name) => {
  const i = src.indexOf(name);
  assert.ok(i >= 0, `${name} is present`);
  const open = src.indexOf("{\n", i); // the body, not a `{ ... }` type in the parameter list
  let depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(open, j + 1);
  }
  throw new Error(`unbalanced ${name}`);
};

test("trades: the pad, the router and the spender are the owning pad's", () => {
  const src = read("lib/client/exec.ts");
  const fn = body(src, "async function tradeContext(");
  assert.match(fn, /await tokenPad\(cfg, token\)/);
  assert.match(fn, /owner\.wiring\.pad/);
  assert.match(fn, /owner\.wiring\.router/);
  assert.doesNotMatch(fn, /cfg\.contracts\.router/, "the chain's current router cannot trade an earlier pad's token");
  assert.doesNotMatch(fn, /address: cfg\.contracts\.launchpad/);
});

test("LP fees, lock proofs and the owner dashboard use the owning pad's locker", () => {
  assert.match(read("components/CollectLpFees.tsx"), /tokenPad\(cfg, token\)/);
  assert.match(read("components/LockPanel.tsx"), /tokenPad\(/);
  const owner = read("app/(site)/owner/page.tsx");
  assert.match(owner, /tokenPad\(/);
  assert.match(owner, /viaLocker/);
});

test("the scanner, holder stats, referrals and approvals know every pad", () => {
  const scanner = read("lib/server/scanner.ts");
  assert.match(body(scanner, "async function readLp("), /tokenWiring\(c, token\)/);
  assert.match(scanner, /\.\.\.infra/);
  assert.match(read("lib/server/marketdata.ts"), /platformAddresses\(c\)/);
  assert.match(read("lib/server/approvals.ts"), /chainWirings\(c\)/);
  // Referrals no longer decode a trade's volume from its receipt per pad - the referrer now earns
  // 20% of the APP FEE each trade pays, and that fee is read on-chain from the PadFeeRouter's
  // AppFeeTaken event (no panel is touched). "Knowing every pad" for referrals is "scanning every
  // fee router": both live Arc routers AND the configured one.
  const attribution = read("lib/server/referralAttribution.ts");
  assert.match(attribution, /0x1846B10291c0FC833f804b720336bd712b5D9bea/i);
  assert.match(attribution, /0xc832cD4a4CD6D5f3e117fb9816Dc14973aD602FB/i);
  assert.match(attribution, /padFeeRouterFor/);
});

test("referrals: only a router that pays the platform owner is scanned, and an unknown asset is not credited", () => {
  const attribution = read("lib/server/referralAttribution.ts");
  // A fee that did not go to the platform is not the platform's to share.
  assert.match(attribution, /isFeeOwner\(rec\)/);
  // An asset absent from the chain's quote table cannot be scaled, so it is skipped, never guessed.
  assert.match(attribution, /quotes\.find/);
  assert.match(attribution, /if \(!q\) continue;/);
});
