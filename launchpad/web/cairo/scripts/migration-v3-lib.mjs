// Pure helpers of the $STARKPAD migration v3 owner kit (deploy-migration-v3.mjs): no network, no keys, no files.
// File loading + hashing of class artifacts: pinned-artifacts.mjs.
// Tested by launchpad/ops/migration-sim/kit.test.mjs.

/// The release class hashes: Scarb 2.22.0 (5452a2aff) / Cairo 2.22.0 / Sierra 1.10.0, CLEAN CI builds (rm -rf target),
/// 4 builds over 2 runs gave one set (CI runs 48857411783, 48860426434), re-audited GO in
/// docs/audit/MIGRATION_REAUDIT_V3_2_COMPILER.md (section 0, condition 1). The kit refuses to plan, `check` fails, and
/// every declare path (this kit's `estimate`, deploy-v7.mjs, ops/migration-sim/kit-rehearsal.mjs) refuses an artifact,
/// unless it carries exactly these. Never take them from a Mac build. Any change under either package's src/ voids them.
export const PINNED = {
  migration: "0x233104e9219bbc5125b8efb96e7258e844f36c3708e42e4684e716eca70a5fb", // StarkpadMigrationV3 (deadline + bounded pause)
  locker: "0x6e7c908840d840b483c83b72d14aae57689172d0c58e5c7864e4183845aab8d", // StarkPadBuybackLocker v7.1
  token: "0x9d1517a64cc28f4320b76204e48dd9416047f122e31e2ff8cebad2d3147eb0", // StarkPadTokenV7
};

/// BLAKE2s compiled class hashes of the same CI CASM (starknet.js 10.8.0, Starknet >= 0.14.1 rule). Operational pin
/// (re-audit 3.2 I-1 / L-2): the sequencer rejects a declare whose compiled_class_hash is not this, so a mismatch here
/// means a CASM from another compiler or a wrong hash algorithm; refused before any fee is spent.
export const PINNED_COMPILED = {
  migration: "0x7600b6782a9c538b0edd142dea30b89045839ff92ef1bad473cf14539cdd41d",
  locker: "0xb41c0ca3f3715ac5750101b7213b48f8cc77908a06894b48dde2f0641c42c0",
  token: "0x1b1885e877df8095681bd66e1b49e7c065fc6cce675fd282572162c4ef18153",
};

/// The artifact file names (as `scarb --release build` writes them and the CI `migration-classes` artifact holds them):
/// `<base>.contract_class.json` (Sierra) and `<base>.compiled_contract_class.json` (CASM).
export const ARTIFACT_BASE = {
  token: "starkpad_StarkPadTokenV7",
  locker: "starkpad_StarkPadBuybackLocker",
  migration: "starkpad_migration_StarkpadMigrationV3",
};

/// Toolchain of the pinned build.
export const PINNED_TOOLCHAIN = "Scarb 2.22.0 (5452a2aff 2026-11-25), Cairo 2.22.0, Sierra 1.10.0, clean build; compiled class hash BLAKE2s (starknet.js 10.8.0)";

/// sha256 of the source the pins were built from (re-audit 3.2 section 1; paths under launchpad/web/cairo).
export const PINNED_SOURCES = {
  "starkpad/src/token_v7.cairo": "a95db6a8d6088a9795786dd98610ab6d1bf2411d0de77b47b2865d1a8a12ca77",
  "starkpad/src/buyback_locker.cairo": "6f57a0e79129d9c9d55f02730246a145a9ed6d58167d2653f3b0dd40918bb225",
  "starkpad/src/ekubo.cairo": "4b28fdd5eadc855f4826d331ed4a41f5e9b78100a77f88583a4c7004e8dd8bef",
  "starkpad/src/tax_pool.cairo": "d00fddb777029604f34c8c85caec1cf2149f87c8309902bab6a1092b65bc2715",
  "starkpad/src/lib.cairo": "fb7f1e4353c679152fc5a8d230fa17066258b1723e483d13cb48b084d4c57643",
  "starkpad_migration/src/migration_v3.cairo": "0b183ebdeef9b3fa6fd107d8486eec7ad3c1a47d79334d20727caf673cf9c099",
  "starkpad_migration/src/lib.cairo": "746a868ade83cf554808bce2dda80448143f544c500006e75943d3c40ff788ad",
  "starkpad/Scarb.lock": "ad60c0bf3df6cb8065910b789add5b5c22e222d9ac85e86222024a52abd56461",
  "starkpad_migration/Scarb.lock": "ca487ef66c4bd15427601525ba4ec7aa3cdacae151c10bc13bcb0918ef2bcc06",
  "starkpad/Scarb.toml": "383afa28226b8f52f4422938608b62625874cc90ecb78ac8c77be2bf2e0c2bb6",
  "starkpad_migration/Scarb.toml": "89dde942541bee36f5a66bc4c4e1d47ef0bd6c2b5c337f5747c7d173b2fcfec2",
};

