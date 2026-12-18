// $STARKPAD migration snapshot builder (scripts/starkpad-migration-snapshot.mjs), offline: both Transfer layouts,
// the balance replay, core PositionUpdated parsing and netting, Ekubo's tick -> sqrt ratio and a position's amounts
// (checked to the wei against the positions contract's own get_token_info at block 19,291,330), what is excluded,
// and the tree: the same roots as the TypeScript vectors and the Cairo fork fixture (cairo/starkpad_migration/tests/
// fixture.cairo), in the file format the site reads (lib/starknet/migration/snapshot.ts).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const M = await import("./starkpad-migration-snapshot.mjs");
const S = await import("../lib/starknet/migration/snapshot.ts");
const K = await import("../lib/starknet/migration/merkle.ts");

const n = (x) => M.norm(x);

test("transfers: both event layouts, mints and burns replayed", () => {
  const SEL = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
  const a = M.parseTransfer({ keys: [SEL, "0x0", "0xa"], data: ["0x64", "0x0"] });
  const b = M.parseTransfer({ keys: [SEL], data: ["0xa", "0xb", "0x1e", "0x0"] });
  const c = M.parseTransfer({ keys: [SEL], data: ["0xb", "0x0", "0x5", "0x0"] });
  const big = M.parseTransfer({ keys: [SEL, "0xa", "0xc"], data: ["0x0", "0x1"] });
  assert.deepEqual(a, [n("0x0"), n("0xa"), 100n]);
  assert.deepEqual(big, [n("0xa"), n("0xc"), 1n << 128n]);
  assert.equal(M.parseTransfer({ keys: [SEL, "0x1"], data: [] }), null);
  const bal = M.replay([a, b, c]);
  assert.equal(bal.get(n("0xa")), 70n);
  assert.equal(bal.get(n("0xb")), 25n);
  assert.equal(bal.has(n("0x0")), false);
});

test("positions: a real core PositionUpdated event parses; netting keeps only live positions of the token", () => {
  // core event at block ~19.29M (ETH/USDC, a withdrawal): locker, pool key, salt, bounds, liquidity delta, delta
  const data = ["0x2e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067", "0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", "0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", "0x20c49ba5e353f80000000000000000", "0x3e8", "0x0", "0x5e055", "0x13094a8", "0x1", "0x1282868", "0x1", "0x696d0a52c", "0x1", "0x86188842a268", "0x1", "0x0", "0x0"];
  const p = M.parsePositionUpdated(data);
  assert.equal(p.locker, n(M.POSITIONS));
  assert.equal(p.salt, 0x5e055n);
  assert.equal(p.lower, -0x13094a8n);
  assert.equal(p.upper, -0x1282868n);
  assert.equal(p.liquidityDelta, -0x696d0a52cn);
  const key = { token0: n(M.TOKEN), token1: n("0x4718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"), fee: 1n, tickSpacing: 20000n, extension: n("0x0") };
  const pos = (salt, d) => ({ locker: n(M.POSITIONS), key, salt, lower: -20000n, upper: 20000n, liquidityDelta: d });
  const live = M.livePositions([pos(1n, 10n), pos(1n, -10n), pos(2n, 7n), pos(2n, 3n), { ...p }], M.TOKEN);
  assert.equal(live.length, 1);
  assert.equal(live[0].salt, 2n);
  assert.equal(live[0].liquidity, 10n);
});

test("tick math and amounts: equal to the positions contract's get_token_info on the old pool's position", () => {
  assert.equal(M.sqrtRatioAtTick(0n), 1n << 128n);
  assert.ok(M.sqrtRatioAtTick(-1n) < 1n << 128n && M.sqrtRatioAtTick(1n) > 1n << 128n);
  // position 2,288,934 at block 19,291,330: bounds [-10,060,000, 88,700,000], pool sqrt ratio and liquidity as read
  const sp = 0x4fb93ba7707d0a5a5b616840dc69269n;
  const L = 0x568a685d5df2881009eb8n;
  const [a0, a1] = M.amountsOf(L, sp, M.sqrtRatioAtTick(-10060000n), M.sqrtRatioAtTick(88700000n));
  assert.equal(a0, 0x115e3ec3b83e5e580e8ead8n); // 335,948,786.94 STARKPAD
  assert.equal(a1, 0x11e5821b736c5255a55cn); // 84,513.91 STRK
  // the pool's tick at that block sits between the sqrt ratios of its neighbours
  assert.ok(M.sqrtRatioAtTick(-7878406n) <= sp && sp < M.sqrtRatioAtTick(-7878405n));
  // out of range: all of one token
  const [b0, b1] = M.amountsOf(1000n << 64n, 1n << 120n, 1n << 127n, 1n << 128n);
  assert.ok(b0 > 0n && b1 === 0n);
  const [c0, c1] = M.amountsOf(1000n << 64n, 1n << 129n, 1n << 127n, 1n << 128n);
  assert.ok(c0 === 0n && c1 > 0n);
});

test("entries: pools, core, the burn address and listed addresses are not holders; LP credits add up", () => {
  for (const a of [M.CORE, M.POSITIONS, M.TOKEN, "0xdead", "0x0"]) assert.ok(M.EXCLUDED[n(a)] !== undefined, a);
  const bal = new Map([[n(M.CORE), 500n], [n("0xdead"), 9n], [n("0x2"), 40n], [n("0x1"), 5n], [n("0x3"), 0n]]);
  const lp = new Map([[n("0x1"), 7n], [n("0x4"), 1n]]);
  const e = M.entriesOf(bal, lp, M.EXCLUDED, 1n);
  assert.deepEqual(e, [{ holder: n("0x1"), amount: 12n }, { holder: n("0x2"), amount: 40n }, { holder: n("0x4"), amount: 1n }]);
  assert.deepEqual(M.entriesOf(bal, lp, M.EXCLUDED, 10n).map((x) => x.holder), [n("0x1"), n("0x2")]);
});

