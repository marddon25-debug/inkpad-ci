#!/usr/bin/env node
// Opt-in community treasury (contracts/src/arc/community): pure rules in lib/communityTreasury.ts, the generated
// ABIs against the forge artifact, and the flag / wiring guards in the create + token pages. Offline.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const C = await import("../lib/communityTreasury.ts");
const { communityTreasuryAbi } = await import("../lib/generated/communityTreasury.abi.ts");
const { communityTreasuryFactoryAbi } = await import("../lib/generated/communityTreasuryFactory.abi.ts");
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");

const A = "0x1111111111111111111111111111111111111111", B = "0x2222222222222222222222222222222222222222";
const TR = "0x3333333333333333333333333333333333333333", ME = "0x4444444444444444444444444444444444444444";

test("flag is off unless NEXT_PUBLIC_ARC_COMMUNITY_TREASURY=1 AND a factory is configured", () => {
  assert.equal(C.CT_ON, false);
  const src = read("../lib/communityTreasury.ts");
  assert.match(src, /process\.env\.NEXT_PUBLIC_ARC_COMMUNITY_TREASURY === "1"/);
  assert.match(src, /CT_FLAG && CT_FACTORY !== null/);
});

test("default config is inside the contract's bounds and matches the forge test config", () => {
  assert.equal(C.ctConfigError(C.CT_DEFAULT_CONFIG), null);
  assert.deepEqual(C.CT_DEFAULT_CONFIG, { votingDelay: 86400, votingPeriod: 259200, timelock: 172800, executionWindow: 604800, quorumBps: 300, proposalThresholdBps: 50, maxSpendBps: 2500 });
  assert.match(C.ctConfigError({ ...C.CT_DEFAULT_CONFIG, timelock: 3600 }), /timelock/);
  assert.match(C.ctConfigError({ ...C.CT_DEFAULT_CONFIG, quorumBps: 50 }), /quorumBps/);
  assert.match(C.ctConfigError({ ...C.CT_DEFAULT_CONFIG, maxSpendBps: 10001 }), /maxSpendBps/);
  // the mirrored bounds equal the Solidity constants
  const sol = existsSync(new URL("../../contracts/src/arc/community/CommunityTreasury.sol", import.meta.url))
    ? read("../../contracts/src/arc/community/CommunityTreasury.sol") : null;
  assert.ok(sol, "contract source present");
  for (const [k, v] of [["MIN_QUORUM_BPS", 100], ["MAX_QUORUM_BPS", "2_000"], ["MAX_PROPOSAL_THRESHOLD_BPS", 500], ["MIN_MAX_SPEND_BPS", 500]]) {
    assert.match(sol, new RegExp(`${k} = ${v};`));
  }
});

test("disclosure fits the contract (280 bytes / 512 for the link, https/ipfs/ar only)", () => {
  const ok = { creatorName: "J.Y.", creatorRole: "founder", bundleNote: "listings", uri: "ipfs://bafy" };
  assert.equal(C.ctDisclosureError(ok), null);
  assert.equal(C.ctDisclosureError({ creatorName: "", creatorRole: "", bundleNote: "", uri: "" }), null);
  assert.match(C.ctDisclosureError({ ...ok, creatorName: "é".repeat(141) }), /280 bytes/); // 282 bytes, 141 chars
  assert.match(C.ctDisclosureError({ ...ok, uri: "javascript:alert(1)" }), /https/);
  assert.deepEqual(C.ctDisclosureTrim({ creatorName: " a ", creatorRole: "b ", bundleNote: " c", uri: " https://x " }), { creatorName: "a", creatorRole: "b", bundleNote: "c", uri: "https://x" });
});

test("treasury goes first in the launchAndBundle recipients, never doubles as a burner", () => {
  const legs = [{ to: A, usdc: 10_000_000n }, { to: B, usdc: 5_000_000n }];
  const r = C.ctBundleRecipients(legs, TR, 50_000_000n);
  assert.deepEqual(r.recipients, [TR, A, B]);
  assert.deepEqual(r.usdcAmounts, [50_000_000n, 10_000_000n, 5_000_000n]);
  assert.deepEqual(C.ctBundleRecipients([], TR, 1n).recipients, [TR]); // treasury-only bundle
  assert.throws(() => C.ctBundleRecipients([{ to: TR, usdc: 1n }], TR, 1n), /cannot also be a bundle wallet/);
  assert.throws(() => C.ctBundleRecipients(legs, TR, 0n), /above zero/);
  assert.equal(C.ctUsdcUnits("12.5"), 12_500_000n);
  assert.throws(() => C.ctUsdcUnits("1.0000001"), /6 decimals/);
});

test("every bundle wallet is declared an insider (deduped, creator left to the contract)", () => {
  assert.deepEqual(C.ctInsiders([{ to: A }, { to: B }, { to: A }, { to: ME }], ME), [A, B]);
});