/// Earlier hashes of these classes: NEVER declare (Sierra 1.7 builds, or a stale incremental cache).
export const NEVER_DECLARE = [
  "0x34679e08e46c770d7212a445605aad6803c01cecdbbf7296559a8e384cf5e09", // migration, Scarb 2.15
  "0xd6d2ea99af12d8e3ca13433889674498b6906522867443a257659d7371ede3", // locker, Scarb 2.15
  "0x32d1dbbcd8015553cc9169c4d841dde8f13330fed49bed5d88b0833929c4aad", // token, Mac incremental cache
  "0x1008688f1baed7ae6c21b485b1493187c4a3b5a48461317aff9e22b9d1ee409", // token, clean Scarb 2.15 (Sierra 1.7)
  "0x5a94fa5a406d2f6af31cbad90f5b80e17b8ab430bcfabbe38cfcb108d7dda9", // migration, first fix pass (unbounded pause)
  "0x2e1642317819b30e758da24bfa762c2c74d8c1de3102f45f19c85f3ee748d2a", // migration, first v3 build (late lane)
];

/// Pure guard for one class artifact: { ok, why? }. `got` = { classHash, compiledClassHash } computed from the files.
export function artifactGuard(kind, got, pins = PINNED, compiled = PINNED_COMPILED) {
  if (!(kind in pins)) return { ok: false, why: `unknown class ${kind}` };
  if (!got?.classHash) return { ok: false, why: `${kind}: no artifact` };
  if (NEVER_DECLARE.some((h) => BigInt(h) === BigInt(got.classHash))) return { ok: false, why: `${kind}: class ${got.classHash} is a superseded build (NEVER_DECLARE)` };
  if (BigInt(got.classHash) !== BigInt(pins[kind])) return { ok: false, why: `${kind}: class hash ${got.classHash} != pinned ${pins[kind]}` };
  if (!got.compiledClassHash) return { ok: false, why: `${kind}: no CASM, so no compiled class hash` };
  if (BigInt(got.compiledClassHash) !== BigInt(compiled[kind])) return { ok: false, why: `${kind}: compiled class hash ${got.compiledClassHash} != pinned ${compiled[kind]}` };
  return { ok: true };
}

/// The owner's pause key (owner decision 2026-12-11). NOT a deployed account on 2026-12-11: an undeployed address can
/// not sign, so it can neither pause nor unpause until its account is deployed. `plan` / `estimate` / `check` warn.
export const OWNER_PAUSER = "0x00396f42209A85438858640603b969b20057469f56FbAD5c1Db8b51077F6d795";
export const pauserUndeployedWarning = (p) => [
  "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
  `WARNING: the pauser ${p} has NO CLASS DEPLOYED on this chain. An undeployed address cannot sign, so it can`,
  "neither pause nor unpause. Deploy the pauser's account (and prove it can sign) before the launch.",
  "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!",
].join("\n");

export const SPACING = 19802;
export const TK = Math.log(1.000001);
export const priceRatio = (dTicks) => Math.exp(dTicks * TK);

/// Time-weighted average tick over samples [{t, tick}] sorted by time (left Riemann sum: a price holds until the next
/// sample). Returns null with fewer than two samples or zero span.
export function twapTick(samples) {
  let area = 0, span = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = samples[i].t - samples[i - 1].t;
    if (dt < 0) throw new Error("samples out of order");
    area += samples[i - 1].tick * dt;
    span += dt;
  }
  return span > 0 ? Math.round(area / span) : null;
}

