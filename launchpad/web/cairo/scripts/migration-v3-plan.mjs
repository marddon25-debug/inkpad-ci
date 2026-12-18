// The $STARKPAD migration v3 launch plan, the simulate requests and the post-launch `check`, as ONE module shared by
// the owner kit (deploy-migration-v3.mjs, node) and the owner deploy console (/owner/migration-deploy, browser), so the
// two can never build different calls. Pure: no network, no files, no keys. starknet.js is injected (`sn` = the
// package's { hash, shortString }), and chain reads go through an injected `io` ({ call(to, fn, calldata),
// classAt(address), getClassAt(address) }). Pinned values and the audited helpers stay in migration-v3-lib.mjs.
// Tested by scripts/starkpad-migration-deploy-console.test.mjs (the real kit CLI against a mock chain vs this module).
import {
  MAX_CLAIM_DAYS, MIN_CLAIM_DAYS, PINNED, crossCheckOk, linkedRow, migrateCalls, migrationCtor, snapshotEntry, teamRow, windowChecks, windowsOf,
} from "./migration-v3-lib.mjs";

export const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
export const OLD = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
export const OLD_POOL = [OLD, STRK, "0x28f5c28f5c28f5c28f5c28f5c28f5c2", "0x4e20", "0x06c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52"];
export const CORE = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
export const MARKETING_WALLET = "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5";
export const POOL_FEE = 0x0a3d70a3d70a3d70a3d70a3d70a3d70an; // 4% = q128_of(400)
export const SPACING = 19802n;
export const ONE = 10n ** 18n;
export const SUPPLY = 1_350_000_000n * ONE;
export const HOLDERS_AND_POOL = 1_000_000_000n * ONE;
export const TEAM = 350_000_000n * ONE;
export const DAY = 86400n;
export const DEFAULT_BID_LOWER = 10059416n;
export const MIG_SALT_TEXT = "STARKPAD_MIGRATION_V3";

export const hx = (v) => "0x" + BigInt(v).toString(16);
export const pad64 = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
export const u256 = (v) => [hx(BigInt(v) & ((1n << 128n) - 1n)), hx(BigInt(v) >> 128n)];
export const U = (lo, hi) => BigInt(lo) + (BigInt(hi) << 128n);
export const same = (a, b) => BigInt(a) === BigInt(b);
export const i129 = (mag, sign) => (BigInt(sign) ? -1n : 1n) * BigInt(mag);
export const tickOf = (p) => (BigInt(p[3]) ? -1 : 1) * Number(BigInt(p[2]));
export const addrOrZero = (s, d) => { const v = s ?? d; return v === "0" || v === "0x0" ? "0x0" : pad64(v); };

/// Why a snapshot file can not be planned with (null = fine): a v3 main snapshot of the old token, cross-checked on
/// two RPC hosts (audit v3 L-4).
export function snapshotRefusal(snap) {
  if (!snap || snap.kind !== "main" || snap.tag !== "STARKPAD_MIG_V3" || BigInt(snap.oldToken ?? 0) !== BigInt(OLD) || !(snap.block > 0) || BigInt(snap.root ?? 0) === 0n) return "not a v3 main snapshot (run the snapshot builder with --tag v3)";
  const xc = crossCheckOk(snap);
  if (!xc.ok) return `snapshot cross-check: ${xc.why}: refusing to plan with it`;
  const R = BigInt(snap.total);
  if (R <= 0n || R >= HOLDERS_AND_POOL) return "snapshot total out of range";
  return null;
}

/// The plan's own argument rules (the kit's messages). null = fine.
export function planArgsRefusal({ openMag, bidLowerMag, claimDays }) {
  const OPEN = BigInt(openMag ?? 0), BL = BigInt(bidLowerMag ?? DEFAULT_BID_LOWER);
  if (OPEN <= 0n || OPEN % SPACING !== 0n) return "--open-tick: a positive multiple of 19802 (run measure)";
  if (BL % SPACING !== 0n || BL <= OPEN) return "--bid-lower: a multiple of 19802 below the opening tick (larger magnitude)";
  const d = Number(claimDays);
  if (!Number.isInteger(d) || d < MIN_CLAIM_DAYS || d > MAX_CLAIM_DAYS) return `--claim-days ${MIN_CLAIM_DAYS}..${MAX_CLAIM_DAYS} (whole days)`;
  return null;
}

