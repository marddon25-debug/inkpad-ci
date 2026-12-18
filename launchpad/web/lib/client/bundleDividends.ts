"use client";
// The bundle dashboard's dividend claims, outside the React card (components/bundle/BundleDividends.tsx) so they run in a
// node test too (scripts/arc-bundle-fork.test.mjs). Moved as-is 2026-11-11 (audit r6).
import { createPublicClient, encodeFunctionData, fallback, getAddress, http, parseAbi, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ARC_LAUNCHERS, VAULT_ABI, loadDividends, pub } from "@/lib/client/dividends";
import { ARC_MAINNET_CHAIN_ID, getChain } from "@/lib/chains";
import { RPC_ALTERNATES } from "@/lib/cctp";
import { isRetryableSend } from "@/lib/bundleDesk";

const VAULT_OF = parseAbi(["function vaultOf(address) view returns (address)"]);
// An older pad's RewardsVault: USDC via withdrawableOf/claim(), its reward token via rewardWithdrawableOf/claimReward()
const REWARDS_ABI = parseAbi([
  "function withdrawableOf(address) view returns (uint256)", "function rewardWithdrawableOf(address) view returns (uint256)",
  "function claim() returns (uint256)", "function claimReward() returns (uint256)",
]);
export type DivVault = { vault: Address; kind: "split" | "rewards" };
// A claim runs the vault's pending distribution first, then pays USDC + token: 311,090 gas on live Arc for one UNIPAD holder
// (2026-11-05), so a fixed 250k ran out of gas. Each claim is estimated, +30% and 30k; 450k if the estimate fails.
const CLAIM_GAS_FALLBACK = 450_000n;
const claimGas = (from: Address, to: Address, data: Hex) =>
  pub.estimateGas({ account: from, to, data }).then((g) => (g * 13n) / 10n + 30_000n, () => CLAIM_GAS_FALLBACK);
const SENDS = [...new Set([...(RPC_ALTERNATES[ARC_MAINNET_CHAIN_ID] ?? []), getChain("arc-mainnet").rpcUrl].filter(Boolean))];
const sender = createPublicClient({ transport: fallback(SENDS.map((u) => http(u, { retryCount: 0, timeout: 10_000 }))) });

export type Row = { address: Address; secret?: Hex; usdc: bigint; tokens: bigint };

/** The token's dividend vault: the dividend index (both vault kinds), else the launchers on chain; null = no dividends. */
export async function dividendVaultOf(token: Address): Promise<DivVault | null> {
  const listed = await loadDividends(token).then((d) => d.tokens.find((t) => t.token.toLowerCase() === token.toLowerCase())).catch(() => undefined);
  if (listed?.vault) return { vault: getAddress(listed.vault), kind: listed.kind === "rewards" ? "rewards" : "split" };
  for (const launcher of ARC_LAUNCHERS) {
    const v = await pub.readContract({ address: launcher, abi: VAULT_OF, functionName: "vaultOf", args: [token] }).catch(() => null);
    if (!v || BigInt(v) === 0n) continue;
    const bps = await pub.readContract({ address: v, abi: VAULT_ABI, functionName: "holdersBps" }).catch(() => 0);
    if (Number(bps) > 0) return { vault: getAddress(v), kind: "split" };
  }
  return null;
}

/** What a wallet is owed: [USDC, token (split) or reward token (rewards)]. */
export async function owedOf(v: DivVault, who: Address): Promise<readonly [bigint, bigint]> {
  if (v.kind === "split") return pub.readContract({ address: v.vault, abi: VAULT_ABI, functionName: "claimableOf", args: [who] }).catch(() => [0n, 0n] as const);
  const [u, r] = await Promise.all([
    pub.readContract({ address: v.vault, abi: REWARDS_ABI, functionName: "withdrawableOf", args: [who] }).catch(() => 0n),
    pub.readContract({ address: v.vault, abi: REWARDS_ABI, functionName: "rewardWithdrawableOf", args: [who] }).catch(() => 0n),
  ]);
  return [u, r] as const;
}

/** The claim call(s) for what is owed: one claim() on a split vault (pays both); claim() + claimReward() on a rewards vault. */
export function claimCalls(v: DivVault, usdc: bigint, other: bigint): Hex[] {
  if (v.kind === "split") return [encodeFunctionData({ abi: VAULT_ABI, functionName: "claim" })];
  return [...(usdc > 0n ? [encodeFunctionData({ abi: REWARDS_ABI, functionName: "claim" })] : []), ...(other > 0n ? [encodeFunctionData({ abi: REWARDS_ABI, functionName: "claimReward" })] : [])];
}

/** One bundle wallet claims its dividends, signed with its local key; a capacity refusal is sent again. */
export async function claimLocal(w: Row, v: DivVault): Promise<void> {
  const acct = privateKeyToAccount(w.secret!);
  const [nonce0, blk, prio] = await Promise.all([
    pub.getTransactionCount({ address: acct.address, blockTag: "pending" }),
    pub.getBlock({ blockTag: "latest" }),
    pub.estimateMaxPriorityFeePerGas().catch(() => 1_000_000_000n),
  ]);
  const base = blk.baseFeePerGas ?? 20_000_000_000n;
  let nonce = nonce0;
  const hashes: Hex[] = [];
  for (const data of claimCalls(v, w.usdc, w.tokens)) {
    const gas = await claimGas(acct.address, v.vault, data);
    const raw = await acct.signTransaction({ chainId: ARC_MAINNET_CHAIN_ID, type: "eip1559", to: v.vault, data, value: 0n, gas, nonce: nonce++, maxFeePerGas: base * 2n + prio, maxPriorityFeePerGas: prio });
    for (let a = 0; ; a++) {
      try { hashes.push(await sender.sendRawTransaction({ serializedTransaction: raw })); break; }
      catch (e) {
        const m = `${(e as { details?: string }).details ?? ""} ${(e as Error).message ?? ""}`;
        if (a >= 4 || !isRetryableSend(m)) throw e;
        await new Promise((ok) => setTimeout(ok, 1_500 * (a + 1) + Math.floor(Math.random() * 800)));
      }
    }
  }
  const rcs = await Promise.all(hashes.map((hash) => pub.waitForTransactionReceipt({ hash, timeout: 90_000, pollingInterval: 500 })));
  if (rcs.some((rc) => rc.status !== "success")) throw new Error("The claim reverted.");
}
