// Rehearses the /owner mirrors deploy (web/lib/mirrorsDeploy.ts, the SAME engine the panel runs) on
// anvil forks of Arc, Base, Robinhood Chain and BNB Chain mainnet, sending as 0xa627…4444 (impersonated),
// then checks the result from the chains: every predicted address holds the planned contract, lanes
// quote on the real CCIP routers, Arc transactions stay under Arc's 2^24 gas cap, and a MINT + redeem
// runs through the real Arc router for one Robinhood and one BNB mirror. A second pass must send nothing.
//   node script/mirror-owner-rehearsal.mjs
import { spawn } from "node:child_process";
import { createRequire, register } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "../../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createTestClient, createWalletClient, http, encodeAbiParameters, formatEther, parseAbi } = req("viem");
register(pathToFileURL(path.join(web, "scripts/ts-esm-hook.mjs")).href);
const E = await import(pathToFileURL(path.join(web, "lib/mirrorsDeploy.ts")).href);
const M = await import(pathToFileURL(path.join(web, "lib/mirrors.ts")).href);

const FORKS = [
  { id: 5042, port: 18545, up: process.env.ARC_UPSTREAM || "https://rpc.mainnet.arc.io", extra: ["--fork-retry-backoff", "2000", "--retries", "10", "--compute-units-per-second", "50"] },
  { id: 8453, port: 18546, up: process.env.BASE_UPSTREAM || "https://base.gateway.tenderly.co", extra: [] },
  { id: 4663, port: 18547, up: process.env.RH_UPSTREAM || "https://rpc.mainnet.chain.robinhood.com", extra: [] },
  { id: 56, port: 18548, up: process.env.BSC_UPSTREAM || "https://bsc-dataseed.bnbchain.org", extra: [] },
];
const chainsUsed = new Set([5042, 8453, ...E.ACTIVE.map((s) => E.CHAIN[s].id)]);
FORKS.splice(0, FORKS.length, ...FORKS.filter((f) => chainsUsed.has(f.id)));
const procs = FORKS.map((f) => spawn("anvil", ["--fork-url", f.up, "--port", String(f.port), "--chain-id", String(f.id), "--silent", ...f.extra], { stdio: "ignore" }));
process.on("exit", () => procs.forEach((p) => p.kill()));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const rpc = (id) => `http://127.0.0.1:${FORKS.find((f) => f.id === id).port}`;
const chain = (id) => ({ id, name: String(id), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [rpc(id)] } } });
const pubs = new Map();
const read = (id) => pubs.get(id) ?? pubs.set(id, createPublicClient({ chain: chain(id), transport: http(rpc(id), { retryCount: 8, retryDelay: 1000 }) })).get(id);
for (const f of FORKS) for (let i = 0; ; i++) { if (await read(f.id).getChainId().then(() => true).catch(() => false)) break; if (i > 120) throw new Error(`fork ${f.id} not up`); await new Promise((r) => setTimeout(r, 1000)); }
for (const f of FORKS) {
  const t = createTestClient({ mode: "anvil", transport: http(rpc(f.id)) });
  await t.impersonateAccount({ address: E.OWNER });
  await t.setBalance({ address: E.OWNER, value: 10n ** 21n });
}
log("forks up; 4444 impersonated on all four");

// prices: the same KyberSwap read /api/mirror/prices makes, per raw token
async function prices() {
  const out = {};
  for (const a of E.plannedAssets()) {
    const ev = M.MIRROR_EVM_SOURCES[a.source];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`https://aggregator-api.kyberswap.com/${ev.kyber}/api/v1/routes?tokenIn=${a.underlying}&tokenOut=${ev.dollar}&amountIn=${10n ** BigInt(a.decimals)}`, { headers: { "x-client-id": "unipad" } }).catch(() => null);
      if (r?.status === 429) { await new Promise((x) => setTimeout(x, 2500)); continue; }
      const o = r?.ok ? (await r.json().catch(() => null))?.data?.routeSummary?.amountOut : null;
      if (o) out[a.symbol] = Number(o) / 10 ** ev.dollarDecimals;
      break;
    }
  }
  return out;
}
const P = await prices();
log("priced", Object.keys(P).length, "of", E.plannedAssets().length);

const plan = E.mirrorsPlan();
const steps = E.mirrorsSteps(plan);
const ctx = { read, prices: P };
const gas = {};
let maxArcGas = 0n, sent = 0;
async function runAll(pass) {
  let n = 0;
  for (const s of steps) {
    for (let round = 0; round < 4; round++) {
      const st = await s.status(ctx);
      if (st.done) { if (round === 0) log(`[${pass}] ${s.id}: done (${st.note})`); break; }
      const batches = await s.build(ctx);
      if (!batches.length) { log(`[${pass}] ${s.id}: nothing to send yet (${st.note})`); break; }
      const w = createWalletClient({ account: E.OWNER, chain: chain(s.chainId), transport: http(rpc(s.chainId)) });
      for (const b of batches) for (const c of b) {
        const h = await w.sendTransaction({ to: c.to, data: c.data, value: c.value ?? 0n });
        const rc = await read(s.chainId).waitForTransactionReceipt({ hash: h });
        if (rc.status !== "success") throw new Error(`${s.id} reverted ${h}`);
        gas[s.chainId] = (gas[s.chainId] ?? 0n) + rc.gasUsed * rc.effectiveGasPrice;
        if (s.chainId === 5042 && rc.gasUsed > maxArcGas) maxArcGas = rc.gasUsed;
        n++; sent++;
      }
      log(`[${pass}] ${s.id}: sent ${batches.flat().length} (${(await s.status(ctx)).note})`);
    }
  }
  return n;
}
await runAll(1);
const second = await runAll(2);

