// STARKPad launch-flow audit (2026-12-07), one regression per fix, offline:
//   #1 the listing runs the planner's name / ticker / look-alike rules on the token's on-chain name; boards + token page warn;
//   #2 plan rules: written only after every check + the dry run (deployed account), into ONE bounded blob; the file
//      store honours TTLs (sidecar + sweep); plans have their own lower rate limit;
//   #3 the opening buy's app fee is required at listing (a hand-built launch that drops the transfer is refused);
//   #4 curve-profile logos: the logo-host allowlist on save, and an off-list link is never loaded;
//   #5 ?holder= rewards: per-holder cache, batches of at most HOLDER_BATCH, its own lower rate limit;
//   #6 payout keeper: per-run cap on count AND value, gas floor checked before sending (skipped + logged when low).
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (specifier === "next/server") return nextResolve("next/server.js", context);
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-launchflow-"));
const FEE = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5"; // public: v2.json platformRecipient
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: FEE });
delete process.env.VERCEL;
delete process.env.NODE_ENV;
const cwd = process.cwd();
process.chdir(TMP); // the file store (.data) lands in the temp dir
globalThis.fetch = async () => { throw new Error("offline test: no network"); };
const L = await import("../lib/server/starknet/launch.ts");
const REG = await import("../lib/server/starknet/launches.ts");
const KV = await import("../lib/server/kv.ts");
const K = await import("../lib/server/starknet/keeper.ts");
const LA = await import("../lib/starknet/lookalike.ts");
const C = await import("../lib/starknet/constants.ts");
const { STARKPAD_TOKEN } = await import("../lib/starknet/featuredScrub.ts");
const { hash } = await import("starknet");
process.chdir(cwd);
test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
const src = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const addr = (n) => "0x" + String(n).padStart(64, "0");
const hx = (v) => "0x" + BigInt(v).toString(16);

// ── #1 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#1 one name/ticker rule for planner and listing: look-alikes, < >, bad tickers refused; the owner exempt", () => {
  const creator = addr("7");
  for (const [n, s] of [["STARKPAD", "STARKPAD"], ["Ether", "ETH"], ["Stark Pad", "SPAD2"], ["USD Coin", "U5DC"]]) assert.match(L.launchNameProblem(n, s, creator), /^reserved: this reads like \$/, `${n} / ${s}`);
  assert.match(L.launchNameProblem("<img src=x onerror=alert(1)>", "XSS", creator), /^name:/);
  assert.match(L.launchNameProblem("Café", "CAFE", creator), /^name:/);
  assert.match(L.launchNameProblem("Fine", "fine", creator), /^symbol:/);
  assert.match(L.launchNameProblem("Fine", "TOOLONGTICKER", creator), /^symbol:/);
  assert.equal(L.launchNameProblem("Audit Coin", "AUD", creator), "");
  assert.equal(L.launchNameProblem("STARKPAD", "STARKPAD", FEE), "", "the platform owner may use its own ticker");
  // the planner refuses with the same words
  assert.throws(() => L.parseLaunch({ creator, name: "STARKPAD", symbol: "STARKPAD", supply: 1e9, poolPct: 95, quote: "STRK", startMcapUsd: 5000 }), /reserved/);
  // and the listing runs it on the token's ON-CHAIN name and symbol, on every path (new and chain read-back)
  const v = src("lib/server/starknet/launches.ts");
  const at = v.indexOf('rd.call(token, "symbol").then(decodeString)');
  assert.ok(at > 0 && /const nameProblem = launchNameProblem\(name, symbol, creator\);\n\s*if \(nameProblem\) throw bad\(`not listed: \$\{nameProblem\}`\);/.test(v.slice(at, at + 600)));
});

