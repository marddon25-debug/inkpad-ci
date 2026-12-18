// ARC WALLET BUNDLE ON A MAINNET FORK (opt-in: ARC_FORK=1; anvil + network). The REAL money path the /bundle page runs
// (lib/client/arcWalletBundle.ts: fundAndBuy -> sellBundle -> sweepBundle) against `anvil --fork-url` Arc mainnet, with
// throwaway wallets made here. Nothing leaves this machine: every JSON-RPC POST goes to the local fork, the one HTTP GET
// allowed out is this site's public /api/arc/contracts (read-only), and every other request is answered locally.
//
// Arc's USDC (0x3600) moves NATIVE balance through a precompile anvil does not have, so its ERC-20 transfer reverts on a
// fork. scripts/fixtures/ArcUsdcShim.sol stands in at 0x3600: each holder starts at its forked native balance / 1e12, and
// moves are ERC-20 bookkeeping. Native gas is then kept apart (the deployer's funding also credits the burner's native
// balance, the way one USDC transfer pays both on Arc), so this proves the flows, NOT Arc's gas-in-USDC accounting.
//   ARC_FORK=1 NEXT_PUBLIC_ARC_AS=1 node --test --test-force-exit scripts/arc-bundle-fork.test.mjs   (FORK_N wallets, default 3)
//   (NEXT_PUBLIC_ARC_AS=1 as live: without it the AS launchers are off and UNIPAD is "not launched by an Arc launcher";
//   --test-force-exit: viem pollers keep the process open after the last test)
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { createWalletClient, http, erc20Abi, encodeFunctionData, encodeAbiParameters, getAddress, keccak256, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const skip = process.env.ARC_FORK === "1" ? false : "set ARC_FORK=1 (forks Arc mainnet with anvil)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`
// the connected wallet: each wagmi action runs the test's own fork implementation (globalThis.__wagmi) or refuses
const W = "const g=(n)=>async(...a)=>{const f=globalThis.__wagmi&&globalThis.__wagmi[n];if(!f)throw new Error('no browser wallet in this test: '+n);return f(...a)};export const call=g('call'),deployContract=g('deployContract'),estimateFeesPerGas=g('estimateFeesPerGas'),estimateGas=g('estimateGas'),getBlock=g('getBlock'),getBytecode=g('getBytecode'),getCapabilities=g('getCapabilities'),getTransactionCount=g('getTransactionCount'),getWalletClient=g('getWalletClient'),multicall=g('multicall'),sendCalls=g('sendCalls'),waitForCallsStatus=g('waitForCallsStatus'),sendTransaction=g('sendTransaction'),waitForTransactionReceipt=g('waitForTransactionReceipt'),switchChain=g('switchChain'),readContract=g('readContract'),signMessage=g('signMessage'),signTypedData=g('signTypedData'),writeContract=g('writeContract'),getBalance=g('getBalance'),simulateContract=g('simulateContract');export const getAccount=()=>({}),getPublicClient=()=>undefined;";
const SIX = '[{"name":"venue","type":"address"},{"name":"token","type":"address"},{"name":"amountIn","type":"uint256"},{"name":"minOut","type":"uint256"},{"name":"to","type":"address"},{"name":"deadline","type":"uint256"}]';
const FN = (n) => '{"type":"function","name":"' + n + '","stateMutability":"nonpayable","inputs":' + SIX + ',"outputs":[{"type":"uint256"}]}';
// components/arc/ArcVenueTrade.tsx is JSX (node can't strip it): only its PAD_FEE_ROUTER_ABI is used here, restated as-is
const VT = 'export const PAD_FEE_ROUTER_ABI=[{"type":"function","name":"appFeeBps","stateMutability":"view","inputs":[],"outputs":[{"type":"uint16"}]},' + FN("v4Buy") + ',' + FN("v4Sell") + '];';
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};", "@/components/arc/ArcVenueTrade": VT };
export async function resolve(spec, ctx, next) {
  if (STUB[spec]) return { url: "data:text/javascript," + encodeURIComponent(STUB[spec]), shortCircuit: true };
  return next(spec, ctx);
}`));

const UPSTREAM = process.env.ARC_FORK_RPC || "https://arc-mainnet.drpc.org";
const SITE = "https://unipad.club/launchpad";
const USDC = "0x3600000000000000000000000000000000000000";
const TOKEN = getAddress(process.env.ARC_FORK_TOKEN || "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C"); // UNIPAD
const N = Number(process.env.FORK_N || 3);
const U = (n) => BigInt(Math.round(n * 1e6));
let anvil, ANVIL;
const origFetch = globalThis.fetch;
let refuseSim = false;
const outside = []; // every non-RPC request the code made (answered locally)
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
  return j.result;
}
const bal = async (t, a) => BigInt(await raw("eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const native = async (a) => BigInt(await raw("eth_getBalance", [a, "latest"]));
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });

let m, deployer, deployerAcct, legs, feeWallet;
before(async () => {
  if (skip) return;
  const port = await freePort();
  ANVIL = `http://127.0.0.1:${port}`;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", UPSTREAM, "--chain-id", "5042", "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await raw("eth_blockNumber"); break; } catch { if (i > 120) throw new Error("anvil did not start"); await new Promise((r) => setTimeout(r, 250)); } }
  await raw("anvil_setCode", [USDC, readFileSync(new URL("./fixtures/arc-usdc-shim.hex", import.meta.url), "utf8").trim()]);
  // every RPC goes to the fork; anything else is answered here (a POST to the site never leaves)
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if ((init.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"')) {
      // refuseSim: the simulator is down (the bundle's one-wallet-at-a-time fallback must still buy)
      if (refuseSim && body.includes("eth_simulateV1")) return new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id ?? 1, error: { code: -32601, message: "the method eth_simulateV1 does not exist" } }), { status: 200, headers: { "content-type": "application/json" } });
      return origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body });
    }
    outside.push(`${init.method ?? "GET"} ${url.slice(0, 90)}`);
    if (/\/api\/arc\/contracts/.test(url)) return origFetch(`${SITE}/api/arc/contracts`, { cache: "no-store" });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  m = await import("../lib/client/arcWalletBundle.ts");
  const pure = await import("../lib/arcWalletBundle.ts");
  feeWallet = getAddress(pure.BUNDLE_FEE_WALLET);
  deployerAcct = privateKeyToAccount(generatePrivateKey());
  deployer = deployerAcct.address;
  await raw("anvil_setBalance", [deployer, numberToHex(10n ** 20n)]); // 100 USDC of native gas
  await raw("anvil_impersonateAccount", [deployer]);
  const tx = await raw("eth_sendTransaction", [{ from: deployer, to: USDC, data: encodeFunctionData({ abi: [{ type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [], stateMutability: "nonpayable" }], functionName: "mint", args: [deployer, U(100)] }) }]);
  assert.ok(tx);
  legs = Array.from({ length: N }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret, buyUsdc: U(1) }; });
});
after(() => { globalThis.fetch = origFetch; anvil?.kill(); });

