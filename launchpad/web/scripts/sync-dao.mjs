#!/usr/bin/env node
// Copy every contracts/deployments/dao-<chainId>.json into lib/generated/dao.json, keyed by the
// chain's key in lib/chains.ts. The /governance and /rewards pages read only that file.
//
//   node scripts/sync-dao.mjs           write lib/generated/dao.json
//   node scripts/sync-dao.mjs --check   exit 1 if it is out of date (writes nothing)
//
// Offline: reads two folders, touches no network, wallet or secret.
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/** chainId -> lib/chains.ts key. Mirrors DAO_CHAIN_KEYS in lib/dao/config.ts (a plain node
 *  script cannot import that .ts module); scripts/dao-ui.test.mjs asserts the two agree. */
export const DAO_CHAIN_KEYS = { 5042002: "arc-testnet", 5042: "arc-mainnet" };

const REQUIRED = ["base", "padToken", "staking", "governor", "timelock", "feeRouter", "referrals", "epochDistributor"];
const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** Build the generated table from `{file, json}` entries. Throws on anything malformed: a
 *  half-valid entry would make a page call an address that is not there. */
export function buildDaoTable(entries) {
  const out = {};
  for (const { file, json } of entries) {
    const chainId = Number(json?.chainId);
    const fromName = Number(/dao-(\d+)\.json$/.exec(file)?.[1]);
    if (!Number.isInteger(chainId) || chainId !== fromName) throw new Error(`${file}: chainId ${json?.chainId} does not match the file name`);
    const key = DAO_CHAIN_KEYS[chainId];
    if (!key) throw new Error(`${file}: chain ${chainId} has no key in DAO_CHAIN_KEYS - add it here and in lib/dao/config.ts`);
    for (const k of REQUIRED) if (!ADDR.test(String(json[k] ?? ""))) throw new Error(`${file}: "${k}" is missing or not an address`);
    out[key] = json;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

function main() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const depDir = path.join(here, "..", "..", "contracts", "deployments");
  const outFile = path.join(here, "..", "lib", "generated", "dao.json");
  const files = existsSync(depDir) ? readdirSync(depDir).filter((f) => /^dao-\d+\.json$/.test(f)).sort() : [];
  const table = buildDaoTable(files.map((f) => ({ file: f, json: JSON.parse(readFileSync(path.join(depDir, f), "utf8")) })));
  const text = JSON.stringify(table, null, 2) + "\n";
  const cur = existsSync(outFile) ? readFileSync(outFile, "utf8") : "";
  if (process.argv.includes("--check")) {
    if (cur !== text) {
      console.error(`lib/generated/dao.json is out of date (${files.length} deployment file(s)); run node scripts/sync-dao.mjs`);
      process.exit(1);
    }
    console.log(`dao.json up to date: ${Object.keys(table).join(", ") || "(no DAO deployments)"}`);
    return;
  }
  if (cur !== text) writeFileSync(outFile, text);
  console.log(`dao.json ${cur === text ? "unchanged" : "written"}: ${Object.keys(table).join(", ") || "(no DAO deployments)"}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
