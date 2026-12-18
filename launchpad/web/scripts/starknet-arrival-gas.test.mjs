// Gas for the Starknet step of a buy paid from another chain (owner 2026-12-08: a first buy from a Solana wallet sent
// its USDC, then stopped at the Starknet swap: the new STARKPad account had no STRK and the token page had switched the
// bridge's gas top-up off). Offline: the pure rules in lib/starknet/payCross.ts, and source pins on the two callers.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const ROOT = new URL("../", import.meta.url).pathname;
const { routeGasTopUp, arrivalGasOk, gasFirst, wantsGasTopUp, ARRIVAL_GAS_FLOOR_RAW, GAS_TOPUP_BELOW_RAW } = await import("../lib/starknet/payCross.ts");

const STRK = 10n ** 18n;
const avnu = { kind: "avnu", sell: "0x1", buy: "0x2", sellSymbol: "USDC", buySymbol: "STARKPAD", amount: "9445016", out: "1" };
// the two live quotes for 10 USDC from Solana (starkpad.fun, 2026-12-08): with and without the top-up
const lsGas = { kind: "layerswap", network: "SOLANA_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: 10, receive: 9.445016, seconds: 11, refuel: { amount: 10.22793729, symbol: "STRK" } };
const lsBare = { kind: "layerswap", network: "SOLANA_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: 10, receive: 9.946922, seconds: 11 };
const cctp = { kind: "cctp", chainId: 8453, domain: 6, usdc: "0x3", amount: "10000000", maxFee: "0", mode: "fast", seconds: 20 };
const R = (id, legs) => ({ id, legs, starknetSigner: legs.some((l) => l.kind === "avnu" || l.kind === "snfee") });

test("the gas a route brings: Layerswap's top-up, only when it arrives as STRK", () => {
  assert.equal(routeGasTopUp(R("a", [lsGas, avnu])), 10_227_937n * 10n ** 12n);
  assert.equal(routeGasTopUp(R("b", [lsBare, avnu])), 0n);
  assert.equal(routeGasTopUp(R("c", [cctp, avnu])), 0n);
  assert.equal(routeGasTopUp(R("d", [{ ...lsGas, refuel: { amount: 0.0002, symbol: "ETH" } }, avnu])), 0n);
  assert.equal(routeGasTopUp(R("e", [{ ...lsGas, refuel: { amount: NaN, symbol: "STRK" } }, avnu])), 0n);
  // a leg of another kind carrying a "refuel" field is not a top-up
  assert.equal(routeGasTopUp(R("f", [{ ...cctp, refuel: { amount: 5, symbol: "STRK" } }, avnu])), 0n);
});

test("a route with a Starknet step starts only when that step can be paid", () => {
  // the reported case: a new account (0 STRK), no top-up, an arrival swap to sign
  assert.equal(arrivalGasOk(R("bare", [lsBare, avnu]), 0n), false);
  assert.equal(arrivalGasOk(R("circle", [cctp, avnu]), 0n), false);
  // the same buy with the top-up on finishes
  assert.equal(arrivalGasOk(R("gas", [lsGas, avnu]), 0n), true);
  // STRK already in the account pays it
  assert.equal(arrivalGasOk(R("bare", [lsBare, avnu]), ARRIVAL_GAS_FLOOR_RAW), true);
  assert.equal(arrivalGasOk(R("bare", [lsBare, avnu]), ARRIVAL_GAS_FLOOR_RAW - 1n), false);
  // an unread balance is never assumed to be enough
  assert.equal(arrivalGasOk(R("bare", [lsBare, avnu]), null), false);
  assert.equal(arrivalGasOk(R("gas", [lsGas, avnu]), null), true);
  // no Starknet step (the tokens simply arrive): nothing to pay
  assert.equal(arrivalGasOk(R("direct", [lsBare]), 0n), true);
  // measured 2026-12-08: an AVNU swap costs 0.39-0.81 STRK, so the floor must clear one swap with room
  assert.ok(ARRIVAL_GAS_FLOOR_RAW >= STRK && ARRIVAL_GAS_FLOOR_RAW <= 3n * STRK);
  assert.equal(arrivalGasOk(R("bare", [lsBare, avnu]), 8n * STRK / 10n), false, "0.8 STRK cannot carry a swap that may cost 0.81");
});

test("routes the account can finish come first; the order is otherwise kept", () => {
  const list = [R("circle", [cctp, avnu]), R("gas1", [lsGas, avnu]), R("bare", [lsBare, avnu]), R("gas2", [lsGas, avnu])];
  assert.deepEqual(gasFirst(list, 0n).map((r) => r.id), ["gas1", "gas2", "circle", "bare"]);
  assert.deepEqual(gasFirst(list, 2n * STRK).map((r) => r.id), ["circle", "gas1", "bare", "gas2"]);
  assert.deepEqual(gasFirst([], 0n), []);
});

test("the top-up's default: on under 1 STRK and when the balance is unread", () => {
  assert.equal(wantsGasTopUp(null), true);
  assert.equal(wantsGasTopUp(0n), true);
  assert.equal(wantsGasTopUp(GAS_TOPUP_BELOW_RAW - 1n), true);
  assert.equal(wantsGasTopUp(GAS_TOPUP_BELOW_RAW), false);
  assert.equal(GAS_TOPUP_BELOW_RAW, 5n * STRK);
  assert.equal(wantsGasTopUp(2n * STRK), true, "2 STRK is a few swaps: the top-up stays on");
});

test("the token page no longer switches the top-up off for the STRK reserve", () => {
  const ba = fs.readFileSync(ROOT + "components/starknet/BridgeAny.tsx", "utf8");
  assert.doesNotMatch(ba, /strkReserve > 0n\) \{ refuelTouched\.current = true; setRefuel\(false\)/);
  // the only caller of setRefuel left there is the user's own checkbox
  assert.equal((ba.match(/setRefuel\(/g) ?? []).length, 1);
  assert.match(ba, /refuelTouched\.current = true; setRefuel\(e\.target\.checked\)/);
});

test("the engine: top-up follows the live STRK balance, gas-ready routes first, and a refusal BEFORE anything is sent", () => {
  const en = fs.readFileSync(ROOT + "components/starknet/bridgeInEngine.ts", "utf8");
  assert.match(en, /setRefuel\(wantsGasTopUp\(strkHeld\)\)/);
  assert.doesNotMatch(en, /refuelFor/); // decided once per address before: a balance spent later left it off
  assert.match(en, /gasFirst\(list, strkRef\.current\)/);
  const go = en.slice(en.indexOf("async function go()"));
  const guard = go.indexOf("if (conn?.wallet.local && route.starknetSigner && !arrivalGasOk(route, 0n))");
  assert.ok(guard > 0, "the guard is in go()");
  assert.match(go.slice(guard, guard + 600), /if \(!arrivalGasOk\(route, strk\)\) \{ setErr\(NO_ARRIVAL_GAS\); return; \}/);
  assert.match(go.slice(guard, guard + 600), /if \(strk === null\) \{ setErr\([^)]*nothing was sent[^)]*\); return; \}/);
  // before the run is created and before any wallet is asked for anything
  for (const later of ["setRun({ route", "eth_sendTransaction", "solanaSendTx(", "executeStarknet("]) assert.ok(go.indexOf(later) > guard, `${later} comes after the guard`);
  assert.match(en, /export const NO_ARRIVAL_GAS = "[^"]*Nothing was sent\.[^"]*"/);
  assert.doesNotMatch(en.match(/export const NO_ARRIVAL_GAS = "([^"]*)"/)[1], /UniPad|—/);
});
