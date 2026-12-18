// Builds a live KyberSwap route on Robinhood Chain for the route-B fork tests (test/stockroute/RhStockRouteFork.t.sol).
//   node script/stockroute-kyber.mjs <tokenIn> <tokenOut> <amountIn> <recipient>
// Prints abi.encode(bytes calldata, uint256 amountOut, address router) as one 0x hex string (forge ffi decodes it).
// Keyless, read-only, RFQ sources excluded (RFQ makers revert inside contracts). No client id is sent.
// Exits non-zero on any failure so the fork test can skip with a clear message.
const [tokenIn, tokenOut, amountIn, recipient] = process.argv.slice(2);
const base = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const ROUTER = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const hex = (n, w = 64) => BigInt(n).toString(16).padStart(w, "0");
const word = (s) => s.toLowerCase().replace(/^0x/, "").padStart(64, "0");

// The keyless API answers 403/429 to bursts (several fork tests in a row): back off and retry, ~45 s at most.
async function call(url, init) {
  for (let wait = 3_000; ; wait *= 2) {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
    if ((res.status !== 403 && res.status !== 429) || wait > 24_000) return res;
    await new Promise((r) => setTimeout(r, wait));
  }
}

async function main() {
  if (!tokenIn || !tokenOut || !amountIn || !recipient) throw new Error("usage: tokenIn tokenOut amountIn recipient");
  const q = await call(`${base}/routes?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}&excludeRFQSources=true`);
  const r = await q.json().catch(() => null);
  if (!r?.data?.routeSummary) throw new Error(`routes: ${r?.message ?? q.status}`);
  const b = await call(`${base}/route/build`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ routeSummary: r.data.routeSummary, sender: recipient, recipient, slippageTolerance: 100 }),
  });
  const d = (await b.json().catch(() => null))?.data;
  if (!d?.data) throw new Error(`build: ${b.status}`);
  if (d.routerAddress.toLowerCase() !== ROUTER) throw new Error(`unexpected router ${d.routerAddress}`);
  const data = d.data.replace(/^0x/, "");
  const len = data.length / 2;
  const padded = data.padEnd(Math.ceil(len / 32) * 64, "0");
  // abi.encode(bytes, uint256, address): head [offset=0x60, amountOut, router], tail [len, data]
  process.stdout.write("0x" + hex(0x60) + hex(d.amountOut) + word(d.routerAddress) + hex(len) + padded);
}

main().catch((e) => {
  process.stderr.write(String(e?.message ?? e) + "\n");
  process.exit(1);
});
