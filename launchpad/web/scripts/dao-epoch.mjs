#!/usr/bin/env node
// BUILD (and optionally POST) one Pad DAO epoch: per-token holder rewards + the airdrop pool.
//
//   node --experimental-strip-types scripts/dao-epoch.mjs \
//     --deployment ../contracts/deployments/dao-5042002.json --rpc https://rpc.testnet.arc.io \
//     [--from <block>] [--to <block>] [--post]
//
// Defaults: the window starts where the last posted epoch ended (read from the output folder)
// or at the deployment block, and ends at the latest block. Output goes to
// public/dao-epochs/<chainId>/<id>.json (served statically - the claim page reads it, and anyone
// can re-run this script and diff the root before the challenge window closes).
//
// --post sends `EpochDistributor.propose` from EPOCH_POSTER_KEY (env). Without it nothing is sent.
import { register } from "node:module";
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http, parseAbi, parseAbiItem, getAddress } from "viem";
import { privateKeyToAccount } from "viem/accounts";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { tokenBlockWeights, allocate, addInto, buildTree } = await import("../lib/dao/epoch.ts");

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith("--")) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true]);
    return acc;
  }, []),
);
if (!args.deployment || !args.rpc) {
  console.error("usage: dao-epoch.mjs --deployment <dao-<chain>.json> --rpc <url> [--from N] [--to N] [--post]");
  process.exit(2);
}
const dep = JSON.parse(readFileSync(path.resolve(process.cwd(), args.deployment), "utf8"));
const client = createPublicClient({ transport: http(args.rpc, { timeout: 30_000 }) });
const chainId = await client.getChainId();
if (chainId !== Number(dep.chainId)) throw new Error(`RPC is chain ${chainId}, deployment is ${dep.chainId}`);
const STEP = BigInt(args.step ?? 3000); // Arc's public log endpoint answers 4,000-block spans

const outDir = path.join(here, "..", "public", "dao-epochs", String(chainId));
mkdirSync(outDir, { recursive: true });

const feesAbi = parseAbi([
  "function holderPool(address asset, address token) view returns (uint256)",
  "function airdropPool(address asset) view returns (uint256)",
]);
const padAbi = parseAbi(["function poolOf(address) view returns (address)", "function allTokens(uint256) view returns (address)"]);
const epochsAbi = parseAbi([
  "function epochCount() view returns (uint256)",
  "function propose(address asset, bytes32 root, uint256 total, address[] tokens, uint256[] amounts, uint256 airdropAmount, string uri) returns (uint256)",
]);
const FEE_COLLECTED = parseAbiItem(
  "event FeeCollected(address indexed token, address indexed trader, address indexed asset, uint256 amount, address creator, address referrer)",
);
const LAUNCHED = parseAbiItem(
  "event Launched(address indexed token, address indexed creator, uint8 mode, address pool, string name, string symbol, string metadataURI, uint256 totalSupply, uint64 timestamp)",
);
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

async function logs(params, from, to) {
  const all = [];
  for (let lo = from; lo <= to; lo += STEP) {
    const hi = lo + STEP - 1n < to ? lo + STEP - 1n : to;
    all.push(...(await client.getLogs({ ...params, fromBlock: lo, toBlock: hi })));
  }
  return all;
}

// ── window ──
const prev = readdirSync(outDir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(path.join(outDir, f), "utf8")));
const lastEnd = prev.reduce((m, e) => (BigInt(e.toBlock) > m ? BigInt(e.toBlock) : m), 0n);
const genesis = BigInt(dep.fromBlock);
const from = args.from ? BigInt(args.from) : lastEnd > 0n ? lastEnd : genesis;
const to = args.to ? BigInt(args.to) : await client.getBlockNumber();
if (to <= from) throw new Error(`empty window ${from}..${to}`);
const asset = getAddress(dep.base);
console.log(`chain ${chainId} · window ${from}..${to} · asset ${asset}`);

// ── launches and their pools ──
const launched = await logs({ address: dep.launchpad, event: LAUNCHED }, genesis, to);
const tokens = launched.map((l) => getAddress(l.args.token));
const base = new Set(
  [dep.launchpad, dep.router, dep.locker, dep.feeRouter, dep.epochDistributor, dep.staking, dep.timelock, "0x000000000000000000000000000000000000dEaD"].map((a) => a.toLowerCase()),
);

