// node --test scripts/starkpad-migration-deploy-console.test.mjs
// The $STARKPAD migration v3 owner deploy console (/owner/migration-deploy) builds EXACTLY what the owner kit builds:
// the REAL kit CLI (cairo/scripts/deploy-migration-v3.mjs plan --calls-out / estimate / check) and the console's own
// code (lib/starknet/migration/deployConsole.ts, through its browser RPC client) run against ONE in-process mock chain
// (scripts/starkpad-migration-kit-fixture.mjs) and are compared felt for felt. Also: the console refuses a moved launch
// id, a tampered calls file, a foreign snapshot, a hot pauser and a moved spot; the locker constructor equals
// deploy-v7.mjs's; the class guard refuses unpinned classes; the switches default off. No network, no keys.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

delete process.env.NEXT_PUBLIC_MIGRATION_DEPLOY_CONSOLE;
delete process.env.MIGRATION_DEPLOY_CONSOLE_OPEN;
const F = await import("./starkpad-migration-kit-fixture.mjs");
const D = await import("../lib/starknet/migration/deployConsole.ts");
const FL = await import("../lib/starknet/migration/deployFlag.ts");
const KIT = await import("../cairo/scripts/migration-v3-lib.mjs");
const PL = await import("../cairo/scripts/migration-v3-plan.mjs");

const ROOT = new URL("..", import.meta.url);
const read = (p) => readFileSync(new URL(p, ROOT), "utf8");
const V2 = JSON.parse(read("lib/starknet/v2.json"));
const KIT_CLI = new URL("../cairo/scripts/deploy-migration-v3.mjs", import.meta.url).pathname;
const ONE = 10n ** 18n;
const big = (xs) => xs.map((x) => BigInt(x));

async function runNode(file, args, state) {
  const m = await F.startMockRpc(state);
  const r = await new Promise((res) => {
    const p = spawn(process.execPath, [file, ...args, "--rpc", m.url]);
    let o = "", e = "";
    p.stdout.on("data", (d) => (o += d)); p.stderr.on("data", (d) => (e += d));
    p.on("close", (code) => res({ code, out: o, err: e }));
  });
  await m.close();
  return { ...r, sims: m.requests };
}

const dir = mkdtempSync(join(tmpdir(), "mig-console-"));
const snap = await F.fixtureSnapshot();
const SNAP_FILE = join(dir, "snap.json");
writeFileSync(SNAP_FILE, JSON.stringify(snap));
const COMMON = ["--snapshot", SNAP_FILE, "--open-tick", String(F.OPEN_MAG), "--locker", F.LOCKER, "--pauser", F.PAUSER];
const CALLS_FILE = join(dir, "calls.json");
const plan = await runNode(KIT_CLI, ["plan", ...COMMON, "--calls-out", CALLS_FILE], F.chainState(snap));
const callsFile = JSON.parse(readFileSync(CALLS_FILE, "utf8"));

/** The console's path: its browser RPC client on the mock, its chain reads, its rebuild. */
async function consoleRebuild(state, file = callsFile, s = snap) {
  const m = await F.startMockRpc(state);
  try {
    const io = D.makeIo(m.url);
    const chain = await D.readChainFacts(io, file.plan.locker);
    return { r: D.rebuildLaunch(file, s, chain, V2.udc), io, m };
  } finally { await m.close(); }
}

test("the kit plans against the mock: 10 calls (8 + the owner wallet's approve + migrate)", () => {
  assert.equal(plan.code, 0, plan.err);
  assert.equal(callsFile.calls.length, 10);
  assert.deepEqual(callsFile.calls.slice(8).map((c) => c.entrypoint), ["approve", "migrate"]);
  assert.equal(callsFile.plan.launchId, String(F.LAUNCH_COUNT + 1n));
});

