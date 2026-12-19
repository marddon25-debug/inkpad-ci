// STARKPad staged launch access (2026-12-16): dev -> holders -> public, one way, creator-signed; hidden launches stay off
// every shared list; STARKPad's buy planners refuse wallets the stage doesn't allow; flag-dark by default.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const S = await import("../lib/starknet/launchStage.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const CREATOR = "0x0123abc";
const OTHER = "0x0456def";

test("flag: only NEXT_PUBLIC_STARKPAD_STAGED=1 turns it on", () => {
  assert.equal(S.stagedOn(undefined), false);
  assert.equal(S.stagedOn("0"), false);
  assert.equal(S.stagedOn("true"), false);
  assert.equal(S.stagedOn("1"), true);
});

test("stageOf: no record (or junk) = public, so launches listed before staging are untouched", () => {
  assert.equal(S.stageOf(null), "public");
  assert.equal(S.stageOf({}), "public");
  assert.equal(S.stageOf({ stage: "secret" }), "public");
  assert.equal(S.stageOf({ stage: "dev" }), "dev");
  assert.equal(S.stageOf({ stage: "holders" }), "holders");
});

test("stepProblem: one step forward at a time, never back, never skipping holders", () => {
  assert.equal(S.stepProblem("dev", "holders"), "");
  assert.equal(S.stepProblem("holders", "public"), "");
  assert.equal(S.stepProblem("dev", "dev"), "", "same stage is a no-op");
  assert.match(S.stepProblem("dev", "public"), /holders first/);
  assert.match(S.stepProblem("holders", "dev"), /can't be closed/);
  assert.match(S.stepProblem("public", "holders"), /can't be closed/);
  assert.equal(S.stepProblem("dev", "x"), "unknown stage");
  assert.equal(S.nextStage("dev"), "holders");
  assert.equal(S.nextStage("holders"), "public");
  assert.equal(S.nextStage("public"), null);
});

test("canBuy / buyRefusal: dev = creator only; holders = creator + holders (unknown balance refused); public = all", () => {
  assert.equal(S.canBuy("dev", CREATOR, CREATOR, false), true);
  assert.equal(S.canBuy("dev", "0x123ABC", CREATOR, null), true, "address forms compare by value");
  assert.equal(S.canBuy("dev", OTHER, CREATOR, true), false, "a holder still can't buy in dev");
  assert.equal(S.canBuy("holders", OTHER, CREATOR, true), true);
  assert.equal(S.canBuy("holders", OTHER, CREATOR, false), false);
  assert.equal(S.canBuy("holders", OTHER, CREATOR, null), false, "fail closed");
  assert.equal(S.canBuy("public", "", CREATOR, null), true);
  assert.equal(S.canBuy("dev", "", "", null), false, "no wallet is never the creator");
  assert.match(S.buyRefusal("dev", OTHER, CREATOR, true), /only its creator/);
  assert.match(S.buyRefusal("holders", "", CREATOR, null), /Connect a wallet/);
  assert.match(S.buyRefusal("holders", OTHER, CREATOR, null), /Couldn't check/);
  assert.match(S.buyRefusal("holders", OTHER, CREATOR, false), /5,000,000 \$STARKPAD/);
  assert.equal(S.buyRefusal("public", OTHER, CREATOR, false), "");
});

test("holders minimum: 5,000,000 $STARKPAD, its own rule", () => {
  const one = 10n ** 18n;
  assert.equal(S.STAGE_HOLDER_MIN_RAW, 5_000_000n * one);
  assert.equal(S.meetsStageMin(5_000_000n * one), true);
  assert.equal(S.meetsStageMin(5_000_000n * one - 1n), false);
  assert.equal(S.meetsStageMin(1_000_000n * one), false, "the old 1M (fee tier) is not enough");
  const srv = read("lib/server/starknet/launchStage.ts");
  assert.match(srv, /meetsStageMin\(b\)/);
  assert.doesNotMatch(srv, /holderThresholdRaw|STARKPAD_HOLDER_MIN_BPS/, "not tied to the fee tier env");
  assert.match(read("components/starknet/LaunchStagePanel.tsx"), /5,000,000 or more/);
  assert.doesNotMatch(read("components/starknet/LaunchStagePanel.tsx"), /1,000,000/);
});

test("listing: only public launches are listed; onlyListed filters by value", () => {
  assert.equal(S.isListed("dev"), false);
  assert.equal(S.isListed("holders"), false);
  assert.equal(S.isListed("public"), true);
  const hidden = new Set([S.stageKey("0x000abc")]);
  const out = S.onlyListed([{ token: "0xabc" }, { token: "0xdef" }], hidden);
  assert.deepEqual(out.map((x) => x.token), ["0xdef"]);
  const list = [{ token: "0x1" }];
  assert.equal(S.onlyListed(list, new Set()), list, "nothing hidden: the same list, no copy");
  assert.equal(S.stageKey("nope"), "");
  assert.equal(S.stageKey("0x0"), "");
});

test("typed data: SNIP-12 rev 1, binds token, stage and time", () => {
  const t = S.stageTypedData("0xabc", "holders", 1765000000000);
  assert.equal(t.domain.revision, "1");
  assert.equal(t.domain.name, "STARKPad");
  assert.equal(t.primaryType, "LaunchStage");
  assert.deepEqual(t.message, { token: "0xabc", stage: "holders", at: "1765000000000" });
  assert.deepEqual(t.types.LaunchStage.map((f) => f.name), ["token", "stage", "at"]);
});

test("wiring: server store is flag-dark, creator-signed, one record per launch", () => {
  const s = read("lib/server/starknet/launchStage.ts");
  assert.match(s, /if \(!stagedOn\(\)\) return new Set\(ownerHidden\(\)\);/, "flag off: only the owner\'s hidden tokens (external.ts HIDDEN_TOKENS)");
  assert.match(s, /export async function initStage[\s\S]*?if \(!stagedOn\(\)\) return;/);
  assert.match(s, /cur \? \{ result: false \} : \{ next: \{ stage: "dev"/, "init writes only if absent");
  assert.match(s, /const typed = stageTypedData\(t, to, at\);\n  let ok = await verifyStarknetTyped\(creator, typed, r\.signature\)/);
  assert.match(s, /starknet:launch-stage:v1:\$\{t\}/);
  assert.doesNotMatch(s, /process\.env\.[A-Z_]*KEY/, "no server signing key");
});

test("wiring: listing paths start dev; board, list, token list and sitemap hide non-public launches", () => {
  const l = read("lib/server/starknet/launches.ts");
  assert.equal((l.match(/await initStage\(/g) || []).length, 2, "register + chain sweep");
  const b = read("app/api/starknet/launches/route.ts");
  assert.match(b, /const hidden = await hiddenLaunches\(\);/);
  assert.match(b, /const index = onlyListed\(/);
  assert.match(b, /const all = onlyListed\(/);
  assert.match(b, /onlyListed\(await listLaunches\(100\), await hiddenLaunches\(\)\)/);
  assert.match(b, /!hidden\.has\(stageKey\(l\.token\)\)/, "vetted extras too");
  assert.match(read("lib/server/starknet/tokenList.ts"), /onlyListed\(nat0\.value\.launches, hidden\.value\)/);
  assert.match(read("app/sitemap.ts"), /onlyListed\(l, await hiddenLaunches\(\)\)/);
});

test("wiring: STARKPad's buy planners refuse a staged buy; the page panel is flag-dark", () => {
  const sw = read("app/api/starknet/swap/route.ts");
  assert.match(sw, /const staged = await stageBuyRefusal\(r\.buy, r\.taker\);/);
  assert.ok(sw.indexOf("stageBuyRefusal(r.buy") < sw.indexOf("if (r.quoteOnly === true)"), "before quotes and plans");
  assert.match(read("app/api/starknet/swap/batch/route.ts"), /stageBuyRefusal\(leg\.buy, leg\.taker\)/);
  const p = read("components/starknet/LaunchStagePanel.tsx");
  assert.match(p, /if \(!stagedOn\(\)\) return;/);
  assert.match(p, /if \(!v\?\.on \|\| !v\.stage \|\| v\.stage === "public"\) return null;/);
  assert.doesNotMatch(p, /UniPad/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /starknet && <LaunchStagePanel token=\{d\.address\} \/>/);
});

test("wiring (u114): limit/trigger orders, cross-chain buys and bundle templates are gated; holders list on Discover", () => {
  const c = read("lib/server/starknet/conditions.ts");
  assert.match(c, /if \(input\.side === "buy"\) \{ const why = await stageBuyRefusal\(input\.token, input\.maker\); if \(why\) refuse\(why, 403\); \}/);
  assert.ok(c.indexOf("stageBuyRefusal(input.token") < c.indexOf("const q = await snOrderPrice(input.token)"), "refused before any price read");
  const rt = read("app/api/starknet/route/route.ts");
  assert.match(rt, /stageBuyRefusal\(body\.plan\?\.to, body\.plan\?\.starknetAddress\)/);
  assert.ok(rt.indexOf("stageBuyRefusal(body.plan") < rt.indexOf("planOnce(planKey(body.plan)"), "before the bridge quote");
  const pq = read("app/api/starknet/swap/pool-quotes/route.ts");
  assert.match(pq, /\(await hiddenLaunches\(\)\)\.has\(stageKey\(buy\)\)\) return \{ ok: false, why: "staged launch" \}/, "bundle desk falls back to the gated planner");
  const ls = read("app/api/starknet/launch-stage/route.ts");
  assert.match(ls, /const tokens = await holderLaunches\(holder\);/);
  const h = read("components/starknet/HolderLaunches.tsx");
  assert.match(h, /if \(!stagedOn\(\) \|\| !address\) \{ setRows\(\[\]\); return; \}/, "no request without the flag or a wallet");
  assert.match(h, /if \(!rows\.length\) return null;/);
  assert.match(h, /5,000,000 or more/);
  assert.doesNotMatch(h, /UniPad/);
  assert.match(read("app/(site)/starknet/page.tsx"), /\{tab === "board" && <HolderLaunches \/>\}/);
});

test("STARKPad's owner (V2.platformRecipient) can open any launch, as the creator can", () => {
  const sv = read("lib/server/starknet/launchStage.ts");
  assert.match(sv, /let ok = await verifyStarknetTyped\(creator, typed, r\.signature\);/, "the creator is checked first");
  assert.match(sv, /const owner = await verifyStarknetTyped\(V2\.platformRecipient, typed, r\.signature\);/, "then the owner");
  assert.match(sv, /only the creator's wallet or STARKPad's owner can open this launch/);
  assert.ok(sv.indexOf("verifyStarknetTyped(V2.platformRecipient") < sv.indexOf("let saved"), "before anything is written");
  const p = read("components/starknet/LaunchStagePanel.tsx");
  assert.match(p, /sameWallet\(address, v\.creator\) \|\| sameWallet\(address, V2\.platformRecipient\)/, "the owner sees the open button");
  assert.match(p, /import \{ V2 \} from "@\/lib\/starknet\/v2";/);
});
