// CI only, on a fork: launches one curve token on the pad and trades it in many separate transactions from eight of anvil's
// public dev accounts, so that every trade has its own signer and its own block. Never run against a real chain.
//   node ci/inkpad-many.mjs <pad> <symbol> <trades>      prints "<symbol> <token> <trades> <wallets>"
import { createRequire } from "node:module";
const require = createRequire(`${process.cwd()}/package.json`);
const { encodeFunctionData, parseAbi, decodeAbiParameters } = require("viem");
const [pad, symbol, countS] = process.argv.slice(2);
const count = Number(countS), RPC = process.env.INK_FORK_RPC || "http://127.0.0.1:8641", WETH = "0x4200000000000000000000000000000000000006";
if (!/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(RPC)) throw new Error("only against a fork on this machine");
const PAD = parseAbi([
  "struct LaunchParams { string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode; uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps; uint16 marketingBps; address marketing; }",
  "function launch(LaunchParams p) returns (address)",
  "function buy(address token, uint256 baseIn, uint256 minTokensOut, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 tokensIn, uint256 minBaseOut, uint256 deadline) returns (uint256)",
]);
const COIN = parseAbi(["function deposit() payable", "function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
let id = 0;
const call = async (method, params) => {
  const r = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json();
  if (r.error) throw new Error(`${method}: ${r.error.message}`);
  return r.result;
};
// (account 0 deployed the pad, account 1 is the browser test's wallet)
const wallets = (await call("eth_accounts", [])).filter((_, i) => i >= 2).slice(0, 8), ZERO = "0x" + "0".repeat(40), MAX = 2n ** 256n - 1n;
if (wallets.length < 8) throw new Error("the fork has too few accounts");
const send = async (from, to, data, value = 0n, gas = 1_000_000) => {
  const hash = await call("eth_sendTransaction", [{ from, to, data, value: `0x${value.toString(16)}`, gas: `0x${gas.toString(16)}` }]);
  // (the node answers with the hash before it has made the block)
  for (const t0 = Date.now(); ; await new Promise((r) => setTimeout(r, 4))) {
    const r = await call("eth_getTransactionReceipt", [hash]);
    if (r?.status === "0x1") return r;
    if (r) throw new Error(`transaction ${hash} to ${to} was refused (status ${r.status}, gas used ${Number(r.gasUsed)})`);
    if (Date.now() - t0 > 20_000) throw new Error(`transaction ${hash} to ${to} was not mined in 20 s`);
  }
};
for (const w of wallets) {
  await call("anvil_setBalance", [w, "0x56BC75E2D63100000"]); await call("anvil_setCode", [w, "0x"]);
  await send(w, WETH, encodeFunctionData({ abi: COIN, functionName: "deposit" }), 10n ** 17n);
  await send(w, WETH, encodeFunctionData({ abi: COIN, functionName: "approve", args: [pad, MAX] }));
}
const launch = encodeFunctionData({ abi: PAD, functionName: "launch", args: [{ name: symbol, symbol, metadataURI: "", mode: 1, category: 0, taxBps: 0, lpMode: 0, launchTaxBps: 0, launchTaxDuration: 0, quote: ZERO, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: ZERO }] });
const token = decodeAbiParameters([{ type: "address" }], await call("eth_call", [{ from: wallets[0], to: pad, data: launch }, "latest"]))[0];
await send(wallets[0], pad, launch, 0n, 20_000_000);
for (const w of wallets) await send(w, token, encodeFunctionData({ abi: COIN, functionName: "approve", args: [pad, MAX] }));
const t0 = Date.now();
let made = 0;
for (let i = 0; made < count; i++) {
  const w = wallets[i % 8];
  // every fifth trade is a sale of part of what the wallet holds
  if (i % 5 === 4) {
    const has = BigInt(await call("eth_call", [{ to: token, data: encodeFunctionData({ abi: COIN, functionName: "balanceOf", args: [w] }) }, "latest"]));
    if (has > 1000n) { await send(w, pad, encodeFunctionData({ abi: PAD, functionName: "sell", args: [token, has / 3n + BigInt(i), 0n, MAX] })); made++; continue; }
  }
  await send(w, pad, encodeFunctionData({ abi: PAD, functionName: "buy", args: [token, 10n ** 12n + BigInt(i), 0n, MAX] })); made++;
}
console.log(`made ${made} trades on ${token} in as many transactions by ${wallets.length} wallets, ${Math.round((Date.now() - t0) / 1000)} s`);
console.log(`${symbol} ${token} ${made} ${wallets.length}`);
