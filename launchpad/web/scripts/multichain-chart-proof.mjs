// PROOF on the testnet runs: one chart for a multi-chain token. Reads the Arc Testnet home pool's every swap (the trade
// store's own decoding: lib/server/tradeDecode.ts semantics), every fill of the token's remote markets (the Robinhood
// Testnet v4 hook, the keeper-driven Starknet Sepolia market, the Starknet session's own parity market), merges them
// with lib/multichain/fillMerge.ts, and asserts:
//  - the merged series IS the Arc series with each replay swapped for its fill: same length, same prices and amounts
//    in the same order (0 doubles, nothing dropped);
//  - every replayed fill is shown exactly once, tagged with its chain and real taker (never the keeper);
//  - times never decrease, and 1-minute candles have the same open/close continuity as Arc's (0 new gaps or wicks).
//   node --experimental-strip-types scripts/multichain-chart-proof.mjs   (writes crosschain/multichain-chart-proof.json)
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseAbi, decodeEventLog, encodeAbiParameters, keccak256, toEventSelector, getAddress } from "viem";
import { hash as snHash } from "starknet";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { mergeRemoteFills, fillHomeAmounts } = await import("../lib/multichain/fillMerge.ts");
const here = path.dirname(fileURLToPath(import.meta.url));
const crosschain = path.resolve(here, "../../contracts/crosschain");
const v3 = JSON.parse(readFileSync(path.join(crosschain, "oracle-hook-testnet-v3.json"), "utf8"));
const snMine = JSON.parse(readFileSync(path.join(crosschain, "oracle-ext-sepolia-v3.json"), "utf8"));
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);

const PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const A = v3.arc;
const tokenIs0 = A.token.toLowerCase() < A.quote.toLowerCase();
const key = tokenIs0 ? [A.token, A.quote] : [A.quote, A.token];
const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key[0], key[1], 0, 60, A.feeHook]));
// Arc replays come from the keeper key; the Starknet session's parity market replays its own fills from the deployer
const KEEPERS = new Set(["0x6396875cdfB0377B1f95eE3263cA68d41959a6cD", "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72"].map((x) => x.toLowerCase()));

// ── Arc: every Swap of the pool, decoded as the trade store does (v4: trader = tx.from; price = the post-swap sqrtPrice) ──
const arc = createPublicClient({ transport: http("https://rpc.testnet.arc.io", { retryCount: 5, retryDelay: 800, batch: { batchSize: 50 } }) });
const EV_SWAP = parseAbi(["event Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)"])[0];
const EV_INIT = parseAbi(["event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)"])[0];
const head = await arc.getBlockNumber();
const SPAN = 10_000n;
let start = null;
for (let to = head; to > 0n && start == null; to -= SPAN * 8n) {
  const rs = await Promise.all([...Array(8).keys()].map((k) => { const t = to - BigInt(k) * SPAN; return arc.request({ method: "eth_getLogs", params: [{ address: PM, topics: [toEventSelector(EV_INIT), poolId], fromBlock: `0x${(t - SPAN + 1n).toString(16)}`, toBlock: `0x${t.toString(16)}` }] }); }));
  for (const r of rs) if (r.length) start = BigInt(r[0].blockNumber);
}
assert.ok(start, "the Arc pool's Initialize");
const swaps = [];
for (let f = start; f <= head; f += SPAN * 8n) {
  const rs = await Promise.all([...Array(8).keys()].map((k) => { const a = f + BigInt(k) * SPAN; if (a > head) return []; const b = a + SPAN - 1n > head ? head : a + SPAN - 1n; return arc.request({ method: "eth_getLogs", params: [{ address: PM, topics: [toEventSelector(EV_SWAP), poolId], fromBlock: `0x${a.toString(16)}`, toBlock: `0x${b.toString(16)}` }] }); }));
  for (const r of rs) swaps.push(...r);
}
swaps.sort((a, b) => Number(BigInt(a.blockNumber) - BigInt(b.blockNumber)) || Number(BigInt(a.logIndex) - BigInt(b.logIndex)));
// (block times + senders cached on disk: Arc Testnet's public RPC rate-limits; 6 reads at a time)
const cacheFile = path.join(tmpdir(), "multichain-chart-proof-cache.json");
const cache = (() => { try { return JSON.parse(readFileSync(cacheFile, "utf8")); } catch { return { blocks: {}, froms: {} }; } })();
const limit = async (xs, fn, n = 6) => { const q = [...xs]; await Promise.all([...Array(n)].map(async () => { while (q.length) { const x = q.shift(); for (let i = 0; ; i++) { try { await fn(x); break; } catch (e) { if (i > 8) throw e; await new Promise((r) => setTimeout(r, 1000 * (i + 1))); } } } })); };
await limit([...new Set(swaps.map((l) => l.blockNumber))].filter((b) => !(b in cache.blocks)), async (b) => { cache.blocks[b] = Number((await arc.getBlock({ blockNumber: BigInt(b) })).timestamp); });
await limit([...new Set(swaps.map((l) => l.transactionHash))].filter((h) => !(h in cache.froms)), async (h) => { cache.froms[h] = getAddress((await arc.getTransaction({ hash: h })).from); });
writeFileSync(cacheFile, JSON.stringify(cache));
const blocks = new Map(Object.entries(cache.blocks)), froms = new Map(Object.entries(cache.froms));
const price = (sp) => { const s = Number(sp) / 2 ** 96; const p = s * s; return (tokenIs0 ? p : 1 / p) * 1e12; }; // quote per token (6 vs 18 dp)
const arcTrades = swaps.map((l) => {
  const a = decodeEventLog({ abi: [EV_SWAP], data: l.data, topics: l.topics }).args;
  const td = tokenIs0 ? a.amount0 : a.amount1, qd = tokenIs0 ? a.amount1 : a.amount0;
  const buy = td > 0n;
  return { time: blocks.get(l.blockNumber), side: buy ? "buy" : "sell", priceBase: price(a.sqrtPriceX96), baseAmount: Number(qd < 0n ? -qd : qd) / 1e6, tokenAmount: Number(td < 0n ? -td : td) / 1e18, trader: froms.get(l.transactionHash), txHash: l.transactionHash, venue: "pool" };
});
log(`Arc: ${arcTrades.length} swaps from block ${start}`);

