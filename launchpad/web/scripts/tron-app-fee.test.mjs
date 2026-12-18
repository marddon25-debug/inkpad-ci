// lib/tron/appFee.ts + lib/tron/bundle.ts: the app's 0.3% swap fee on Tron. Bundle chunks carry
// feeBps 30 in-contract; the launch's opening legs and graduated SunSwap trades pay it as a TRX
// transfer after the trade (buy: trade the net, min-out from the quote of the net; sell: fee off
// the proceeds); an unreadable recipient or a dust fee sends nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const f = await import("../lib/tron/appFee.ts");
const b = await import("../lib/tron/bundle.ts");
const { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee } = await import("../lib/appFee.ts");
const { hexToTron, tronToHex41, TRON_ZERO } = await import("../lib/tron/address.ts");
const { withSlippage } = await import("../lib/tron/curve.ts");
const viem = await import("viem");
const { decodeFunctionData, keccak256, toBytes, sha256, padHex, encodeAbiParameters } = viem;
const { launchBundlerAbi } = await import("../lib/tron/abi/launchBundler.ts");

const TRX = 1_000_000n;
const W = (i) => hexToTron(`0x${(i + 1).toString(16).padStart(40, "0")}`);
const TREASURY = W(500);

test("one rate: 30 bps from lib/appFee, on the bundle and on every non-curve trade", () => {
  assert.equal(APP_SWAP_FEE_BPS, 30);
  assert.equal(f.APP_SWAP_FEE_BPS, 30);
  assert.equal(b.TRON_BUNDLE_FEE_BPS, 30);
  assert.equal(b.TRON_OWN_TOKEN_BUNDLE_FEE_BPS, 30);
});

test("a bundle chunk carries feeBps 30 and call_value = sum + appFeeOf(sum)", () => {
  const amounts = Array.from({ length: 25 }, (_, i) => 7n * TRX + BigInt(i) * 1_234_567n);
  const recipients = amounts.map((_, i) => W(i));
  const mins = amounts.map(() => 1n);
  const c = b.chunkCall(W(99), recipients, amounts, mins, b.TRON_BUNDLE_FEE_BPS, 77n);
  const sum = amounts.reduce((x, y) => x + y, 0n);
  assert.equal(c.callValue, sum + appFeeOf(sum));
  const d = decodeFunctionData({ abi: launchBundlerAbi, data: c.call.data });
  assert.equal(d.args[4], 30);
  assert.deepEqual(d.args[2], amounts);
});