/// StarkPadTokenV7 constructor calldata for the new token (all 1.35B to the owner wallet; no early buy, no tax).
export function tokenCtorV3(sn, { owner, locker, name = "STARKPad", symbol = "STARKPAD" }) {
  const bytes = (s) => { if (s.length > 31) throw new Error("name/symbol up to 31 chars"); return ["0x0", sn.shortString.encodeShortString(s), hx(s.length)]; };
  return [...bytes(name), ...bytes(symbol), ...u256(SUPPLY), owner, STRK, locker, "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0"].map(hx);
}

/// The launch multicall (calls 1-8; 9-10 are appended from the owner wallet's linked row). `p`: owner, locker, udc,
/// tokenClass, launchId, feeMin, feeMax, snapshot { root, block, total }, openMag, bidLowerMag, claimDays, pauser,
/// windowOwner, name?, symbol?. Every address in the result is as the kit has always printed it.
export function buildLaunch(sn, p) {
  const OWNER = pad64(p.owner), LOCKER = pad64(p.locker), UDC = p.udc, TOKEN_CLASS = pad64(p.tokenClass);
  const R = BigInt(p.snapshot.total), OPEN = BigInt(p.openMag), BID_LOWER = BigInt(p.bidLowerMag), ID = BigInt(p.launchId);
  const tokenCtor = tokenCtorV3(sn, { owner: OWNER, locker: LOCKER, name: p.name, symbol: p.symbol });
  let SALT, NEW;
  for (let i = 0; ; i++) {
    SALT = hx(BigInt(sn.shortString.encodeShortString(`STARKPAD_V3_${i}`)));
    NEW = pad64(sn.hash.calculateContractAddressFromHash(sn.hash.computePedersenHash(OWNER, SALT), TOKEN_CLASS, tokenCtor, UDC));
    if (BigInt(NEW) < BigInt(STRK)) break;
  }
  const migCtor = migrationCtor({ old: OLD, neu: NEW, strk: STRK, core: CORE, locker: LOCKER, oldPool: OLD_POOL, root: p.snapshot.root, block: p.snapshot.block, reserve: R, openMag: OPEN, bidLowerMag: BID_LOWER, claimSecs: BigInt(p.claimDays) * DAY, pauser: p.pauser, owner: p.windowOwner });
  const MIG_SALT = hx(BigInt(sn.shortString.encodeShortString(MIG_SALT_TEXT)));
  const MIGA = pad64(sn.hash.calculateContractAddressFromHash(sn.hash.computePedersenHash(OWNER, MIG_SALT), PINNED.migration, migCtor, UDC));
  const launchParams = [NEW, STRK, hx(POOL_FEE), hx(SPACING), hx(OPEN), "0x1", "0x9c4", "0x9c4", "0x1388", "0x0", MARKETING_WALLET, "0x0", "0x0", "0x0"];
  const calls = [
    { contractAddress: UDC, entrypoint: "deploy_contract", calldata: [TOKEN_CLASS, SALT, "0x1", hx(tokenCtor.length), ...tokenCtor] },
    { contractAddress: NEW, entrypoint: "transfer", calldata: [LOCKER, ...u256(HOLDERS_AND_POOL - R)] },
    { contractAddress: LOCKER, entrypoint: "set_fee_range", calldata: ["0x0", hx(p.feeMax)] },
    { contractAddress: LOCKER, entrypoint: "launch", calldata: launchParams },
    { contractAddress: LOCKER, entrypoint: "set_fee_range", calldata: [hx(p.feeMin), hx(p.feeMax)] },
    { contractAddress: LOCKER, entrypoint: "set_bid", calldata: [hx(ID), MIGA, hx(BID_LOWER), "0x1"] },
    { contractAddress: NEW, entrypoint: "transfer", calldata: [MIGA, ...u256(R)] },
    { contractAddress: UDC, entrypoint: "deploy_contract", calldata: [PINNED.migration, MIG_SALT, "0x1", hx(migCtor.length), ...migCtor] },
  ];
  return { newToken: NEW, migration: MIGA, salt: SALT, migSalt: MIG_SALT, tokenCtor, migCtor, launchParams, calls };
}

