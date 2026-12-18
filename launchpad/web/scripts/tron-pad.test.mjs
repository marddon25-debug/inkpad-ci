// lib/tron/pad.ts + lib/tron/tx.ts: LaunchParams encoding and entry-point choice, the pad's
// launch checks, revert sentences, fee limits, and the unsigned/signed transaction checks
// (a bad node or wallet cannot swap the call or the signer).
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const pad = await import("../lib/tron/pad.ts");
const tx = await import("../lib/tron/tx.ts");
const { tronToHex41, hexToTron, tronToEvm } = await import("../lib/tron/address.ts");
const { tronLaunchpadAbi } = await import("../lib/tron/abi/tronLaunchpad.ts");
const { decodeFunctionData, encodeErrorResult, keccak256, toHex, sha256, encodeEventTopics, encodeAbiParameters, zeroAddress } = await import("viem");
const { privateKeyToAccount } = await import("viem/accounts");

const PAD = "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a"; // any valid T-address stands in for the pad
const CREATOR = "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR";
const TOKEN = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const VB = 15_000n * 1_000_000n;
const input = {
  name: "Tron Cat", symbol: "TCAT", metadataURI: "https://example.org/m.json", mode: 1, category: 0, taxBps: 100, lpMode: 1,
  launchTaxBps: 2000, launchTaxDuration: 3600, lockDuration: 90 * 86400,
};
const LIMITS = { minVirtualBase: 3_000n * 1_000_000n, maxVirtualBase: 10n ** 15n, vbaseUnit: 1_000_000n };

test("LaunchParams encodes in Solidity struct order and decodes back", () => {
  const lc = pad.buildLaunchCall(input, { virtualBase: VB, defaultVirtualBase: VB, creationFee: 10_000_000n, creator: CREATOR, openingBuySun: 0n, deadline: 1n });
  assert.equal(lc.functionName, "launchTrx");
  assert.equal(lc.callValue, 10_000_000n);
  const sig = "launchTrx((string,string,string,uint8,uint8,uint16,uint8,uint16,uint32,address,uint32,uint16,uint16,address))";
  assert.equal(lc.call.signature, sig);
  assert.equal(lc.call.data.slice(0, 10), keccak256(toHex(sig)).slice(0, 10), "TronGrid's function_selector hashes to viem's selector");
  assert.equal(lc.call.parameter, lc.call.data.slice(10));
  const d = decodeFunctionData({ abi: tronLaunchpadAbi, data: lc.call.data });
  const p = d.args[0];
  assert.deepEqual(
    [p.name, p.symbol, p.metadataURI, p.mode, p.category, p.taxBps, p.lpMode, p.launchTaxBps, p.launchTaxDuration, p.quote, p.lockDuration, p.holdersBps, p.marketingBps, p.marketing],
    ["Tron Cat", "TCAT", "https://example.org/m.json", 1, 0, 100, 1, 2000, 3600, zeroAddress, 7776000, 0, 0, zeroAddress],
  );
});

test("entry point: default vs custom curve, with and without the opening buy", () => {
  const base = { defaultVirtualBase: VB, creationFee: 5n, creator: CREATOR, deadline: 99n };
  const a = pad.buildLaunchCall(input, { ...base, virtualBase: VB * 2n, openingBuySun: 0n });
  assert.equal(a.functionName, "launchCurveTrx");
  assert.equal(decodeFunctionData({ abi: tronLaunchpadAbi, data: a.call.data }).args[1], VB * 2n);
  const b = pad.buildLaunchCall(input, { ...base, virtualBase: VB, openingBuySun: 700n });
  assert.equal(b.functionName, "launchAndBuyTrx");
  assert.equal(b.callValue, 705n, "call_value = creation fee + opening buy");
  const bd = decodeFunctionData({ abi: tronLaunchpadAbi, data: b.call.data }).args;
  assert.deepEqual([bd[1].map((x) => x.toLowerCase()), bd[2], bd[3]], [[tronToEvm(CREATOR)], [700n], 99n]);
  const c = pad.buildLaunchCall(input, { ...base, virtualBase: VB * 3n, openingBuySun: 700n });
  assert.equal(c.functionName, "launchCurveAndBuyTrx");
  const cd = decodeFunctionData({ abi: tronLaunchpadAbi, data: c.call.data }).args;
  assert.equal(cd[1], VB * 3n);
  assert.equal(cd[3][0], 700n);
});

