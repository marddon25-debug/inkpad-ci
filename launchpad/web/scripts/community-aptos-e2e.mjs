// Opt-in e2e (not in npm test): Aptos community joins through the running API, with fresh
// throwaway keys (memory only). Each fresh address is unused on mainnet, so the chain reports
// its own address as its authentication key: the positive path is checked against REAL mainnet.
//   KV_REST_API_URL= KV_REST_API_TOKEN= npx next dev -H 127.0.0.1 -p 3112
//   node scripts/community-aptos-e2e.mjs   (one run per few minutes: the API rate-limits writes)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const A = require("@aptos-labs/ts-sdk");

const APP = process.env.APP_URL ?? "http://127.0.0.1:3112";
const chain = "aptos-mainnet";
const token = "0x" + "0".repeat(63) + "1::aptos_coin::AptosCoin";
const pad = (a) => "0x" + a.replace(/^0x/, "").padStart(64, "0");
const hex = (b) => "0x" + Buffer.from(b).toString("hex");

// Mirrors lib/community.ts communityMessage (the server rebuilds it; any drift = 403).
const message = (wallet, action, at) => [
  `Pad community ${action}`, `wallet: ${pad(wallet)}`, "wallet type: aptos", `chain: ${chain}`, `token: ${token}`, `at: ${at}`,
  "No transaction, no gas: this only records your membership.",
].join("\n");
const full = (text, at, extra = "") => `APTOS\n${extra}message: ${text}\nnonce: ${at}`;

const legacy = () => { const k = A.Ed25519PrivateKey.generate(); const pub = k.publicKey(); return { k, pub: hex(pub.toUint8Array()), address: pub.authKey().toString(), wrap: false }; };
const single = () => { const k = A.Ed25519PrivateKey.generate(); const any = new A.AnyPublicKey(k.publicKey()); return { k, pub: hex(any.bcsToBytes()), address: any.authKey().toString(), wrap: true }; };
const secp = () => { const k = A.Secp256k1PrivateKey.generate(); const any = new A.AnyPublicKey(k.publicKey()); return { k, pub: hex(any.bcsToBytes()), address: any.authKey().toString(), wrap: true }; };

const sign = (w, action, at, { extra = "", rawSig = false, address = w.address } = {}) => {
  const fullMessage = full(message(address, action, at), at, extra);
  const s = w.k.sign(new TextEncoder().encode(fullMessage));
  return { publicKey: w.pub, signature: w.wrap && !rawSig ? hex(new A.AnySignature(s).bcsToBytes()) : hex(s.toUint8Array()), fullMessage };
};
const post = async (wallet, action, at, signature) => {
  const r = await fetch(`${APP}/api/community`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain, token, wallet, walletKind: "aptos", action, at, signature, symbol: "APT" }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const out = [];
const check = (name, ok, extra = "") => out.push(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`);
let t = Date.now();
const at = () => ++t;

const L = legacy(), S = single(), K = secp();
let r, base;
{ const a = at(); r = await post(L.address, "join", a, sign(L, "join", a)); base = (r.body?.members ?? 1) - 1; check("legacy Ed25519 account joins", r.status === 200 && r.body?.joined === true, `${r.status} ${JSON.stringify(r.body).slice(0, 80)}`); }
{ const a = at(); r = await post(S.address, "join", a, sign(S, "join", a)); check("SingleKey Ed25519 joins (wrapped signature)", r.status === 200 && r.body?.members === base + 2, `${r.status} ${r.body?.error ?? ""}`); }
{ const a = at(); r = await post(K.address, "join", a, sign(K, "join", a)); check("SingleKey secp256k1 joins", r.status === 200 && r.body?.members === base + 3, `${r.status} ${r.body?.error ?? ""}`); }
{ const a = at(); r = await post(S.address, "leave", a, sign(S, "leave", a, { rawSig: true })); check("SingleKey leave with a bare signature", r.status === 200 && r.body?.joined === false, `${r.status} ${r.body?.error ?? ""}`); }
{ const a = at(); r = await post(L.address, "leave", a, sign(L, "leave", a, { extra: `application: ${APP}\nchainId: 1\n` })); check("leave signed with optional AIP-62 lines", r.status === 200 && r.body?.joined === false, `${r.status} ${r.body?.error ?? ""}`); }
{ const a = at(); r = await post("0x1", "join", a, sign(L, "join", a, { address: "0x1" })); check("own key claiming 0x1 (on-chain auth key 0x1) -> 403", r.status === 403, `${r.status}`); }
{ const a = at(); const s = sign(K, "join", a); r = await post(K.address, "leave", a, { ...s }); check("join signature reused as leave -> 403", r.status === 403, `${r.status}`); }
{ const a = at(); const s = sign(L, "join", a); r = await post(L.address, "join", a + 1, s); check("nonce != signed time -> 403", r.status === 403, `${r.status}`); }
{ const a = at(); const s = sign(L, "join", a); r = await post(L.address, "join", a, { ...s, fullMessage: s.fullMessage.replace("APTOS\n", "APTOS\nnote: x\n") }); check("altered full message -> 403", r.status === 403, `${r.status}`); }
{ const a = at(); const s = sign(L, "join", a); r = await post(L.address, "join", a, { ...s, publicKey: S.pub }); check("someone else's public key -> 403", r.status === 403, `${r.status}`); }
{ const g = await (await fetch(`${APP}/api/community?chain=${chain}&token=${encodeURIComponent(token)}&me=apt:${pad(K.address)}`)).json(); check("GET shows the secp256k1 member", g.joined === true && g.recent?.some((x) => x.wallet === `apt:${pad(K.address)}`), `${g.members}`); }

console.log(out.join("\n"));
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
