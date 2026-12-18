import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { ARC_V3_RELEASE as release } from "../lib/arcV3Release.ts";

test("V3 release remains explicitly undeployed and unapproved", () => {
  assert.equal(release.kind, "arc-v3-release"); assert.equal(release.chain.chainId, 5042);
  assert.equal(release.release.status, "not-deployed"); assert.equal(release.release.deployment, null);
  assert.equal(release.release.approvedFeePolicy, null);
  for (const key of ["writeEnabled", "mainnetReleased", "auditApproved"]) assert.equal(release.release[key], false);
  assert.match(release.release.sourceBoundary, /V3 source accepts Arc mainnet\/testnet/);
});
test("V3 infrastructure is third-party infrastructure, not our deployment", () => {
  assert.equal(release.infrastructure.venue, "Uniswap V3");
  assert.equal(release.infrastructure.factory.toLowerCase(), "0xf0db7b58379503491d857db50ac9ece64c653918");
  assert.equal(release.infrastructure.thirdPartyInfrastructureOnly, true);
  assert.equal(release.infrastructure.sharedBalance, true); assert.equal(release.infrastructure.quoteDecimals, 6);
  assert.equal(release.infrastructure.nativeDecimals, 18); assert.equal(release.infrastructure.nativeDepositEnabled, false);
});
test("V3 range, LP custody and fee semantics cannot inherit V4 claims", () => {
  assert.equal(release.draft.rangeKind, "bounded-end-cap"); assert.equal(release.draft.feeTier, 10000);
  assert.equal(release.draft.tickSpacingVerified, false); assert.equal(release.draft.orderingVerified, false);
  assert.equal(release.draft.exportIsTransaction, false); assert.equal(release.draft.writeEnabled, false);
  assert.match(release.draft.openingPolicy, /full fill or revert/);
  assert.equal(release.liquidity.lock.minimumSeconds, 7776000); assert.equal(release.liquidity.lock.ownerCanExtend, true);
  assert.equal(release.liquidity.lock.permanent, false);
  assert.equal(release.liquidity.burn.principalAccessible, false); assert.equal(release.liquidity.burn.positionFeesAccessible, false);
  assert.equal(release.tax.premiumPlatformAllocationBps, 10000); assert.equal(release.tax.independentBuySellRates, false);
  assert.match(release.tax.sellEnforcement, /bypass/); assert.match(release.tax.premiumDecay, /Time alone does not guarantee/);
});
test("recorded V3 component success is not a deployed wallet or audit proof", () => {
  assert.equal(release.evidence.mainnetDeploymentProof, false); assert.equal(release.evidence.baseline.passed, true);
  assert.equal(release.evidence.baseline.blockNumber, 21004810); assert.equal(release.evidence.baseline.lpCustody, "burn");
  assert.equal(release.evidence.taxedMatrix.scenarios, 4); assert.equal(release.evidence.taxedMatrix.passed, true);
  assert.equal(release.evidence.taxedMatrix.maturedLockProven, false); assert.equal(release.evidence.taxedMatrix.timedPremiumDecayProven, false);
  assert.match(release.evidence.taxedMatrix.stressPolicy, /not an approved/);
  assert.ok(release.evidence.limitations.some(s => /Synthetic/.test(s)));
  assert.ok(release.gates.some(s => /Independent security review/.test(s)));
  assert.ok(release.gates.some(s => /matured-lock/.test(s)));
});
test("V3 release GET is no-store with no write handler or RPC dependency", async () => {
  const code = await readFile(new URL("../app/api/arc/v3/release/route.ts", import.meta.url), "utf8");
  assert.match(code, /export function GET\(/); assert.match(code, /"Cache-Control": "no-store"/);
  assert.doesNotMatch(code, /export (?:async )?function (?:POST|PUT|PATCH|DELETE)/);
  assert.doesNotMatch(code, /writeContract|sendTransaction|createPublicClient|process\.env|fetch\(/);
});
test("new read-only integration and locker proof cannot activate mainnet", () => {
  assert.equal(release.markets.status, "not-deployed"); assert.equal(release.markets.liveRpcAdapterActive, false); assert.equal(release.markets.persistentIndex, false);
  assert.equal(release.draft.parameterFingerprintIsAuthorization, false);
  assert.equal(release.liquidity.beneficiaryGuard.selfAssignmentRejectedInCurrentSource, true);
  assert.equal(release.liquidity.beneficiaryGuard.versionMarkerProvesGuard, false); assert.equal(release.liquidity.beneficiaryGuard.existingDeployedLockersRepaired, false);
  assert.equal(release.evidence.taxedMatrix.currentSourceIncludesBeneficiaryGuard, true); assert.deepEqual(release.evidence.taxedMatrix.blockNumbers, [21009254, 21009272, 21009288, 21009326]);
  assert.equal(release.evidence.baseline.historicalBeforeBeneficiaryGuard, true); assert.match(release.evidence.localAdversarial.scope, /Local\/mock/);
  assert.equal(release.evidence.fullContractSuite.parallelClean, true); assert.equal(release.evidence.fullContractSuite.serialPassed, 502);
  assert.equal(release.evidence.fullContractSuite.parallelRunsPassed, 3); assert.equal(release.release.writeEnabled, false);
});
test("draft studio exposes V3/V4 choices with a separate release-gated wallet action", async () => {
  const studio = await readFile(new URL("../components/arc/ArcV3Studio.tsx", import.meta.url), "utf8");
  const nav = await readFile(new URL("../components/arc/ArcVenueNav.tsx", import.meta.url), "utf8");
  assert.match(studio, /ArcVenueNav active="v3"/); assert.match(nav, /['"]\/arc\/v3['"]/); assert.match(nav, /['"]\/arc\/launch['"]/);
  assert.doesNotMatch(studio, /from ["'][^"']*(?:wagmi|client\/arcLaunch)|fetch\(|writeContract|sendTransaction/);
  assert.match(studio, /setReviewed\(null\)/); assert.match(studio, /ARC_V3_DRAFT_STORAGE_KEY/);
  assert.match(studio, /<ArcV3LaunchAction input=\{input\} reviewed=\{reviewed\}/);
});
test("implemented wallet and persistence boundaries do not advertise an active release", () => {
  assert.equal(release.walletExecution.selectedPolicy, null); assert.equal(release.walletExecution.writeEnabled, false);
  assert.equal(release.walletExecution.explicitPerCallReview, true); assert.equal(release.walletExecution.unknownSubmissionRecovery, true);
  assert.equal(release.markets.atomicStoreAdapterImplemented, true); assert.equal(release.markets.eventIngestionActive, false);
  assert.equal(release.markets.persistentIndex, false); assert.match(release.walletExecution.scope, /offline/);
});
