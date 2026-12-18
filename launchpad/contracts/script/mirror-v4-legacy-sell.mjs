// One-off (2026-10-31): sells the last v4 burn (nonce 3, 0.153974852396004869 TSLA, ~$61, the owner's) that landed in
// the v4 sell router while the v4 quorums had lost the cosigner. Runs once mirror-restore-apply.mjs has the cosigner
// back on the v4 Robinhood quorum: the same sale the v4 server would have built (KyberSwap without RFQ makers, 0.2%
// under the quote, no fee: it predates the fee), Relay paying the seller on Arc, both quorum keys signing locally, the
// operator key sending. Exits 0 once sold (or already sold). Usage: node script/mirror-v4-legacy-sell.mjs [--dry]
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const contracts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, encodeAbiParameters, getAddress, http, keccak256, parseAbi } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
// resolve through public DNS: this Mac's resolver returns nothing for some hosts at times (measured 2026-10-31)
{
  const dns = await import("node:dns");
  const { Agent, setGlobalDispatcher } = req("undici");
  const r = new dns.Resolver();
  r.setServers(["1.1.1.1", "8.8.8.8"]);
  const lookup = (host, opts, cb) => r.resolve4(host, (e, a) => (e || !a?.length ? dns.lookup(host, { family: 4 }, cb) : opts?.all ? cb(null, a.map((address) => ({ address, family: 4 }))) : cb(null, a[0], 4)));
  setGlobalDispatcher(new Agent({ connect: { lookup } }));
}
const v4 = JSON.parse(readFileSync(path.join(contracts, "../web/lib/generated/mirrors-mainnet.v4.json"), "utf8"));
const key = (f) => readFileSync(path.join(contracts, ".secrets", f), "utf8").match(/0x[0-9a-fA-F]{64}/)[0];
const A = privateKeyToAccount(key("mirrors-cosigner.key")), B = privateKeyToAccount(key("mirrors-fast.key")), OP = privateKeyToAccount(key("mirrors-operator.key"));
const DRY = process.argv.includes("--dry");

const RH = 4663, NONCE = 3n;
const ROUTER = getAddress(v4.sellRouter), VAULT = getAddress(v4.reserves.robinhood.vault), QUORUM = getAddress(v4.quorum.robinhood);
const USDG = getAddress("0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"), DEPOSITORY = getAddress("0x4cD00E387622C35bDDB9b4c962C136462338BC31");
const KYBER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");
const PAYEE = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444"); // the burner (owner's own sale)
const chain = { id: RH, name: "robinhood", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.mainnet.chain.robinhood.com"] } } };
const c = createPublicClient({ chain, transport: http("https://rpc.mainnet.chain.robinhood.com", { retryCount: 3 }) });
const abi = parseAbi([
  "function sold(uint64) view returns (bool)",
  "function landedOf(uint64) view returns (address token, address to, uint128 amount)",
  "function isSigner(address) view returns (bool)",
  "function sellLanded(address token, uint256 amount, uint64 nonce, uint64 deadline, bytes swap, uint256 minUsdg, bytes32 relayId, address payee, bytes sig)",
]);
// this Mac's DNS fails now and then (getaddrinfo ENOTFOUND): every web call is retried
async function fetchJson(url, init) {
  for (let i = 0; ; i++) {
    try { return await fetch(url, init).then((x) => x.json()); } catch (e) { if (i >= 5) throw e; await new Promise((r) => setTimeout(r, 2_000 * (i + 1))); }
  }
}
const log = (m) => console.log(`${new Date().toISOString().slice(0, 19)} ${m}`);

if (await c.readContract({ address: ROUTER, abi, functionName: "sold", args: [NONCE] })) { log("already sold"); process.exit(0); }
if (!DRY && !(await c.readContract({ address: QUORUM, abi, functionName: "isSigner", args: [A.address] }))) { log("cosigner not restored on the v4 quorum yet"); process.exit(2); }
const [token, to, amount] = await c.readContract({ address: VAULT, abi, functionName: "landedOf", args: [NONCE] });
if (getAddress(to) !== ROUTER || amount === 0n) { log("burn 3 has not landed in the v4 router"); process.exit(2); }

const K = "https://aggregator-api.kyberswap.com/robinhood/api/v1";
const kr = await fetchJson(`${K}/routes?tokenIn=${token}&tokenOut=${USDG}&amountIn=${amount}&excludeRFQSources=true`, { headers: { "x-client-id": "unipad" } });
const kb = await fetchJson(`${K}/route/build`, { method: "POST", headers: { "content-type": "application/json", "x-client-id": "unipad" }, body: JSON.stringify({ routeSummary: kr.data.routeSummary, sender: ROUTER, recipient: ROUTER, slippageTolerance: 20 }) });
if (getAddress(kb.data.routerAddress) !== KYBER) throw new Error("unexpected aggregator");
const swap = kb.data.data, swapHash = keccak256(swap), min = (BigInt(kb.data.amountOut) * 9_980n) / 10_000n;
const q = await fetchJson("https://api.relay.link/quote", {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ user: ROUTER, recipient: PAYEE, originChainId: RH, destinationChainId: 5042, originCurrency: USDG, destinationCurrency: "0x3600000000000000000000000000000000000000", amount: min.toString(), tradeType: "EXACT_INPUT", refundTo: ROUTER }),
});
const item = q.steps?.find((s) => s.id === "deposit")?.items?.[0]?.data;
if (!item || getAddress(item.to) !== DEPOSITORY || getAddress(q.details.recipient) !== PAYEE) throw new Error("no payout route");
const depositId = "0x" + String(item.data).slice(10 + 64 * 3);
const out = BigInt(q.details.currencyOut.amount);
if (out * 100n < min * 99n && min - out > 50_000n) throw new Error(`payout too low: ${out} for ${min}`);
const dl = BigInt(Math.floor(Date.now() / 1000) + 600);
const inner = keccak256(encodeAbiParameters(
  [{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }, { type: "address" }, { type: "uint256" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint64" }],
  ["UniPad fast sell v1", BigInt(RH), ROUTER, token, amount, NONCE, PAYEE, min, depositId, swapHash, dl],
));
const [x, y] = BigInt(A.address) < BigInt(B.address) ? [A, B] : [B, A];
const sig = "0x" + (await x.signMessage({ message: { raw: inner } })).slice(2) + (await y.signMessage({ message: { raw: inner } })).slice(2);
const args = [token, amount, NONCE, dl, swap, min, depositId, PAYEE, sig];
log(`sale: ${Number(amount) / 1e18} TSLA -> min ${Number(min) / 1e6} USDG, Relay pays ${Number(out) / 1e6} USDC on Arc`);
try {
  await c.simulateContract({ account: OP, address: ROUTER, abi, functionName: "sellLanded", args });
} catch (e) { log(`simulation reverted: ${e.shortMessage}`); process.exit(DRY ? 0 : 3); }
if (DRY) { log("dry run: simulation passed"); process.exit(0); }
const w = createWalletClient({ account: OP, chain, transport: http("https://rpc.mainnet.chain.robinhood.com") });
const h = await w.writeContract({ address: ROUTER, abi, functionName: "sellLanded", args });
const r = await c.waitForTransactionReceipt({ hash: h });
log(`sellLanded ${r.status} ${h} (Relay request ${q.steps[0].requestId})`);
process.exit(r.status === "success" ? 0 : 3);
