// lib/stellar/errors.ts: host errors mapped by the contract that raised them (real diagnostic
// logs from the testnet RPC), wallet and network failures.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const e = await import("../lib/stellar/errors.ts");

const PAD = "CB7CZTYXC4REVUSEIS2CMBXYLJ6UUZEOUQLS4MLMCTSNCZ7TEK4IFZ6D";
const SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const TOK = "CDHU6DUMUJH4W3FGEWSHBVCHY3DLSVD5ILTHW7YYZIRNH5VKIKDA66TE";
const ROUTER = "CCJUD55AG6W5HAI5LRVNKAE5WDP5XGZBUDS5WNTIVDU7O264UZZE7BRD";
const ctx = { padId: PAD, xlmSac: SAC, router: ROUTER };
const log = (contract, code, extra = "") => `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n${extra}   0: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:"escalating error to VM trap from failed host function call: fail_with_error"\n   1: [Diagnostic Event] contract:${contract}, topics:[error, Error(Contract, #${code})], data:["failing with contract error", ${code}]\n   2: [Diagnostic Event] topics:[fn_call, ${contract}, x], data:[]`;

test("the same code means different things per contract", () => {
  assert.match(e.explainStellarError(log(PAD, 5), ctx), /^Name/);
  assert.match(e.explainStellarError(log(TOK, 5), ctx), /future pool/);
  assert.match(e.explainStellarError(log(PAD, 2), ctx), /paused/);
  assert.match(e.explainStellarError(log(TOK, 2), ctx), /fewer tokens/);
  assert.match(e.explainStellarError(log(SAC, 10), { ...ctx, action: "trade" }), /Not enough XLM/);
  assert.match(e.explainStellarError(log(PAD, 10), ctx), /create fee/);
});

test("every pad error has a sentence, including TermsChanged", () => {
  for (let i = 1; i <= 22; i++) assert.ok(e.PAD_ERRORS[i], `#${i}`);
  assert.match(e.explainStellarError(log(PAD, 16), ctx), /slippage/);
  assert.match(e.explainStellarError(log(PAD, 13), ctx), /graduated/);
  assert.match(e.explainStellarError(log(PAD, 22), ctx), /terms changed/);
});

test("the origin is the OLDEST error event (a pad escalating a SAC failure blames the SAC)", () => {
  const nested = `HostError: Error(Contract, #10)\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${PAD}, topics:[error, Error(Contract, #10)], data:"escalating"\n   1: [Diagnostic Event] contract:${SAC}, topics:[error, Error(Contract, #10)], data:["resulting balance is not within the allowed range", 1]`;
  const h = e.parseHostError(nested);
  assert.equal(h.contract, SAC);
  assert.equal(h.code, 10);
  assert.match(e.explainStellarError(nested, ctx), /Not enough XLM/);
});

test("non-contract failures", () => {
  assert.match(e.explainStellarError("HostError: Error(Auth, InvalidAction)", ctx), /not authorised/);
  assert.match(e.explainStellarError(new Error("User declined access"), ctx), /declined/);
  assert.match(e.explainStellarError(new Error("getEvents: the Stellar RPC timed out"), ctx), /could not be reached/);
  assert.match(e.explainStellarError(new Error("The network refused the transaction (txInsufficientBalance)."), ctx), /network fee/);
  assert.match(e.explainStellarError(log(ROUTER, 4, ""), { ...ctx, action: "swap" }), /Soroswap|slippage/);
});
