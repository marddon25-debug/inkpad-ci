import "server-only";
// A multi-chain token's remote fills (its v4 hook on another EVM chain, its Starknet market), read from their Fill
// events and kept per market in memory (incremental: from the last block read), so the trades route and the market
// stats can show each one ONCE in place of the keeper's home replay of it (lib/multichain/fillMerge.ts). Every viewer
// gets the same merge: it runs here, not in the browser. A market that can't be read leaves its replays as normal
// trades (never a double, never a gap).
import { createPublicClient, http, parseAbi, type Address, type PublicClient } from "viem";
import { hash } from "starknet";
import { CHAINS } from "../chains";
import { ORACLE_POOLS, homePoolOf, type OraclePoolEntry } from "../multichain/oraclePools";
import { STARKNET_DOMAIN, STARKNET_SEPOLIA_DOMAIN } from "../multichain/core";
import { fillHomeAmounts, mergeRemoteFills, type RemoteFill, type TapeTrade } from "../multichain/fillMerge";
import { starknetNodes } from "./starknet/rpc";

const EV_FILL = parseAbi(["event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 homeFee, uint64 mirrored, bool homeZeroForOne, int256 homeAmountSpecified, uint256 homeAmountOther)"])[0];
const HOOK_HOME = parseAbi(["function home() view returns (uint160, int24, uint128, uint64, uint64, uint64)"]);
const SN_SEPOLIA = ["https://starknet-sepolia-rpc.publicnode.com"];
const REMOTE_RPC: Record<number, string> = { 46630: "https://rpc.testnet.chain.robinhood.com", 4663: "https://rpc.mainnet.chain.robinhood.com" };
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const SEL_FILL = hash.getSelectorFromName("Fill");
const SEL_HOME = hash.getSelectorFromName("home");
const FRESH_MS = 1_000; // a market is re-read at most this often (other viewers see a fill within ~1-2 s)
const WAIT_MS = 1_500; // the route waits this long for a re-read, then answers with what it has
const FIRST_WAIT_MS = 8_000;

interface Market { p: OraclePoolEntry; fills: Map<number, RemoteFill>; cursor: number; mirrored: number; at: number; ok?: boolean; busy: Promise<void> | null; times: Map<number, number> }
const G = globalThis as unknown as { __remoteFills?: Map<string, Market>; __remoteClients?: Map<number, PublicClient> };
const markets = (G.__remoteFills ??= new Map());
const clients = (G.__remoteClients ??= new Map());

const isSn = (c: number) => c === STARKNET_DOMAIN || c === STARKNET_SEPOLIA_DOMAIN;
function evm(chainId: number): PublicClient | null {
  const hit = clients.get(chainId);
  if (hit) return hit;
  // (the chain's own public RPC first: a deployment may not serve that chain, and explorer RPCs cap getLogs)
  const url = REMOTE_RPC[chainId] ?? CHAINS.find((c) => c.chainId === chainId)?.rpcUrl;
  if (!url) return null;
  const c = createPublicClient({ transport: http(url, { retryCount: 2, retryDelay: 400, timeout: 8_000 }) }) as PublicClient;
  clients.set(chainId, c);
  return c;
}
async function snRpc<T>(chainId: number, method: string, params: unknown): Promise<T> {
  let last: unknown;
  for (const url of chainId === STARKNET_DOMAIN ? starknetNodes() : SN_SEPOLIA) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(8_000), cache: "no-store" });
      const j = await r.json();
      if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 200));
      return j.result as T;
    } catch (e) { last = e; }
  }
  throw last;
}

