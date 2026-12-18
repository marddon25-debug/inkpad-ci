#!/usr/bin/env node
// ADMIN TOOL for the pad v3.1 platform receiver powers (2026-10-15): hand a launch's creator rewards
// and creator tax to its COMMUNITY - the holders at this moment.
//
//   node --experimental-strip-types community-snapshot.mjs --chain <key> --token <0x..> [--block <n>]
//        [--rpc <url>] [--manifest <file>] [--ref <text>] [--out <web/public/community>] [--from-block <n>]
//        [--step <n>] [--send-anvil]
//
// 1. Snapshot: every holder's balance of the token at --block (default: latest), rebuilt from the
//    token's Transfer logs (the indexer) from the pad's fromBlock. EXCLUDED: the pool / pair, the
//    pad, its router, locker, presale vault, bundler, curve graduator + its V2 locker, the launch's
//    RewardsVault, its CommunityPool, the token itself, the zero and dead addresses.
// 2. Merkle tree of (holder, balance) - web/lib/communityRewards.ts, the leaf CommunityPool checks.
// 3. Writes the proof file the app serves: <out>/<chainKey>/<token>/epoch-<n>.json.
// 4. Prints the one transaction for the platform owner: TimelockLocker.setCommunity(token, root,
//    total, ref). It holds no key and sends nothing on a real chain. --send-anvil sends it from
//    anvil's unlocked account on a LOCAL FORK only (127.0.0.1), for the rehearsal.
// Publish the proof file with the app (it is a static file under web/public).
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, "../../../web");
const V = "file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/index.js";
const { createPublicClient, createWalletClient, http, parseAbi, getAddress, parseAbiItem, defineChain } = await import(V);
register(new URL("file://" + WEB + "/scripts/ts-esm-hook.mjs"));
const { buildCommunityTree, verifyCommunityProof } = await import("file://" + WEB + "/lib/communityRewards.ts");

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const flag = (n) => args.includes(`--${n}`);
const chainKey = opt("chain");
const token = getAddress(opt("token") ?? "0x0000000000000000000000000000000000000000");
if (!chainKey || /^0x0+$/.test(token)) { console.error("usage: --chain <key> --token <0x..>"); process.exit(2); }
const U = chainKey.replace(/-/g, "_").toUpperCase();
const man = {};
for (const line of readFileSync(opt("manifest", join(HERE, "run-live/manifest.env")), "utf8").split("\n")) {
  const m = line.match(/^([A-Z0-9_a-z]+)=(.*)$/);
  if (m) man[m[1]] = m[2];
}
const need = (k) => { if (!man[k]) throw new Error(`manifest has no ${k}`); return getAddress(man[k]); };
const pad = need(`PAD_${U}_launchpad`);
const locker = need(`PAD_${U}_locker`);
const machinery = [pad, locker, need(`PAD_${U}_router`), man[`PAD_${U}_presaleVault`], man[`BUNDLER_${U}`],
  man[`PAD_${U}_curveGraduator`], man[`PAD_${U}_curveV2Locker`], man[`SWAPROUTER_${U}`], man[`CAPPED_${U}`]]
  .filter(Boolean).map((a) => getAddress(a));

const deploySh = readFileSync(join(HERE, "deploy.sh"), "utf8");
const realRpc = deploySh.match(new RegExp(`\\n  ${chainKey} (https?://\\S+)`))?.[1];
const rpc = opt("rpc", realRpc);
const pub = createPublicClient({ transport: http(rpc) });
const chainId = await pub.getChainId();
const block = opt("block") ? BigInt(opt("block")) : await pub.getBlockNumber();

