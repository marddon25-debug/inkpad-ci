// Re-fetches the KyberSwap calldata the Robinhood fork tests replay (it expires within ~20 min):
//   test/fixtures/kyber-rh-usdg-tsla.hex, kyber-rh-usdg-eth.hex (buy route, recipient 0x…B0B0B0B0)
//   test/fixtures/kyber-rh-tsla-usdg.hex (sell route, recipient 0x…C0C0C0C0)
//   node script/kyber-fixtures.mjs && forge test --match-path 'test/Mirror*RhFork.t.sol'
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../test/fixtures");
const base = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", TSLA = "0x322F0929c4625eD5bAd873c95208D54E1c003b2d", ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const BUY = "0x00000000000000000000000000000000B0B0B0B0", SELL = "0x00000000000000000000000000000000C0C0C0C0";
for (const [inT, outT, amt, to, file] of [[USDG, TSLA, "49000000", BUY, "kyber-rh-usdg-tsla.hex"], [USDG, ETH, "1000000", BUY, "kyber-rh-usdg-eth.hex"], [TSLA, USDG, "100000000000000000", SELL, "kyber-rh-tsla-usdg.hex"]]) {
  const r = await (await fetch(`${base}/routes?tokenIn=${inT}&tokenOut=${outT}&amountIn=${amt}`, { headers: { "x-client-id": "unipad" } })).json();
  const b = await (await fetch(`${base}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: r.data.routeSummary, sender: to, recipient: to, slippageTolerance: 50 }) })).json();
  writeFileSync(path.join(dir, file), b.data.data);
  console.log(file, "out", b.data.amountOut);
}
