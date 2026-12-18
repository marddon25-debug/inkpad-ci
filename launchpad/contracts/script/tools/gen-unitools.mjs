#!/usr/bin/env node
// Generates web/lib/generated/uniTools.ts from the compiled UniLocker / UniAirdrop artifacts.
//
//   cd contracts && forge build --contracts src/tools && node script/tools/gen-unitools.mjs [--check-rpc]
//
// --check-rpc: READ-ONLY eth_getCode on the Arachnid CREATE2 deployer for every EVM chain in
// web/lib/bulk/chains.ts (WITHIN_CHAINS) and records the ones that have it as CREATE2_CHAINS, plus a read-only
// eth_estimateGas of each deployment on Ethereum. Never sends a transaction. Without the flag the previous
// CREATE2_CHAINS / gas figures in the generated file are kept.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const here = dirname(fileURLToPath(import.meta.url));
const contracts = join(here, "..", "..");
const web = join(contracts, "..", "web");
const require = createRequire(join(web, "package.json"));
const { getContractAddress, keccak256, toHex, concat, getAddress } = require("viem");

const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(toHex("unipad.tools.v1"));
// Arachnid deterministic-deployment-proxy runtime; a chain counts only if this exact code is there.
const DEPLOYER_RUNTIME =
  "0x7fffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffe03601600081602082378035828234f58015156039578182fd5b8082525050506014600cf3";
const OUT = join(web, "lib", "generated", "uniTools.ts");

function artifact(name) {
  const dir = join(contracts, "out", `${name}.sol`);
  const plain = join(dir, `${name}.json`);
  const versioned = join(dir, `${name}.0.8.26.json`);
  const file = existsSync(plain) ? plain : versioned;
  const a = JSON.parse(readFileSync(file, "utf8"));
  const compiler = a.metadata?.compiler?.version ?? "";
  if (!compiler.startsWith("0.8.26")) throw new Error(`${name}: compiled with ${compiler}, expected 0.8.26`);
  const settings = a.metadata?.settings ?? {};
  if (settings.evmVersion !== "berlin") throw new Error(`${name}: evmVersion ${settings.evmVersion}, expected berlin`);
  const initcode = a.bytecode.object;
  if (!/^0x[0-9a-f]+$/i.test(initcode) || initcode.length < 100) throw new Error(`${name}: no bytecode`);
  if (/__\$/.test(initcode)) throw new Error(`${name}: unlinked library`);
  return { abi: a.abi, initcode, runtimeBytes: (a.deployedBytecode.object.length - 2) / 2 };
}

function predict(initcode) {
  const viemAddr = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: SALT, bytecode: initcode });
  // independent recomputation: keccak256(0xff ++ deployer ++ salt ++ keccak256(initcode))[12:]
  const manual = getAddress("0x" + keccak256(concat(["0xff", CREATE2_DEPLOYER, SALT, keccak256(initcode)])).slice(26));
  if (viemAddr !== manual) throw new Error(`CREATE2 mismatch ${viemAddr} vs ${manual}`);
  return viemAddr;
}

function evmChains() {
  const chainsTs = readFileSync(join(web, "lib", "bulk", "chains.ts"), "utf8");
  const cctpTs = readFileSync(join(web, "lib", "generated", "cctpChains.ts"), "utf8");
  const overrides = {};
  const rpcBlock = chainsTs.match(/const RPC: Record<string, string> = \{([^}]*)\}/);
  if (rpcBlock) for (const m of rpcBlock[1].matchAll(/(\w+):\s*"([^"]+)"/g)) overrides[m[1]] = m[2];
  const list = [];
  const arc = chainsTs.match(/key: "arc"[\s\S]*?rpc: "([^"]+)"/);
  if (!arc) throw new Error("ARC_CHAIN rpc not found");
  list.push({ key: "arc", rpc: arc[1] });
  const arr = cctpTs.match(/CCTP_SOURCE_CHAINS: CctpSourceChain\[\] = (\[[\s\S]*?\n\]);/);
  if (!arr) throw new Error("CCTP_SOURCE_CHAINS not parseable");
  for (const c of JSON.parse(arr[1])) list.push({ key: c.key, rpc: overrides[c.key] ?? c.rpc });
  for (const m of chainsTs.matchAll(/lc\("(\w+)",\s*"[^"]*",\s*\d+,\s*"([^"]+)"/g)) list.push({ key: m[1], rpc: m[2] });
  return list;
}

async function rpc(url, method, params) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const j = await r.json();
  if (j.error) throw new Error(j.error.message ?? JSON.stringify(j.error));
  return j.result;
}

async function checkChains() {
  const chains = evmChains();
  const results = await Promise.all(
    chains.map(async (c) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const code = await rpc(c.rpc, "eth_getCode", [CREATE2_DEPLOYER, "latest"]);
          return { ...c, has: typeof code === "string" && code.toLowerCase() === DEPLOYER_RUNTIME };
        } catch (e) {
          if (attempt === 1) return { ...c, has: null, err: String(e.message ?? e) };
        }
      }
    }),
  );
  return results;
}

