// TWAP ON AN ARC MAINNET FORK (opt-in: ARC_FORK=1; anvil + network). One full TWAP the way Instant mode runs it, with a
// throwaway trading wallet: every slice is a REAL swap through the chain's one-wallet trade (lib/client/bundle/arcAdapter
// = the bundle's tested money path), and is recorded ONLY after the server's own receipt check
// (lib/server/live/sliceReceipt.ts) read its success on the fork. A 3-slice buy, then a 2-slice sell of what it bought.
// Also: a hash sent by another wallet, and a reverted / unknown hash, are refused. Harness: scripts/arc-bundle-fork.test.mjs
// (USDC shim at 0x3600, every JSON-RPC POST answered by the fork, nothing else leaves this machine but /api/arc/contracts).
//   ARC_FORK=1 NEXT_PUBLIC_ARC_AS=1 node --test --test-force-exit scripts/twap-arc-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { createWalletClient, http, erc20Abi, encodeFunctionData, getAddress, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const skip = process.env.ARC_FORK === "1" ? false : "set ARC_FORK=1 (forks Arc mainnet with anvil)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`
const W = "const g=(n)=>async(...a)=>{const f=globalThis.__wagmi&&globalThis.__wagmi[n];if(!f)throw new Error('no browser wallet in this test: '+n);return f(...a)};export const call=g('call'),deployContract=g('deployContract'),estimateFeesPerGas=g('estimateFeesPerGas'),estimateGas=g('estimateGas'),getBlock=g('getBlock'),getBytecode=g('getBytecode'),getCapabilities=g('getCapabilities'),getTransactionCount=g('getTransactionCount'),getWalletClient=g('getWalletClient'),multicall=g('multicall'),sendCalls=g('sendCalls'),waitForCallsStatus=g('waitForCallsStatus'),sendTransaction=g('sendTransaction'),waitForTransactionReceipt=g('waitForTransactionReceipt'),switchChain=g('switchChain'),readContract=g('readContract'),signMessage=g('signMessage'),signTypedData=g('signTypedData'),writeContract=g('writeContract'),getBalance=g('getBalance'),simulateContract=g('simulateContract');export const getAccount=()=>({}),getPublicClient=()=>undefined;";
const SIX = '[{"name":"venue","type":"address"},{"name":"token","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"minOut","type":"uint256"},{"name":"to","type":"address"},{"name":"deadline","type":"uint256"}]';
const FN = (n) => '{"type":"function","name":"' + n + '","stateMutability":"nonpayable","inputs":' + SIX + ',"outputs":[{"type":"uint256"}]}';
const VT = 'export const PAD_FEE_ROUTER_ABI=[{"type":"function","name":"appFeeBps","stateMutability":"view","inputs":[],"outputs":[{"type":"uint16"}]},' + FN("v4Buy") + ',' + FN("v4Sell") + '];';
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};", "@/components/arc/ArcVenueTrade": VT, "server-only": "export {}" };
export async function resolve(spec, ctx, next) {
  if (STUB[spec]) return { url: "data:text/javascript," + encodeURIComponent(STUB[spec]), shortCircuit: true };
  return next(spec, ctx);
}`));

const UPSTREAM = process.env.ARC_FORK_RPC || "https://arc-mainnet.drpc.org";
const SITE = "https://unipad.club/launchpad";
const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN = getAddress(process.env.ARC_FORK_TOKEN || "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C"); // UNIPAD
const U = (n) => BigInt(Math.round(n * 1e6));
let anvil, ANVIL;
const origFetch = globalThis.fetch;
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
  return j.result;
}
const bal = async (t, a) => BigInt(await raw("eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const native = async (a) => BigInt(await raw("eth_getBalance", [a, "latest"]));
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

let adapter, checkSliceReceipt, T, newCondition, deployerAcct, tw;
before(async () => {
  if (skip) return;
  const port = await freePort();
  ANVIL = `http://127.0.0.1:${port}`;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", UPSTREAM, "--chain-id", "5042", "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await raw("eth_blockNumber"); break; } catch { if (i > 120) throw new Error("anvil did not start"); await new Promise((r) => setTimeout(r, 250)); } }
  await raw("anvil_setCode", [USDC, readFileSync(new URL("./fixtures/arc-usdc-shim.hex", import.meta.url), "utf8").trim()]);
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if ((init.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"')) return origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (/\/api\/arc\/contracts/.test(url)) return origFetch(`${SITE}/api/arc/contracts`, { cache: "no-store" });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  adapter = (await import("../lib/client/bundle/arcAdapter.ts")).arcAdapter;
  ({ checkSliceReceipt } = await import("../lib/server/live/sliceReceipt.ts"));
  T = await import("../lib/live/twap.ts");
  ({ newCondition } = await import("../lib/live/conditionTypes.ts"));
  // the user's wallet funds the trading wallet (USDC + its gas, as one Arc transfer does)
  deployerAcct = privateKeyToAccount(generatePrivateKey());
  await raw("anvil_setBalance", [deployerAcct.address, numberToHex(10n ** 20n)]);
  await raw("anvil_impersonateAccount", [deployerAcct.address]);
  await raw("eth_sendTransaction", [{ from: deployerAcct.address, to: USDC, data: encodeFunctionData({ abi: [{ type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [], stateMutability: "nonpayable" }], functionName: "mint", args: [deployerAcct.address, U(100)] }) }]);
  const secret = generatePrivateKey();
  tw = { address: privateKeyToAccount(secret).address, secret };
  const w = createWalletClient({ account: deployerAcct, transport: http(ANVIL), chain: { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ANVIL] } } } });
  const h = await w.writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [tw.address, U(3)] });
  for (let i = 0; i < 100 && !(await raw("eth_getTransactionReceipt", [h])); i++) await new Promise((r) => setTimeout(r, 50));
  await raw("anvil_setBalance", [tw.address, numberToHex((await native(tw.address)) + U(3) * 10n ** 12n)]);
});
after(() => { globalThis.fetch = origFetch; anvil?.kill(); });

