// Generates lib/generated/evmPadDeploy.bytecode.ts from the Foundry artifacts, so the /owner EVM-pad deploy page
// can deploy the NEW pad-v3 Launchpad (quote-side curve anti-snipe) deterministically in the browser. The pad links
// three delegatecall libraries (LaunchTokenDeployer, PadLaunchArm, PadRulesKit) whose addresses are baked into its
// creation bytecode at fixed offsets; the owner deploys the libs first, then we substitute their addresses and deploy
// the pad, then the CurveGraduator + setGraduator. None of these artifacts links any further library (all flat).
//
//   node scripts/gen-evm-pad-deploy.mjs      # from launchpad/web, after `forge build` in ../contracts
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
// PAD_OUT points at the artifact directory. It MUST be a solc 0.8.35 / berlin / optimizer-runs-40 build (the repo's
// default profile). Measured 2026-11-12: the shared contracts/out had been rebuilt at 0.8.26 by another build, which
// changes the library bytecode; the guard below refuses anything else, so the owner never deploys bytes nobody tested.
//   cd ../contracts && forge build src/Launchpad.sol src/CurveGraduator.sol src/VaultFactory.sol src/LaunchRouter.sol src/PresaleVault.sol src/CommunityPool.sol src/LaunchBundler.sol src/tools/PadDryRun.sol --out <dir> --cache-path <dir>-cache
//   PAD_OUT=<dir> node scripts/gen-evm-pad-deploy.mjs
const OUT = process.env.PAD_OUT || join(here, "..", "..", "contracts", "out");
const art = (file, name) => {
  const a = JSON.parse(readFileSync(join(OUT, file, `${name}.json`), "utf8"));
  const m = a.metadata, st = m?.settings;
  if (!m?.compiler?.version?.startsWith("0.8.35") || st?.evmVersion !== "berlin" || st?.optimizer?.runs !== 40 || st?.viaIR !== true) {
    throw new Error(`${file}/${name}: built at ${m?.compiler?.version}/${st?.evmVersion}/runs ${st?.optimizer?.runs}, need 0.8.35/berlin/40/viaIR. Rebuild (see PAD_OUT above).`);
  }
  return a;
};

function creation(file, name) {
  const a = art(file, name);
  const obj = a.bytecode.object.startsWith("0x") ? a.bytecode.object : `0x${a.bytecode.object}`;
  return { object: obj, linkReferences: a.bytecode.linkReferences ?? {} };
}
const ctor = (file, name) => (art(file, name).abi.find((i) => i.type === "constructor")?.inputs ?? []).map((i) => ({ name: i.name, type: i.type }));

// The 3 linked libraries (deployed first, no ctor args, no nested links).
const LIBS = [
  { key: "LaunchTokenDeployer", file: "LaunchTokenDeployer.sol", name: "LaunchTokenDeployer" },
  { key: "PadLaunchArm", file: "PadLaunchArm.sol", name: "PadLaunchArm" },
  { key: "PadRulesKit", file: "PadRulesKit.sol", name: "PadRulesKit" },
];
const libs = Object.fromEntries(LIBS.map((l) => [l.key, creation(l.file, l.name).object]));

const pad = creation("Launchpad.sol", "Launchpad");
// Flatten the pad's linkReferences into {libKey: [byteOffsets]} — each offset is where a 20-byte lib address goes.
const padLinks = {};
for (const [path, byLib] of Object.entries(pad.linkReferences)) {
  for (const [name, refs] of Object.entries(byLib)) {
    padLinks[name] = (padLinks[name] ?? []).concat(refs.map((r) => r.start)); // r.length is always 20
  }
}

// The rest of the stack a working pad needs (script/DeployMainnet.s.sol, PAD_V32=false path, plus the bundler):
// LaunchRouter(factory, base, feeTier, pad), PresaleVault(pad), CommunityPool() for the locker, LaunchBundler(pad).
const EXTRA = [["LaunchRouter.sol", "LaunchRouter"], ["PresaleVault.sol", "PresaleVault"], ["CommunityPool.sol", "CommunityPool"], ["LaunchBundler.sol", "LaunchBundler"]];

