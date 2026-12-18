// Arc launch through ArcV4LauncherSplit (contracts/src/arc/v2/ArcV4LauncherSplit.sol): launchArcV4Client's flow
// (lib/client/arcV4Launch.ts, unchanged) plus the creator-set split of the creator tax. Used ONLY when
// NEXT_PUBLIC_ARC_TAX_SPLIT=1 (lib/arcTaxSplit.ts); then NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET names the split launcher.
import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, type Address } from "viem";
import { getAccount, getPublicClient, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcV4LauncherFor, requireChain } from "@/lib/chains";
import { stripOversizeLogo } from "@/lib/client/exec";
import { ARC_ALLOC_HARD_CAP_BPS, arcAllocationError, arcAllocTotalBps, type ArcAllocationPermit } from "@/lib/arcAllocations";
import { ARC_V4_VENUE_ABI, arcUsdcUnits, arcV4Params, type ArcV4LaunchParams, type ArcV4LaunchResult } from "@/lib/client/arcV4Launch";
import { ARC_TAX_SPLIT_ON, arcSplitLaunchParams, arcSplitVaultAbi, arcTaxSplitError, arcV4LauncherSplitAbi, parseArcSplitLaunch, type ArcTaxSplit } from "@/lib/arcTaxSplit";

const USDC_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const HOOK_ABI = parseAbi(["function venue() view returns (address)", "function platform() view returns (address)", "function flagsOk() view returns (bool)"]);
const MAX_LAUNCH_GAS = 12_000_000n;
const BPS = 10_000n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export async function launchArcV4SplitClient(chainKey: string, p: ArcV4LaunchParams & { split: ArcTaxSplit }): Promise<ArcV4LaunchResult & { vault: Address }> {
  if (!ARC_TAX_SPLIT_ON) throw new Error("The Arc tax split is not enabled in this build.");
  const step = (s: string) => p.onStep?.(s);
  const launcherStr = arcV4LauncherFor(requireChain(chainKey));
  if (!launcherStr) throw new Error("Arc launches are not activated in this build.");
  const launcher = getAddress(launcherStr);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const usdc = getAddress(ARC_MAINNET_USDC);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const initialBuyUsdc = arcUsdcUnits(p.initialBuyUsdc || "0", "Opening buy");
  const slippageBps = BigInt(p.slippageBps ?? 200);
  if (slippageBps < 0n || slippageBps > 5_000n) throw new Error("Slippage must be 0-50%.");

  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  const owner = getAddress(acct.address);
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("Arc has no configured public client.");

  step("Reading the Arc launcher…");
  const r = (functionName: "venue" | "hook" | "poolManager" | "platformFeeBps" | "creationFeeUsdc" | "allocCapBps" | "owner" | "allocVault" | "feeRecipient" | "splitVaultImpl" | "locker") =>
    readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherSplitAbi, functionName });
  const [venueV, hookV, pmV, feeV, creationV, capV, ownerV, vaultV, recipientV, implV, lockerV] = await Promise.all([
    r("venue"), r("hook"), r("poolManager"), r("platformFeeBps"), r("creationFeeUsdc"), r("allocCapBps"), r("owner"), r("allocVault"), r("feeRecipient"), r("splitVaultImpl"), r("locker"),
  ]).catch(() => { throw new Error("The configured Arc launcher is not a tax-split launcher; refusing to launch."); });
  const venue = getAddress(venueV as string);
  const hook = getAddress(hookV as string);
  if (/^0x0{40}$/i.test(venue) || /^0x0{40}$/i.test(implV as string)) throw new Error("The Arc launcher has no venue wired yet.");
  const [vPad, hVenue, hPlatform, hFlags, feeRouterV] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "pad" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "venue" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "platform" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "flagsOk" }),
    readContract(wagmiConfig, { chainId, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "feeRouter" }).catch(() => null),
  ]);
  if (!same(vPad, launcher) || !same(hVenue, venue) || !same(hPlatform, recipientV as string) || hFlags !== true) {
    throw new Error("Arc launcher, venue and fee hook are not wired to each other; refusing to launch.");
  }
  const feeRouter = feeRouterV && !/^0x0{40}$/i.test(feeRouterV) ? [getAddress(feeRouterV)] : [];
  const plumbing = [launcher, venue, hook, getAddress(pmV as string), getAddress(vaultV as string), getAddress(lockerV as string), usdc, ...feeRouter];
  const why = arcTaxSplitError(p.split, plumbing);
  if (why) throw new Error(why);
  const params = arcSplitLaunchParams(arcV4Params({ ...p, metadataURI }), p.split);
  const platformFeeBps = Number(feeV);
  const creationFeeUsdc = BigInt(creationV as bigint);

  const allocs = p.allocations ?? [];
  const ownerLaunch = same(ownerV as string, owner);
  if (allocs.length) {
    const head = await client.getBlock({ blockTag: "latest" });
    const bad = arcAllocationError(allocs, head.timestamp, ownerLaunch ? ARC_ALLOC_HARD_CAP_BPS : Number(capV), [...plumbing, getAddress(recipientV as string)]);
    if (bad) throw new Error(bad);
  }

  const total = initialBuyUsdc + creationFeeUsdc;
  if (total > 0n) {
    const bal = await readContract(wagmiConfig, { chainId, address: usdc, abi: USDC_ABI, functionName: "balanceOf", args: [owner] });
    if (bal < total) throw new Error("Not enough USDC on Arc for the opening buy and creation fee.");
    const allowance = await readContract(wagmiConfig, { chainId, address: usdc, abi: USDC_ABI, functionName: "allowance", args: [owner, launcher] });
    if (allowance !== total) {
      step("Approve USDC in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId, account: owner, address: usdc, abi: USDC_ABI, functionName: "approve", args: [launcher, total] });
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h });
      if (rc.status !== "success") throw new Error("USDC approval failed.");
    }
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000)) + 20n * 60n;
  let permit: ArcAllocationPermit = { salt: `0x${"0".repeat(64)}`, nonce: 0n, deadline: 0n, signature: "0x" };
  if (allocs.length && !ownerLaunch) {
    if (typeof p.fetchAllocationPermit !== "function") throw new Error("Keeping supply aside needs the passkey permit.");
    step("Fetching the allocation permit…");
    permit = await p.fetchAllocationPermit({ launcher, creator: owner, allocations: allocs, name: params.name, symbol: params.symbol, deadline });
    if (permit.deadline !== deadline) throw new Error("The allocation permit does not match this launch; try again.");
  }

  const simulate = (minOut: bigint) => allocs.length
    ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherSplitAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline] })
    : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherSplitAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline] });
  step("Quoting the launch…");
  const quoted = await simulate(0n);
  const quotedOut = quoted.result[1];
  if (initialBuyUsdc > 0n && quotedOut === 0n) throw new Error("The opening buy would fill nothing.");
  const minOut = initialBuyUsdc > 0n ? (quotedOut * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
  await simulate(minOut);
  const data = allocs.length
    ? encodeFunctionData({ abi: arcV4LauncherSplitAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline] })
    : encodeFunctionData({ abi: arcV4LauncherSplitAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline] });
  const estimate = await client.estimateGas({ account: owner, to: launcher, data });
  const gas = (estimate * 125n + 99n) / 100n;
  if (gas > MAX_LAUNCH_GAS) throw new Error("The launch needs more gas than its safety budget; refusing to sign.");
  step("Confirm the launch in your wallet…");
  const hash = allocs.length
    ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherSplitAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline], gas })
    : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherSplitAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline], gas });
  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const { launched, split } = parseArcSplitLaunch(launcher, receipt.logs);
  if (!same(launched.creator, owner)) throw new Error(`Launch ${hash} landed but its event does not match; check it on the explorer.`);
  if (split.holdersBps !== params.holdersBps || split.creatorBps !== params.creatorBps || split.marketingBps !== params.marketingBps) {
    throw new Error(`Launch ${hash} landed with a different split; check it on the explorer.`);
  }
  if (allocs.length) {
    const kept = parseEventLogs({ abi: arcV4LauncherSplitAbi, eventName: "SupplyKeptAside", logs: receipt.logs.filter((l) => same(l.address, launcher)) });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were signed; check it on the explorer.`);
  }
  return { token: getAddress(launched.token), vault: getAddress(split.vault), txHash: hash, initialTokensOut: launched.initialTokensOut, platformFeeBps, logoStripped };
}

/** Holder claim of the split dividends (USDC + launch-token), token page. */
export async function claimArcSplitClient(vault: Address): Promise<`0x${string}`> {
  if (!ARC_TAX_SPLIT_ON) throw new Error("The Arc tax split is not enabled in this build.");
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const account = getAddress(acct.address);
  await simulateContract(wagmiConfig, { chainId, account, address: vault, abi: arcSplitVaultAbi, functionName: "claim" });
  const hash = await writeContract(wagmiConfig, { chainId, account, address: vault, abi: arcSplitVaultAbi, functionName: "claim" });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash });
  if (rc.status !== "success") throw new Error(`The claim reverted: ${hash}`);
  return hash;
}
