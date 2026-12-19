// STARKPad stock route B, stage 0 (the safety layer): validator freshness (Starknet audit H1), region and staged
// access (web audit M8), the price band and market hours (web audit M7), the keeper process and the watchdog (web
// audit M9, Starknet audit M2, EVM audit L-1 and L-2). Every chain, store and feed read is mocked: nothing here
// touches a network, a key or the store. The keeper's own hold (fire) is tested with its mocked chain in
// scripts/stock-route-b.test.mjs; the signing guard (Starknet audit M3) in scripts/starknet-sign-policy.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
for (const k of ["STARKNET_STOCK_ROUTE_B", "STOCK_ROUTE_B_STAGE", "STOCK_ROUTE_B_OWNER_ACCOUNTS", "STOCK_ROUTE_B_ROLE", "STOCK_ROUTE_B_EXTENDED_HOURS", "STOCK_ROUTE_B_ALWAYS_OPEN", "FLY_APP_NAME", "STARKPAD_TEK_MIN_BPS"]) delete process.env[k];
const F = await import("../lib/starknet/stockRouteBSafety.ts");
const G = await import("../lib/server/starknet/stockRouteBGuard.ts");
const WD = await import("../lib/server/starknet/stockRouteBWatch.ts");
const WK = await import("../lib/server/starknet/stockRouteBWorker.ts");
const B = await import("../lib/starknet/stockRouteB.ts");
const { encodePacked, keccak256 } = await import("viem");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// ───────────────────────────── 1. validator freshness ─────────────────────────────

const HOOK32 = `0x${"0".repeat(24)}${B.RH_MERKLE_HOOK.slice(2).toLowerCase()}`;
async function signedCheckpoint(account, index, o = {}) {
  const cp = { merkle_tree_hook_address: o.hook ?? HOOK32, mailbox_domain: o.domain ?? B.RH_CHAIN_ID, root: `0x${"ab".repeat(32)}`, index };
  const message_id = `0x${"cd".repeat(32)}`;
  const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [cp.mailbox_domain, cp.merkle_tree_hook_address, "HYPERLANE"]));
  const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, cp.root, cp.index, message_id]));
  return { value: { checkpoint: cp, message_id }, serialized_signature: await account.signMessage({ message: { raw: digest } }) };
}
const KEYS = [0, 1, 2, 3].map(() => privateKeyToAccount(generatePrivateKey()));
const VALS = KEYS.map((a, i) => ({ name: `v${i}`, address: a.address, bucket: `https://bucket${i}.test` }));
/** A fake origin chain and four fake buckets. `upTo[i]` = the highest index validator i has signed. */
function lanes(o = {}) {
  const w = { t: 1_800_000_000_000, count: 100, upTo: [99, 99, 99, 99], fetched: [], countErr: null, forge: null, ...o };
  const deps = {
    now: () => w.t,
    count: async () => { if (w.countErr) throw new Error(w.countErr); return w.count; },
    checkpoint: async (url) => {
      w.fetched.push(url);
      const m = /^https:\/\/bucket(\d)\.test\/checkpoint_(\d+)_with_id\.json$/.exec(url);
      if (!m) return null;
      const i = Number(m[1]), index = Number(m[2]);
      if (w.down?.includes(i)) throw new Error("bucket down");
      if (index > w.upTo[i]) return null;
      return signedCheckpoint(w.forge?.[i] ?? KEYS[i], index, w.wrong?.[i] ?? {});
    },
    validators: () => VALS,
  };
  return { w, reader: G.makeLaneReader(deps) };
}

test("freshness: the index every fresh validator must have signed", () => {
  assert.equal(F.requiredIndex(0, null), null, "an empty tree proves nothing");
  assert.equal(F.requiredIndex(100, null), 97, "never more than 2 behind the head");
  assert.equal(F.requiredIndex(100, 100), 99, "a head older than 3 minutes must itself be signed");
  assert.equal(F.requiredIndex(100, 99), 98);
  assert.equal(F.requiredIndex(2, null), 0);
  assert.equal(F.requiredIndex(100, 500), 99, "never past the tree");
  // audit round 2 M-4: with history the age rule alone decides (three unrelated dispatches at the head can't make the
  // required index one nobody has signed yet); our own previous message must be signed too
  assert.equal(F.requiredIndex(103, 95), 94, "a burst of 3 at the head doesn't move the requirement");
  assert.equal(F.requiredIndex(100, 50, 97), 97, "our outstanding message at 97");
  assert.equal(F.requiredIndex(100, null, 99), 99);
  assert.deepEqual(F.FRESH_NEED, { rhsn: 3, snrh: 2 });
  assert.equal(F.FRESH_SIGN_GRACE_MS, 90_000, "round 2 M-4: 90 s (was 3 minutes)");
});
test("freshness: a signature counts only when the validator's own key made it, for this domain, hook and index", async () => {
  const c = await signedCheckpoint(KEYS[0], 97);
  assert.equal(await F.checkpointSignedBy(c, { domain: B.RH_CHAIN_ID, hook: B.RH_MERKLE_HOOK, index: 97 }), KEYS[0].address);
  assert.equal(await F.checkpointSignedBy(c, { domain: B.RH_CHAIN_ID, hook: B.RH_MERKLE_HOOK, index: 98 }), null, "another index");
  assert.equal(await F.checkpointSignedBy(c, { domain: B.SN_DOMAIN, hook: B.RH_MERKLE_HOOK, index: 97 }), null, "another domain");
  assert.equal(await F.checkpointSignedBy(c, { domain: B.RH_CHAIN_ID, hook: "0x1234", index: 97 }), null, "another hook");
  assert.equal(await F.checkpointSignedBy(null, { domain: 1, hook: "0x1", index: 0 }), null);
  assert.equal(await F.checkpointSignedBy({ value: { checkpoint: c.value.checkpoint, message_id: c.value.message_id }, serialized_signature: "0x00" }, { domain: B.RH_CHAIN_ID, hook: B.RH_MERKLE_HOOK, index: 97 }), null, "a broken signature");
  // a changed root no longer recovers to the validator
  const moved = { ...c, value: { ...c.value, checkpoint: { ...c.value.checkpoint, root: `0x${"ee".repeat(32)}` } } };
  assert.notEqual(await F.checkpointSignedBy(moved, { domain: B.RH_CHAIN_ID, hook: B.RH_MERKLE_HOOK, index: 97 }), KEYS[0].address);
});
test("freshness: 4 of 4 and 3 of 4 are fresh; 2 of 4 is held; the status line says so in plain words", async () => {
  let { w, reader } = lanes();
  let v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, signed: v.signed, of: v.of, need: v.need, required: v.required }, { ok: true, signed: 4, of: 4, need: 3, required: 97 });
  assert.equal(F.laneText(v), "Signing: 4 of 4 validators are up to date.");
  assert.ok(w.fetched.every((u) => u.endsWith("/checkpoint_97_with_id.json")), "read the way the relay reads a validator's storage");
  ({ w, reader } = lanes({ upTo: [99, 99, 99, 50] }));
  assert.equal((await reader.read("rhsn")).ok, true, "3 of 4");
  ({ w, reader } = lanes({ upTo: [99, 99, 50, 50] }));
  v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, signed: v.signed, reason: v.reason }, { ok: false, signed: 2, reason: "stale" });
  assert.equal(F.laneText(v), "Held: only 2 of 4 to-Starknet validators have signed the latest messages (3 are needed). Nothing is sent that way until they catch up.");
  assert.equal(F.laneText(null), "-", "unknown is a dash");
  assert.equal(F.laneText(undefined), "-");
});
test("freshness: a rotated or impersonated validator doesn't count (a file in its bucket signed by another key)", async () => {
  const other = privateKeyToAccount(generatePrivateKey());
  const { reader } = lanes({ forge: { 0: other, 1: other } });
  const v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, signed: v.signed }, { ok: false, signed: 2 });
  const wrongDomain = lanes({ wrong: { 0: { domain: 1 }, 1: { domain: 1 } } });
  assert.equal((await wrongDomain.reader.read("rhsn")).ok, false, "checkpoints of another chain don't count");
});
test("freshness: fail closed on every read error (the tree count, the buckets)", async () => {
  let { reader } = lanes({ countErr: "rpc down" });
  let v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, reason: v.reason, signed: v.signed }, { ok: false, reason: "read", signed: null });
  assert.match(F.laneText(v), /^Held: STARKPad couldn't read the to-Starknet validators/);
  ({ reader } = lanes({ down: [0, 1] }));
  v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, signed: v.signed }, { ok: false, signed: 2 }, "an unreachable bucket is an unsigned validator");
  ({ reader } = lanes({ count: 0 }));
  v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, reason: v.reason }, { ok: false, reason: "empty" });
  ({ reader } = lanes({ count: NaN }));
  assert.equal((await reader.read("rhsn")).reason, "read");
});
test("freshness: validators that stop signing are caught by lag (3 new messages) and by age (one message older than 3 minutes)", async () => {
  // by lag: the set stops at index 99; the tree grows
  let { w, reader } = lanes();
  assert.equal((await reader.read("rhsn")).ok, true);
  for (const [count, ok] of [[101, true], [102, true], [103, false]]) {
    w.count = count; w.t += G.FRESH_READ_TTL_MS;
    assert.equal((await reader.read("rhsn")).ok, ok, `count ${count}`);
  }
  // by age: one new message, never signed
  ({ w, reader } = lanes());
  await reader.read("rhsn");
  w.count = 101; w.t += 10_000;
  assert.equal((await reader.read("rhsn")).ok, true, "inside the signing delay");
  w.t += F.FRESH_SIGN_GRACE_MS - 1_000;
  assert.equal((await reader.read("rhsn")).ok, true, "not yet 3 minutes since it was first seen");
  w.t += 20_000;
  const v = await reader.read("rhsn");
  assert.deepEqual({ ok: v.ok, required: v.required, signed: v.signed }, { ok: false, required: 100, signed: 0 });
  w.upTo = [100, 100, 100, 99]; w.t += G.FRESH_READ_TTL_MS;
  assert.equal((await reader.read("rhsn")).ok, true, "they caught up");
});
test("freshness: one read answers a whole keeper pass (cached 3 s), and a verified signature is not fetched again", async () => {
  const { w, reader } = lanes();
  await Promise.all([reader.read("rhsn"), reader.read("rhsn"), reader.read("rhsn")]);
  assert.equal(w.fetched.length, 4);
  w.t += G.FRESH_READ_TTL_MS;
  await reader.read("rhsn");
  assert.equal(w.fetched.length, 4, "index 97 is already verified for all four");
});
test("freshness: the live reader checks the pinned sets (the config's 4 with their buckets; Starknet's 3) and real tree counts", () => {
  const d = G.liveFreshDeps({ snIsmValidators: B.RH_VALIDATORS.map((v) => v.address) });
  assert.deepEqual(d.validators("rhsn").map((v) => v.bucket), B.RH_VALIDATORS.map((v) => v.bucket));
  assert.deepEqual(d.validators("snrh"), B.SN_VALIDATORS);
  const unknown = G.liveFreshDeps({ snIsmValidators: ["0x00000000000000000000000000000000000000Aa"] });
  assert.equal(unknown.validators("rhsn")[0].bucket, null, "a pinned validator with no known bucket can't be shown signed");
  const g = src("lib/server/starknet/stockRouteBGuard.ts");
  assert.match(g, /readContract\(\{ address: RH_MERKLE_HOOK, abi: merkleAbi, functionName: "count" \}\)/);
  assert.match(g, /snCall\(SN_MERKLE_HOOK, "count"\)/);
  assert.match(g, /return laneUnread\(lane, vals\.length, now\); \/\/ fail closed/);
});

// ───────────────────────────── 2. region and staged access ─────────────────────────────