const wallet = (acct = deployerAcct) => createWalletClient({ account: acct, transport: http(ANVIL), chain: { id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ANVIL] } } } });
/** The connected wallet's funding transfer (the page signs this in the injected wallet). On Arc one USDC transfer also
 *  pays the burner's gas; on the fork the shim keeps ERC-20 apart from native, so native is credited alongside. */
async function fundFromDeployer(to, amount) {
  const hash = await wallet().writeContract({ address: USDC, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  let rc = null;
  for (let i = 0; i < 100 && !rc; i++) { rc = await raw("eth_getTransactionReceipt", [hash]); if (!rc) await new Promise((r) => setTimeout(r, 50)); }
  if (rc?.status !== "0x1") throw new Error(`funding transfer ${rc ? "reverted" : "never landed"}`);
  await raw("anvil_setBalance", [to, numberToHex((await native(to)) + amount * 10n ** 12n)]);
}

test("fund -> buy: every wallet funded, bought, platform fee paid", { skip, timeout: 240_000 }, async () => {
  const fee0 = await bal(USDC, feeWallet);
  const r = await m.fundAndBuy({ token: TOKEN, legs, fundFromDeployer });
  const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
  assert.equal(r.filled, N, `filled ${r.filled}/${N}\n${notes.join("\n")}`);
  for (const l of legs) assert.ok((await bal(TOKEN, l.address)) > 0n, `${l.address} holds no tokens`);
  const fee = (await bal(USDC, feeWallet)) - fee0;
  assert.ok(fee > 0n, "no bundle fee reached the fee wallet");
  console.log(`# fund+buy: ${N}/${N}, fee ${Number(fee) / 1e6} USDC`);
});

test("sell 50%: every wallet sells half, proceeds land, fee paid", { skip, timeout: 240_000 }, async () => {
  const before = await Promise.all(legs.map(async (l) => ({ ...l, tokens: await bal(TOKEN, l.address), usdc: await bal(USDC, l.address) })));
  const fee0 = await bal(USDC, feeWallet);
  const r = await m.sellBundle({ token: TOKEN, wallets: before.map((w) => ({ address: w.address, secret: w.secret, tokens: w.tokens })), pct: 50, feeBps: 300 });
  const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
  assert.equal(r.sold, N, `sold ${r.sold}/${N}\n${notes.join("\n")}`);
  for (const w of before) {
    const t = await bal(TOKEN, w.address);
    assert.ok(t <= w.tokens / 2n + 1n && t > 0n, `${w.address} tokens ${w.tokens} -> ${t}`);
    assert.ok((await bal(USDC, w.address)) > w.usdc, `${w.address} got no USDC`);
  }
  const fee = (await bal(USDC, feeWallet)) - fee0;
  assert.ok(fee > 0n, "no sell fee reached the fee wallet");
  console.log(`# sell: ${N}/${N}, fee ${Number(fee) / 1e6} USDC`);
});

test("sweep: every wallet's tokens + spare USDC come home, gas reserve kept", { skip, timeout: 240_000 }, async () => {
  const t0 = await bal(TOKEN, deployer), u0 = await bal(USDC, deployer);
  const held = await Promise.all(legs.map((l) => bal(TOKEN, l.address)));
  const r = await m.sweepBundle({ token: TOKEN, to: deployer, wallets: legs.map((l) => ({ address: l.address, secret: l.secret })) });
  const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
  assert.equal(r.swept, N, `swept ${r.swept}/${N}\n${notes.join("\n")}`);
  for (const l of legs) {
    assert.equal(await bal(TOKEN, l.address), 0n);
    const left = await bal(USDC, l.address);
    assert.ok(left <= 50_000n, `${l.address} kept ${left} (reserve is 0.05)`);
  }
  assert.equal((await bal(TOKEN, deployer)) - t0, held.reduce((a, b) => a + b, 0n));
  assert.ok((await bal(USDC, deployer)) > u0);
  console.log(`# sweep: ${N}/${N}; requests answered locally: ${[...new Set(outside)].join(" | ") || "none"}`);
});

test("buy from funded wallets (runLegsBulk): simulated path, then the no-simulator path", { skip, timeout: 300_000 }, async () => {
  // fresh wallets, funded the way the dashboard's Fund does (deployer transfer), then each buys from its own USDC
  const fresh = (n) => Array.from({ length: n }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
  for (const [label, sim] of [["simulated", false], ["no simulator", true]]) {
    const ws = fresh(N);
    for (const w of ws) await fundFromDeployer(w.address, U(1.2));
    refuseSim = sim;
    try {
      const r = await m.runLegsBulk({ token: TOKEN, side: "buy", feeBps: 300, legs: ws.map((w) => ({ address: w.address, secret: w.secret, amount: U(1) })) });
      const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
      assert.equal(r.ok, N, `${label}: bought ${r.ok}/${N}\n${notes.join("\n")}`);
      for (const w of ws) assert.ok((await bal(TOKEN, w.address)) > 0n, `${label}: ${w.address} holds no tokens`);
    } finally { refuseSim = false; }
    console.log(`# buy (${label}): ${N}/${N}`);
  }
});

// The connected wallet for wagmi actions (the funder path): the throwaway deployer, signing on the fork. Like Arc, where
// one USDC transfer is also gas, every 0x3600 Transfer it causes credits the receiver's native balance too.
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
async function receiptOf(hash) {
  for (let i = 0; i < 200; i++) { const rc = await raw("eth_getTransactionReceipt", [hash]); if (rc) return rc; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error("never landed");
}
async function coupleNative(rc) {
  for (const l of rc.logs) {
    if (l.address.toLowerCase() !== USDC || l.topics[0] !== TRANSFER_TOPIC) continue;
    const to = getAddress(`0x${l.topics[2].slice(26)}`);
    await raw("anvil_setBalance", [to, numberToHex((await native(to)) + BigInt(l.data) * 10n ** 12n)]);
  }
}
function connectWallet(acct = deployerAcct) {
  globalThis.__wagmi = {
    writeContract: async (_c, a) => wallet(acct).writeContract({ address: a.address, abi: a.abi, functionName: a.functionName, args: a.args, value: a.value }),
    sendTransaction: async (_c, a) => wallet(acct).sendTransaction({ to: a.to, data: a.data, value: a.value }),
    signTypedData: async (_c, a) => acct.signTypedData({ domain: a.domain, types: a.types, primaryType: a.primaryType, message: a.message }),
    waitForTransactionReceipt: async (_c, a) => {
      const rc = await receiptOf(a.hash);
      if (rc.status === "0x1") await coupleNative(rc);
      return { ...rc, status: rc.status === "0x1" ? "success" : "reverted" };
    },
  };
}

test("one-tx funding (funder contract) then every wallet buys itself: the main Fund & buy path", { skip, timeout: 300_000 }, async () => {
  const contracts = await (await origFetch(`${SITE}/api/arc/contracts`)).json();
  const funder = getAddress(contracts.bundleFunder);
  assert.ok((await raw("eth_getCode", [funder, "latest"])).length > 2, "no funder code on the fork");
  connectWallet();
  try {
    // the funder's `fund` path needs a standing approval (the permit path needs EIP-2612 on 0x3600: not in the shim, UNTESTED)
    await wallet().writeContract({ address: USDC, abi: erc20Abi, functionName: "approve", args: [funder, 2n ** 255n] });
    const ws = Array.from({ length: N }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret, buyUsdc: U(1) }; });
    const fee0 = await bal(USDC, feeWallet), u0 = await bal(USDC, deployer);
    const r = await m.fundOneTxThenSelfBuy({ token: TOKEN, funder, owner: deployer, legs: ws });
    const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
    assert.equal(r.filled, N, `filled ${r.filled}/${N}\n${notes.join("\n")}`);
    assert.equal(r.topUpError, null);
    for (const w of ws) assert.ok((await bal(TOKEN, w.address)) > 0n, `${w.address} holds no tokens`);
    const fee = (await bal(USDC, feeWallet)) - fee0, spent = u0 - (await bal(USDC, deployer));
    assert.ok(fee > 0n, "no bundle fee in the funding transaction");
    console.log(`# funder: ${N}/${N} bought; owner paid ${Number(spent) / 1e6} USDC, fee wallet +${Number(fee) / 1e6}`);
  } finally { delete globalThis.__wagmi; }
});

test("Uni-stock PAIR token: fund (stock shares + gas) -> each wallet buys with stock -> sell -> cash out the stock", { skip, timeout: 300_000 }, async () => {
  const PAIR_TOKEN = getAddress(process.env.ARC_FORK_PAIR_TOKEN || "0x593541Efe931CB95A1a0DAE42B166bBBe972Bac1"); // TEST2 / UniNVDA
  const pair = await m.bundlePairOf(PAIR_TOKEN);
  assert.ok(pair, "not a pair token");
  const ws = Array.from({ length: N }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret, buyUsdc: U(2) }; });
  const fee0 = await bal(pair.quote, feeWallet);
  // the connected wallet's ONE instant USDC -> stock buy (Chainlink-priced mirror) is NOT run here: stand-in = the stock is
  // written into the deployer's balance slot (plain mapping at 0..20, or OpenZeppelin v5's namespaced ERC20 storage)
  const setStock = async (who, amount) => {
    const OZ5 = 0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00n;
    for (const base of [...Array.from({ length: 21 }, (_, i) => BigInt(i)), OZ5]) {
      const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, base]));
      const prev = await raw("eth_getStorageAt", [pair.quote, slot, "latest"]);
      await raw("anvil_setStorageAt", [pair.quote, slot, numberToHex(amount, { size: 32 })]);
      if ((await bal(pair.quote, who)) === amount) return;
      await raw("anvil_setStorageAt", [pair.quote, slot, prev]);
    }
    throw new Error(`no balance slot found for ${pair.symbol}`);
  };
  const buyStock = async () => { const amount = 10n ** 16n * BigInt(N); await setStock(deployer, amount); return amount; }; // 0.01 stock per wallet
  const sendFromDeployer = async (asset, to, amount) => {
    const hash = await wallet().writeContract({ address: asset, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
    const rc = await receiptOf(hash);
    if (rc.status !== "0x1") throw new Error("transfer reverted");
    await coupleNative(rc);
  };
  const r = await m.fundAndBuyPair({ token: PAIR_TOKEN, legs: ws, buyStock, sendFromDeployer, buy: true, feeBps: 300 });
  const notes = r.states.filter((s) => s.phase !== "done").map((s) => `${s.address.slice(0, 8)} ${s.phase}: ${s.note}`);
  assert.equal(r.funded, N, `funded ${r.funded}/${N}`);
  assert.equal(r.filled, N, `filled ${r.filled}/${N}\n${notes.join("\n")}`);
  for (const w of ws) assert.ok((await bal(PAIR_TOKEN, w.address)) > 0n, `${w.address} holds no tokens`);
  assert.ok((await bal(pair.quote, feeWallet)) > fee0, `no bundle fee in ${pair.symbol}`);

  const held = await Promise.all(ws.map((w) => bal(PAIR_TOKEN, w.address)));
  const s = await m.sellBundle({ token: PAIR_TOKEN, wallets: ws.map((w, i) => ({ address: w.address, secret: w.secret, tokens: held[i] })), pct: 100, feeBps: 300 });
  const sn = s.states.filter((x) => x.phase !== "done").map((x) => `${x.address.slice(0, 8)} ${x.phase}: ${x.note}`);
  assert.equal(s.sold, N, `sold ${s.sold}/${N}\n${sn.join("\n")}`);
  for (const w of ws) assert.equal(await bal(PAIR_TOKEN, w.address), 0n);

  const d0 = await bal(pair.quote, deployer);
  const q = await m.sweepQuote({ token: PAIR_TOKEN, to: deployer, wallets: ws.map((w) => ({ address: w.address, secret: w.secret })) });
  assert.equal(q.swept, N, `cashed out ${q.swept}/${N}`);
  assert.equal((await bal(pair.quote, deployer)) - d0, q.total);
  for (const w of ws) assert.equal(await bal(pair.quote, w.address), 0n);
  console.log(`# pair (${pair.symbol}): funded+bought ${N}/${N}, sold ${N}/${N}, cashed out ${Number(q.total) / 1e18} ${pair.symbol}`);
});

