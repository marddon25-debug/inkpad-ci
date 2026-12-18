import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { ARC_RELEASE as release } from "../lib/arcRelease.ts";

// Run with Node's --experimental-strip-types. These tests pin recorded release
// boundaries; they are not live RPC probes, contract tests or release approvals.
test("own deployment and every mainnet activation gate remain closed", () => {
  assert.equal(release.release.status, "candidate-not-deployed");
  assert.equal(release.release.ownDeployment, null);
  for (const flag of ["writeEnabled", "externalAuditApproved", "mainnetReleaseApproved", "thirdPartyExecutionEnabled"]) {
    assert.equal(release.release[flag], false, flag);
  }
  assert.equal(release.release.factoryLocalOnly, true);
  assert.equal(release.release.factoryAllowedChainId, 31337);
  assert.notEqual(release.release.factoryAllowedChainId, release.chain.chainId);
});

test("Arc quote and native USDC interfaces cannot become two balances or a wrapper", () => {
  assert.equal(release.chain.key, "arc-mainnet");
  assert.equal(release.chain.chainId, 5042);
  assert.equal(release.chain.gasSymbol, "USDC");
  assert.equal(release.chain.quoteSymbol, "USDC");
  assert.equal(release.chain.nativeDecimals, 18);
  assert.equal(release.chain.quoteDecimals, 6);
  assert.equal(release.chain.quoteAddress, "0x3600000000000000000000000000000000000000");
  assert.equal(release.chain.wrapperSupported, false);
  assert.match(release.chain.balanceModel, /one underlying USDC balance/i);
  assert.match(release.chain.balanceModel, /truncates 12/);
  assert.equal(release.market.quoteScope, "ERC-20 USDC only");
});

test("four swap modes preserve exact leg, tax asset and net-user protection", () => {
  assert.deepEqual(release.taxModes.map(({ side, mode, exact, taxAsset, protection }) => ({ side, mode, exact, taxAsset, protection })), [
    { side: "Buy", mode: "Exact input", exact: "USDC paid", taxAsset: "Launch token", protection: "Minimum net tokens" },
    { side: "Buy", mode: "Exact output", exact: "Tokens received", taxAsset: "USDC", protection: "Maximum total USDC" },
    { side: "Sell", mode: "Exact input", exact: "Tokens paid", taxAsset: "USDC", protection: "Minimum net USDC" },
    { side: "Sell", mode: "Exact output", exact: "USDC received", taxAsset: "Launch token", protection: "Maximum total tokens" },
  ]);
  for (const mode of release.taxModes) {
    assert.match(mode.outcome, mode.mode === "Exact input" ? /gross .+ − tax/ : /pool input \+ tax/);
  }
  assert.equal(new Set(release.taxModes.map(mode => `${mode.side}:${mode.mode}`)).size, 4);
  assert.equal(release.market.taxFormula, "floor(abs(core unspecified delta) × taxBps / 10,000)");
  assert.deepEqual(release.market.wrapperSwapModes, ["exact-input"]);
  assert.match(release.market.exactOutputScope, /external test routers only/);
  assert.match(release.market.exactOutputScope, /not implemented in the market wrapper/);
  assert.match(release.market.partialFillPolicy, /partial fills/);
  assert.match(release.market.partialFillPolicy, /not a guarantee of full execution/);
});

test("pool terms and candidate limits do not silently become Argus parity", () => {
  assert.equal(release.market.poolFee, 10000);
  assert.equal(release.market.poolFeePercent, "1%");
  assert.equal(release.market.tickSpacing, 200);
  assert.equal(release.market.buyTaxBpsMax, 1000);
  assert.equal(release.market.sellTaxBpsMax, 1000);
  assert.match(release.market.lpCustody, /direct PoolManager/);
  assert.match(release.market.lpCustody, /not an NFT/);
  assert.deepEqual(release.notImplemented, ["Holder dividends", "Buyback and burn", "Auto-liquidity", "Opening surcharge"]);
  assert.match(release.market.platformAllocation, /not approved/i);
});

test("local tests and decoder evidence cannot complete the Arc release checklist", () => {
  assert.equal(release.gates.find(gate => gate.id === "candidate")?.status, "local-tested");
  for (const id of ["integration", "audit", "operator", "canary"]) {
    assert.equal(release.gates.find(gate => gate.id === id)?.status, "pending", id);
  }
  assert.equal(release.gates.find(gate => gate.id === "native-lifecycle")?.status, "simulation-passed");
  assert.match(release.gates.find(gate => gate.id === "native-lifecycle")?.detail ?? "", /factory, live wallets and deployed lifecycle are not proven/);
  assert.equal(release.indexer.status, "local-tested");
  assert.equal(release.indexer.liveIndexEnabled, false);
  assert.ok(Number.isSafeInteger(release.indexer.testCount) && release.indexer.testCount > 0);
  assert.match(release.indexer.scope, /local-fixture/i);
  assert.match(release.indexer.scope, /no live registry ingestion or persistent indexing/i);
  // Root supplies the final aggregate after its independent run; null is honest
  // while verification is unfinished. Counts are deliberately not hardcoded here.
  if (release.release.localTests !== null) {
    for (const count of [release.release.localTests.passed, release.release.localTests.failed]) {
      assert.ok(Number.isSafeInteger(count) && count >= 0);
    }
    assert.ok(release.release.localTests.scope.trim().length > 0);
    assert.match(release.release.localTests.scope, /mock six-decimal USDC/i);
    assert.match(release.release.localTests.scope, /not an Arc-node proof or audit/i);
  }
});