test("tree: the TypeScript vectors and the Cairo fork fixture's root; the site reads and verifies the file", async () => {
  const vec = await M.snapshotFile("main", 100, 0, [
    { holder: n("0x111"), amount: 5n * 10n ** 24n },
    { holder: n("0x222"), amount: 7n },
    { holder: n("0x333"), amount: (1n << 130n) + 9n },
  ]);
  assert.equal(vec.root, "0x692ac9040d59282e8843686990c255cd49bd40cbf03c0aa0829b1690c408aa3");
  assert.equal(vec.total, String(5n * 10n ** 24n + 7n + (1n << 130n) + 9n));
  // the 9 real holders of cairo/starkpad_migration/tests/fixture.cairo (balances at block 19,291,330)
  const fixture = [
    ["0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5", 42984445916807419243417839n],
    ["0x0371202a36c9a01197d3f65050fcc4b34b72fdbd3d1565813078e7f1be59c498", 30846091440000000000000000n],
    ["0x009f37e19433a13e069f6a7d8857b3319230ea0ae7761ea77bd92129e6a2813f", 35517451897415708528905602n],
    ["0x017ab6aa41caf1c4a41f8db1fa501318f176010d591d43c6ca4da61426c0eac7", 23000000000000000000000000n],
    ["0x0183f8430c0470641c4dc7c156322f4d0a74526d07dfaa7a5deb0ad1ceaa20ee", 23000000000000000000000000n],
    ["0x03c4592dd871aedfc4854ba64ba2aef168cb8f13bf040da8782750d42daed4aa", 23000000000000000000000000n],
    ["0x0054e1fe2b21cd86c0d1dea708712cec0a83ca368fe7abba52a7c330cf861b43", 23000000000000000000000000n],
    ["0x04f0d06a5492f1b6222b0fe9a78337eb01624f0237efc9d231c90bc6d39a3bf1", 23000000000000000000000000n],
    ["0x0088ec83e7f9d68e3b2d79f06f939de0eef88712d4be8deeaa8fc34f38d30821", 23000000000000000000000000n],
  ].map(([holder, amount]) => ({ holder: n(holder), amount }));
  const fx = await M.snapshotFile("main", 19291330, 1796914883, fixture);
  assert.equal(fx.root, "0x3754f813400fed1ad65ead0fdcaa7771ed794c68b03d0d5979ef4d0e19b4ad2");
  assert.equal(fx.total, "247347989254223127772323441");
  assert.equal(fx.count, 9);
  // the site's loader takes it as published and hands out verified proofs
  const snap = S.loadSnapshot(JSON.parse(JSON.stringify(fx)), "main", K.MAIN_TAG);
  assert.equal(snap.published, true);
  for (const { holder, amount } of fixture) {
    const r = S.snapshotEntry(snap, holder);
    assert.equal(r.found && r.verified, true);
    assert.equal(r.entitled, amount);
  }
  assert.deepEqual(S.snapshotEntry(snap, "0x0" + "9".repeat(63)), { found: false });
  // a supplement file is its own tree (SUP_TAG): main proofs do not carry over
  const sup = await M.snapshotFile("supplement", 19291330, 1796914883, fixture.slice(0, 2));
  assert.equal(BigInt(sup.tag), BigInt(K.SUP_TAG));
  assert.notEqual(sup.root, fx.root);
  const supSnap = S.loadSnapshot(JSON.parse(JSON.stringify(sup)), "supplement", K.SUP_TAG);
  assert.equal(S.snapshotEntry(supSnap, fixture[0].holder).verified, true);
  assert.equal(K.verifyMigration(K.MAIN_TAG, M.TOKEN, 19291330, fixture[0].holder, fixture[0].amount, sup.entries[fixture[0].holder].proof, fx.root), false);
});

test("v3: own leaf tag (a v1 proof can not pass v3), no late root (audit v3 H-1), StarkPad router excluded", async () => {
  const { shortString } = await import("starknet");
  const entries = [{ holder: n("0x111"), amount: 5n * 10n ** 24n }, { holder: n("0x222"), amount: 7n * 10n ** 24n }];
  const v1 = await M.snapshotFile("main", 100, 1, entries);
  const v3 = await M.snapshotFile("main", 100, 1, entries, true);
  await assert.rejects(M.snapshotFile("late", 100, 1, entries, true), /no late lane/);
  assert.equal(v3.tag, "STARKPAD_MIG_V3");
  assert.notEqual(v1.root, v3.root);
  const e = v3.entries[n("0x111")];
  const T3 = shortString.encodeShortString("STARKPAD_MIG_V3");
  assert.ok(K.verifyMigration(T3, M.TOKEN, 100, n("0x111"), 5n * 10n ** 24n, e.proof, v3.root));
  assert.ok(!K.verifyMigration(K.MAIN_TAG, M.TOKEN, 100, n("0x111"), 5n * 10n ** 24n, e.proof, v3.root));
  assert.ok(Object.prototype.hasOwnProperty.call(M.EXCLUDED, n("0x03481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee")));
});

test("v3 L-4: the cross-check refuses a second RPC on the same host", () => {
  assert.match(M.rpc2Problem("https://starknet-rpc.publicnode.com", "https://starknet-rpc.publicnode.com/"), /another host/);
  assert.match(M.rpc2Problem("https://a.example/rpc/v0_10", "https://a.example/other"), /another host/);
  assert.equal(M.rpc2Problem("https://starknet-rpc.publicnode.com", "https://rpc.other.example/v0_10"), "");
  assert.match(M.rpc2Problem("not a url", "https://x.example"), /must be URLs/);
});
