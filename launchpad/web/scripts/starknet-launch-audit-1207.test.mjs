// STARKPad launch backend audit (AUDIT-2026-12-07-launch-backend.md), one regression per fix, offline:
//   H1 the self-heal reads the fee locker's Launched events (behavior: scripts/starknet-empty-store.test.mjs, 24 of 24);
//   H2 a marketing wallet never rides a predicted fee-locker id; the follow-up call takes the id from the receipt;
//   M1 since the fee locker's first launch, older lockers (and v1) are not listed, read back or new;
//   M2 the supply-share rule is the one the launch was planned under (recorded by the plan), NED's fee-off launch listed;
//   M3 the curve index scans only new blocks, persists its scan, and a public ?tx= read no longer forces a rescan;
//   L1 two-decimal allocation shares (0.29%, 1.13%...) pass; L2 curve names are refused, never stripped;
//   L3 the plan says how many of the creator's wallets rode the launch tx; L4 new logo links only via the logo proxy.
// Real mainnet receipts come from scripts/fixtures/starknet-chain-launches-rpc.json (recorded 2026-12-07).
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

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/starknet-chain-launches-rpc.json", import.meta.url), "utf8"));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "sn-audit1207-"));
const FEE = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5"; // public: v2.json platformRecipient
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "", STARKNET_RPC_URL: "", STARKPAD_FEE_RECIPIENT: FEE });
delete process.env.VERCEL;
process.chdir(TMP);

