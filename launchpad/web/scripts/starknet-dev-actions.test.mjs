// STARKPad developer panel (2026-12-11, owner: "devs tools as well"): one creator panel per token on every launch
// contract (lockers v2-v4, v5, fee locker, v7; curve pads v1-v4). Pinned here: who sees which action (the creator read
// from chain, never anyone else), the contract's own refusals mirrored (community share, no tax, same address), the
// exact call per contract (set_creator / set_tax_receiver / transfer_creator, from the Cairo sources), the browser's
// check that the server dry-ran that very call, resume-after-reload parsing, the STARKPad account's sign policy on
// these calls (never auto-signed to someone else), the curve creator-fee path, the shared rewards poll, and the brand
// rules on the new text. Throwaway addresses; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const D = await import("../lib/starknet/devActions.ts");
const P = await import("../lib/starknet/signPolicy.ts");
const VP = await import("../lib/client/virtualSignPolicy.ts");
const V2M = await import("../lib/starknet/v2.ts");
const CP = await import("../lib/starknet/curvePad.ts");

const ME = "0x0000000000000000000000000000000000000000000000000000000000000abc";
const OTHER = "0x0000000000000000000000000000000000000000000000000000000000000def";
const TOKEN = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd";
const LOCKER = V2M.V2.locker;
const lockerState = (o = {}) => ({ token: TOKEN, launcher: { kind: "locker", version: "locker", locker: LOCKER, positionId: "7", creator: ME, creatorCommunity: false, taxBps: 0, taxReceiver: ME, taxCommunity: false, ...o } });
const curveState = (o = {}) => ({ token: TOKEN, launcher: { kind: "curve", version: "v1", pad: CP.CURVE.pad, creator: ME, creatorCommunity: false, lockBeneficiary: ME, lpCommunity: false, migrated: false, ...o } });
const act = (s, acc, id) => D.devActions(s, acc).find((a) => a.id === id);

test("only the on-chain creator gets an action; everyone else is told why", () => {
  for (const s of [lockerState(), lockerState({ version: "v5" }), lockerState({ version: "fee" }), lockerState({ version: "v7" }), curveState(), curveState({ version: "v4", migrated: true })]) {
    assert.equal(act(s, ME, "handOn").available, true, `${s.launcher.kind} ${s.launcher.version}`);
    assert.equal(act(s, "0x" + ME.slice(-3), "handOn").available, true, "unpadded address: the same wallet");
    const o = act(s, OTHER, "handOn");
    assert.equal(o.available, false);
    assert.match(o.reason, /creator wallet/);
    assert.equal(act(s, null, "handOn").available, false);
  }
  assert.equal(D.isCreator(lockerState(), OTHER), false);
  assert.equal(D.isCreator(null, ME), false);
});

test("the contract's refusals are mirrored: a community share can't be handed on (v5, fee locker, every curve pad)", () => {
  for (const s of [lockerState({ version: "v5", creatorCommunity: true }), lockerState({ version: "fee", creatorCommunity: true }), curveState({ creatorCommunity: true })]) {
    const a = act(s, ME, "handOn");
    assert.equal(a.available, false);
    assert.match(a.reason, /holders/);
  }
  // locker v2-v4 and v7 have no community flag in set_creator: the action stays (the dry run is the final word)
  assert.equal(act(lockerState({ creatorCommunity: true }), ME, "handOn").available, true);
});

test("v7 only: the tax receiver, and only on a taxed launch", () => {
  assert.equal(act(lockerState({ version: "v7", taxBps: 0 }), ME, "taxTo").available, false);
  assert.equal(act(lockerState({ version: "v7", taxBps: 300 }), ME, "taxTo").available, true);
  for (const v of ["locker", "v5", "fee"]) assert.equal(act(lockerState({ version: v, taxBps: 300 }), ME, "taxTo"), undefined, `${v} has no creator tax setter`);
  assert.equal(act(curveState(), ME, "taxTo"), undefined);
});

