import "server-only";
import { createPublicClient, fallback, http, type AbiEvent, type Address, type PublicClient } from "viem";
import { clientsFor } from "./client";

// Arc reads that need OLD blocks (logs from a launch, code at a past block). Blockdaemon - the fast
// default - answers "pruned history unavailable" for them (2026-10-24), which silently emptied the
// dividend holder index and the bundle-wallet (dev) flags after every restart. rpc.mainnet.arc.io keeps
// full history but caps eth_getLogs at 10,000 blocks per call: callers page with ARC_HISTORY_SPAN.
export const ARC_HISTORY_SPAN = 9_000n;
let client: PublicClient | null = null;
export function arcHistory(): PublicClient {
  client ??= createPublicClient({
    chain: clientsFor("arc-mainnet").publicClient.chain,
    transport: fallback([
      http("https://arc.gateway.tenderly.co", { retryCount: 2, retryDelay: 400, timeout: 15_000 }), // fastest, full history (≤20k results/call)
      http("https://rpc.mainnet.arc.io", { retryCount: 4, retryDelay: 600, timeout: 15_000 }),
      http("https://5042.rpc.thirdweb.com", { retryCount: 2, retryDelay: 600, timeout: 15_000 }),
    ]),
  }) as PublicClient;
  return client;
}

let small: PublicClient | null = null;
/** Logs over an OLD range, never failing on a provider limit: rpc.mainnet.arc.io in one call (≤ 10k blocks),
 *  and when it refuses (it 429s bursts from server IPs) the same range in 1,000-block pages on thirdweb. */
export async function historyLogs<E extends AbiEvent>(p: { address: Address; event: E; fromBlock: bigint; toBlock: bigint }) {
  try {
    return await arcHistory().getLogs(p);
  } catch {
    small ??= createPublicClient({ chain: clientsFor("arc-mainnet").publicClient.chain, transport: http("https://5042.rpc.thirdweb.com", { retryCount: 3, retryDelay: 500, timeout: 15_000 }) }) as PublicClient;
    const out: Awaited<ReturnType<typeof small.getLogs<E>>> = [];
    for (let f = p.fromBlock; f <= p.toBlock; f += 1_000n) {
      const t = f + 999n > p.toBlock ? p.toBlock : f + 999n;
      out.push(...(await small.getLogs({ ...p, fromBlock: f, toBlock: t })));
    }
    return out;
  }
}
