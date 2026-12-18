// Opt-in e2e (not in npm test): Starknet community joins through the REAL on-chain
// is_valid_signature of an OZ account on a local starknet-devnet.
//   starknet-devnet --seed 0 --port 5050 --host 127.0.0.1 --accounts 3
//   KV_REST_API_URL= KV_REST_API_TOKEN= COMMUNITY_STARKNET_RPC=http://127.0.0.1:5050/rpc npx next dev -H 127.0.0.1 -p 3112
//   node scripts/community-starknet-e2e.mjs   (one run per few minutes: the API rate-limits writes)
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { Account, RpcProvider, typedData, hash } = require("starknet");
const { sha256, stringToBytes } = require("viem");

const DEVNET = "http://127.0.0.1:5050";
const APP = process.env.APP_URL ?? "http://127.0.0.1:3112";
const rpc = async (method, params = {}) => {
  const j = await (await fetch(`${DEVNET}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(JSON.stringify(j.error));
  return j.result;
};
const accts = await rpc("devnet_getPredeployedAccounts");
const [A, B] = accts;
const provider = new RpcProvider({ nodeUrl: `${DEVNET}/rpc` });

// Mirrors lib/community.ts exactly (the server rebuilds it; any drift = 403).
const feltHex = (v) => "0x" + BigInt(v).toString(16).padStart(64, "0");
const message = (wallet, chain, token, action, at) => [
  `Pad community ${action}`, `wallet: ${feltHex(wallet)}`, "wallet type: starknet", `chain: ${chain}`, `token: ${token}`, `at: ${at}`,
  "No transaction, no gas: this only records your membership.",
].join("\n");
const td = (text, action, chain) => ({
  types: {
    StarknetDomain: [{ name: "name", type: "shortstring" }, { name: "version", type: "shortstring" }, { name: "chainId", type: "shortstring" }, { name: "revision", type: "shortstring" }],
    Membership: [{ name: "action", type: "shortstring" }, { name: "community", type: "shortstring" }, { name: "digest", type: "felt" }],
  },
  primaryType: "Membership",
  domain: { name: "Pad", version: "1", chainId: "SN_MAIN", revision: "1" },
  message: { action: `community ${action}`, community: chain.slice(0, 31), digest: "0x" + sha256(stringToBytes(text)).slice(2, 64) },
});

const chain = "starknet";
// A fresh community per run, so reruns start from zero members.
const token = feltHex("0x" + [...crypto.getRandomValues(new Uint8Array(31))].map((b) => b.toString(16).padStart(2, "0")).join(""));
const sign = async (who, action, at) => {
  const acct = new Account({ provider, address: who.address, signer: who.private_key });
  const s = await acct.signMessage(td(message(who.address, chain, token, action, at), action, chain));
  return Array.isArray(s) ? s.map((x) => "0x" + BigInt(x).toString(16)) : ["0x" + s.r.toString(16), "0x" + s.s.toString(16)];
};
const post = async (body) => {
  const r = await fetch(`${APP}/api/community`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain, token, walletKind: "starknet", symbol: "E2E", ...body }) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const out = [];
const check = (name, ok, extra = "") => { out.push(`${ok ? "PASS" : "FAIL"} ${name} ${extra}`); };

// Direct on-chain sanity: the account itself answers VALID for its own signature.
const t0 = Date.now();
const sig0 = await sign(A, "join", t0);
const h = typedData.getMessageHash(td(message(A.address, chain, token, "join", t0), "join", chain), A.address);
const direct = await rpc("starknet_call", { request: { contract_address: A.address, entry_point_selector: hash.getSelectorFromName("is_valid_signature"), calldata: [h, "0x" + sig0.length.toString(16), ...sig0] }, block_id: "latest" });
check("account.is_valid_signature answers VALID", BigInt(direct[0]) === 0x56414c4944n, direct[0]);

let r = await post({ wallet: A.address, action: "join", at: t0, signature: sig0 });
check("A joins", r.status === 200 && r.body?.joined === true, JSON.stringify({ s: r.status, m: r.body?.members }));
const base = r.body?.members ?? 0;

r = await post({ wallet: A.address, action: "join", at: t0, signature: sig0 });
check("replayed join is a no-op", r.status === 200 && r.body?.members === base, `${r.status}`);

const t1 = Date.now() + 1;
r = await post({ wallet: B.address, action: "join", at: t1, signature: await sign(A, "join", t1) });
check("A's key signing for B -> 403", r.status === 403, `${r.status}`);

r = await post({ wallet: A.address, action: "join", at: t1, signature: sig0 });
check("signature from another time -> 403", r.status === 403, `${r.status}`);

r = await post({ wallet: A.address, action: "leave", at: t1, signature: ["0x1", "0x2"] });
check("garbage felts -> 403", r.status === 403, `${r.status}`);

const t2 = Date.now() + 2;
r = await post({ wallet: B.address, action: "join", at: t2, signature: await sign(B, "join", t2) });
check("B joins", r.status === 200 && r.body?.members === base + 1, `${r.status} ${r.body?.members}`);

const t3 = Date.now() + 3;
r = await post({ wallet: A.address, action: "leave", at: t3, signature: await sign(A, "leave", t3) });
check("A leaves", r.status === 200 && r.body?.joined === false && r.body?.members === base, `${r.status} ${r.body?.members}`);

r = await post({ wallet: A.address, action: "join", at: t0, signature: sig0 });
check("old join replayed after leave -> refused", r.status === 400, `${r.status} ${r.body?.error ?? ""}`);

const undeployed = feltHex("0x123456789abcdef");
r = await post({ wallet: undeployed, action: "join", at: t3, signature: ["0x1", "0x2"] });
check("undeployed account -> 403", r.status === 403, `${r.status}`);

const g = await (await fetch(`${APP}/api/community?chain=${chain}&token=${token}&me=stark:${feltHex(B.address)}`)).json();
check("GET shows B as member", g.joined === true && g.recent?.some((x) => x.wallet === `stark:${feltHex(B.address)}`), `${g.members}`);

console.log(out.join("\n"));
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