// ── Robinhood Testnet hook fills ──
const fills = [];
const rh = createPublicClient({ transport: http("https://rpc.testnet.chain.robinhood.com", { retryCount: 5, retryDelay: 800 }) });
const EV_FILL = parseAbi(["event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 homeFee, uint64 mirrored, bool homeZeroForOne, int256 homeAmountSpecified, uint256 homeAmountOther)"])[0];
{
  const hook = v3.rh.hook;
  const mirrored = Number((await rh.readContract({ address: hook, abi: parseAbi(["function home() view returns (uint160, int24, uint128, uint64, uint64, uint64)"]), functionName: "home" }))[3]);
  const rhHead = await rh.getBlockNumber();
  for (let f = BigInt(v3.rh.fromBlock); f <= rhHead; f += 50_000n) {
    const to = f + 49_999n > rhHead ? rhHead : f + 49_999n;
    for (const l of await rh.getLogs({ address: hook, event: EV_FILL, fromBlock: f, toBlock: to })) {
      const t = Number((await rh.getBlock({ blockNumber: l.blockNumber })).timestamp); // (a few dozen fills)
      fills.push({ chainId: 46630, pool: hook, id: Number(l.args.id), tx: l.transactionHash, taker: l.args.taker, time: t, isBuy: l.args.isBuy, replayed: Number(l.args.id) <= mirrored, ...fillHomeAmounts(l.args) });
    }
  }
  log(`Robinhood: ${fills.length} fills (mirrored ${mirrored})`);
}

