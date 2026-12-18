#!/usr/bin/env node
// HyperEVM BIG BLOCKS for one address: the deployer's switch, used only by live-run.sh (watch-step.zsh).
//
// HyperEVM's normal blocks hold 3,000,000 gas; five of pad v3's ten deploy transactions are larger
// (the Launchpad itself is 8.15M). Those only fit the 30M "big blocks" that come once a minute, and
// only for an address that turned them on: a HyperCore action, `evmUserModify {usingBigBlocks}`,
// signed by the SAME key (docs: hyperliquid-docs "HyperEVM > Dual-block architecture").
//
//   PK=… node hyperevm-big-blocks.mjs          turn big blocks ON (a no-op when already on)
//   PK=… node hyperevm-big-blocks.mjs --off    turn them OFF again (they are sticky: left on,
//                                              every later transaction waits for a big block)
//
// The signature is Hyperliquid's L1-action scheme, as its Python SDK computes it:
//   hash = keccak256(msgpack(action) ++ nonce as 8-byte big-endian ++ 0x00 [no vault])
//   EIP-712 {name "Exchange", version "1", chainId 1337, verifyingContract 0x0}, primaryType
//   Agent {source "a" (mainnet), connectionId hash}.
// A HyperCore action is only accepted from an existing HyperCore user. An address that has never
// held anything on HyperCore is refused, and making it one is a TRANSFER (e.g. a little HYPE sent to
// 0x2222…2222 on HyperEVM credits the same address on Core): this script never moves funds.
//
// THE KEY comes from the environment (PK) and nowhere else. Exit codes: 0 done, 2 bad input,
// 6 Hyperliquid refused, 7 not a HyperCore user yet, 8 the flag did not change.
import { encode } from "file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/@msgpack/msgpack/dist.esm/index.mjs";
const { keccak256, concat, toBytes, numberToBytes, parseSignature } = await import("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/index.js");
const { privateKeyToAccount } = await import("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/accounts/index.js");

const RPC = process.env.RPC ?? "https://rpc.hyperliquid.xyz/evm";
const API = process.env.HL_API ?? "https://api.hyperliquid.xyz";
const ON = !process.argv.includes("--off");
const PK = process.env.PK;
if (!PK || !/^0x[0-9a-fA-F]{64}$/.test(PK)) { console.error("PK must be set in the environment"); process.exit(2); }
const account = privateKeyToAccount(PK);
const post = async (url, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json, text };
};
const usingBigBlocks = async () => {
  const r = await post(RPC, { jsonrpc: "2.0", id: 1, method: "eth_usingBigBlocks", params: [account.address] });
  if (typeof r.json?.result !== "boolean") throw new Error(`eth_usingBigBlocks did not answer: ${r.text.slice(0, 160)}`);
  return r.json.result;
};

const now = await usingBigBlocks();
if (now === ON) { console.log(`BIGBLOCKS ${account.address} already ${ON ? "on" : "off"}`); process.exit(0); }

const role = await post(`${API}/info`, { type: "userRole", user: account.address });
if (role.status !== 200) { console.error(`Hyperliquid /info did not answer (${role.status}): ${role.text.slice(0, 160)}`); process.exit(6); }
if (role.json?.role === "missing") {
  console.error(`NOT A HYPERCORE USER: ${account.address} has never held anything on HyperCore, so Hyperliquid refuses its actions. Credit it on Core first (for example, send a little HYPE on HyperEVM from this address to 0x2222222222222222222222222222222222222222). That is a transfer of funds: it is the owner's to make.`);
  process.exit(7);
}

const action = { type: "evmUserModify", usingBigBlocks: ON }; // key order matters: it is hashed as msgpack
const nonce = Date.now();
const connectionId = keccak256(concat([encode(action), numberToBytes(BigInt(nonce), { size: 8 }), toBytes(0, { size: 1 })]));
const signature = await account.signTypedData({
  domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
  types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
  primaryType: "Agent",
  message: { source: "a", connectionId },
});
const { r, s, v } = parseSignature(signature);
// As the Python SDK sends them (to_hex of the integer): no leading zero nibbles. Verified against its
// test_l1_action_signing_matches vectors (mainnet and testnet r, s, v all equal).
const bare = (hex) => `0x${BigInt(hex).toString(16)}`;
const res = await post(`${API}/exchange`, { action, nonce, signature: { r: bare(r), s: bare(s), v: Number(v) }, vaultAddress: null });
if (res.status !== 200 || res.json?.status !== "ok") { console.error(`Hyperliquid refused evmUserModify (${res.status}): ${res.text.slice(0, 240)}`); process.exit(6); }

for (let i = 0; i < 20; i++) {
  if ((await usingBigBlocks()) === ON) { console.log(`BIGBLOCKS ${account.address} now ${ON ? "on" : "off"}`); process.exit(0); }
  await new Promise((resolve) => setTimeout(resolve, 1_500));
}
console.error(`Hyperliquid accepted the action, but eth_usingBigBlocks still reads ${!ON} after 30 s.`);
process.exit(8);
