#!/usr/bin/env node
// Regenerate web/lib/generated/*.abi.ts from contracts/out/**.
//
//   cd contracts && ~/.foundry/bin/forge build --force && node script/sync-web-abis.mjs
//
// WHY THIS EXISTS. The app's ABIs were hand-copied, and one of them rotted: the pad gained a
// `gradV2` field in the MIDDLE of `getLaunch`'s struct (between `graduated` and `pool`) when
// the v2 graduation venue landed. A struct of all-static members encodes inline, so a 17-word
// answer decoded against a 16-component ABI does not come back short - it SHIFTS. `pool` reads
// as the gradV2 bool and the pool address lands in an int24 slot, where the decoder gives up
// with a message that names nothing in this codebase; meanwhile the zero struct a NON-launch
// returns still decodes cleanly, so the app answers "not a launch" for everything and throws
// for every real one. A one-command regeneration is the only way that stays fixed.
//
// It REFUSES to run against a v4-profile build, and the check MOVED because it was pointed at
// the one artifact that is never hijacked. `FOUNDRY_PROFILE=v4` used to compile the shared
// sources at cancun and write them into the same `out/`; it now writes `out-v4/` (see
// foundry.toml), so this is a belt-and-braces check on a stale tree rather than the wall it
// used to pretend to be. Either way it has to probe an artifact that a v4 build actually
// touches: `LaunchToken.sol` is compiled under three compiler profiles at once there, and
// Foundry then writes `LaunchToken.0.8.26.json` / `LaunchToken.0.8.35.json` /
// `LaunchToken.0.8.35.app.json` and NOT the plain `LaunchToken.json` - so the old guard read a
// default-profile leftover and passed while `Launchpad.json`, which is compiled under one
// profile and keeps its plain name, had been overwritten at cancun. Measured: a v4 build
// changed 71 of the 92 shared artifacts and `LaunchToken.json` was not one of them.
//
// So the guard now checks EVERY artifact it is about to write, which is also the only set it
// has any business asserting on.
//
// Adding a contract here is one line in TARGETS. Deleting one is deliberate: an ABI the app
// still imports and this script no longer writes is an ABI that will rot again.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, "../out");
const OUT_V4 = resolve(here, "../out-v4");
const GEN = resolve(here, "../../web/lib/generated");
const CHECK = process.argv.includes("--check");

/** [artifact root, artifact, generated file, exported name, pretty?, evm, compiler prefix] */
const TARGETS = [
  [OUT, "Launchpad.sol/Launchpad.json", "launchpad.abi.ts", "launchpadAbi", true, "berlin", "0.8.35"],
  [OUT, "LaunchToken.sol/LaunchToken.json", "launchToken.abi.ts", "launchTokenAbi", false, "berlin", "0.8.35"],
  [OUT, "LaunchRouter.sol/LaunchRouter.json", "router.abi.ts", "routerAbi", false, "berlin", "0.8.35"],
  [OUT, "TimelockLocker.sol/TimelockLocker.json", "locker.abi.ts", "lockerAbi", false, "berlin", "0.8.35"],
  [OUT, "PresaleVault.sol/PresaleVault.json", "presaleVault.abi.ts", "presaleVaultAbi", false, "berlin", "0.8.35"],
  [OUT, "RewardsVault.sol/RewardsVault.json", "rewardsVault.abi.ts", "rewardsVaultAbi", false, "berlin", "0.8.35"],
  [OUT, "WETH9.sol/WETH9.json", "weth.abi.ts", "wethAbi", false, "berlin", "0.8.35"],
  [OUT, "V2Launcher.sol/V2Launcher.json", "v2Launcher.abi.ts", "v2LauncherAbi", false, "berlin", "0.8.35"],
  [OUT, "V2DividendRouter.sol/V2DividendRouter.json", "v2DividendRouter.abi.ts", "v2DividendRouterAbi", false, "berlin", "0.8.35"],
  [OUT, "ArcV3Launcher.sol/ArcV3Launcher.json", "arcV3Launcher.abi.ts", "arcV3LauncherAbi", false, "berlin", "0.8.35"],
  [OUT, "ArcAllocationVault.sol/ArcAllocationVault.json", "arcAllocationVault.abi.ts", "arcAllocationVaultAbi", false, "berlin", "0.8.35"],
  [OUT, "ArcV4Launcher.sol/ArcV4Launcher.json", "arcV4Launcher.abi.ts", "arcV4LauncherAbi", false, "berlin", "0.8.35"],
  [OUT, "ArcSwapRouter.sol/ArcSwapRouter.json", "arcSwapRouter.abi.ts", "arcSwapRouterAbi", false, "berlin", "0.8.35"],
  [OUT, "CappedSwapRouter.sol/CappedSwapRouter.json", "cappedSwapRouter.abi.ts", "cappedSwapRouterAbi", false, "berlin", "0.8.35"],
  [OUT, "LaunchBundler.sol/LaunchBundler.json", "launchBundler.abi.ts", "launchBundlerAbi", false, "berlin", "0.8.35"],
  [OUT_V4, "V4Launcher.sol/V4Launcher.json", "v4Launcher.abi.ts", "v4LauncherAbi", false, "cancun", "0.8.26"],
];

