// Arc launch through ArcV4Launcher (contracts/src/arc/ArcV4Launcher.sol): a Uniswap v4 pool owned
// by pad v3.2's PadV4Venue (LP locked 90 days, then releasable to the platform), every swap paying
// ArcFeeHook's on-chain platform fee + creator tax; 1% of supply goes to the platform at launch
// (`platformSupplyBps`), and the opening buy pays the app fee through the venue's PadFeeRouter. Optional supply kept aside (allocations), whose passkey permit is fetched right before the
// launch is signed. Gated on NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET (lib/chains.ts arcV4LauncherFor).
import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcV4LauncherFor, requireChain } from "@/lib/chains";
import { arcV4LauncherAbi } from "@/lib/generated/arcV4Launcher.abi";
import { stripOversizeLogo } from "@/lib/client/tradeConsts"; // (exec re-exports it; this keeps exec off the trade box's first load)
import { ARC_ALLOC_HARD_CAP_BPS, arcAllocationError, arcAllocTotalBps, type ArcAllocation, type ArcAllocationPermit } from "@/lib/arcAllocations";

const USDC_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
export const ARC_V4_VENUE_ABI = parseAbi([
  "function pad() view returns (address)",
  "function hook() view returns (address)",
  "function poolManager() view returns (address)",
  "function quoteOf(address) view returns (address)",
  "function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
  "function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) returns (uint256)",
  "function feeRouter() view returns (address)",
  "function unlockTimeOf(address) view returns (uint64)",
]);
const HOOK_ABI = parseAbi(["function venue() view returns (address)", "function platform() view returns (address)", "function flagsOk() view returns (bool)"]);

export const ARC_V4_MIN_OPEN_MCAP_USDC = 1_000;
export const ARC_V4_MAX_OPEN_MCAP_USDC = 10_000_000;
const MAX_LAUNCH_GAS = 12_000_000n;
const BPS = 10_000n;
const now = () => BigInt(Math.floor(Date.now() / 1000));
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ArcV4LaunchParams {
  name: string;
  symbol: string;
  metadataURI: string;
  taxBps: number; // creator tax, 0..200 (charged by the hook on every swap)
  openMarketCapUsdc: string; // whole USDC, 1,000 .. 10,000,000
  initialBuyUsdc: string; // USDC, up to 6 decimals; "0" launches without buying
  slippageBps?: number;
  allocations?: ArcAllocation[];
  fetchAllocationPermit?: (q: { launcher: Address; creator: Address; allocations: ArcAllocation[]; name: string; symbol: string; deadline: bigint }) => Promise<ArcAllocationPermit>;
  onStep?: (s: string) => void;
}

export interface ArcV4LaunchResult {
  token: Address;
  txHash: Hex;
  initialTokensOut: bigint;
  platformFeeBps: number;
  logoStripped: boolean;
}

