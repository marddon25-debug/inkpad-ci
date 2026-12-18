// MULTISENDER SENDS ON MAINNET FORKS (opt-in: MULTISEND_FORK=1; anvil + network). The REAL send code the /tools
// Multisender runs for a within-chain move (lib/client/bulk.ts: evmSendMany 1 -> many, evmManySenders many -> 1 and
// many -> many, evmTokenSend) against `anvil --fork-url` Arc and Base, from throwaway wallets made here. Every JSON-RPC
// POST goes to the local fork of its chain (Arc hosts by name, everything else to Base); nothing else leaves.
// Arc: coin sends are native (Multicall3 aggregate3Value), USDC-as-ERC-20 goes through scripts/fixtures/ArcUsdcShim.sol
// at 0x3600 (see scripts/arc-bundle-fork.test.mjs for why). Base: real USDC, balance written into its storage slot.
//   MULTISEND_FORK=1 node --test scripts/multisender-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { encodeFunctionData, encodeAbiParameters, erc20Abi, getAddress, keccak256, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const skip = process.env.MULTISEND_FORK === "1" ? false : "set MULTISEND_FORK=1 (forks Arc + Base with anvil)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const UP = { arc: process.env.ARC_FORK_RPC || "https://arc-mainnet.drpc.org", bas: process.env.BASE_FORK_RPC || "https://base-rpc.publicnode.com" };
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const UNIPAD = "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C";
const origFetch = globalThis.fetch;
const forks = {}; // key -> { url, proc }
const isArcHost = (u) => /arc|5042/i.test(u);
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
async function raw(key, method, params = []) {
  const r = await origFetch(forks[key].url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) { const e = new Error(j.error.message); e.code = j.error.code; throw e; }
  return j.result;
}
const tok = async (key, t, a) => BigInt(await raw(key, "eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const coin = async (key, a) => BigInt(await raw(key, "eth_getBalance", [a, "latest"]));
const fresh = (n) => Array.from({ length: n }, () => { const key = generatePrivateKey(); return { key, address: privateKeyToAccount(key).address }; });
const recips = (n) => Array.from({ length: n }, () => privateKeyToAccount(generatePrivateKey()).address);
const done = () => { const r = { sent: [], err: [] }; return { r, on: { sent: (i, h) => r.sent.push([i, h]), done: (i, e) => { if (e) r.err.push(`${i}: ${e}`); } } }; };

let B, Ch, ARC, BAS;
before(async () => {
  if (skip) return;
  for (const [key, chainId] of [["arc", 5042], ["bas", 8453]]) {
    const port = await freePort();
    const proc = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", UP[key], "--chain-id", String(chainId), "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
    forks[key] = { url: `http://127.0.0.1:${port}`, proc };
  }
  for (const key of Object.keys(forks)) for (let i = 0; ; i++) { try { await raw(key, "eth_blockNumber"); break; } catch { if (i > 160) throw new Error(`${key} anvil did not start`); await new Promise((r) => setTimeout(r, 250)); } }
  await raw("arc", "anvil_setCode", [ARC_USDC, readFileSync(new URL("./fixtures/arc-usdc-shim.hex", import.meta.url), "utf8").trim()]);
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if ((init.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"')) return origFetch(forks[isArcHost(url) ? "arc" : "bas"].url, { method: "POST", headers: { "content-type": "application/json" }, body });
    return new Response(JSON.stringify({ error: "offline in this test" }), { status: 404, headers: { "content-type": "application/json" } });
  };
  B = await import("../lib/client/bulk.ts");
  Ch = await import("../lib/bulk/chains.ts");
  ARC = Ch.bulkChain("arc"); BAS = Ch.bulkChain("bas");
  assert.equal(BAS.chainId, 8453);
  assert.ok(!isArcHost(BAS.rpc), `Base rpc ${BAS.rpc} would be routed to the Arc fork`);
});
after(() => { globalThis.fetch = origFetch; for (const f of Object.values(forks)) f.proc.kill(); });

/** Base USDC (FiatToken) balance: mapping at slot 9. */
async function baseUsdc(a, amount) {
  const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [a, 9n]));
  await raw("bas", "anvil_setStorageAt", [BASE_USDC, slot, numberToHex(amount, { size: 32 })]);
  assert.equal(await tok("bas", BASE_USDC, a), amount, "Base USDC slot 9 write did not take");
}

test("Arc 1 -> many USDC (coin, one Multicall3 tx): every recipient gets exactly its amount", { skip, timeout: 180_000 }, async () => {
  const [s] = fresh(1);
  await raw("arc", "anvil_setBalance", [s.address, numberToHex(10n * 10n ** 18n)]); // 10 USDC
  const to = recips(5), amounts = [100_000n, 200_000n, 300_000n, 400_000n, 500_000n]; // 6 dp
  const { r, on } = done();
  await B.evmSendMany(ARC, s.key, to.map((a, i) => ({ to: a, usdc: amounts[i], gasWei: 0n })), await B.evmGasPrice(ARC), on);
  assert.deepEqual(r.err, []);
  assert.equal(new Set(r.sent.map((x) => x[1])).size, 1, "expected ONE Multicall3 transaction");
  for (let i = 0; i < to.length; i++) assert.equal(await coin("arc", to[i]), amounts[i] * 10n ** 12n, `recipient ${i}`);
});

test("Arc 1 -> many token (UNIPAD): exact amounts, one tx per payout", { skip, timeout: 180_000 }, async () => {
  const [s] = fresh(1);
  await raw("arc", "anvil_setBalance", [s.address, numberToHex(5n * 10n ** 18n)]);
  // take tokens from the PoolManager's balance (impersonated) to the throwaway sender
  const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
  await raw("arc", "anvil_impersonateAccount", [PM]);
  await raw("arc", "anvil_setBalance", [PM, numberToHex(10n ** 20n)]);
  await raw("arc", "eth_sendTransaction", [{ from: PM, to: UNIPAD, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [s.address, 10n ** 24n] }) }]);
  assert.equal(await tok("arc", UNIPAD, s.address), 10n ** 24n);
  const to = recips(4), each = 10n ** 22n;
  const { r, on } = done();
  await B.evmSendMany(ARC, s.key, to.map((a) => ({ to: a, usdc: each, gasWei: 0n })), await B.evmGasPrice(ARC), on, { address: UNIPAD });
  assert.deepEqual(r.err, []);
  for (const a of to) assert.equal(await tok("arc", UNIPAD, a), each);
});

