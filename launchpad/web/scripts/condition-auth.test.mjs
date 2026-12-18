// The wallet-ownership capability on the conditional-order API (lib/live/conditionAuthCore.ts): it
// must accept a fresh signature from the maker and REFUSE everything else — another signer, a maker
// mismatch, an expired or too-far-future expiry, a tampered message. This is what stops one wallet
// touching another wallet's advanced orders.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { privateKeyToAccount } = await import("viem/accounts");
const { verifyConditionAuth } = await import("../lib/live/conditionAuthCore.ts");
const { conditionAuthMessage, CONDITION_AUTH_TTL_MS } = await import("../lib/live/conditionTypes.ts");

const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"); // anvil #1
const other = privateKeyToAccount("0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba"); // anvil #2
const now = 1_700_000_000_000;

async function header(maker, exp, signer = acct) {
  const signature = await signer.signMessage({ message: conditionAuthMessage(maker, exp) });
  return Buffer.from(JSON.stringify({ maker: maker.toLowerCase(), exp, signature }), "utf8").toString("base64");
}

test("accepts a fresh signature from the maker", async () => {
  const exp = now + CONDITION_AUTH_TTL_MS;
  const h = await header(acct.address, exp);
  assert.equal(await verifyConditionAuth(h, acct.address, now), true);
});

test("refuses a signature from another wallet", async () => {
  const exp = now + CONDITION_AUTH_TTL_MS;
  // signed by `other`, but the header claims `acct` is the maker → recovery mismatch
  const signature = await other.signMessage({ message: conditionAuthMessage(acct.address, exp) });
  const h = Buffer.from(JSON.stringify({ maker: acct.address.toLowerCase(), exp, signature }), "utf8").toString("base64");
  assert.equal(await verifyConditionAuth(h, acct.address, now), false);
});

test("refuses when the request maker differs from the capability", async () => {
  const exp = now + CONDITION_AUTH_TTL_MS;
  const h = await header(acct.address, exp);
  assert.equal(await verifyConditionAuth(h, other.address, now), false); // victim's address, attacker's token
});

test("refuses an expired or too-far-future capability", async () => {
  assert.equal(await verifyConditionAuth(await header(acct.address, now - 1), acct.address, now), false);
  assert.equal(await verifyConditionAuth(await header(acct.address, now + 1000 * 60 * 60 * 24), acct.address, now), false); // > max TTL
});

test("refuses a tampered expiry (signature no longer matches the message)", async () => {
  const exp = now + CONDITION_AUTH_TTL_MS;
  const signature = await acct.signMessage({ message: conditionAuthMessage(acct.address, exp) });
  // keep the real signature but change exp in the header → recovered message differs → refuse
  const h = Buffer.from(JSON.stringify({ maker: acct.address.toLowerCase(), exp: exp + 60_000, signature }), "utf8").toString("base64");
  assert.equal(await verifyConditionAuth(h, acct.address, now), false);
});

test("refuses malformed input", async () => {
  assert.equal(await verifyConditionAuth(null, acct.address, now), false);
  assert.equal(await verifyConditionAuth("not-base64-json!!", acct.address, now), false);
  assert.equal(await verifyConditionAuth(Buffer.from("{}", "utf8").toString("base64"), acct.address, now), false);
});
