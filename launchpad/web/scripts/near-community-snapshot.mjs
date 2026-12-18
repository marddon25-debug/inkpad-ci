#!/usr/bin/env node
// Snapshot an Pad NEAR market's holders and (optionally) commit them as its community epoch.
//
//   node --experimental-strip-types scripts/near-community-snapshot.mjs \
//     --chain near-testnet --token <symbol>.<factory> [--epoch N] [--force]
//     [--send --owner-key <path to the owner's near-cli key json> [--yes-mainnet]]
//
// 1. Pins a final block and reads `holders` (200 per page) and `rewards()` AT that block.
// 2. Drops zero balances and the accounts that are not community: the market itself, the Ref
//    exchange, the factory (and legacy factories), wNEAR, and the all-zero implicit burn account.
//    weight = balance; holders sorted by account id.
// 3. Builds the merkle tree of lib/near/community.ts (the contract's leaf/node rules), checks
//    every proof, and writes web/public/near-community/<token>/<epoch>.json. The epoch defaults
//    to rewards().epochs (the one set_community will open). An existing file is never replaced
//    unless --force.
// 4. snapshot_ref = "/near-community/<token>/<epoch>.json#sha256=<sha256 of the file bytes>".
//    Without --send it prints the exact near-cli-rs command for the factory owner. With --send
//    it runs that command with `sign-with-access-key-file <path>` (the key is never read or
//    printed by this script), then reads rewards() back.
// The file has to be deployed with the web app before holders can claim (the page reads it from
// the same static path).
import { register } from "node:module";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const chains = await import("../lib/chains.ts");
const near = await import("../lib/near/padNear.ts");
const com = await import("../lib/near/community.ts");
const rpc = await import("../lib/near/rpc.ts");

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function args(argv) {
  const out = { send: false, force: false, yesMainnet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { const v = argv[++i]; if (v === undefined || v.startsWith("--")) throw new Error(`${a} needs a value`); return v; };
    if (a === "--chain") out.chain = val();
    else if (a === "--token") out.token = val();
    else if (a === "--epoch") out.epoch = val();
    else if (a === "--owner-key") out.ownerKey = val();
    else if (a === "--send") out.send = true;
    else if (a === "--force") out.force = true;
    else if (a === "--yes-mainnet") out.yesMainnet = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return out;
}

const shq = (s) => (/^[A-Za-z0-9_./:@=,+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

async function main() {
  const a = args(process.argv.slice(2));
  if (a.help || !a.chain || !a.token) {
    console.log("usage: --chain near-testnet|near-mainnet --token <id> [--epoch N] [--force] [--send --owner-key <key.json> [--yes-mainnet]]");
    process.exit(a.help ? 0 : 2);
  }
  const cfg = chains.nearChain(a.chain);
  if (!cfg) throw new Error(`unknown chain ${a.chain}`);
  if (!chains.nearLive(cfg)) throw new Error(`${cfg.label} is not live (lib/chains.ts)`);
  const token = a.token;
  if (!chains.isNearMarketAccount(cfg, token)) throw new Error(`${token} is not a market account of ${cfg.label}'s factories`);
  const factory = token.slice(token.indexOf(".") + 1);
  if (a.send && cfg.mainnet && !a.yesMainnet) throw new Error("refusing to send on mainnet without --yes-mainnet");

  // 1. one final block for every read
  const block = await rpc.nearRpc(cfg.rpcUrls, "block", { finality: "final" });
  const height = block.header.height;
  const rewards = await com.readRewards(cfg, token, height);
  const epoch = a.epoch === undefined ? rewards.epochs : Number(a.epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error("bad --epoch");
  if (a.send && epoch !== rewards.epochs) throw new Error(`set_community opens epoch ${rewards.epochs}; this snapshot is for epoch ${epoch}`);

  const holders = [];
  for (let offset = 0; ; offset += 200) {
    const page = await rpc.nearView(cfg.rpcUrls, token, "holders", { offset, limit: 200 }, { blockId: height });
    holders.push(...page);
    if (page.length < 200) break;
  }
  // 2. exclusions
  const excluded = com.excludedHolders(cfg, token);
  const entries = com.snapshotEntries(holders, excluded);
  if (entries.length === 0) throw new Error("no community holders to snapshot");

  // 3. tree + self-check
  const tree = await com.buildTree(entries);
  for (const e of entries) {
    if (!(await com.verifyProof(e.account, e.weight, tree.proofs.get(e.account), tree.root))) throw new Error(`proof self-check failed for ${e.account}`);
  }
  const rel = com.snapshotPath(token, epoch);
  const file = {
    token, chain: cfg.key, epoch, root: tree.root, total_weight: tree.totalWeight.toString(), snapshot_block: height, snapshot_ref: rel,
    holders: entries.map((e) => ({ account: e.account, weight: e.weight.toString(), proof: tree.proofs.get(e.account) })),
  };
  const bytes = new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
  const out = path.join(WEB, "public", rel);
  if (existsSync(out) && !a.force) {
    const prev = readFileSync(out);
    if (Buffer.compare(prev, Buffer.from(bytes)) !== 0) throw new Error(`${path.relative(WEB, out)} exists with different content (epoch already snapshotted?); pass --force to replace it`);
  }
  mkdirSync(path.dirname(out), { recursive: true });
  writeFileSync(out, bytes);
  const ref = await com.snapshotRef(token, epoch, bytes);
  const dropped = holders.filter((h) => BigInt(h.balance) > 0n && (excluded.has(h.account_id) || com.isBurnAccount(h.account_id)));
  console.log(`snapshot of ${token} at block ${height}: ${entries.length} holders, total weight ${tree.totalWeight}, root ${tree.root}`);
  if (dropped.length) console.log(`excluded: ${dropped.map((h) => `${h.account_id} (${near.formatUnits(BigInt(h.balance), 6, 0)})`).join(", ")}`);
  console.log(`wrote ${path.relative(WEB, out)}`);
  console.log(`snapshot_ref ${ref}`);
  console.log(`current mode ${rewards.mode}${rewards.epoch !== null ? ` (epoch ${rewards.epoch})` : ""}, receiver ${rewards.receiver}`);

  // 4. the owner's call
  const owner = (await near.readFactoryConfig({ rpcUrls: cfg.rpcUrls, factory })).owner;
  const json = JSON.stringify(com.setCommunityArgs(token, tree.root, tree.totalWeight, ref));
  const cmd = (key) => ["contract", "call-function", "as-transaction", factory, "set_community", "json-args", json, "prepaid-gas", "100.0 Tgas",
    "attached-deposit", "0.005 NEAR", "sign-as", owner, "network-config", cfg.network, "sign-with-access-key-file", key, "send"];
  if (!a.send) {
    console.log("\nTo open the epoch, the factory owner runs (deploy the file first so holders can claim):\n");
    console.log(["near", ...cmd("<path-to-owner-key.json>")].map(shq).join(" "));
    return;
  }
  if (!a.ownerKey || !existsSync(a.ownerKey)) throw new Error("--send needs --owner-key <existing key file>");
  console.log(`\nsending set_community on ${factory} as ${owner} (key file ${a.ownerKey})…`);
  const r = spawnSync("near", cmd(a.ownerKey), { stdio: "inherit" });
  if (r.status !== 0) throw new Error(`near-cli exited ${r.status ?? r.signal}`);
  const after = await com.readRewards(cfg, token);
  if (after.mode !== "Community" || after.epoch !== epoch || after.current?.root !== tree.root) {
    throw new Error(`rewards() does not show the new epoch yet: ${JSON.stringify({ mode: after.mode, epoch: after.epoch, root: after.current?.root })}`);
  }
  console.log(`epoch ${epoch} is open: community mode, root ${after.current.root}`);
}

main().catch((e) => {
  console.error(`error: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
});
