// Prints fresh KyberSwap calldata (hex) for a Robinhood Chain swap, for fork tests (vm.ffi):
//   node script/kyber-route.mjs <tokenIn> <tokenOut> <amountIn> <recipient>
// No RFQ makers (their signed quotes revert inside our routers). Retried: Kyber throttles shared IPs.
const [inT, outT, amt, to] = process.argv.slice(2);
const base = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
for (let i = 0; i < 5; i++) {
  try {
    const r = await (await fetch(`${base}/routes?tokenIn=${inT}&tokenOut=${outT}&amountIn=${amt}&excludeRFQSources=true`, { headers: { "x-client-id": "unipad" } })).json();
    const b = await (await fetch(`${base}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: r.data.routeSummary, sender: to, recipient: to, slippageTolerance: 50 }) })).json();
    if (b?.data?.data) { process.stdout.write(b.data.data); process.exit(0); }
  } catch {}
  await new Promise((res) => setTimeout(res, 400 * (i + 1)));
}
process.exit(1);
