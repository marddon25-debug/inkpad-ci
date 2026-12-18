import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { Transaction } from "@mysten/sui/transactions";
import { bcs } from "@mysten/sui/bcs";
import { fromBase64 } from "@mysten/sui/utils";
import { SUI_LEGACY_TRADE as legacy, SUI_MAX_U64, assertSuiTradeAccount, assertSuiTradeConfig, exactSuiU64, formatSuiMist, parseSuiTradeAmount, quoteSuiTrade, readVerifiedSuiTradeState, verifySuiTradeObjects } from "../lib/client/suiTradeGuard.ts";

const cfg = { mainnet: false, move: { vm: "sui", network: "testnet", packageId: legacy.packageId, module: "bonding_curve", coinType: `${legacy.packageId}::meme::MEME`, curveObject: legacy.curveObject,
  decimals: 6, nativeDecimals: 9, curve: { base_price: 100000, slope: 1000, scale: 1000000, fee_bps: 100 } } };
function objects() {
  return { pkg: { objectId: legacy.packageId, digest: legacy.packageDigest, version: "1", objectType: "package", package: { modules: [{ name: "bonding_curve" }, { name: "meme" }] } },
    curve: { objectId: legacy.curveObject, owner: { $kind: "Shared", Shared: { initialSharedVersion: "42" } }, type: `${legacy.packageId}::bonding_curve::Curve<${cfg.move.coinType}>`,
      json: { base_price: "100000", slope: "1000", scale: "1000000", fee_bps: "100", sold: "5", reserve: "510000", creator: legacy.creator, platform: legacy.creator,
        treasury: { total_supply: { value: "5000000" } } } } };
}
function state() { const { pkg, curve } = objects(); return verifySuiTradeObjects(pkg, curve); }
const now = 1800000000000;
function rpc(overrides = {}) {
  const calls = [];
  const { pkg, curve } = objects();
  const client = { ledgerService: {
    getServiceInfo: overrides.getServiceInfo ?? (async () => { calls.push("service"); return { response: { chainId: legacy.genesis, chain: "testnet", checkpointHeight: 10n, timestamp: { seconds: BigInt(now / 1000) } } }; }),
    getObject: async () => { calls.push("package"); return { response: { object: pkg } }; },
  }, getObject: overrides.getObject ?? (async () => { calls.push("curve"); return { object: curve }; }) };
  return { client, calls };
}