// ---------------------------------------------------------------- checks
let ok = 0, fail = 0;
const check = (c, what) => { if (c) ok++; else { fail++; console.log("FAIL", what); } };
for (const s of steps) check((await s.status(ctx)).done, `step ${s.id} done`);
check(second === 0, "second pass sends nothing");
check(maxArcGas < 16_777_216n, `largest Arc tx ${maxArcGas} gas < 2^24`);
const tokAbi = parseAbi(["function symbol() view returns (string)", "function decimals() view returns (uint8)", "function underlying() view returns (bytes32)", "function balanceOf(address) view returns (uint256)", "function totalSupply() view returns (uint256)"]);
for (const a of plan.assets) {
  const [sym, dec, und] = await Promise.all(["symbol", "decimals", "underlying"].map((f) => read(5042).readContract({ address: a.token, abi: tokAbi, functionName: f })));
  check(sym === a.mirrorSymbol && Number(dec) === a.decimals && und.toLowerCase() === "0x" + a.underlying.slice(2).toLowerCase().padStart(64, "0"), `${a.mirrorSymbol} at its predicted address mirrors ${a.underlying} (${a.source})`);
}
const vaultAbi = parseAbi(["function quoteDeposit(address,uint256,address) view returns (uint256)", "function releaseLimitAvailable(address) view returns (uint256)"]);
const hubAbi = parseAbi(["function quoteRedeemTo(address,uint256,address) view returns (uint256)", "function mintLimitAvailable(address) view returns (uint256)", "function redeem(address,uint256,address) payable returns (bytes32)", "function router() view returns (address)",
  "function ccipReceive((bytes32 messageId,uint64 sourceChainSelector,bytes sender,bytes data,(address token,uint256 amount)[] destTokenAmounts) m)"]);
const oracleAbi = parseAbi(["function priceOf(address) view returns (uint256,uint256,bool)"]);
for (const src of E.ACTIVE) {
  const a = plan.assets.find((x) => x.source === src);
  const one = 10n ** BigInt(a.decimals);
  const dep = await read(E.CHAIN[src].id).readContract({ address: plan.vault[src].address, abi: vaultAbi, functionName: "quoteDeposit", args: [a.underlying, one, plan.desk.address] });
  const rel = await read(5042).readContract({ address: plan.hub[src].address, abi: hubAbi, functionName: "quoteRedeemTo", args: [a.token, one, plan.desk.address] });
  check(dep > 0n && rel > 0n, `${src}: lanes quote on the real routers (deposit ${formatEther(dep)}, release ${formatEther(rel)})`);
  check((await read(E.CHAIN[src].id).readContract({ address: plan.vault[src].address, abi: vaultAbi, functionName: "releaseLimitAvailable", args: [a.underlying] })) > 0n, `${src}: release limit set`);
  const [, , fresh] = await read(5042).readContract({ address: plan.oracle.address, abi: oracleAbi, functionName: "priceOf", args: [a.token] });
  check(fresh, `${a.mirrorSymbol}: on-chain price fresh`);
  // a relayed MINT and a redeem through the real Arc router
  const t = createTestClient({ mode: "anvil", transport: http(rpc(5042)) });
  const router = await read(5042).readContract({ address: plan.hub[src].address, abi: hubAbi, functionName: "router" });
  const who = src === "bsc" ? "0x000000000000000000000000000000000000bEEF" : "0x000000000000000000000000000000000000dEaD";
  for (const x of [router, who]) { await t.impersonateAccount({ address: x }); await t.setBalance({ address: x, value: 10n ** 20n }); }
  const msg = { messageId: "0x" + (src === "bsc" ? "33" : "22").repeat(32), sourceChainSelector: E.CHAIN.base.selector, sender: "0x" + plan.relay[src].address.slice(2).toLowerCase().padStart(64, "0"),
    data: encodeAbiParameters([{ type: "uint8" }, { type: "bytes32" }, { type: "address" }, { type: "uint256" }, { type: "uint64" }], [1, "0x" + a.underlying.slice(2).toLowerCase().padStart(64, "0"), who, one, 1n]), destTokenAmounts: [] };
  const w = (acc) => createWalletClient({ account: acc, chain: chain(5042), transport: http(rpc(5042)) });
  let h = await w(router).writeContract({ address: plan.hub[src].address, abi: hubAbi, functionName: "ccipReceive", args: [msg] });
  check((await read(5042).waitForTransactionReceipt({ hash: h })).status === "success" && (await read(5042).readContract({ address: a.token, abi: tokAbi, functionName: "balanceOf", args: [who] })) === one, `${src}: a relayed MINT mints ${a.mirrorSymbol} on Arc`);
  const fee = await read(5042).readContract({ address: plan.hub[src].address, abi: hubAbi, functionName: "quoteRedeemTo", args: [a.token, one, who] });
  h = await w(who).writeContract({ address: plan.hub[src].address, abi: hubAbi, functionName: "redeem", args: [a.token, one, who], value: fee });
  check((await read(5042).waitForTransactionReceipt({ hash: h })).status === "success" && (await read(5042).readContract({ address: a.token, abi: tokAbi, functionName: "balanceOf", args: [who] })) === 0n, `${src}: redeem sends RELEASE through the real Arc router`);
}
log(`sent ${sent} txs; gas ${Object.entries(gas).map(([id, w]) => `${id}: ${formatEther(w)}`).join(" · ")}; largest Arc tx ${maxArcGas}`);
log(`${plan.assets.length} mirrors · ${ok} checks passed, ${fail} failed`);
procs.forEach((p) => p.kill());
process.exit(fail ? 1 : 0);
