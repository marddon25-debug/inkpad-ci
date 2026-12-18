// lib/near/appFee.ts: the app's 0.3% swap fee on NEAR's non-curve paths. Ref v1 (graduated): a
// buy wraps and swaps the net (min-out from Ref's quote of the net) and sends the fee as NEAR; a
// sell pays it out of the wNEAR proceeds. A bulk buy (bundle) pays 0.3% of the NEAR its confirmed
// chunks spent. Unreadable treasury or a dust fee: nothing is sent.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const f = await import("../lib/near/appFee.ts");
const n = await import("../lib/near/padNear.ts");
const { APP_SWAP_FEE_BPS, appFeeOf, netOfAppFee } = await import("../lib/appFee.ts");

const NEAR = 10n ** 24n;
const TREASURY = "treasury.pad.testnet";

test("one rate: 30 bps from lib/appFee", () => {
  assert.equal(f.APP_SWAP_FEE_BPS, APP_SWAP_FEE_BPS);
  assert.equal(APP_SWAP_FEE_BPS, 30);
});

test("Ref buy: the fee comes off the input, Ref swaps the net, the minimum is from the quote of the net", () => {
  const gross = 10n * NEAR;
  const s = f.refBuySplit(gross, TREASURY);
  assert.equal(s.fee, (gross * 30n) / 10_000n);
  assert.equal(s.net, gross - s.fee);
  const refQuote = (x) => (x * 1_000_000n) / NEAR; // tokens per NEAR
  const levyBps = 150;
  const min = n.refBuyMin(refQuote(s.net), levyBps, 100).minOut;
  assert.equal(min, n.withSlippage(refQuote(s.net), 100));
  assert.ok(min < n.withSlippage(refQuote(gross), 100), "never the minimum of the gross");
  // the wrap batch moves exactly the net
  const [wrap] = n.refBuyTxs("tok.f.testnet", "wrap.testnet", "ref.testnet", 7, s.net, min, "alice.testnet", true);
  assert.equal(wrap.actions[1].deposit, s.net);
  assert.equal(wrap.actions[2].args.amount, s.net.toString());
  assert.deepEqual(f.refBuySplit(gross, null), { fee: 0n, net: gross });
});

test("Ref sell: receive = netOfAppFee(out), the wNEAR fee goes to the treasury after the trade", () => {
  const out = 1_234_567_890_123_456_789_012n;
  const r = f.refSellFee(out, TREASURY);
  assert.equal(r.fee, appFeeOf(out));
  assert.equal(r.receive, netOfAppFee(out));
  const tx = f.wnearFeeTx("wrap.testnet", TREASURY, r.fee, true);
  assert.equal(tx.receiverId, "wrap.testnet");
  assert.deepEqual(tx.actions.map((a) => a.methodName), ["ft_transfer"]);
  assert.deepEqual(tx.actions[0].args, { receiver_id: TREASURY, amount: r.fee.toString(), memo: "app fee" });
  assert.equal(tx.actions[0].deposit, 1n);
  // an unregistered treasury is registered with wrap.near first, in the same transaction
  const tx2 = f.wnearFeeTx("wrap.testnet", TREASURY, r.fee, false);
  assert.deepEqual(tx2.actions.map((a) => a.methodName), ["storage_deposit", "ft_transfer"]);
  assert.equal(tx2.actions[0].args.account_id, TREASURY);
  assert.deepEqual(f.refSellFee(out, null), { fee: 0n, receive: out });
});

test("sell proceeds come from wrap.near's NEP-141 events (Ref -> seller), null when absent", () => {
  const ev = (from, to, amount) => `EVENT_JSON:${JSON.stringify({ standard: "nep141", version: "1.0.0", event: "ft_transfer", data: [{ old_owner_id: from, new_owner_id: to, amount }] })}`;
  const logs = [ev("alice.testnet", "ref.testnet", "999"), ev("ref.testnet", "alice.testnet", "5000"), ev("ref.testnet", "bob.testnet", "7")];
  assert.equal(f.wnearProceeds(logs, "ref.testnet", "alice.testnet"), 5000n);
  assert.equal(f.wnearProceeds([], "ref.testnet", "alice.testnet"), null);
});

test("the NEAR fee is a plain Transfer action to the treasury", () => {
  const tx = f.nearFeeTransferTx(TREASURY, 3n * NEAR);
  assert.equal(tx.receiverId, TREASURY);
  assert.equal(tx.actions.length, 1);
  assert.equal(tx.actions[0].kind, "transfer");
  assert.equal(tx.actions[0].deposit, 3n * NEAR);
  assert.throws(() => f.nearFeeTransferTx(TREASURY, 0n), /no fee/);
  assert.throws(() => f.nearFeeTransferTx("Not An Account", 1n), /not a NEAR account/);
  // both signers map it to a Transfer, not a function call
  for (const file of ["lib/near/wallet.ts", "lib/near/testWallet.ts"]) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(src, /a\.kind === "transfer" \? (?:T\.)?actionCreators\.transfer\(a\.deposit\)/, file);
  }
});

test("bulk buy: 0.3% of the NEAR the confirmed chunks spent", () => {
  assert.equal(f.bulkAppFee([40n * NEAR, 40n * NEAR, 7n * NEAR]), appFeeOf(87n * NEAR));
  assert.equal(f.bulkAppFee([]), 0n);
});

test("dust: a fee that rounds to 0 sends nothing; the treasury fails closed", () => {
  assert.equal(f.refBuySplit(333n, TREASURY).fee, 0n);
  assert.equal(f.refBuySplit(333n, TREASURY).net, 333n);
  assert.equal(f.refSellFee(333n, TREASURY).fee, 0n);
  assert.equal(f.bulkAppFee([333n]), 0n);
  assert.equal(f.nearFeeRecipient(TREASURY), TREASURY);
  assert.equal(f.nearFeeRecipient(""), null);
  assert.equal(f.nearFeeRecipient(undefined), null);
  assert.equal(f.nearFeeRecipient("UPPER.near"), null);
});

test("the market page charges Ref trades after the confirmed trade and says so", () => {
  const src = readFileSync(new URL("../components/near/NearMarket.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /No frontend fee is added here/);
  assert.match(src, /from "@\/lib\/appFee"/);
  const iTrade = src.indexOf("for (const tx of txs) { last = await w.send(tx); hash = outcomeHash(last); }");
  const iFee = src.indexOf("await w.send(feeTx);");
  assert.ok(iTrade > 0 && iFee > iTrade, "fee after the trade");
  assert.match(src, /refBuyTxs\(token, info\.wnear, info\.ref_exchange, pool, split\.net,/);
});
