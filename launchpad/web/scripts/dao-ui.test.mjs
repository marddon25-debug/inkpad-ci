#!/usr/bin/env node
// THE PLATFORM-DAO PAGES' RULES (lib/dao/ui.ts, lib/dao/config.ts, scripts/sync-dao.mjs):
// fee split → percentages, the staking stream, epoch status from timestamps, claim
// aggregation into one claimMany, the referral bind offer, and the deployment table.
// Offline: no node, wallet, secret or network connection is used.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ui = await import("../lib/dao/ui.ts");
const cfg = await import("../lib/dao/config.ts");
const { buildTree, verifyProof } = await import("../lib/dao/epoch.ts");
const sync = await import("./sync-dao.mjs");

const A = "0x00000000000000000000000000000000000000a1";
const B = "0x00000000000000000000000000000000000000b2";
const USDC = "0x3600000000000000000000000000000000000000";
const ARCP = "0x00000000000000000000000000000000000000c3";

// ── amounts ──

test("fmtUnits rounds down, groups thousands, and never shows dust as zero", () => {
  assert.equal(ui.fmtUnits(1_234_567_890n, 6), "1,234.5678");
  assert.equal(ui.fmtUnits(1_000_000n, 6), "1");
  assert.equal(ui.fmtUnits(0n, 6), "0");
  assert.equal(ui.fmtUnits(1n, 6), "<0.0001");
  assert.equal(ui.fmtUnits(1n, 18, 2), "<0.01");
  assert.equal(ui.fmtUnits(1_999_999n, 6, 2), "1.99"); // down, never up to 2
  assert.equal(ui.fmtUnits(10n ** 27n, 18, 0), "1,000,000,000");
});

test("parseAmount is exact or refuses", () => {
  assert.equal(ui.parseAmount("1.5", 6), 1_500_000n);
  assert.equal(ui.parseAmount("1,000", 18), 1000n * 10n ** 18n);
  assert.equal(ui.parseAmount(".25", 6), 250_000n);
  assert.equal(ui.parseAmount("1.0000001", 6), null); // would have to round
  assert.equal(ui.parseAmount("0", 6), null);
  assert.equal(ui.parseAmount("", 6), null);
  assert.equal(ui.parseAmount("-1", 6), null);
  assert.equal(ui.parseAmount("1e6", 6), null);
});

// ── fee split ──

test("the default split reads as shares of the fee and of the trade", () => {
  const { parts, ok } = ui.splitParts([3000, 2000, 1000, 500, 2000, 1500]);
  assert.equal(ok, true);
  assert.deepEqual(parts.map((p) => p.key), ["creator", "holders", "referrer", "airdrop", "stakers", "treasury"]);
  assert.deepEqual(parts.map((p) => p.pctOfFee), [30, 20, 10, 5, 20, 15]);
  assert.deepEqual(parts.map((p) => p.pctOfTrade), [0.3, 0.2, 0.1, 0.05, 0.2, 0.15]);
  assert.equal(parts.reduce((s, p) => s + p.pctOfFee, 0), 100);
});

test("a split that does not add up to 100% is flagged, not drawn", () => {
  assert.equal(ui.splitParts([3000, 2000, 1000, 500, 2000, 1000]).ok, false);
  assert.equal(ui.splitParts([1, 2, 3]).ok, false);
  assert.equal(ui.splitParts([10000, 0, 0, 0, 0, 0]).ok, true); // the router enforces caps, the UI only the sum
  assert.equal(ui.splitParts([3000n, 2000n, 1000n, 500n, 2000n, 1500n]).ok, true); // bigint tuple too
});

// ── staking ──

test("stream per year is rate x 365d / 1e18, and zero once the period is over", () => {
  // 7,000 USDC notified over 7 days = 1,000 USDC/day
  const rateX18 = (7_000n * 10n ** 6n * 10n ** 18n) / (7n * 86400n);
  const yr = ui.streamPerYear(rateX18, 2_000n, 1_000n);
  assert.ok(yr > 364_999n * 10n ** 6n && yr <= 365_000n * 10n ** 6n, String(yr));
  assert.equal(ui.streamPerYear(rateX18, 1_000n, 1_000n), 0n);
  assert.equal(ui.streamPerYear(0n, 2_000n, 1_000n), 0n);
});

test("stream share is pro-rata of the stream, zero with nobody staked", () => {
  const E18 = 10n ** 18n;
  assert.equal(ui.streamShare(1_000_000n, 10_000n * E18, 1_000n * E18), 100_000n);
  assert.equal(ui.streamShare(1_000_000n, 0n, 1_000n * E18), 0n);
});

