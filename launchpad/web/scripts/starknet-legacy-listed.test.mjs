// LEGACY_LISTED (2026-12-06): JOB was listed before the tax-pool-extension rule (its taxed pool has no
// STARKPad extension), so the chain read-back of our launch list refused it. The waiver names JOB
// alone, waives only that rule, and only on the read-back (legacy: true), never a new registration.
// Run on JOB's real mainnet receipt (scripts/fixtures/starknet-job-launch.json, reads recorded).
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const WEB = fileURLToPath(new URL("../", import.meta.url));

const PROBE = `
const fx = JSON.parse(process.env.FX);
const L = await import(${JSON.stringify(WEB + "lib/server/starknet/launches.ts")});
const rd = { call: async (c, e, d = []) => { const v = fx.calls[c + "|" + e + "|" + d.join(",")]; if (!v) throw new Error("unrecorded read " + e); return v; } };
const run = async (legacy) => { try { return "ok " + (await L.verifyLaunchEvents(fx.events, { creator: fx.creator, txHash: fx.tx, block: fx.block, legacy }, rd)).symbol; } catch (e) { return "refused " + e.message; } };
const out = { registration: await run(false), readBack: await run(true) };
L.LEGACY_LISTED.length = 0; // the same launch, unnamed
out.unnamed = await run(true);
console.log(JSON.stringify(out));`;

test("JOB: listed on the chain read-back only; unnamed, the same launch stays out", () => {
  const fx = readFileSync(new URL("./fixtures/starknet-job-launch.json", import.meta.url), "utf8");
  const raw = execFileSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", WEB + "scripts/sn-server-register.mjs", "--input-type=module", "-e", PROBE], {
    cwd: WEB, encoding: "utf8", env: { ...process.env, FX: fx, KV_REST_API_URL: "http://127.0.0.1:9/", KV_REST_API_TOKEN: "x", STARKNET_RPC_URL: "http://127.0.0.1:9/" }, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000,
  });
  const out = JSON.parse(raw.trim().split("\n").pop());
  assert.equal(out.readBack, "ok JOB");
  assert.match(out.registration, /^refused .*tax-pool extension/);
  assert.match(out.unnamed, /^refused .*tax-pool extension/);
});

test("the waiver is named, narrow, and the board says the chain list may be incomplete", () => {
  const l = readFileSync(new URL("../lib/server/starknet/launches.ts", import.meta.url), "utf8");
  assert.match(l, /LEGACY_LISTED: string\[\] = \["0x008a3bfc03ed5d7d3e4f185b7e8b13ce518aadbffb5878444371f23dd576c9bc"\]/);
  assert.match(l, /const waiveTaxExt = !!meta\.legacy && isLegacyListed\(token\);/);
  assert.match(readFileSync(new URL("../components/starknet/LaunchBoard.tsx", import.meta.url), "utf8"), /may be incomplete/);
});
