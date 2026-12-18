// v6 rehearsal on the LIVE Robinhood Chain node (nothing is sent): one eth_call with state overrides places a fresh
// MirrorQueueRouter (executor = the rehearsal harness) and script/MirrorQueueRehearsal.sol, gives the harness USDG and
// ETH, and runs: three enqueues ($10/$100/$1,000 TSLA), one execute of the $10 buy alone, one execute of the other two
// in ONE vault deposit, then the live v5 router's buyAndLock for $10, all on real KyberSwap routes, the live v5 vault and
// its real CCIP router. Prints gas, the CCIP fee and what they cost at today's prices.
//   forge build && node script/mirror-queue-rehearsal.mjs
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.resolve(here, "../../web/package.json"));
const { createPublicClient, http, encodeDeployData, encodeFunctionData, decodeFunctionResult, keccak256, encodeAbiParameters, pad, toHex, parseAbi } = req("viem");

const RPC = process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const c = createPublicClient({ transport: http(RPC, { timeout: 60_000 }) });
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const VAULT = "0xeec2fE868E1DE90B7D03a4bF75BB34A85251f1DF", V5 = "0x4248F37e56d40935Abead2a2DE2F9be9fceE49d5";
const TSLA = "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const COURIER = "0x000000000000000000000000000000000000c0c0"; // stands in for the batch courier on Arc
const R = "0x00000000000000000000000000000000000be4e5"; // the harness (and executor)
const art = (n) => JSON.parse(readFileSync(path.resolve(here, `../out/${n}.sol/${n}.json`), "utf8"));
const Q = art("MirrorQueueRouter"), H = art("MirrorQueueRehearsal");

// the router's runtime code (immutables baked in) = what its constructor returns, via eth_call of the creation
const qCode = await c.call({ data: encodeDeployData({ abi: Q.abi, bytecode: Q.bytecode.object, args: [USDG, KYBER, VAULT, COURIER, R] }) }).then((r) => r.data);
const QA = "0x0000000000000000000000000000000000Q0Q0Q0".replace(/Q/g, "a");
// USDG's balance slot: probe mapping slots until balanceOf(R) reads the override
const bal = parseAbi(["function balanceOf(address) view returns (uint256)"]);
let slot = null;
for (const base of [...Array(20).keys()].map(BigInt).concat([0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n])) {
  const key = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [R, base]));
  const impl = await c.call({ to: USDG, data: encodeFunctionData({ abi: bal, functionName: "balanceOf", args: [R] }), stateOverride: [{ address: USDG, stateDiff: [{ slot: key, value: pad(toHex(12345n)) }] }] }).catch(() => null);
  if (impl?.data && BigInt(impl.data) === 12345n) { slot = key; break; }
}
if (!slot) throw new Error("USDG balance slot not found");
const kyber = (out, amt, to) => execFileSync("node", [path.join(here, "kyber-route.mjs"), USDG, out, String(amt), to]).toString().trim();
const amts = [10_000_000n, 100_000_000n, 1_000_000_000n];
const cost = 50_000n;
const swaps = amts.map((a) => kyber(TSLA, a - cost, QA));
const v5Fee = 400_000n;
const v5s = kyber(TSLA, amts[0] - v5Fee, V5), v5e = kyber(ETH, v5Fee, V5);
const data = encodeFunctionData({ abi: H.abi, functionName: "run", args: [QA, TSLA, amts, swaps, cost, V5, v5s, v5e, v5Fee] });
const overrides = [
  { address: QA, code: qCode },
  { address: R, code: H.deployedBytecode.object, balance: 10n ** 18n },
  { address: USDG, stateDiff: [{ slot, value: pad(toHex(5_000n * 10n ** 6n)) }] },
];
const t0 = Date.now();
const r = await c.call({ account: R, to: R, data, gas: 30_000_000n, stateOverride: overrides });
const o = decodeFunctionResult({ abi: H.abi, functionName: "run", data: r.data });
const fee = await c.readContract({ address: VAULT, abi: parseAbi(["function quoteDeposit(address,uint256,address) view returns (uint256)"]), functionName: "quoteDeposit", args: [TSLA, 10n ** 18n, COURIER] });
const gp = await c.getGasPrice();
const rate = BigInt((await (await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${USDG}&tokenOut=${ETH}&amountIn=1000000`, { headers: { "x-client-id": "unipad" } })).json()).data.routeSummary.amountOut);
const usd = (wei) => (Number(wei) / Number(rate)).toFixed(4);
console.log(JSON.stringify({
  block: String(await c.getBlockNumber()), ms: Date.now() - t0, gasPriceWei: String(gp), weiPerUsdg: String(rate), ethUsd: (1e18 / Number(rate)).toFixed(0),
  ccipFeeWei: String(fee), ccipFeeUsd: usd(fee),
  enqueueGas: o.enqueueGas.map(String), execOneGas: String(o.execOneGas), execTwoInOneDepositGas: String(o.execRestGas), v5BuyAndLockGas: String(o.v5Gas),
  deposits: String(o.deposits), tslaLocked: (Number(o.locked) / 1e18).toFixed(6), usdgLeftInRouter: String(o.usdgLeftInRouter), costRepaid: String(o.costRepaid),
  usdAt: { enqueue: usd(o.enqueueGas[0] * gp), execOne: usd(o.execOneGas * gp), execTwo: usd(o.execRestGas * gp), v5: usd(o.v5Gas * gp) },
}, null, 1));