test("amount parsing preserves every digit above 2^53 and at the u64 boundary", () => {
  assert.equal(parseSuiTradeAmount("9007199254740993"), 9007199254740993n);
  assert.equal(parseSuiTradeAmount(SUI_MAX_U64.toString()), SUI_MAX_U64);
  assert.equal(exactSuiU64("0"), 0n);
  for (const value of ["", "0", "00", "01", "1.5", "1e6", "Infinity", "-1", "+2", " 2", "2 ", "1,000", "18446744073709551616", "9".repeat(10000)]) {
    assert.throws(() => parseSuiTradeAmount(value), undefined, value);
  }
  for (const value of [9007199254740993, Infinity, NaN, 1.5, -1, null, {}, "1e2"]) assert.throws(() => exactSuiU64(value));
});
test("buy output is exact and nonzero; payment includes the fee without Number math", () => {
  assert.deepEqual(quoteSuiTrade("buy", 2n, state()), { tokenUnits: 2000000n, payment: 213110n, minOut: 2000000n });
  assert.equal(formatSuiMist(9007199254740993n), "9007199.254740993");
});
test("sell quote and split cover the same requested amount, never a clamped amount", () => {
  assert.deepEqual(quoteSuiTrade("sell", 5n, state()), { tokenUnits: 5000000n, payment: 510000n, minOut: 494700n });
  assert.throws(() => quoteSuiTrade("sell", 6n, state()), /live curve supply/);
  const tiny = { ...state(), base: 1n, slope: 0n, feeBps: 0n, scale: 1n, sold: 1n, reserve: 1n };
  assert.equal(quoteSuiTrade("sell", 1n, tiny).minOut, 1n, "the sell floor cannot round to zero");
});
test("token units, payment, resulting reserves and treasury supply fail on overflow", () => {
  assert.throws(() => quoteSuiTrade("buy", SUI_MAX_U64, state()));
  assert.throws(() => quoteSuiTrade("sell", SUI_MAX_U64, state()));
  assert.throws(() => quoteSuiTrade("buy", 1n, { ...state(), sold: SUI_MAX_U64, scale: 1n }));
  assert.throws(() => quoteSuiTrade("buy", 1n, { ...state(), base: SUI_MAX_U64, slope: 0n, scale: 1n, sold: 0n, reserve: 0n }));
});
test("mainnet and unverified deployment substitutions remain blocked", async () => {
  assert.doesNotThrow(() => assertSuiTradeConfig(cfg));
  for (const bad of [{ ...cfg, mainnet: true }, { ...cfg, move: { ...cfg.move, network: "mainnet" } }, { ...cfg, move: { ...cfg.move, packageId: "0x123" } },
    { ...cfg, move: { ...cfg.move, curve: { ...cfg.move.curve, scale: 100 } } }]) {
    const { client, calls } = rpc();
    await assert.rejects(readVerifiedSuiTradeState(client, bad, () => now));
    assert.deepEqual(calls, [], "an unverified deployment must not reach RPC reads");
  }
});
test("fresh verified legacy reads remain compatible", async () => {
  const { client, calls } = rpc();
  assert.equal((await readVerifiedSuiTradeState(client, cfg, () => now)).sold, 5n);
  assert.deepEqual(calls, ["service", "package", "curve"]);
});
test("wrong-chain and unavailable genesis fail before state reads or downstream signing", async () => {
  for (const getServiceInfo of [async () => ({ response: { chainId: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S", chain: "testnet" } }), async () => { throw new Error("RPC unavailable"); }]) {
    let signCalls = 0;
    const { client, calls } = rpc({ getServiceInfo });
    await assert.rejects(readVerifiedSuiTradeState(client, cfg, () => now).then(() => { signCalls++; }));
    assert.equal(signCalls, 0);
    assert.deepEqual(calls, []);
  }
});
test("stale, future and missing checkpoints do not read curve state", async () => {
  for (const service of [{ checkpointHeight: 10n, timestamp: { seconds: BigInt(now / 1000 - 301) } }, { checkpointHeight: 10n, timestamp: { seconds: BigInt(now / 1000 + 61) } }, { checkpointHeight: 0n, timestamp: { seconds: BigInt(now / 1000) } }]) {
    const { client, calls } = rpc({ getServiceInfo: async () => ({ response: { chainId: legacy.genesis, chain: "testnet", ...service } }) });
    await assert.rejects(readVerifiedSuiTradeState(client, cfg, () => now));
    assert.deepEqual(calls, []);
  }
});
test("failed fresh reads never fall back to cached sold or permit a quote", async () => {
  let quotes = 0;
  const { client } = rpc({ getObject: async () => { throw new Error("Read unavailable"); } });
  await assert.rejects(readVerifiedSuiTradeState(client, cfg, () => now).then((fresh) => { quotes++; return quoteSuiTrade("sell", 1n, fresh); }));
  assert.equal(quotes, 0);
});
test("package, curve, shared owner, recipients, scale and reserve identity all fail closed", () => {
  for (const mutate of [
    ({ pkg }) => { pkg.digest = "different"; },
    ({ pkg }) => { pkg.version = "2"; },
    ({ pkg }) => { pkg.objectType = "moveObject"; },
    ({ curve }) => { curve.objectId = legacy.packageId; },
    ({ curve }) => { curve.owner = { AddressOwner: legacy.creator }; },
    ({ curve }) => { curve.type = `${legacy.packageId}::bonding_curve::Curve<0x2::sui::SUI>`; },
    ({ curve }) => { curve.json.scale = "1"; },
    ({ curve }) => { curve.json.platform = legacy.packageId; },
    ({ curve }) => { curve.json.reserve = "509999"; },
    ({ curve }) => { curve.json.sold = 9007199254740993; },
    ({ curve }) => { curve.json.treasury.total_supply.value = "5000001"; },
  ]) {
    const value = objects(); mutate(value);
    assert.throws(() => verifySuiTradeObjects(value.pkg, value.curve));
  }
});
test("wallet disconnect, account rotation and missing network never pass identity checks", () => {
  const account = { address: legacy.creator, chains: ["sui:testnet"] };
  assert.doesNotThrow(() => assertSuiTradeAccount(account, account, [account]));
  for (const current of [null, { ...account, address: legacy.packageId }, { ...account, chains: [] }, { ...account, chains: ["sui:mainnet"] }]) {
    assert.throws(() => assertSuiTradeAccount(account, current, [account]));
  }
  assert.throws(() => assertSuiTradeAccount(account, account, []));
});
test("Sui component keeps exact arguments, explicit signer, and guards both signing and execution", async () => {
  // The panel was rebuilt for the multi-token launchpad (contracts/sui/pad_launch); the retired
  // single-token panel is kept at contracts/sui/tools/reference/SuiTrade.legacy.tsx.txt. The same
  // properties are asserted on the new panel and the library it signs through.
  const source = await readFile(new URL("../components/move/SuiTrade.tsx", import.meta.url), "utf8");
  const lib = await readFile(new URL("../lib/move/suiLaunchpad.ts", import.meta.url), "utf8");
  // Exact u64 arguments: amounts are BigInts parsed from the typed text; no float reaches them,
  // and the minimum comes from the chain's quote with the chosen slippage (never 0).
  assert.doesNotMatch(source, /Math\.(floor|round|ceil)|Number\(amt\)|parseFloat|parseInt\(|\* ?1e9|tx\.pure\.u64\(0n\)/);
  assert.match(source, /const raw = parseSuiAmount\(amt, decimals\)/);
  assert.match(source, /const minOut = out !== undefined \? withSlippage\(out, slip\) : undefined/);
  assert.match(source, /minOut <= 0n\) return/, "a zero minimum is never sent");
  // A buy may spend only the QUOTED amount (max_sui_in from the chain's quote), never the typed budget.
  assert.match(source, /const bounds = suiBuyBounds\(q, slip\);/);
  assert.match(source, /minTokensOut: bounds\.minTokensOut, maxSuiIn: bounds\.maxSuiIn/);
  assert.match(source, /minSuiOut: suiSellMin\(current\.sell!, slip\)/);
  assert.match(lib, /if \(!q\.graduates\) return \{ payment: q\.payment, minTokensOut, maxSuiIn: q\.payment \};/);
  assert.match(lib, /const bound = ceilDiv\(quotedSpend\(q\) \* \(BPS \+ BigInt\(slippageBps\)\), BPS\);/);
  assert.match(lib, /if \(minTokensOut <= 0n\) throw new Error/);
  assert.match(lib, /tx\.pure\.u64\(p\.payment\)/);
  // Every buy goes through buyCall (the app-fee entry when the package has it, else buy_with_clock /
  // buy) with the exact bounds; the opening buy of a plain launch targets the original package.
  assert.match(lib, /: SUI_CALLS\.buy\(tx, pkg, coinType, market, pay, minTokensOut, maxSuiIn\);/);
  assert.match(lib, /const callPkg = custom \? custom\.callPackageId : cfg\.packageId;/);
  assert.match(lib, /buyCall\(feeCfg, tx, callPkg, coinType, market, pay, p\.minTokensOut, p\.maxSuiIn, appFeeBps, !!custom\)/);
  // Explicit signer and chain: the account captured at click time signs for `sui:<network>`, and the
  // wallet's signed bytes must be OUR transaction for THAT account before anything executes.
  assert.match(source, /const suiChain = `sui:\$\{lp\.network\}`/);
  assert.match(source, /signTransaction\(\{ transaction: prepared\.json, account: who\.account, chain: s\.suiChain \}\)/);
  assert.match(source, /who\.check\(\);\s*const signed = await s\.signTransaction[\s\S]*who\.check\(\);\s*assertSignedMatches\(prepared\.bytes, signed\.bytes, who\.account\.address\);\s*return executeSuiTx/);
  // The build (fresh read + who.check) runs for a signer captured first, either at the click or when the
  // pointer reached the button (pre-prepare); a pre-prepared tx is reused only for the same account.
  assert.match(source, /async function build\(who: ReturnType<typeof captureSigner>\)[\s\S]*const fresh = await suiTradeContext\(lp, market, coinType\);\s*who\.check\(\);/);
  assert.match(source, /const who = captureSigner\(signer\);[\s\S]*ready && ready\.who === who\.account\.address \? ready : await build\(who\)/);
  // Wrong network: an account whose wallet does not offer `sui:<network>` (or an adapter on another
  // network) is refused before any read or signature.
  assert.match(source, /const wrongNetwork = !!account && \(!account\.chains\.includes\(suiChain\) \|\| network !== lp\.network\)/);
  assert.match(source, /if \(s\.wrongNetwork\) throw new Error/);
  // Effects decide: an on-chain abort throws (executeSuiTx -> assertExecuted), so the success toast
  // can only follow a transaction whose effects say success.
  // (the optional onExecuted callback - the optimistic chart row - also only runs after assertExecuted)
  assert.match(source, /await signAndExecute\(lp, signer, who, prepared(?:, \(done\) => \{[\s\S]*?\n      \})?\);\s*toast\(\{ kind: "ok"/);
  assert.match(lib, /const done = assertExecuted\(result\);\s*onExecuted\?\.\(done\);/);
  assert.match(lib, /if \(result\.\$kind !== "Transaction" \|\| t\?\.status\?\.success !== true \|\| t\.effects\?\.status\?\.success !== true\) \{\s*throw new Error/);
  assert.match(lib, /const done = assertExecuted\(result\);/);
  // Built and simulated here (gas from coin objects, exact budget) before the wallet sees it.
  assert.match(source, /const prepared = await prepareSuiTx\(lp, tx, \{ sender: who\.account\.address, spend: payment \}\);/);
  assert.doesNotMatch(source, /suiscan\.xyz|executeTransactionBlock|getCoins\(/);
});
test("fully built unsigned wallet JSON preserves sender and nonzero exact buy arguments without an RPC client", async () => {
  // Fake references are local serialization fixtures only, never sent to any node or wallet.
  const tx = new Transaction();
  tx.setSender("0xcafe");
  tx.setGasBudget(1000000);
  tx.setGasPrice(1000);
  tx.setGasPayment([{ objectId: "0xbeef", version: "1", digest: legacy.genesis }]);
  const curve = tx.sharedObjectRef({ objectId: legacy.curveObject, initialSharedVersion: "42", mutable: true });
  const quote = quoteSuiTrade("buy", 2n, state());
  const [pay] = tx.splitCoins(tx.gas, [quote.payment]);
  tx.moveCall({ target: `${legacy.packageId}::bonding_curve::buy`, typeArguments: [cfg.move.coinType], arguments: [curve, pay, tx.pure.u64(2n), tx.pure.u64(quote.minOut)] });
  const built = await tx.build();
  const json = JSON.parse(await Transaction.from(built).toJSON());
  assert.equal(json.sender, `0x${"cafe".padStart(64, "0")}`);
  assert.equal(json.gasData.payment.length, 1);
  assert.equal(json.inputs[0].Object.SharedObject.objectId, legacy.curveObject);
  assert.equal(bcs.u64().parse(fromBase64(json.inputs[1].Pure.bytes)), "213110");
  assert.equal(bcs.u64().parse(fromBase64(json.inputs[2].Pure.bytes)), "2");
  assert.equal(bcs.u64().parse(fromBase64(json.inputs[3].Pure.bytes)), "2000000");
  assert.equal(json.commands[1].MoveCall.package, legacy.packageId);
  assert.equal(json.commands[1].MoveCall.function, "buy");
});
