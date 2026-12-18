// Sends an Arc v4 bundle's tokens from the creator to the bundle wallets: plain token.transfer
// calls only (never an approval), one EIP-5792 batch when the wallet supports it, else one
// transfer per wallet. Legs already sent are skipped, so a failure is retried without re-buying.
import { getAddress, parseAbi, type Address } from "viem";
import { getAccount, getCapabilities, readContract, sendCalls, waitForCallsStatus, sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { ARC_MAINNET_USDC, arcNewLaunchLauncherFor, requireChain } from "@/lib/chains";
import { arcV4LauncherAbi } from "@/lib/generated/arcV4Launcher.abi";
import { readFeeRouter, venueFeeRouterAddress } from "@/lib/client/feeRouter";
import { arcBundleCalls, arcBundleCapError, arcBundleFee, type ArcBundleFee, type ArcBundleLeg } from "@/lib/arcBundle";

const LIMITS_ABI = parseAbi(["function maxWalletTokens() view returns (uint128)", "function balanceOf(address) view returns (uint256)"]);
export type LegStatus = "pending" | "sent" | "failed";

/** Live bundle fee for `totalUsdc`: the in-tx rate from the venue's fee router (0 without one), the
 *  recipient from the router, else the launcher's feeRecipient. Also checks the creator holds
 *  total + creation fee + bundle fee in USDC before anything is signed. */
export async function quoteArcBundleFee(chainKey: string, totalUsdc: bigint, creator?: Address): Promise<ArcBundleFee & { inTxBps: number }> {
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const launcher = getAddress(arcNewLaunchLauncherFor(requireChain(chainKey)) || "0x"); // the launcher NEW launches go through (AS when NEXT_PUBLIC_ARC_AS=1)
  const r = (functionName: "venue" | "feeRecipient" | "creationFeeUsdc") => readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherAbi, functionName });
  const [venue, launcherRecipient, creationFee] = await Promise.all([r("venue"), r("feeRecipient"), r("creationFeeUsdc")]);
  const at = await venueFeeRouterAddress(chainId, getAddress(venue as string));
  const fr = at ? await readFeeRouter(chainId, at) : null;
  const inTxBps = fr?.bps ?? 0;
  const fee = { usdc: getAddress(ARC_MAINNET_USDC), recipient: fr?.recipient ?? getAddress(launcherRecipient as string), amount: arcBundleFee(totalUsdc, inTxBps), inTxBps };
  if (creator) {
    const bal = await readContract(wagmiConfig, { chainId, address: fee.usdc, abi: LIMITS_ABI, functionName: "balanceOf", args: [creator] });
    if (bal < totalUsdc + BigInt(creationFee as bigint) + fee.amount) throw new Error("Not enough USDC on Arc for the bundle, creation fee and bundle fee.");
  }
  return fee;
}

export async function sendArcBundle(token: Address, legs: ArcBundleLeg[], status: LegStatus[], onStatus: (s: LegStatus[]) => void, fee?: ArcBundleFee | null): Promise<LegStatus[]> {
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const owner = getAccount(wagmiConfig).address;
  if (!owner) throw new Error("Connect the creator wallet.");
  const st = [...status];
  const todo = arcBundleCalls(token, legs, fee).filter((c) => st[c.leg] !== "sent");
  if (!todo.length) return st;
  const cap = await readContract(wagmiConfig, { chainId, address: token, abi: LIMITS_ABI, functionName: "maxWalletTokens" }).catch(() => 0n);
  const toks = todo.filter((c) => c.leg < legs.length);
  const capErr = arcBundleCapError(toks.map((c) => legs[c.leg].tokens), cap);
  if (capErr) throw new Error(capErr);
  const need = toks.reduce((a, c) => a + legs[c.leg].tokens, 0n);
  const bal = await readContract(wagmiConfig, { chainId, address: token, abi: LIMITS_ABI, functionName: "balanceOf", args: [getAddress(owner)] });
  if (bal < need) throw new Error("The creator wallet no longer holds enough of the token for these transfers.");
  const set = (i: number, v: LegStatus) => { st[i] = v; onStatus([...st]); };

  const caps = await getCapabilities(wagmiConfig, { chainId }).catch(() => null);
  const atomic = (caps as { atomic?: { status?: string } } | null)?.atomic?.status;
  if (todo.length > 1 && (atomic === "supported" || atomic === "ready")) {
    // Fall back to one transfer per wallet ONLY if the batch was never submitted. Once sendCalls returned an id
    // the batch is out: a slow confirmation must not re-send every transfer (audit 2026-10-24).
    let id: string | null = null;
    try { id = (await sendCalls(wagmiConfig, { chainId, calls: todo.map((c) => ({ to: c.to, data: c.data })) })).id; } catch { /* not submitted */ }
    if (id) {
      const r = await waitForCallsStatus(wagmiConfig, { id, timeout: 180_000 }).catch(() => null);
      todo.forEach((c) => set(c.leg, r?.status === "success" ? "sent" : r ? "failed" : "failed"));
      return st;
    }
  }
  for (const c of todo) {
    try {
      const h = await sendTransaction(wagmiConfig, { chainId, account: getAddress(owner), to: c.to, data: c.data });
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
      set(c.leg, rc.status === "success" ? "sent" : "failed");
    } catch { set(c.leg, "failed"); }
  }
  return st;
}