test("identical calldata: the console rebuilds the kit's calls.json felt for felt (same strings, same order)", async () => {
  const { r } = await consoleRebuild(F.chainState(snap));
  assert.equal(r.ok, true, r.why.join("; "));
  assert.deepEqual(r.calls, callsFile.calls, "the exact objects the kit wrote, not just equal numbers");
  assert.equal(r.newToken, callsFile.plan.newToken);
  assert.equal(r.migration, callsFile.plan.migration);
  // what the wallet receives is the same felts
  const w = D.toWallet(r.calls);
  w.forEach((c, i) => { assert.equal(BigInt(c.contract_address), BigInt(callsFile.calls[i].contractAddress)); assert.equal(c.entry_point, callsFile.calls[i].entrypoint); assert.deepEqual(big(c.calldata), big(callsFile.calls[i].calldata)); });
});

test("identical simulation: the console's unsigned INVOKE equals the one the kit's `estimate` sends", async () => {
  const est = await runNode(KIT_CLI, ["estimate", ...COMMON], F.chainState(snap));
  assert.equal(est.code, 0, est.err);
  assert.match(est.out, /launch multicall: 1\.200 STRK simulated ok \(unsigned, execute_invocation present\)/);
  const kitReq = est.sims[0];
  const { r } = await consoleRebuild(F.chainState(snap));
  const tx = PL.simInvokeTx(D.SN, { sender: D.OWNER, nonce: "0x2a", calls: r.calls });
  assert.deepEqual(kitReq.transactions[0], tx);
  assert.deepEqual(kitReq.simulation_flags, PL.SIM_FLAGS);
  // and the console judges a result the way the kit prints it
  const m = await F.startMockRpc(F.chainState(snap));
  try {
    const s = await D.simulateOne(D.makeIo(m.url), tx);
    assert.equal(s.ok, true);
    assert.equal(s.fee.toFixed(3), "1.200");
    assert.equal(PL.simVerdict("INVOKE", { transaction_trace: { execute_invocation: { revert_reason: "x" } }, fee_estimation: { overall_fee: "0x0" } }).ok, false);
  } finally { await m.close(); }
});

test("identical check: the console's rows are the kit's rows (names, verdicts, reasons)", async () => {
  const launched = { migration: callsFile.plan.migration, newToken: callsFile.plan.newToken, openMag: F.OPEN_MAG, bidLowerMag: PL.DEFAULT_BID_LOWER, pauser: F.PAUSER, windowOwner: F.OWNER };
  const state = () => F.chainState(snap, { launched, claimed: { [F.OWNER]: 45_380_000n * ONE, [F.LINKED_1]: 30_000_000n * ONE } });
  const ck = await runNode(KIT_CLI, ["check", "--migration", callsFile.plan.migration, ...COMMON], state());
  const kitLines = ck.out.trim().split("\n");
  const m = await F.startMockRpc(state());
  try {
    const rows = await PL.checkRows(D.makeIo(m.url), {
      migration: PL.pad64(callsFile.plan.migration), locker: F.LOCKER, owner: D.OWNER, windowOwner: PL.addrOrZero(callsFile.plan.windowOwner, D.OWNER), marketing: PL.MARKETING_WALLET,
      claimDays: Number(callsFile.plan.claimDays), pauserArg: String(callsFile.plan.pauser), bidLower: PL.DEFAULT_BID_LOWER, openArg: String(F.OPEN_MAG),
      linked: D.OWNER_LINKED.map((l) => ({ address: PL.pad64(l.address) })), loadSnap: () => snap,
    });
    const mine = rows.map((x) => `${x.r.padEnd(8)} ${x.name}${x.why ? `  (${x.why})` : ""}`);
    assert.deepEqual(mine, kitLines.slice(0, -1));
    assert.equal(KIT.verdict(rows).line, kitLines.at(-1));
    // linked_1 holds only 30.0M of its 30.85M leaf: FAIL until its whole leaf is migrated, never "info"
    assert.ok(mine.some((l) => /^FAIL .*0x0371202a/.test(l)));
    assert.equal(KIT.verdict(rows).code, 1);
  } finally { await m.close(); }
});

