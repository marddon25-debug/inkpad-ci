import assert from "node:assert/strict";
import { test } from "node:test";
import { ELYSIUM_WHYPE, ELYSPAD_LAUNCHPAD, holderClaimCalls } from "../lib/elysium/holderRewards.ts";

const vault = "0xf26bBB96b09cf5d49B3DDBCe12274C82c134b848";
const tok = "0x1111111111111111111111111111111111111111";

test("a holder's claim on a WHYPE vault is claim() then an unwrap of exactly what it pays (HYPE lands, no WHYPE left)", () => {
  const calls = holderClaimCalls({ token: tok, vault, quote: ELYSIUM_WHYPE, holdersBps: 5000 }, 123n);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].to, vault);
  assert.equal(calls[0].data, "0x4e71d92d"); // claim()
  assert.equal(calls[1].to, ELYSIUM_WHYPE);
  assert.ok(calls[1].data.startsWith("0x2e1a7d4d") && BigInt("0x" + calls[1].data.slice(10)) === 123n); // withdraw(123)
});

test("a vault paying another asset is a single claim(); nothing owed means no unwrap", () => {
  assert.equal(holderClaimCalls({ token: tok, vault, quote: "0xb47c0000000000000000000000000000000B65", holdersBps: 100 }, 5n).length, 1);
  assert.equal(holderClaimCalls({ token: tok, vault, quote: ELYSIUM_WHYPE, holdersBps: 100 }, 0n).length, 1);
});

test("the holder-rewards reader points at ElysPad's live pad", () => {
  assert.equal(ELYSPAD_LAUNCHPAD, "0x24b5bCB1791e5f5356e4F4C614F5731820373FBC");
});

test("a Boxa launch's holder claim is ONE hook.claimRewards(token, holder), paid to the holder; it needs the holder", () => {
  const hook = "0x00C002Cdae688F39a90CF2AD74c59421C9502aCC";
  const holder = "0x1a5055fec7784e3a2176e9f37bd6da027eadf2f2";
  const r = { token: tok, vault: hook, quote: "0x0000000000000000000000000000000000000000", holdersBps: 1000, kind: "boxa" };
  const calls = holderClaimCalls(r, 5n, holder);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, hook);
  assert.equal(calls[0].data.slice(0, 10), "0xf1e42ccd"); // claimRewards(address,address)
  assert.ok(calls[0].data.toLowerCase().includes(tok.slice(2).toLowerCase()) && calls[0].data.toLowerCase().includes(holder.slice(2)));
  assert.throws(() => holderClaimCalls(r, 5n));
});
