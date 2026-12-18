"use client";
// Network side of the platform-DAO pages: batched reads, the proposal log scan, epoch claim
// files and the write helper. Browser only (wagmi config + same-origin static files).
import { getAccount, getPublicClient, multicall, readContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { type Abi, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { DAO_MULTICALL_FALLBACK } from "./config";
import { governorAbi } from "./abis";
import { blockRanges, parseEpochFile, type EpochFile } from "./ui";

export interface Call {
  address: Address;
  abi: Abi | readonly unknown[];
  functionName: string;
  args?: readonly unknown[];
}

/** Multicall3 for this chain: the one the shared wagmi config declares, else the DAO's own
 *  verified fallback, else none (individual reads). */
function multicallFor(chainId: number): Address | undefined {
  const chain = wagmiConfig.chains.find((c) => c.id === chainId);
  const declared = chain?.contracts?.multicall3?.address as Address | undefined;
  return declared ?? (DAO_MULTICALL_FALLBACK[chainId] as Address | undefined);
}

/** Read many view functions at once. One failed read is `undefined` in its slot and never
 *  fails the rest - a page must still render what DID answer. */
export async function readBatch(chainId: number, calls: Call[]): Promise<unknown[]> {
  if (calls.length === 0) return [];
  const mc = multicallFor(chainId);
  if (mc) {
    try {
      const res = await multicall(wagmiConfig, {
        chainId,
        allowFailure: true,
        multicallAddress: mc,
        contracts: calls as any,
      } as any);
      return (res as { status: string; result?: unknown }[]).map((r) => (r.status === "success" ? r.result : undefined));
    } catch {
      /* the aggregate call itself failed (RPC hiccup, no code) - fall through to single reads */
    }
  }
  return Promise.all(
    calls.map((c) =>
      readContract(wagmiConfig, { chainId, ...(c as any) }).catch(() => undefined),
    ),
  );
}

// ───────────────────────────── proposals ─────────────────────────────

export interface ProposalCreated {
  id: bigint;
  proposer: Address;
  targets: readonly Address[];
  values: readonly bigint[];
  calldatas: readonly Hex[];
  voteStart: bigint;
  voteEnd: bigint;
  description: string;
  block: bigint;
}

/** Per chain+governor: everything found so far and the last block scanned, so a 15 s poll
 *  only scans the new blocks instead of the whole history again. */
const scanCache = new Map<string, { to: bigint; items: ProposalCreated[] }>();

export async function scanProposals(chainId: number, governor: Address, fromBlock: number, logStep = 9000): Promise<ProposalCreated[]> {
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("No RPC configured for this network.");
  const key = `${chainId}:${governor.toLowerCase()}`;
  const prev = scanCache.get(key);
  const head = await client.getBlockNumber();
  const start = prev ? prev.to + 1n : BigInt(fromBlock);
  const found: ProposalCreated[] = [...(prev?.items ?? [])];
  if (start <= head) {
    const ranges = blockRanges(start, head, BigInt(Math.max(1, logStep)));
    // A few at a time: a public endpoint rate-limits a burst of getLogs long before it
    // minds the total.
    for (let i = 0; i < ranges.length; i += 4) {
      const chunk = await Promise.all(
        ranges.slice(i, i + 4).map(([a, b]) =>
          client.getLogs({ address: governor, event: governorAbi[0], fromBlock: a, toBlock: b, strict: true }),
        ),
      );
      for (const logs of chunk) {
        for (const l of logs) {
          const a = l.args;
          found.push({
            id: a.proposalId,
            proposer: a.proposer,
            targets: a.targets,
            values: a.values,
            calldatas: a.calldatas,
            voteStart: a.voteStart,
            voteEnd: a.voteEnd,
            description: a.description,
            block: l.blockNumber ?? 0n,
          });
        }
      }
    }
  }
  const seen = new Set<string>();
  const items = found.filter((p) => (seen.has(p.id.toString()) ? false : (seen.add(p.id.toString()), true)));
  scanCache.set(key, { to: head, items });
  return items;
}

// ───────────────────────────── epoch claim files ─────────────────────────────

/** Published files never change (dao-epoch.mjs refuses to overwrite one), so a fetched file
 *  is kept for the session; a 404 is NOT cached - the file may be published after the root. */
const fileCache = new Map<string, EpochFile>();

export async function fetchEpochFile(chainId: number, id: number): Promise<EpochFile | null> {
  const key = `${chainId}/${id}`;
  const hit = fileCache.get(key);
  if (hit) return hit;
  try {
    const r = await fetch(withBase(`/dao-epochs/${chainId}/${id}.json`), { cache: "no-store" });
    if (!r.ok) return null;
    const f = parseEpochFile(await r.json());
    if (f && f.id === id && f.chainId === chainId) {
      fileCache.set(key, f);
      return f;
    }
    return null;
  } catch {
    return null;
  }
}

/** Run `fn` over `items` with at most `n` in flight. */
export async function mapLimit<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

// ───────────────────────────── writes ─────────────────────────────

/** Switch the wallet to `chainId` if needed, send, wait, and throw unless the receipt says
 *  success - a reverted transaction is a failure even though it was mined. */
export async function sendTx(chainId: number, req: Call & { value?: bigint }): Promise<Hex> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet first.");
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId });
  const hash = await writeContract(wagmiConfig, { chainId, account: acct.address, ...(req as any) });
  const rcpt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
  if (rcpt.status !== "success") throw new Error("The transaction reverted on-chain.");
  return hash;
}
