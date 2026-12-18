#!/usr/bin/env node
// Clear a stuck pending transaction by REPLACING it: a 0-value self-send at the same nonce,
// priced far above whatever is sitting there. Standard remedy, and the only one that works
// when a wallet keeps re-bidding too low.
//
// Key on STDIN, never argv/disk/history; derived address checked before anything is sent.
import { createWalletClient, createPublicClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const RPC = process.env.ARC_RPC;
const EXPECT = (process.env.UNSTICK_ADDR || "0xa6274c9b22C127143B201294EDdc51C344444444").toLowerCase();
const arc = defineChain({ id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

const key = await new Promise((r) => { let s=""; process.stdin.on("data",d=>s+=d).on("end",()=>r(s.trim())); });
if (!key) { console.error("STOP: no key on stdin"); process.exit(1); }
const account = privateKeyToAccount(key.startsWith("0x") ? key : `0x${key}`);
if (account.address.toLowerCase() !== EXPECT) { console.error(`STOP: key derives ${account.address}`); process.exit(1); }

const pub = createPublicClient({ chain: arc, transport: http(RPC) });
const wal = createWalletClient({ account, chain: arc, transport: http(RPC) });

const latest = await pub.getTransactionCount({ address: account.address, blockTag: "latest" });
const pending = await pub.getTransactionCount({ address: account.address, blockTag: "pending" });
console.log(`  ${account.address}`);
console.log(`  nonce latest ${latest} / pending ${pending} -> ${pending - latest} stuck`);
if (pending === latest) { console.log("  nothing stuck; nothing to do"); process.exit(0); }

const base = await pub.getGasPrice();
// Bid an order of magnitude over the going rate. The stuck tx's own price is not readable
// from this endpoint, so outbid generously rather than guess and fail again - 21000 gas at
// this price is a fraction of a cent, and a failed replacement costs another round trip.
const gasPrice = base * 12n;
console.log(`  network ${Number(base) / 1e9} gwei -> bidding ${Number(gasPrice) / 1e9} gwei`);

for (let n = latest; n < pending; n++) {
  try {
    const hash = await wal.sendTransaction({ to: account.address, value: 0n, nonce: n, gas: 21000n, gasPrice });
    console.log(`  nonce ${n}: replacement sent ${hash}`);
    const r = await pub.waitForTransactionReceipt({ hash });
    console.log(`  nonce ${n}: ${r.status}`);
  } catch (e) {
    console.log(`  nonce ${n}: ${String(e?.shortMessage || e?.message || e).split("\n")[0]}`);
  }
}
const after = await pub.getTransactionCount({ address: account.address, blockTag: "pending" });
const mined = await pub.getTransactionCount({ address: account.address, blockTag: "latest" });
console.log(`  now: latest ${mined} / pending ${after} -> ${after - mined} stuck`);