const load = (root, rel) => JSON.parse(readFileSync(resolve(root, rel), "utf8"));

// ── the profile guard ────────────────────────────────────────────────────────────────
const profiles = new Set();
for (const [root, artifact, , , , expectedEvm, expectedCompiler] of TARGETS) {
  const m = load(root, artifact).metadata;
  if (!m?.settings || !m?.compiler?.version) {
    console.error(
      `refusing to write: ${root}/${artifact} has no normal compiler metadata. ` +
        "Coverage/lint artifacts cannot prove an ABI release.\nRebuild both profiles first: " +
        "`forge build --force && FOUNDRY_PROFILE=v4 forge build --force`.",
    );
    process.exit(1);
  }
  const evmVersion = m.settings.evmVersion;
  const compiler = m.compiler.version;
  profiles.add(`${evmVersion}/${compiler}`);
  if (evmVersion !== expectedEvm || !compiler.startsWith(expectedCompiler)) {
    console.error(
      `refusing to write: ${root}/${artifact} was built at ${evmVersion}/${compiler}, not ` +
        `${expectedEvm}/${expectedCompiler}.\nRebuild both profiles first: ` +
        `\`forge build --force && FOUNDRY_PROFILE=v4 forge build --force\`.`,
    );
    process.exit(1);
  }
}

const stale = [];
for (const [root, artifact, file, name, pretty] of TARGETS) {
  const { abi } = load(root, artifact);
  const body = pretty ? JSON.stringify(abi, null, 2) : JSON.stringify(abi);
  const output = `export const ${name} = ${body} as const;\n`;
  const destination = resolve(GEN, file);

  if (CHECK) {
    let current = "";
    try {
      current = readFileSync(destination, "utf8");
    } catch {
      // A missing generated ABI is the same release blocker as a stale one.
    }
    if (current !== output) stale.push(file);
  } else {
    writeFileSync(destination, output);
  }

  console.log(
    `${file.padEnd(24)} ${String(abi.length).padStart(3)} entries  ${CHECK ? "checked against" : "<-"} ${artifact}`,
  );
}

if (stale.length) {
  console.error(`\nstale generated ABI${stale.length === 1 ? "" : "s"}: ${stale.join(", ")}`);
  console.error("Run: node script/sync-web-abis.mjs");
  process.exit(1);
}

console.log(
  CHECK
    ? `\nall generated ABIs match ${[...profiles].join(" and ")} artifacts.`
    : `\nbuilt from ${[...profiles].join(" and ")}. Now run: cd web && npx tsc --noEmit`,
);