export function arcUsdcUnits(value: string, label: string): bigint {
  if (typeof value !== "string" || !/^(?:0|[1-9]\d{0,15})(?:\.\d{1,6})?$/.test(value.trim())) throw new Error(`${label} must be a USDC amount with at most 6 decimals.`);
  const [w, f = ""] = value.trim().split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

/** Validate the form values the way the launcher will. Returns the contract params. */
export function arcV4Params(p: Pick<ArcV4LaunchParams, "name" | "symbol" | "metadataURI" | "taxBps" | "openMarketCapUsdc">) {
  if (!p.name.trim() || !p.symbol.trim()) throw new Error("Add a token name and ticker.");
  if (!Number.isInteger(p.taxBps) || p.taxBps < 0 || p.taxBps > 200) throw new Error("Arc creator tax must be between 0% and 2%.");
  const mcap = arcUsdcUnits(p.openMarketCapUsdc, "Opening market cap");
  if (mcap < BigInt(ARC_V4_MIN_OPEN_MCAP_USDC) * 1_000_000n || mcap > BigInt(ARC_V4_MAX_OPEN_MCAP_USDC) * 1_000_000n) {
    throw new Error(`Opening market cap must be ${ARC_V4_MIN_OPEN_MCAP_USDC.toLocaleString()} to ${ARC_V4_MAX_OPEN_MCAP_USDC.toLocaleString()} USDC.`);
  }
  return { name: p.name, symbol: p.symbol, metadataURI: p.metadataURI, taxBps: p.taxBps, openMarketCapUsdc: mcap };
}

export async function launchArcV4Client(chainKey: string, p: ArcV4LaunchParams): Promise<ArcV4LaunchResult> {
  const step = (s: string) => p.onStep?.(s);
  const launcherStr = arcV4LauncherFor(requireChain(chainKey));
  if (!launcherStr) throw new Error("Arc launches are not activated in this build.");
  const launcher = getAddress(launcherStr);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const usdc = getAddress(ARC_MAINNET_USDC);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const params = arcV4Params({ ...p, metadataURI });
  const initialBuyUsdc = arcUsdcUnits(p.initialBuyUsdc || "0", "Opening buy");
  const slippageBps = BigInt(p.slippageBps ?? 200);
  if (slippageBps < 0n || slippageBps > 5_000n) throw new Error("Slippage must be 0-50%.");

  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  const owner = getAddress(acct.address);
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("Arc has no configured public client.");

  // The launcher's own wiring and fee, read live: the venue it trades through and the hook that
  // charges the platform fee must be the ones it was wired to, or nothing is signed.
  step("Reading the Arc launcher…");
  const r = (functionName: "venue" | "hook" | "poolManager" | "platformFeeBps" | "creationFeeUsdc" | "allocCapBps" | "owner" | "allocVault" | "feeRecipient") =>
    readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherAbi, functionName });
  const [venueV, hookV, pmV, feeV, creationV, capV, ownerV, vaultV, recipientV] = await Promise.all([
    r("venue"), r("hook"), r("poolManager"), r("platformFeeBps"), r("creationFeeUsdc"), r("allocCapBps"), r("owner"), r("allocVault"), r("feeRecipient"),
  ]);
  const venue = getAddress(venueV as string);
  const hook = getAddress(hookV as string);
  if (/^0x0{40}$/i.test(venue)) throw new Error("The Arc launcher has no venue wired yet.");
  const [vPad, hVenue, hPlatform, hFlags] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "pad" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "venue" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "platform" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "flagsOk" }),
  ]);
  if (!same(vPad, launcher) || !same(hVenue, venue) || !same(hPlatform, recipientV as string) || hFlags !== true) {
    throw new Error("Arc launcher, venue and fee hook are not wired to each other; refusing to launch.");
  }
  const platformFeeBps = Number(feeV);
  const creationFeeUsdc = BigInt(creationV as bigint);

  // Supply kept aside: the contract's own rules against its live cap (the owner may use the hard cap).
  const allocs = p.allocations ?? [];
  const ownerLaunch = same(ownerV as string, owner);
  if (allocs.length) {
    // The venue's fee router is refused as an allocation recipient on chain (an older venue has none).
    const feeRouter = await readContract(wagmiConfig, { chainId, address: venue, abi: ARC_V4_VENUE_ABI, functionName: "feeRouter" }).catch(() => null);
    const head = await client.getBlock({ blockTag: "latest" });
    const why = arcAllocationError(allocs, head.timestamp, ownerLaunch ? ARC_ALLOC_HARD_CAP_BPS : Number(capV),
      [launcher, venue, hook, getAddress(pmV as string), getAddress(vaultV as string), getAddress(recipientV as string), usdc,
        ...(feeRouter && !/^0x0{40}$/i.test(feeRouter) ? [getAddress(feeRouter)] : [])]);
    if (why) throw new Error(why);
  }

  // Exact USDC allowance for the opening buy + creation fee.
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

  const deadline = now() + 20n * 60n;
  let permit: ArcAllocationPermit = { salt: `0x${"0".repeat(64)}`, nonce: 0n, deadline: 0n, signature: "0x" };
  if (allocs.length && !ownerLaunch) {
    if (typeof p.fetchAllocationPermit !== "function") throw new Error("Keeping supply aside needs the passkey permit.");
    step("Fetching the allocation permit…");
    permit = await p.fetchAllocationPermit({ launcher, creator: owner, allocations: allocs, name: params.name, symbol: params.symbol, deadline });
    if (permit.deadline !== deadline) throw new Error("The allocation permit does not match this launch; try again.");
  }

  const simulate = (minOut: bigint) => allocs.length
    ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline] })
    : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline] });

  // Quote the opening buy on live state (the launch itself is the quoter), then sign it floored.
  step("Quoting the launch…");
  const quoted = await simulate(0n);
  const quotedOut = quoted.result[1];
  if (initialBuyUsdc > 0n && quotedOut === 0n) throw new Error("The opening buy would fill nothing.");
  const minOut = initialBuyUsdc > 0n ? (quotedOut * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
  const protectedSim = await simulate(minOut);
  const data = allocs.length
    ? encodeFunctionData({ abi: arcV4LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline] })
    : encodeFunctionData({ abi: arcV4LauncherAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline] });
  const estimate = await client.estimateGas({ account: owner, to: launcher, data });
  const gas = (estimate * 125n + 99n) / 100n;
  if (gas > MAX_LAUNCH_GAS) throw new Error("The launch needs more gas than its safety budget; refusing to sign.");
  step("Confirm the launch in your wallet…");
  void protectedSim;
  const hash = allocs.length
    ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline], gas })
    : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline], gas });
  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const ev = parseEventLogs({ abi: arcV4LauncherAbi, eventName: "ArcLaunched", logs: receipt.logs.filter((l) => same(l.address, launcher)) });
  if (ev.length !== 1 || !same(ev[0].args.creator, owner)) throw new Error(`Launch ${hash} landed but its event does not match; check it on the explorer.`);
  const token = getAddress(ev[0].args.token);
  if (allocs.length) {
    const kept = parseEventLogs({ abi: arcV4LauncherAbi, eventName: "SupplyKeptAside", logs: receipt.logs.filter((l) => same(l.address, launcher)) });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were signed; check it on the explorer.`);
  }
  return { token, txHash: hash, initialTokensOut: ev[0].args.initialTokensOut, platformFeeBps, logoStripped };
}