test("the console refuses: moved launch id, tampered calls file, another snapshot, hot pauser, moved spot, short owner leaf", async () => {
  // someone else launched first: the id moved
  const s1 = F.chainState(snap, { launched: null });
  const m = await F.startMockRpc(s1);
  const io = D.makeIo(m.url);
  const chain = await D.readChainFacts(io, F.LOCKER);
  await m.close();
  const moved = D.rebuildLaunch(callsFile, snap, { ...chain, launchCount: chain.launchCount + 1n }, V2.udc);
  assert.equal(moved.ok, false);
  assert.match(moved.why.join(), /launch id moved/);
  // one felt changed in the file
  const bad = structuredClone(callsFile);
  bad.calls[3].calldata[4] = "0x" + (BigInt(bad.calls[3].calldata[4]) - 19802n).toString(16);
  const t = D.rebuildLaunch(bad, snap, chain, V2.udc);
  assert.equal(t.ok, false);
  assert.match(t.why.join(), /call 4 \(launch\) differs from the file/);
  // a snapshot that is not the plan's
  const other = structuredClone(snap); other.root = "0x1234"; other.crossChecked.root = "0x1234";
  assert.match(D.rebuildLaunch(callsFile, other, chain, V2.udc).why.join(), /not the one this plan was made with/);
  // no cross-check record: refused before anything else
  const noXc = structuredClone(snap); delete noXc.crossChecked;
  assert.match(D.rebuildLaunch(callsFile, noXc, chain, V2.udc).why.join(), /cross-check/);
  // the owner wallet as pauser (re-audit v3.1 M-1 / L-5)
  const hot = structuredClone(callsFile); hot.plan.pauser = D.OWNER;
  assert.match(D.rebuildLaunch(hot, snap, chain, V2.udc).why.join(), /pauser: --pauser equals the owner \/ fee wallet/);
  // the market fell: the opening now sits above spot by more than the rounding
  assert.match(D.rebuildLaunch(callsFile, snap, { ...chain, spotTick: F.SPOT_TICK - 20_000 }, V2.udc).why.join(), /above spot/);
  // the owner wallet sold some old tokens: the disclosure says its whole leaf migrates
  assert.match(D.rebuildLaunch(callsFile, snap, { ...chain, ownerOldBalance: 45_000_000n * ONE }, V2.udc).why.join(), /owner wallet: holds 45000000 old tokens, under its leaf 45380000/);
  // a class not declared yet
  assert.match(D.rebuildLaunch(callsFile, snap, { ...chain, migrationDeclared: false }, V2.udc).why.join(), /migration class is not declared/);
  // a wrong locker class
  assert.match(D.rebuildLaunch(callsFile, snap, { ...chain, lockerClass: "0x1" }, V2.udc).why.join(), /not the pinned v7.1 class/);
  assert.equal(D.rebuildLaunch(null, snap, chain, V2.udc).ok, false);
});

test("the console's chain client: a failed read is never 'not declared' / 'not deployed'", async () => {
  const io = D.makeIo("http://127.0.0.1:9/nothing-listens-here");
  await assert.rejects(io.classExists(KIT.PINNED.migration));
  await assert.rejects(D.deployedAt(io, F.OWNER));
  const m = await F.startMockRpc(F.chainState(snap));
  try {
    const io2 = D.makeIo(m.url);
    assert.equal(await io2.classExists(KIT.PINNED.migration), true);
    assert.equal(await io2.classExists("0x1234"), false);
    assert.equal(await D.deployedAt(io2, F.LINKED_2), false);
    assert.equal(await D.deployedAt(io2, F.LINKED_1), true);
  } finally { await m.close(); }
  assert.deepEqual(D.receiptState({ execution_status: "SUCCEEDED", finality_status: "PRE_CONFIRMED" }), { state: "pending" }, "pre-confirmed is not done");
  assert.deepEqual(D.receiptState({ execution_status: "SUCCEEDED", finality_status: "ACCEPTED_ON_L2" }), { state: "succeeded" });
  assert.equal(D.receiptState({ execution_status: "REVERTED", revert_reason: "x" }).state, "reverted");
  assert.deepEqual(D.receiptState(null), { state: "pending" });
});