test("dividends: bundle wallets that hold the token claim their share (claimLocal, each signs its own claim)", { skip, timeout: 300_000 }, async () => {
  const D = await import("../lib/client/bundleDividends.ts");
  const vault = await D.dividendVaultOf(TOKEN);
  assert.ok(vault, "no dividend vault for this token");
  const fresh = (n) => Array.from({ length: n }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; });
  const holders = fresh(N);
  for (const w of holders) await fundFromDeployer(w.address, U(2.2));
  const b = await m.runLegsBulk({ token: TOKEN, side: "buy", feeBps: 0, legs: holders.map((w) => ({ address: w.address, secret: w.secret, amount: U(2) })) });
  assert.equal(b.ok, N);
  // other traders pay the hook fees that the vault shares out to holders
  const [trader] = fresh(1);
  await fundFromDeployer(trader.address, U(30));
  for (let k = 0; k < 3; k++) {
    const bb = await m.runLegsBulk({ token: TOKEN, side: "buy", feeBps: 0, legs: [{ address: trader.address, secret: trader.secret, amount: U(8) }] });
    assert.equal(bb.ok, 1);
    const t = await bal(TOKEN, trader.address);
    const ss = await m.runLegsBulk({ token: TOKEN, side: "sell", feeBps: 0, legs: [{ address: trader.address, secret: trader.secret, amount: t }] });
    assert.equal(ss.ok, 1);
  }
  // the keeper's step (lib/server/dividendKeeper.ts): distribute() shares the fees that came in among the holders
  const dist = await raw("eth_sendTransaction", [{ from: deployer, to: vault.vault, data: encodeFunctionData({ abi: [{ type: "function", name: "distribute", inputs: [], outputs: [], stateMutability: "nonpayable" }], functionName: "distribute" }) }]);
  console.log(`# distribute(): ${(await receiptOf(dist)).status === "0x1" ? "ok" : "reverted"} (vault ${vault.vault}, ${vault.kind})`);
  const owed = await Promise.all(holders.map((w) => D.owedOf(vault, w.address)));
  console.log(`# dividends owed (usdc, token) per wallet: ${owed.map(([u, t]) => `${u}/${t}`).join(" ")}`);
  const before = await Promise.all(holders.map(async (w) => ({ u: await bal(USDC, w.address), t: await bal(TOKEN, w.address) })));
  let claimed = 0;
  for (let i = 0; i < N; i++) {
    const [u, t] = owed[i];
    if (u === 0n && t === 0n) continue;
    await D.claimLocal({ address: holders[i].address, secret: holders[i].secret, usdc: u, tokens: t }, vault);
    const [u2, t2] = await D.owedOf(vault, holders[i].address);
    assert.ok(u2 < u || t2 < t, `wallet ${i}: still owed ${u2}/${t2} after the claim`);
    const gotU = (await bal(USDC, holders[i].address)) - before[i].u, gotT = (await bal(TOKEN, holders[i].address)) - before[i].t;
    assert.ok(gotU > 0n || gotT > 0n, `wallet ${i}: the claim paid nothing`);
    claimed++;
  }
  assert.equal(claimed, N, "every holder is owed a share after distribute()");
  console.log(`# dividends: ${claimed}/${N} wallets claimed`);
});