async function readEvm(m: Market): Promise<void> {
  const c = evm(m.p.chainId);
  if (!c) return;
  const hook = m.p.pool as Address;
  const head = Number(await c.getBlockNumber());
  m.mirrored = Number((await c.readContract({ address: hook, abi: HOOK_HOME, functionName: "home" }))[3]);
  for (let from = m.cursor; from <= head; from += 50_000) {
    const to = Math.min(head, from + 49_999);
    const logs = await c.getLogs({ address: hook, event: EV_FILL, fromBlock: BigInt(from), toBlock: BigInt(to) });
    // (block times and senders read in parallel: a cold first read must finish inside the route's wait)
    await Promise.all([...new Set(logs.map((l) => Number(l.blockNumber)))].filter((b) => !m.times.has(b)).map(async (b) => m.times.set(b, Number((await c.getBlock({ blockNumber: BigInt(b) })).timestamp))));
    // the trader is the transaction's sender: the event's taker is whoever called the PoolManager (a router)
    const froms = new Map(await Promise.all(logs.map(async (l) => [l.transactionHash!, (await c.getTransaction({ hash: l.transactionHash! }).catch(() => null))?.from] as const)));
    for (const l of logs) {
      const a = l.args as { id: bigint; taker: string; isBuy: boolean; homeFee: bigint; homeAmountSpecified: bigint; homeAmountOther: bigint };
      m.fills.set(Number(a.id), { chainId: m.p.chainId, pool: hook, id: Number(a.id), tx: l.transactionHash!, taker: froms.get(l.transactionHash!) ?? a.taker, time: m.times.get(Number(l.blockNumber))!, isBuy: a.isBuy, replayed: Number(a.id) <= m.mirrored, ...fillHomeAmounts(a) });
    }
    m.cursor = to + 1;
  }
}