export const roundToSpacing = (tick) => Math.round(tick / SPACING) * SPACING;

/// The built (strict) rule: lower of the 24 h and 7 d TWAPs, refused when spot is more than maxDevPct from the 24 h TWAP.
export function strictRule({ twap24h, twap7d, spot, maxDevPct = 15 }) {
  const base = Math.min(twap24h, twap7d);
  const open = roundToSpacing(base);
  const devPct = Math.abs(priceRatio(spot - twap24h) - 1) * 100;
  const ok = devPct <= maxDevPct;
  return {
    rule: "strict",
    status: ok ? "OK" : `REFUSED (spot ${devPct.toFixed(1)}% from the 24 h TWAP, limit ${maxDevPct}%)`,
    ok, baseTick: base, openTick: open, spotVs24hPct: +devPct.toFixed(2), openVsSpot: +priceRatio(open - spot).toFixed(4),
  };
}

/// The audit's recommended rule (M-3): min(24 h, 1 h) true time-weighted averages, refused only for a spike or a crash:
/// |spot - 1 h TWAP| > spikePct, or spot < crashFrac x the 24 h TWAP.
export function recommendedRule({ twap24h, twap1h, spot, spikePct = 15, crashFrac = 0.5 }) {
  const base = Math.min(twap24h, twap1h);
  const open = roundToSpacing(base);
  const vs1h = (priceRatio(spot - twap1h) - 1) * 100;
  const vs24 = priceRatio(spot - twap24h);
  const why = [];
  if (Math.abs(vs1h) > spikePct) why.push(`spot ${vs1h.toFixed(1)}% from the 1 h TWAP (limit ${spikePct}%)`);
  if (vs24 < crashFrac) why.push(`spot ${vs24.toFixed(3)}x the 24 h TWAP (floor ${crashFrac}x)`);
  return {
    rule: "recommended",
    status: why.length ? `REFUSED (${why.join("; ")})` : "OK",
    ok: !why.length, baseTick: base, openTick: open, spotVs1hPct: +vs1h.toFixed(2), spotVs24h: +vs24.toFixed(4),
    openVsSpot: +priceRatio(open - spot).toFixed(4),
  };
}

/// `plan` guard (M-3 point 4): the opening may not sit above spot by more than the rounding (half a spacing) nor
/// under 0.4x spot. The constructor's own band is wider ([-1,000,000, +19,802] ticks): this is the kit's stricter one.
export function planOpenGuard(openTick, spotTick) {
  const r = priceRatio(openTick - spotTick);
  if (openTick > spotTick + SPACING / 2) return { ok: false, why: `opening ${r.toFixed(4)}x spot: above spot by more than the rounding` };
  if (r < 0.4) return { ok: false, why: `opening ${r.toFixed(4)}x spot: under 0.4x spot` };
  return { ok: true, ratio: r };
}

/// The cross-check record of a snapshot: two different RPC hosts, the same root (L-4).
export function crossCheckOk(snap) {
  const c = snap.crossChecked;
  if (!c || typeof c !== "object") return { ok: false, why: "no crossChecked record (build with --rpc2)" };
  if (typeof c.rpc !== "string" || typeof c.rpc2 !== "string") return { ok: false, why: "crossChecked does not record both RPC URLs (rebuild with the current builder)" };
  let h1, h2;
  try { h1 = new URL(c.rpc).host; h2 = new URL(c.rpc2).host; } catch { return { ok: false, why: "crossChecked RPC URLs do not parse" }; }
  if (h1 === h2) return { ok: false, why: `both builds used the same host ${h1}` };
  if (BigInt(c.root) !== BigInt(snap.root)) return { ok: false, why: "crossChecked root differs from the snapshot root" };
  return { ok: true, hosts: [h1, h2] };
}