test("launch checks mirror _doLaunch / _customVBase", () => {
  const ok = (i, vb = VB) => pad.launchProblem({ ...input, ...i }, vb, LIMITS);
  assert.equal(ok({}), "");
  assert.match(ok({ taxBps: 201 }), /at most 2%/);
  assert.equal(ok({ category: 1, taxBps: 600, launchTaxBps: 600, launchTaxDuration: 0 }), "");
  assert.match(ok({ category: 1, taxBps: 601 }), /at most 6%/);
  assert.match(ok({ launchTaxBps: 3001 }), /30%/);
  assert.match(ok({ taxBps: 200, launchTaxBps: 150 }), /at least the base/);
  assert.match(ok({ launchTaxDuration: 7 * 86400 + 1 }), /7 days/);
  assert.match(ok({ launchTaxDuration: 0 }), /together/);
  assert.match(ok({ launchTaxBps: 0, launchTaxDuration: 60 }), /together/);
  assert.equal(ok({ launchTaxBps: 0, launchTaxDuration: 0 }), "");
  assert.match(ok({ lpMode: 0, lockDuration: 89 * 86400 }), /90 days/);
  assert.match(ok({ mode: 0 }), /curve/);
  assert.match(ok({}, 2_999n * 1_000_000n), /at least 3,000 TRX/);
  assert.match(ok({}, VB + 1n), /whole number/);
  assert.match(ok({}, 10n ** 15n + 1_000_000n), /at most/);
});

test("revert data -> sentences (custom errors, Error(string), TronGrid hex messages)", () => {
  const data = encodeErrorResult({ abi: tronLaunchpadAbi, errorName: "Slippage" });
  assert.match(pad.explainRevert(data), /slippage/);
  assert.match(pad.explainRevert(encodeErrorResult({ abi: tronLaunchpadAbi, errorName: "BrokenTransfer" })), /USDT/);
  const errStr = encodeErrorResult({ abi: [{ type: "error", name: "Error", inputs: [{ name: "m", type: "string" }] }], errorName: "Error", args: ["nope"] });
  assert.equal(pad.explainRevert(errStr), "nope");
  assert.match(pad.explainRevert("0x", "524556455254206f70636f6465206578656375746564"), /REVERT opcode executed/);
  assert.match(pad.explainRevert(undefined, "balance is not sufficient"), /TRX balance is too low/);
});

test("fee limit: energy x price x 1.5, floored and capped", () => {
  const f = tx.feeFromEnergy(100_000, 100, tx.TRADE_FEE_CAP_SUN);
  assert.equal(f.energyBurnSun, 10_000_000n);
  assert.equal(f.feeLimitSun, 15_000_000n);
  assert.equal(f.capped, false);
  assert.equal(tx.feeFromEnergy(10, 100, tx.TRADE_FEE_CAP_SUN).feeLimitSun, tx.MIN_FEE_LIMIT_SUN);
  const big = tx.feeFromEnergy(20_000_000, 100, tx.TRADE_FEE_CAP_SUN);
  assert.equal(big.feeLimitSun, 1_500n * 1_000_000n);
  assert.equal(big.capped, true);
  assert.equal(tx.feeFromEnergy(30_000_000, 100, tx.LAUNCH_FEE_CAP_SUN).feeLimitSun, 3_000n * 1_000_000n);
});

// A transaction shaped like TronGrid's /wallet/triggersmartcontract answer. The protobuf bytes
// here are a stand-in that carries the same fields verbatim, which is what verifyBuilt checks.
function fakeTx({ owner, contract, data, callValue = 0n, feeLimit = 15_000_000n, expiration = Date.now() + 60_000 }) {
  const raw = `0a02abcd2208${"11".repeat(8)}40${"22".repeat(5)}5a${tronToHex41(owner)}${tronToHex41(contract)}${data.slice(2)}70${"33".repeat(5)}`;
  return {
    txID: sha256(`0x${raw}`).slice(2),
    raw_data_hex: raw,
    visible: false,
    raw_data: {
      contract: [{ type: "TriggerSmartContract", parameter: { value: { owner_address: tronToHex41(owner), contract_address: tronToHex41(contract), data: data.slice(2), ...(callValue ? { call_value: Number(callValue) } : {}) } } }],
      fee_limit: Number(feeLimit),
      expiration,
    },
  };
}

test("verifyBuilt accepts exactly the requested call and refuses any substitution", () => {
  const call = pad.buyTrxCall(TOKEN, 123n, 456n);
  const spec = { owner: CREATOR, contract: PAD, call, callValue: 5_000_000n, feeLimitSun: 15_000_000n };
  const good = fakeTx({ owner: CREATOR, contract: PAD, data: call.data, callValue: 5_000_000n });
  tx.verifyBuilt(good, spec);
  const other = pad.buyTrxCall(TOKEN, 1n, 456n);
  assert.throws(() => tx.verifyBuilt(fakeTx({ owner: CREATOR, contract: PAD, data: other.data, callValue: 5_000_000n }), spec), /call data/);
  assert.throws(() => tx.verifyBuilt(fakeTx({ owner: CREATOR, contract: TOKEN, data: call.data, callValue: 5_000_000n }), spec), /contract/);
  assert.throws(() => tx.verifyBuilt(fakeTx({ owner: CREATOR, contract: PAD, data: call.data, callValue: 6_000_000n }), spec), /TRX amount/);
  assert.throws(() => tx.verifyBuilt(fakeTx({ owner: CREATOR, contract: PAD, data: call.data, callValue: 5_000_000n, feeLimit: 1n }), spec), /fee limit/);
  assert.throws(() => tx.verifyBuilt({ ...good, txID: "00".repeat(32) }, spec), /txID/);
  assert.throws(() => tx.verifyBuilt(fakeTx({ owner: CREATOR, contract: PAD, data: call.data, callValue: 5_000_000n, expiration: 1 }), spec), /expired/);
});