test("the locker deploy: the console's constructor and address are deploy-v7.mjs's", async () => {
  const early = "0x1111111111111111111111111111111111111111";
  const r = await runNode(new URL("../cairo/scripts/deploy-v7.mjs", import.meta.url).pathname, ["--status", "--impersonate", F.OWNER, "--early-signer", early], F.chainState(snap));
  const line = r.out.split("\n").find((l) => l.includes('"locker"'));
  assert.ok(line, r.out + r.err);
  const st = JSON.parse(line.slice(line.indexOf("{")));
  const ctor = PL.lockerCtor({ owner: D.OWNER, platform: D.OWNER, minBps: 100, maxBps: 600, v2: V2, earlySigner: early });
  const dep = PL.lockerDeploy(D.SN, { deployer: F.OWNER, ctor, udc: V2.udc });
  assert.equal(BigInt(dep.address), BigInt(st.locker), "same address as deploy-v7.mjs for the same deployer");
  assert.deepEqual(dep.call.calldata.slice(0, 3), [KIT.PINNED.locker, PL.LOCKER_SALT, "0x1"]);
  assert.equal(PL.LOCKER_SALT, "0x" + Buffer.from("StarkPadBuyback7").toString("hex"));
  assert.throws(() => PL.lockerCtor({ owner: D.OWNER, platform: D.OWNER, minBps: 100, maxBps: 700, v2: V2, earlySigner: "0x0" }), /fee range/);
  assert.throws(() => PL.lockerCtor({ owner: D.OWNER, platform: D.OWNER, v2: V2, earlySigner: "not an address" }), /early signer/);
});

test("class files: the six CI names map to their class; anything unpinned is refused before a declare", (t) => {
  assert.deepEqual(D.artifactFileKind("x/starkpad_StarkPadBuybackLocker.compiled_contract_class.json"), { kind: "locker", part: "casm" });
  assert.deepEqual(D.artifactFileKind("starkpad_migration_StarkpadMigrationV3.contract_class.json"), { kind: "migration", part: "sierra" });
  assert.equal(D.artifactFileKind("starkpad_StarkPadTokenV7.json"), null);
  assert.equal(D.hashClass("token", null, null).ok, false);
  assert.match(D.hashClass("token", "{not json", null).why, /unreadable/);
  // a real-looking but different class: its hash is computed and refused
  const tiny = JSON.stringify({ sierra_program: ["0x1", "0x7", "0x0"], contract_class_version: "0.1.0", entry_points_by_type: { CONSTRUCTOR: [], EXTERNAL: [], L1_HANDLER: [] }, abi: [] });
  const h = D.hashClass("migration", tiny, null);
  assert.equal(h.ok, false);
  assert.match(h.why, /class hash .* != pinned/);
  assert.equal(h.contract, null, "no class object to declare");
  // the pinned CI files themselves (only where the downloaded artifact exists: MIGRATION_CLASSES_DIR)
  const art = process.env.MIGRATION_CLASSES_DIR;
  if (!art || !existsSync(art)) { t.skip("MIGRATION_CLASSES_DIR not set: the pinned CI artifact files were NOT hashed in this run"); return; }
  for (const k of D.KINDS) {
    const base = KIT.ARTIFACT_BASE[k];
    const r = D.hashClass(k, readFileSync(join(art, `${base}.contract_class.json`), "utf8"), readFileSync(join(art, `${base}.compiled_contract_class.json`), "utf8"));
    assert.equal(r.ok, true, `${k}: ${r.why}`);
  }
});

