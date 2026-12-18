// Web Push with no extra dependency: VAPID (RFC 8292) request signing and aes128gcm payload
// encryption (RFC 8291), on node:crypto. Node only (never imported by a client module); no
// "server-only" guard so scripts/webpush-core.test.mjs can round-trip it.
//
// The payload is encrypted to the browser's own subscription keys, so the push service relaying it
// (Google / Mozilla / Apple) cannot read it. We only ever push alert text and a UniPad URL.
import crypto from "node:crypto";

export interface VapidKeys {
  /** uncompressed P-256 point, base64url (65 bytes) - what the browser's applicationServerKey takes */
  publicKey: string;
  /** private scalar, base64url (32 bytes) */
  privateKey: string;
}

export interface PushSubscriptionJson {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

export const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
export const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

export function generateVapidKeys(): VapidKeys {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

function privateKeyObject(keys: VapidKeys): crypto.KeyObject {
  const pub = unb64u(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("bad VAPID public key");
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: keys.privateKey },
    format: "jwk",
  });
}

/** The browser vendors' push services. A subscription is user input and the server POSTs to it, so
 *  only these hosts are accepted - never an arbitrary URL the server could be pointed at. */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export function pushEndpointOk(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > 1024) return false;
  try {
    const u = new URL(endpoint);
    if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
    return PUSH_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

/** The `Authorization` header value for one push request (JWT valid 12 h, audience = push origin). */
export function vapidAuthorization(endpoint: string, subject: string, keys: VapidKeys, nowSec = Math.floor(Date.now() / 1000)): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: nowSec + 12 * 3600, sub: subject })));
  const data = `${header}.${claims}`;
  const sig = crypto.sign("sha256", Buffer.from(data), { key: privateKeyObject(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64u(sig)}, k=${keys.publicKey}`;
}

const hmac = (key: Uint8Array, data: Uint8Array): Buffer => crypto.createHmac("sha256", key).update(data).digest();

/** RFC 8291 aes128gcm body for one record. `salt` / `asKeys` are injectable for tests only. */
export function encryptPayload(sub: PushSubscriptionJson, payload: string, opts: { salt?: Buffer; asEcdh?: crypto.ECDH } = {}): Buffer {
  const uaPublic = unb64u(sub.keys.p256dh);
  const authSecret = unb64u(sub.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error("bad subscription keys");
  const as = opts.asEcdh ?? crypto.createECDH("prime256v1");
  if (!opts.asEcdh) as.generateKeys();
  const asPublic = as.getPublicKey();
  const shared = as.computeSecret(uaPublic);
  const salt = opts.salt ?? crypto.randomBytes(16);

  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from("Content-Encoding: nonce\0"), Buffer.from([1])])).subarray(0, 12);

  const plain = Buffer.concat([Buffer.from(payload, "utf8"), Buffer.from([2])]); // last-record delimiter, no padding
  if (plain.length > 3900) throw new Error("push payload too large");
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}