function previous() {
  if (!existsSync(OUT)) return {};
  const s = readFileSync(OUT, "utf8");
  const m = s.match(/CREATE2_CHAINS: string\[\] = (\[[^\]]*\])/);
  const g = s.match(/UNI_TOOLS_DEPLOY_GAS = (\{[^}]*\})/);
  return { chains: m ? JSON.parse(m[1]) : undefined, gas: g ? g[1] : undefined };
}

const locker = artifact("UniLocker");
const airdrop = artifact("UniAirdrop");
const lockerAddr = predict(locker.initcode);
const airdropAddr = predict(airdrop.initcode);

let create2Chains = previous().chains ?? [];
let gasLiteral = previous().gas ?? "{ locker: null, airdrop: null }";
let checkedNote = "not checked (run with --check-rpc)";
if (process.argv.includes("--check-rpc")) {
  const res = await checkChains();
  for (const r of res) console.log(`${r.key.padEnd(10)} ${r.has === null ? `UNREACHABLE (${r.err})` : r.has ? "yes" : "no"}  ${r.rpc}`);
  const unreachable = res.filter((r) => r.has === null).map((r) => r.key);
  create2Chains = res.filter((r) => r.has).map((r) => r.key);
  checkedNote = `eth_getCode checked ${new Date().toISOString().slice(0, 10)} on ${res.length} chains` +
    (unreachable.length ? `; unreachable (left out): ${unreachable.join(", ")}` : "") +
    `; without it: ${res.filter((r) => r.has === false).map((r) => r.key).join(", ") || "none"}`;
  // read-only gas estimate of each deployment on Ethereum (eth_estimateGas sends nothing)
  const eth = res.find((r) => r.key === "eth" && r.has);
  if (eth) {
    const est = async (init) => {
      try {
        return BigInt(await rpc(eth.rpc, "eth_estimateGas", [{ to: CREATE2_DEPLOYER, data: concat([SALT, init]) }])).toString();
      } catch (e) {
        console.log("estimateGas failed:", e.message);
        return null;
      }
    };
    const [g1, g2] = await Promise.all([est(locker.initcode), est(airdrop.initcode)]);
    gasLiteral = `{ locker: ${g1}, airdrop: ${g2} }`;
  }
} else {
  const s = existsSync(OUT) ? readFileSync(OUT, "utf8").match(/\/\/ CREATE2_CHAINS: (.*)/) : null;
  if (s) checkedNote = s[1];
}

const ts = `// AUTO-GENERATED by contracts/script/tools/gen-unitools.mjs - do not edit by hand.
// Ownerless UniPad tools (no owner, no fees, no constructor args), deployed by ANY user through the Arachnid
// deterministic deployer: send \`UNI_TOOLS_SALT ++ initcode\` as calldata to CREATE2_DEPLOYER. Same address on
// every chain. Compiled with solc 0.8.26, evm berlin, via_ir, optimizer runs 40 (contracts/foundry.toml).
// Runtime size: UniLocker ${locker.runtimeBytes} B, UniAirdrop ${airdrop.runtimeBytes} B.
// CREATE2_CHAINS: ${checkedNote}
import type { Abi } from "viem";

export const CREATE2_DEPLOYER = "${CREATE2_DEPLOYER}" as const;
export const UNI_TOOLS_SALT = "${SALT}" as const; // keccak256("unipad.tools.v1")

export const UNI_LOCKER_ADDRESS = "${lockerAddr}" as const;
export const UNI_AIRDROP_ADDRESS = "${airdropAddr}" as const;

/** Chain keys (web/lib/bulk/chains.ts) where the CREATE2 deployer has code, read via eth_getCode. */
export const CREATE2_CHAINS: string[] = ${JSON.stringify(create2Chains)};

/** eth_estimateGas of each deployment call on Ethereum (null = not measured). */
export const UNI_TOOLS_DEPLOY_GAS = ${gasLiteral} as const;

export const UNI_LOCKER_ABI = ${JSON.stringify(locker.abi, null, 2)} as const satisfies Abi;

export const UNI_AIRDROP_ABI = ${JSON.stringify(airdrop.abi, null, 2)} as const satisfies Abi;

export const UNI_LOCKER_INITCODE = "${locker.initcode}" as const;

export const UNI_AIRDROP_INITCODE = "${airdrop.initcode}" as const;
`;
writeFileSync(OUT, ts);
console.log(`wrote ${OUT}\n  UniLocker  ${lockerAddr} (${locker.runtimeBytes} B runtime)\n  UniAirdrop ${airdropAddr} (${airdrop.runtimeBytes} B runtime)\n  CREATE2_CHAINS ${create2Chains.length}: ${create2Chains.join(", ")}\n  gas ${gasLiteral}`);