const H = (o) => ({ get: (k) => o[k.toLowerCase()] ?? null });
const withEnv = async (env, fn) => {
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  try { return await fn(); } finally { for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};
test("region: one blocklist constant, starting with the US, its territories and the comprehensively sanctioned countries", () => {
  for (const c of ["US", "PR", "GU", "VI", "AS", "MP", "UM", "CU", "IR", "KP", "SY", "XX", "T1"]) assert.ok(F.REGION_BLOCKLIST.includes(c), c);
  assert.deepEqual(F.regionVerdict("US", { local: false }), { ok: false, country: "US", reason: F.REGION_BLOCKED_TEXT });
  assert.deepEqual(F.regionVerdict("us", { local: true }), { ok: false, country: "US", reason: F.REGION_BLOCKED_TEXT }, "a blocked country is blocked on localhost too");
  assert.deepEqual(F.regionVerdict("DE", { local: false }), { ok: true, country: "DE" });
  assert.deepEqual(F.regionVerdict("T1", { local: false }).ok, false, "Tor");
  assert.equal(F.REGION_BLOCKED_TEXT, "Stock tokens on STARKPad aren't available in your country or region.");
});
test("region: no country header = refused in production (fail closed), allowed on localhost and in development", () => {
  assert.deepEqual(F.regionVerdict(null, { local: false }), { ok: false, country: null, reason: F.REGION_UNKNOWN_TEXT });
  assert.deepEqual(F.regionVerdict("", { local: false }).ok, false);
  assert.deepEqual(F.regionVerdict("garbage", { local: false }).ok, false);
  assert.deepEqual(F.regionVerdict(null, { local: true }), { ok: true, country: null });
});
test("region: the header is read on the server and trusted only as Cloudflare's; localhost is told apart from a tunnelled request", async () => {
  await withEnv({ NODE_ENV: "production", FLY_APP_NAME: undefined }, () => {
    assert.equal(G.requestRegion(H({ "cf-ipcountry": "US", "cf-ray": "1", host: "starkpad.fun" })).ok, false);
    assert.equal(G.requestRegion(H({ "cf-ipcountry": "FR", "cf-ray": "1", "cf-connecting-ip": "1.2.3.4", host: "starkpad.fun" })).ok, true);
    // audit round 2 M-12: a client-typed CF-IPCountry with no other Cloudflare header is not trusted on the self-host
    assert.equal(G.requestCountry(H({ "cf-ipcountry": "DE", host: "starkpad.fun" })), null);
    assert.equal(G.requestCountry(H({ "cf-ipcountry": "DE", "cf-ray": "1", host: "starkpad.fun" })), null, "CF-Connecting-IP is needed too");
    assert.equal(G.requestRegion(H({ "cf-ipcountry": "DE", host: "starkpad.fun" })).ok, false);
    assert.equal(G.requestRegion(H({ host: "starkpad.fun" })).ok, false, "production, no header: closed");
    assert.equal(G.requestRegion(H({ host: "localhost:3990" })).ok, true, "a request made on the machine itself");
    assert.equal(G.requestRegion(H({ host: "127.0.0.1:3990" })).ok, true);
    assert.equal(G.requestRegion(H({ host: "localhost", "cf-ray": "8a1" })).ok, false, "through Cloudflare with a forged Host and no country: closed");
    assert.equal(G.requestRegion(H({ host: "localhost", "cf-connecting-ip": "1.2.3.4" })).ok, false);
  });
  await withEnv({ NODE_ENV: "production", FLY_APP_NAME: "starkpad-fun" }, () => {
    assert.equal(G.requestCountry(H({ "cf-ipcountry": "FR", "fly-client-ip": "8.8.8.8" })), null, "on Fly a country header that didn't come through a Cloudflare edge is not trusted");
    assert.equal(G.requestRegion(H({ "cf-ipcountry": "FR", "fly-client-ip": "8.8.8.8", host: "starkpad.fun" })).ok, false);
    assert.equal(G.requestCountry(H({ "cf-ipcountry": "FR", "cf-ray": "1", "cf-connecting-ip": "1.2.3.4", "fly-client-ip": "173.245.48.1" })), "FR", "a Cloudflare edge");
    assert.equal(G.requestRegion(H({ host: "localhost" })).ok, false, "never local on Fly");
  });
  await withEnv({ NODE_ENV: "development" }, () => assert.equal(G.requestRegion(H({ host: "whatever.test" })).ok, true, "development"));
});
const OWNER = "0x5a1", HOLDER = "0xb0b", POOR = "0xcafe";
const BAR = 5_000_000n * 10n ** 18n; // owner 2026-12-14: TEK bar 0.5% (was 0.25%)
const stageDeps = (stage, o = {}) => ({ stage: () => stage, allowlist: () => F.parseAllowlist(o.list ?? `${OWNER}`), thresholdRaw: () => BAR, reads: [],
  async balance(a) { this.reads.push(a); if (o.fail) return null; return a === HOLDER ? BAR : BAR - 1n; } });
test("stage: default is owner; only the three exact words are read; a typo never opens the route", async () => {
  assert.equal(F.parseStage(undefined), "owner");
  assert.equal(F.parseStage(""), "owner");
  assert.equal(F.parseStage("Public "), "public");
  assert.equal(F.parseStage("holders"), "holders");
  assert.equal(F.parseStage("everyone"), "owner");
  await withEnv({ STOCK_ROUTE_B_STAGE: undefined }, () => assert.equal(G.accessStage(), "owner"));
  await withEnv({ STOCK_ROUTE_B_STAGE: "public" }, () => assert.equal(G.accessStage(), "public"), "read at run time");
  assert.deepEqual(F.parseAllowlist("0x05A1, 0xB0B\nnot-an-address 0x0"), ["0x5a1", "0xb0b"]);
  assert.deepEqual(F.parseAllowlist(undefined), []);
});
test("stage owner: only the allowlist; an empty allowlist lets nobody in; no balance is read", async () => {
  const d = stageDeps("owner");
  assert.deepEqual(await G.stageOf("0x00000005a1", d), { ok: true, stage: "owner" }, "padding doesn't matter");
  assert.deepEqual(await G.stageOf(HOLDER, d), { ok: false, stage: "owner", reason: F.STAGE_OWNER_TEXT });
  assert.equal((await G.stageOf(null, d)).ok, false);
  assert.equal((await G.stageOf(OWNER, stageDeps("owner", { list: "" }))).ok, false);
  assert.deepEqual(d.reads, []);
});
test("stage holders: at least 5,000,000 $STARKPAD read on chain at order time (the TEK threshold); a failed read refuses", async () => {
  const d = stageDeps("holders");
  assert.equal((await G.stageOf(HOLDER, d)).ok, true);
  const poor = await G.stageOf(POOR, d);
  assert.deepEqual(poor, { ok: false, stage: "holders", reason: "Stock trading on STARKPad is open to $STARKPAD holders first: your wallet needs at least 5,000,000 $STARKPAD." });
  assert.equal((await G.stageOf(OWNER, d)).ok, true, "the allowlist passes at every stage");
  assert.deepEqual(d.reads, [HOLDER, POOR], "read per order, and not for the allowlist");
  assert.deepEqual(await G.stageOf(HOLDER, stageDeps("holders", { fail: true })), { ok: false, stage: "holders", reason: F.STAGE_READ_TEXT });
  assert.equal((await G.stageOf(null, d)).ok, false, "no wallet");
  // the bar is TEK's own source
  const T = await import("../lib/starknet/tek.ts");
  assert.equal(T.tekThresholdRaw(T.tekMinBps(undefined)), BAR);
  const g = src("lib/server/starknet/stockRouteBGuard.ts");
  assert.match(g, /const holdersBar = \(\) => tekThresholdRaw\(tekMinBps\(process\.env\.STARKPAD_TEK_MIN_BPS\)\);/);
  assert.match(g, /snCall\(STARKPAD_TOKEN, "balance_of", \[account\], "latest"\)/);
});
test("stage public: anyone outside the blocked regions; the API throws a 403 with the plain reason, and confirm needs the notice", async () => {
  await withEnv({ NODE_ENV: "production", FLY_APP_NAME: undefined }, async () => {
    const ok = H({ "cf-ipcountry": "FR", "cf-ray": "1", "cf-connecting-ip": "1.2.3.4", host: "starkpad.fun" }), us = H({ "cf-ipcountry": "US", "cf-ray": "1", "cf-connecting-ip": "1.2.3.4", host: "starkpad.fun" });
    assert.deepEqual(await G.routeBAccess(ok, POOR, stageDeps("public")), { ok: true, region: true, stage: "public", reason: null });
    assert.deepEqual(await G.routeBAccess(us, OWNER, stageDeps("public")), { ok: false, region: false, stage: "public", reason: F.REGION_BLOCKED_TEXT }, "the region beats the allowlist");
    assert.deepEqual(await G.routeBAccess(ok, POOR, stageDeps("owner")), { ok: false, region: true, stage: "owner", reason: F.STAGE_OWNER_TEXT });
    await assert.rejects(G.assertRouteBAccess(us, OWNER, {}, stageDeps("public")), (e) => e.status === 403 && e.expose === true && e.message === F.REGION_BLOCKED_TEXT);
    await assert.rejects(G.assertRouteBAccess(ok, POOR, {}, stageDeps("owner")), (e) => e.status === 403 && e.message === F.STAGE_OWNER_TEXT);
    await assert.rejects(G.assertRouteBAccess(ok, OWNER, { needAck: true }, stageDeps("owner")), (e) => e.status === 403 && /Confirm the notice first/.test(e.message));
    await assert.rejects(G.assertRouteBAccess(ok, OWNER, { needAck: true, ack: "true" }, stageDeps("owner")), (e) => e.status === 403, "only a real true");
    await G.assertRouteBAccess(ok, OWNER, { needAck: true, ack: true }, stageDeps("owner"));
    await G.assertRouteBAccess(ok, OWNER, {}, stageDeps("owner"));
  });
});
test("region and stage are enforced in the API route and on the page, on the server; the checkbox stays", () => {
  const api = src("app/api/starknet/stock-route-b/route.ts");
  const post = api.slice(api.indexOf("export async function POST"));
  const q = post.indexOf("await assertRouteBAccess(req.headers, snUserOf(body?.snUser));"), qd = post.indexOf("await stockRouteBQuote(body)");
  const c = post.indexOf("await assertRouteBAccess(req.headers, snUserOf(body?.snUser), { ack: body?.ack, needAck: true });"), cd = post.indexOf("await stockRouteBConfirm(body, callerIp(req))");
  assert.ok(q > 0 && q < qd, "quote: access first");
  assert.ok(c > 0 && c < cd, "confirm: access and the notice first");
  assert.match(api, /if \(u\.searchParams\.get\("access"\) === "1"\) return NextResponse\.json\(await routeBAccess\(req\.headers, snUserOf\(u\.searchParams\.get\("user"\)\)\), NO_STORE\);/);
  const page = src("app/(site)/starknet/stocks/page.tsx");
  assert.match(page, /const region = requestRegion\(await headers\(\)\);/);
  assert.match(page, /<StocksBTab closed=\{region\.ok \? null : region\.reason \?\? "[^"]+"\} \/>/);
  const ui = src("components/starknet/stocks/StocksB.tsx");
  assert.match(ui, /data-testid="sn-stocks-b-ack"/, "the not-a-US-person checkbox is kept");
  assert.match(ui, /data-testid="sn-stocks-b-blocked">\{blocked\}</, "the plain reason is shown");
  assert.match(ui, /&& !blocked && !held;/, "a blocked visitor can't start a trade");
  assert.match(ui, /\{lanes\?\.rhsn \?\? "-"\}/, "validator status: a dash when unknown");
  assert.match(src("components/starknet/stocks/TradeBox.tsx"), /stocksConfirm\(\{ side, ticker: stock\.ticker, amount, snUser: address, salt, slippageBps: slip, ack(, path)?(, instant: useInstant)? \}\)/);
  for (const f of ["lib/starknet/stockRouteBSafety.ts", "lib/server/starknet/stockRouteBGuard.ts", "lib/server/starknet/stockRouteBWatch.ts", "lib/server/starknet/stockRouteBWorker.ts", "scripts/stock-route-b-keeper.mjs", "scripts/stock-route-b-watchdog.mjs"]) {
    const s = src(f);
    assert.doesNotMatch(s, /unipad|launchy/i, `${f}: STARKPad only`);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, `${f}: no emoji`);
    assert.doesNotMatch(s, /[–—]/, `${f}: no en or em dash`);
  }
});
test("new orders: refused while held, while the store can't say, while a lane is stale, and (web role) without the keeper's heartbeat", async () => {
  const fresh = async (lane) => ({ lane, ok: true });
  const base = { hold: async () => ({ v: null, read: true }), lane: fresh, role: () => "", now: () => 1_000_000 };
  assert.equal(await G.newOrdersProblem("buy", base), null);
  assert.equal(await G.newOrdersProblem("buy", { ...base, hold: async () => ({ v: { reason: "x", at: 1, by: "watchdog" }, read: true }) }), G.ORDERS_HELD_TEXT);
  assert.equal(await G.newOrdersProblem("buy", { ...base, hold: async () => ({ v: null, read: false }) }), G.ORDERS_HELD_TEXT, "an unread store is a hold");
  assert.equal(await G.newOrdersProblem("buy", { ...base, hold: async () => { throw new Error("x"); } }), G.ORDERS_HELD_TEXT);
  const asked = [];
  const stale = (bad) => async (lane) => { asked.push(lane); return { lane, ok: lane !== bad }; };
  assert.match(await G.newOrdersProblem("buy", { ...base, lane: stale("rhsn") }), /^Stock buys are paused: the validators that deliver stocks to Starknet/);
  assert.equal(await G.newOrdersProblem("buy", { ...base, lane: stale("snrh") }), null, "a buy doesn't use the Starknet to Robinhood lane");
  assert.match(await G.newOrdersProblem("sell", { ...base, lane: stale("snrh") }), /^Stock sales are paused/);
  assert.match(await G.newOrdersProblem("sell", { ...base, lane: stale("rhsn") }), /^Stock sales are paused/, "a sale needs the way back too");
  assert.match(await G.newOrdersProblem("buy", { ...base, lane: async () => { throw new Error("x"); } }), /^Stock buys are paused/);
  const web = { ...base, role: () => "web" };
  const beat = (o) => async () => ({ v: { at: 1_000_000 - 2_000, killed: null, ...o }, read: true });
  assert.equal(await G.newOrdersProblem("buy", { ...web, beat: beat({}) }), null);
  assert.equal(await G.newOrdersProblem("buy", { ...web, beat: beat({ at: 1_000_000 - G.BEAT_STALE_MS - 1 }) }), G.KEEPER_AWAY_TEXT, "a 15 s old heartbeat");
  assert.equal(await G.newOrdersProblem("buy", { ...web, beat: beat({ killed: "stopped by hand" }) }), G.KEEPER_AWAY_TEXT);
  assert.equal(await G.newOrdersProblem("buy", { ...web, beat: async () => ({ v: null, read: true }) }), G.KEEPER_AWAY_TEXT);
  assert.equal(await G.newOrdersProblem("buy", { ...base, beat: async () => ({ v: null, read: true }) }), null, "one process doing both: no heartbeat needed");
});

// ───────────────────────────── 3. price sanity ─────────────────────────────

const utc = (s) => Date.parse(s);
test("market hours: the regular US session in New York time, weekends, holidays, early closes, both sides of daylight saving", () => {
  assert.equal(F.usMarketOpen(utc("2026-12-11T15:00:00Z")), true, "Friday 10:00 EST");
  assert.equal(F.usMarketOpen(utc("2026-12-11T14:29:00Z")), false, "09:29 EST");
  assert.equal(F.usMarketOpen(utc("2026-12-11T14:30:00Z")), true, "the open");
  assert.equal(F.usMarketOpen(utc("2026-12-11T20:59:00Z")), true);
  assert.equal(F.usMarketOpen(utc("2026-12-11T21:00:00Z")), false, "the close");
  assert.equal(F.usMarketOpen(utc("2026-12-12T15:00:00Z")), false, "Saturday");
  assert.equal(F.usMarketOpen(utc("2026-12-13T15:00:00Z")), false, "Sunday");
  assert.equal(F.usMarketOpen(utc("2026-12-25T15:00:00Z")), false, "Christmas");
  assert.equal(F.usMarketOpen(utc("2026-11-27T17:59:00Z")), true, "the day after Thanksgiving, before 13:00");
  assert.equal(F.usMarketOpen(utc("2026-11-27T18:00:00Z")), false, "the early close");
  assert.equal(F.usMarketOpen(utc("2026-07-01T13:35:00Z")), true, "summer: 09:35 EDT");
  assert.equal(F.usMarketOpen(utc("2026-07-01T13:25:00Z")), false, "summer: 09:25 EDT");
  assert.equal(F.usMarketOpen(utc("2031-03-12T15:00:00Z")), false, "a year with no holiday table is closed, never guessed");
});
const NVDA_REF = 200; // $ per whole token
const px = (o) => F.priceVerdict({ usdg: 200_000_000n, tokens: 10n ** 18n, decimals: 18, refUsd: NVDA_REF, marketOpen: true, extendedHours: false, ...o });
test("price band: inside 2% passes; outside it refuses, on either side; the band is a constant", () => {
  assert.equal(F.PRICE_BAND_BPS, 200);
  assert.deepEqual(px({}), { ok: true, execUsd: 200, refUsd: 200, diffBps: 0, marketOpen: true });
  assert.equal(px({ usdg: 204_000_000n }).ok, true, "+2.00%");
  assert.equal(px({ usdg: 196_000_000n }).ok, true, "-2.00%");
  const hi = px({ usdg: 204_100_000n });
  assert.equal(hi.ok, false);
  assert.equal(hi.note, "The pool's price ($204.10) is more than 2% away from the market price ($200.00): STARKPad doesn't trade at it.");
  assert.equal(px({ usdg: 195_000_000n }).ok, false, "a pool priced too LOW is refused too");
  // the audit's case: a pool moved 30% while the market is flat
  assert.equal(px({ usdg: 260_000_000n }).ok, false);
  // amounts of any size and decimals
  assert.equal(F.priceVerdict({ usdg: 4_999_000_000n, tokens: 24_995n * 10n ** 15n, decimals: 18, refUsd: 200, marketOpen: true, extendedHours: false }).ok, true);
  assert.equal(F.priceVerdict({ usdg: 100_000_000n, tokens: 50_000_000n, decimals: 8, refUsd: 200, marketOpen: true, extendedHours: false }).diffBps, 0);
});
test("price band: no reference is a refusal (unknown is never fine); the closed market refuses unless extended hours are allowed", () => {
  for (const refUsd of [null, 0, NaN, -1]) assert.match(px({ refUsd }).note, /Checking the market price: retrying/);
  assert.match(px({ marketOpen: false }).note, /^The US stock market is closed: STARKPad fills stock orders in market hours only/);
  assert.equal(px({ marketOpen: false, extendedHours: true }).ok, true);
  assert.equal(px({ marketOpen: false, extendedHours: true, usdg: 209_000_000n }).ok, true, "the wider 5% band out of hours");
  assert.equal(px({ marketOpen: false, extendedHours: true, usdg: 211_000_000n }).ok, false);
  assert.equal(px({ marketOpen: false, extendedHours: true, refUsd: null }).ok, false);
  assert.equal(px({ usdg: 0n }).ok, false);
  assert.equal(px({ tokens: 0n }).ok, false);
});
test("price gate: the reference is the keyless stock feed times the token's on-chain multiplier; the feed is mocked", async () => {
  const OPEN = utc("2026-12-11T15:00:00Z"), SHUT = utc("2026-12-12T15:00:00Z");
  const feed = (o = {}) => ({ asked: [], now: () => o.now ?? OPEN, extendedHours: () => !!o.ext,
    async prices(t) { this.asked.push(t); if (o.feedErr) throw new Error("feed down"); return new Map(o.none ? [] : [["NVDA", o.px ?? 100]]); },
    multiplier: async () => (o.multErr ? null : o.mult ?? 2n * 10n ** 18n) });
  const ask = { ticker: "nvda", token: "0x00000000000000000000000000000000000000A1", decimals: 18, usdg: 200_000_000n, tokens: 10n ** 18n };
  let d = feed();
  assert.equal(await G.referenceUsd("NVDA", ask.token, d), 200, "100 a share x 2 shares a token");
  assert.equal((await G.priceGate(ask, d)).ok, true);
  assert.deepEqual(d.asked.at(-1), ["NVDA"]);
  assert.equal((await G.priceGate({ ...ask, usdg: 260_000_000n }, feed())).ok, false, "30% off the market");
  assert.match((await G.priceGate(ask, feed({ feedErr: true }))).note, /Checking the market price: retrying/);
  assert.match((await G.priceGate(ask, feed({ none: true }))).note, /Checking the market price: retrying/);
  assert.match((await G.priceGate(ask, feed({ multErr: true }))).note, /Checking the market price: retrying/);
  d = feed({ now: SHUT });
  assert.match((await G.priceGate(ask, d)).note, /market is closed/);
  assert.deepEqual(d.asked, [], "closed and not allowed: the feed isn't even asked");
  assert.equal((await G.priceGate(ask, feed({ now: SHUT, ext: true }))).ok, true, "the config flag allows extended hours");
  await withEnv({ STOCK_ROUTE_B_EXTENDED_HOURS: undefined }, () => assert.equal(G.extendedHours(), false));
  await withEnv({ STOCK_ROUTE_B_EXTENDED_HOURS: "1" }, () => assert.equal(G.extendedHours(), true));
  // 24/7 (owner 2026-12-15): closed and no live print: the last print, an 8% band and a $500 cap; fails closed
  const day = (o = {}) => ({ ...feed({ now: SHUT, none: true }), alwaysOpen: () => true, got: [],
    async lastPrints(t) { this.got.push(t); if (o.lastErr) throw new Error("feed down"); return new Map(o.noLast ? [] : [["NVDA", { px: 100, at: SHUT - (o.age ?? 20 * 3_600_000) }]]); } });
  d = day();
  assert.equal((await G.priceGate(ask, d)).ok, true, "200 against a last print of 100 x 2");
  assert.deepEqual(d.got, [["NVDA"]]);
  assert.equal((await G.priceGate({ ...ask, usdg: 215_000_000n }, day())).ok, true, "7.5% is inside the 8% band");
  assert.match((await G.priceGate({ ...ask, usdg: 217_000_000n }, day())).note, /more than 8% away/);
  assert.match((await G.priceGate({ ...ask, usdg: 600_000_000n, tokens: 3n * 10n ** 18n }, day())).note, /up to \$500 each/);
  assert.equal((await G.priceGate({ ...ask, usdg: 500_000_000n, tokens: 25n * 10n ** 17n }, day())).ok, true, "the cap itself passes");
  assert.match((await G.priceGate(ask, day({ noLast: true }))).note, /no recent market price for this stock while the US market is closed/);
  assert.match((await G.priceGate(ask, day({ lastErr: true }))).note, /no recent market price for this stock while the US market is closed/);
  assert.match((await G.priceGate(ask, day({ age: 101 * 3_600_000 }))).note, /no recent market price for this stock while the US market is closed/, "a print older than 100 h is no reference");
  assert.match((await G.priceGate(ask, { ...day(), alwaysOpen: () => false })).note, /market is closed/, "off = today's rule");
  const live = { ...day(), prices: async () => new Map([["NVDA", 100]]) };
  assert.equal((await G.priceGate({ ...ask, usdg: 600_000_000n, tokens: 3n * 10n ** 18n }, live)).ok, true, "a live print: no cap, the last print isn't asked");
  assert.deepEqual(live.got, []);
  assert.match((await G.priceGate({ ...ask, usdg: 600_000_000n, tokens: 3n * 10n ** 18n }, { ...day(), now: () => OPEN })).note, /Checking the market price: retrying/, "in market hours only a live print counts");
  await withEnv({ STOCK_ROUTE_B_ALWAYS_OPEN: undefined, STOCK_ROUTE_B_EXTENDED_HOURS: undefined }, () => assert.equal(G.tradingHours(), "regular"));
  await withEnv({ STOCK_ROUTE_B_ALWAYS_OPEN: "1" }, () => assert.equal(G.tradingHours(), "always"));
  // "like the tokenized asset" (owner 2026-12-15): the pool's own sampled median is the reference, the last print the breaker
  const m = 60_000, smp = (...px) => px.map((v, i) => ({ at: SHUT - (px.length - 1 - i) * 5 * m, px: v }));
  assert.equal(F.poolMedian(smp(200, 204, 202), SHUT), 202);
  assert.equal(F.poolMedian(smp(200, 204, 202, 900), SHUT), 203, "one pushed sample doesn't move the median far");
  assert.equal(F.poolMedian(smp(200, 204), SHUT), null, "under 3 samples");
  assert.equal(F.poolMedian(smp(200, 204, 202), SHUT + 13 * m), null, "the newest is over 12 minutes old");
  assert.equal(F.poolMedian([...smp(200, 204), { at: SHUT - 50 * m, px: 202 }], SHUT), null, "a sample outside 45 minutes doesn't count");
  assert.equal(F.poolMedian(smp(200, 0, NaN, 204), SHUT), null);
  assert.equal(F.poolMedian(null, SHUT), null);
  const big = { ...ask, usdg: 2_300_000_000n, tokens: 10n * 10n ** 18n }; // 230 a token: 15% over the last print of 200
  assert.equal((await G.priceGate({ ...big, poolRef: 228 }, day())).ok, true, "a weekend move the pool itself shows: fills, no $500 cap");
  assert.match((await G.priceGate({ ...big, poolRef: 220 }, day())).note, /more than 2\.5% away from the stock's on-chain price/);
  assert.match((await G.priceGate({ ...big, usdg: 2_450_000_000n, poolRef: 245 }, day())).note, /more than 20% from its last market price/);
  assert.match((await G.priceGate({ ...big, poolRef: 228 }, day({ noLast: true }))).note, /no recent market price for this stock while the US market is closed/, "no last print: no breaker: refused");
  assert.match((await G.priceGate({ ...big, poolRef: null }, day())).note, /up to \$500 each/, "no pool reference: the last-print rule");
  assert.match((await G.priceGate({ ...big, poolRef: 228 }, { ...day(), alwaysOpen: () => false })).note, /market is closed/);
  assert.equal((await G.priceGate({ ...ask, poolRef: 999 }, feed())).ok, true, "in market hours the pool reference is ignored");
  // audit round 2 M-2: the live feed is the fail-closed timed one (the feed's own print time), never realStockPrices
  assert.match(src("lib/server/starknet/stockRouteBGuard.ts"), /prices: async \(t\) => \{\n\s+const m = await freshStockQuotes\(t\);/, "the repo's keyless quote source, timed (one retry, 2026-12-14)");
  assert.doesNotMatch(src("lib/server/starknet/stockRouteBGuard.ts"), /realStockPrices/);
});

// ───────────────────────────── 4. the keeper process ─────────────────────────────

function keeperWorld(o = {}) {
  const w = { t: 0, leaseHolder: null, kill: null, killErr: false, loops: 0, loopFail: null, beats: [], halts: [], logs: [], live: new Set(), statsCalls: 0, ...o };
  const ac = new AbortController();
  const deps = (owner) => ({
    owner, passMs: 1_000,
    now: () => w.t,
    sleep: async (ms) => { w.t += ms; if (w.onSleep) w.onSleep(w, ac); await new Promise((r) => setImmediate(r)); },
    lease: {
      take: async () => { if (w.leaseErr) throw new Error("store down"); if (w.leaseHolder && w.leaseHolder !== owner) return false; w.leaseHolder = owner; return true; },
      drop: async () => { if (w.leaseHolder === owner) w.leaseHolder = null; },
    },
    killed: async () => { if (w.killErr) throw new Error("unread"); return w.kill; },
    loop: (signal) => new Promise((res, rej) => {
      const id = ++w.loops; w.live.add(id);
      if (w.loopFail) { w.live.delete(id); return rej(new Error(w.loopFail)); }
      signal.addEventListener("abort", () => { w.live.delete(id); res(); });
    }),
    stats: async () => { w.statsCalls++; return { pending: 2, ethWei: "5000000000000000", strkRaw: "30000000000000000000", lanes: { rhsn: null, snrh: null }, rhKeeper: "0xK", snRelayer: "0xR" }; },
    beat: async (b) => { w.beats.push(b); },
    setHalt: (r) => w.halts.push(r),
    log: (l) => w.logs.push(l),
  });
  return { w, ac, deps };
}
const afterPasses = (n, f) => (w, ac) => { if (w.beats.length >= n) f(w, ac); };
test("keeper: runs the order loop under the leader lease, writes a heartbeat every pass, and stops cleanly on a signal", async () => {
  const { w, ac, deps } = keeperWorld({ onSleep: afterPasses(5, (_, a) => a.abort()) });
  assert.equal(await WK.runKeeper(deps("A"), ac.signal), "stopped");
  assert.equal(w.loops, 1, "one loop, started once");
  assert.equal(w.live.size, 0, "the loop was stopped");
  assert.equal(w.leaseHolder, null, "the lease was released");
  assert.ok(w.beats.length >= 6);
  assert.deepEqual(w.beats.slice(0, 5).map((b) => b.pass), [1, 2, 3, 4, 5], "every pass");
  assert.deepEqual({ by: w.beats[0].by, pending: w.beats[0].pending, ethWei: w.beats[0].ethWei, strkRaw: w.beats[0].strkRaw, killed: w.beats[0].killed, rhKeeper: w.beats[0].rhKeeper },
    { by: "A", pending: 2, ethWei: "5000000000000000", strkRaw: "30000000000000000000", killed: null, rhKeeper: "0xK" });
  assert.equal(w.beats.at(-1).killed, "stopped", "the last heartbeat says it stopped");
  assert.equal(w.halts.at(-1), "the keeper is shutting down", "no send can start during shutdown");
  assert.deepEqual({ lease: WK.LEADER_LEASE, ttl: WK.LEADER_TTL_MS, pass: WK.KEEPER_PASS_MS }, { lease: "keeper:leader", ttl: 15_000, pass: 1_000 });
});
test("keeper: a second instance exits at once; it never runs a second loop", async () => {
  const { w, ac, deps } = keeperWorld({ leaseHolder: "A" });
  assert.equal(await WK.runKeeper(deps("B"), ac.signal), "not_leader");
  assert.equal(w.loops, 0);
  assert.equal(w.beats.length, 0);
  const down = keeperWorld({ leaseErr: true });
  assert.equal(await WK.runKeeper(down.deps("A"), down.ac.signal), "not_leader", "a store that can't say = not the leader");
});
test("keeper: the kill switch is read every pass; set = the loop stops and sends are halted; cleared = it starts again", async () => {
  const { w, ac, deps } = keeperWorld({ onSleep: (x, a) => {
    if (x.beats.length === 3) x.kill = "stopped by hand";
    if (x.beats.length === 6) x.kill = null;
    if (x.beats.length === 9) a.abort();
  } });
  await WK.runKeeper(deps("A"), ac.signal);
  assert.deepEqual(w.beats.slice(0, 9).map((b) => b.killed), [null, null, null, "stopped by hand", "stopped by hand", "stopped by hand", null, null, null]);
  assert.deepEqual(w.halts.slice(0, 9), [null, null, null, "stopped by hand", "stopped by hand", "stopped by hand", null, null, null], "the sender is told every pass");
  assert.equal(w.loops, 2, "stopped on the kill, started again after it");
  assert.ok(w.logs.some((l) => /kill switch on \(stopped by hand\): order loop stopped/.test(l)));
  // a kill switch that can't be read counts as set
  const u = keeperWorld({ killErr: true, onSleep: afterPasses(3, (_, a) => a.abort()) });
  await WK.runKeeper(u.deps("A"), u.ac.signal);
  assert.equal(u.w.loops, 0);
  assert.equal(u.w.beats[0].killed, "the kill switch couldn't be read");
});
test("keeper: the three kill switches are the env flag, the kill file and the store row", async () => {
  await withEnv({ STOCK_ROUTE_B_KEEPER_KILL: "1" }, async () => assert.equal(await WK.liveKilled(), "STOCK_ROUTE_B_KEEPER_KILL is set"));
  await withEnv({ STOCK_ROUTE_B_KEEPER_KILL: undefined, STOCK_ROUTE_B_KILL_FILE: new URL(import.meta.url).pathname }, async () => assert.equal(await WK.liveKilled(), "the kill file exists"));
  const s = src("lib/server/starknet/stockRouteBGuard.ts"); // round 2 M-7: one definition, shared by every sender
  assert.match(s, /const row = await readKill\(\);\n\s+if \(!row\.read\) throw new Error\("kill row unread"\);/);
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /export \{ liveKilled \};/);
});
test("keeper: a failing loop is restarted with a growing back-off; losing the lease stops the loop", async () => {
  assert.deepEqual([0, 1, 2, 3, 4, 7, 20].map(WK.backoffMs), [0, 1_000, 2_000, 4_000, 8_000, 60_000, 60_000]);
  const { w, ac, deps } = keeperWorld({ loopFail: "rpc down", onSleep: (x, a) => { if (x.t >= 20_000) a.abort(); } });
  await WK.runKeeper(deps("A"), ac.signal);
  assert.ok(w.loops >= 4 && w.loops <= 6, `restarts at 0, 1, 3, 7, 15 s, not every pass: ${w.loops}`);
  assert.ok(w.beats.some((b) => b.backoffMs > 0), "the heartbeat shows the back-off");
  assert.ok(w.logs.some((l) => /order loop failed \(rpc down\): next start in 1 s/.test(l)));
  const l = keeperWorld({ onSleep: (x, a) => { if (x.beats.length === 3) x.leaseHolder = "B"; if (x.beats.length === 6) a.abort(); } });
  await WK.runKeeper(l.deps("A"), l.ac.signal);
  assert.equal(l.w.loops, 1);
  assert.equal(l.w.live.size, 0, "stopped when another keeper took the lease");
  assert.equal(l.w.leaseHolder, "B", "it never drops a lease it doesn't hold");
  assert.ok(l.w.logs.some((x) => /lease lost: order loop stopped/.test(x)));
});
test("keeper and watchdog entries: refuse to run while the flag is off, never start by import, never print a secret", () => {
  assert.throws(() => WK.liveKeeperDeps(), /STOCK_ROUTE_B is off: the keeper does not run/);
  assert.throws(() => WK.liveWatchdogDeps(), /STOCK_ROUTE_B is off: the watchdog does not run/);
  const k = src("scripts/stock-route-b-keeper.mjs"), wd = src("scripts/stock-route-b-watchdog.mjs"), wk = src("lib/server/starknet/stockRouteBWorker.ts");
  for (const s of [k, wd]) assert.match(s, /for \(const sig of \["SIGTERM", "SIGINT"\]\) process\.on\(sig, \(\) => \{ deps\.log\(`\$\{sig\}: stopping`\); ac\.abort\(\); \}\);/);
  for (const s of [k, wd, wk]) assert.doesNotMatch(s, /console\.(log|error)\([^)]*(KEEPER_KEY|PAUSER_KEY|RELAYER_KEY|ALERT_URL|RH_RPC)\b[^)]*process\.env/, "no env value is logged");
  assert.match(wk, /const pauserKey = \(\) => \{ const k = \(process\.env\.STOCK_ROUTE_B_PAUSER_KEY \|\| ""\)\.trim\(\);/, "the pause key is read from the environment by name");
  assert.match(wk, /const k = pauserKey\(\);\n\s+if \(!k\) return null;/, "absent = no pause, only the alarm");
  // nothing in the app starts either process
  for (const f of ["app/api/starknet/stock-route-b/route.ts", "lib/server/starknet/stockRouteB.ts", "lib/server/starknet/stockRouteBGuard.ts"]) assert.doesNotMatch(src(f), /from "[^"]*stockRouteBWorker"|runKeeper\(|runWatchdog\(/, f);
});
test("web role: the web process never uses the keeper key and never steps an order", async () => {
  const sv = src("lib/server/starknet/stockRouteB.ts"), rl = src("lib/server/starknet/stockRouteBRelay.ts");
  // audit round 2 M-7: only the exact role "keeper" sends; unset, a typo or anything else is web
  assert.match(sv, /if \(routeBRole\(\) !== "keeper"\) return null; \/\/ audit M5/);
  assert.match(rl, /!== "keeper"\) return null; \/\/ audit M5 \+ round 2 M-7: only the keeper role sends/);
  assert.match(sv, /if \(routeBRole\(\) !== "keeper" && !io\) return loadRouteBOrder\(h\)/);
  await withEnv({ STOCK_ROUTE_B_ROLE: "web" }, () => assert.equal(G.routeBRole(), "web"));
  await withEnv({ STOCK_ROUTE_B_ROLE: "Keeper" }, () => assert.equal(G.routeBRole(), "keeper"));
  await withEnv({ STOCK_ROUTE_B_ROLE: "both" }, () => assert.equal(G.routeBRole(), "web"));
  await withEnv({ STOCK_ROUTE_B_ROLE: undefined }, () => assert.equal(G.routeBRole(), "web", "unset = web (round 2 M-7)"));
});

// ───────────────────────────── 5. the watchdog ─────────────────────────────

const E18 = 10n ** 18n;
const TICK = [{ ticker: "NVDA", token: "0x00000000000000000000000000000000000000A1", router: "0x00000000000000000000000000000000000000B1", sToken: "0x51", decimals: 18 },
  { ticker: "USDG", token: "0x00000000000000000000000000000000000000A2", router: "0x00000000000000000000000000000000000000B2", sToken: "0x52", decimals: 6 }];
const CONFIG = () => ({ routeOwner: "0xOwner", routePendingOwner: "0x0000000000000000000000000000000000000000", routeGuardian: "0xGuard", keepers: ["0xKeeper1"],
  venues: ["1:0xKyber:0xKyber:1:true"], guardOwner: "0xOwner", guardPendingOwner: "0x0000000000000000000000000000000000000000", guardGuardian: "0xGuard", guardPauser: "0xPauser" });
const NOW = 1_800_000_000_000;
function watchWorld(o = {}) {
  const w = { t: NOW, rhBlock: 9_000n, snBlock: 700, supply: { "0x51": 100n * E18, "0x52": 5_000_000_000n }, backing: { [TICK[0].token]: 100n * E18, [TICK[1].token]: 5_000_000_000n },
    released: {}, lanes: { rhsn: { lane: "rhsn", ok: true, signed: 4, of: 4, need: 3 }, snrh: { lane: "snrh", ok: true, signed: 3, of: 3, need: 2 } },
    beat: { at: NOW - 1_000, by: "A", pass: 9, passMs: 5, pending: 0, ethWei: "0", strkRaw: "0", rhKeeper: "0xK", snRelayer: "0xR", lanes: { rhsn: null, snrh: null }, killed: null, backoffMs: 0 },
    eth: 10n ** 16n, strk: 50n * E18, orders: [], rescues: [], snRescues: [], config: CONFIG(), paused: false, pauseKey: true, pauses: [], holds: [], notes: [], fail: new Set(), rhLag: 0, snLag: 0, ...o };
  const may = (name) => { if (w.fail.has(name)) throw new Error(`${name} unreadable`); };
  const io = {
    now: () => w.t,
    rhHead: async () => { may("rhHead"); return { block: w.rhBlock, timeS: Math.floor(w.t / 1000) - w.rhLag }; },
    snHead: async () => { may("snHead"); return { block: w.snBlock, timeS: Math.floor(w.t / 1000) - w.snLag }; },
    supply: async (s) => { may("supply"); return w.supply[s]; },
    backing: async (t) => { may("backing"); return w.backing[t]; },
    // round 2 M-3c: each release with its message id; only ids Starknet dispatched after the supply block count
    releases: async (r) => { may("released"); const v = w.released[r]; return v === undefined ? [] : Array.isArray(v) ? v : [{ amount: v, id: null }]; },
    dispatchedAfter: async (ids) => { may("dispatched"); return new Set(ids.filter((i) => (w.dispatched ?? new Set()).has(i))); },
    lane: async (l) => { may("lane"); return w.lanes[l]; },
    beat: async () => ({ v: w.beat, read: !w.fail.has("beat") }),
    gas: async () => ({ ethWei: w.eth, strkRaw: w.strk }),
    orders: async () => { may("orders"); return w.orders; },
    rescueRequests: async (from, to) => { may("rescues"); return w.rescues.filter((r) => r.block >= from && r.block <= to); },
    snRescues: async (from, to) => { may("snRescues"); return w.snRescues.filter((r) => r.block >= from && r.block <= to); },
    config: async () => { may("config"); return w.config; },
    paused: async () => w.paused,
    pause: async (until) => { if (!w.pauseKey) return null; if (w.pauseErr) throw new Error(w.pauseErr); w.pauses.push(until); w.paused = true; return "0xpausetx"; },
    setHold: async (r) => { w.holds.push(r); },
    notify: async (a) => { w.notes.push(a); },
  };
  let state = WD.emptyWatchState();
  // audit round 3 R3-4: a new baseline holds new orders until a person confirms it (--ack-baseline); the world does
  // that right after the pass that recorded it unless `noAck` (the test of the rule itself)
  const pass = async (dt = 60_000) => { if (w.beat && !w.beatFrozen) w.beat = { ...w.beat, at: w.t - 1_000 }; const r = await WD.watchPass(io, TICK, state); state = r.state; if (!w.noAck && state.baselineAcked === false) state = { ...state, baselineAcked: true }; w.t += dt; w.rhBlock += 240n; w.snBlock += 20; return r; };
  return { w, io, pass, get state() { return state; } };
}
const keys = (r) => r.alarms.map((a) => a.key);

test("watchdog: a healthy route raises nothing, pauses nothing, holds nothing (the first pass records the config baseline)", async () => {
  const x = watchWorld();
  const r1 = await x.pass();
  assert.deepEqual(keys(r1), ["config:baseline"]);
  // audit round 3 R3-4: the baseline is printed in full, pages, and holds new orders until a person confirms it
  assert.equal(r1.alarms[0].level, "page");
  assert.match(r1.alarms[0].text, /keepers 0xKeeper1, .*venues 1:0xKyber:0xKyber:1:true, .*--ack-baseline\. New orders are held until then\.$/);
  assert.match(r1.hold, /baseline is not confirmed yet: .*--ack-baseline\.$/);
  const r2 = await x.pass(); // the world confirmed it after pass 1
  assert.deepEqual({ alarms: keys(r2), paused: r2.paused, hold: r2.hold, unread: r2.unread }, { alarms: [], paused: false, hold: null, unread: [] });
  assert.deepEqual(x.w.pauses, []);
  assert.equal(x.w.holds.length, 2);
  assert.equal(x.w.holds[1], null);
  assert.equal(WD.WATCH_EVERY_MS, 60_000, "every minute");
});
test("watchdog backing: a real 1-token shortfall pauses on the second pass in a row, with the pause key", async () => {
  const x = watchWorld();
  await x.pass();
  x.w.backing[TICK[0].token] = 99n * E18; // one NVDA token missing against 100 S-NVDA
  const r1 = await x.pass();
  assert.deepEqual(keys(r1), ["backing:NVDA"]);
  assert.equal(r1.paused, false, "one pass alone never pauses");
  assert.deepEqual(x.w.pauses, []);
  const r2 = await x.pass();
  assert.equal(r2.paused, true);
  assert.equal(r2.pauseTx, "0xpausetx");
  assert.equal(x.w.pauses.length, 1);
  assert.equal(x.w.pauses[0], BigInt(Math.floor((x.w.t - 60_000) / 1000) + WD.PAUSE_FOR_S));
  assert.match(r2.hold, /^BACKING: S-NVDA supply on Starknet is 100 but only 99 NVDA is locked on the stock chain \(short by 1; pass 2 of 2\)\.$/);
  assert.ok(x.w.notes.some((a) => a.level === "page" && /^PAUSED the route's releases \(transaction 0xpausetx\)/.test(a.text)));
  const r3 = await x.pass();
  assert.equal(x.w.pauses.length, 1, "already paused: not sent again");
  assert.equal(r3.paused, true);
  // the hold is sticky: it stays after the numbers recover, until a person clears it
  x.w.backing[TICK[0].token] = 100n * E18;
  const r4 = await x.pass();
  assert.match(r4.hold, /^BACKING:/);
  assert.equal(WD.backingCheck({ supply: 100n * E18, backing: 99n * E18, released: 0n, decimals: 18 }).short, E18 - WD.dustOf(18));
});
test("watchdog backing: dust never trips it, and nothing a stranger can do for free causes a pause", async () => {
  // rounding dust under supply: not a shortfall
  assert.equal(WD.dustOf(18), 10n ** 15n);
  assert.equal(WD.backingCheck({ supply: 100n * E18, backing: 100n * E18 - 10n ** 15n, released: 0n, decimals: 18 }).short, 0n);
  assert.ok(WD.backingCheck({ supply: 100n * E18, backing: 100n * E18 - 10n ** 15n - 1n, released: 0n, decimals: 18 }).short > 0n, "one unit past dust is seen");
  const x = watchWorld();
  await x.pass();
  // a stranger sends dust, or a lot, straight to the collateral router: backing only goes UP
  x.w.backing[TICK[0].token] = 100n * E18 + 1n;
  x.w.backing[TICK[1].token] = 5_000_000_000n + 1_000_000_000_000n;
  // a stranger sends dust to a box, requests a rescue of their own order, and spams tiny sales (release events)
  x.w.rescues.push({ box: "0xBox", snUser: "0x77", action: 1, payTo: "0xPay", lsId: "0x0", seq: "5", block: x.w.rhBlock, tx: "0xr" });
  x.w.snRescues.push({ sender: "0x77", action: 1, payTo: "0xpay", lsId: "0x0", seq: "5", block: x.w.snBlock });
  x.w.released[TICK[0].router] = 3n;
  x.w.supply["0x51"] = 100n * E18 - 3n;
  for (let i = 0; i < 4; i++) {
    const r = await x.pass();
    assert.equal(r.paused, false);
    assert.equal(r.hold, null);
    assert.deepEqual(keys(r), []);
  }
  assert.deepEqual(x.w.pauses, []);
  // the watchdog's own tolerance for a release it can see (a burn the Starknet node doesn't show yet) is bounded by it
  assert.equal(WD.backingCheck({ supply: 100n * E18, backing: 95n * E18, released: 5n * E18, decimals: 18 }).short, 0n);
  assert.ok(WD.backingCheck({ supply: 100n * E18, backing: 94n * E18, released: 5n * E18, decimals: 18 }).short > 0n);
});
test("watchdog backing: a stale chain head or a failed read is unread, never a violation; three unread rounds hold new orders", async () => {
  const x = watchWorld();
  await x.pass();
  x.w.backing[TICK[0].token] = 0n; // would be a huge shortfall
  x.w.snLag = 600; // but the Starknet node is 10 minutes behind
  const r1 = await x.pass();
  assert.deepEqual(keys(r1).filter((k) => k.startsWith("backing")), [], "not judged on a stale head");
  assert.ok(r1.unread.includes("Starknet head (stale)"));
  x.w.snLag = 0; x.w.backing[TICK[0].token] = 100n * E18;
  x.w.fail.add("backing");
  const r2 = await x.pass(), r3 = await x.pass();
  assert.equal(r2.hold, null);
  assert.deepEqual(x.w.pauses, []);
  assert.ok(keys(r3).includes("watch:unread"), "three failed rounds in a row");
  assert.match(r3.hold, /couldn't complete its reads 3 rounds in a row/);
  x.w.fail.clear();
  const r4 = await x.pass();
  assert.equal(r4.hold, null, "this hold clears by itself");
  // an unread pass neither grows nor resets a shortfall streak
  const y = watchWorld();
  await y.pass();
  y.w.backing[TICK[0].token] = 90n * E18;
  await y.pass();
  y.w.fail.add("supply");
  assert.equal((await y.pass()).paused, false);
  y.w.fail.clear();
  assert.equal((await y.pass()).paused, true, "the second READ pass with the shortfall");
});
test("watchdog: with no pause key it only alarms (PAUSE BY HAND); a failed pause transaction says so", async () => {
  const x = watchWorld({ pauseKey: false });
  await x.pass();
  x.w.backing[TICK[0].token] = 50n * E18;
  await x.pass();
  const r = await x.pass();
  assert.equal(r.paused, false);
  assert.ok(keys(r).includes("pause:nokey"));
  assert.ok(x.w.notes.some((a) => /no pause key: PAUSE BY HAND/.test(a.text)));
  assert.match(r.hold, /^BACKING:/, "new orders are held all the same");
  const y = watchWorld({ pauseErr: "insufficient funds" });
  await y.pass();
  y.w.backing[TICK[0].token] = 50n * E18;
  await y.pass();
  assert.ok(keys(await y.pass()).includes("pause:failed"));
});
test("watchdog validators: a stale or unreadable lane alarms and never pauses", async () => {
  const x = watchWorld();
  await x.pass();
  x.w.lanes.rhsn = { lane: "rhsn", ok: false, signed: 2, of: 4, need: 3, reason: "stale" };
  const r = await x.pass();
  assert.deepEqual(keys(r), ["lane:rhsn:stale"]);
  assert.match(r.alarms[0].text, /^VALIDATORS: Held: only 2 of 4 to-Starknet validators/);
  assert.equal(r.alarms[0].level, "page");
  assert.equal(r.paused, false);
  assert.deepEqual(x.w.pauses, []);
});
test("watchdog keeper: a stale heartbeat, low ETH or low STRK alarms and holds new orders; the hold clears when it is back", async () => {
  const B0 = { at: NOW, by: "A", killed: null };
  assert.deepEqual(WD.keeperCheck({ beat: B0, read: true, now: NOW + 1_000, ethWei: 10n ** 16n, strkRaw: 50n * E18 }), []);
  const k = (o) => WD.keeperCheck({ beat: B0, read: true, now: NOW + 1_000, ethWei: 10n ** 16n, strkRaw: 50n * E18, ...o }).map((a) => a.key);
  assert.deepEqual(k({ now: NOW + 16_000 }), ["keeper:stale"]);
  assert.deepEqual(k({ beat: null }), ["keeper:none"]);
  assert.deepEqual(k({ read: false }), ["keeper:unread"]);
  assert.deepEqual(k({ ethWei: WD.MIN_KEEPER_ETH_WEI - 1n }), ["keeper:eth"]);
  assert.deepEqual(k({ ethWei: WD.MIN_KEEPER_ETH_WEI }), []);
  assert.deepEqual(k({ strkRaw: WD.MIN_RELAYER_STRK_RAW - 1n }), ["keeper:strk"]);
  assert.deepEqual(k({ ethWei: null, strkRaw: null }), ["keeper:eth:unread", "keeper:strk:unread"], "unread gas is said, not assumed fine");
  assert.deepEqual(k({ beat: { ...B0, killed: "stopped by hand" } }), ["keeper:killed"]);
  assert.deepEqual([WD.MIN_KEEPER_ETH_WEI, WD.MIN_RELAYER_STRK_RAW], [3_000_000_000_000_000n, 20n * E18]);
  const x = watchWorld();
  await x.pass();
  x.w.eth = 10n ** 15n;
  const r = await x.pass();
  assert.deepEqual(keys(r), ["keeper:eth"]);
  assert.match(r.hold, /The keeper has 0\.001 ETH on the stock chain, under the 0\.003 ETH floor\./);
  assert.equal(r.paused, false);
  x.w.eth = 10n ** 16n;
  x.w.beat = { ...x.w.beat, at: x.w.t - 1_000 };
  assert.equal((await x.pass()).hold, null);
  // owner 2026-12-14: the Starknet relayer is a backup (Hyperlane's own relayers deliver): its low STRK pages, never holds
  assert.equal(WD.KEEPER_HOLDS.has("keeper:strk"), false);
  assert.deepEqual([...WD.KEEPER_HOLDS].sort(), ["keeper:eth", "keeper:none", "keeper:stale"]);
});
test("watchdog orders: unfinished more than 10 minutes past the deadline alarms; finished or recent ones don't", () => {
  const nowS = 2_000_000;
  const o = (hash, deadlineS, extra = {}) => ({ hash, side: "buy", state: "funded", final: false, deadlineS, atBox: true, ...extra });
  assert.deepEqual(WD.stuckCheck([o("0x1", nowS - 599), o("0x2", nowS - 5_000, { final: true }), o("0x3", nowS + 100)], nowS), []);
  const a = WD.stuckCheck([o("0x1", nowS - 601), o("0x4", nowS - 1_300, { side: "sell", state: "released", atBox: false })], nowS);
  assert.equal(a.length, 1);
  assert.equal(a[0].key, "stuck:0x4");
  assert.match(a[0].text, /^2 order\(s\) are unfinished more than 10 minutes past the deadline \(1 with value still at the box\)\. Oldest: sell 0x4, state released, 22 min late\.$/);
});
test("watchdog rescues (EVM L-1): a request with no matching Starknet dispatch pages the guardian, once, and never pauses; a matched one is silent", async () => {
  const x = watchWorld();
  await x.pass();
  x.w.rescues.push({ box: "0xBoxA", snUser: "0x0077", action: 1, payTo: "0xAttacker", lsId: "0x00", seq: "9", block: x.w.rhBlock, tx: "0xforged" });
  const r = await x.pass();
  assert.equal(r.alarms.length, 1);
  assert.match(r.alarms[0].text, /^GUARDIAN: a rescue request on box 0xBoxA \(action 1, pays 0xAttacker, number 9, transaction 0xforged\) has no matching request from that Starknet account\./);
  assert.equal(r.paused, false);
  assert.equal(r.hold, null);
  assert.deepEqual(keys(await x.pass()), [], "alarmed once");
  // the user's own request: dispatched on Starknet first, then seen on Robinhood Chain
  x.w.snRescues.push({ sender: "0x99", action: 2, payTo: "0x0000000000000000000000000000000000000000", lsId: "0xabc", seq: "3", block: x.w.snBlock });
  x.w.rescues.push({ box: "0xBoxB", snUser: "0x0000099", action: 2, payTo: "0x0000000000000000000000000000000000000000", lsId: "0x0abc", seq: "3", block: x.w.rhBlock, tx: "0xreal" });
  assert.deepEqual(keys(await x.pass()), []);
  // a request that differs in any field is not the user's
  for (const diff of [{ action: 2 }, { payTo: "0xelse" }, { seq: "10" }, { snUser: "0x78" }, { lsId: "0x1" }]) {
    assert.notEqual(WD.rescueKey({ snUser: "0x77", action: 1, payTo: "0xPay", lsId: "0x0", seq: "9", ...diff }), WD.rescueKey({ sender: "0x77", action: 1, payTo: "0xpay", lsId: "0x00", seq: "9" }));
  }
  // while the Starknet scan is unread nothing is called a forgery
  const y = watchWorld();
  await y.pass();
  y.w.fail.add("snRescues");
  y.w.rescues.push({ box: "0xBoxA", snUser: "0x77", action: 1, payTo: "0xP", lsId: "0x0", seq: "9", block: y.w.rhBlock, tx: "0xt" });
  assert.deepEqual(keys(await y.pass()).filter((k) => k.startsWith("rescue")), []);
  y.w.fail.clear();
  assert.equal(keys(await y.pass()).filter((k) => k.startsWith("rescue")).length, 1, "judged once Starknet was read");
});
test("watchdog config (EVM L-2, round 2 M-3b): owner, pending owner, guardian, pauser, a new keeper or a new venue hold, kill the keeper and page (never pause); a narrowing change only alarms", async () => {
  const base = CONFIG();
  const d = (o) => WD.configDrift(base, { ...base, ...o });
  assert.deepEqual(d({}), { pause: [], hold: [], alarm: [] });
  assert.deepEqual(d({ routeOwner: "0xowner" }), { pause: [], hold: [], alarm: [] }, "case is not a change");
  assert.equal(d({ routeOwner: "0xEvil" }).pause.length, 1);
  assert.match(d({ routePendingOwner: "0xEvil" }).pause[0], /^route pending owner changed from 0x0+ to 0xEvil$/);
  assert.equal(d({ routeGuardian: "0xEvil" }).pause.length, 1);
  assert.equal(d({ guardOwner: "0xEvil" }).pause.length, 1);
  assert.equal(d({ guardPendingOwner: "0xEvil" }).pause.length, 1);
  assert.equal(d({ guardGuardian: "0xEvil" }).pause.length, 1);
  assert.equal(d({ guardPauser: "0xEvil" }).pause.length, 1);
  assert.deepEqual(d({ keepers: ["0xKeeper1", "0xEvil"] }), { pause: ["a keeper was added: 0xevil"], hold: [], alarm: [] });
  assert.deepEqual(d({ keepers: [] }), { pause: [], hold: [], alarm: ["a keeper was removed: 0xkeeper1"] });
  assert.deepEqual(d({ venues: [...base.venues, "3:0xX:0xX:2:true"] }), { pause: ["venue 3 was added (0xx:0xx:2)"], hold: [], alarm: [] });
  assert.deepEqual(d({ venues: ["1:0xKyber:0xKyber:1:false"] }), { pause: [], hold: [], alarm: ["venue 1 was disabled"] });
  assert.equal(d({ venues: ["1:0xOther:0xKyber:1:true"] }).pause.length, 1);
  assert.deepEqual(WD.configDrift({ ...base, routePendingOwner: "0xNew" }, base), { pause: [], hold: [], alarm: ["route pending owner changed from 0xNew to 0x0000000000000000000000000000000000000000"] }, "a cleared pending owner");
  const x = watchWorld();
  x.io.kill = async (why) => { (x.w.kills ??= []).push(why); };
  await x.pass();
  x.w.config = { ...CONFIG(), venues: [...CONFIG().venues, "3:0xX:0xX:2:true"], routePendingOwner: "0xEvil" };
  const r = await x.pass();
  assert.equal(r.paused, false, "round 2 M-3b: a config change never pauses (it can't stop a rogue keeper and it blocks rescues)");
  assert.equal(x.w.pauses.length, 0);
  // audit round 3 R3-4: the alarm names the rebase procedure (never a silent stop)
  assert.match(r.hold, /^CONFIG: .* This was not in the recorded baseline\. The keeper was switched off and new orders are held\. If it was the owner's own change, check it, then: .*--ack-drift and .*stock-route-b-keeper\.mjs --resume\.$/);
  assert.equal(x.w.kills.length, 1, "the keeper is switched off");
  assert.ok(r.alarms.some((a) => a.level === "page" && /^CONFIG:/.test(a.text)));
  const rAgain = await x.pass();
  assert.equal(rAgain.paused, false, "and never on a later pass either (no re-pause loop until --rebase)");
  const y = watchWorld();
  await y.pass();
  y.w.config = { ...CONFIG(), keepers: [] };
  const r2 = await y.pass();
  assert.deepEqual({ paused: r2.paused, hold: r2.hold, level: r2.alarms[0].level }, { paused: false, hold: null, level: "warn" });
});
test("watchdog: the same alarm is sent once per half hour; the notifier is a log line plus an optional https webhook", async () => {
  const x = watchWorld();
  await x.pass();
  x.w.eth = 0n;
  for (let i = 0; i < 5; i++) { x.w.beat = { ...x.w.beat, at: x.w.t - 1_000 }; await x.pass(); }
  assert.equal(x.w.notes.filter((a) => a.key === "keeper:eth").length, 1);
  x.w.t += WD.REALARM_MS;
  x.w.beat = { ...x.w.beat, at: x.w.t - 1_000 };
  await x.pass();
  assert.equal(x.w.notes.filter((a) => a.key === "keeper:eth").length, 2);
  const real = globalThis.fetch, log = console.log, seen = [], lines = [];
  globalThis.fetch = async (url, init) => { seen.push([String(url), JSON.parse(init.body)]); return new Response("ok"); };
  console.log = (...a) => lines.push(a.join(" "));
  try {
    await withEnv({ STOCK_ROUTE_B_ALERT_URL: undefined }, () => WK.liveNotify({ key: "k", level: "page", text: "something" }));
    assert.equal(seen.length, 0, "no webhook set: the log only");
    await withEnv({ STOCK_ROUTE_B_ALERT_URL: "https://hooks.test/abc?token=secret" }, () => WK.liveNotify({ key: "k", level: "page", text: "something" }));
    assert.deepEqual(seen, [["https://hooks.test/abc?token=secret", { text: "[STARKPad stocks] PAGE: something" }]]);
    await withEnv({ STOCK_ROUTE_B_ALERT_URL: "http://plain.test/x" }, () => WK.liveNotify({ key: "k", level: "warn", text: "t" }));
    assert.equal(seen.length, 1, "https only");
  } finally { globalThis.fetch = real; console.log = log; }
  assert.equal(lines.length, 3);
  assert.ok(lines.every((l) => !l.includes("hooks.test") && !l.includes("secret")), "the webhook address is never logged");
});
test("watchdog runner: one pass per minute, state saved, its own heartbeat written; the tickers are every stock plus USDG", async () => {
  const x = watchWorld();
  const ac = new AbortController();
  const saved = [], beats = [], logs = [];
  let sleeps = 0;
  await WK.runWatchdog({ io: x.io, tickers: TICK, load: async () => WD.emptyWatchState(), save: async (s) => { saved.push(s); }, beat: async (b) => { beats.push(b); if (beats.length === 3) ac.abort(); },
    sleep: async (ms) => { sleeps++; x.w.t += ms; x.w.beat = { ...x.w.beat, at: x.w.t }; }, log: (l) => logs.push(l) }, ac.signal);
  assert.equal(beats.length, 3);
  assert.equal(saved.length, 3);
  assert.ok(sleeps >= 118 && sleeps <= 122, `about 60 one-second waits between passes: ${sleeps}`);
  assert.equal(logs.at(-1), "watchdog stopped");
  // audit round 3 R3-4: nobody confirmed the baseline here, so new orders stay held (and nothing else is wrong)
  assert.deepEqual({ alarms: beats[1].alarms, paused: beats[1].paused }, { alarms: 0, paused: false });
  assert.match(beats[1].hold, /baseline is not confirmed yet/);
  const c = { usdg: { router: "0xR0", sToken: "0x50" }, stocks: { NVDA: { token: "0xT1", router: "0xR1", sToken: "0x51", decimals: 18 }, AAPL: { token: "0xT2", router: "0xR2", sToken: "0x52", decimals: 18 } } };
  assert.deepEqual(WK.watchTickers(c).map((t) => t.ticker), ["USDG", "NVDA", "AAPL"]);
  // a hold a person set is never cleared by the watchdog
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /else if \(cur\.v\?\.by === "watchdog"\) await setHold\(null, "watchdog"\);/);
});
test("watchdog: the contract entry points it depends on exist in the current Solidity source", () => {
  const sol = (f) => src(`../contracts/src/stockroute/${f}`);
  const route = sol("RhStockRoute.sol"), guard = sol("SStockGuardIsm.sol");
  for (const re of [/address public owner;/, /address public pendingOwner;/, /address public guardian;/, /function keepers\(\) external view returns \(address\[\] memory\)/, /function venue\(uint8 id\) external view returns \(Venue memory\)/,
    /function backing\(address token\) external view returns \(uint256\)/, /event RescueRequested\(address indexed box, bytes32 indexed snUser, uint8 kind, uint8 action, address payTo, bytes32 lsId,/]) assert.match(route, re);
  for (const re of [/address public owner;/, /address public pendingOwner;/, /address public guardian;/, /address public pauser;/, /function paused\(\) external view returns \(bool\)/, /uint64 public immutable MAX_PAUSE;/,
    /function pause\(uint64 until\) external \{\n\s+if \(msg\.sender != guardian && msg\.sender != pauser && msg\.sender != owner\) revert Unauthorized\(\);/,
    /event Consumed\(address indexed router, uint256 amount, uint256 left\);/, /event ConsumedSale\(address indexed router, uint256 amount, uint256 left\);/]) assert.match(guard, re);
});

// ───────────────────────────── audit 2026-12-11: the watchdog's own silence, and the route count ─────────────────────────────

test("dead-man: a watchdog heartbeat older than 3 minutes pages; a fresh one is silent; no row pages; an unreadable store only warns", () => {
  const now = 1_800_000_000_000;
  assert.equal(G.WATCH_SILENT_MS, 180_000);
  assert.equal(G.watchdogSilent({ v: { at: now - 60_000 }, read: true }, now), null);
  assert.equal(G.watchdogSilent({ v: { at: now - 180_000 }, read: true }, now), null, "exactly 3 minutes is not yet silent");
  const old = G.watchdogSilent({ v: { at: now - 180_001 }, read: true }, now);
  assert.deepEqual({ key: old.key, level: old.level }, { key: "watchdog:silent", level: "page" });
  assert.match(old.text, /^The watchdog's last heartbeat is 180 s old \(over 180 s\): it has stopped\. Nothing is checking backing, rescues or the config\.$/);
  assert.deepEqual({ key: G.watchdogSilent({ v: null, read: true }, now).key, level: G.watchdogSilent({ v: null, read: true }, now).level }, { key: "watchdog:none", level: "page" });
  assert.equal(G.watchdogSilent({ v: { at: NaN }, read: true }, now).key, "watchdog:none");
  assert.deepEqual({ key: G.watchdogSilent({ v: null, read: false }, now).key, level: G.watchdogSilent({ v: null, read: false }, now).level }, { key: "watchdog:unread", level: "warn" });
  for (const t of [old.text, G.watchdogSilent({ v: null, read: true }, now).text]) assert.doesNotMatch(t, /UniPad|Launchy/);
  // the row it reads is the one the watchdog writes after every pass
  assert.equal(G.WATCH_BEAT_KEY, "snb:watch:beat");
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /kvSave\(WATCH_BEAT_KEY, b, 3_600\)/);
  assert.match(src("lib/server/starknet/stockRouteBGuard.ts"), /export const readWatchBeat = \(\) => kvRead<WatchBeat \| null>\(WATCH_BEAT_KEY, null\);/);
});

test("dead-man: the alarm is sent once per half hour per kind, again when it changes, and the memory clears when the watchdog is back", async () => {
  const w = { t: 1_800_000_000_000, beat: { v: { at: 1_800_000_000_000 }, read: true }, notes: [] };
  const d = { beat: async () => { if (w.beatErr) throw new Error("store down"); return w.beat; }, now: () => w.t, notify: async (who, a) => { w.notes.push([who, a.key]); } };
  const seen = new Map();
  assert.equal(await G.deadManCheck("keeper", seen, d), null);
  assert.deepEqual(w.notes, []);
  w.t += 181_000;
  assert.equal((await G.deadManCheck("keeper", seen, d)).key, "watchdog:silent");
  w.t += 60_000;
  await G.deadManCheck("keeper", seen, d);
  assert.deepEqual(w.notes, [["keeper", "watchdog:silent"]], "not repeated every pass");
  w.t += G.WATCH_SILENT_REALARM_MS;
  await G.deadManCheck("keeper", seen, d);
  assert.equal(w.notes.length, 2, "again after half an hour of silence");
  // the watchdog comes back, then stops again: a new alarm at once
  w.beat = { v: { at: w.t }, read: true };
  assert.equal(await G.deadManCheck("keeper", seen, d), null);
  assert.equal(seen.size, 0);
  w.t += 200_000;
  await G.deadManCheck("keeper", seen, d);
  assert.equal(w.notes.length, 3);
  // a store that throws is "unread": a warning, never a crash
  w.beatErr = true;
  assert.equal((await G.deadManCheck("web", seen, d)).key, "watchdog:unread");
  assert.deepEqual(w.notes.at(-1), ["web", "watchdog:unread"]);
  // a notifier that throws never breaks the caller
  const boom = { ...d, notify: async () => { throw new Error("webhook down"); } };
  assert.equal((await G.deadManCheck("web", new Map(), boom)).key, "watchdog:unread");
});

test("dead-man: the keeper checks the watchdog on its first pass and every 30 passes after; a failing check never stops the loop", async () => {
  assert.equal(WK.WATCHDOG_CHECK_PASSES, 30);
  const asks = [];
  const { w, ac, deps } = keeperWorld({ onSleep: afterPasses(62, (_, a) => a.abort()) });
  const d = { ...deps("A"), watchdog: async () => { asks.push(w.beats.length); if (asks.length === 2) throw new Error("store down"); } };
  assert.equal(await WK.runKeeper(d, ac.signal), "stopped");
  assert.deepEqual(asks.slice(0, 3), [1, 31, 61], "after the heartbeat of passes 1, 31 and 61");
  assert.ok(w.beats.length >= 62, "the loop went on after the failed check");
  // the live keeper is wired to the real check, as "keeper"
  const wk = src("lib/server/starknet/stockRouteBWorker.ts");
  assert.match(wk, /watchdog: \(\) => deadManCheck\("keeper", silenceSeen\),/);
  assert.match(wk, /if \(d\.watchdog && pass % WATCHDOG_CHECK_PASSES === 1\) await d\.watchdog\(\)\.catch\(\(\) => \{\}\);/);
});

test("dead-man: the web process runs its own check once a minute (one timer, unref'd), started by the safety view, and reports the silence", async () => {
  G.stopWebDeadMan();
  const w = { t: 1_800_000_000_000, notes: [] };
  const d = { beat: async () => ({ v: { at: w.t - 200_000 }, read: true }), now: () => w.t, notify: async (who, a) => { w.notes.push([who, a.key]); } };
  assert.equal(G.startWebDeadMan(d), true);
  assert.equal(G.startWebDeadMan(d), false, "one timer per process");
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(w.notes, [["web", "watchdog:silent"]], "checked at once, as the web process");
  G.stopWebDeadMan();
  assert.equal(G.WEB_DEADMAN_EVERY_MS, 60_000);
  const g = src("lib/server/starknet/stockRouteBGuard.ts");
  assert.match(g, /webDeadMan = setInterval\(\(\) => \{ void deadManCheck\("web", webSeen, d\); \}, WEB_DEADMAN_EVERY_MS\);\n  \(webDeadMan as \{ unref\?: \(\) => void \}\)\.unref\?\.\(\);/);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /if \(routeBRole\(\) !== "keeper"\) startWebDeadMan\(\);/);
  assert.match(sv, /watchdogBeatAt: wbeat\.v\?\.at \?\? null, watchdogSilent: !!watchdogSilent\(wbeat, now\),/);
  // the alert never prints the webhook URL
  assert.doesNotMatch(g.slice(g.indexOf("export async function notifySilence"), g.indexOf("export const liveDeadManDeps")), /console\.log\([^)]*url/);
});

test("watchdog config: routeCount() is read with keepers() and pendingOwner; a changed route count alarms (never pauses); an old baseline adopts the first read", async () => {
  const route = src("../contracts/src/stockroute/RhStockRoute.sol");
  assert.match(route, /uint256 public routeCount;/);
  const base = { ...CONFIG(), routeCount: 3 };
  const d = (o) => WD.configDrift(base, { ...base, ...o });
  assert.deepEqual(d({}), { pause: [], hold: [], alarm: [] });
  const r = d({ routeCount: 4 });
  assert.deepEqual(r.pause, []);
  assert.match(r.alarm[0], /^the route count changed from 3 to 4 /);
  assert.deepEqual(WD.configDrift(CONFIG(), { ...CONFIG(), routeCount: 4 }), { pause: [], hold: [], alarm: [] }, "a baseline from before the count existed is not a drift");
  // the pass: an old baseline takes the first count it reads, then a new route alarms
  const x = watchWorld();
  await x.pass();
  x.w.config = { ...x.w.config, routeCount: 2 };
  const p1 = await x.pass();
  assert.ok(!keys(p1).some((k) => k.startsWith("config")), `adopted silently: ${keys(p1)}`);
  assert.equal(x.state.baseline.routeCount, 2);
  x.w.config = { ...x.w.config, routeCount: 3 };
  const p2 = await x.pass();
  assert.ok(p2.alarms.some((a) => /route count changed from 2 to 3/.test(a.text)), JSON.stringify(p2.alarms));
  assert.equal(x.w.pauses.length, 0);
  const wk = src("lib/server/starknet/stockRouteBWorker.ts");
  assert.match(wk, /read<string\[\]>\(c\.route, "keepers"\), read<bigint>\(c\.route, "routeCount"\),/);
  assert.match(wk, /read<string>\(c\.route, "pendingOwner"\)/);
  assert.match(wk, /routeCount: Number\(routeCount\)/);
});

// ───────────────────────────── audit round 2 (2026-12-11): the watchdog (M-3) and the price feed (M-2) ─────────────

test("audit round 2 M-3a (a.mjs): a Robinhood node 40 s behind plus a buy before each pass never pauses; supply and backing are read at pinned blocks", async () => {
  const x = watchWorld();
  const asked = [];
  // the chains: supply at a Starknet block, backing at a Robinhood block (a buy locks first, then mints)
  x.io.supplyAt = async (s, b) => { asked.push(["supply", s, b]); return x.w.supply[s]; };
  x.io.backingAt = async (t, b) => { asked.push(["backing", t, b]); return x.w.backingAt?.(t, b) ?? x.w.backing[t]; };
  x.io.snBlockTime = async (b) => x.w.snTimeOf?.(b) ?? Math.floor(x.w.t / 1000) - 40;
  await x.pass();
  // the auditor's case: the Robinhood node lags 40 s; a buy of 5 locked on Robinhood (not seen by the lagging node)
  // and minted on Starknet (seen), before each of two passes
  x.w.rhLag = 40;
  for (let i = 0; i < 3; i++) {
    x.w.supply["0x51"] += 5n * E18; // minted (Starknet latest)
    x.w.backingAt = (t, b) => (t === TICK[0].token ? x.w.backing[t] : x.w.backing[t]); // the lagging node: not yet
    x.w.snTimeOf = () => Math.floor(x.w.t / 1000); // even stepping back, no Starknet block is old enough
    const r = await x.pass();
    assert.equal(r.paused, false);
    assert.deepEqual(keys(r).filter((k) => k.startsWith("backing")), [], "never judged against an older Robinhood block");
    assert.ok(r.unread.includes("stock chain behind Starknet"));
    x.w.backing[TICK[0].token] += 5n * E18; // the buy's lock, now visible
  }
  assert.deepEqual(x.w.pauses, []);
  // with a Starknet block at or before the Robinhood one, the pass reads both at those blocks
  asked.length = 0;
  x.w.snTimeOf = () => Math.floor(x.w.t / 1000) - 60;
  const r = await x.pass();
  assert.deepEqual(r.unread, []);
  const sReads = asked.filter((a) => a[0] === "supply"), bReads = asked.filter((a) => a[0] === "backing");
  assert.ok(sReads.length && sReads.every((a) => a[2] < x.w.snBlock), "supply at a pinned earlier Starknet block");
  assert.ok(bReads.length && bReads.every((a) => typeof a[2] === "bigint"), "backing at the pinned Robinhood block");
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /supplyAt: async \(sToken, block\) => u256\(await snCall\(sToken, "total_supply", \[\], \{ block_number: block \}\)\)/);
  assert.match(src("lib/server/starknet/stockRouteBWorker.ts"), /backingAt: \(token, blockNumber\) => pc\.readContract\(\{ address: c\.route, abi: watchAbi, functionName: "backing", args: \[token\], blockNumber \}\)/);
});

test("audit round 2 M-3c: a forged release no Starknet burn dispatched is never allowed for; a real one in flight across the two reads is", async () => {
  // supply 100, backing 98.6 after a forged 1.4 release: the old 600 s allowance read short 0
  const x = watchWorld();
  await x.pass();
  x.w.backing[TICK[0].token] = 986n * E18 / 10n;
  x.w.released[TICK[0].router] = [{ amount: 14n * E18 / 10n, id: "0xf0" }];
  const r1 = await x.pass(), r2 = await x.pass();
  assert.deepEqual(keys(r1), ["backing:NVDA"], "seen on the first pass");
  assert.equal(r2.paused, true, "and paused on the second");
  // a real sale: burned on Starknet after the supply block and released before the backing block
  const y = watchWorld();
  await y.pass();
  y.w.backing[TICK[0].token] = 986n * E18 / 10n;
  y.w.released[TICK[0].router] = [{ amount: 14n * E18 / 10n, id: "0xa1" }];
  y.w.dispatched = new Set(["0xa1"]);
  for (let i = 0; i < 3; i++) assert.deepEqual(keys(await y.pass()), []);
  assert.deepEqual(y.w.pauses, []);
});

test("audit round 2 M-3b: a guardian unpause acknowledges the gap: no re-pause for the same gap; a larger or new one, or after our pause ran out, pauses again; PAUSED only after the receipt", async () => {
  const x = watchWorld();
  x.io.txReceipt = async () => x.w.rc ?? "success";
  await x.pass();
  x.w.backing[TICK[0].token] = 99n * E18;
  await x.pass();
  assert.equal((await x.pass()).paused, true);
  assert.equal(x.w.pauses.length, 1);
  // the guardian checks and unpauses
  x.w.paused = false;
  for (let i = 0; i < 4; i++) { const r = await x.pass(); assert.equal(r.paused, false); }
  assert.equal(x.w.pauses.length, 1, "the same gap: not paused again over the guardian");
  // the gap grows: a new violation
  x.w.backing[TICK[0].token] = 97n * E18;
  assert.equal((await x.pass()).paused, true);
  assert.equal(x.w.pauses.length, 2);
  // a pause transaction that reverts is not reported as PAUSED
  const y = watchWorld();
  y.io.txReceipt = async () => "reverted";
  await y.pass();
  y.w.backing[TICK[0].token] = 50n * E18;
  await y.pass();
  const r = await y.pass();
  assert.equal(r.paused, false);
  assert.ok(keys(r).includes("pause:failed"));
  assert.ok(!y.w.notes.some((a) => /^PAUSED/.test(a.text)));
});

test("audit round 2 M-3d: an unmatched rescue (by message id) is vetoed with the pause key 30 minutes before it may run; a matched one never", async () => {
  const x = watchWorld();
  x.io.veto = async (box) => { (x.w.vetoes ??= []).push(box); return "0xveto"; };
  x.io.txReceipt = async () => "success";
  await x.pass();
  const nowS = Math.floor(x.w.t / 1000);
  x.w.rescues.push({ box: "0xBoxA", snUser: "0x77", action: 3, payTo: "0xAttacker", lsId: "0x0", seq: "9", block: x.w.rhBlock, tx: "0xforged", id: "0xbad", notBefore: nowS + 2 * 3600 });
  // the same fields as a real Starknet request, but another message id (another box / receiver / amount): no match
  x.w.snRescues.push({ sender: "0x77", action: 3, payTo: "0xattacker", lsId: "0x0", seq: "9", id: "0x900d", block: x.w.snBlock });
  assert.equal(keys(await x.pass()).filter((k) => k.startsWith("rescue")).length, 1, "paged at once");
  assert.equal(x.w.vetoes, undefined, "not vetoed yet: the guardian has time");
  x.w.t = (nowS + 2 * 3600 - WD.VETO_BEFORE_S + 5) * 1000;
  const r = await x.pass();
  assert.deepEqual(x.w.vetoes, ["0xBoxA"]);
  assert.ok(keys(r).some((k) => k.startsWith("vetoed:")));
  await x.pass();
  assert.equal(x.w.vetoes.length, 1, "vetoed once");
  assert.equal(WD.rescueKey({ snUser: "0x1", action: 1, payTo: "0xa", lsId: "0x0", seq: "1", id: "0x00abc" }), WD.rescueKey({ sender: "0x2", action: 2, payTo: "0xb", lsId: "0x1", seq: "2", id: "0xabc" }), "the message id decides when both sides have one");
});

test("audit round 2 M-3e/f: limits, fee, lanes, buckets and a queued loosen are watched; all 256 venue ids; chunked rescue scan; no start on an unreadable state row; every order read", async () => {
  const base = { ...CONFIG(), params: { maxLsDeposit: "1000000000", feeBps: "50", "lane 0": "true", "NVDA bucket": "100:3600", "NVDA reserve share": "8000", "NVDA queued loosen": "0" } };
  assert.deepEqual(WD.configDrift(base, base), { pause: [], hold: [], alarm: [] });
  // audit round 3 R3-4: a fee change only alarms (orders fill at most at their signed fee); other owner tunables hold
  // new orders but never switch the keeper off
  assert.deepEqual(WD.configDrift(base, { ...base, params: { ...base.params, feeBps: "100" } }), { pause: [], hold: [], alarm: ["feeBps changed from 50 to 100"] });
  assert.deepEqual(WD.configDrift(base, { ...base, params: { ...base.params, "NVDA queued loosen": "1000:3600:1800000000" } }).hold.length, 1);
  assert.deepEqual(WD.configDrift(CONFIG(), base), { pause: [], hold: [], alarm: [] }, "an old baseline without params adopts the first read");
  assert.equal(WD.VENUE_IDS, 256);
  const wk = src("lib/server/starknet/stockRouteBWorker.ts");
  assert.match(wk, /for \(let id = 0; id < VENUE_IDS; id \+= 32\)/);
  assert.match(wk, /for \(let a = from; a <= to; a \+= RESCUE_LOG_CHUNK\)/, "the rescue scan is chunked");
  assert.match(wk, /if \(!r\.read\) throw new Error\("the watchdog's state row couldn't be read: not starting/);
  assert.doesNotMatch(wk, /pendingRouteBOrders\(\)\)\.slice\(0, 500\)/, "every pending order, not the newest 500");
});

test("audit round 2 M-2: the price reference fails closed: the feed's own print time, a max age, and a dead feed is unknown", async () => {
  const Q = await import("../lib/server/stockQuotes.ts");
  assert.equal(Q.cnbcTime("2026-12-10"), null, "a date alone (what CNBC sends after the close) is not a time");
  assert.equal(Q.cnbcTime("2026-12-10T21:37:40.010-0500"), Date.parse("2026-12-10T21:37:40.010-05:00"));
  const t = Date.parse("2026-12-11T15:00:00Z");
  const q = { symbol: "NVDA", last: "100.5", last_time: "2026-12-10", ExtendedMktQuote: { last: "101", last_time: "2026-12-11T09:59:00.000-0500" } };
  assert.deepEqual(Q.cnbcPrint(q), { px: 101, at: Date.parse("2026-12-11T14:59:00Z") }, "the newest print with a real time");
  assert.equal(Q.printFresh(Q.cnbcPrint(q), t), true);
  assert.equal(Q.printFresh(Q.cnbcPrint(q), t + Q.STOCK_PRICE_MAX_AGE_MS + 60_001), false, "older than the max age: unknown");
  assert.equal(Q.printFresh({ px: 1, at: t + 120_000 }, t), false, "from the future: unknown");
  // the fetch: a working feed, then a dead one (never a re-stamped old price)
  Q.resetFreshStockQuotes();
  const ok = async () => ({ ok: true, json: async () => ({ FormattedQuoteResult: { FormattedQuote: [{ symbol: "NVDA", last: "100", last_time: "2026-12-11T09:59:30.000-0500" }] } }) });
  assert.equal((await Q.freshStockQuotes(["NVDA"], t, ok)).get("NVDA")?.px, 100);
  const dead = async () => { throw new Error("down"); };
  assert.equal((await Q.freshStockQuotes(["NVDA"], t + 5_000, dead)).get("NVDA")?.px, 100, "inside the 10 s fetch cache");
  assert.equal((await Q.freshStockQuotes(["NVDA"], t + 11_000, dead)).has("NVDA"), false, "the feed died: unknown, not the last price");
  // the gate: a timed quote that went stale at the gate's own clock is refused
  const feed = { now: () => t + Q.STOCK_PRICE_MAX_AGE_MS + 5_000, extendedHours: () => false, prices: async () => new Map([["NVDA", { px: 100, at: t - 30_000 }]]), multiplier: async () => 10n ** 18n };
  const ask = { ticker: "NVDA", token: "0x00000000000000000000000000000000000000A1", decimals: 18, usdg: 100_000_000n, tokens: 10n ** 18n };
  assert.match((await G.priceGate(ask, feed)).note, /Checking the market price: retrying/);
  assert.equal((await G.priceGate(ask, { ...feed, now: () => t })).ok, true);
});

test("audit round 2 M-4: a dispatching send reads the lane past the cache and needs our previous message signed: one message, not ten, goes into a dead lane; a burst at the head can't hold it shut", async () => {
  // validators stop at index 99; our first message lands at index 100
  const { w, reader } = lanes();
  assert.equal((await reader.read("rhsn")).ok, true);
  w.count = 101;
  const v = await reader.read("rhsn", { fresh: true, atLeast: 100 });
  assert.deepEqual({ ok: v.ok, required: v.required }, { ok: false, required: 100 }, "our message 100 is unsigned: the second send is held");
  assert.equal((await reader.read("rhsn", { fresh: true, atLeast: 101 })).ok, false, "our message not in the tree yet: held");
  // the cache: a plain read inside 3 s answers the cached verdict; a fresh one reads again
  w.upTo = [100, 100, 100, 100];
  assert.equal((await reader.read("rhsn", { fresh: true, atLeast: 100 })).ok, true, "signed now: the next send may go");
  // three unrelated dispatches at the head, once there is history: the age rule decides, not the head
  const x = lanes();
  await x.reader.read("rhsn");
  x.w.t += F.FRESH_SIGN_GRACE_MS + 1_000;
  x.w.count = 103;
  assert.equal((await x.reader.read("rhsn", { fresh: true })).ok, true, "index 99 is the newest one older than the grace: signed");
});

test("ROUND2_WEB_FOLLOWUPS: the watchdog raises an info alarm when the guard's reserve is open (no keeper announcement for 7 days)", () => {
  const w = readFileSync(new URL("../lib/server/starknet/stockRouteBWatch.ts", import.meta.url), "utf8");
  assert.match(w, /if \(io\.reserveOpen && beat\.v && \(await io\.reserveOpen\(\)\.catch\(\(\) => false\)\)\) alarms\.push\(\{ key: "reserve:open", level: "info",/);
  const k = readFileSync(new URL("../lib/server/starknet/stockRouteBWorker.ts", import.meta.url), "utf8");
  assert.match(k, /reserveOpen/);
});

// ───────────────────────────── audit round 3 (docs/audit/STOCKS_AUDIT_ROUND3.md) ─────────────────────────────

/** A world where an honest rescue (dispatched on Starknet long ago, or before the watchdog first ran) reaches Robinhood. */
async function honestRescueWorld(byId) {
  const x = watchWorld();
  x.io.veto = async (box) => { (x.w.vetoes ??= []).push(box); return "0xveto"; };
  x.io.txReceipt = async () => "success";
  if (byId !== undefined) x.io.snDispatched = async (ev) => { (x.w.byId ??= []).push(ev.id); if (byId instanceof Error) throw byId; return byId; };
  await x.pass();
  const nowS = Math.floor(x.w.t / 1000);
  // no Starknet match in the scan cache (dispatched before the first run, or more than a day before the self-relay)
  x.w.rescues.push({ box: "0xBoxH", snUser: "0x88", action: 3, payTo: "0xUser", lsId: "0x0", seq: "4", block: x.w.rhBlock, tx: "0xhonest", id: "0x600d", notBefore: nowS + 12 * 3600 });
  const r1 = await x.pass();
  x.w.t = (nowS + 12 * 3600 - WD.VETO_BEFORE_S + 5) * 1000;
  const r2 = await x.pass();
  return { x, r1, r2 };
}
test("audit round 3 R3-4: an honest rescue with no scan match is looked up on Starknet by its message id: found = never vetoed; unreadable = paged, never vetoed; definitely never dispatched = vetoed", async () => {
  const found = await honestRescueWorld(true);
  assert.equal(found.x.w.vetoes, undefined, "found by id: not vetoed");
  assert.deepEqual(keys(found.r1).filter((k) => k.startsWith("rescue")), [], "and nobody is paged about it");
  assert.deepEqual(found.x.w.byId, ["0x600d"]);
  const unknown = await honestRescueWorld(null);
  assert.equal(unknown.x.w.vetoes, undefined, "unknown: no automatic veto");
  assert.match(unknown.r1.alarms.find((a) => a.key.startsWith("rescue:")).text, /will NOT be vetoed automatically\. Check it by hand\.$/);
  assert.ok(unknown.r2.alarms.some((a) => a.key.startsWith("veto:unknown:") && a.level === "page" && /NOT vetoed automatically/.test(a.text)));
  const thrown = await honestRescueWorld(new Error("rpc"));
  assert.equal(thrown.x.w.vetoes, undefined, "a failed lookup is unknown, never a veto");
  const forged = await honestRescueWorld(false);
  assert.deepEqual(forged.x.w.vetoes, ["0xBoxH"], "a definite never-dispatched is vetoed");
  assert.ok(keys(forged.r2).some((k) => k.startsWith("vetoed:")));
});
test("audit round 3 R3-4: Starknet rescue dispatches are kept RESCUE_DELAY_EVM + 7 days; a first run scans back that far; the scan is chunked with a cursor", async () => {
  assert.equal(WD.SN_RESCUE_KEEP_S, 12 * 3600 + 7 * 86_400);
  // a first run: the head is far past the back-scan, so it reads chunk after chunk from SN_RESCUE_KEEP_S ago
  const x = watchWorld({ snBlock: 2_000_000 });
  const ranges = [];
  const inner = x.io.snRescues;
  x.io.snRescues = async (from, to) => { ranges.push([from, to]); return inner(from, to); };
  x.io.snBlockTime = async (b) => Math.floor(x.w.t / 1000) - (x.w.snBlock - b) * 2; // 2 s per block
  // an honest dispatch 6 days ago (inside the back-scan), self-relayed now
  const back = Math.ceil(WD.SN_RESCUE_KEEP_S / 2);
  x.w.snRescues.push({ sender: "0x88", action: 3, payTo: "0xUser", lsId: "0x0", seq: "4", id: "0x600d", block: x.w.snBlock - Math.ceil(6 * 86_400 / 2) });
  await x.pass();
  assert.deepEqual(ranges[0], [2_000_000 - back, 2_000_000 - back + WD.SN_SCAN_BLOCKS - 1], "starts SN_RESCUE_KEEP_S back, one chunk per pass");
  assert.equal(x.state.snBlock, ranges[0][1], "the cursor");
  for (let i = 0; i < 80 && x.state.snBlock < x.w.snBlock - 20; i++) await x.pass();
  assert.ok(x.state.snRescues["id:600d"] !== undefined, "the old dispatch was found by the back-scan");
  // a failing read halves the chunk, a good one grows it back
  const y = watchWorld({ snBlock: 2_000_000 });
  y.io.snBlockTime = x.io.snBlockTime;
  await y.pass();
  y.w.fail.add("snRescues");
  await y.pass();
  assert.equal(y.state.snChunk, WD.SN_SCAN_BLOCKS / 2);
  y.w.fail.clear();
  await y.pass();
  assert.equal(y.state.snChunk, WD.SN_SCAN_BLOCKS);
});
test("audit round 3 R3-4: every lane id is watched; an owner tunable holds new orders without switching the keeper off; the alarms name the rebase commands", async () => {
  const wk = src("lib/server/starknet/stockRouteBWorker.ts");
  assert.doesNotMatch(wk, /for \(let l = 0; l < 4; l\+\+\)/, "not only lanes 0 to 3");
  assert.match(wk, /for \(let id = 0; id < 256; id \+= 32\) \{\n\s+const ls = await Promise\.all/);
  assert.match(wk, /"function buyImplOf\(uint8 lane\) view returns \(address\)", "function sellImplOf\(uint8 lane\) view returns \(address\)"/);
  const base = { ...CONFIG(), params: { feeBps: "50", "lane 0": "true:0xb:0xs", "NVDA bucket": "100:3600" } };
  assert.deepEqual(WD.configDrift(base, { ...base, params: { ...base.params, "lane 7": "true:0xb7:0xs7" } }).hold, ["lane 7 changed from - to true:0xb7:0xs7"]);
  const x = watchWorld({ config: base });
  x.io.kill = async (why) => { (x.w.kills ??= []).push(why); };
  await x.pass();
  x.w.config = { ...base, params: { ...base.params, "NVDA bucket": "500:3600" } };
  const r = await x.pass();
  assert.equal(x.w.kills, undefined, "the keeper keeps serving open orders");
  assert.match(r.hold, /^CONFIG: NVDA bucket changed from 100:3600 to 500:3600\. New orders are held \(open orders keep moving\)\. If it was the owner's own change: .*--ack-drift\.$/);
  assert.equal((await x.pass()).hold, r.hold, "sticky until --ack-drift");
  // a fee change only alarms
  const y = watchWorld({ config: base });
  y.io.kill = async (why) => { (y.w.kills ??= []).push(why); };
  await y.pass();
  y.w.config = { ...base, params: { ...base.params, feeBps: "80" } };
  const r2 = await y.pass();
  assert.deepEqual({ hold: r2.hold, kills: y.w.kills }, { hold: null, kills: undefined });
  assert.ok(r2.alarms.some((a) => a.level === "warn" && /^CONFIG: feeBps changed from 50 to 80\. .*--ack-drift\.$/.test(a.text)));
  // the commands exist
  const wd = src("scripts/stock-route-b-watchdog.mjs");
  for (const a of ["--ack-baseline", "--ack-drift"]) assert.match(wd, new RegExp(`if \\(arg === "${a}"\\)`), a);
  // an unconfirmed baseline keeps new orders held, pass after pass, until a person confirms it
  const z = watchWorld({ noAck: true });
  await z.pass();
  assert.match((await z.pass()).hold, /baseline is not confirmed yet/);
});
test("round 3 heartbeat: a failed 6-day heartbeat pages (alert URL) and is retried every minute; an unreadable lastExpect pages too; --status shows lastExpect and reserveOpen", async () => {
  const S = await import("../lib/server/starknet/stockRouteB.ts");
  const now = 1_800_000_000;
  const w = { last: BigInt(now - 6 * 86_400 - 60), sends: 0, fail: "the keeper's kill switch is on", notes: [], t: now };
  const d = { nowS: () => w.t, lastExpect: async () => { if (w.unread) throw new Error("rpc down"); return w.last; }, send: async () => { w.sends++; if (w.fail) throw new Error(w.fail); w.last = BigInt(w.t); }, notify: async (a) => { w.notes.push(a); } };
  const st = {};
  assert.equal(await S.heartbeatStep(d, st), "failed");
  assert.equal(st.failing, true);
  assert.equal(w.notes.length, 1);
  assert.equal(w.notes[0].level, "page");
  assert.match(w.notes[0].text, /^The keeper's heartbeat announcement failed \(the keeper's kill switch is on\)\. Last announcement 144 h ago; the sale reserve opens to every release in 24 h\. Retrying every 60 s\.$/);
  w.t += 60;
  assert.equal(await S.heartbeatStep(d, st), "failed");
  assert.equal(w.sends, 2, "retried");
  assert.equal(w.notes.length, 1, "paged again only after HEARTBEAT_REALARM_MS");
  w.t += S.HEARTBEAT_REALARM_MS / 1000;
  await S.heartbeatStep(d, st);
  assert.equal(w.notes.length, 2);
  w.fail = null;
  assert.equal(await S.heartbeatStep(d, st), "sent");
  assert.equal(st.failing, false);
  assert.equal(await S.heartbeatStep(d, st), "ok", "not due after a send");
  w.unread = true;
  assert.equal(await S.heartbeatStep(d, st), "unread");
  assert.match(w.notes.at(-1).text, /couldn't read the guard's lastExpect \(rpc down\)/);
  assert.deepEqual([S.HEARTBEAT_EVERY_MS, S.HEARTBEAT_RETRY_MS], [600_000, 60_000]);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.doesNotMatch(sv, /functionName: "expectRelease", args: \[heartbeatOrder\(c, nowS\)\] \}\)\.catch\(\(\) => \{\}\)/, "no silent heartbeat");
  assert.match(sv, /notify: \(a\) => notifySilence\("keeper", a\)/, "pages through STOCK_ROUTE_B_ALERT_URL");
  assert.match(sv, /Date\.now\(\) - beatAt >= \(beat\.failing \? HEARTBEAT_RETRY_MS : HEARTBEAT_EVERY_MS\)/);
  const k = src("scripts/stock-route-b-keeper.mjs");
  assert.match(k, /routeBGuardStatus\(\)/);
  assert.match(sv, /return \{ lastExpect: .*reserveOpen: open, heartbeatDue: .*expectFloor:/);
});

test("watchdog loop: a confirmed baseline written while it runs is adopted; an unconfirmed or missing row never loosens it", () => {
  const base = { routeOwner: "0xA", venues: [], params: { feeBps: "50" } };
  const mem = { ...WD.emptyWatchState(), baseline: base, baselineAcked: false };
  // 2026-12-14 live: --ack-baseline wrote the row, the running loop saved its own copy over it every pass
  assert.equal(WK.adoptOperatorAck(mem, { ...mem, baselineAcked: true }).baselineAcked, true);
  // --ack-drift: a newer confirmed baseline replaces the one in memory
  const drift = { ...base, params: { feeBps: "60" } };
  assert.deepEqual(WK.adoptOperatorAck(mem, { ...mem, baseline: drift, baselineAcked: true }).baseline, drift);
  // never loosened: unread row, unconfirmed row, a row with no baseline
  for (const stored of [null, { ...mem, baselineAcked: false }, { ...mem, baseline: null, baselineAcked: true }]) assert.equal(WK.adoptOperatorAck(mem, stored), mem);
  // an already-confirmed identical baseline is left as is
  const ok = { ...mem, baselineAcked: true };
  assert.equal(WK.adoptOperatorAck(ok, { ...ok }), ok);
});

test("a validator store read is retried only when the read itself failed, and still fails closed", async () => {
  const G = await import("../lib/server/starknet/stockRouteBGuard.ts");
  const F = await import("../lib/starknet/stockRouteBSafety.ts");
  const run = async (answers, step = 0) => {
    let t = 0, calls = 0; const sleeps = [];
    const v = await G.readCheckpoint("u", {
      now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; },
      get: async (_u, ms) => { const a = answers[Math.min(calls++, answers.length - 1)]; t += Math.min(step, ms); assert.ok(ms > 0 && ms <= G.CHECKPOINT_BUDGET_MS); if (a === "throw") throw new Error("ENOTFOUND"); return { status: a.status, json: async () => a.body }; },
    });
    return { v, calls, sleeps, t };
  };
  // 1. a failed read is tried again, a short backoff apart, and a later answer counts
  const ok = await run(["throw", { status: 503 }, { status: 200, body: { x: 1 } }]);
  assert.deepEqual([ok.v, ok.calls, ok.sleeps], [{ x: 1 }, 3, [150, 300]]);
  // 2. "not signed" is an answer: never asked twice, never turned into a pass
  for (const status of [404, 403]) { const no = await run([{ status }, { status: 200, body: { x: 1 } }]); assert.deepEqual([no.v, no.calls], [null, 1]); }
  // 3. after the tries it is null (unsigned), exactly as a single failed read was
  const dead = await run(["throw"]);
  assert.deepEqual([dead.v, dead.calls], [null, G.CHECKPOINT_TRIES]);
  // ... and never past the one read's 3 s: a slow store uses the budget up
  const slow = await run(["throw"], 2_000);
  assert.equal(slow.calls, 2);
  assert.ok(slow.t - slow.sleeps[slow.sleeps.length - 1] <= G.CHECKPOINT_BUDGET_MS, "the last read ends inside the 3 s the one read had");
  assert.equal(G.CHECKPOINT_BUDGET_MS, 3_000);
  // 4. the rule is untouched
  assert.equal(F.FRESH_SIGN_GRACE_MS, 90_000);
  const src = (await import("node:fs")).readFileSync(new URL("../lib/server/starknet/stockRouteBGuard.ts", import.meta.url), "utf8");
  assert.match(src, /for \(const lane of \(side === "buy" \? \["rhsn"\] : \["snrh", "rhsn"\]\) as LaneId\[\]\)/);
  assert.match(src, /return laneUnread\(lane, vals\.length, now\); \/\/ fail closed/);
});

test("watchdog 2026-12-18: a hung read times out as unread, the pass budget cuts the rest, and writes are never cut short", async () => {
  const Wt = await import("../lib/server/starknet/stockRouteBWatch.ts");
  const hang = () => new Promise(() => {});
  const calls = [];
  const io = { now: () => 0, rhHead: hang, snHead: async () => ({ block: 1, timeS: 0 }), supply: async () => 1n, backing: async () => 1n,
    releases: async () => [], dispatchedAfter: async () => new Set(), lane: async () => ({ ok: true }), beat: async () => ({ v: null, read: true }),
    gas: async () => ({ ethWei: 1n, strkRaw: 1n }), orders: async () => [], rescueRequests: async () => [], snRescues: async () => [],
    config: hang, paused: hang, pause: async () => { calls.push("pause"); return "0x1"; }, setHold: async () => { calls.push("hold"); }, notify: async () => {} };
  let t = 0;
  const b = Wt.boundedWatchIo(io, 0, () => t, 20, 1_000);
  await assert.rejects(b.rhHead(), /rhHead: no answer in 20 ms/);
  assert.deepEqual(await b.snHead(), { block: 1, timeS: 0 }, "a fast read is untouched");
  assert.equal(b.paused, io.paused, "paused() is not wrapped (a timeout would read as not paused)");
  for (const k of ["pause", "setHold", "notify", "now"]) assert.equal(b[k], io[k], k);
  t = 1_001;
  await assert.rejects(b.config(), /the pass budget is spent/, "after the budget: unread at once, no wait");
  assert.equal(Wt.WATCH_READ_TIMEOUT_MS, 20_000);
  assert.equal(Wt.WATCH_PASS_BUDGET_MS, 120_000);
  const G2 = await import("../lib/server/starknet/stockRouteBGuard.ts");
  assert.ok(Wt.WATCH_PASS_BUDGET_MS + Wt.WATCH_READ_TIMEOUT_MS <= G2.WATCH_SILENT_MS - 30_000, "a pass ends at least 30 s before the page line");
  assert.equal(G2.WATCH_SILENT_MS, 180_000, "the page line is unchanged");
  // the run loop uses it; the validator rule and the unread -> hold rule are unchanged
  const wk = readFileSync(new URL("../lib/server/starknet/stockRouteBWorker.ts", import.meta.url), "utf8");
  assert.match(wk, /const r = await watchPass\(boundedWatchIo\(d\.io, Date\.now\(\)\), d\.tickers, state\);/);
});

test("2026-12-19 Saturday: a closing print dated only is a last print (stamped early), a missing one is a plain refusal, and the watchdog pages on refused quotes", async () => {
  const Q = await import("../lib/server/stockQuotes.ts");
  // the live reference rule is unchanged (audit round 2 M-2)
  assert.equal(Q.cnbcTime("2026-12-18"), null);
  assert.equal(Q.cnbcPrint({ symbol: "AAPL", last: "337.76", last_time: "2026-12-18" }), null);
  // the last-print path: 04:00 UTC of that day, never later than any print of that day
  assert.equal(Q.cnbcLastTime("2026-12-18"), Date.parse("2026-12-18T04:00:00Z"));
  assert.equal(Q.cnbcLastTime("2026-12-18T19:59:58.000-0500"), Date.parse("2026-12-19T00:59:58Z"), "a real time is kept");
  assert.equal(Q.cnbcLastTime("18/12/2026"), null);
  assert.equal(Q.cnbcLastTime(""), null);
  const sat = { symbol: "AAPL", last: "337.76", last_time: "2026-12-18", ExtendedMktQuote: { last: "338.63", last_time: "2026-12-18" } };
  assert.deepEqual(Q.cnbcLastPrint(sat), { px: 338.63, at: Date.parse("2026-12-18T04:00:00Z") }, "both dated only: the after-hours print");
  const satNoon = Date.parse("2026-12-19T17:50:00Z");
  assert.equal(Q.lastPrintUsable(Q.cnbcLastPrint(sat), satNoon), true, "Saturday: 38 h old, inside 100 h");
  assert.equal(Q.lastPrintUsable(Q.cnbcLastPrint(sat), Date.parse("2026-12-22T08:01:00Z")), false, "the 100 h limit still applies, counted from the early stamp");
  // the fetch path uses it (the fresh path does not)
  const src2 = readFileSync(new URL("../lib/server/stockQuotes.ts", import.meta.url), "utf8");
  assert.match(src2, /lastPrints\.set\(s, \{ fetched: now, q: cnbcLastPrint\(q\) \}\)/);
  assert.match(src2, /timed\.set\(s, \{ fetched: now, q: cnbcPrint\(q\) \}\)/);
  // the gate: no usable last price out of hours is said plainly, and it is not a "retrying" note the page loops on
  assert.equal(G.NO_OFF_HOURS_PRICE.includes("retrying"), false);
  assert.doesNotMatch(G.NO_OFF_HOURS_PRICE, /retrying|slow down|try again shortly|try again in a few seconds|busy right now|price moved/i);
  // referenceReady mirrors the gate: null when closed by design, true with a last print in 24/7, false with none
  const SHUT = Date.parse("2026-12-19T17:50:00Z"), tok = "0x00000000000000000000000000000000000000A1";
  const base = { now: () => SHUT, extendedHours: () => false, prices: async () => new Map(), multiplier: async () => 10n ** 18n };
  assert.equal(await G.referenceReady("NVDA", tok, base), null);
  const day = (last) => ({ ...base, alwaysOpen: () => true, lastPrints: async () => new Map(last ? [["NVDA", last]] : []) });
  assert.equal(await G.referenceReady("NVDA", tok, day({ px: 100, at: SHUT - 3_600_000 })), true);
  assert.equal(await G.referenceReady("NVDA", tok, day(null)), false);
  // the watchdog: three passes with no price page once; a working price clears the streak; it never holds orders
  const world = watchWorld();
  let ready = false;
  world.io.priceReady = async (t) => (t === "NVDA" ? ready : null);
  for (let i = 0; i < 3; i++) await world.pass();
  const page = world.w.notes.find((a) => a.key === "quotes:noprice");
  assert.ok(page, "paged after 3 passes");
  assert.equal(page.level, "page");
  assert.match(page.text, /Stock quotes are being refused: no market price for NVDA/);
  assert.equal(world.w.holds.filter((h) => h && /quote|price/i.test(h)).length, 0, "no hold for it");
  ready = true;
  await world.pass();
  assert.equal(world.state.noPrice?.NVDA, undefined);
  // a probe that throws counts as nothing
  world.io.priceReady = async () => { throw new Error("down"); };
  await world.pass();
  assert.equal(world.state.readFails, 0);
  assert.equal(WD.NO_PRICE_PASSES, 3);
  // the quote warms the gate's inputs beside the route reads
  const sv = readFileSync(new URL("../lib/server/starknet/stockRouteB.ts", import.meta.url), "utf8");
  assert.match(sv, /void referenceReady\(s\.ticker, s\.token\)\.catch\(\(\) => false\); void offHoursPoolRef\(s\.ticker\)/);
});