/// `check` verdict: every row PASS -> exit 0; any FAIL or UNREAD -> exit 1. There is no other state, so nothing that
/// was not read can end in an all-pass line.
export function verdict(rows) {
  const bad = rows.filter((x) => x.r !== "PASS" && x.r !== "FAIL" && x.r !== "UNREAD");
  if (bad.length) throw new Error(`unknown row state ${bad[0].r}`);
  const fails = rows.filter((x) => x.r === "FAIL").length;
  const unread = rows.filter((x) => x.r === "UNREAD").length;
  if (!rows.length) return { line: "UNREAD: no checks ran", code: 1 };
  if (fails) return { line: `${fails} FAILED${unread ? `, ${unread} UNREAD` : ""}`, code: 1 };
  if (unread) return { line: `UNREAD: ${unread} check(s) did not run, so this is NOT a pass`, code: 1 };
  return { line: "ALL READ, ALL PASS", code: 0 };
}

const hx = (v) => "0x" + BigInt(v).toString(16);
const u256 = (v) => [hx(BigInt(v) & ((1n << 128n) - 1n)), hx(BigInt(v) >> 128n)];

/// StarkpadMigrationV3 constructor calldata (MigrationParamsV3, no late lane): the order of the Cairo struct.
/// `owner` = the key that may only lengthen an open claim window (0 = never).
export function migrationCtor({ old, neu, strk, core, locker, oldPool, root, block, reserve, openMag, bidLowerMag, claimSecs, pauser, owner }) {
  if (owner === undefined) throw new Error("migrationCtor: owner (the window owner key, or 0x0) is required");
  return [old, neu, strk, core, locker, ...oldPool, root, hx(block), ...u256(reserve), hx(openMag), "0x1", hx(bidLowerMag), "0x1", hx(claimSecs), pauser, owner].map(hx);
}

// --- the claim deadline (owner decision 2026-12-11) and the bounded pause (audit M-2): the contract's constants ------
export const DAY = 86400;
/// Kit default for the initial window (the constructor allows 7..60 days).
export const DEFAULT_CLAIM_DAYS = 30;
export const MIN_CLAIM_DAYS = 7;
export const MAX_CLAIM_DAYS = 60;
/// extend_claim_window: at most this far past the current end per call.
export const MAX_EXTEND_STEP = 30 * DAY;
/// extend_claim_window: never past start + this.
export const MAX_CLAIM_WINDOW = 90 * DAY;
/// Paused time given back to the window, in total.
export const MAX_PAUSE_CREDIT = 30 * DAY;
/// From claim_until + this the sweep ignores the pause.
export const SWEEP_GRACE = 30 * DAY;

/// WindowsV3 as returned by `windows()` (12 felts, the Cairo struct's order).
export function windowsOf(r) {
  if (!Array.isArray(r) || r.length !== 12) throw new Error(`windows(): expected 12 felts, got ${r?.length}`);
  const n = r.map((x) => Number(BigInt(x)));
  return {
    start: n[0], claimUntil: n[1], paused: n[2] === 1, pausedAt: n[3], pausedTotal: n[4], sweptAt: n[5], sweptBlock: n[6],
    claimSecs: n[7], extendedBy: n[8], pauseCredit: n[9], extendCap: n[10], sweepFreeAt: n[11],
  };
}

/// The window facts `check` verifies (each { name, ok, why }).
export function windowChecks(w, claimDays) {
  return [
    { name: `window: initial length == --claim-days ${claimDays}`, ok: w.claimSecs === claimDays * DAY, why: `claim_secs ${w.claimSecs / DAY} d` },
    { name: "window: claim_until == start + claim_secs + extended_by + pause_credit", ok: w.claimUntil === w.start + w.claimSecs + w.extendedBy + w.pauseCredit, why: JSON.stringify(w) },
    { name: "window: extend cap == start + 90 d, sweep free == claim_until + 30 d", ok: w.extendCap === w.start + MAX_CLAIM_WINDOW && w.sweepFreeAt === w.claimUntil + SWEEP_GRACE, why: `cap ${w.extendCap} free ${w.sweepFreeAt}` },
    { name: "window: pause credit <= 30 d, end <= start + 120 d", ok: w.pauseCredit <= MAX_PAUSE_CREDIT && w.claimUntil <= w.start + MAX_CLAIM_WINDOW + MAX_PAUSE_CREDIT, why: `credit ${w.pauseCredit} end ${w.claimUntil}` },
  ];
}