async function runTwap(side, rounds, sliceAmount) {
  const o = newCondition({ maker: tw.address, chain: "arc-mainnet", token: TOKEN, symbol: "UNIPAD", side, kind: "dca", amount: "0", slippageBps: 300, dca: { everyMs: 60_000, rounds, twap: true } }, Date.now(), 1);
  const hashes = [];
  for (let i = 0; i < rounds; i++) {
    const [leg] = await adapter.trade({ token: TOKEN, side, legs: [{ wallet: tw, amount: sliceAmount(i) }], feeBps: 30, slipBps: 300 });
    assert.equal(leg.phase, "done", `${side} slice ${i + 1}: ${leg.phase} ${leg.note ?? ""}`);
    assert.ok(leg.hash, "a landed slice has its hash");
    const chk = await checkSliceReceipt("arc-mainnet", leg.hash, tw.address, TOKEN, side);
    assert.equal(chk.ok, true, `receipt check: ${chk.error ?? ""}`);
    assert.ok(Number(chk.tokens) > 0);
    assert.deepEqual(T.applyFill(o, { hash: leg.hash, tokens: chk.tokens, priceUsd: 1 }), { ok: true });
    T.applyFill(o, { hash: leg.hash, tokens: chk.tokens, priceUsd: 1 }); // a retried record never counts twice
    assert.equal(o.dca.done, i + 1);
    hashes.push(leg.hash);
  }
  assert.equal(o.status, "done");
  assert.equal(o.dca.fills.length, rounds);
  return { o, hashes };
}

test("a 3-slice buy TWAP: every slice a real swap, recorded only from its success receipt", { skip, timeout: 300_000 }, async () => {
  const t0 = await bal(TOKEN, tw.address);
  const { o } = await runTwap("buy", 3, () => U(0.5));
  const got = (await bal(TOKEN, tw.address)) - t0;
  assert.ok(got > 0n);
  const sum = o.dca.fills.reduce((s, f) => s + Number(f.tokens), 0);
  assert.ok(Math.abs(sum - Number(got) / 1e18) / (Number(got) / 1e18) < 1e-6, `recorded ${sum} vs held ${Number(got) / 1e18}`);
  console.log(`# buy TWAP: 3/3 slices landed, ${sum.toFixed(2)} UNIPAD recorded from receipts`);
});

test("a 2-slice sell TWAP of what it bought", { skip, timeout: 300_000 }, async () => {
  const held = await bal(TOKEN, tw.address);
  const half = held / 2n;
  await runTwap("sell", 2, () => half);
  assert.ok((await bal(TOKEN, tw.address)) <= held - 2n * half + 1n);
  console.log("# sell TWAP: 2/2 slices landed");
});

test("the receipt check refuses another wallet's swap and an unknown hash", { skip, timeout: 120_000 }, async () => {
  const other = { address: privateKeyToAccount(generatePrivateKey()).address };
  const [leg] = await adapter.trade({ token: TOKEN, side: "buy", legs: [{ wallet: tw, amount: U(0.2) }], feeBps: 30, slipBps: 300 });
  assert.equal(leg.phase, "done");
  const wrong = await checkSliceReceipt("arc-mainnet", leg.hash, other.address, TOKEN, "buy");
  assert.equal(wrong.ok, false);
  assert.match(wrong.error, /wasn't sent by this order's wallet/);
  const sideWrong = await checkSliceReceipt("arc-mainnet", leg.hash, tw.address, TOKEN, "sell");
  assert.equal(sideWrong.ok, false);
  const missing = await checkSliceReceipt("arc-mainnet", `0x${"ab".repeat(32)}`, tw.address, TOKEN, "buy");
  assert.equal(missing.ok, false);
  assert.equal(missing.retry, true);
});
