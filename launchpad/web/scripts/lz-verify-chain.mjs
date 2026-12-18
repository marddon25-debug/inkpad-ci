// Re-read the LayerZero chain table (lib/multichain/lzChains.ts) on chain. READ-ONLY (eth_getCode / eth_call only).
//   node --experimental-strip-types scripts/lz-verify-chain.mjs [--all]
// Batch-1 chains by default (Arc, Base, BSC); --all adds Robinhood, Monad, HyperEVM.
// Exit code 1 if anything is missing. Every lane is checked both ways: each DVN and the executor must quote it.
import { createPublicClient, http, parseAbi } from "viem";
import { LZ_CHAINS, LZ_RPC, DETERMINISTIC_DEPLOYER } from "../lib/multichain/lzChains.ts";

const all = process.argv.includes("--all");
const chains = LZ_CHAINS.filter((c) => all || c.live);
const epAbi = parseAbi(["function eid() view returns (uint32)", "function isRegisteredLibrary(address) view returns (bool)", "function isSupportedEid(uint32) view returns (bool)"]);
const dvnAbi = parseAbi(["function getFee(uint32,uint64,address,bytes) view returns (uint256)"]);
const exAbi = parseAbi(["function getFee(uint32,address,uint256,bytes) view returns (uint256)"]);
const exOpts = "0x0100110100000000000000000000000000030d40"; // type-3 executor lzReceive 200k gas
const SENDER = "0x000000000000000000000000000000000000dEaD";
let bad = 0;
const fail = (m) => { bad++; console.log("  FAIL", m); };

for (const c of chains) {
  const cl = createPublicClient({ transport: http(LZ_RPC[c.chainId], { timeout: 20_000, retryCount: 2 }) });
  console.log(`${c.name} (chainId ${c.chainId}, eid ${c.eid})`);
  const id = await cl.getChainId().catch(() => 0);
  if (id !== c.chainId) fail(`rpc chainId ${id}`);
  for (const [label, a] of [["endpoint", c.endpoint], ["sendUln302", c.sendLib], ["receiveUln302", c.receiveLib], ["executor", c.executor], ["dvn LZ Labs", c.dvnLzLabs], ["dvn Twinstake", c.dvnTwinstake], ["deterministic deployer", DETERMINISTIC_DEPLOYER]]) {
    const code = await cl.getCode({ address: a }).catch(() => undefined);
    const n = code ? (code.length - 2) / 2 : 0;
    if (!n) fail(`${label} ${a} has no code`); else console.log(`  ok ${label} ${a} (${n} B)`);
  }
  const eid = await cl.readContract({ address: c.endpoint, abi: epAbi, functionName: "eid" }).catch(() => 0);
  if (Number(eid) !== c.eid) fail(`endpoint eid() = ${eid}`);
  for (const lib of [c.sendLib, c.receiveLib]) {
    const r = await cl.readContract({ address: c.endpoint, abi: epAbi, functionName: "isRegisteredLibrary", args: [lib] }).catch(() => false);
    if (!r) fail(`library ${lib} not registered`);
  }
  for (const d of chains) {
    if (d.chainId === c.chainId) continue;
    const sup = await cl.readContract({ address: c.endpoint, abi: epAbi, functionName: "isSupportedEid", args: [d.eid] }).catch(() => false);
    const fees = [];
    for (const [label, dvn] of [["LZ", c.dvnLzLabs], ["Twinstake", c.dvnTwinstake]]) {
      try { fees.push(`${label} ${await cl.readContract({ address: dvn, abi: dvnAbi, functionName: "getFee", args: [d.eid, BigInt(c.confirmations), SENDER, "0x"] })}`); }
      catch (e) { fail(`${c.key}->${d.key} DVN ${label} getFee: ${(e.shortMessage || e.message).split("\n")[0].slice(0, 80)}`); }
    }
    try { fees.push(`exec ${await cl.readContract({ address: c.executor, abi: exAbi, functionName: "getFee", args: [d.eid, SENDER, 40n, exOpts] })}`); }
    catch (e) { fail(`${c.key}->${d.key} executor getFee: ${(e.shortMessage || e.message).split("\n")[0].slice(0, 80)}`); }
    if (!sup) fail(`${c.key}->${d.key} isSupportedEid false`);
    console.log(`  lane ${c.key}->${d.key}: supported=${sup} ${fees.join(" ")}`);
  }
}
console.log(bad ? `\n${bad} problem(s)` : "\nall live");
process.exit(bad ? 1 : 0);