/// One owner-linked address's row (the kit's `linked` entry): what it may migrate now (its leaf, capped by the old
/// tokens it holds), its two calls, and whether they ride in the launch multicall (the owner wallet only).
export function linkedPlanRow({ link, snap, held, deployed, owner, migration }) {
  const e = snapshotEntry(snap, link.address);
  if (!e) return { address: link.address, note: link.note, status: "NOT IN THE SNAPSHOT: nothing to migrate" };
  const amount = held < e.amount ? held : e.amount;
  const row = { address: link.address, note: link.note, entitled: e.amount, oldHeldNow: held, accountDeployed: deployed, migrateAmount: amount };
  if (amount < e.amount) row.warning = `holds ${held / ONE} old tokens, under its leaf ${e.amount / ONE}: only that much can migrate (disclosure says the whole leaf)`;
  if (amount === 0n) { row.status = "HOLDS NO OLD TOKENS: nothing can migrate"; return row; }
  row.calls = migrateCalls({ oldToken: OLD, migration, holder: link.address, amount, entitled: e.amount, proof: e.proof });
  if (same(link.address, owner)) row.status = "IN THE LAUNCH MULTICALL (calls 9, 10)";
  else row.status = deployed ? "SEND RIGHT AFTER THE LAUNCH, from this address (2 calls, one multicall)" : "account NOT DEPLOYED: deploy the account first, then send its 2 calls right after the launch";
  return row;
}

/// The account's __execute__ calldata for `calls` (what an unsigned INVOKE v3 simulation carries).
export function executeCalldata(sn, calls) {
  const cd = [hx(calls.length)];
  for (const c of calls) cd.push(c.contractAddress, sn.hash.getSelectorFromName(c.entrypoint), hx(c.calldata.length), ...c.calldata);
  return cd.map(hx);
}