test("targets: a real, different address; 0x0 only for the tax (back to the creator)", () => {
  const s = lockerState({ version: "v7", taxBps: 300, taxReceiver: OTHER });
  assert.deepEqual(D.devTarget(s, "handOn", ""), { to: "", why: "" });
  assert.match(D.devTarget(s, "handOn", "hello").why, /isn't a Starknet address/);
  assert.match(D.devTarget(s, "handOn", ME).why, /already the creator/);
  assert.match(D.devTarget(s, "handOn", "0x0").why, /isn't a Starknet address/, "set_creator refuses zero");
  assert.equal(D.devTarget(s, "handOn", OTHER).to, OTHER);
  assert.equal(D.devTarget(s, "taxTo", "0x0").to, "0x0");
  assert.match(D.devTarget(lockerState({ version: "v7", taxBps: 300, taxReceiver: ME }), "taxTo", "0x0").why, /already goes to the creator/);
  assert.match(D.devTarget(s, "taxTo", OTHER).why, /already goes there/);
});

test("the exact call per contract (entry points from cairo/)", () => {
  const h = (x) => "0x" + BigInt(x).toString(16);
  assert.deepEqual(D.devActionCall(lockerState(), "handOn", OTHER), { contract_address: h(LOCKER), entry_point: "set_creator", calldata: ["0x7", h(OTHER)] });
  assert.deepEqual(D.devActionCall(curveState(), "handOn", OTHER), { contract_address: h(CP.CURVE.pad), entry_point: "transfer_creator", calldata: [h(TOKEN), h(OTHER)] });
  assert.deepEqual(D.devActionCall(lockerState({ version: "v7", taxBps: 100 }), "taxTo", "0x0"), { contract_address: h(LOCKER), entry_point: "set_tax_receiver", calldata: ["0x7", "0x0"] });
  assert.equal(D.devActionCall(lockerState({ version: "v5" }), "taxTo", OTHER), null, "no such entry point on v5");
  assert.equal(D.devActionCall(lockerState(), "handOn", "0x0"), null);
  // the entry points exist in the contracts the panel names
  const cairo = (p) => read(`cairo/${p}`);
  for (const f of ["starkpad/src/locker.cairo", "starkpad/src/locker_v5.cairo", "starkpad/src/fee_locker.cairo", "starkpad/src/buyback_locker.cairo"]) assert.match(cairo(f), /fn set_creator\(ref self: ContractState, id: u64, new_creator: ContractAddress\)/, f);
  assert.match(cairo("starkpad/src/buyback_locker.cairo"), /fn set_tax_receiver\(ref self: ContractState, id: u64, receiver: ContractAddress\)/);
  for (const f of ["curve_pad.cairo", "curve_pad_v2.cairo", "curve_pad_v3.cairo", "curve_pad_v4.cairo"]) assert.match(cairo(`starkpad_curve/src/${f}`), /fn transfer_creator\(\s*ref self: ContractState, token: ContractAddress, new_creator: ContractAddress,?\s*\)/, f);
});

test("the browser sends only the call it built itself; any other server answer is refused", () => {
  const exp = D.devActionCall(lockerState(), "handOn", OTHER);
  assert.equal(D.checkDevCalls(exp, [{ ...exp, calldata: ["0x07", "0x" + "0".repeat(61) + "def"] }]), null, "same felts, other spelling");
  assert.match(D.checkDevCalls(exp, [{ ...exp, calldata: ["0x7", "0x666"] }]), /different transaction/);
  assert.match(D.checkDevCalls(exp, [exp, exp]), /different transaction/);
  assert.match(D.checkDevCalls(exp, [{ ...exp, entry_point: "admin_set_creator" }]), /different transaction/);
  assert.match(D.checkDevCalls(exp, null), /different transaction/);
  assert.match(D.checkDevCalls(null, [exp]), /isn't available/);
});

test("resume after reload: a stored hash within 30 minutes, nothing else", () => {
  const now = 1_000_000_000;
  const ok = { hash: "0xabc", action: "handOn", to: OTHER, at: now - 60_000 };
  assert.deepEqual(D.parseDevPending(JSON.stringify(ok), now), ok);
  assert.equal(D.parseDevPending(JSON.stringify({ ...ok, at: now - D.DEV_PENDING_TTL_MS - 1 }), now), null);
  assert.equal(D.parseDevPending(JSON.stringify({ ...ok, hash: "nope" }), now), null);
  assert.equal(D.parseDevPending(JSON.stringify({ ...ok, action: "drain" }), now), null);
  assert.equal(D.parseDevPending("{", now), null);
  assert.equal(D.parseDevPending(null, now), null);
  assert.equal(D.devPendingKey(TOKEN, "0xabc"), `starkpad:dev:0x00${TOKEN.slice(2)}:${ME}`, "canonical 64-digit felts");
});

test("STARKPad account sign policy: a hand-on to another wallet always asks; to itself it doesn't", () => {
  const pol = VP.starkpadSignPolicy(ME, [], []);
  const toOther = [D.devActionCall(lockerState(), "handOn", OTHER)];
  assert.equal(P.reviewCalls(toOther, pol).auto, false, "set_creator to another wallet: the sheet");
  const curve = [D.devActionCall(curveState(), "handOn", OTHER)];
  assert.equal(P.reviewCalls(curve, pol).auto, false, "transfer_creator is not in the auto list: the sheet");
});

test("server: one call, built from a fresh read, entitlement checked before the dry run; no key accepted", () => {
  const s = read("lib/server/starknet/devPanel.ts");
  assert.match(s, /const s = await devState\(b\.token, \{ fresh: true \}\);/);
  assert.ok(s.indexOf("if (!a?.available)") < s.indexOf("simulateCalls(account, [call])"), "refused before any dry run");
  assert.doesNotMatch(s, /privateKey|private_key|secret/i);
  const r = read("app/api/starknet/dev/route.ts");
  assert.match(r, /readJsonCapped\(req, 2_048\)/);
  assert.match(r, /rateLimit\(`sn:dev:plan:\$\{callerIp\(req\)\}`, 20, 60_000\)/);
  const ui = read("components/starknet/DevPanel.tsx");
  assert.match(ui, /executeStarknet\(conn, \[expected\]\)/, "the page's own call is what is signed");
  assert.ok(ui.indexOf("writePending(token, account, { hash") < ui.indexOf("await follow(hash, open, plan.to)"), "the hash is kept before waiting");
  assert.match(ui, /if \(r\.state === "succeeded"\) \{ writePending\(token, account, null\); setStep\(\{ k: "landed"/, "done only after the receipt");
});

test("curve launches on the creator page: LP fees through collect_lp_fees after graduation, nothing to claim before", () => {
  const c = read("lib/server/starknet/creatorFees.ts");
  assert.match(c, /if \(!info\) return curveTarget\(token\);/);
  assert.match(c, /payees: r\.lpCommunity \? \[\] : \[r\.lockBeneficiary\], call: \(\) => collectLpFeesCall\(c\.pad, token\)/);
  assert.match(c, /if \(!c\.curve\.migrated\) return \{ source: "curve"[^}]*call: \(\) => null/);
  assert.match(read("lib/server/starknet/creatorTokens.ts"), /source: "curve" \}\);/);
  assert.match(read("components/starknet/ClaimCreatorFees.tsx"), /if \(f\?\.source === "curve"\) return null;/, "the token pages already show curve LP fees");
  // the wire value never names another launchpad
  for (const p of ["lib/server/starknet/creatorFees.ts", "lib/server/starknet/creatorTokens.ts", "components/starknet/useCreatorFees.ts", "app/(site)/starknet/creator/page.tsx"]) assert.doesNotMatch(read(p), /"launchy"/, p);
});

test("speed: the receivers card shares the rewards card's poll (one request, not two)", () => {
  const url = /withBase\(`\/api\/starknet\/rewards\?token=\$\{token\}\$\{address \? `&account=\$\{address\}` : ""\}&r=\$\{bump\}`\)/;
  assert.match(read("components/starknet/Takeover.tsx"), url);
  assert.match(read("components/starknet/RewardsCard.tsx"), url);
});

test("brand and text rules on everything new", () => {
  const facts = [lockerState(), lockerState({ version: "v5", taxBps: 100 }), lockerState({ version: "fee" }), lockerState({ version: "v7", taxBps: 100 }), curveState(), curveState({ migrated: true, lpCommunity: true })].flatMap((s) => [D.launcherLabel(s.launcher), ...D.devFacts(s).flatMap((f) => [f.label, f.value]), ...D.devActions(s, OTHER).map((a) => a.reason)]);
  const files = ["lib/starknet/devActions.ts", "components/starknet/DevPanel.tsx", "lib/server/starknet/devPanel.ts", "app/api/starknet/dev/route.ts"].map(read);
  for (const t of [...facts, ...files]) {
    assert.doesNotMatch(t, /unipad|launchy/i);
    assert.doesNotMatch(t, /\p{Extended_Pictographic}/u, "no emojis");
    assert.doesNotMatch(t, /—/, "no em dashes");
  }
  const ui = read("components/starknet/DevPanel.tsx");
  assert.match(ui, /fmtWei\(fee, 18, "STRK"\)/, "the fee through lib/format");
  assert.match(ui, /motion-reduce:transition-none/);
  assert.match(ui, /aria-label="Creator tools"/);
  assert.match(read("app/(site)/terminal/[address]/page.tsx"), /\{starknet && <DevPanel token=\{d\.address\} \/>\}/);
  assert.match(read("app/(site)/starknet/curve/[token]/page.tsx"), /<DevPanel token=\{d\.token\} \/>/);
});
