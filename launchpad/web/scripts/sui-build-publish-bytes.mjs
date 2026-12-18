#!/usr/bin/env node
// Builds the Sui launchpad package (contracts/sui/pad_launch) for the MAINNET build env and writes
// lib/generated/sui-launchpad-publish.json: the exact module bytes + dependencies the owner dashboard
// publishes (tx.publish + 0x2::package::make_immutable), with the package digest Sui will record.
//
//   node scripts/sui-build-publish-bytes.mjs           # build + write the JSON
//   node scripts/sui-build-publish-bytes.mjs --check   # build + compare with the checked-in JSON (exit 1 if stale)
//
// KEYLESS: the sui CLI runs with contracts/sui/keyless-client.json (empty in-memory keystore, no active
// address) and `--no-tree-shaking`, so it needs no wallet and no package-resolution RPC (SUI_RELEASE.md).
// The package is built from a temp COPY of its sources: other sessions run `sui move test` on the same
// package, and two builds sharing one build/ folder can clobber each other. Bytecode does not depend on
// the path. Nothing here signs, publishes or touches a network wallet.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blake2b } from "@noble/hashes/blake2.js";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHPAD = path.resolve(WEB, "..");
const PKG = path.join(LAUNCHPAD, "contracts/sui/pad_launch");
const KEYLESS = path.join(LAUNCHPAD, "contracts/sui/keyless-client.json");
const PARAMS = path.join(LAUNCHPAD, "contracts/ops/move-mainnet-2026-10-12/params.json");
const OUT = path.join(WEB, "lib/generated/sui-launchpad-publish.json");
const SOURCES = ["sources/launchpad.move", "sources/math.move"];

const hex = (u) => Buffer.from(u).toString("hex");
const fromB64 = (s) => new Uint8Array(Buffer.from(s, "base64"));
const fromHexAddr = (a) => new Uint8Array(Buffer.from(a.replace(/^0x/, "").padStart(64, "0"), "hex"));

/** Sui's MovePackage digest: blake2b-256 over the sorted list of (blake2b-256 of each module) and
 *  each dependency id (32 bytes). Same rule as lib/sui/ownerAdmin.ts `suiPackageDigest`. */
export function packageDigest(modules, dependencies) {
  const parts = [...modules.map((m) => blake2b(fromB64(m), { dkLen: 32 })), ...dependencies.map(fromHexAddr)];
  parts.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const h = blake2b.create({ dkLen: 32 });
  for (const p of parts) h.update(p);
  return hex(h.digest());
}

export function sourceSha256() {
  const h = createHash("sha256");
  for (const f of SOURCES) h.update(f).update("\0").update(readFileSync(path.join(PKG, f))).update("\0");
  return h.digest("hex");
}

function build() {
  const dir = mkdtempSync(path.join(tmpdir(), "sui-publish-bytes-"));
  try {
    const copy = path.join(dir, "pad_launch");
    for (const f of ["Move.toml", "Move.lock", "Published.toml", "sources"]) cpSync(path.join(PKG, f), path.join(copy, f), { recursive: true });
    const out = execFileSync("sui", ["move", "--client.config", KEYLESS, "build", "--build-env", "mainnet", "--path", copy,
      "--dump-bytecode-as-base64", "--warnings-are-errors", "--no-tree-shaking"], { cwd: LAUNCHPAD, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 << 20 });
    const json = JSON.parse(out.slice(out.indexOf("{")));
    const version = execFileSync("sui", ["--version"], { encoding: "utf8" }).trim();
    return { json, version };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function frameworkRev() {
  const lock = readFileSync(path.join(PKG, "Move.lock"), "utf8");
  const block = lock.split("[pinned.mainnet.Sui]")[1] ?? "";
  return /rev = "([0-9a-f]{40})"/.exec(block)?.[1] ?? null;
}

function main() {
  const check = process.argv.includes("--check");
  const { json, version } = build();
  if (!Array.isArray(json.modules) || json.modules.length !== 2) throw new Error("expected the launchpad and math modules");
  const dependencies = json.dependencies.map((d) => `0x${d.replace(/^0x/, "").padStart(64, "0")}`);
  const digest = packageDigest(json.modules, dependencies);
  const cliDigest = Array.isArray(json.digest) ? hex(Uint8Array.from(json.digest)) : null;
  if (cliDigest && cliDigest !== digest) throw new Error(`digest mismatch: CLI ${cliDigest}, computed ${digest}`);
  const params = JSON.parse(readFileSync(PARAMS, "utf8")).sui;
  const doc = {
    package: "pad_launch",
    network: "mainnet",
    buildEnv: "mainnet",
    policy: "immutable",
    cli: version,
    frameworkRev: frameworkRev(),
    sourceSha256: sourceSha256(),
    digest,
    modules: json.modules,
    dependencies,
    // The follow-up AdminCap PTB the dashboard offers after the publish (treasury = the owner's choice).
    // From contracts/ops/move-mainnet-2026-10-12/params.json; u64 values as decimal strings.
    configure: {
      platformFeeBps: params.platformFeeBps, creatorFeeBps: params.creatorFeeBps, platformShareBps: params.platformShareBps,
      supplyCutBps: params.supplyCutBps, createFee: params.createFee, virtualNative: params.virtualNative, virtualToken: params.virtualToken,
      curveSupply: params.curveSupply, poolSupply: params.poolSupply, graduationFee: params.graduationFee, computedAt: params.computedAt,
    },
  };
  if (check) {
    const cur = JSON.parse(readFileSync(OUT, "utf8"));
    const same = cur.digest === doc.digest && JSON.stringify(cur.modules) === JSON.stringify(doc.modules);
    console.log(same ? `up to date: ${digest}` : `STALE: checked-in ${cur.digest}, fresh build ${digest}`);
    process.exitCode = same ? 0 : 1;
    return;
  }
  writeFileSync(OUT, JSON.stringify(doc, null, 2) + "\n");
  console.log(JSON.stringify({ out: path.relative(WEB, OUT), digest, modules: json.modules.length, dependencies, cli: version }, null, 2));
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try { main(); } catch (e) { console.error(e?.stderr?.toString?.() || e.message || e); process.exitCode = 1; }
}
