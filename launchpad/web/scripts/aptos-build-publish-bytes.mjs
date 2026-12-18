#!/usr/bin/env node
// Builds the Aptos launchpad package (contracts/aptos/pad_launch_v3, IMMUTABLE) and writes
// lib/generated/aptos-launchpad-publish.json: the exact `0x1::code::publish_package_txn` arguments the owner
// dashboard publishes, compiled for a PLACEHOLDER address. Aptos bytecode embeds the publishing account as the
// module address, and the owner's wallet is only known in the browser, so the panel replaces the placeholder's 32
// bytes with the owner's address (lib/aptos/ownerAdmin.ts). That is byte-identical to compiling for the owner's
// address directly: scripts/aptos-owner-admin.test.mjs checks it against a direct compile, and `--check` here
// recompiles for a second address and compares.
//
//   node scripts/aptos-build-publish-bytes.mjs           # build + write the JSON
//   node scripts/aptos-build-publish-bytes.mjs --check   # rebuild, compare with the checked-in JSON, and prove the patch (exit 1 if not)
//
// Built from a temp COPY of the package (other sessions run `aptos move test` on it). Framework pinned in Move.toml
// (aptos-core e9051e97: the `mainnet` cache no longer compiles with aptos CLI 9.5.0). Nothing here signs or publishes.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PKG = path.resolve(WEB, "../contracts/aptos/pad_launch_v3");
const OUT = path.join(WEB, "lib/generated/aptos-launchpad-publish.json");
export const PLACEHOLDER = "0x" + "ab".repeat(32);

function payload(addr) {
  const dir = mkdtempSync(path.join(tmpdir(), "aptos-pub-"));
  try {
    cpSync(PKG, dir, { recursive: true, filter: (p) => !/\/(build|\.aptos)(\/|$)/.test(p.slice(PKG.length)) });
    const out = path.join(dir, "payload.json");
    execFileSync("aptos", ["move", "build-publish-payload", "--package-dir", dir, "--named-addresses", `pad=${addr}`, "--skip-fetch-latest-git-deps", "--included-artifacts", "none", "--json-output-file", out, "--assume-yes"], { stdio: "pipe", timeout: 900_000 });
    const j = JSON.parse(readFileSync(out, "utf8"));
    if (j.function_id !== "0x1::code::publish_package_txn") throw new Error(`unexpected payload ${j.function_id}`);
    return { metadata: j.args[0].value, code: j.args[1].value };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const sha = (hexes) => createHash("sha256").update(hexes.join("")).digest("hex");
const patch = (code, addr) => code.map((c) => c.replaceAll(PLACEHOLDER.slice(2), addr.slice(2).padStart(64, "0")));

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const built = payload(PLACEHOLDER);
  const src = ["sources/launchpad.move", "sources/curve_math.move", "Move.toml"].map((f) => readFileSync(path.join(PKG, f), "utf8"));
  const json = {
    package: "pad_launch_v3",
    module: "launchpad",
    upgradePolicy: "immutable",
    placeholder: PLACEHOLDER,
    function: "0x1::code::publish_package_txn",
    metadata: built.metadata,
    code: built.code,
    codeSha256: sha(built.code),
    sourceSha256: createHash("sha256").update(src.join("\n")).digest("hex"),
    builtWith: "aptos CLI 9.5.0, AptosFramework e9051e97",
  };
  if (process.argv.includes("--check")) {
    const have = JSON.parse(readFileSync(OUT, "utf8"));
    const same = have.metadata === json.metadata && sha(have.code) === json.codeSha256;
    const probe = "0x00a1b2c3d4e5f60718293a4b5c6d7e8f9001122334455667788990aabbccddee";
    const direct = payload(probe);
    const patchOk = sha(patch(json.code, probe)) === sha(direct.code) && direct.metadata === json.metadata;
    console.log(`checked-in bytes current: ${same}; placeholder patch == direct compile: ${patchOk}`);
    process.exit(same && patchOk ? 0 : 1);
  }
  writeFileSync(OUT, JSON.stringify(json, null, 1) + "\n");
  console.log(`wrote ${path.relative(WEB, OUT)}: ${json.code.length} modules, code sha256 ${json.codeSha256.slice(0, 16)}…`);
}