async function readStarknet(m: Market): Promise<void> {
  const id = m.p.chainId;
  const head = (await snRpc<{ block_number: number }>(id, "starknet_blockHashAndNumber", [])).block_number;
  // Home: sqrt_price_x96 (2 felts), tick, liquidity, mirrored
  m.mirrored = Number(BigInt((await snRpc<string[]>(id, "starknet_call", { request: { contract_address: m.p.pool, entry_point_selector: SEL_HOME, calldata: [] }, block_id: "latest" }))[4]));
  let token: string | undefined;
  do {
    const r = await snRpc<{ events: { keys: string[]; data: string[]; block_number: number; transaction_hash: string }[]; continuation_token?: string }>(id, "starknet_getEvents", { filter: { address: m.p.pool, from_block: { block_number: m.cursor }, to_block: { block_number: head }, keys: [[SEL_FILL]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } });
    await Promise.all([...new Set(r.events.map((e) => e.block_number))].filter((b) => !m.times.has(b)).map(async (b) => m.times.set(b, (await snRpc<{ timestamp: number }>(id, "starknet_getBlockWithTxHashes", { block_id: { block_number: b } })).timestamp)));
    // the trader is the transaction's account: a path A fill's taker is the router that swapped on Ekubo
    const froms = new Map(await Promise.all(r.events.map(async (e) => [e.transaction_hash, (await snRpc<{ sender_address?: string }>(id, "starknet_getTransactionByHash", { transaction_hash: e.transaction_hash }).catch(() => null))?.sender_address] as const)));
    for (const e of r.events) {
      const d = e.data.map(BigInt);
      const w = (i: number) => d[i] + (d[i + 1] << 128n);
      const fid = Number(BigInt(e.keys[1]));
      const isBuy = d[0] === 1n;
      m.fills.set(fid, { chainId: id, pool: m.p.pool, id: fid, tx: e.transaction_hash, taker: froms.get(e.transaction_hash) ?? e.keys[2], time: m.times.get(e.block_number)!, isBuy, replayed: fid <= m.mirrored, ...fillHomeAmounts({ isBuy, homeAmountSpecified: d[9] > P / 2n ? d[9] - P : d[9], homeAmountOther: w(10), homeFee: w(5) }) });
    }
    token = r.continuation_token;
  } while (token);
  m.cursor = head + 1;
}

// the markets the automatic setup registered (lib/server/multichain/marketRegistry.ts), read at most once a minute
const REG = ((G as { __remoteRegistry?: { at: number; ok?: boolean; list: OraclePoolEntry[]; busy: Promise<void> | null } }).__remoteRegistry ??= { at: 0, list: [], busy: null });
async function refreshRegistry(): Promise<void> {
  if (Date.now() - REG.at < 60_000) return;
  REG.busy ??= import("./multichain/marketRegistry")
    .then((r) => r.listMarkets())
    // (paused ones too: a market paused after trading still has fills whose replays must show as those fills)
    .then((l) => { REG.list = l; REG.ok = true; })
    .catch(() => undefined)
    // (a failed read is retried within seconds, not after the minute)
    .finally(() => { REG.at = REG.ok ? Date.now() : Date.now() - 55_000; REG.busy = null; });
  await REG.busy;
}

function marketsFor(home: number, homeToken: string): Market[] {
  const t = homeToken.toLowerCase();
  // every market with a keeper (Starknet too: a market hidden from the trade card still has fills on the chart)
  // (one market per (chain, pool): listed in ORACLE_POOLS and the registry, its fills must not be counted twice)
  const seen = new Set<string>();
  return [...ORACLE_POOLS, ...REG.list].filter((p) => p.home === home && p.homeToken.toLowerCase() === t && p.keeper && (p.kind === "hook" || p.kind === "starknet")).filter((p) => {
    const k = `${p.chainId}:${p.pool.toLowerCase().replace(/^0x0*/, "0x")}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).map((p) => {
    const k = `${p.chainId}:${p.pool.toLowerCase()}`;
    let m = markets.get(k);
    if (!m) markets.set(k, (m = { p, fills: new Map(), cursor: p.fromBlock, mirrored: 0, at: 0, busy: null, times: new Map() }));
    return m;
  });
}

async function refresh(m: Market): Promise<void> {
  if (Date.now() - m.at < FRESH_MS) return;
  m.busy ??= (isSn(m.p.chainId) ? readStarknet(m) : readEvm(m))
    .then(() => { m.at = Date.now(); m.ok = true; for (const f of m.fills.values()) f.replayed = f.id <= m.mirrored; })
    .catch(() => { m.at = Date.now() - FRESH_MS / 2; /* answer with what was read; retry soon */ })
    .finally(() => { m.busy = null; });
  await m.busy;
}

/** False while one of the token's remote markets has never been read: an answer then may show replays as the keeper's
 *  trades, so it must not be cached. */
export function remoteFillsSettled(homeChainId: number | undefined, token: string): boolean {
  // (read successfully at least once, the registry too: a failed first read, or markets the registry hasn't listed
  // yet, must not be cached)
  if (homeChainId == null) return true;
  const ms = marketsFor(homeChainId, token);
  return !ms.length || (!!REG.ok && ms.every((m) => m.ok));
}

/** The home token's trades with each remote fill in place of its replay (and not-yet-replayed fills added). */
/** A live poll (`since`) passes the home trades from `since - MERGE_LOOKBACK_S`: each fill is matched within them, and
 *  only what is at or after `since` goes back. */
export const MERGE_LOOKBACK_S = 3_600; // = the merge's replay window (a replay up to an hour late still finds its fill)
export async function withRemoteFills<T extends TapeTrade>(homeChainId: number | undefined, token: string, trades: T[], since: number | null = null): Promise<T[]> {
  if (homeChainId == null) return trades;
  await Promise.race([refreshRegistry(), new Promise((r) => setTimeout(r, WAIT_MS))]);
  const ms = marketsFor(homeChainId, token);
  if (!ms.length) return since === null ? trades : trades.filter((t) => t.time >= since);
  // (a market never read yet waits longer: an answer before its first read would show replays as the keeper's trades)
  const wait = ms.some((m) => m.at === 0) ? FIRST_WAIT_MS : WAIT_MS;
  await Promise.race([Promise.all(ms.map(refresh)), new Promise((r) => setTimeout(r, wait))]);
  // (a windowed list: fills from before the window are left out; their replays are before it too)
  const from = since != null ? since - MERGE_LOOKBACK_S : null;
  const fills = ms.flatMap((m) => [...m.fills.values()]).filter((f) => from == null || f.time >= from);
  const cut = (xs: T[]) => (since == null ? xs : xs.filter((t) => t.time >= since || ((t as { homeTime?: number }).homeTime ?? 0) >= since));
  if (!fills.length) return cut(trades);
  const sorted = trades.some((t, i) => i > 0 && t.time < trades[i - 1].time) ? [...trades].sort((a, b) => a.time - b.time) : trades;
  const keepers = new Set(ms.map((m) => String(m.p.keeper).toLowerCase()));
  return cut(mergeRemoteFills(sorted, fills, { keepers, tokenDecimals: 18, quoteDecimals: homePoolOf(homeChainId, token)?.quoteDecimals ?? 6, windowS: MERGE_LOOKBACK_S }).trades);
}
