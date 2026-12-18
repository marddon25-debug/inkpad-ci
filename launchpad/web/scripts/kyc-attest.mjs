#!/usr/bin/env node
// Sign a creator KYC attestation as the platform owner and post it.
// The key arrives on STDIN and never reaches argv, disk or shell history.
import { privateKeyToAccount } from "viem/accounts";
const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
const creator = process.env.KYC_CREATOR;
const verified = process.env.KYC_VERIFIED !== "false";
const base = process.env.KYC_BASE || "https://0xvault.dev/launchpad";
if (!creator) { console.error("STOP: set KYC_CREATOR"); process.exit(1); }

const key = await new Promise((r) => { let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>r(s.trim())); });
if (!key) { console.error("STOP: no key on stdin"); process.exit(1); }
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
if (account.address.toLowerCase() !== OWNER.toLowerCase()) {
  console.error(`STOP: key derives ${account.address}, platform owner is ${OWNER}`); process.exit(1);
}
// Must match lib/server/verify.ts verificationMessage() byte for byte.
const { getAddress } = await import("viem");
const message = `0xvault.fun creator verification\ncreator: ${getAddress(creator)}\nverified: ${verified}`;
const signature = await account.signMessage({ message });
console.log(`  signing as ${account.address}`);
console.log(`  attesting  ${getAddress(creator)} -> verified: ${verified}`);
const res = await fetch(`${base}/api/verify`, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ creator: getAddress(creator), verified, signature }),
});
const body = await res.text();
console.log(`  http ${res.status}  ${body}`);
if (!res.ok) process.exit(1);