test("first-time funding: no approval yet, so the funder runs fundWithPermit with the app's EIP-2612 signature", { skip, timeout: 300_000 }, async () => {
  const contracts = await (await origFetch(`${SITE}/api/arc/contracts`)).json();
  const funder = getAddress(contracts.bundleFunder);
  const owner = privateKeyToAccount(generatePrivateKey());
  await raw("anvil_setBalance", [owner.address, numberToHex(10n ** 20n)]);
  await raw("eth_sendTransaction", [{ from: deployer, to: USDC, data: encodeFunctionData({ abi: [{ type: "function", name: "mint", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [], stateMutability: "nonpayable" }], functionName: "mint", args: [owner.address, U(50)] }) }]);
  const allow = (o) => raw("eth_call", [{ to: USDC, data: encodeFunctionData({ abi: erc20Abi, functionName: "allowance", args: [o, funder] }) }, "latest"]).then(BigInt);
  assert.equal(await allow(owner.address), 0n, "the fresh owner already has an allowance");
  connectWallet(owner);
  try {
    const ws = Array.from({ length: N }, () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret, buyUsdc: U(1) }; });
    const r = await m.fundOneTxThenSelfBuy({ token: TOKEN, funder, owner: owner.address, legs: ws });
    const notes = r.states.filter((x) => x.phase !== "done").map((x) => `${x.address.slice(0, 8)} ${x.phase}: ${x.note}`);
    assert.equal(r.filled, N, `filled ${r.filled}/${N}\n${notes.join("\n")}`);
    const tx = await raw("eth_getTransactionByHash", [r.fundHash]);
    // fundWithPermit(address[],uint256[],uint256,uint256,uint256,uint8,bytes32,bytes32) vs fund(address[],uint256[],uint256)
    assert.notEqual(tx.input.slice(0, 10), encodeFunctionData({ abi: [{ type: "function", name: "fund", inputs: [{ type: "address[]" }, { type: "uint256[]" }, { type: "uint256" }], outputs: [], stateMutability: "nonpayable" }], functionName: "fund", args: [[], [], 0n] }).slice(0, 10), "took the fund() path, not the permit");
    assert.ok((await allow(owner.address)) > 2n ** 250n, "the permit's standing approval is not in place for the next funding");
    for (const w of ws) assert.ok((await bal(TOKEN, w.address)) > 0n);
    console.log(`# permit funding: ${N}/${N} bought; the funder now holds the owner's standing approval`);
  } finally { delete globalThis.__wagmi; }
});
