// $STARKPAD migration v3, the website side (page /starknet/migrate, API /api/starknet/migration, dark behind
// NEXT_PUBLIC_STARKPAD_MIGRATE=1), offline: the approve + migrate multicall (same calldata as the owner kit's
// migrateCalls), the v3 leaf and tree from the SNAPSHOT BUILDER's own code (scripts/starkpad-migration-snapshot.mjs
// --tag v3) checked against the Cairo unit test's root, the site's lookup of a static snapshot file, the v3 views
// (windows 12 felts, setup 12, totals 14) decoded like the kit's windowsOf, the claim window facts, every claim
// state, the disclosure config, the sign policy's one new entry point, the flag defaulting off, and the copy rules.
// Plan: launchpad/docs/STARKPAD_MIGRATION_V3_BUILD.md section 10, docs/STARKPAD_MIGRATION_GO.md 6.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

// the flag is read at import: make sure the test sees the default
delete process.env.NEXT_PUBLIC_STARKPAD_MIGRATE;
const F = await import("../lib/starknet/migration/flag.ts");
const C = await import("../lib/starknet/migration/calls.ts");
const K = await import("../lib/starknet/migration/merkle.ts");
const S = await import("../lib/starknet/migration/snapshot.ts");
const CFG = await import("../lib/starknet/migration/config.ts");
const D = await import("../lib/starknet/migration/disclosure.ts");
const P = await import("../lib/starknet/signPolicy.ts");
const B = await import("./starkpad-migration-snapshot.mjs"); // the snapshot builder (its tree code is the one tested)
const KIT = await import("../cairo/scripts/migration-v3-lib.mjs"); // the owner kit's pure helpers