test("the UI components pass the app fee, never the old 0", () => {
  for (const file of ["components/tron/TronBundle.tsx", "components/tron/TronLaunch.tsx"]) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /TRON_OWN_TOKEN_BUNDLE_FEE_BPS/, file);
    assert.match(src, /from "@\/lib\/appFee"/, file);
  }
  const bundle = readFileSync(new URL("../components/tron/TronBundle.tsx", import.meta.url), "utf8");
  // the fee router's on-chain rate when the network has one (2026-10-17), else the app's 0.3%
  assert.match(bundle, /chunkCall\(token, recipients, amounts, mins, o\.appFeeBps === undefined \? TRON_BUNDLE_FEE_BPS : tronAppFeeBps\(o\.appFeeBps\), /);
  const market = readFileSync(new URL("../components/tron/TronMarket.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(market, /No app fee is added\.<\/p>/);
  // the fee transfer only after the confirmed trade
  const iTrade = market.indexOf("const r = await send({ owner: signer.address, ...tradeCall(side, split.net, min, signer.address) }");
  const iFee = market.indexOf("await sendTrxTransfer(grid, signer.address, liveFeeTo, fee,");
  assert.ok(iTrade > 0 && iFee > iTrade, "fee after the trade");
});

test("SunSwap buy: the fee comes off the input and the minimum is built from the quote of the NET", () => {
  const gross = 1_000n * TRX;
  const s = f.dexBuySplit(gross, TREASURY);
  assert.equal(s.fee, 3n * TRX);
  assert.equal(s.net, 997n * TRX);
  assert.equal(s.fee + s.net, gross);
  // a quote function: min-out is the slippage of quote(net), strictly below quote(gross)
  const quote = (x) => (x * 5_000n) / TRX;
  const min = withSlippage(quote(s.net), 300);
  assert.equal(min, withSlippage(quote(997n * TRX), 300));
  assert.ok(min < withSlippage(quote(gross), 300));
  // no recipient (unreadable / zero): no fee, the whole amount trades
  assert.deepEqual(f.dexBuySplit(gross, null), { fee: 0n, net: gross });
});

test("SunSwap sell: receive = netOfAppFee(out); the router's own minimum is untouched", () => {
  const out = 123_456_789n;
  const r = f.dexSellFee(out, TREASURY);
  assert.equal(r.fee, appFeeOf(out));
  assert.equal(r.receive, netOfAppFee(out));
  assert.equal(r.fee + r.receive, out);
  assert.deepEqual(f.dexSellFee(out, null), { fee: 0n, receive: out });
});

test("dust: a fee that rounds to 0 sends nothing", () => {
  assert.equal(f.dexBuySplit(333n, TREASURY).fee, 0n);
  assert.equal(f.dexBuySplit(333n, TREASURY).net, 333n);
  assert.equal(f.dexSellFee(333n, TREASURY).fee, 0n);
  assert.equal(f.launchLegsAppFee([333n], [W(1)], W(9)).fee, 0n);
  assert.throws(() => f.transferBody(W(1), TREASURY, 0n), /out of range/);
});

test("fee recipient fails closed: malformed or zero means no fee", () => {
  assert.equal(f.tronFeeRecipient(TREASURY), TREASURY);
  assert.equal(f.tronFeeRecipient(` ${TREASURY} `), TREASURY);
  assert.equal(f.tronFeeRecipient(TRON_ZERO), null);
  assert.equal(f.tronFeeRecipient(""), null);
  assert.equal(f.tronFeeRecipient(undefined), null);
  assert.equal(f.tronFeeRecipient("0x0000000000000000000000000000000000000001"), null);
});

test("launch opening legs: 0.3% of what OTHER wallets spend; the creator's own leg and skipped legs are exempt", () => {
  const creator = W(9);
  const spent = [100n * TRX, 50n * TRX, 20n * TRX, 30n * TRX];
  const recipients = [W(1), creator, W(2), W(3)];
  const r = f.launchLegsAppFee(spent, recipients, creator);
  assert.equal(r.base, 150n * TRX);
  assert.equal(r.fee, appFeeOf(150n * TRX));
  // a leg after graduation received nothing: not charged
  const r2 = f.launchLegsAppFee(spent, recipients, creator, [1n, 1n, 1n, 0n]);
  assert.equal(r2.base, 120n * TRX);
});

test("sell proceeds read from the WTRX Withdrawal(router, wad) log; null when absent", () => {
  assert.equal(keccak256(toBytes("Withdrawal(address,uint256)")), "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65");
  const wtrx = W(700);
  const router = W(701);
  const topic = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
  const routerTopic = padHex(`0x${tronToHex41(router).slice(2)}`, { size: 32 });
  const data = encodeAbiParameters([{ type: "uint256" }], [987_654n]);
  const logs = [
    { address: W(5), topics: [topic, routerTopic], data }, // not WTRX
    { address: wtrx, topics: [topic, padHex(`0x${tronToHex41(W(6)).slice(2)}`, { size: 32 })], data }, // not the router
    { address: wtrx, topics: [topic, routerTopic], data },
  ];
  assert.equal(f.routerSellProceeds(logs, wtrx, router), 987_654n);
  assert.equal(f.routerSellProceeds([], wtrx, router), null);
});

test("the fee transfer is checked to be exactly what was asked (owner, recipient, amount, txID)", () => {
  const owner = W(1);
  const body = f.transferBody(owner, TREASURY, 3n * TRX);
  assert.deepEqual(body, { owner_address: tronToHex41(owner), to_address: tronToHex41(TREASURY), amount: 3_000_000, visible: false });
  const raw = `0a02${tronToHex41(owner)}${tronToHex41(TREASURY)}2dc6c0`;
  const tx = {
    txID: sha256(`0x${raw}`).slice(2),
    raw_data: { contract: [{ type: "TransferContract", parameter: { value: { owner_address: tronToHex41(owner), to_address: tronToHex41(TREASURY), amount: 3_000_000 } } }], expiration: Date.now() + 60_000 },
    raw_data_hex: raw,
  };
  f.verifyTransferBuilt(tx, owner, TREASURY, 3n * TRX);
  assert.throws(() => f.verifyTransferBuilt(tx, owner, TREASURY, 4n * TRX), /amount/);
  assert.throws(() => f.verifyTransferBuilt(tx, owner, W(2), 3n * TRX), /recipient/);
  assert.throws(() => f.verifyTransferBuilt({ ...tx, txID: "00".repeat(32) }, owner, TREASURY, 3n * TRX), /txID/);
  const other = { ...tx, raw_data: { ...tx.raw_data, contract: [{ ...tx.raw_data.contract[0], type: "TriggerSmartContract" }] } };
  assert.throws(() => f.verifyTransferBuilt(other, owner, TREASURY, 3n * TRX), /contract type/);
});
