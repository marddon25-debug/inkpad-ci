// Web Push core (lib/push/webpushCore.ts): an encrypted payload must decrypt with the browser's own
// keys exactly as RFC 8291 specifies, and the VAPID JWT must verify against the public key.
import assert from "node:assert/strict";
import test from "node:test";
import crypto from "node:crypto";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const wp = await import("../lib/push/webpushCore.ts");

const hmac = (k, d) => crypto.createHmac("sha256", k).update(d).digest();

/** The browser side of RFC 8291 (what Chrome/Firefox do on receipt). */
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = uaEcdh.computeSecret(asPublic);
  const prkKey = hmac(authSecret, shared);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0"), uaEcdh.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  assert.equal(plain[plain.length - 1], 2); // last-record delimiter
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

test("aes128gcm payload round-trips with the subscription's keys", () => {
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  const auth = crypto.randomBytes(16);
  const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: wp.b64u(ua.getPublicKey()), auth: wp.b64u(auth) } };
  const msg = JSON.stringify({ title: "Stop-loss triggered · $FOO", url: "/launchpad/token/0x1?execute=x" });
  const body = wp.encryptPayload(sub, msg);
  assert.equal(body.readUInt32BE(16), 4096);
  assert.equal(decrypt(body, ua, auth), msg);
  // A different browser's keys cannot read it.
  const other = crypto.createECDH("prime256v1");
  other.generateKeys();
  assert.throws(() => decrypt(body, other, auth));
});

test("VAPID authorization is an ES256 JWT for the push origin, verifiable with the public key", () => {
  const keys = wp.generateVapidKeys();
  const h = wp.vapidAuthorization("https://updates.push.services.mozilla.com/wpush/v2/xyz", "https://unipad.club", keys, 1_760_000_000);
  const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h);
  assert.ok(m);
  assert.equal(m[4], keys.publicKey);
  const claims = JSON.parse(Buffer.from(m[2], "base64url").toString());
  assert.equal(claims.aud, "https://updates.push.services.mozilla.com");
  assert.equal(claims.exp, 1_760_000_000 + 12 * 3600);
  const pub = wp.unb64u(keys.publicKey);
  const key = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: wp.b64u(pub.subarray(1, 33)), y: wp.b64u(pub.subarray(33)) }, format: "jwk" });
  assert.ok(crypto.verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(m[3], "base64url")));
});

test("only the browser vendors' push services are accepted", () => {
  assert.equal(wp.pushEndpointOk("https://fcm.googleapis.com/fcm/send/x"), true);
  assert.equal(wp.pushEndpointOk("https://updates.push.services.mozilla.com/wpush/v2/x"), true);
  assert.equal(wp.pushEndpointOk("https://web.push.apple.com/QAbc"), true);
  assert.equal(wp.pushEndpointOk("https://wns2-par02p.notify.windows.com/w/?token=x"), true);
  assert.equal(wp.pushEndpointOk("https://example.com/x"), false);
  assert.equal(wp.pushEndpointOk("https://fcm.googleapis.com.evil.com/x"), false);
  assert.equal(wp.pushEndpointOk("https://fcm.googleapis.com:8443/x"), false);
  assert.equal(wp.pushEndpointOk("http://fcm.googleapis.com/x"), false);
  assert.equal(wp.pushEndpointOk("https://localhost/x"), false);
  assert.equal(wp.pushEndpointOk("https://127.0.0.1/x"), false);
  assert.equal(wp.pushEndpointOk("https://[::1]/x"), false);
  assert.equal(wp.pushEndpointOk("https://intranet/x"), false);
  assert.equal(wp.pushEndpointOk("https://u:p@fcm.googleapis.com/x"), false);
});
