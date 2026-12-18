// The web's Tron ABIs (lib/tron/abi/*.ts) must be byte-for-byte what contracts/tron/abi/*.json
// say. If this fails: node scripts/tron-sync-abis.mjs (after the contracts' export-abis.mjs).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { TRON_ABIS, TRON_ABI_SRC, TRON_ABI_DST, drift, parseAbiModule } = await import("./tron-sync-abis.mjs");

test("generated modules match the contracts' ABI files", () => {
  assert.deepEqual(drift(), [], "run: node scripts/tron-sync-abis.mjs");
});

for (const [name, [file, constName]] of Object.entries(TRON_ABIS)) {
  test(`${file} deep-equals contracts/tron/abi/${name}.json and exports ${constName}`, async () => {
    const src = JSON.parse(readFileSync(path.join(TRON_ABI_SRC, `${name}.json`), "utf8"));
    assert.deepEqual(parseAbiModule(readFileSync(path.join(TRON_ABI_DST, file), "utf8")), src);
    const mod = await import(`../lib/tron/abi/${file}`);
    assert.deepEqual(mod[constName], src);
  });
}

test("every function the web calls exists with the expected shape", async () => {
  const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
  const { tronLaunchTokenAbi } = await import("../lib/tron/abi/tronLaunchToken.ts");
  const fn = (abi, n) => abi.find((x) => x.type === "function" && x.name === n);
  for (const n of ["launchTrx", "launchCurveTrx", "launchAndBuyTrx", "launchCurveAndBuyTrx", "buyTrx", "sellTrx", "quoteBuy", "quoteSell", "curveState", "getLaunch", "poolOf", "launchCount", "allTokens", "creationFee", "tradeFeeBps", "MIN_CURVE_VIRTUAL_BASE", "MAX_CURVE_VIRTUAL_BASE", "VBASE_UNIT", "CURVE_VIRTUAL_BASE", "feeRecipient", "rightsOf", "snapshotExclusions"]) {
    assert.ok(fn(tronLaunchpadAbi, n), `TronLaunchpad.${n}`);
  }
  for (const n of ["name", "symbol", "metadataURI", "totalSupply", "creator", "launchTime", "balanceOf", "allowance", "approve", "totalFeeBps"]) {
    assert.ok(fn(tronLaunchTokenAbi, n), `TronLaunchToken.${n}`);
  }
  const { communityVaultAbi } = await import("../lib/tron/abi/communityVault.ts");
  for (const n of ["claim", "claimable", "claimed", "epochCount", "epochInfo"]) assert.ok(fn(communityVaultAbi, n), `CommunityVault.${n}`);
  assert.deepEqual(fn(tronLaunchpadAbi, "rightsOf").outputs.map((o) => `${o.name}:${o.type}`), ["taxReceiver:address", "lockBeneficiary:address", "mode:uint8", "community:address", "epochs:uint256"]);
  assert.equal(fn(tronLaunchpadAbi, "buyTrx").stateMutability, "payable");
  assert.deepEqual(fn(tronLaunchpadAbi, "quoteBuy").outputs.map((o) => o.name), ["tokensOutNet", "baseSpent", "taxTokens"]);
  assert.deepEqual(fn(tronLaunchpadAbi, "launchTrx").inputs[0].components.map((c) => `${c.name}:${c.type}`), [
    "name:string", "symbol:string", "metadataURI:string", "mode:uint8", "category:uint8", "taxBps:uint16", "lpMode:uint8",
    "launchTaxBps:uint16", "launchTaxDuration:uint32", "quote:address", "lockDuration:uint32", "holdersBps:uint16", "marketingBps:uint16", "marketing:address",
  ]);
  for (const e of ["Launched", "CurveTrade", "Graduated", "GraduationDeferred", "CurveConfigured"]) {
    assert.ok(tronLaunchpadAbi.find((x) => x.type === "event" && x.name === e), `event ${e}`);
  }
});