test("verifySigned: same bytes, and the signature must recover to the connected account", async () => {
  // A throwaway key generated for this test only (Tron keys are secp256k1, like Ethereum's).
  const acct = privateKeyToAccount(keccak256(toHex("pad tron test key")));
  const owner = hexToTron(acct.address);
  const call = pad.sellTrxCall(TOKEN, 10n, 1n, 9n);
  const unsigned = fakeTx({ owner, contract: PAD, data: call.data });
  const sig = await acct.sign({ hash: `0x${unsigned.txID}` });
  const signed = { ...unsigned, signature: [sig.slice(2)] };
  await tx.verifySigned(unsigned, signed, owner);
  await assert.rejects(tx.verifySigned(unsigned, signed, CREATOR), /different account/);
  await assert.rejects(tx.verifySigned(unsigned, { ...signed, raw_data_hex: `${signed.raw_data_hex}00` }, owner), /different transaction/);
  await assert.rejects(tx.verifySigned(unsigned, { ...unsigned, signature: [] }, owner), /no valid signature/);
});

test("receipts: success, revert reason, out of energy, and Launched decoded from logs", () => {
  const ev = tronLaunchpadAbi.find((x) => x.type === "event" && x.name === "Launched");
  const token = "0xa614f803b6fd780986a42c78ec9c7f77e6ded13c";
  const creator = tronToEvm(CREATOR);
  const topics = encodeEventTopics({ abi: [ev], eventName: "Launched", args: { token, creator } });
  const data = encodeAbiParameters(ev.inputs.filter((i) => !i.indexed), [1, zeroAddress, "Cat", "CAT", "ipfs://x", 10n ** 27n, 1_790_000_000n]);
  const info = {
    id: "ab".repeat(32), fee: 12_345_678, blockNumber: 77, blockTimeStamp: 1_790_000_000_000,
    contractResult: [""], receipt: { result: "SUCCESS", energy_usage_total: 900_000 },
    log: [{ address: tronToHex41(PAD).slice(2), topics: topics.map((t) => t.slice(2)), data: data.slice(2) }],
  };
  const r = tx.parseTxInfo(info.id, info);
  assert.equal(r.success, true);
  assert.equal(r.feeSun, 12_345_678n);
  assert.equal(r.logs[0].address, PAD);
  const decoded = tx.decodeReceiptLogs(tronLaunchpadAbi, r.logs, PAD);
  assert.equal(decoded[0].eventName, "Launched");
  assert.equal(hexToTron(decoded[0].args.token), TOKEN);
  assert.equal(decoded[0].args.symbol, "CAT");
  assert.equal(tx.decodeReceiptLogs(tronLaunchpadAbi, r.logs, TOKEN).length, 0, "logs of another contract are not ours");

  const rev = tx.parseTxInfo("x", { id: "x", receipt: { result: "REVERT" }, result: "FAILED", contractResult: [encodeErrorResult({ abi: tronLaunchpadAbi, errorName: "MaxBuy" }).slice(2)] });
  assert.equal(rev.success, false);
  assert.match(rev.error, /caps the size of each buy/);
  const oog = tx.parseTxInfo("y", { id: "y", receipt: { result: "OUT_OF_ENERGY" }, result: "FAILED" });
  assert.match(oog.error, /ran out of energy/);
  assert.equal(tx.parseTxInfo("z", {}), null, "not in a block yet");
});

test("broadcast: duplicate counts as sent; expiry and signature errors are explained", async () => {
  const mk = (answer) => ({ fullHost: "x", post: async () => answer });
  const t = { txID: "aa" };
  assert.equal(await tx.broadcast(mk({ result: true, txid: "aa" }), t), "aa");
  assert.equal(await tx.broadcast(mk({ code: "DUP_TRANSACTION_ERROR" }), t), "aa");
  await assert.rejects(tx.broadcast(mk({ code: "TRANSACTION_EXPIRATION_ERROR", message: "" }), t), /expired/);
  await assert.rejects(tx.broadcast(mk({ code: "SIGERROR" }), t), /signature/);
});

test("waitForReceipt polls until the transaction is in a block", async () => {
  let calls = 0;
  const grid = { fullHost: "x", post: async () => (++calls < 3 ? {} : { id: "t", receipt: { result: "SUCCESS" } }) };
  const r = await tx.waitForReceipt(grid, "t", { sleep: async () => {}, intervalMs: 1 });
  assert.equal(r.success, true);
  assert.equal(calls, 3);
  let now = 0;
  await assert.rejects(tx.waitForReceipt({ fullHost: "x", post: async () => ({}) }, "t", { sleep: async (ms) => { now += ms; }, now: () => now, timeoutMs: 10, intervalMs: 5 }), /not confirmed/);
});
