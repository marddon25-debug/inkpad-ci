import "server-only";
import { decodeEventLog, parseAbiItem, type Address } from "viem";
import { clientsFor } from "./client";
import { arcHistory } from "./arcHistory";
import { kvLoad, kvSave, KV_STORAGE_AVAILABLE } from "./kv";

/**
 * WHEN AND IN WHICH TRANSACTION AN EVM LAUNCH HAPPENED, found from the chain itself - for the
 * chains where the board's Launched sweep cannot run (no Blockscout, a public RPC that refuses a
 * historical getLogs range) and the pad's getLaunch carries no timestamp.
 *
 *   1. binary-search `getCode` for the block the token contract appeared in (~log2(head) calls);
 *   2. read the token's Transfer logs IN THAT ONE BLOCK (a one-block range every RPC serves): the
 *      first one is the mint, and its transaction is the launch transaction;
 *   3. that block's timestamp is the launch time.
 *
 * Immutable, so a found answer is kept for the life of the process. A node that refuses
 * historical state answers null (the age then renders "–"); a failure is retried after a minute.
 */

export interface LaunchBlock {
  block: bigint;
  time: number;
  txHash: string;
  /** The token's transfers inside the launch transaction. */
  transfers: { from: string; to: string }[];
}

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
const found = new Map<string, LaunchBlock>();
const failedAt = new Map<string, number>();
const inflight = new Map<string, Promise<LaunchBlock | null>>();

/** The token's first mint from its Transfer logs, window by window from the chain's floor: for a node that prunes past
 *  state (Elysium's public node: "missing trie node" below the last few thousand blocks) but keeps every log. Bounded
 *  to a young chain's span (MAX_LOG_WINDOWS windows), where it is a handful of getLogs. */
const MAX_LOG_WINDOWS = 40;
async function searchByLogs(chainKey: string, token: Address): Promise<LaunchBlock | null> {
  const c = clientsFor(chainKey);
  const client = c.archiveClient;
  const step = c.logStep > 0n ? c.logStep : 2_000n;
  const head = await client.getBlockNumber();
  if ((head - c.fromBlock) / step > BigInt(MAX_LOG_WINDOWS)) return null;
  for (let from = c.fromBlock; from <= head; from += step + 1n) {
    const to = from + step > head ? head : from + step;
    const logs = await client.getLogs({ address: token, event: TRANSFER, fromBlock: from, toBlock: to });
    const first = logs[0];
    if (!first) continue;
    const blk = await client.getBlock({ blockNumber: first.blockNumber });
    const transfers = logs.filter((l) => l.transactionHash === first.transactionHash).map((l) => ({ from: String(l.args.from), to: String(l.args.to) }));
    return { block: first.blockNumber, time: Number(blk.timestamp), txHash: first.transactionHash, transfers };
  }
  return null;
}

async function search(chainKey: string, token: Address): Promise<LaunchBlock | null> {
  const viaState = await searchByState(chainKey, token).catch(() => null);
  return viaState ?? searchByLogs(chainKey, token);
}

async function searchByState(chainKey: string, token: Address): Promise<LaunchBlock | null> {
  const c = clientsFor(chainKey);
  // Arc: past-block state needs a full-history node (the default one prunes).
  const client = chainKey === "arc-mainnet" ? arcHistory() : c.archiveClient;
  const has = async (b: bigint) => {
    const code = await client.getCode({ address: token, blockNumber: b });
    return !!code && code !== "0x";
  };
  let hi = await client.getBlockNumber();
  if (!(await has(hi))) return null; // not a contract (yet)
  let lo = c.fromBlock;
  // A node that refuses historical state throws here; one that answers "code at the floor" means
  // the floor is not below the deploy - neither gives a trustworthy block.
  if (await has(lo)) return null;
  lo = lo + 1n;
  while (lo < hi) {
    const mid = lo + (hi - lo) / 2n;
    if (await has(mid)) hi = mid;
    else lo = mid + 1n;
  }
  const [logs, blk] = await Promise.all([
    client.getLogs({ address: token, event: TRANSFER, fromBlock: lo, toBlock: lo }),
    client.getBlock({ blockNumber: lo }),
  ]);
  const first = logs[0];
  const txHash = first?.transactionHash ?? "";
  const transfers = logs
    .filter((l) => l.transactionHash === txHash)
    .map((l) => {
      const ev = decodeEventLog({ abi: [TRANSFER], data: l.data, topics: l.topics });
      const a = ev.args as { from: string; to: string };
      return { from: a.from, to: a.to };
    });
  return { block: lo, time: Number(blk.timestamp), txHash, transfers };
}

export async function launchBlockOf(chainKey: string, token: string): Promise<LaunchBlock | null> {
  const key = `${chainKey}:${token.toLowerCase()}`;
  const hit = found.get(key);
  if (hit) return hit;
  // A launch block never changes: once found it is kept in the store, so a restart never searches again.
  const kvKey = `launchblock:${key}`;
  if (KV_STORAGE_AVAILABLE) {
    const saved = await kvLoad<{ block: string; time: number; txHash: string; transfers: { from: string; to: string }[] } | null>(kvKey, null).catch(() => null);
    if (saved?.txHash) {
      const v = { ...saved, block: BigInt(saved.block) };
      found.set(key, v);
      return v;
    }
  }
  if (Date.now() - (failedAt.get(key) ?? 0) < 60_000) return null;
  let p = inflight.get(key);
  if (!p) {
    p = search(chainKey, token as Address)
      .then((v) => {
        if (v && v.txHash) {
          found.set(key, v);
          if (KV_STORAGE_AVAILABLE) void kvSave(kvKey, { ...v, block: v.block.toString() }).catch(() => {});
          if (found.size > 5000) found.delete(found.keys().next().value!);
          return v;
        }
        failedAt.set(key, Date.now());
        if (failedAt.size > 5000) failedAt.clear();
        return null;
      })
      .catch(() => {
        failedAt.set(key, Date.now());
        return null;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}