test("declare fees scale with today's L2 gas price from the CI measurement", () => {
  assert.equal(D.scaledDeclareFee("migration", 21.86e9).toFixed(2), "32.64");
  assert.equal(D.scaledDeclareFee("locker", 2 * 21.86e9).toFixed(2), "121.26");
  assert.equal(D.scaledDeclareFee("token", null), null);
});

test("switches: dark by default, runtime switch per request, allowed accounts = owner + linked + env extras", () => {
  assert.equal(FL.MIGRATION_DEPLOY_CONSOLE, false);
  assert.equal(FL.migrationDeployOpen(), false);
  const page = read("app/(site)/owner/migration-deploy/page.tsx");
  assert.match(page, /if \(!MIGRATION_DEPLOY_CONSOLE\) notFound\(\);/);
  assert.match(page, /if \(!migrationDeployOpen\(\)\) notFound\(\);/);
  assert.match(page, /force-dynamic/);
  assert.match(page, /index: false/);
  const w = FL.migrationDeployWallets("0xabc, junk, 0x0, 0x" + "f".repeat(64));
  assert.equal(w.length, 9, "8 linked (owner first) + 1 valid extra");
  assert.equal(w[0], D.OWNER);
  assert.ok(w.includes("0x" + "abc".padStart(64, "0")));
  assert.equal(FL.consoleAllowed(w, "0xabc"), true);
  assert.equal(FL.consoleAllowed(w, "0xdef"), false);
  assert.equal(FL.consoleAllowed([], D.OWNER), false);
  assert.equal(FL.consoleAllowed(w, ""), false);
});

test("console source: signs only from a button, never a key, never the Mac's target/, brand only", () => {
  const src = read("components/owner/MigrationDeployConsole.tsx");
  for (const m of src.matchAll(/(executeStarknet|declareStarknet)\(/g)) {
    const line = src.slice(src.lastIndexOf("\n", m.index) + 1, src.indexOf("\n", m.index));
    if (/^import /.test(line)) continue;
    assert.match(line, /sign=\{/, `${m[1]} outside a sign handler: ${line.trim().slice(0, 120)}`);
  }
  assert.doesNotMatch(src, /privateKey|seed phrase|mnemonic|target\/release/i);
  assert.match(src, /simOk \|\| \(props\.allowSizeOverride && sizeRefused && override\)/, "no signature without a fresh simulation (declares: an explicit size override)");
  assert.match(src, /\(!sent \|\| rc\?\.state === "reverted"\)/, "a sent hash is never re-signed while pending");
  for (const f of ["components/owner/MigrationDeployConsole.tsx", "components/owner/MigrationDeployConsoleLoader.tsx", "app/(site)/owner/migration-deploy/page.tsx", "lib/starknet/migration/deployConsole.ts", "lib/starknet/migration/deployFlag.ts", "cairo/scripts/migration-v3-plan.mjs"]) {
    const s = read(f);
    assert.doesNotMatch(s, /launchy|unipad|pad/i, f);
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u, `${f}: emoji`);
  }
  // the kit builds its calls with the shared module (no second copy of the launch calls in the CLI)
  const kit = read("cairo/scripts/deploy-migration-v3.mjs");
  assert.match(kit, /buildLaunch\(SN, \{/);
  assert.match(kit, /checkRows\(IO, \{/);
  assert.doesNotMatch(kit, /entrypoint: "set_bid"|entrypoint: "launch"/);
  assert.match(read("lib/starknet/migration/deployConsole.ts"), /PL\.buildLaunch\(SN, \{/);
});

test("public page (blocker 4): the claim is offered only when the deployed migration's class is the pinned one", () => {
  const srv = read("lib/server/starknet/migration.ts");
  assert.match(srv, /starknet_getClassHashAt/);
  assert.match(srv, /BigInt\(classHash\) === BigInt\(PINNED\.migration\)/);
  assert.match(srv, /c\.oldToken && c\.newToken && c\.pinnedClass/);
  assert.match(srv, /from "\.\.\/\.\.\/\.\.\/cairo\/scripts\/migration-v3-lib\.mjs"/);
});