const amounts = new Map();
const drawTokens = [];
const drawAmounts = [];
for (const token of tokens) {
  const pool = await client.readContract({ address: dep.feeRouter, abi: feesAbi, functionName: "holderPool", args: [asset, token], blockNumber: to });
  if (pool === 0n) continue;
  const lp = await client.readContract({ address: dep.launchpad, abi: padAbi, functionName: "poolOf", args: [token] });
  const excluded = new Set([...base, token.toLowerCase(), lp.toLowerCase()]);
  const tx = await logs({ address: token, event: TRANSFER }, genesis, to);
  const transfers = tx.map((l) => ({ from: l.args.from, to: l.args.to, value: l.args.value, block: l.blockNumber, logIndex: l.logIndex }));
  const w = tokenBlockWeights(transfers, from, to, excluded);
  const share = allocate(pool, w);
  if (share.size === 0) continue; // nobody held it in the window: pool rolls to the next epoch
  let used = 0n;
  for (const v of share.values()) used += v;
  addInto(amounts, share);
  drawTokens.push(token);
  drawAmounts.push(used); // draw only what the tree pays; the floor dust stays pooled
  console.log(`  ${token} pool ${pool} → ${share.size} holders, ${used}`);
}

// ── airdrop: pro-rata to fees each trader PAID in the window (fees, never volume) ──
const air = await client.readContract({ address: dep.feeRouter, abi: feesAbi, functionName: "airdropPool", args: [asset], blockNumber: to });
const collected = await logs({ address: dep.feeRouter, event: FEE_COLLECTED, args: { asset } }, from + 1n, to);
const paid = new Map();
for (const l of collected) {
  const t = l.args.trader.toLowerCase();
  if (base.has(t)) continue;
  paid.set(t, (paid.get(t) ?? 0n) + l.args.amount);
}
const airShare = allocate(air, paid);
let airUsed = 0n;
for (const v of airShare.values()) airUsed += v;
addInto(amounts, airShare);
console.log(`  airdrop pool ${air} → ${airShare.size} traders, ${airUsed}`);

if (amounts.size === 0) {
  console.log("nothing to distribute in this window");
  process.exit(0);
}
const tree = buildTree(amounts);
const id = Number(await client.readContract({ address: dep.epochDistributor, abi: epochsAbi, functionName: "epochCount" }));
const file = path.join(outDir, `${id}.json`);
if (existsSync(file)) throw new Error(`${file} exists - epoch ${id} was already built`);
const doc = {
  id,
  chainId,
  asset,
  fromBlock: from.toString(),
  toBlock: to.toString(),
  root: tree.root,
  total: tree.total.toString(),
  tokens: drawTokens,
  amounts: drawAmounts.map(String),
  airdropAmount: airUsed.toString(),
  method: "holders: token-blocks inside the window, excluding pool/pad/router/locker/FeeRouter/distributor/staking/timelock/burn; airdrop: pro-rata to fees paid in the window",
  claims: tree.claims,
};
writeFileSync(file, JSON.stringify(doc, null, 1));
console.log(`epoch ${id}: root ${tree.root}, total ${tree.total}, ${Object.keys(tree.claims).length} claimants → ${file}`);

if (args.post) {
  const pk = process.env.EPOCH_POSTER_KEY;
  if (!pk) throw new Error("EPOCH_POSTER_KEY not set");
  const wallet = createWalletClient({ account: privateKeyToAccount(pk), transport: http(args.rpc) });
  const uri = `dao-epochs/${chainId}/${id}.json`;
  const hash = await wallet.writeContract({
    chain: null,
    address: dep.epochDistributor,
    abi: epochsAbi,
    functionName: "propose",
    args: [asset, tree.root, tree.total, drawTokens, drawAmounts, airUsed, uri],
  });
  const rcpt = await client.waitForTransactionReceipt({ hash });
  if (rcpt.status !== "success") throw new Error(`propose reverted: ${hash}`);
  console.log(`posted epoch ${id}: ${hash}`);
}