const rpc = new Map(Object.entries(FIX));
let rpcHook = null;
const counts = new Map();
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
globalThis.fetch = async (url, init) => {
  if (init?.body && /^\s*\{/.test(String(init.body))) {
    const j = JSON.parse(init.body);
    counts.set(j.method, (counts.get(j.method) ?? 0) + 1);
    if (rpcHook) { const r = rpcHook(j); if (r !== undefined) return r instanceof Response ? r : json({ jsonrpc: "2.0", id: j.id, ...r }); }
    const key = `${j.method} ${JSON.stringify(j.params)}`;
    if (rpc.has(key)) return json({ jsonrpc: "2.0", id: j.id, result: rpc.get(key) });
    if (j.method === "starknet_getTransactionReceipt") return json({ jsonrpc: "2.0", id: j.id, error: { code: 29, message: "Transaction hash not found" } });
    return json({ jsonrpc: "2.0", id: j.id, error: { code: 40, message: "Contract error" } });
  }
  if (/avnu\.fi\/swap\/v3\/quotes/.test(String(url))) return json([{ buyAmount: "0x16b48" }]); // STRK = $0.093
  return new Response("not here", { status: 404 });
};

const { V2, V5, V6 } = await import("../lib/starknet/v2.ts");
const { CURVE } = await import("../lib/starknet/curvePad.ts");
const L = await import("../lib/server/starknet/launch.ts");
const LS = await import("../lib/server/starknet/launches.ts");
const CV = await import("../lib/server/starknet/curve.ts");
const KV = await import("../lib/server/kv.ts");
const { hash } = (await import("node:module")).createRequire(import.meta.url)("starknet");
const sel = (n) => hash.getSelectorFromName(n);
const same = (a, b) => BigInt(a) === BigInt(b);
const addr = (d) => "0x00" + d.repeat(62);
const receipt = (h) => FIX[`starknet_getTransactionReceipt {"transaction_hash":"${h}"}`];
const sender = (h) => FIX[`starknet_getTransactionByHash {"transaction_hash":"${h}"}`].sender_address;
const evs = (rc) => rc.events.map((e) => ({ from: e.from_address, keys: e.keys, data: e.data }));
const NED_TX = "0x33055d8dc72ec297b44e9835d2685a6468299c3ae372b802685633b98e75c37";
const NED = "0x06ec805068ff2254805bdde46e1e7d1f431e27d3d4e3e090de41a2bcefab7fbc";
const STONKS_TX = "0x2b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0";
/** A fee-locker launch with the 0.5% share (BOAR, id 11), found in the fixture by its Launched id. */
const BOAR_TX = Object.entries(FIX).find(([k, v]) => k.startsWith("starknet_getTransactionReceipt") && v.events?.some((e) => same(e.from_address, V6.locker) && same(e.keys[0], sel("Launched")) && same(e.keys[1], 11)))[0].match(/"(0x[0-9a-f]+)"/)[1];
const verify = (h, meta = {}, rd) => LS.verifyLaunchEvents(evs(receipt(h)), { creator: sender(h), txHash: h, block: receipt(h).block_number, ...meta }, rd);

test("H1: the chain scan asks every locker for Registered OR Launched, under a new scan key", () => {
  const l = fs.readFileSync(new URL("../lib/server/starknet/launches.ts", import.meta.url), "utf8");
  assert.match(l, /const LAUNCH_KEYS = \[\["0x" \+ REGISTERED\.toString\(16\), "0x" \+ BigInt\(FEE_LOCKER_LAUNCHED\)\.toString\(16\)\]\];/);
  assert.equal((l.match(/keys: LAUNCH_KEYS/g) ?? []).length, 1, "one scanner, used by the fallback and the sync");
  assert.equal((l.match(/lockerLaunchTxs\(/g) ?? []).length, 3, "defined once, used by chainLaunches and syncChainLaunches");
  assert.match(l, /const SCAN_KEY = "starknet:launches:chainscan:v2";/);
});

// ── H2 ──────────────────────────────────────────────────────────────────────────────────────
const classes = new Map([[BigInt(V2.locker), V2.lockerClass], [BigInt(V5.locker), V5.lockerClass], [BigInt(V6.locker), V6.lockerClass]]);
const planChain = (j) => {
  if (j.method === "starknet_getClassHashAt") { const c = classes.get(BigInt(j.params.contract_address)); return c ? { result: c } : { error: { code: 20, message: "Contract not found" } }; }
  if (j.method === "starknet_getClass") return { result: {} };
  if (j.method === "starknet_getNonce") return { error: { code: 20, message: "Contract not found" } }; // a new account: no dry run
  if (j.method === "starknet_call") {
    const s = BigInt(j.params.request.entry_point_selector);
    if (s === BigInt(sel("platform"))) return { result: [FEE, "0x64", "0x258"] };
    if (s === BigInt(sel("launch_count"))) return { result: ["0x15"] };
    if (s === BigInt(sel("get_next_token_id"))) return { result: ["0x1"] };
  }
  return undefined;
};
const form = { creator: addr("7"), name: "Audit Coin", symbol: "AUD", supply: 1_000_000_000, poolPct: 80, quote: "USDC", startMcapUsd: 5_000, expectV2: true };

test("H2: a fee-locker plan with a marketing wallet is refused unless the wallet is set after landing; no set_creator in the launch", async () => {
  rpcHook = planChain;
  try {
    await assert.rejects(L.planLaunch({ ...form, feeWallet: addr("8") }), (e) => e.status === 400 && /second transaction after the launch lands/.test(e.message));
    const p = await L.planLaunch({ ...form, feeWallet: addr("8"), feeWalletAfter: true });
    assert.ok(p.onchainFee, "a fee-locker launch");
    assert.equal(p.calls.filter((c) => c.entry_point === "set_creator").length, 0, "never a predicted launch id in the launch transaction");
    assert.equal(p.feeWalletFollowUp.feeWallet, addr("8"));
    assert.ok(same(p.feeWalletFollowUp.locker, V6.locker));
    // without a marketing wallet nothing changes
    const q = await L.planLaunch(form);
    assert.equal(q.feeWalletFollowUp, null);
    assert.equal(q.calls.filter((c) => c.entry_point === "set_creator").length, 0);
  } finally { rpcHook = null; }
});

test("H2: the follow-up set_creator takes the launch id from the landed receipt, for the creator only", async () => {
  const creator = addr("7"), token = addr("9");
  const launched = { from_address: V6.locker, keys: [sel("Launched"), "0x16", token], data: [creator, "0x0"] };
  const rcs = {
    "0xa1": { finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED", events: [launched] },
    "0xa2": { finality_status: "ACCEPTED_ON_L2", execution_status: "SUCCEEDED", events: [] },
    "0xa3": { finality_status: "PRE_CONFIRMED", execution_status: "SUCCEEDED", events: [launched] },
  };
  rpcHook = (j) => {
    if (j.method === "starknet_getTransactionReceipt") { const r = rcs[j.params.transaction_hash]; return r ? { result: r } : { error: { code: 29, message: "Transaction hash not found" } }; }
    if (j.method === "starknet_getTransactionByHash") return { result: { sender_address: j.params.transaction_hash === "0xa4" ? addr("6") : creator } };
    if (j.method === "starknet_simulateTransactions") return { error: { code: 41, message: "no sim here" } };
    return undefined;
  };
  try {
    const r = await L.feeWalletCall({ txHash: "0xa1", feeWallet: addr("8") });
    assert.equal(r.launchId, "22");
    assert.equal(r.calls.length, 1);
    assert.equal(r.calls[0].entry_point, "set_creator");
    assert.ok(same(r.calls[0].contract_address, V6.locker));
    assert.deepEqual(r.calls[0].calldata.map((x) => BigInt(x)), [22n, BigInt(addr("8"))]);
    await assert.rejects(L.feeWalletCall({ txHash: "0xa2", feeWallet: addr("8") }), (e) => e.status === 400 && /no launch/.test(e.message));
    assert.deepEqual(await L.feeWalletCall({ txHash: "0xa3", feeWallet: addr("8") }), { pending: true });
    assert.deepEqual(await L.feeWalletCall({ txHash: "0xa9", feeWallet: addr("8") }), { pending: true });
    rcs["0xa4"] = rcs["0xa1"];
    await assert.rejects(L.feeWalletCall({ txHash: "0xa4", feeWallet: addr("8") }), (e) => e.status === 403);
    await assert.rejects(L.feeWalletCall({ txHash: "0xa1", feeWallet: "nope" }), (e) => e.status === 400);
  } finally { rpcHook = null; }
});

// ── M1 ──────────────────────────────────────────────────────────────────────────────────────
test("M1: an older-locker launch lists only from before the fee locker's first launch (read back or new)", async () => {
  const l = await verify(STONKS_TX, { legacy: true });
  assert.equal(l.symbol, "STONKS");
  assert.ok(receipt(STONKS_TX).block_number < LS.FEE_LOCKER_FIRST_BLOCK);
  for (const legacy of [true, false]) {
    await assert.rejects(verify(STONKS_TX, { legacy, block: LS.FEE_LOCKER_FIRST_BLOCK }), (e) => e.status === 400 && /older locker/.test(e.message), `legacy ${legacy}`);
    await assert.rejects(verify(STONKS_TX, { legacy, block: 0 }), (e) => e.status === 400 && /older locker/.test(e.message), "a dry run is now");
  }
  // a fee-locker launch after that block passes
  assert.equal((await verify(BOAR_TX, { legacy: true })).feeLocker, true);
});

test("M1: the planner never builds an older-locker launch while the fee locker is configured", () => {
  const src = fs.readFileSync(new URL("../lib/server/starknet/launch.ts", import.meta.url), "utf8");
  assert.match(src, /if \(V6 && !useV6\) throw bad\("couldn't confirm STARKPad's fee locker on Starknet - try again in a minute", 503\);/);
});

// ── M2 ──────────────────────────────────────────────────────────────────────────────────────
test("M2: NED (launched while the fee was off) lists on the read-back, recorded as fee-off; a new registration needs its plan's rule", async () => {
  const back = await verify(NED_TX, { legacy: true });
  assert.ok(same(back.token, NED));
  assert.deepEqual(back.feeRule, { shareBps: 0, to: "", source: "fee-off" });
  // a new registration under today's env (fee on), no rule recorded: the 0.5% share is required
  await assert.rejects(verify(NED_TX, { legacy: false }, { call: (c, e, d = []) => import("../lib/server/starknet/rpc.ts").then((m) => m.snCall(c, e, d)), rule: async () => null }), (e) => e.status === 400 && /0\.5% of the supply must go to STARKPad/.test(e.message));
  // ...and with the rule its plan recorded (fee off when planned): listed under that rule
  await KV.kvSave(`starknet:launch-rule:v1:${NED}`, { shareBps: 0, to: "", exempt: "", at: 1 });
  const reg = await verify(NED_TX, { legacy: false });
  assert.deepEqual(reg.feeRule, { shareBps: 0, to: "", source: "plan" });
  // unnamed and unrecorded, the same launch on the read-back stays out
  await KV.kvSave(`starknet:launch-rule:v1:${NED}`, null);
  const saved = [...LS.FEE_OFF_LISTED];
  LS.FEE_OFF_LISTED.length = 0;
  try {
    await assert.rejects(verify(NED_TX, { legacy: true }), (e) => e.status === 400 && /0\.5% of the supply/.test(e.message));
  } finally { LS.FEE_OFF_LISTED.push(...saved); }
});

test("M2: a launch with the share lists under the env rule; a recorded share the launch didn't pay is refused", async () => {
  const boar = await verify(BOAR_TX, { legacy: true });
  assert.deepEqual(boar.feeRule, { shareBps: 50, to: FEE, source: "env" });
  // a plan that recorded a share to ANOTHER fee wallet (env changed since): checked against the recorded one
  const tok = boar.token;
  await KV.kvSave(`starknet:launch-rule:v1:${tok}`, { shareBps: 50, to: addr("5"), exempt: addr("5"), at: 1 });
  try {
    await assert.rejects(verify(BOAR_TX, { legacy: true }), (e) => e.status === 400 && /must go to STARKPad/.test(e.message));
  } finally { await KV.kvSave(`starknet:launch-rule:v1:${tok}`, null); }
});

test("M2: planLaunch records the rule it planned under, keyed by the token", async () => {
  rpcHook = planChain;
  try {
    // launch-flow audit #2 (2026-12-07): the rule is written only once a deployed account's plan passed its dry run, so
    // a plan from a NEW account (no dry run possible) records nothing; the listing then applies the env rule
    const p = await L.planLaunch(form);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(await L.readLaunchRule(p.token), null);
    // what a passing plan records, read back from the bounded store
    await L.saveLaunchRule(p.token, form.creator, { shareBps: 50, to: FEE, exempt: FEE, at: Date.now(), kind: "meme", buyBps: 30, buyTo: FEE });
    const rule = await L.readLaunchRule(p.token);
    assert.equal(rule.shareBps, 50);
    assert.ok(same(rule.to, FEE) && same(rule.exempt, FEE));
    assert.equal(rule.buyBps, 30);
    assert.match(fs.readFileSync(new URL("../lib/server/starknet/launch.ts", import.meta.url), "utf8"), /if \(sim\.ok\) await saveLaunchRule\(/);
  } finally { rpcHook = null; }
});

// ── M3 ──────────────────────────────────────────────────────────────────────────────────────
test("M3: the curve index scans the pad once, then only new blocks; an unrelated ?tx= never forces a rescan", async () => {
  CV.resetCurveIndexForTests();
  let head = 19_100_000;
  const scans = [];
  const token = addr("4");
  rpcHook = (j) => {
    if (j.method === "starknet_getClassHashAt") return same(j.params.contract_address, CURVE.pad) ? { result: CURVE.padClass } : { error: { code: 20, message: "Contract not found" } };
    if (j.method === "starknet_blockNumber") return { result: head };
    if (j.method === "starknet_getEvents") {
      const f = j.params.filter;
      scans.push({ from: f.from_block.block_number, to: f.to_block?.block_number ?? f.to_block, page: f.continuation_token ?? null });
      // the node pages an empty range: 30 pages from the deploy block, one page for a short range
      const page = Number(f.continuation_token ?? 0);
      const pages = head - f.from_block.block_number > 100_000 ? 30 : 1;
      return { result: { events: [], ...(page + 1 < pages ? { continuation_token: String(page + 1) } : {}) } };
    }
    if (j.method === "starknet_getTransactionReceipt") return { result: { execution_status: "SUCCEEDED", events: [{ from_address: addr("3"), keys: ["0x1"], data: [] }] } };
    return undefined;
  };
  try {
    assert.deepEqual(await CV.curveIndex(), []);
    assert.equal(scans.length, 30, "the first scan from the deploy block");
    assert.equal(scans[0].to, head, "to a fixed head (saved), not 'latest'");
    scans.length = 0;
    assert.deepEqual(await CV.curveIndex(), []);
    assert.equal(scans.length, 0, "memo");
    assert.equal(await CV.launchedToken("0xbeef"), null);
    assert.equal(await CV.launchedToken("0xbeef"), null);
    assert.equal(counts.get("starknet_getTransactionReceipt") >= 1, true);
    await CV.curveIndex();
    assert.equal(scans.length, 0, "a tx with no pad Created event leaves the index alone");
    // a real curve launch lands: the next read scans ONLY the new blocks
    head += 12;
    rpcHook = ((prev) => (j) => j.method === "starknet_getTransactionReceipt" ? { result: { execution_status: "SUCCEEDED", events: [{ from_address: CURVE.pad, keys: [sel("Created"), token, addr("2")], data: [] }] } } : prev(j))(rpcHook);
    assert.ok(same(await CV.launchedToken("0xcafe"), token));
    await CV.curveIndex();
    assert.deepEqual(scans, [{ from: head - 11, to: head, page: null }]);
    // a restart resumes from the saved scan (the store), not from the deploy block (the head alone is saved at most
    // every 10 min, so it resumes from the first scan's head here)
    scans.length = 0;
    CV.resetCurveIndexForTests();
    head += 5;
    await CV.curveIndex();
    assert.equal(scans.length, 1);
    assert.equal(scans[0].from, 19_100_001);
  } finally { rpcHook = null; CV.resetCurveIndexForTests(); }
  const route = fs.readFileSync(new URL("../app/api/starknet/curve/route.ts", import.meta.url), "utf8");
  assert.match(route, /rateLimit\(`sn:curve:tx:\$\{callerIp\(req\)\}`, 20, 60_000\)/, "the public ?tx= read has its own small budget");
});

// ── lows ────────────────────────────────────────────────────────────────────────────────────
test("L1: two-decimal allocation shares that floating point gets wrong are accepted; three decimals are not", () => {
  for (const pct of [0.29, 0.57, 1.13, 2.01, 4.35, 0.5, 2.5, 1]) {
    const p = L.parseLaunch({ ...form, allocations: [{ to: addr("1"), pct }] });
    assert.equal(p.allocations[0].raw, (p.supplyRaw * BigInt(Math.round(pct * 100))) / 10_000n, String(pct));
  }
  for (const pct of [0.295, 1.001]) assert.throws(() => L.parseLaunch({ ...form, allocations: [{ to: addr("1"), pct }] }), (e) => e.status === 400, String(pct));
});

test("L2: a curve name or ticker with non-ASCII is refused with a clear message, never stripped", () => {
  assert.throws(() => CV.cleanName("Café Ünicorn", 32, "name"), (e) => e.status === 400 && /plain ASCII/.test(e.message));
  assert.throws(() => CV.cleanName("ÜNI", 11, "ticker"), (e) => e.status === 400 && /ticker: plain ASCII/.test(e.message));
  assert.throws(() => CV.cleanName("a<b>", 32, "name"), (e) => e.status === 400);
  assert.equal(CV.cleanName("  My Coin  ", 32, "name"), "My Coin");
  assert.match(fs.readFileSync(new URL("../lib/server/starknet/curve.ts", import.meta.url), "utf8"), /calls, token, salt, name, symbol, terms:/, "the plan returns the deployed name/ticker");
});

test("L3: with the fee on, the plan says 59 of the creator's wallets rode the launch tx (one slot is STARKPad's share)", async () => {
  rpcHook = planChain;
  try {
    const allocations = Array.from({ length: 70 }, (_, i) => ({ to: "0x" + (0x1000 + i).toString(16), pct: 0.1 }));
    const p = await L.planLaunch({ ...form, allocations });
    assert.equal(p.allocInTx, 59);
    assert.equal(p.allocFollowUps.length, 1);
    assert.equal(p.allocFollowUps[0].length, 11);
    process.env.STARKPAD_FEE_RECIPIENT = "";
    const off = await L.planLaunch({ ...form, allocations });
    assert.equal(off.allocInTx, 60);
  } finally { rpcHook = null; process.env.STARKPAD_FEE_RECIPIENT = FEE; }
});

test("L4: a new profile logo link must be one the same-origin logo proxy serves; uploads and allowlisted hosts pass", () => {
  assert.throws(() => LS.assertLogoLink("https://tracker.example/pixel.png?id=1"), (e) => e.status === 400 && /upload the image/.test(e.message));
  assert.throws(() => LS.assertLogoLink("https://qubyt.fun:8443/x.png"), (e) => e.status === 400);
  for (const ok of ["https://qubyt.fun/ipfs/bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", "https://starklaunchy.fun/logo.png", "https://assets.coingecko.com/coins/images/1/large/x.png"]) LS.assertLogoLink(ok);
  const src = fs.readFileSync(new URL("../lib/server/starknet/launches.ts", import.meta.url), "utf8");
  assert.match(src, /if \(profile\.image && !dm\) assertLogoLink\(profile\.image\);/);
});
