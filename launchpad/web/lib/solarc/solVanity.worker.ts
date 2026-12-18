// Solana vanity grinder, one Web Worker of a pool (the public /tools page). WebCrypto Ed25519 generates
// keypairs natively, 256 in flight; a hit's 32-byte seed is read from the JWK and leaves this worker once,
// to the page, which offers it for download (a Solana key cannot be derived from a seed AND land on a
// pattern, so it is not recoverable from the visitor's wallet — the page says so).
import bs58 from "bs58";

let running = false;
const b64u = (s: string) => { s = s.replace(/-/g, "+").replace(/_/g, "/"); while (s.length % 4) s += "="; const bin = atob(s); return Uint8Array.from(bin, (c) => c.charCodeAt(0)); };

async function grind(prefix: string, suffix: string, caseSensitive: boolean) {
  const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
  const head = norm(prefix), tail = norm(suffix);
  let tried = 0, last = performance.now(), lastTried = 0;
  while (running) {
    const pairs = await Promise.all(Array.from({ length: 256 }, () => crypto.subtle.generateKey({ name: "Ed25519" } as EcKeyGenParams, true, ["sign", "verify"]) as Promise<CryptoKeyPair>));
    const pubs = await Promise.all(pairs.map((kp) => crypto.subtle.exportKey("raw", kp.publicKey)));
    if (!running) return;
    for (let i = 0; i < pairs.length; i++) {
      tried++;
      const pub = new Uint8Array(pubs[i]);
      const b58 = bs58.encode(pub);
      const n = norm(b58);
      if (n.startsWith(head) && n.endsWith(tail)) {
        const jwk = (await crypto.subtle.exportKey("jwk", pairs[i].privateKey)) as JsonWebKey & { d: string };
        const secret = new Uint8Array(64); secret.set(b64u(jwk.d), 0); secret.set(pub, 32);
        running = false;
        postMessage({ type: "found", address: b58, secret: bs58.encode(secret), tried });
        return;
      }
    }
    const now = performance.now();
    if (now - last >= 300) { postMessage({ type: "progress", tried, perSecond: Math.round(((tried - lastTried) / (now - last)) * 1000) }); last = now; lastTried = tried; }
  }
}

self.onmessage = (e: MessageEvent<{ type: "start"; prefix: string; suffix: string; caseSensitive: boolean } | { type: "stop" }>) => {
  const m = e.data;
  if (m.type === "stop") { running = false; return; }
  if (running) return;
  running = true;
  grind(m.prefix, m.suffix, m.caseSensitive).catch((err) => { running = false; postMessage({ type: "error", message: err instanceof Error ? err.message : "WebCrypto Ed25519 is not available in this browser." }); });
};
export {};