test("real-node evidence is scoped to components and cannot authorize deployment", async () => {
  const simulation = release.nativeSimulation;
  assert.equal(simulation.status, "component-proof-passed");
  assert.equal(simulation.chainId, 5042);
  assert.deepEqual(simulation.currencyOrderings, [0, 1]);
  assert.equal(simulation.swapModesPerOrdering, 4);
  for (const key of ["canonicalUsdcOverridden", "canonicalPoolManagerOverridden", "factoryTested", "broadcast"]) assert.equal(simulation[key], false);
  assert.match(simulation.scope, /Not a deployed-factory, wallet or canary proof/);
  const evidence = JSON.parse(await readFile(new URL(`../../${simulation.evidenceFile}`, import.meta.url), "utf8"));
  assert.equal(evidence.liveExecutionVerified, true);
  assert.equal(evidence.factoryTested, false);
  assert.equal(evidence.mainnetReleaseApproved, false);
  assert.equal(evidence.runs.length, 2);
  assert.deepEqual(simulation.executionBlocks, ["21002099", "21002126"]);
  for (const [index, run] of evidence.runs.entries()) {
    assert.equal(run.factoryTested, false);
    assert.equal(run.mainnetReleaseApproved, false);
    assert.equal(run.liveExecutionVerified, true);
    assert.equal(run.report.chainId, "5042");
    assert.equal(run.report.blockNumber, simulation.executionBlocks[index]);
    assert.equal(Date.parse(run.blockTime), Date.parse(simulation.recordedAt[index]));
    assert.equal(run.report.modeTrades.length, 4);
    assert.equal(new Set(run.report.modeTrades.map(mode => `${mode.buy}:${mode.exactInput}`)).size, 4);
  }
});

test("draft preparation and market snapshots do not imply live transaction integration", () => {
  assert.equal(release.preparation.status, "draft-only");
  assert.equal(release.preparation.writeEnabled, false);
  assert.equal(release.preparation.orderingVerified, false);
  assert.match(release.preparation.scope, /No address prediction, executable quote or transaction/);
  assert.equal(release.indexer.endpointStatus, "not-deployed");
  assert.match(release.indexer.coverage, /not full trading history/);
});

test("both recorded bridge directions stay disabled despite Arc chain discovery", () => {
  assert.equal(release.crossChain.status, "blocked-provider-route-unverified");
  assert.equal(release.crossChain.writeEnabled, false);
  assert.deepEqual(release.crossChain.directions, { toArc: "quote-rejected", fromArc: "quote-rejected" });
  assert.equal(release.crossChain.lifi.chainListed, true);
  assert.equal(release.crossChain.lifi.quoteRequest.directions, "both");
  assert.equal(release.crossChain.lifi.quoteStatus, 400);
  assert.equal(release.crossChain.lifi.quoteErrorCode, 1011);
  assert.equal(release.crossChain.lifi.executableRouteVerified, false);
  assert.equal(release.crossChain.relay.arcMainnetListed, false);
  assert.equal(release.crossChain.cctp.arcMainnetConfirmed, false);
});

test("multiwallet remains queued without custody or automatic signing", () => {
  assert.equal(release.multiwallet.status, "queued-after-arc");
  assert.equal(release.multiwallet.arcExecutionEnabled, false);
  assert.equal(release.multiwallet.privateKeyCollection, false);
  assert.ok(release.multiwallet.requirements.includes("Explicit active signer"));
  assert.ok(release.multiwallet.requirements.includes("Review resets on account or chain change"));
  assert.ok(release.multiwallet.requirements.includes("No pooled spendability assumption"));
  assert.ok(release.multiwallet.requirements.includes("No automatic multiwallet signing"));
  assert.deepEqual(release.phases.map(phase => phase.title), ["Arc launchpad", "Cross-chain swaps", "Multiwallet"]);
});

test("Argus reference is separate, unaudited and not activated as our deployment", () => {
  assert.match(release.reference.scope, /third-party reference only/i);
  assert.equal(release.reference.portalVersion, 7);
  assert.equal(release.reference.portal, "0xB021Be536808f551b31789422Fd28a6c9c6e97Da");
  assert.match(release.reference.bundleSha256, /^[0-9a-f]{64}$/);
  assert.equal(release.reference.professionalAuditDisclosed, false);
  assert.equal(release.reference.integrationApproved, false);
  assert.notEqual(release.release.ownDeployment, release.reference.portal);
});

test("recorded evidence stays JSON-safe and does not imply a fresh health check", () => {
  const output = JSON.parse(JSON.stringify(release));
  assert.equal(output.schemaVersion, 1);
  assert.equal(output.evidenceKind, "recorded-read-only-observations");
  assert.ok(Number.isFinite(Date.parse(output.evidenceRecordedAt)));
  assert.ok(Number.isFinite(Date.parse(output.crossChain.observedAt)));
  assert.equal(output.release.writeEnabled, false);
  assert.ok(output.sources.every(source => new URL(source.href).protocol === "https:"));
});

test("release metadata and GET handler stay free of env, RPC and signing actions", async () => {
  const metadata = await readFile(new URL("../lib/arcRelease.ts", import.meta.url), "utf8");
  const handler = await readFile(new URL("../app/api/arc/release/route.ts", import.meta.url), "utf8");
  assert.doesNotMatch(metadata, /process\.env|\bfetch\s*\(|createWalletClient|writeContract|sendTransaction|signTransaction/);
  assert.match(handler, /export function GET\(/);
  assert.doesNotMatch(handler, /export\s+(?:async\s+)?function\s+(?:POST|PUT|PATCH|DELETE)\b/);
  assert.doesNotMatch(handler, /process\.env|\bfetch\s*\(|createWalletClient|writeContract|sendTransaction|signTransaction/);
  assert.match(handler, /NextResponse\.json\(ARC_RELEASE/);
  assert.match(handler, /"Cache-Control": "no-store"/);
});