// Every library/contract's linkReferences must be empty (flat deploy) — assert at gen time so a future nested link
// (which would break the fixed deploy sequence) is caught here, not silently mis-deployed.
const flat = LIBS.every((l) => Object.keys(creation(l.file, l.name).linkReferences).length === 0)
  && Object.keys(creation("VaultFactory.sol", "VaultFactory").linkReferences).length === 0
  && Object.keys(creation("CurveGraduator.sol", "CurveGraduator").linkReferences).length === 0
  && EXTRA.every(([file, name]) => Object.keys(creation(file, name).linkReferences).length === 0);
if (!flat) throw new Error("A deploy artifact gained a nested library link — the /owner deploy sequence must be updated.");

const padRuntimeBytes = (art("Launchpad.sol", "Launchpad").deployedBytecode.object.length - 2) / 2;
if (padRuntimeBytes >= 24576) throw new Error(`Launchpad runtime is ${padRuntimeBytes} bytes, over EIP-170.`);
const out = {
  compiler: art("Launchpad.sol", "Launchpad").metadata.compiler.version,
  padRuntimeBytes,                        // what eth_getCode must return the length of after the deploy
  libs,                                   // { LaunchTokenDeployer, PadLaunchArm, PadRulesKit } creation bytecode
  padBytecode: pad.object,                // Launchpad creation bytecode (with 0-filled link placeholders)
  padLinks,                               // { LaunchTokenDeployer:[..offsets], PadLaunchArm:[..], PadRulesKit:[..] }
  padCtor: ctor("Launchpad.sol", "Launchpad"),             // 8 args
  vaultFactoryBytecode: creation("VaultFactory.sol", "VaultFactory").object,
  graduatorBytecode: creation("CurveGraduator.sol", "CurveGraduator").object,
  graduatorCtor: ctor("CurveGraduator.sol", "CurveGraduator"), // (pad, factory, gradTokenSupply, platformOwner)
  routerBytecode: creation("LaunchRouter.sol", "LaunchRouter").object,
  presaleVaultBytecode: creation("PresaleVault.sol", "PresaleVault").object,
  communityPoolBytecode: creation("CommunityPool.sol", "CommunityPool").object,
  bundlerBytecode: creation("LaunchBundler.sol", "LaunchBundler").object,
  // RUNTIME code of contracts/src/tools/PadDryRun.sol: never deployed, only placed by an eth_call state override.
  dryRunRuntime: art("PadDryRun.sol", "PadDryRun").deployedBytecode.object,
};

// Typed explicitly (NOT `as const`) so tsc treats the ~46 KB bytecode strings as plain `string`, not giant literal
// types — a const assertion on this would balloon type-checking.
const ts = `// AUTO-GENERATED by scripts/gen-evm-pad-deploy.mjs from the Foundry artifacts — DO NOT EDIT BY HAND.
// Deploy data for the NEW pad-v3 Launchpad (quote-side curve anti-snipe). The owner deploys the 3 libraries, we
// substitute their addresses into padBytecode at the padLinks offsets, deploy the pad, then the graduator. See
// components/owner/DeployEvmPad.tsx.
export interface EvmPadDeploy {
  compiler: string;
  padRuntimeBytes: number;
  libs: Record<string, \`0x\${string}\`>;
  padBytecode: \`0x\${string}\`;
  padLinks: Record<string, number[]>;
  padCtor: { name: string; type: string }[];
  vaultFactoryBytecode: \`0x\${string}\`;
  graduatorBytecode: \`0x\${string}\`;
  graduatorCtor: { name: string; type: string }[];
  routerBytecode: \`0x\${string}\`;
  presaleVaultBytecode: \`0x\${string}\`;
  communityPoolBytecode: \`0x\${string}\`;
  bundlerBytecode: \`0x\${string}\`;
  dryRunRuntime: \`0x\${string}\`;
}
export const EVM_PAD_DEPLOY: EvmPadDeploy = ${JSON.stringify(out, null, 2)};
`;
mkdirSync(join(here, "..", "lib", "generated"), { recursive: true });
writeFileSync(join(here, "..", "lib", "generated", "evmPadDeploy.bytecode.ts"), ts);
console.log("wrote lib/generated/evmPadDeploy.bytecode.ts", {
  libs: Object.keys(libs), padLinks: Object.fromEntries(Object.entries(padLinks).map(([k, v]) => [k, v.length])),
  padBytes: (pad.object.length - 2) / 2, ctorArgs: out.padCtor.length,
});