test("Arc many -> 1 USDC (ERC-20 view): every sender's amount lands at the one address", { skip, timeout: 180_000 }, async () => {
  const ss = fresh(4), [dest] = recips(1);
  for (const s of ss) await raw("arc", "anvil_setBalance", [s.address, numberToHex(2n * 10n ** 18n)]); // 2 USDC each (shim reads 2.000000)
  const { r, on } = done();
  await B.evmManySenders(ARC, ss.map((s) => ({ key: s.key, to: dest, amount: 1_000_000n, kind: "usdc" })), await B.evmGasPrice(ARC), on);
  assert.deepEqual(r.err, []);
  assert.equal(await tok("arc", ARC_USDC, dest), 4_000_000n);
});

test("Base 1 -> many USDC (per-payout fast path) + many -> many ETH", { skip, timeout: 240_000 }, async () => {
  const [s] = fresh(1);
  await raw("bas", "anvil_setBalance", [s.address, numberToHex(10n ** 18n)]);
  await baseUsdc(s.address, 50_000_000n);
  const to = recips(6), amounts = to.map((_, i) => BigInt(i + 1) * 1_000_000n);
  const gp = await B.evmGasPrice(BAS);
  let d = done();
  await B.evmSendMany(BAS, s.key, to.map((a, i) => ({ to: a, usdc: amounts[i], gasWei: 0n })), gp, d.on);
  assert.deepEqual(d.r.err, []);
  for (let i = 0; i < to.length; i++) assert.equal(await tok("bas", BASE_USDC, to[i]), amounts[i], `USDC recipient ${i}`);
  assert.equal(await tok("bas", BASE_USDC, s.address), 50_000_000n - amounts.reduce((a, b) => a + b, 0n));

  const ss = fresh(3), dests = recips(3);
  for (const x of ss) await raw("bas", "anvil_setBalance", [x.address, numberToHex(10n ** 16n)]);
  d = done();
  await B.evmManySenders(BAS, ss.map((x, i) => ({ key: x.key, to: dests[i], amount: 10n ** 15n, kind: "native" })), gp, d.on);
  assert.deepEqual(d.r.err, []);
  for (const a of dests) assert.equal(await coin("bas", a), 10n ** 15n);
});

test("Base -> Arc cross-chain 1 -> many: each leg burns exactly its amount to its own Arc recipient (CCTP forwarded)", { skip, timeout: 240_000 }, async () => {
  // the burn leg only: the mint on Arc needs Circle's attestation, which a fork can't get (UNTESTED here)
  const cctp = await import("../lib/cctp.ts");
  const [s] = fresh(1);
  await raw("bas", "anvil_setBalance", [s.address, numberToHex(10n ** 18n)]);
  await baseUsdc(s.address, 20_000_000n);
  const to = recips(4), amounts = [1_000_000n, 2_000_000n, 3_000_000n, 4_000_000n];
  const legs = await Promise.all(to.map(async (a, i) => ({ amount: amounts[i], maxFee: amounts[i] / 100n, landing: await B.landingFor(ARC, a) })));
  const d = done();
  await B.evmBurnMany(BAS, s.key, legs, ARC.domain, await B.evmGasPrice(BAS), d.on);
  assert.deepEqual(d.r.err, []);
  assert.equal(d.r.sent.length, to.length);
  for (const [i, h] of d.r.sent) {
    const rc = await raw("bas", "eth_getTransactionReceipt", [h]);
    assert.equal(rc.status, "0x1", `leg ${i} reverted (fixed burn gas ${B.GAS_UNITS?.burn ?? "230000"}: used ${BigInt(rc.gasUsed)})`);
    const burn = cctp.burnFromReceiptLogs(rc.logs);
    assert.ok(burn, `leg ${i}: no DepositForBurn`);
    assert.equal(burn.amount, amounts[i]);
    assert.equal(burn.destinationDomain, 26);
    assert.equal(burn.mintRecipient.toLowerCase(), to[i].toLowerCase());
    assert.equal(burn.maxFee, amounts[i] / 100n);
    assert.equal(burn.hookData, legs[i].landing.hook.toLowerCase(), `leg ${i}: forwarding hook missing`);
  }
  assert.equal(await tok("bas", BASE_USDC, s.address), 20_000_000n - amounts.reduce((a, b) => a + b, 0n));
  const gas = await Promise.all(d.r.sent.map(async ([, h]) => BigInt((await raw("bas", "eth_getTransactionReceipt", [h])).gasUsed)));
  console.log(`# Base -> Arc burns: ${to.length}/${to.length}, gas used ${gas.join("/")} of the fixed 230,000`);
});
