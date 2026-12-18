#!/usr/bin/env node
// lib/ton/core.ts against the compiled UniPad TON contracts (contracts/ton). Every fixture in
// scripts/fixtures/ton-pad.json comes from contracts/ton/scripts/gen-web-fixtures.ts, which runs
// the real curve in @ton/sandbox: states reached by real trades, the contract's own quoteBuy /
// quoteSell getter answers, and message bodies serialized by the Tact-generated wrappers.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ton = await import("../lib/ton/core.ts");
const { Cell } = await import("@ton/core");
const fx = JSON.parse(readFileSync(new URL("./fixtures/ton-pad.json", import.meta.url), "utf8"));
const B = (s) => BigInt(s);
const st = (s) => ({ virtualTon: B(s.virtualTon), sold: B(s.sold), tonReserve: B(s.tonReserve), tradeFeeBps: s.tradeFeeBps, kCut: ton.kCutFor(s.curveVersion ?? 1, B(s.platformSupply ?? "0")) });

test("quoteBuy matches the curve's getter to the nanoTON, incl. the graduation partial fill", () => {
  let partial = 0;
  for (const s of fx.states) {
    for (const b of s.buys) {
      const q = ton.quoteBuy(st(s.state), B(b.tonIn));
      assert.deepEqual(
        { tokensOut: q.tokensOut, tonUsed: q.tonUsed, fee: q.fee, refund: q.refund },
        { tokensOut: B(b.tokensOut), tonUsed: B(b.tonUsed), fee: B(b.fee), refund: B(b.refund) },
      );
      if (q.refund > 0n) partial++;
    }
  }
  assert.ok(partial > 0, "fixtures cover the partial fill");
});

test("quoteSell matches the curve's getter to the nanoTON", () => {
  for (const s of fx.states) {
    for (const x of s.sells) {
      const q = ton.quoteSell(st(s.state), B(x.amount));
      assert.deepEqual({ tonOut: q.tonOut, fee: q.fee, gross: q.gross }, { tonOut: B(x.tonOut), fee: B(x.fee), gross: B(x.gross) });
    }
  }
});

test("message bodies are byte-identical to the Tact wrappers", () => {
  const hex = (c) => c.toBoc().toString("hex");
  const a = fx.bodies.createLaunch.args;
  assert.equal(hex(ton.createLaunchBody({ ...a, virtualTon: B(a.virtualTon), openBuyTon: B(a.openBuyTon) })), fx.bodies.createLaunch.hex);
  const b = fx.bodies.buy.args;
  assert.equal(hex(ton.buyBody({ ...b, tonIn: B(b.tonIn), minTokensOut: B(b.minTokensOut) })), fx.bodies.buy.hex);
  assert.equal(hex(ton.claimFeesBody()), fx.bodies.claimFees.hex);
  const f = fx.bodies.setFees.args;
  assert.equal(hex(ton.setFeesBody({ ...f, createFee: B(f.createFee) })), fx.bodies.setFees.hex);
  const bo = fx.bodies.setBounds.args;
  assert.equal(hex(ton.setBoundsBody({ defaultVirtualTon: B(bo.defaultVirtualTon), minVirtualTon: B(bo.minVirtualTon), maxVirtualTon: B(bo.maxVirtualTon), lockSeconds: bo.lockSeconds })), fx.bodies.setBounds.hex);
  assert.equal(hex(ton.setTreasuryBody(fx.bodies.setTreasury.args.treasury)), fx.bodies.setTreasury.hex);
  assert.equal(hex(ton.setPausedBody(true)), fx.bodies.setPaused.hex);
  assert.ok(Cell.fromBoc(Buffer.from(fx.bodies.buy.hex, "hex"))[0]);
});

test("curve shape: graduation raise is 2.95 x virtual TON and the pool opens at the last curve price", () => {
  const v = 4000n * 10n ** 9n;
  assert.equal(ton.graduationRaise(v), (v * 59n) / 20n); // v1 shape (no k-cut)
  const end = { virtualTon: v, sold: ton.CURVE_SUPPLY, tonReserve: ton.graduationRaise(v) };
  const pxEnd = ton.spotPrice(end) / 1e9; // TON per base unit
  const pxPool = Number(ton.graduationRaise(v)) / Number(ton.POOL_SUPPLY) / 1e9;
  assert.ok(Math.abs(pxEnd / pxPool - 1) < 1e-6);
});

test("config: testnet live with a factory, mainnet not deployed", () => {
  const t = ton.tonChain("ton-testnet");
  assert.ok(t && ton.tonLive(t) && ton.isTonAddress(t.factory));
  const main = ton.tonChain("ton-mainnet");
  assert.equal(ton.tonLive(main), false, "mainnet stays off until deployed");
  assert.equal(main.factory, "EQCnHCVngtYb_n80k2Xm23nFiTTSIAT06nYk1KDB9nFvprg8", "the deterministic mainnet factory (contracts/ton mainnet-rehearsal)");
});