/// The contract's own rules for `extend_claim_window(newEnd)`, in its order, against a `windowsOf` reading at `now`
/// (the caller-is-owner rule is the signer's: the kit prints who must sign). { ok, why }.
export function extendCheck(w, now, newEnd) {
  if (!Number.isInteger(newEnd) || newEnd <= 0) return { ok: false, why: "new end: a unix timestamp in seconds" };
  if (w.paused) return { ok: false, why: "paused: the pauser must unpause first (MIG3: paused)" };
  if (w.sweptAt !== 0 || now >= w.claimUntil) return { ok: false, why: "the claim window is closed: it can never be reopened (MIG3: claims closed)" };
  if (newEnd <= w.claimUntil) return { ok: false, why: "the new end is not later than the current end: the window can never be shortened (MIG3: end not later)" };
  if (newEnd - w.claimUntil > MAX_EXTEND_STEP) return { ok: false, why: `more than 30 days past the current end (${((newEnd - w.claimUntil) / DAY).toFixed(2)} d) (MIG3: over 30 days per call)` };
  if (newEnd > w.start + MAX_CLAIM_WINDOW) return { ok: false, why: `past start + 90 days (${new Date((w.start + MAX_CLAIM_WINDOW) * 1000).toISOString()}) (MIG3: past the 90-day cap)` };
  return { ok: true, addedDays: (newEnd - w.claimUntil) / DAY, totalDays: (newEnd - w.start) / DAY };
}

// --- the owner-linked addresses (owner decision 2026-12-11: they migrate at launch) ----------------------------------
/// The owner wallet and the seven addresses it funded: 211.83M of snapshot entitlement at block 19,291,330
/// (docs/STARKPAD_MIGRATION_PLAN.md 1.3, docs/listings-ready/CIRCULATING_SUPPLY.md). The amounts migrated are the
/// snapshot's, read from the snapshot file at plan / check time, never these notes.
export const OWNER_LINKED = [
  { address: "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5", note: "owner fee wallet (42.98M at the plan's block)" },
  { address: "0x0371202a36c9a01197d3f65050fcc4b34b72fdbd3d1565813078e7f1be59c498", note: "owner-funded (30.85M)" },
  { address: "0x017ab6aa41caf1c4a41f8db1fa501318f176010d591d43c6ca4da61426c0eac7", note: "owner-funded (23M)" },
  { address: "0x0183f8430c0470641c4dc7c156322f4d0a74526d07dfaa7a5deb0ad1ceaa20ee", note: "owner-funded (23M)" },
  { address: "0x03c4592dd871aedfc4854ba64ba2aef168cb8f13bf040da8782750d42daed4aa", note: "owner-funded (23M)" },
  { address: "0x0054e1fe2b21cd86c0d1dea708712cec0a83ca368fe7abba52a7c330cf861b43", note: "owner-funded (23M)" },
  { address: "0x04f0d06a5492f1b6222b0fe9a78337eb01624f0237efc9d231c90bc6d39a3bf1", note: "owner-funded (23M)" },
  { address: "0x0088ec83e7f9d68e3b2d79f06f939de0eef88712d4be8deeaa8fc34f38d30821", note: "owner-funded (23M)" },
];

const pad64 = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");

/// The snapshot entry of `address` ({ amount: bigint, proof: string[] }) or null.
export function snapshotEntry(snap, address) {
  const e = snap?.entries?.[pad64(address)];
  return e ? { amount: BigInt(e.amount), proof: e.proof.map(hx) } : null;
}

/// The two calls a snapshot holder sends to migrate `amount` of its `entitled` leaf to `recipient` (default itself):
/// old.approve(migration, amount) and migration.migrate(amount, entitled, proof, recipient).
export function migrateCalls({ oldToken, migration, holder, amount, entitled, proof, recipient }) {
  const to = recipient ?? holder;
  return [
    { contractAddress: pad64(oldToken), entrypoint: "approve", calldata: [pad64(migration), ...u256(amount)] },
    { contractAddress: pad64(migration), entrypoint: "migrate", calldata: [...u256(amount), ...u256(entitled), hx(proof.length), ...proof.map(hx), pad64(to)] },
  ];
}