test("cooldown: none / cooling / ready", () => {
  assert.equal(ui.cooldownState(0n, 0n, 100n), "none");
  assert.equal(ui.cooldownState(5n, 200n, 100n), "cooling");
  assert.equal(ui.cooldownState(5n, 100n, 100n), "ready");
});

// ── governor ──

test("proposal state names follow OpenZeppelin's enum", () => {
  assert.equal(ui.proposalStateName(0), "Pending");
  assert.equal(ui.proposalStateName(1n), "Active");
  assert.equal(ui.proposalStateName(5), "Queued");
  assert.equal(ui.proposalStateName(7), "Executed");
  assert.equal(ui.proposalStateName(8), "Unknown");
  assert.equal(ui.proposalStateName(undefined), "Unknown");
});

test("quorum counts for + abstain, never against", () => {
  assert.deepEqual(ui.quorumProgress(60n, 40n, 100n), { bps: 10_000, met: true });
  assert.deepEqual(ui.quorumProgress(25n, 0n, 100n), { bps: 2_500, met: false });
  assert.deepEqual(ui.quorumProgress(500n, 0n, 100n), { bps: 10_000, met: true });
  assert.deepEqual(ui.quorumProgress(5n, 0n, 0n), { bps: 0, met: false });
});

test("proposal titles and block ranges", () => {
  assert.equal(ui.proposalTitle("\n# Lower the creator share\n\nbody"), "Lower the creator share");
  assert.equal(ui.proposalTitle(""), "(untitled proposal)");
  assert.deepEqual(ui.blockRanges(10n, 25n, 10n), [[10n, 19n], [20n, 25n]]);
  assert.deepEqual(ui.blockRanges(10n, 10n, 9000n), [[10n, 10n]]);
  assert.deepEqual(ui.blockRanges(11n, 10n, 5n), []);
});

// ── epochs ──

test("epoch status from timestamps: challenge → claimable → expired, claimed and vetoed win", () => {
  const e = { claimableAt: 100n, expiresAt: 200n, vetoed: false, swept: false };
  assert.equal(ui.epochStatus(e, false, 99n), "challenge");
  assert.equal(ui.epochStatus(e, false, 100n), "claimable"); // contract: block.timestamp < claimableAt reverts
  assert.equal(ui.epochStatus(e, false, 199n), "claimable");
  assert.equal(ui.epochStatus(e, false, 200n), "expired"); // contract: >= expiresAt reverts
  assert.equal(ui.epochStatus({ ...e, swept: true }, false, 150n), "expired");
  assert.equal(ui.epochStatus({ ...e, vetoed: true }, false, 50n), "vetoed");
  assert.equal(ui.epochStatus({ ...e, vetoed: true }, false, 150n), "vetoed");
  assert.equal(ui.epochStatus(e, true, 150n), "claimed");
  assert.equal(ui.epochStatus(e, true, 500n), "claimed");
});

test("a real epoch file round-trips: the account's leaf is found case-insensitively and verifies", () => {
  const tree = buildTree(new Map([[A, 700n], [B, 300n]]));
  const file = ui.parseEpochFile({ id: 0, chainId: 5042002, asset: USDC, root: tree.root, total: "1000", claims: tree.claims });
  assert.ok(file);
  const c = ui.claimInFile(file, A.toUpperCase().replace("0X", "0x"));
  assert.equal(c.amount, 700n);
  assert.equal(verifyProof(tree.root, A, c.amount, c.proof), true);
  assert.equal(ui.claimInFile(file, "0x00000000000000000000000000000000000000ff"), null);
  assert.equal(ui.parseEpochFile({ id: 0, chainId: 1, root: "0x12", claims: {} }), null);
  assert.equal(ui.parseEpochFile(null), null);
});