test("state machine mirrors CommunityTreasury.state() at every boundary", () => {
  const p = { id: 0, kind: 0, executed: false, canceled: false, proposer: ME, payee: A, snapshot: 100, voteEnd: 200, eta: 300, expiresAt: 400, amount: 1n, minUsdcOut: 1n, quorumVotes: 30n, forVotes: 40n, againstVotes: 10n };
  assert.equal(C.ctState(p, 100), "Pending"); // votes only strictly after the snapshot
  assert.equal(C.ctState(p, 101), "Active");
  assert.equal(C.ctState(p, 200), "Active");
  assert.equal(C.ctState(p, 201), "Queued");
  assert.equal(C.ctState(p, 300), "Executable");
  assert.equal(C.ctState(p, 400), "Executable");
  assert.equal(C.ctState(p, 401), "Expired");
  assert.equal(C.ctState({ ...p, forVotes: 29n }, 300), "Defeated"); // no quorum
  assert.equal(C.ctState({ ...p, againstVotes: 40n }, 300), "Defeated"); // tie defeats
  assert.equal(C.ctState({ ...p, canceled: true }, 300), "Canceled");
  assert.equal(C.ctState({ ...p, executed: true, canceled: true }, 300), "Executed");
  assert.deepEqual(C.ctNextDeadline(p, 150), { label: "Voting closes", at: 200 });
  assert.equal(C.ctNextDeadline(p, 500), null);
  assert.deepEqual(C.ctTally(p), { quorum: 1, forPct: 80, passing: true });
  assert.equal(C.CT_STATE.length, 8);
});

test("plain-language summary names the payee and flags the creator as payee", () => {
  const f = (v) => String(v);
  assert.equal(C.ctDescribe({ kind: 0, amount: 5n, minUsdcOut: 2n, payee: A }, "$X", ME, f, f), `Sell 5 $X for at least 2 USDC, proceeds to ${A}`);
  assert.match(C.ctDescribe({ kind: 2, amount: 5n, minUsdcOut: 0n, payee: ME }, "$X", ME, f, f), /\(the creator\)/);
  assert.equal(C.ctDuration(86400 * 3), "3 d");
  assert.equal(C.ctDuration(7200), "2 h");
});

test("generated ABIs carry every call the client makes, and match the forge artifact when built", () => {
  const fns = new Set(communityTreasuryAbi.filter((x) => x.type === "function").map((x) => x.name));
  for (const n of ["token", "creator", "disclosure", "config", "insiderList", "ownedTokens", "ownedUsdc", "totalLocked", "proposalCount", "getProposal", "lockedOf", "unlockableAt", "rewardsOf", "isInsider", "hasVoted", "bind", "lock", "unlock", "claimRewards", "castVote", "execute", "cancel", "propose"]) {
    assert.ok(fns.has(n), `treasury ABI has ${n}`);
  }
  // no admin / rescue surface exists at all
  for (const n of ["owner", "rescue", "sweep", "withdraw", "setConfig", "upgradeTo", "pause"]) assert.ok(!fns.has(n), `no ${n}`);
  assert.ok(communityTreasuryAbi.some((x) => x.type === "event" && x.name === "ProposalCreated"));
  const f = new Set(communityTreasuryFactoryAbi.filter((x) => x.type === "function").map((x) => x.name));
  for (const n of ["create", "treasuryOf", "onBind", "isLauncher"]) assert.ok(f.has(n), `factory ABI has ${n}`);
  const art = new URL("../../contracts/out-v4/CommunityTreasury.sol/CommunityTreasury.json", import.meta.url);
  if (existsSync(art)) assert.deepEqual(JSON.parse(readFileSync(art, "utf8")).abi, JSON.parse(JSON.stringify(communityTreasuryAbi)));
});

test("wiring: create page gates the opt-in on the flag + atomic launcher; token page shows the card", () => {
  const create = read("../app/(site)/create/page.tsx");
  assert.match(create, /\{CT_ON && arcDyn && arcBundleOn && \(/);
  assert.match(create, /if \(CT_ON && ctOn && arcDyn && arcBundle\?\.ctUsdc\)/);
  assert.match(create, /ctBundleRecipients\(arcBundle\.legs, ctTreasury, arcBundle\.ctUsdc\)/);
  assert.match(create, /bindTreasury\(ctTreasury as Address, r\.token as Address\)/);
  assert.match(create, /if \(!arcDyn && ctOn\) setCtOn\(false\)/);
  const page = read("../app/(site)/token/[address]/TokenPageClient.tsx");
  assert.match(page, /<CommunityTreasuryCard token=\{token\.address\}/);
  const card = read("../components/arc/CommunityTreasuryCard.tsx");
  assert.match(card, /creator-funded · holder-controlled/);
  assert.doesNotMatch(card + create, /Pad/);
});

test("executor floor: bisection finds the live payout; floor never drops below the vote", async () => {
  const live = 198_123_456n;
  let probes = 0;
  const ok = async (m) => { probes++; return m <= live; };
  const got = await C.ctBisectMax(ok, 100_000_000n);
  assert.ok(got <= live && live - got <= live / 1000n + 1n, `got ${got}`);
  assert.ok(probes < 60, `probes ${probes}`);
  await assert.rejects(C.ctBisectMax(async (m) => m <= 50n, 100n), /below the voted floor/);
  assert.equal(C.ctSaleFloor(200_000_000n, 100_000_000n, 50), 199_000_000n);
  assert.equal(C.ctSaleFloor(100_000_000n, 100_000_000n, 50), 100_000_000n); // clamps to the vote
  const page = read("../app/(site)/token/[address]/treasury/page.tsx");
  assert.match(page, /executeAtLive\(s, p\)/);
});