const ROOT = new URL("..", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const OLD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
const MIG = "0x0" + "7".repeat(63);
const ME = "0x0" + "1234abcd".repeat(7) + "1234abc";
const M128 = 1n << 128n;
const ONE = 10n ** 18n;
const DAY = 86400;
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const asBig = (xs) => xs.map((x) => BigInt(x));

test("flag: off by default; page and API refuse when off; the snapshot stays server-side", () => {
  assert.equal(F.STARKPAD_MIGRATE, false);
  assert.match(read("lib/starknet/migration/flag.ts"), /export const STARKPAD_MIGRATE = process\.env\.NEXT_PUBLIC_STARKPAD_MIGRATE === "1";/);
  assert.match(read("app/(site)/starknet/migrate/page.tsx"), /if \(!STARKPAD_MIGRATE\) notFound\(\);/);
  const route = read("app/api/starknet/migration/route.ts");
  assert.match(route, /if \(!STARKPAD_MIGRATE\) return NextResponse\.json\(\{ error: "not found" \}, \{ status: 404 \}\);/);
  assert.match(route, /\{ error: "bad address" \}/);
  assert.doesNotMatch(route, /error: `[^`]*\$\{raw/);
  const server = read("lib/server/starknet/migration.ts");
  assert.match(server, /^import "server-only";/);
  assert.match(server, /loadSnapshot\(SNAP_RAW, "main", V3_TAG\)/, "the v3 tag");
  assert.doesNotMatch(server, /supplement|migrationTree/i, "no supplement tree, no tree building at request time");
  assert.doesNotMatch(read("components/starknet/MigratePanel.tsx"), /snapshot\.json|migration\/merkle|migration\/snapshot"/);
  assert.equal(existsSync(new URL("lib/starknet/migration/supplement.json", ROOT)), false, "v3 has no supplement tree");
});

test("config: the committed one is not deployed (page shows not open yet); junk never reads as an address", () => {
  const c = CFG.MIGRATION_CONFIG;
  assert.equal(c.deployed, false, "migration and newToken stay empty until the owner deploys");
  assert.equal(c.oldToken, OLD);
  assert.equal(c.migration, "");
  const p = CFG.parseMigrationConfig({ migration: MIG, newToken: "0x5", oldToken: OLD, snapshotBlock: 19291330 });
  assert.equal(p.deployed, true);
  assert.equal(CFG.parseMigrationConfig({ migration: OLD, newToken: "0x5", oldToken: OLD }).deployed, false, "three distinct contracts");
  assert.equal(CFG.parseMigrationConfig({ migration: "<script>", newToken: "0x5", oldToken: OLD }).migration, "");
  // not deployed -> the claim panel's state is "not-open", whatever else is known
  assert.equal(C.migrateState({ live: false, checksOk: true, windows: null, now: 1, entitled: 5n, claimed: 0n, balance: 5n }), "not-open");
});

test("calldata: approve(amount) then migrate(amount, entitled, proof, recipient), the same felts as the owner kit", () => {
  const amount = M128 + 5n; // crosses the u128 boundary: (low 5, high 1)
  const entitled = 3n * M128 + 7n;
  const proof = ["0xabc", "0x" + "f".repeat(62), "0x1"];
  const calls = C.migrateCalls({ oldToken: OLD, migration: MIG, recipient: ME, amount, entitled, proof });
  assert.deepEqual(calls.map((c) => c.entry_point), ["approve", "migrate"]);
  assert.deepEqual(calls[0].calldata, ["0x" + BigInt(MIG).toString(16), "0x5", "0x1"], "approves exactly the amount");
  assert.deepEqual(calls[1].calldata, ["0x5", "0x1", "0x7", "0x3", "0x3", "0xabc", "0x" + "f".repeat(62), "0x1", "0x" + BigInt(ME).toString(16)]);
  for (const c of calls) for (const f of c.calldata) assert.match(f, /^0x[0-9a-f]+$/);
  // the owner kit (cairo/scripts/migration-v3-lib.mjs) builds the same two calls
  const kit = KIT.migrateCalls({ oldToken: OLD, migration: MIG, holder: ME, amount, entitled, proof });
  assert.deepEqual(kit.map((c) => c.entrypoint), calls.map((c) => c.entry_point));
  kit.forEach((k, i) => {
    assert.equal(BigInt(k.contractAddress), BigInt(calls[i].contract_address));
    assert.deepEqual(asBig(k.calldata), asBig(calls[i].calldata));
  });
  // a partial claim: any amount up to the leaf
  assert.equal(C.migrateCalls({ oldToken: OLD, migration: MIG, recipient: ME, amount: 1n, entitled, proof: [] }).length, 2);
  assert.throws(() => C.migrateCalldata(0n, 5n, [], ME), /positive/);
  assert.throws(() => C.migrateCalldata(6n, 5n, [], ME), /above the snapshot/);
  assert.throws(() => C.migrateCalldata(1n, 1n, [], "0xnope"), /recipient/);
  assert.throws(() => C.migrateCalldata(1n, 1n, Array(C.MAX_PROOF + 1).fill("0x1"), ME), /bad proof/);
  assert.throws(() => C.approveCall(OLD, "0x0", 1n), /spender/);
  assert.equal("migrateSupplement" in C || "splitAmount" in C, false, "no supplement lane");
});

// The four holders of cairo/starkpad_migration/tests/unit_v3.cairo (block 100): the Cairo test asserts that the
// contract's leaf_of + sorted-pair tree gives this root ("root != builder root").
const CAIRO_V3 = [[0x111n, 35_500_000n], [0x222n, 20_000_000n], [0x333n, 10_000_000n], [0x444n, 34_500_000n]].map(([h, a]) => ({ holder: pad(h), amount: a * ONE }));
const CAIRO_V3_ROOT = "0x17d5bc48fcc0a2c816b02ffa3e6d28063a99129b4f45c50b538052a4042d08b";

test("leaf + tree: the builder's v3 file equals the contract's root, and the site hands out exactly those proofs", async () => {
  const file = await B.snapshotFile("main", 100, 1765400000, CAIRO_V3, true);
  assert.equal(BigInt(file.root), BigInt(CAIRO_V3_ROOT), "builder root == Cairo leaf_of/merkle_root_of root");
  assert.equal(file.tag, "STARKPAD_MIG_V3");
  assert.equal(K.V3_TAG, "0x" + Buffer.from("STARKPAD_MIG_V3").toString("hex"));
  const snap = S.loadSnapshot(JSON.parse(JSON.stringify(file)), "main", K.V3_TAG);
  assert.equal(snap.published, true);
  assert.equal(snap.count, 4);
  for (const h of CAIRO_V3) {
    const r = S.snapshotEntry(snap, h.holder);
    assert.equal(r.found && r.verified, true, h.holder);
    assert.equal(r.entitled, h.amount);
    assert.ok(K.verifyMigration(K.V3_TAG, OLD, 100, h.holder, h.amount, r.proof, CAIRO_V3_ROOT));
    // the kit reads the same file the same way
    assert.deepEqual(KIT.snapshotEntry(file, h.holder).proof.map(BigInt), r.proof.map(BigInt));
    const cd = C.migrateCalldata(h.amount, r.entitled, r.proof, h.holder);
    assert.equal(Number(BigInt(cd[4])), r.proof.length, "span length");
  }
  // any spelling of the address finds the leaf; others are not in it
  assert.equal(S.snapshotEntry(snap, "0x111").found, true);
  assert.deepEqual(S.snapshotEntry(snap, "0x555"), { found: false });
  assert.deepEqual(S.snapshotEntry(snap, "junk"), { found: false });
  // the tag may also be written as its felt
  assert.equal(S.loadSnapshot({ ...file, tag: K.V3_TAG }, "main", K.V3_TAG).published, true);
  // a v1 file (other tag) is not a v3 snapshot, and a v1 proof never verifies against the v3 root
  const v1 = await B.snapshotFile("main", 100, 1, CAIRO_V3);
  assert.equal(S.loadSnapshot(v1, "main", K.V3_TAG).published, false);
  assert.equal(K.verifyMigration(K.V3_TAG, OLD, 100, CAIRO_V3[0].holder, CAIRO_V3[0].amount, v1.entries[CAIRO_V3[0].holder].proof, file.root), false);
});

test("snapshot: tampered amounts or proofs are never handed out; the cross-check record is judged like the kit", async () => {
  const file = await B.snapshotFile("main", 100, 1, CAIRO_V3, true);
  const key = CAIRO_V3[1].holder;
  const bad = structuredClone(file);
  bad.entries[key].amount = String(CAIRO_V3[1].amount + 1n);
  assert.deepEqual(S.snapshotEntry(S.loadSnapshot(bad, "main", K.V3_TAG), key), { found: true, verified: false });
  const bad2 = structuredClone(file);
  bad2.entries[key].proof = [...bad2.entries[key].proof].reverse();
  assert.deepEqual(S.snapshotEntry(S.loadSnapshot(bad2, "main", K.V3_TAG), key), { found: true, verified: false });
  assert.equal(S.loadSnapshot({ ...file, root: "0x0" }, "main", K.V3_TAG).published, false);
  assert.equal(S.loadSnapshot(null, "main", K.V3_TAG).published, false);
  for (const cc of [
    { rpc: "https://a.example/rpc", rpc2: "https://b.example/rpc", root: file.root },
    { rpc: "https://a.example/rpc", rpc2: "https://a.example/other", root: file.root },
    { rpc: "https://a.example/rpc", rpc2: "https://b.example/rpc", root: "0x1" },
    undefined,
  ]) {
    const snap = { ...file, crossChecked: cc };
    assert.equal(S.loadSnapshot(snap, "main", K.V3_TAG).crossHosts !== null, KIT.crossCheckOk(snap).ok, JSON.stringify(cc));
  }
});

test("snapshot file on disk: the committed placeholder is v3 and unpublished; a real one's leaves verify", () => {
  const raw = JSON.parse(read("lib/starknet/migration/snapshot.json"));
  assert.equal(raw.version, 1);
  assert.equal(raw.kind, "main");
  assert.equal(BigInt(raw.oldToken), BigInt(OLD));
  assert.equal(S.tagFelt(raw.tag), BigInt(K.V3_TAG), "tagged STARKPAD_MIG_V3");
  const snap = S.loadSnapshot(raw, "main", K.V3_TAG);
  if (!snap.published) { assert.equal(Object.keys(raw.entries ?? {}).length === 0 || BigInt(raw.root) === 0n || raw.block === 0, true, "entries but unpublished"); return; }
  const keys = Object.keys(raw.entries);
  assert.equal(keys.length, raw.count);
  let sum = 0n;
  for (const k of keys) { assert.match(k, /^0x[0-9a-f]{64}$/); sum += BigInt(raw.entries[k].amount); }
  assert.equal(sum, BigInt(raw.total));
  const step = Math.max(1, Math.floor(keys.length / 40));
  for (let i = 0; i < keys.length; i += step) assert.equal(S.snapshotEntry(snap, keys[i]).verified, true, keys[i]);
});

// windows() felts in the Cairo struct's order
const START = 1_800_000_000;
const winFelts = (o = {}) => {
  const w = { start: START, claimUntil: START + 30 * DAY, paused: 0, pausedAt: 0, pausedTotal: 0, sweptAt: 0, sweptBlock: 0, claimSecs: 30 * DAY, extendedBy: 0, pauseCredit: 0, extendCap: START + 90 * DAY, sweepFreeAt: START + 60 * DAY, ...o };
  return [w.start, w.claimUntil, w.paused, w.pausedAt, w.pausedTotal, w.sweptAt, w.sweptBlock, w.claimSecs, w.extendedBy, w.pauseCredit, w.extendCap, w.sweepFreeAt].map((x) => "0x" + x.toString(16));
};

test("views: windows (12 felts) as the kit's windowsOf, setup (12, pauser/owner 0 = none), totals (14)", () => {
  const f = winFelts({ paused: 1, pausedAt: START + 5 });
  const w = C.decodeWindows(f);
  assert.deepEqual(w, KIT.windowsOf(f));
  assert.equal(w.paused, true);
  assert.throws(() => C.decodeWindows(f.slice(0, 7)), /windows: 7 felts, want 12/, "the v1 7-felt shape is refused");
  assert.throws(() => C.decodeWindows(winFelts({ paused: 2 })), /bool/);
  assert.throws(() => C.decodeSetup(Array(13).fill("0x1")), /setup: 13 felts, want 12/, "the v1 13-felt shape is refused");
});

test("views: setup and totals decode", () => {
  const s = C.decodeSetup([OLD, "0x5", "0x6", "0x7", "0x8", "0x2a", "0xabc", "0x1265cc2", "0x9", "0x1", "0x0", "0xb"]);
  assert.equal(s.oldToken, OLD);
  assert.equal(s.locker, pad("0x8"));
  assert.equal(s.launchId, 42);
  assert.equal(s.root, "0xabc");
  assert.equal(s.snapshotBlock, 19291330);
  assert.equal(s.mainTotal, String(M128 + 9n));
  assert.equal(s.pauser, "", "pauser 0 = no pause key");
  assert.equal(s.owner, pad("0xb"));
  assert.throws(() => C.decodeSetup([]), /setup/);
  const t = C.decodeTotals(["0x1", "0x1", "0x2", "0x0", "0x3", "0x0", "0x4", "0x0", "0x5", "0x6", "0x0", "0x7", "0x0", "0x2"]);
  assert.deepEqual(t, { migrated: String(M128 + 1n), oldSold: "2", strkOut: "3", strkToBids: "4", liquidityAdded: "5", dustToRewards: "6", rewardsRecycled: "7", sweeps: 2 });
  assert.throws(() => C.decodeTotals(Array(15).fill("0x0")), /totals/, "the v1 15-felt shape is refused");
  assert.equal(C.decodeU256(["0x0", "0x1"]), String(M128));
});

test("claim window facts: from windows(), latest end by owner and pause key, sale-while-paused only with a pause key", () => {
  const w = C.decodeWindows(winFelts());
  const now = START + DAY;
  const both = C.windowFacts(w, { pauser: pad("0x9"), owner: pad("0xb") }, now);
  assert.equal(both.end, START + 30 * DAY);
  assert.equal(both.days, 30);
  assert.equal(both.latestEnd, START + 120 * DAY, "90-day cap + 30 days of pause credit");
  assert.equal(both.salePausedFrom, START + 60 * DAY);
  const noPause = C.windowFacts(w, { pauser: "", owner: pad("0xb") }, now);
  assert.equal(noPause.latestEnd, START + 90 * DAY);
  assert.equal(noPause.salePausedFrom, null, "no pause key: nothing about pauses is shown");
  const noOwner = C.windowFacts(w, { pauser: "", owner: "" }, now);
  assert.equal(noOwner.latestEnd, START + 30 * DAY, "nobody can extend, nothing can pause: the end is the end");
  // credit used, extended: the window equals what the kit checks (claim_until == start + secs + ext + credit)
  const w2 = C.decodeWindows(winFelts({ claimUntil: START + 70 * DAY, extendedBy: 30 * DAY, pauseCredit: 10 * DAY, sweepFreeAt: START + 100 * DAY }));
  assert.ok(KIT.windowChecks(w2, 30).every((c) => c.ok));
  assert.equal(C.windowFacts(w2, { pauser: pad("0x9"), owner: pad("0xb") }, now).latestEnd, START + 110 * DAY);
  assert.equal(C.windowFacts(w2, { pauser: pad("0x9"), owner: pad("0xb") }, now).extendedDays, 30);
  // closed and not paused, or swept: the end no longer moves
  assert.equal(C.windowFacts(w, { pauser: pad("0x9"), owner: pad("0xb") }, START + 31 * DAY).latestEnd, START + 30 * DAY);
  const swept = C.windowFacts(C.decodeWindows(winFelts({ sweptAt: START + 31 * DAY })), { pauser: pad("0x9"), owner: pad("0xb") }, START + 31 * DAY);
  assert.equal(swept.latestEnd, START + 30 * DAY);
  assert.equal(swept.salePausedFrom, null);
  // the page's dates come from the chain, never a hard-coded one
  assert.doesNotMatch(read("components/starknet/MigratePanel.tsx"), /12 months|new Date\(20\d\d/);
});

test("claim state: one state at a time, unknown never reads as zero, paused/closed per re-audit L-1/L-2", () => {
  const W = C.decodeWindows(winFelts());
  const base = { live: true, checksOk: true, windows: W, now: START + DAY, entitled: 10n, claimed: 0n, balance: 10n };
  const st = (o) => C.migrateState({ ...base, ...o });
  assert.equal(st({}), "ready");
  assert.equal(st({ claimed: 4n }), "ready", "partial claims");
  assert.equal(st({ live: false }), "not-open");
  assert.equal(st({ checksOk: false }), "mismatch");
  assert.equal(st({ checksOk: null }), "unknown");
  assert.equal(st({ windows: null }), "unknown");
  assert.equal(st({ entitled: 0n, balance: 0n }), "not-in-snapshot");
  assert.equal(st({ entitled: 0n, balance: null }), "not-in-snapshot");
  assert.equal(st({ entitled: 0n, balance: 5n }), "bought-after");
  assert.equal(st({ entitled: null }), "unknown");
  assert.equal(st({ claimed: 10n }), "claimed");
  assert.equal(st({ claimed: null }), "unknown");
  assert.equal(st({ balance: 0n }), "no-balance");
  assert.equal(st({ balance: null }), "unknown");
  assert.equal(st({ now: START + 30 * DAY }), "closed", "claim_until is exclusive, as in the contract");
  assert.equal(st({ windows: C.decodeWindows(winFelts({ sweptAt: START + 31 * DAY })) }), "closed");
  assert.equal(st({ windows: C.decodeWindows(winFelts({ paused: 1, pausedAt: START + 2 })) }), "paused");
  // paused before the end and now past it: may resume when lifted -> still "paused", not "closed"
  assert.equal(st({ now: START + 40 * DAY, windows: C.decodeWindows(winFelts({ paused: 1, pausedAt: START + 29 * DAY })) }), "paused");
  // paused only after the end: can never reopen
  assert.equal(st({ now: START + 40 * DAY, windows: C.decodeWindows(winFelts({ paused: 1, pausedAt: START + 35 * DAY })) }), "closed");
  // what can be converted now and what can never be
  assert.equal(C.migratable(6n, 100n), 6n);
  assert.equal(C.migratable(6n, 2n), 2n);
  assert.equal(C.uncovered(6n, 10n), 4n, "bought after the snapshot (or already covered): not convertible");
  assert.equal(C.uncovered(6n, 4n), 0n);
  assert.equal(C.uncovered(0n, 3n), 3n);
  assert.equal(C.pctOf("1", "3"), 33.33);
  assert.equal(C.pctOf("1", "0"), null);
  assert.equal(C.tail6(OLD), "acc779");
});

test("disclosure config: committed numbers unknown (shown as -); junk never reads as a number", () => {
  const d = D.MIGRATION_DISCLOSURE;
  assert.equal(d.ownerLinkedTokens, null);
  assert.equal(d.teamPctSupply, null);
  assert.equal(d.pauser, null);
  assert.deepEqual(d.circulatingPct, { all: null, p70: null, p40: null });
  const p = D.parseDisclosure({ pauser: "0x0", ownerLinkedTokens: 192_930_000, teamPctSupply: 40.2, circulatingPct: { all: 51, p70: "63.8", p40: 185 }, strkArrives: { p70: { withRun: 35900, withoutRun: 77300, changePct: -54 } } });
  assert.equal(p.pauser, "none");
  assert.equal(p.ownerLinkedTokens, 192_930_000);
  assert.deepEqual(p.circulatingPct, { all: 51, p70: null, p40: null }, "strings and out-of-range percentages are unknown");
  assert.deepEqual(p.strkArrives.p70, { withRun: 35900, withoutRun: 77300, changePct: -54 });
  assert.equal(D.parseDisclosure({ pauser: "0x9" }).pauser, pad("0x9"));
  assert.equal(D.parseDisclosure({ pauser: "nope" }).pauser, null);
  assert.equal(D.parseDisclosure(null).priceBlock, null);
});

test("sign policy: approve + migrate to yourself is signed; another recipient, a larger approval or a bent shape asks", () => {
  const policy = { self: ME, feeRecipients: [], contracts: { [MIG]: "migration" } };
  const ok = C.migrateCalls({ oldToken: OLD, migration: MIG, recipient: ME, amount: 5n * ONE, entitled: 9n * ONE, proof: ["0x1", "0x2"] });
  assert.equal(P.reviewCalls(ok, policy).auto, true);
  const other = C.migrateCalls({ oldToken: OLD, migration: MIG, recipient: "0x" + "9".repeat(60), amount: 5n * ONE, entitled: 9n * ONE, proof: ["0x1"] });
  assert.equal(P.reviewCalls(other, policy).auto, false);
  const bigger = [C.approveCall(OLD, MIG, 6n * ONE), ok[1]];
  assert.equal(P.reviewCalls(bigger, policy).auto, false, "approval larger than the migrate pulls");
  const bent = [ok[0], { ...ok[1], calldata: [...ok[1].calldata.slice(0, -1), "0x1", ok[1].calldata.at(-1)] }];
  assert.equal(P.reviewCalls(bent, policy).auto, false);
  assert.equal(P.reviewCalls([ok[0], { ...ok[1], entry_point: "sweep", calldata: [] }], policy).auto, false, "only migrate is known");
  assert.equal(P.reviewCalls(ok, { self: ME, feeRecipients: [], contracts: {} }).auto, false, "unknown contract");
  // the app registers the contract only behind the flag and once deployed
  assert.match(read("lib/client/virtualSignPolicy.ts"), /if \(STARKPAD_MIGRATE && MIGRATION_CONFIG\.deployed\) add\(MIGRATION_CONFIG\.migration, "migration"\);/);
  assert.match(read("lib/starknet/signPolicy.ts"), /migration: new Set\(\["migrate"\]\)/);
});

test("copy: STARKPad only, the old token never names its venue, no emoji or dashes, the v1 wording is gone, every t() is a key", () => {
  const files = [
    "lib/starknet/migration/flag.ts", "lib/starknet/migration/config.ts", "lib/starknet/migration/config.json",
    "lib/starknet/migration/calls.ts", "lib/starknet/migration/snapshot.ts", "lib/starknet/migration/snapshot.json",
    "lib/starknet/migration/disclosure.ts", "lib/starknet/migration/disclosure.json",
    "lib/server/starknet/migration.ts", "app/api/starknet/migration/route.ts", "app/(site)/starknet/migrate/page.tsx",
    "components/starknet/MigratePanel.tsx",
  ];
  for (const f of files) {
    const s = read(f);
    assert.doesNotMatch(s, /launchy|unipad|pad/i, f);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, `${f}: emoji`);
    if (/\.tsx?$/.test(f)) assert.doesNotMatch(s, /[–—]/, `${f}: en/em dash`);
  }
  const panel = read("components/starknet/MigratePanel.tsx");
  assert.doesNotMatch(panel, /ends by itself|supplement|burned|small steps|12 months/i, "v1 wording");
  assert.match(panel, /Old tokens bought after the snapshot block cannot be converted\./);
  assert.match(panel, /350,000,000 new tokens \(25\.9% of supply\) go to the team wallet at launch with no lock or vesting\./);
  assert.match(panel, /hasPauser && \(/, "pause status only with a pause key");
  const keys = JSON.parse(read("lib/i18n/dict/keys.json"));
  const used = [...panel.matchAll(/\bt\("([^"]+)"/g)].map((m) => m[1]);
  assert.ok(used.length > 60);
  assert.deepEqual(used.filter((k) => !keys.includes(k)), [], "every literal passed to t() is a dictionary key");
});