const padAbi = parseAbi(["function vaultOf(address) view returns (address)"]);
const lockerAbi = parseAbi([
  "function receiverOf(address) view returns (address,uint8,address,uint8,address)",
  "function owner() view returns (address)",
  "function setCommunity(address,bytes32,uint256,string) returns (address,uint256)",
]);
const poolAbi = parseAbi(["function epoch() view returns (uint256)"]);
const launch = await pub.readContract({ address: pad, abi: parseAbi(["function poolOf(address) view returns (address)"]), functionName: "poolOf", args: [token] }).catch(() => null);
const vault = await pub.readContract({ address: pad, abi: padAbi, functionName: "vaultOf", args: [token] });
const [, , , , communityPool] = await pub.readContract({ address: locker, abi: lockerAbi, functionName: "receiverOf", args: [token] });
// a curve that graduated into a v2 pair: the token's pair()
const pair = await pub.readContract({ address: token, abi: parseAbi(["function pair() view returns (address)"]), functionName: "pair" }).catch(() => null);
const ZERO = "0x0000000000000000000000000000000000000000";
const excluded = new Set([...machinery, launch, vault, communityPool, pair, token, ZERO, "0x000000000000000000000000000000000000dEaD"]
  .filter(Boolean).map((a) => getAddress(a)));

// the indexer: balances from Transfer logs
const from = BigInt(opt("from-block", man[`PAD_${U}_fromBlock`] ?? "0"));
const step = BigInt(opt("step", "2000"));
const ev = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const bal = new Map();
for (let a = from; a <= block; a += step) {
  const b = a + step - 1n > block ? block : a + step - 1n;
  const logs = await pub.getLogs({ address: token, event: ev, fromBlock: a, toBlock: b });
  for (const l of logs) {
    const { from: f, to: t, value } = l.args;
    bal.set(f, (bal.get(f) ?? 0n) - value);
    bal.set(t, (bal.get(t) ?? 0n) + value);
  }
}
const holders = [...bal.entries()].filter(([a, v]) => v > 0n && !excluded.has(getAddress(a))).map(([address, v]) => ({ address, weight: v.toString() }));
const tree = buildCommunityTree(holders);
for (const [addr, p] of Object.entries(tree.proofs)) {
  if (!verifyCommunityProof(tree.root, addr, BigInt(p.weight), p.proof)) throw new Error(`proof for ${addr} does not verify`);
}
const epoch = /^0x0+$/.test(communityPool) ? 1 : Number(await pub.readContract({ address: communityPool, abi: poolAbi, functionName: "epoch" })) + 1;
const ref = opt("ref", `${chainKey}:${token}:block-${block}:epoch-${epoch}`);
const file = {
  version: 1, chainId, chainKey, token: token.toLowerCase(), locker, epoch, root: tree.root, total: tree.total.toString(),
  snapshotBlock: Number(block), snapshotRef: ref, excluded: [...excluded], holders: tree.proofs,
};
const out = join(opt("out", join(WEB, "public/community")), chainKey, token.toLowerCase());
mkdirSync(out, { recursive: true });
writeFileSync(join(out, `epoch-${epoch}.json`), JSON.stringify(file, null, 1) + "\n");
console.log(`SNAPSHOT ${holders.length} holders at block ${block}, total ${tree.total}, root ${tree.root}`);
console.log(`PROOFS ${join(out, `epoch-${epoch}.json`)}`);
console.log(`OWNER TX (the locker owner ${await pub.readContract({ address: locker, abi: lockerAbi, functionName: "owner" })} signs):`);
console.log(`  cast send ${locker} 'setCommunity(address,bytes32,uint256,string)' ${token} ${tree.root} ${tree.total} '${ref}' --rpc-url ${realRpc ?? rpc}`);

if (flag("send-anvil")) {
  if (!/127\.0\.0\.1|localhost/.test(rpc)) { console.error("--send-anvil is for a local fork only"); process.exit(3); }
  const owner = await pub.readContract({ address: locker, abi: lockerAbi, functionName: "owner" });
  const chain = defineChain({ id: chainId, name: "fork", nativeCurrency: { name: "n", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const w = createWalletClient({ account: owner, chain, transport: http(rpc) });
  const h = await w.writeContract({ address: locker, abi: lockerAbi, functionName: "setCommunity", args: [token, tree.root, tree.total, ref] });
  const r = await pub.waitForTransactionReceipt({ hash: h });
  console.log(`SENT setCommunity on the fork: ${r.status} (${h})`);
}