test("#1 the Look-alike warning: fakes flagged, the real tokens / official / featured never; on every board + the token page", () => {
  assert.equal(LA.lookalikeOf({ token: addr("abc"), symbol: "STARKPAD", name: "x" }), "STARKPAD");
  assert.equal(LA.lookalikeOf({ token: addr("abc"), symbol: "ETH", name: "Ether" }), "ETH");
  assert.equal(LA.lookalikeOf({ token: STARKPAD_TOKEN, symbol: "STARKPAD", name: "STARKPAD" }), "", "the real $STARKPAD");
  for (const t of C.CORE_TOKENS) assert.equal(LA.lookalikeOf({ token: t.address, symbol: t.symbol, name: t.name }), "", t.symbol);
  assert.equal(LA.lookalikeOf({ token: addr("abc"), symbol: "STARKPAD", official: true }), "");
  assert.equal(LA.lookalikeOf({ token: addr("abc"), symbol: "STARKPAD", source: "featured" }), "");
  assert.equal(LA.lookalikeOf({ token: addr("abc"), symbol: "MOON", name: "Moon" }), "");
  const board = src("components/starknet/LaunchBoard.tsx");
  assert.equal((board.match(/<LookalikePill /g) ?? []).length, 3, "STARKPad launches, other tokens, and the search rows");
  assert.match(src("components/starknet/DiscoverSections.tsx"), /<LookalikePill r=\{r\} \/>/);
  assert.match(src("components/starknet/TerminalBoard.tsx"), /boardRowLookalike\(r\)/);
  assert.match(src("app/(site)/terminal/[address]/page.tsx"), /\{starknet && symbol && <LookalikePill r=\{\{ token: d\.address, symbol, name,/);
});

// ── #2 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#2 the plan's rule is written only after the dry run passed, never before a refusal", () => {
  const s = src("lib/server/starknet/launch.ts");
  const plan = s.slice(s.indexOf("export async function planLaunch"), s.indexOf("const CONTRACT_DEPLOYED"));
  const calls = [...plan.matchAll(/saveLaunchRule\(/g)];
  assert.equal(calls.length, 1, "one write");
  const w = plan.indexOf("if (sim.ok) await saveLaunchRule(");
  assert.ok(w > plan.indexOf("const s = await simulateCalls("), "after the dry run (a deployed account; a new one returns earlier)");
  assert.ok(w > plan.indexOf("opening buy: at most"), "after every refusal");
  assert.ok(!/kvSave\(/.test(s), "no per-plan key");
});

test("#2 the rule store is bounded: newest first, RULES_MAX in all, RULES_PER_CREATOR each, none older than 30 days", () => {
  const now = Date.now();
  const e = (i, creator = addr(i)) => ({ token: addr(1000 + i), creator, shareBps: 50, to: FEE, exempt: FEE, at: now });
  let list = [];
  for (let i = 0; i < L.RULES_MAX + 50; i++) list = L.addRule(list, e(i), now);
  assert.equal(list.length, L.RULES_MAX);
  assert.equal(list[0].token, addr(1000 + L.RULES_MAX + 49), "newest first");
  // one creator re-planning keeps only its RULES_PER_CREATOR newest: it can't push the others out
  let one = list;
  for (let i = 0; i < 50; i++) one = L.addRule(one, e(5000 + i, addr("bad")), now);
  assert.equal(one.filter((r) => r.creator === addr("bad")).length, L.RULES_PER_CREATOR);
  assert.ok(one.length <= L.RULES_MAX && one.length >= L.RULES_MAX - L.RULES_PER_CREATOR);
  // a re-plan of the same token replaces it; old rules drop out
  const old = { ...e(1), at: now - 31 * 86_400_000 };
  assert.deepEqual(L.addRule([old], e(2), now).map((r) => r.token), [addr(1002)]);
  assert.equal(L.addRule([e(3)], { ...e(3), shareBps: 0 }, now).length, 1);
});

test("#2 the bounded store round-trips through readLaunchRule (with the opening-buy fee rate)", async () => {
  process.chdir(TMP);
  try {
    await L.saveLaunchRule(addr("a1"), addr("c1"), { shareBps: 50, to: FEE, exempt: FEE, at: Date.now(), kind: "utility", buyBps: 15, buyTo: FEE });
    const r = await L.readLaunchRule(addr("a1"));
    assert.equal(r.shareBps, 50); assert.equal(r.kind, "utility"); assert.equal(r.buyBps, 15); assert.equal(BigInt(r.buyTo), BigInt(FEE));
    assert.equal(await L.readLaunchRule(addr("a2")), null);
    const files = fs.readdirSync(path.join(TMP, ".data")).filter((f) => f.includes("launch-rule"));
    assert.deepEqual(files, ["starknet:launch-rules:v2.json"], "one blob, not one file per plan");
  } finally { process.chdir(cwd); }
});

test("#2 the file store honours TTLs: expired = absent, a sweep removes them, a write without TTL clears the expiry", async () => {
  process.chdir(TMP);
  try {
    const data = path.join(TMP, ".data");
    await KV.kvSave("ttl:a", { v: 1 }, 60);
    await KV.kvSave("ttl:b", { v: 2 }, 60);
    await KV.kvSave("ttl:c", { v: 3 }, 60);
    assert.ok(fs.existsSync(path.join(data, "ttl:a.json.exp")));
    const past = String(Date.now() - 1);
    fs.writeFileSync(path.join(data, "ttl:a.json.exp"), past);
    fs.writeFileSync(path.join(data, "ttl:b.json.exp"), past);
    await new Promise((r) => setTimeout(r, 3_100)); // past kvRead's 3 s in-process cache
    assert.deepEqual(await KV.kvRead("ttl:a", null), { v: null, read: true }, "expired reads as absent");
    assert.ok(!fs.existsSync(path.join(data, "ttl:a.json")) && !fs.existsSync(path.join(data, "ttl:a.json.exp")));
    assert.equal(KV.sweepExpiredLocal(), 1, "ttl:b, which nobody read again");
    assert.ok(!fs.existsSync(path.join(data, "ttl:b.json")));
    assert.deepEqual((await KV.kvRead("ttl:c", null)).v, { v: 3 }, "not expired: kept");
    // a write without a TTL (kvSave / kvMutate) makes the row permanent again, as SET without EX does on Upstash
    await KV.kvSave("ttl:c", { v: 4 });
    assert.ok(!fs.existsSync(path.join(data, "ttl:c.json.exp")));
    await KV.kvSave("ttl:d", { v: 5 }, 60);
    await KV.kvMutate("ttl:d", () => null, () => ({ next: { v: 6 }, result: null }));
    assert.ok(!fs.existsSync(path.join(data, "ttl:d.json.exp")));
  } finally { process.chdir(cwd); }
});

test("#2 launch plans have their own, lower rate limit (the feeWallet follow-up keeps the route's 30)", () => {
  const r = src("app/api/starknet/launch/route.ts");
  assert.match(r, /const PLAN_PER_MIN = 10;/);
  assert.ok(r.indexOf('action === "feeWallet"') < r.indexOf("sn:launch:plan:") && r.indexOf("sn:launch:plan:") < r.indexOf("planLaunch(body"));
});

// ── #3 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#3 the opening buy must carry STARKPad's app fee (quote creator -> fee wallet, at least bps of the buy)", async () => {
  const T = hash.getSelectorFromName("Transfer");
  const STRK = C.STRK.address, creator = addr("7");
  const tr = (from, to, amt, token = STRK) => ({ from: token, keys: [T, from, to], data: [hx(amt), "0x0"] });
  const w = { creator, quote: STRK, to: FEE, bps: 30 };
  const buy = 100n * 10n ** 18n, cut = (buy * 30n) / 9_970n; // what the planner sends for a 100-STRK net buy at 0.3%
  assert.equal(REG.openingBuyFeeProblem([tr(creator, C.EKUBO.router, buy), tr(creator, FEE, cut)], w), "");
  assert.match(REG.openingBuyFeeProblem([tr(creator, C.EKUBO.router, buy)], w), /app fee/, "the transfer left out");
  assert.match(REG.openingBuyFeeProblem([tr(creator, C.EKUBO.router, buy), tr(creator, FEE, cut / 2n)], w), /app fee/, "short");
  assert.match(REG.openingBuyFeeProblem([tr(creator, C.EKUBO.router, buy), tr(creator, FEE, cut, addr("99"))], w), /app fee/, "paid in another token");
  assert.equal(REG.openingBuyFeeProblem([], w), "", "no opening buy: nothing owed");
  // audit 2026-12-07 F1: the same buy through AVNU or straight to core owes the same fee
  const { V2 } = await import("../lib/starknet/v2.ts");
  assert.match(REG.openingBuyFeeProblem([tr(creator, V2.avnuExchange, buy)], w), /app fee/, "AVNU buy, no fee");
  assert.match(REG.openingBuyFeeProblem([tr(creator, C.EKUBO.core, buy)], w), /app fee/, "core buy, no fee");
  assert.equal(REG.openingBuyFeeProblem([tr(creator, V2.avnuExchange, buy), tr(creator, FEE, cut)], w), "");
  // Cairo 0 layout (from, to, amount in data)
  assert.equal(REG.openingBuyFeeProblem([{ from: STRK, keys: [T], data: [creator, C.EKUBO.router, hx(buy), "0x0"] }, { from: STRK, keys: [T], data: [creator, FEE, hx(cut), "0x0"] }], w), "");
  const v = src("lib/server/starknet/launches.ts");
  assert.match(v, /if \(!owner && \(!meta\.legacy \|\| meta\.block >= APP_FEE_BUY_FROM_BLOCK\)\) \{/);
  assert.match(v, /openingBuyFeeProblem\(events, \{ creator, quote: quote\.address, to, bps \}\)/);
  // the plan records the rate it charged (0 = none owed), so a $STARKPAD holder's lower rate is not refused
  assert.match(src("lib/server/starknet/launch.ts"), /buyBps: p\.platform \? buyCutBps : 0/);
});

// ── #4 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#4 curve logos: the logo-host rule on save; an off-list link saved before it is never loaded", async () => {
  const { logoSrc, proxyable } = await import("../lib/logoSrc.ts");
  const bad = "https://tracker.attacker.example/p.png?id=42";
  assert.throws(() => REG.assertLogoLink(bad), /upload the image/);
  assert.equal(LA.curveLogoSrc(bad, logoSrc, proxyable), "");
  assert.match(LA.curveLogoSrc("https://assets.coingecko.com/x.png", logoSrc, proxyable), /\/api\/logo\?u=/);
  assert.match(LA.curveLogoSrc("data:image/png;base64,AAAA", logoSrc, proxyable), /^data:image\/png/);
  assert.match(src("lib/server/starknet/curveProfile.ts"), /if \(profile\.image && !dm\) \{ try \{ assertLogoLink\(profile\.image\); \}/);
  const ui = src("components/starknet/curve/CurveProfile.tsx");
  assert.match(ui, /<img src=\{curveLogoSrc\(p\.image\)\}/);
  assert.doesNotMatch(ui, /<img src=\{p\.image\}/);
});

// ── #5 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#5 ?holder= rewards: own lower rate limit, batches of at most HOLDER_BATCH, a per-holder cache", async () => {
  const R = await import("../lib/server/starknet/rewards.ts");
  assert.ok(R.HOLDER_BATCH <= 50 && R.HOLDER_MEMO_MS >= 15_000);
  const s = src("lib/server/starknet/rewards.ts");
  assert.match(s, /for \(let i = 0; i < calls\.length; i \+= HOLDER_BATCH\) res\.push\(\.\.\.\(await readEach<string\[\] \| null>\(calls\.slice\(i, i \+ HOLDER_BATCH\)/);
  assert.match(s, /const hit = holderMemo\.get\(holder\);\n\s*if \(hit && Date\.now\(\) - hit\.at < HOLDER_MEMO_MS\) return hit\.p;/);
  assert.match(src("app/api/starknet/rewards/route.ts"), /rateLimit\(`sn:rewards:holder:\$\{callerIp\(req\)\}`, 20, 60_000\)/);
});

// ── #6 ────────────────────────────────────────────────────────────────────────────────────────────────────────────
test("#6 keeper payouts: capped per run by count AND value, largest first (a smaller one may still fit)", () => {
  const list = [5, 400, 30, 200, 90, 1].map((usd, i) => ({ usd, call: `c${i}:${usd}` }));
  assert.deepEqual(K.pickPayouts(list, 3, 1e9), ["c1:400", "c3:200", "c4:90"]);
  assert.deepEqual(K.pickPayouts(list, 10, 300), ["c3:200", "c4:90", "c0:5", "c5:1"], "the $400 one doesn't fit $300; smaller ones do");
  assert.deepEqual(K.pickPayouts(list, 10, 0), []);
  assert.deepEqual(K.pickPayouts([{ usd: NaN, call: "x" }], 10, 100), [], "an unpriced payout is never sent blind");
});

test("#6 keeper gas: below the floor (or unreadable) nothing is sent; the tick checks before collects and every payout tx", () => {
  const floor = 5n * 10n ** 18n;
  assert.equal(K.gasLow(null, floor), true, "unreadable: fail closed");
  assert.equal(K.gasLow(4n * 10n ** 18n, floor), true);
  assert.equal(K.gasLow(5n * 10n ** 18n, floor), false);
  const s = src("lib/server/starknet/keeper.ts");
  const tick = s.slice(s.indexOf("export async function starknetKeeperTick"));
  assert.ok(tick.indexOf('if (await lowGas()) return { collected: 0, skipped: "gas low" };') < tick.indexOf("const c = await sendSplitting("), "checked before the collects");
  assert.match(tick, /for \(let i = 0; i < pays\.length; i \+= PAYOUTS_PER_TX\) \{\n\s*if \(await lowGas\(\)\) \{ gasStop = true; break; \}/);
  assert.match(tick, /console\.warn\(`\[starknet-keeper\] \$\{m\}`\)/, "logged");
  assert.match(s, /return pickPayouts\(out, MAX_PAYOUTS_PER_TICK, MAX_PAYOUT_USD_PER_TICK\);/);
});