test("claim aggregation: only claimable rows go into claimMany, in id order; totals by asset and status", () => {
  const p = ["0x" + "11".repeat(32)];
  const rows = [
    { id: 3, asset: USDC, status: "claimable", amount: 30n, proof: p, claimableAt: 0n, expiresAt: 0n },
    { id: 1, asset: USDC, status: "claimable", amount: 10n, proof: p, claimableAt: 0n, expiresAt: 0n },
    { id: 2, asset: USDC, status: "challenge", amount: 20n, proof: p, claimableAt: 0n, expiresAt: 0n },
    { id: 4, asset: ARCP, status: "claimable", amount: 5n, proof: p, claimableAt: 0n, expiresAt: 0n },
    { id: 0, asset: USDC, status: "claimed", amount: 7n, proof: p, claimableAt: 0n, expiresAt: 0n },
    { id: 5, asset: USDC, status: "expired", amount: 9n, proof: p, claimableAt: 0n, expiresAt: 0n },
  ];
  const b = ui.aggregateClaims(rows);
  assert.deepEqual(b.ids, [1n, 3n, 4n]);
  assert.deepEqual(b.amounts, [10n, 30n, 5n]);
  assert.equal(b.proofs.length, 3);
  assert.equal(b.byAsset[USDC.toLowerCase()].total, 40n);
  assert.equal(b.byAsset[ARCP.toLowerCase()].total, 5n);
  assert.deepEqual(b.totals[USDC.toLowerCase()], { claimed: 7n, claimable: 40n, challenge: 20n, expired: 9n });
  assert.deepEqual(ui.aggregateClaims([]).ids, []);
});

// ── referrals ──

test("bind is offered only for an unbound wallet with a valid, non-self, non-cyclic stored ref", () => {
  const Z = "0x0000000000000000000000000000000000000000";
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: Z, stored: B, storedRefReferrer: Z }), { ok: true, referrer: B });
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: B, stored: B }), { ok: false, reason: "already-bound" });
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: Z, stored: "" }), { ok: false, reason: "no-stored-ref" });
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: Z, stored: "not-an-address" }), { ok: false, reason: "no-stored-ref" });
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: Z, stored: A.toUpperCase().replace("0X", "0x") }), { ok: false, reason: "self" });
  assert.deepEqual(ui.bindOffer({ account: A, onchainReferrer: Z, stored: B, storedRefReferrer: A }), { ok: false, reason: "cycle" });
  assert.deepEqual(ui.bindOffer({ stored: B }), { ok: false, reason: "no-account" });
});

test("durations", () => {
  assert.equal(ui.fmtDuration(7 * 86400), "7d");
  assert.equal(ui.fmtDuration(2 * 86400 + 4 * 3600), "2d 4h");
  assert.equal(ui.fmtDuration(3 * 3600 + 12 * 60), "3h 12m");
  assert.equal(ui.fmtDuration(45n), "45s");
});

// ── deployment table ──

const full = (chainId) => ({
  chainId, fromBlock: 123, base: USDC, padToken: ARCP,
  staking: "0x0000000000000000000000000000000000000d01", governor: "0x0000000000000000000000000000000000000d02",
  timelock: "0x0000000000000000000000000000000000000d03", feeRouter: "0x0000000000000000000000000000000000000d04",
  referrals: "0x0000000000000000000000000000000000000d05", epochDistributor: "0x0000000000000000000000000000000000000d06",
  treasuryVesting: "0x0000000000000000000000000000000000000d07",
});

test("sync-dao and the config module agree on chain keys", () => {
  assert.deepEqual({ ...sync.DAO_CHAIN_KEYS }, { ...cfg.DAO_CHAIN_KEYS });
});

test("sync-dao keys entries by chain and refuses malformed ones", () => {
  const t = sync.buildDaoTable([{ file: "dao-5042002.json", json: full(5042002) }]);
  assert.deepEqual(Object.keys(t), ["arc-testnet"]);
  assert.throws(() => sync.buildDaoTable([{ file: "dao-5042.json", json: full(5042002) }]), /does not match/);
  assert.throws(() => sync.buildDaoTable([{ file: "dao-1.json", json: full(1) }]), /no key/);
  assert.throws(() => sync.buildDaoTable([{ file: "dao-5042002.json", json: { ...full(5042002), governor: "" } }]), /governor/);
});

test("parseDao accepts a full entry and rejects a partial or misfiled one", () => {
  const d = cfg.parseDao("arc-testnet", full(5042002));
  assert.equal(d.chainKey, "arc-testnet");
  assert.equal(d.fromBlock, 123);
  assert.equal(d.treasuryVesting, "0x0000000000000000000000000000000000000d07");
  assert.equal(d.teamVesting, undefined);
  assert.equal(cfg.parseDao("arc-mainnet", full(5042002)), null); // filed under the wrong chain
  assert.equal(cfg.parseDao("arc-testnet", { ...full(5042002), staking: "0x0000000000000000000000000000000000000000" }), null);
  assert.equal(cfg.parseDao("arc-testnet", undefined), null);
});

test("a chain with no generated entry is 'not deployed'", () => {
  assert.equal(cfg.daoFor("base-mainnet"), null);
  for (const k of cfg.daoChainKeys()) assert.ok(cfg.daoFor(k));
});