/// A `check` row for one owner-linked address: PASS only when its whole leaf is claimed.
export function linkedRow(address, entry, claimed) {
  const name = `owner-linked ${address.slice(0, 10)}..${address.slice(-4)} migrated`;
  if (!entry) return { name, r: "PASS", why: "not in the snapshot: nothing to migrate" };
  if (claimed >= entry.amount) return { name, r: "PASS", why: `${claimed / 10n ** 18n} of ${entry.amount / 10n ** 18n} tokens` };
  return { name, r: "FAIL", why: `migrated ${claimed / 10n ** 18n} of ${entry.amount / 10n ** 18n} tokens: not yet migrated in full` };
}

// --- re-audit v3.1 L-4: the team-balance row of `check` -------------------------------------------------------------
/// The owner wallet holds the 350,000,000 team tokens PLUS its own migrated leaf (owner decision 2026-12-11: its leaf
/// migrates to itself inside the launch multicall). `balance` = new-token balance of the owner wallet, `ownClaimed` =
/// `claimed(owner wallet)`. PASS when the wallet holds at least team + its own migrated leaf (more = fees or transfers
/// in, reported); FAIL when it holds less (team tokens or migrated tokens have left the wallet).
export function teamRow(balance, ownClaimed, team = 350_000_000n * 10n ** 18n) {
  const want = team + ownClaimed;
  const t = (x) => `${x / 10n ** 18n}`;
  const parts = `team ${t(team)} + own migrated leaf ${t(ownClaimed)} = ${t(want)}`;
  if (balance === want) return { r: "PASS", why: parts };
  if (balance > want) return { r: "PASS", why: `${parts}; holds ${t(balance - want)} more (fees or transfers in)` };
  return { r: "FAIL", why: `${parts}; holds ${t(balance)}: ${t(want - balance)} short` };
}

// --- re-audit v3.1 M-1 / L-5: the pauser must be its own key, chosen explicitly ------------------------------------
export const PAUSER_WARNING = [
  "WARNING (re-audit v3.1 M-1 / L-5): the pauser alone can stop every claim. `migrate` refuses while paused, the window",
  "owner can not extend while paused, and only 30 paused days in total are given back to the window. A pauser that",
  "pauses and never lifts it (or lifts it after the grace) closes claims for good for every holder who has not claimed",
  "yet; from claim end + 30 days anyone can then sweep. The key is set once and can never be replaced. Use a separate",
  "cold or multisig address that is not the owner / fee wallet and not the window owner, or 0 for no pause at all.",
].join("\n");

/// The kit's pauser rule for `plan` / `estimate`. `pauserArg` is the raw `--pauser` value (undefined = not given).
/// { ok, pauser?, why?, note? }: refuses a missing value and a pauser equal to the owner / fee wallet, the marketing
/// wallet or the window owner; 0 (no pause, ever) is accepted.
export function pauserRule({ pauserArg, owner, windowOwner, feeWallets = [] }) {
  if (pauserArg === undefined || pauserArg === "" || /^--/.test(pauserArg)) {
    return { ok: false, why: "--pauser is required: a separate cold or multisig address, or 0 for no pause (re-audit v3.1 M-1 / L-5)" };
  }
  let p;
  try { p = BigInt(pauserArg); } catch { return { ok: false, why: `--pauser ${pauserArg}: not an address (or 0)` }; }
  if (p < 0n || p >= 2n ** 251n) return { ok: false, why: `--pauser ${pauserArg}: not a Starknet address` };
  if (p === 0n) return { ok: true, pauser: "0x0", note: "pauser 0: this deployment can never be paused" };
  const named = [["the owner / fee wallet", owner], ...feeWallets.map((a) => ["the fee / marketing wallet", a]), ["the window owner", windowOwner]];
  for (const [what, a] of named) {
    if (a !== undefined && a !== null && BigInt(a) !== 0n && BigInt(a) === p) {
      return { ok: false, why: `--pauser equals ${what} (${pad64(a)}): refused. One key holding both levers can pause, then run the window out on every holder who has not claimed (re-audit v3.1 M-1 / L-5)` };
    }
  }
  return { ok: true, pauser: pad64(p) };
}