const ZERO_BOUNDS = () => { const z = { max_amount: "0x0", max_price_per_unit: "0x0" }; return { l1_gas: z, l1_data_gas: z, l2_gas: z }; };
const TAIL = () => ({ tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" });
/// Unsigned INVOKE v3 for starknet_simulateTransactions (with SKIP_VALIDATE + SKIP_FEE_CHARGE).
export const simInvokeTx = (sn, { sender, nonce, calls }) => ({ type: "INVOKE", version: "0x3", sender_address: sender, calldata: executeCalldata(sn, calls), signature: [], nonce, resource_bounds: ZERO_BOUNDS(), ...TAIL() });
/// Unsigned DECLARE v3 of a Sierra class with its (pinned) compiled class hash.
export const simDeclareTx = ({ sender, nonce, compiledClassHash, contract }) => ({
  type: "DECLARE", version: "0x3", sender_address: sender, compiled_class_hash: compiledClassHash, signature: [], nonce,
  contract_class: { sierra_program: contract.sierra_program, contract_class_version: contract.contract_class_version, entry_points_by_type: contract.entry_points_by_type, abi: typeof contract.abi === "string" ? contract.abi : JSON.stringify(contract.abi) },
  resource_bounds: ZERO_BOUNDS(), ...TAIL(),
});
export const SIM_FLAGS = ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"];

/// One simulation result as the kit prints it: { ok, fee (STRK, number), line }.
export function simVerdict(type, x) {
  const tr = x?.transaction_trace ?? {};
  const fee = Number(BigInt(x?.fee_estimation?.overall_fee ?? 0)) / 1e18;
  let line;
  if (type === "DECLARE") line = tr.type === "DECLARE" ? "simulated ok (unsigned declare)" : "NOT SIMULATED: no declare trace";
  else if (!tr.execute_invocation) line = "NOT SIMULATED: the trace has no execute_invocation";
  else if (tr.execute_invocation.revert_reason) line = `REVERTED: ${tr.execute_invocation.revert_reason.slice(0, 400)}`;
  else line = "simulated ok (unsigned, execute_invocation present)";
  return { ok: /^simulated ok/.test(line), fee, line };
}

/// The kit's `check` rows (read-back after the launch). `io`: { call(to, fn, calldata?), classAt(address),
/// getClassAt(address) }. `o`: migration, locker, owner, windowOwner, marketing, claimDays, pauserArg (raw `--pauser`
/// or undefined), bidLower (bigint magnitude), openArg (string magnitude or ""), linked [{ address }], loadSnap()
/// (returns the snapshot object, or null when none was given; may throw). Returns the settled rows in order.
export async function checkRows(io, o) {
  const { call, classAt } = io;
  const MIGA = o.migration, LOCKER = o.locker, OWNER = o.owner, WINDOW_OWNER = o.windowOwner, MARKETING = o.marketing ?? MARKETING_WALLET;
  const rows = [];
  const add = (name, f) => rows.push(Promise.resolve().then(f).then((v) => ({ name, ...(v === true ? { r: "PASS" } : v === false ? { r: "FAIL" } : v) }), (e) => ({ name, r: "UNREAD", why: String(e?.message ?? e).slice(0, 160) })));
  const unread = (why) => ({ r: "UNREAD", why });
  const fail = (why) => ({ r: "FAIL", why });
  const setupP = call(MIGA, "setup");
  setupP.catch(() => null);
  const setupGet = async () => { const s = await setupP; return { old: s[0], neu: s[1], quote: s[2], core: s[3], locker: s[4], id: BigInt(s[5]), root: s[6], block: Number(BigInt(s[7])), total: U(s[8], s[9]), pauser: s[10], owner: s[11] }; };
  const poolsP = call(MIGA, "pools");
  poolsP.catch(() => null);
  const poolsGet = async () => { const p = await poolsP; return { oldKey: p.slice(0, 5), newKey: p.slice(5, 10), id: BigInt(p[10]), open: i129(p[11], p[12]), bidLower: i129(p[13], p[14]) }; };
  const windowsP = call(MIGA, "windows");
  windowsP.catch(() => null);
  const { claimDays, pauserArg, openArg } = o;
  const wantBidLower = BigInt(o.bidLower ?? DEFAULT_BID_LOWER);
  const snapOf = () => o.loadSnap();

  add("migration class == pinned", async () => same(await classAt(MIGA), PINNED.migration) || fail(`chain ${await classAt(MIGA)} pinned ${PINNED.migration}`));
  add("locker class == pinned v7.1", async () => same(await classAt(LOCKER), PINNED.locker) || fail(`chain ${await classAt(LOCKER)}`));
  add("new token class == pinned v7 token", async () => { const s = await setupGet(); const c = await classAt(s.neu); return same(c, PINNED.token) || fail(`chain ${c}`); });
  add("locker config: core == Ekubo core, token class == pinned", async () => { const c = await call(LOCKER, "config"); return (same(c[0], CORE) && same(c[1], PINNED.token)) || fail(`core ${c[0]} token class ${c[1]}`); });
  add("old token / quote / core / locker wired", async () => { const s = await setupGet(); return same(s.old, OLD) && same(s.quote, STRK) && same(s.core, CORE) && same(s.locker, LOCKER); });
  add("pools(): old pool key == the old pool", async () => { const p = await poolsGet(); return p.oldKey.every((x, i) => same(x, OLD_POOL[i])) || fail(`old key ${p.oldKey.join(",")}`); });
  add("pools(): new pool key = new token / STRK / 4% / 19,802 / locker", async () => { const p = await poolsGet(); const s = await setupGet(); const want = [s.neu, STRK, POOL_FEE, SPACING, LOCKER]; return p.newKey.every((x, i) => same(x, want[i])) || fail(`new key ${p.newKey.join(",")}`); });
  add("pools(): launch id == setup and the locker's position for the token", async () => { const p = await poolsGet(); const s = await setupGet(); const byTok = BigInt((await call(LOCKER, "position_of_token", [s.neu]))[0]); return (p.id === s.id && byTok === s.id) || fail(`pools ${p.id} setup ${s.id} locker ${byTok}`); });
  add("opening tick == --open-tick == the launch's lower bound", async () => {
    if (!openArg) return unread("no --open-tick given");
    const p = await poolsGet();
    const pos = await call(LOCKER, "position", [p.id]);
    const lower = i129(pos[7], pos[8]);
    return (p.open === -BigInt(openArg) && lower === p.open) || fail(`pools ${p.open} launch ${lower} expected -${openArg}`);
  });
  add("bid: depositor = migration, lower = --bid-lower, upper = opening tick", async () => {
    const p = await poolsGet();
    const b = await call(LOCKER, "bid", [p.id]);
    return (same(b[0], MIGA) && i129(b[1], b[2]) === -wantBidLower && p.bidLower === -wantBidLower && i129(b[3], b[4]) === p.open) || fail(`bid ${b.slice(0, 5).join(",")}`);
  });
  for (const [i, name] of windowChecks({ start: 0, claimUntil: 0, claimSecs: 0, extendedBy: 0, pauseCredit: 0, extendCap: 0, sweepFreeAt: 0 }, claimDays).map((c, i) => [i, c.name])) {
    add(name, async () => { const c = windowChecks(windowsOf(await windowsP), claimDays)[i]; return c.ok || fail(c.why); });
  }
  add("pauser == --pauser", async () => { const s = await setupGet(); if (pauserArg === undefined) return unread(`no --pauser given (deployed pauser ${pad64(s.pauser)})`); return same(s.pauser, addrOrZero(pauserArg)) || fail(`pauser ${pad64(s.pauser)}`); });
  add("pauser is not the owner wallet or the window owner (re-audit v3.1 M-1)", async () => { const s = await setupGet(); return BigInt(s.pauser) === 0n || (!same(s.pauser, OWNER) && !same(s.pauser, MARKETING) && !same(s.pauser, s.owner)) || fail(`pauser ${pad64(s.pauser)} is a hot / owner key`); });
  add("window owner == --window-owner (default owner wallet)", async () => { const s = await setupGet(); return same(s.owner, WINDOW_OWNER) || fail(`owner ${pad64(s.owner)}`); });
  // owner decision 2026-12-11: the owner wallet and its 7 linked addresses migrate at launch; FAIL until each has
  for (const l of o.linked) {
    add(`owner-linked ${l.address.slice(0, 10)}..${l.address.slice(-4)} migrated`, async () => {
      const snap = snapOf();
      if (!snap) return unread("no --snapshot given");
      const c = await call(MIGA, "claimed", [l.address]);
      const row = linkedRow(l.address, snapshotEntry(snap, l.address), U(c[0], c[1]));
      return { r: row.r, why: row.why };
    });
  }
  add("launch fee 4%, platform 0, tax 0, burn 0", async () => { const s = await setupGet(); const t = await call(LOCKER, "terms", [s.id]); return BigInt(t[0]) === POOL_FEE && t.slice(1, 5).every((x) => BigInt(x) === 0n); });
  add("split 2500/2500/5000/0, marketing = owner wallet", async () => { const s = await setupGet(); const p = (await call(LOCKER, "get_split", [s.id])).map(BigInt); return p[0] === 2500n && p[1] === 2500n && p[2] === 5000n && p[3] === 0n && p[4] === BigInt(MARKETING); });
  add("new supply exactly 1,350,000,000", async () => { const s = await setupGet(); const r = await call(s.neu, "total_supply"); return U(r[0], r[1]) === SUPPLY; });
  // re-audit v3.1 L-4: the owner wallet's own leaf migrated to itself in the launch multicall, on top of the team
  add("team 350,000,000 + the owner wallet's own migrated leaf in the owner wallet (at check time)", async () => { const s = await setupGet(); const bb = await call(s.neu, "balance_of", [OWNER]); const b = U(bb[0], bb[1]); const c = await call(MIGA, "claimed", [OWNER]); return teamRow(b, U(c[0], c[1]), TEAM); });
  add("reserve + migrated == snapshot total", async () => { const s = await setupGet(); const t = await call(MIGA, "totals"); const bb = await call(s.neu, "balance_of", [MIGA]); return U(bb[0], bb[1]) + U(t[0], t[1]) === s.total; });
  add("snapshot root / block / total == --snapshot", async () => { const snap = snapOf(); if (!snap) return unread("no --snapshot given"); const s = await setupGet(); return (same(s.root, snap.root) && s.block === snap.block && s.total === BigInt(snap.total)) || fail("snapshot differs"); });
  add("no late lane in the deployed class", async () => { const c = await io.getClassAt(MIGA); const abi = typeof c.abi === "string" ? c.abi : JSON.stringify(c.abi); return !/late/i.test(abi) || fail("the ABI names a late entry point"); });
  return Promise.all(rows);
}

// --- the v7.1 locker deploy (deploy-v7.mjs's constructor; GO sheet 4 step 3) -----------------------------------------
export const LOCKER_SALT = "0x" + Array.from("StarkPadBuyback7", (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
/// Constructor of StarkPadBuybackLocker v7.1 exactly as deploy-v7.mjs builds it: owner, platform recipient, fee range
/// (min/max bps), Ekubo core, positions, router, AVNU exchange, vault, the pinned token class, the early-buy signer.
export function lockerCtor({ owner, platform, minBps = 100, maxBps = 600, v2, earlySigner }) {
  if (!(minBps >= 0 && minBps <= maxBps && maxBps <= 600)) throw new Error("fee range: 0 <= min <= max <= 600 bps");
  if (!/^0x[0-9a-fA-F]{1,40}$/.test(String(earlySigner))) throw new Error("early signer: the permit signer's EVM address (0x + up to 40 hex), or 0x0");
  return [owner, platform, String(minBps), String(maxBps), v2.ekubo.core, v2.ekubo.positions, v2.ekubo.router, v2.avnuExchange, v2.vault, PINNED.token, earlySigner].map((x) => hx(x));
}
/// The UDC deploy call of the locker from `deployer` and its address (unique = 1: the address depends on the deployer).
export function lockerDeploy(sn, { deployer, ctor, udc }) {
  const address = pad64(sn.hash.calculateContractAddressFromHash(sn.hash.computePedersenHash(deployer, LOCKER_SALT), PINNED.locker, ctor, udc));
  return { address, call: { contractAddress: udc, entrypoint: "deploy_contract", calldata: [PINNED.locker, LOCKER_SALT, "0x1", hx(ctor.length), ...ctor] } };
}
/// The kit's `status --locker` facts for a deployed locker: { lockerIsPinnedV71, recipientIsOwner, coreIsEkubo,
/// tokenClassIsPinned } (true / false / "UNREAD"), plus the raw reads.
export async function lockerStatus(io, { locker, owner }) {
  const cls = await io.classAt(locker).catch(() => null);
  const s = { locker: pad64(locker), lockerClass: cls ?? "NOT DEPLOYED", lockerIsPinnedV71: cls ? same(cls, PINNED.locker) : "UNREAD" };
  const pf = cls ? await io.call(locker, "platform").catch(() => null) : null;
  s.platform = pf ? { recipient: pad64(pf[0]), min: Number(BigInt(pf[1])), max: Number(BigInt(pf[2])), recipientIsOwner: same(pf[0], owner) } : "UNREAD";
  const cf = cls ? await io.call(locker, "config").catch(() => null) : null;
  s.config = cf ? { core: pad64(cf[0]), coreIsEkubo: same(cf[0], CORE), tokenClass: pad64(cf[1]), tokenClassIsPinned: same(cf[1], PINNED.token) } : "UNREAD";
  return s;
}
