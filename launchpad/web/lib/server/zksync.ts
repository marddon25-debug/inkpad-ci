import "server-only";
import { createPublicClient, http } from "viem";
import manifest from "../generated/zksync-mainnet.json";
import { ZKSYNC } from "../zksync/profile";
import { verifyZkSync } from "../zksync/verify";
import { serverRpcPolicy } from "../rpcPolicy";

type Report = Awaited<ReturnType<typeof verifyZkSync>>;
let cached: { at: number; report: Report } | undefined;
let pending: Promise<Report> | undefined;

export async function zkSyncStatus(): Promise<Report> {
  if (cached && Date.now() - cached.at < 15000) return cached.report;
  if (pending) return pending;
  const { primary } = serverRpcPolicy(ZKSYNC.key, ZKSYNC.rpcUrl, process.env);
  const client = createPublicClient({ transport: http(primary, {
    // ~70 sequential reads on the one public endpoint: a single dropped read must not turn
    // the whole report red (it read "RPC read failed" on 2 of 70 checks, 2026-10-16).
    timeout: 4000, retryCount: 2, fetchOptions: { cache: "no-store" },
  }) });
  pending = verifyZkSync(client, manifest.deployment).then((report) => {
    cached = { at: Date.now(), report };
    return report;
  }).finally(() => { pending = undefined; });
  return pending;
}
