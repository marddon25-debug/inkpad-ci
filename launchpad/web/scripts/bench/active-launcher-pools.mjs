// Which UniPad launcher tokens traded in the last N blocks (for live order tests). Read-only, ~100 RPC calls.
import { createPublicClient, http, parseAbi, keccak256, encodeAbiParameters } from "viem";
const pub = createPublicClient({ transport: http("https://rpc.blockdaemon.mainnet.arc.io") });
const L = parseAbi(["function tokenCount() view returns (uint256)", "function allTokens(uint256) view returns (address)", "function venue() view returns (address)"]);
const V = parseAbi(["function keyOf(address) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"]);
const launchers = ["0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34", "0x39A8F2ca509596e60C10bE200c98a87E4484A52e", "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40"];
const pools = new Map();
for (const l of launchers) {
  let n; try { n = await pub.readContract({ address: l, abi: L, functionName: "tokenCount" }); } catch { continue; }
  const venue = await pub.readContract({ address: l, abi: L, functionName: "venue" });
  for (let i = 0n; i < n; i++) {
    const t = await pub.readContract({ address: l, abi: L, functionName: "allTokens", args: [i] });
    try {
      const k = await pub.readContract({ address: venue, abi: V, functionName: "keyOf", args: [t] });
      pools.set(keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks])).toLowerCase(), t);
    } catch {}
  }
}
const head = await pub.getBlockNumber();
const span = BigInt(process.argv[2] || 9000);
const cnt = new Map();
for (let from = head - span; from < head; from += 3000n) {
  const logs = await pub.request({ method: "eth_getLogs", params: [{ address: "0x8366a39cc670b4001a1121b8f6a443a643e40951", topics: ["0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f", [...pools.keys()]], fromBlock: "0x" + from.toString(16), toBlock: "0x" + (from + 2999n).toString(16) }] });
  for (const lg of logs) cnt.set(pools.get(lg.topics[1].toLowerCase()), (cnt.get(pools.get(lg.topics[1].toLowerCase())) || 0) + 1);
}
console.log(JSON.stringify({ launcherTokens: pools.size, blocks: Number(span), active: [...cnt].sort((a, b) => b[1] - a[1]).slice(0, 10) }));