// ── Starknet Sepolia market fills (keys: selector, id, taker; 13 data felts) ──
const SN = "https://starknet-sepolia-rpc.publicnode.com";
const snRpc = async (method, params) => { const j = await (await fetch(SN, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const SEL = snHash.getSelectorFromName("Fill");
for (const [hook, from] of [[snMine.keeperHook.ext, snMine.keeperHook.deployBlock], [snMine.ext, 17_300_000]]) {
  const mirrored = Number(BigInt((await snRpc("starknet_call", { request: { contract_address: hook, entry_point_selector: snHash.getSelectorFromName("home"), calldata: [] }, block_id: "latest" }))[4]));
  let token, n = 0;
  const ts = new Map();
  do {
    const r = await snRpc("starknet_getEvents", { filter: { address: hook, from_block: { block_number: from }, to_block: "latest", keys: [[SEL]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } });
    for (const e of r.events) {
      const d = e.data.map(BigInt);
      const w = (i) => d[i] + (d[i + 1] << 128n);
      if (!ts.has(e.block_number)) ts.set(e.block_number, Number((await snRpc("starknet_getBlockWithTxHashes", { block_id: { block_number: e.block_number } })).timestamp));
      const id = Number(BigInt(e.keys[1]));
      const spec = d[9] > P / 2n ? d[9] - P : d[9];
      fills.push({ chainId: 23448591, pool: hook, id, tx: e.transaction_hash, taker: e.keys[2], time: ts.get(e.block_number), isBuy: d[0] === 1n, replayed: id <= mirrored, ...fillHomeAmounts({ isBuy: d[0] === 1n, homeAmountSpecified: spec, homeAmountOther: w(10), homeFee: w(5) }) });
      n++;
    }
    token = r.continuation_token;
  } while (token);
  log(`Starknet ${hook.slice(0, 10)}…: ${n} fills (mirrored ${mirrored})`);
}

// ── merge + assertions ──
const m = mergeRemoteFills(arcTrades, fills, { keepers: KEEPERS, tokenDecimals: 18, quoteDecimals: 6 });
const replayed = fills.filter((f) => f.replayed);
const out = { arcSwaps: arcTrades.length, fills: fills.length, replayedFills: replayed.length, byChain: {}, matched: m.matched, pending: m.pending, keeperTradesNotReplays: m.unmatchedReplays };
for (const f of fills) out.byChain[f.chainId] = (out.byChain[f.chainId] ?? 0) + 1;
log("merge:", JSON.stringify(out));
// 1. every replayed fill shows exactly once, with its chain + taker
assert.equal(m.matched, replayed.length, "every replayed fill matched to its replay");
const shown = m.trades.filter((t) => t.fromChain);
assert.equal(new Set(shown.map((t) => `${t.fromChain}:${t.txHash}`)).size, shown.length, "no fill shown twice");
for (const t of shown) assert.ok(!KEEPERS.has(String(t.trader).toLowerCase()), "a fill shows its taker, never the keeper");
// 2. the merged series is Arc's with replays swapped: same length, same prices + amounts in the same order
assert.equal(m.trades.length, arcTrades.length + m.pending, "no doubles, nothing dropped");
const merged = m.trades.filter((t) => !t.pending);
merged.forEach((t, i) => {
  assert.equal(t.priceBase, arcTrades[i].priceBase, `price #${i}`);
  assert.equal(t.tokenAmount, arcTrades[i].tokenAmount, `token amount #${i}`);
  assert.equal(t.baseAmount, arcTrades[i].baseAmount, `quote amount #${i}`);
  assert.equal(t.side, arcTrades[i].side, `side #${i}`);
  if (t.fromChain) assert.equal(t.homeTx, arcTrades[i].txHash, "the fill sits where its replay was");
});
// 3. times never decrease; candles keep Arc's continuity (each trade's price is the previous close for the next)
for (let i = 1; i < m.trades.length; i++) assert.ok(m.trades[i].time >= m.trades[i - 1].time, "times never decrease");
// each merged 1-minute candle is the OHLC of a CONSECUTIVE run of Arc's own trades (so its open-vs-previous-close jump
// is a move Arc made between two consecutive trades, and its wicks are Arc's): no gap or wick Arc didn't have
const runs = [];
merged.forEach((t, k) => { const b = Math.floor(t.time / 60) * 60; const l = runs[runs.length - 1]; if (l && l.t === b) l.j = k; else runs.push({ t: b, i: k, j: k }); });
let maxJump = 0;
for (const [n, r] of runs.entries()) {
  const ps = arcTrades.slice(r.i, r.j + 1).map((x) => x.priceBase);
  const c = { o: merged[r.i].priceBase, c: merged[r.j].priceBase, h: Math.max(...merged.slice(r.i, r.j + 1).map((x) => x.priceBase)), l: Math.min(...merged.slice(r.i, r.j + 1).map((x) => x.priceBase)) };
  assert.deepEqual(c, { o: ps[0], c: ps[ps.length - 1], h: Math.max(...ps), l: Math.min(...ps) }, `candle ${n}`);
  if (n) maxJump = Math.max(maxJump, Math.abs(Math.log(c.o / merged[runs[n - 1].j].priceBase)));
}
const arcMaxStep = Math.max(...arcTrades.slice(1).map((t, k) => Math.abs(Math.log(t.priceBase / arcTrades[k].priceBase))));
out.candles = { merged: runs.length, eachIsAContiguousArcRun: true, maxOpenVsPrevClose: maxJump, arcMaxConsecutiveStep: arcMaxStep };
assert.ok(maxJump <= arcMaxStep + 1e-15, "no gap larger than one Arc trade's own move");
out.timeShiftS = { max: Math.max(...merged.map((t, i) => arcTrades[i].time - t.time)), clamped: merged.filter((t, i) => t.fromChain && fills.find((f) => f.tx === t.txHash)?.time !== t.time).length };
out.at = new Date().toISOString();
writeFileSync(path.join(crosschain, "multichain-chart-proof.json"), JSON.stringify(out, null, 2));
log("MULTICHAIN CHART PROOF PASSED", JSON.stringify(out));
