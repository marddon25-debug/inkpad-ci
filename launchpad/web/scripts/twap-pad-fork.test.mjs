// INSTANT TWAP ON UNIPAD'S OWN PAD TOKENS, ON A MAINNET FORK (opt-in: PAD_FORK=robinhood | monad-mainnet; anvil + network).
// The pad trade path the token page signs with the CONNECTED wallet (lib/client/exec.ts tradeClient), driven here by the
// in-tab trading wallet's key through lib/client/localWriteGuard.ts: a 3-slice buy then a 2-slice sell of a UniPad pad
// token, each slice a real tradeClient call (fresh reads, its own minOut, the app fee), each recorded only after the
// server's receipt check (lib/server/live/sliceReceipt.ts) read its success on the fork. Every JSON-RPC POST goes to the
// local fork; site API calls are answered locally; nothing leaves this machine but the fork's upstream reads.
//   PAD_FORK=robinhood node --experimental-strip-types --test --test-force-exit scripts/twap-pad-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { register } from "node:module";
import { spawn } from "node:child_process";
import net from "node:net";
import { erc20Abi, encodeFunctionData, getAddress, numberToHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const CHAIN = process.env.PAD_FORK || "";
const PRESETS = {
  robinhood: { rpc: "https://rpc.mainnet.chain.robinhood.com", id: 4663, token: process.env.PAD_FORK_TOKEN || "0x1a9dF4a21328B6feb9B39eD20D31AA66083c47CF", buy: "0.0002", sym: "ETH" },
  "monad-mainnet": { rpc: "https://rpc.monad.xyz", id: 143, token: process.env.PAD_FORK_TOKEN || "0xe56770bC370c713616d9771035EA59737D4d0290", buy: "0.5", sym: "MON" },
};
const P = PRESETS[CHAIN];
const skip = P ? false : "set PAD_FORK=robinhood | monad-mainnet (forks that chain with anvil)";
let port = 0;
if (P) port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
const ANVIL = `http://127.0.0.1:${port}`;
register("data:text/javascript," + encodeURIComponent(`
const WAGMI = "import { createConfig, http } from '@wagmi/core'; const c = { id: ${P?.id ?? 1}, name: 'fork', nativeCurrency: { name: 'X', symbol: '${P?.sym ?? "ETH"}', decimals: 18 }, rpcUrls: { default: { http: ['${ANVIL}'] } }, contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } } }; export const wagmiConfig = createConfig({ chains: [c], transports: { ${P?.id ?? 1}: http('${ANVIL}') } });";
const CORE = "/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/wagmi/node_modules/@wagmi/core/dist/esm/exports/index.js";
export async function resolve(spec, ctx, next) {
  if (spec === "@/lib/wagmi") return { url: "data:text/javascript," + encodeURIComponent(WAGMI), shortCircuit: true };
  if (spec === "@wagmi/core") return next(CORE, ctx);
  if (spec === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return next(spec, ctx);
}`));
register(new URL("./ts-esm-hook.mjs", import.meta.url));

let anvil;
const origFetch = globalThis.fetch;
async function raw(method, params = []) {
  const r = await origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
const bal = async (t, a) => BigInt(await raw("eth_call", [{ to: t, data: encodeFunctionData({ abi: erc20Abi, functionName: "balanceOf", args: [a] }) }, "latest"]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let tradeClient, localWriteGuard, checkSliceReceipt, T, newCondition, tw;
before(async () => {
  if (skip) return;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", P.rpc, "--chain-id", String(P.id), "--port", String(port), "--silent", "--no-rate-limit"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await raw("eth_blockNumber"); break; } catch { if (i > 200) throw new Error("anvil did not start"); await sleep(250); } }
  globalThis.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url ?? String(input);
    const body = typeof init.body === "string" ? init.body : "";
    if ((init.method ?? "GET").toUpperCase() === "POST" && body.includes('"jsonrpc"')) return origFetch(ANVIL, { method: "POST", headers: { "content-type": "application/json" }, body });
    if (url.startsWith("http://127.0.0.1")) return origFetch(input, init);
    return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }); // site / API calls: answered locally
  };
  ({ tradeClient } = await import("../lib/client/exec.ts"));
  ({ localWriteGuard } = await import("../lib/client/localWriteGuard.ts"));
  ({ checkSliceReceipt } = await import("../lib/server/live/sliceReceipt.ts"));
  T = await import("../lib/live/twap.ts");
  ({ newCondition } = await import("../lib/live/conditionTypes.ts"));
  const secret = generatePrivateKey();
  tw = { address: privateKeyToAccount(secret).address, secret };
  await raw("anvil_setBalance", [tw.address, numberToHex(10n ** 19n)]); // the funded trading wallet (10 native)
});
after(() => { globalThis.fetch = origFetch; anvil?.kill(); });

test(`fork ${CHAIN}: a 3-slice buy then a 2-slice sell of a UniPad pad token, signed by the in-tab key through tradeClient`, { skip, timeout: 600_000 }, async () => {
  const token = getAddress(P.token);
  const guard = () => localWriteGuard(P.id, tw.secret);
  for (const [side, rounds] of [["buy", 3], ["sell", 2]]) {
    const o = newCondition({ maker: tw.address, chain: CHAIN, token, symbol: "PAD", side, kind: "dca", amount: "0", slippageBps: 500, dca: { everyMs: 60_000, rounds, twap: true } }, Date.now(), 1);
    const held = side === "sell" ? await bal(token, tw.address) : 0n;
    for (let i = 0; i < rounds; i++) {
      // a whole-token amount string for the sell (tradeClient takes decimal strings, like the page's input)
      const amount = side === "buy" ? P.buy : (Number(held / BigInt(rounds)) / 1e18).toFixed(6);
      const r = await tradeClient(CHAIN, token, side, amount, { slippageBps: 500, guard: guard() });
      assert.ok(r.txHash, `${side} slice ${i + 1}: no hash`);
      const chk = await checkSliceReceipt(CHAIN, r.txHash, tw.address, token, side);
      assert.equal(chk.ok, true, `receipt check: ${chk.error ?? ""}`);
      assert.deepEqual(T.applyFill(o, { hash: r.txHash, tokens: chk.tokens, priceUsd: 1 }), { ok: true });
    }
    assert.equal(o.status, "done");
    console.log(`# ${CHAIN} ${side} TWAP via the pad path: ${rounds}/${rounds} slices landed, ${o.dca.fills.reduce((s, f) => s + Number(f.tokens), 0)} tokens recorded from receipts`);
  }
  // the connected-wallet path is untouched: with no guard, tradeClient still asks for a connected wallet
  await assert.rejects(tradeClient(CHAIN, token, "buy", P.buy, { slippageBps: 500 }), /Connect a wallet first|wallet/i);
});
