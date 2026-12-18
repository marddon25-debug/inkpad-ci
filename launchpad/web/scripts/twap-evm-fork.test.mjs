// TWAP ON AN EVM MAINNET FORK (opt-in: EVM_FORK=bsc-mainnet | base-mainnet | robinhood | monad-mainnet; anvil + network).
// Batch 2's Instant path on the KyberSwap chains: a throwaway trading wallet runs a 3-slice buy TWAP, then a 2-slice sell of
// what it bought, every slice through lib/client/bundle/evmAdapter.ts's one-wallet trade() (the bundle's tested money
// path), each recorded only after the server's receipt check (lib/server/live/sliceReceipt.ts) read its success on the fork.
// Every JSON-RPC POST goes to the local fork; KyberSwap's public route API is the one outside service called (its calldata
// is built from mainnet state, which the fresh fork matches); site calls are answered locally.
//   EVM_FORK=bsc-mainnet node --experimental-strip-types --test --test-force-exit scripts/twap-evm-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import net from "node:net";
import { erc20Abi, encodeFunctionData, getAddress, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const CHAIN = process.env.EVM_FORK || "";
const PRESETS = {
  "bsc-mainnet": { rpc: "https://bsc-rpc.publicnode.com", id: 56, token: "0x55d398326f99059fF775485246999027B3197955", buy: 10n ** 15n }, // USDT, 0.001 BNB per slice
  "base-mainnet": { rpc: "https://base-rpc.publicnode.com", id: 8453, token: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", buy: 2n * 10n ** 14n }, // USDC, 0.0002 ETH per slice
  "monad-mainnet": { rpc: process.env.EVM_FORK_RPC, id: 143, token: process.env.EVM_FORK_TOKEN, buy: 10n ** 17n },
  "robinhood": { rpc: process.env.EVM_FORK_RPC, id: 4663, token: process.env.EVM_FORK_TOKEN, buy: 2n * 10n ** 14n },
};
const P = PRESETS[CHAIN];
const skip = P ? false : "set EVM_FORK=bsc-mainnet | base-mainnet (forks that chain with anvil)";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
register("data:text/javascript," + encodeURIComponent(`
const W = "const s=async()=>{throw new Error('no browser wallet in this test')};export const sendTransaction=s,waitForTransactionReceipt=s,switchChain=s,readContract=s,signMessage=s,writeContract=s,getBalance=s,simulateContract=s,getBytecode=s;export const getAccount=()=>({});";
const STUB = { "wagmi/actions": W, "@/lib/wagmi": "export const wagmiConfig={};", "server-only": "export {}" };
export async function resolve(spec, ctx, next) {
  if (STUB[spec]) return { url: "data:text/javascript," + encodeURIComponent(STUB[spec]), shortCircuit: true };
  return next(spec, ctx);
}`));

let anvil, ANVIL;
const origFetch = globalThis.fetch;
const outside = new Set();
let kyberRetries = 0;
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const bal = async (t, a) => BigInt(await raw("eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let ad, checkSliceReceipt, T, newCondition, tw;
before(async () => {
  if (skip) return;
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
  ANVIL = `http://127.0.0.1:${port}`;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", P.rpc, "--chain-id", String(P.id), "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await raw("eth_blockNumber"); break; } catch { if (i > 160) throw new Error("anvil did not start"); await sleep(250); } }
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if ((init.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"')) return origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (url.startsWith("https://aggregator-api.kyberswap.com/")) {
      outside.add("kyberswap");
      // KyberSwap's public API refuses bursts from one IP (403 / 429 on route/build): the harness waits and asks again,
      // the way a person retrying a minute later would. The product code is unchanged.
      for (let i = 0; ; i++) {
        const r = await origFetch(input, init);
        if ((r.status !== 403 && r.status !== 429) || i >= 3) return r;
        kyberRetries++;
        await sleep(1_000 * (i + 1)); // within the adapter's own 10 s timeout
      }
    }
    if (url.startsWith("http://127.0.0.1")) return origFetch(input, init);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  };
  ad = (await import("../lib/client/bundle/evmAdapter.ts")).evmAdapter(CHAIN);
  ({ checkSliceReceipt } = await import("../lib/server/live/sliceReceipt.ts"));
  T = await import("../lib/live/twap.ts");
  ({ newCondition } = await import("../lib/live/conditionTypes.ts"));
  const secret = generatePrivateKey();
  tw = { address: privateKeyToAccount(secret).address, secret };
  await raw("anvil_setBalance", [tw.address, numberToHex(10n ** 18n)]); // the funded trading wallet (1 native coin)
});
after(() => { globalThis.fetch = origFetch; anvil?.kill(); });

test(`fork ${CHAIN}: a 3-slice buy TWAP then a 2-slice sell, each slice recorded only from its success receipt`, { skip, timeout: 600_000 }, async () => {
  const token = getAddress(P.token);
  let lastHash = "";
  for (const [side, rounds] of [["buy", 3], ["sell", 2]]) {
    const o = newCondition({ maker: tw.address, chain: CHAIN, token, symbol: "TKN", side, kind: "dca", amount: "0", slippageBps: 300, dca: { everyMs: 60_000, rounds, twap: true } }, Date.now(), 1);
    const held = side === "sell" ? await bal(token, tw.address) : 0n;
    for (let i = 0; i < rounds; i++) {
      // real slices are minutes apart; spaced here too, so KyberSwap's public API (rate-limited per IP) answers every one
      await sleep(Number(process.env.SLICE_GAP_MS ?? 15_000));
      const amount = side === "buy" ? P.buy : held / BigInt(rounds);
      const [leg] = await ad.trade({ token, side, feeBps: 30, slipBps: 300, legs: [{ wallet: tw, amount }] });
      assert.equal(leg.phase, "done", `${side} slice ${i + 1}: ${leg.note ?? leg.phase}`);
      await ad.settled?.([tw.address]);
      const chk = await checkSliceReceipt(CHAIN, leg.hash, tw.address, token, side);
      assert.equal(chk.ok, true, `receipt check: ${chk.error ?? ""}`);
      assert.deepEqual(T.applyFill(o, { hash: leg.hash, tokens: chk.tokens, priceUsd: 1 }), { ok: true });
      lastHash = leg.hash;
    }
    assert.equal(o.status, "done");
    console.log(`# ${CHAIN} ${side} TWAP: ${rounds}/${rounds} slices landed, ${o.dca.fills.reduce((s, f) => s + Number(f.tokens), 0)} tokens recorded from receipts`);
  }
  // another wallet's slice never counts for this order (checked on a slice that already landed: no extra trade)
  const other = privateKeyToAccount(generatePrivateKey()).address;
  assert.ok(lastHash);
  assert.equal((await checkSliceReceipt(CHAIN, lastHash, other, token, "sell")).ok, false);
  console.log(`# outside calls: ${[...outside].join(", ") || "none"}; KyberSwap rate-limit retries: ${kyberRetries}`);
});
