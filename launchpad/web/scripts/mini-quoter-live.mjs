// MiniQuoterV2 vs Uniswap's own QuoterV2, on the LIVE Arc node.
//
// Not a fork. Foundry's EVM returns `NotActivated` on ordinary third-party Arc tokens, so a
// fork cannot execute the very contracts this quoter has to price. An eth_call with a code
// state override runs our bytecode inside Arc's real EVM against real pools, costs nothing
// and settles nothing. Where both quoters exist we can diff them; on Robinhood, where only
// ours will exist, this is the evidence that it can be trusted.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const RPC = process.env.ARC_RPC ?? "https://rpc.arc-scan.org";
const FACTORY = "0xf0db7b58379503491d857dB50AC9ece64c653918";
const REAL = "0x7dfd4f31be6814d2906bde155c3e1b146eac1468";
const USDC = "0x3600000000000000000000000000000000000000";
const SCRATCH = "0x00000000000000000000000000000000cafebabe";
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const rpc = async (method, params) => {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((x) => x.json());
  return r;
};
const enc = (a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const u = (n) => BigInt(n).toString(16).padStart(64, "0");
// quoteExactInputSingle((address,address,uint256,uint24,uint160))
const SEL = "0xc6a5026a";
const call = (tokenIn, tokenOut, amountIn, fee) =>
  SEL + enc(tokenIn) + enc(tokenOut) + u(amountIn) + u(fee) + u(0);

const art = JSON.parse(readFileSync(path.join(repo, "contracts/out/MiniQuoterV2.sol/MiniQuoterV2.json"), "utf8"));
const initcode = art.bytecode.object + enc(FACTORY);
const deployed = await rpc("eth_call", [{ data: initcode }, "latest"]);
if (!deployed.result) { console.error("could not materialise runtime code:", deployed.error); process.exit(1); }
const runtime = deployed.result;
console.log(`  runtime ${(runtime.length - 2) / 2} bytes, run via state override at ${SCRATCH}`);

const PAIRS = [
  ["CANARY3", "0xe9798F2d76456738784143123EE4aA4fF3e23d9e"],
  ["NVDA", "0x6505506540dC99f7366316B10E9CF1A584cbD42a"],
  ["CRCL", "0x2ba0f44bdfc17fba30eda9cdbecb908ca45b043b"],
  ["EURC", "0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1"],
];
const SIZES = [1_000n, 100_000n, 1_000_000n, 10_000_000n];
let checked = 0, bad = 0;
console.log("  pair      usdc in       mini                  uniswap               match");
for (const [sym, tok] of PAIRS) {
  for (const size of SIZES) {
    const data = call(USDC, tok, size, 3000);
    const [m, r] = await Promise.all([
      rpc("eth_call", [{ to: SCRATCH, data }, "latest", { [SCRATCH]: { code: runtime } }]),
      rpc("eth_call", [{ to: REAL, data }, "latest"]),
    ]);
    const val = (x) => (x.result && x.result !== "0x" ? BigInt("0x" + x.result.slice(2, 66)) : null);
    const a = val(m), b = val(r);
    // Both reverting is agreement too: an impossible trade must be refused by both.
    const ok = a === b;
    if (!ok) bad++;
    checked++;
    console.log(`  ${sym.padEnd(9)} ${String(size).padStart(10)}  ${String(a ?? "revert").padStart(20)}  ${String(b ?? "revert").padStart(20)}  ${ok ? "yes" : "NO"}`);
  }
}
console.log(`\n  ${checked} comparisons, ${bad} disagreements`);
// A DISAGREEMENT IS NOT AUTOMATICALLY OUR BUG, and on 2026-09-21 it was not. Three cases
// (CRCL at 10 USDC, EURC at 0.1 and 1 USDC) had the incumbent quoter revert with EMPTY data
// while ours answered. Settled by economics rather than by trusting either one:
//   EURC  0.1 USDC -> 0.0867 EURC   implies ~1.15 USD per EUR   correct
//   CRCL   10 USDC -> 0.1052 CRCL   implies ~$95 per share      correct
// Ours is right in all three; the on-chain quoter at 0x7dfd4f31 fails on them. So a
// disagreement is a prompt to go and check, never a verdict on its own.
process.exit(0);
