// lib/stellar/appFee.ts: the app's 0.3% swap fee on Stellar's non-curve paths. Soroswap
// (graduated): a buy swaps the net (min-out from the router's quote of the net), a sell pays the
// fee from the XLM it returned; bundles pay 0.3% of the bundled (non-creator) legs. Every fee is one
// XLM token `transfer(from, treasury, amount)` after the trade. Unreadable treasury or dust: none.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const f = await import("../lib/stellar/appFee.ts");
const c = await import("../lib/stellar/curve.ts");
const { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee } = await import("../lib/appFee.ts");
const { Keypair, scValToNative, StrKey } = await import("@stellar/stellar-sdk");

const XLM = 10_000_000n;
const TREASURY = Keypair.random().publicKey();
const ME = Keypair.random().publicKey();

test("one rate: 30 bps from lib/appFee", () => {
  assert.equal(f.APP_SWAP_FEE_BPS, APP_SWAP_FEE_BPS);
  assert.equal(APP_SWAP_FEE_BPS, 30);
});

test("Soroswap buy: the router swaps the net and the minimum comes from the quote of the net", () => {
  const gross = 500n * XLM;
  const s = f.soroswapBuySplit(gross, TREASURY);
  assert.equal(s.fee, appFeeOf(gross));
  assert.equal(s.net, gross - s.fee);
  const routerOut = (x) => x * 3n; // the router's quote
  const levyBps = 100n;
  const min = c.withSlippage(routerOut(s.net), 100);
  assert.ok(min < c.withSlippage(routerOut(gross), 100), "never the gross");
  assert.ok(c.poolBuyReceived(min, levyBps) < min);
  assert.deepEqual(f.soroswapBuySplit(gross, null), { fee: 0n, net: gross });
});

test("Soroswap sell (router or sell_pool): receive = netOfAppFee(out)", () => {
  const out = 98_765_4321n;
  const r = f.soroswapSellFee(out, TREASURY);
  assert.equal(r.fee, appFeeOf(out));
  assert.equal(r.receive, netOfAppFee(out));
  assert.equal(r.fee + r.receive, out);
  assert.deepEqual(f.soroswapSellFee(out, null), { fee: 0n, receive: out });
});

test("bundles: 0.3% of the bundled legs, the payer's own wallet exempt", () => {
  const r = f.bundleLegsAppFee([100n * XLM, 40n * XLM, 60n * XLM], [Keypair.random().publicKey(), ME, Keypair.random().publicKey()], ME);
  assert.equal(r.base, 160n * XLM);
  assert.equal(r.fee, appFeeOf(160n * XLM));
});

test("the fee is the XLM token's transfer(from, treasury, amount)", () => {
  const args = f.feeTransferArgs(ME, TREASURY, 12_345n);
  assert.equal(args.length, 3);
  assert.equal(scValToNative(args[0]), ME);
  assert.equal(scValToNative(args[1]), TREASURY);
  assert.equal(scValToNative(args[2]), 12_345n);
  assert.throws(() => f.feeTransferArgs(ME, TREASURY, 0n), /no fee/);
  assert.throws(() => f.feeTransferArgs(ME, "GNOTANADDRESS", 1n), /not a Stellar address/);
});

test("dust and an unreadable treasury send nothing", () => {
  assert.equal(f.soroswapBuySplit(333n, TREASURY).fee, 0n);
  assert.equal(f.soroswapSellFee(333n, TREASURY).fee, 0n);
  assert.equal(f.bundleLegsAppFee([333n], [TREASURY], ME).fee, 0n);
  assert.equal(f.stellarFeeRecipient(TREASURY), TREASURY);
  assert.equal(f.stellarFeeRecipient(StrKey.encodeContract(Buffer.alloc(32, 7))), StrKey.encodeContract(Buffer.alloc(32, 7)));
  assert.equal(f.stellarFeeRecipient(""), null);
  assert.equal(f.stellarFeeRecipient("G" + "A".repeat(55)), null);
});

test("the market page swaps the net, and pays the fee only after the confirmed trade", () => {
  const src = readFileSync(new URL("../components/stellar/StellarMarket.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /No frontend fee is added on top/);
  assert.match(src, /swapArgs\(split\.net, withSlippage\(routerOut, slip\), path, signer\.address, deadline\)/);
  const iTrade = src.indexOf("const ex = await submitSigned(rpc, cfg, signed, prepared.hash);");
  const iFee = src.indexOf("await payStellarAppFee(cfg, signer, liveFeeTo, fee, setBusy)");
  assert.ok(iTrade > 0 && iFee > iTrade, "fee after the trade");
  const bundle = readFileSync(new URL("../components/stellar/StellarBundle.tsx", import.meta.url), "utf8");
  assert.match(bundle, /prepareInvoke\(rpc, cfg, signer\.address, cfg\.xlmSac, "transfer", feeTransferArgs\(signer\.address, to, amount\)\)/);
});
