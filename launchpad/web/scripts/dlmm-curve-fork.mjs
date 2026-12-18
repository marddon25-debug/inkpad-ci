// Does `deriveCurve` actually produce what the DEPLOYED HoodLaunchpad does?
//
// The v3 path on this pad once opened pools at a $1 cap because the price was assembled from
// the wrong reference units. Unit tests of the derivation would not have caught it: the
// derivation agreed with itself. The only check that catches this class of bug is running the
// real contract on the real chain state and reading back what it minted.
//
// Forks Arc, calls createConfig + createLaunch against the live HoodLaunchpad, reads the
// token's totalSupply and the launch's sqrtPrice, and compares the implied opening FDV to
// what the creator asked for.
import { createWalletClient, createPublicClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { deriveCurve, Q64 } = await import("../lib/client/dlmmCurve.ts");

const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8559";
const PAD = "0x29760384023991e77Eb4AD4C7439dEF2b590c5B7"; // HoodLaunchpad on Arc
const USDC = "0x3600000000000000000000000000000000000000";
// anvil #0 - a public test key, and this only ever touches a local fork.
const acct = privateKeyToAccount("0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");

const padAbi = parseAbi([
  "function createConfig((address,uint256,uint256,(uint64,uint64,uint16,uint32,bool),uint16,uint16,uint8,uint16,uint8) p, (uint256,uint256)[] segments) returns (uint256)",
  "function createLaunch(uint256 configId, string name, string symbol) returns (uint256, address)",
  "function getLaunch(uint256 launchId) view returns ((uint256,address,address,uint256,uint256,uint256,uint256,uint64,uint8))",
]);
const erc = parseAbi(["function totalSupply() view returns (uint256)", "function decimals() view returns (uint8)"]);

const pub = createPublicClient({ transport: http(RPC) });
const wal = createWalletClient({ account: acct, transport: http(RPC) });
const chainId = await pub.getChainId();

const CASES = [
  { openMcapUnits: 5_000n, supplyUnits: 1_000_000_000n, graduateAtMultiple: 10n },
  { openMcapUnits: 25_000n, supplyUnits: 1_000_000_000n, graduateAtMultiple: 4n },
  { openMcapUnits: 1_000_000n, supplyUnits: 1_000_000_000n, graduateAtMultiple: 2n },
  { openMcapUnits: 100n, supplyUnits: 100_000_000n, graduateAtMultiple: 50n },
  { openMcapUnits: 750_000n, supplyUnits: 21_000_000n, graduateAtMultiple: 7n },
];

let bad = 0;
console.log("  requested$   minted supply        implied open FDV$   drift");
for (const c of CASES) {
  const out = deriveCurve({ ...c, quoteDecimals: 6, baseDecimals: 18 });
  const params = [
    USDC, out.sqrtStartPrice, out.migrationQuoteThreshold,
    [30_000_000n, 2_500_000n, 10, 60, false], // 3% cliff -> 0.25% floor, 10 linear steps of 60s
    0, 0, 18, 25, 20,
  ];
  const segs = out.segments.map((s) => [s.sqrtPriceUpper, s.liquidity]);
  let cfgId;
  try {
    const { result } = await pub.simulateContract({ account: acct, address: PAD, abi: padAbi, functionName: "createConfig", args: [params, segs] });
    cfgId = result;
    const h = await wal.writeContract({ chain: { id: chainId, name: "fork", nativeCurrency: { name: "x", symbol: "x", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, address: PAD, abi: padAbi, functionName: "createConfig", args: [params, segs] });
    await pub.waitForTransactionReceipt({ hash: h });
  } catch (e) {
    console.log(`  $${c.openMcapUnits}  createConfig REVERTED: ${(e.shortMessage ?? e.message).slice(0, 90)}`);
    bad++; continue;
  }
  const { result: lr } = await pub.simulateContract({ account: acct, address: PAD, abi: padAbi, functionName: "createLaunch", args: [cfgId, "Test", "TST"] });
  const h2 = await wal.writeContract({ chain: { id: chainId, name: "fork", nativeCurrency: { name: "x", symbol: "x", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, address: PAD, abi: padAbi, functionName: "createLaunch", args: [cfgId, "Test", "TST"] });
  await pub.waitForTransactionReceipt({ hash: h2 });
  const [launchId, token] = lr;
  const supply = await pub.readContract({ address: token, abi: erc, functionName: "totalSupply" });
  const L = await pub.readContract({ address: PAD, abi: padAbi, functionName: "getLaunch", args: [launchId] });
  const sqrtP = L[3];

  // FDV from what the CHAIN holds, not from our own numbers.
  const fdvRaw = (sqrtP * sqrtP * supply) / (Q64 * Q64);
  const fdv = Number(fdvRaw) / 1e6;
  const want = Number(c.openMcapUnits);
  const drift = Math.abs(fdv - want) / want;
  const ok = drift < 0.01 && supply === out.baseSupplyRaw;
  if (!ok) bad++;
  console.log(`  ${String(want).padStart(10)}   ${String(supply).padStart(20)}   ${fdv.toFixed(2).padStart(17)}   ${(drift * 100).toFixed(4)}%  ${ok ? "ok" : "MISMATCH"}`);
  if (supply !== out.baseSupplyRaw) console.log(`     predicted supply ${out.baseSupplyRaw} != on-chain ${supply}`);
}
console.log(bad === 0 ? "\n  ALL CASES MATCH THE DEPLOYED CONTRACT" : `\n  ${bad} CASE(S) FAILED`);
process.exit(bad === 0 ? 0 : 1);
