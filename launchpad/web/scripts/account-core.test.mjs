// UniPad accounts core (lib/account/core.ts): the sign-in session message + token, username rules,
// avatar validation. The browser and the server build the SAME bytes from this module, so a session
// signed here must decode and recover to the signer, and every malformed / stale token must fail.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { privateKeyToAccount } from "viem/accounts";
import { recoverMessageAddress } from "viem";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const core = await import("../lib/account/core.ts");

const acct = privateKeyToAccount("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d");
const now = 1_760_000_000_000;

async function signed(claims) {
  const sig = await acct.signMessage({ message: core.sessionMessage(claims) });
  return core.encodeSession(claims, sig);
}

test("a signed session decodes and recovers to the signing wallet", async () => {
  const claims = { a: acct.address.toLowerCase(), iat: now, exp: now + core.SESSION_TTL_MS, n: "abcdef0123456789" };
  const token = await signed(claims);
  const d = core.decodeSession(token, now + 1000);
  assert.ok(d);
  assert.deepEqual(d.claims, claims);
  const who = await recoverMessageAddress({ message: core.sessionMessage(d.claims), signature: d.signature });
  assert.equal(who.toLowerCase(), claims.a);
  assert.match(core.sessionMessage(claims), /cannot move funds or sign trades/);
});

test("expired, future-dated, over-long and malformed sessions are refused", async () => {
  const a = acct.address.toLowerCase();
  const ok = { a, iat: now, exp: now + 3600_000, n: "abcdef0123456789" };
  assert.equal(core.decodeSession(await signed(ok), now + 3600_001), null); // expired
  assert.equal(core.decodeSession(await signed({ ...ok, iat: now + 3600_000, exp: now + 7200_000 }), now), null); // issued in the future
  assert.equal(core.decodeSession(await signed({ ...ok, exp: now + core.SESSION_MAX_TTL_MS + 1 }), now), null); // too long
  assert.equal(core.decodeSession(await signed({ ...ok, a: acct.address }), now).claims.a, a); // encoded lowercase (the message lowercases too)
  assert.equal(core.decodeSession(Buffer.from(JSON.stringify({ ...ok, a: acct.address, sig: "0x" + "11".repeat(65) })).toString("base64"), now), null); // a hand-made mixed-case token
  assert.equal(core.decodeSession(await signed({ ...ok, n: "x" }), now), null); // short nonce
  assert.equal(core.decodeSession("not base64 json", now), null);
  assert.equal(core.decodeSession("", now), null);
  assert.equal(core.decodeSession(Buffer.from(JSON.stringify({ ...ok, sig: "0x1234" })).toString("base64"), now), null); // bad sig shape
});

test("a session for one wallet does not recover to another", async () => {
  const other = "0x1111111111111111111111111111111111111111";
  const claims = { a: other, iat: now, exp: now + 3600_000, n: "abcdef0123456789" };
  const sig = await acct.signMessage({ message: core.sessionMessage(claims) }); // signed by acct, claims `other`
  const d = core.decodeSession(core.encodeSession(claims, sig), now);
  assert.ok(d); // shape is fine...
  const who = await recoverMessageAddress({ message: core.sessionMessage(d.claims), signature: d.signature });
  assert.notEqual(who.toLowerCase(), other); // ...but the signature is not from the claimed wallet
});

test("username rules", () => {
  assert.equal(core.validateUsername("alice_01"), null);
  assert.equal(core.validateUsername("@Alice"), null);
  assert.equal(core.normalizeUsername(" @Alice "), "alice");
  assert.ok(core.validateUsername("ab")); // too short
  assert.ok(core.validateUsername("a".repeat(21))); // too long
  assert.ok(core.validateUsername("bad-name"));
  assert.ok(core.validateUsername("0xdeadbeef")); // looks like an address
  assert.ok(core.validateUsername("unipad_team")); // brand-reserved prefix
  assert.ok(core.validateUsername("pad")); // reserved
  assert.ok(core.validateUsername("admin"));
  assert.ok(core.validateUsername("_alice"));
  assert.ok(core.validateUsername("al__ice"));
});

test("avatar: raster only, magic bytes must match, size capped", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32)]);
  const ok = core.parseAvatar("data:image/png;base64," + png.toString("base64"));
  assert.ok(!("error" in ok));
  assert.equal(ok.mime, "image/png");
  assert.ok("error" in core.parseAvatar("data:image/jpeg;base64," + png.toString("base64"))); // type lies
  assert.ok("error" in core.parseAvatar("data:image/svg+xml;base64," + Buffer.from("<svg onload=alert(1)>").toString("base64")));
  const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBP"), Buffer.alloc(8)]);
  assert.ok(!("error" in core.parseAvatar("data:image/webp;base64," + webp.toString("base64"))));
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(core.AVATAR_MAX_BYTES)]);
  assert.ok("error" in core.parseAvatar("data:image/jpeg;base64," + big.toString("base64")));
  assert.ok("error" in core.parseAvatar("https://example.com/a.png"));
});

test("cleanText is idempotent and strips markup brackets", () => {
  const x = core.cleanText("  <b>hi</b>   there  ", 280);
  assert.equal(x, "bhi/b there");
  assert.equal(core.cleanText(x, 280), x);
  assert.equal(core.cleanText("a".repeat(400), core.NOTE_MAX).length, core.NOTE_MAX);
});

test("sign-ins name the site in EIP-4361 form; site-less tokens die after the cutoff (audit 2026-11-02 SEC-3)", async () => {
  const a = acct.address.toLowerCase();
  const t0 = core.SESSION_SITE_REQUIRED_FROM + 60_000;
  const claims = { a, iat: t0, exp: t0 + core.SESSION_TTL_MS, n: "abcdef0123456789", d: "unipad.club" };
  const msg = core.sessionMessage(claims);
  assert.match(msg, /^unipad\.club wants you to sign in with your Ethereum account:\n0x[0-9a-fA-F]{40}\n\n/);
  assert.ok(msg.includes(`\n${acct.address}\n`)); // EIP-55 checksummed, as EIP-4361 requires
  assert.match(msg, /\nURI: https:\/\/unipad\.club\nVersion: 1\nChain ID: 5042\nNonce: abcdef0123456789\nIssued At: .+\nExpiration Time: .+$/);
  const d = core.decodeSession(await signed(claims), t0 + 1000);
  assert.deepEqual(d.claims, claims);
  assert.equal((await recoverMessageAddress({ message: core.sessionMessage(d.claims), signature: d.signature })).toLowerCase(), a);
  // a site-less token issued after the cutoff is refused; one issued before still works until it expires
  const { d: _drop, ...bare } = claims;
  assert.equal(core.decodeSession(await signed(bare), t0 + 1000), null);
  const before = { ...bare, iat: core.SESSION_SITE_REQUIRED_FROM - 60_000, exp: core.SESSION_SITE_REQUIRED_FROM + 3600_000 };
  assert.ok(core.decodeSession(await signed(before), core.SESSION_SITE_REQUIRED_FROM + 1000));
  // junk hosts and non-alphanumeric nonces on site tokens are refused
  assert.equal(core.decodeSession(await signed({ ...claims, d: "evil.example/x" }), t0 + 1000), null);
  assert.equal(core.decodeSession(await signed({ ...claims, n: "abc-def_0123" }), t0 + 1000), null);
});
