// Arc launch through the COMBINED dynamic-fee launcher (contracts/src/arc/v2/ArcV4LauncherDyn.sol +
// ArcDynFeeHook.sol): launchArcV4SplitClient's flow (lib/client/arcV4SplitLaunch.ts) with two
// differences — the creator tax is DIRECTIONAL (a separate buy and sell rate, each 0..1000 bps,
// fixed at launch) and, when the creator adds bundle wallets, the launch, the opening buy and the
// per-recipient transfer all happen in ONE transaction via launchAndBundle (one on-chain buyer, the
// tokens split pro-rata to each recipient — not N distinct buyers).
//
// Gated on NEXT_PUBLIC_ARC_DYN_FEE=1 (lib/arcDynFee.ts ARC_DYN_FEE_ON): with the flag off nothing
// here is reachable and NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET still names the split/v4 launcher. With
// the flag on the env var is repointed at the ArcV4LauncherDyn deployment.
import { encodeFunctionData, getAddress, parseAbi, parseEventLogs, type Address, type Hex, type Log } from "viem";
import { getAccount, getPublicClient, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { wagmiConfig } from "@/lib/wagmi";
import { ARC_AS_ON, ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcNewLaunchLauncherFor, isArcAsLauncher, isArcCleanLauncher, requireChain } from "@/lib/chains";
import { arcV4LauncherDynAbi } from "@/lib/generated/arcV4LauncherDyn.abi";
import { arcV4LauncherASAbi } from "@/lib/generated/arcV4LauncherAS.abi";
import { arcV4LauncherCleanAbi } from "@/lib/generated/arcV4LauncherClean.abi";
import { arcAntiSnipeParams, arcAsBundleShares, type ArcAntiSnipeInput } from "@/lib/arcAntiSnipe";
import { stripOversizeLogo } from "@/lib/client/exec";
import { ARC_ALLOC_HARD_CAP_BPS, arcAllocationError, arcAllocTotalBps, type ArcAllocation, type ArcAllocationPermit } from "@/lib/arcAllocations";
import { arcUsdcUnits, ARC_V4_MIN_OPEN_MCAP_USDC, ARC_V4_MAX_OPEN_MCAP_USDC } from "@/lib/client/arcV4Launch";
import { ARC_DYN_FEE_ON, ARC_MAX_FEE_BPS_SIDE, arcDirectionalFeesError, arcDynLaunchParams, parseArcDynLaunch, parseArcDynBundle } from "@/lib/arcDynFee";
import { ARC_TAX_SPLIT_DEFAULT, type ArcTaxSplit } from "@/lib/arcTaxSplit";

const USDC_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
]);
const VENUE_ABI = parseAbi(["function pad() view returns (address)", "function feeRouter() view returns (address)"]);
const HOOK_ABI = parseAbi(["function venue() view returns (address)", "function platform() view returns (address)", "function flagsOk() view returns (bool)"]);
const MAX_LAUNCH_GAS = 20_000_000n; // a full bundle is heavier than a plain launch (per-recipient transfer)
const BPS = 10_000n;
const ZERO = /^0x0{40}$/i;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export interface ArcV4DynLaunchParams {
  name: string;
  symbol: string;
  metadataURI: string;
  openMarketCapUsdc: string; // whole USDC, 1,000 .. 10,000,000
  creatorBuyBps: number; // creator tax on BUYS, 0..1000
  creatorSellBps: number; // creator tax on SELLS, 0..1000
  initialBuyUsdc: string; // USDC, up to 6 dp; "0" = no opening buy. Ignored when `bundle` is set.
  slippageBps?: number;
  split: ArcTaxSplit; // holders/creator/marketing split of the creator tax (the dyn launcher keeps it)
  allocations?: ArcAllocation[];
  fetchAllocationPermit?: (q: { launcher: Address; creator: Address; allocations: ArcAllocation[]; name: string; symbol: string; deadline: bigint }) => Promise<ArcAllocationPermit>;
  // Atomic bundle: when set, the launch, the opening buy (= sum of usdcAmounts) and the per-recipient
  // transfer all happen in ONE transaction (launchAndBundle). One on-chain buyer, tokens split
  // pro-rata to each recipient.
  bundle?: { recipients: Address[]; usdcAmounts: bigint[] };
  /** Anti-snipe launcher only (NEXT_PUBLIC_ARC_AS=1): per-launch overrides; omitted/0 = the owner's on-chain default
   *  (30% opening premium decaying over 300 s, paid to the platform). Ignored on the Dyn launcher. */
  antiSnipe?: ArcAntiSnipeInput;
  onStep?: (s: string) => void;
}

export interface ArcV4DynLaunchResult {
  token: Address;
  vault: Address;
  txHash: Hex;
  initialTokensOut: bigint; // the total tokens the opening buy / bundle returned
  platformBuyBps: number;
  platformSellBps: number;
  creatorBuyBps: number;
  creatorSellBps: number;
  logoStripped: boolean;
  bundled: { recipient: Address; usdcIn: bigint; tokensOut: bigint }[] | null;
}

function mcapUnits(value: string): bigint {
  const mcap = arcUsdcUnits(value, "Opening market cap");
  if (mcap < BigInt(ARC_V4_MIN_OPEN_MCAP_USDC) * 1_000_000n || mcap > BigInt(ARC_V4_MAX_OPEN_MCAP_USDC) * 1_000_000n) {
    throw new Error(`Opening market cap must be ${ARC_V4_MIN_OPEN_MCAP_USDC.toLocaleString()} to ${ARC_V4_MAX_OPEN_MCAP_USDC.toLocaleString()} USDC.`);
  }
  return mcap;
}

export async function launchArcV4DynClient(chainKey: string, p: ArcV4DynLaunchParams): Promise<ArcV4DynLaunchResult> {
  if (!ARC_DYN_FEE_ON && !ARC_AS_ON) throw new Error("The Arc dynamic-fee launcher is not enabled in this build.");
  const step = (s: string) => p.onStep?.(s);
  if (!p.name.trim() || !p.symbol.trim()) throw new Error("Add a token name and ticker.");
  for (const [k, v] of [["Buy", p.creatorBuyBps], ["Sell", p.creatorSellBps]] as const) {
    if (!Number.isInteger(v) || v < 0 || v > ARC_MAX_FEE_BPS_SIDE) throw new Error(`${k} creator tax must be a whole number of bps, 0-${ARC_MAX_FEE_BPS_SIDE}.`);
  }
  // NEW launches: the anti-snipe launcher when NEXT_PUBLIC_ARC_AS=1, else the Dyn launcher. Same read surface
  // (venue/hook/defaults/…), so the checks below run unchanged; only LaunchParams + the launch call differ.
  const cfg = requireChain(chainKey);
  const launcherStr = arcNewLaunchLauncherFor(cfg);
  if (!launcherStr) throw new Error("Arc launches are not activated in this build.");
  const launcher = getAddress(launcherStr);
  const isAs = isArcAsLauncher(cfg, launcher);
  const isClean = isArcCleanLauncher(cfg, launcher);
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const usdc = getAddress(ARC_MAINNET_USDC);
  const { metadataURI, logoStripped } = stripOversizeLogo(p.metadataURI);
  const openMarketCapUsdc = mcapUnits(p.openMarketCapUsdc);
  const slippageBps = BigInt(p.slippageBps ?? 200);
  if (slippageBps < 0n || slippageBps > 5_000n) throw new Error("Slippage must be 0-50%.");

  const acct = getAccount(wagmiConfig);
  if (!acct.address || !acct.connector) throw new Error("Connect a wallet first.");
  const owner = getAddress(acct.address);
  if (acct.chainId !== chainId) await switchChain(wagmiConfig, { chainId, connector: acct.connector });
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("Arc has no configured public client.");

  step("Reading the Arc launcher…");
  const r = (functionName: "venue" | "hook" | "poolManager" | "defaultPlatformBuyBps" | "defaultPlatformSellBps" | "creationFeeUsdc" | "allocCapBps" | "owner" | "allocVault" | "feeRecipient" | "splitVaultImpl" | "locker" | "MAX_BUNDLE_RECIPIENTS") =>
    readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherDynAbi, functionName });
  const [venueV, hookV, pmV, platBuyV, platSellV, creationV, capV, ownerV, vaultV, recipientV, implV, lockerV, maxBundleV] = await Promise.all([
    r("venue"), r("hook"), r("poolManager"), r("defaultPlatformBuyBps"), r("defaultPlatformSellBps"), r("creationFeeUsdc"), r("allocCapBps"), r("owner"), r("allocVault"), r("feeRecipient"), r("splitVaultImpl"), r("locker"), r("MAX_BUNDLE_RECIPIENTS"),
  ]).catch(() => { throw new Error("The configured Arc launcher is not a dynamic-fee launcher; refusing to launch."); });
  const venue = getAddress(venueV as string);
  const hook = getAddress(hookV as string);
  if (ZERO.test(venue) || ZERO.test(implV as string)) throw new Error("The Arc launcher has no venue wired yet.");
  const defaultPlatformBuyBps = Number(platBuyV);
  const defaultPlatformSellBps = Number(platSellV);

  // The creator tax is stamped against the launcher's DEFAULT platform fee: platform + creator <= 10%
  // per side, the exact check the launcher makes. Validate before anything is read on chain for gas.
  const feeErr = arcDirectionalFeesError({ creatorBuyBps: p.creatorBuyBps, creatorSellBps: p.creatorSellBps }, defaultPlatformBuyBps, defaultPlatformSellBps);
  if (feeErr) throw new Error(feeErr);

  const [vPad, hVenue, hPlatform, hFlags, feeRouterV] = await Promise.all([
    readContract(wagmiConfig, { chainId, address: venue, abi: VENUE_ABI, functionName: "pad" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "venue" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "platform" }),
    readContract(wagmiConfig, { chainId, address: hook, abi: HOOK_ABI, functionName: "flagsOk" }),
    readContract(wagmiConfig, { chainId, address: venue, abi: VENUE_ABI, functionName: "feeRouter" }).catch(() => null),
  ]);
  if (!same(vPad, launcher) || !same(hVenue, venue) || !same(hPlatform, recipientV as string) || hFlags !== true) {
    throw new Error("Arc launcher, venue and fee hook are not wired to each other; refusing to launch.");
  }
  const feeRouter = feeRouterV && !ZERO.test(feeRouterV) ? [getAddress(feeRouterV)] : [];
  const plumbing = [launcher, venue, hook, getAddress(pmV as string), getAddress(vaultV as string), getAddress(lockerV as string), usdc, ...feeRouter];
  // The split vault keeps working on the dyn launcher: build + validate the full LaunchParams tuple
  // (arcDynLaunchParams throws on a bad split, mirroring the launcher's BadSplit).
  const params = arcDynLaunchParams(
    { name: p.name, symbol: p.symbol, metadataURI, openMarketCapUsdc },
    { creatorBuyBps: p.creatorBuyBps, creatorSellBps: p.creatorSellBps },
    p.split ?? ARC_TAX_SPLIT_DEFAULT,
  );
  const creationFeeUsdc = BigInt(creationV as bigint);
  // AS: the 5 anti-snipe fields (half-set overrides completed with the launcher's live default; allowlist off).
  let asParams: (typeof params & ReturnType<typeof arcAntiSnipeParams>) | null = null;
  if (isAs) {
    const [defPrem, defWin] = await Promise.all([
      readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherASAbi, functionName: "defaultOpeningPremiumBps" }),
      readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherASAbi, functionName: "defaultOpeningWindowSecs" }),
    ]);
    asParams = { ...params, ...arcAntiSnipeParams(p.antiSnipe, { premiumBps: Number(defPrem), windowSecs: Number(defWin) }) };
  }

  // CLEAN USDC launcher (ArcV4LauncherClean, scanner-plain UniPadToken): same anti-snipe fields as AS, but the token
  // has NO transfer hook, so it can't pay holder dividends - holders bps is forced to 0 (rolled into creator). Same read
  // surface as AS; the launch call drops the allowlist arg (the clean token has no on-token allowlist). See launchClean.
  let cleanParams: AsParams | null = null;
  if (isClean) {
    const [defPrem, defWin] = await Promise.all([
      readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherCleanAbi, functionName: "defaultOpeningPremiumBps" }),
      readContract(wagmiConfig, { chainId, address: launcher, abi: arcV4LauncherCleanAbi, functionName: "defaultOpeningWindowSecs" }),
    ]);
    const src = p.split ?? ARC_TAX_SPLIT_DEFAULT;
    const cleanSplit: ArcTaxSplit = { ...src, holdersPct: 0, creatorPct: Math.round((src.holdersPct + src.creatorPct) * 100) / 100 };
    const cp = arcDynLaunchParams({ name: p.name, symbol: p.symbol, metadataURI, openMarketCapUsdc }, { creatorBuyBps: p.creatorBuyBps, creatorSellBps: p.creatorSellBps }, cleanSplit);
    cleanParams = { ...cp, ...arcAntiSnipeParams(p.antiSnipe, { premiumBps: Number(defPrem), windowSecs: Number(defWin) }) };
  }

  // Bundle legs (atomic launchAndBundle) or a single opening buy.
  const bundle = p.bundle && p.bundle.recipients.length > 0 ? p.bundle : null;
  if (bundle) {
    if (bundle.recipients.length !== bundle.usdcAmounts.length) throw new Error("Each bundle wallet needs an amount.");
    if (bundle.recipients.length > Number(maxBundleV)) throw new Error(`At most ${Number(maxBundleV)} bundle wallets in one launch.`);
    if (bundle.usdcAmounts.some((a) => a <= 0n)) throw new Error("Every bundle wallet needs a positive USDC amount.");
  }
  const buyTotal = bundle ? bundle.usdcAmounts.reduce((a, b) => a + b, 0n) : arcUsdcUnits(p.initialBuyUsdc || "0", "Opening buy");
  const antiSnipeParams = asParams ?? cleanParams;
  if (antiSnipeParams && antiSnipeParams.minOpeningBuyUsdc > 0n && buyTotal < antiSnipeParams.minOpeningBuyUsdc) {
    throw new Error("The opening buy is below the minimum opening buy you set.");
  }

  const allocs = p.allocations ?? [];
  const ownerLaunch = same(ownerV as string, owner);
  if (allocs.length) {
    const head = await client.getBlock({ blockTag: "latest" });
    const bad = arcAllocationError(allocs, head.timestamp, ownerLaunch ? ARC_ALLOC_HARD_CAP_BPS : Number(capV), [...plumbing, getAddress(recipientV as string)]);
    if (bad) throw new Error(bad);
  }

  const total = buyTotal + creationFeeUsdc;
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

  if (cleanParams) return launchClean({ launcher, owner, chainId, client, params: cleanParams, allocs, permit, buyTotal, bundle, slippageBps, deadline, logoStripped, step });
  if (asParams) return launchAs({ launcher, owner, chainId, client, params: asParams, allocs, permit, buyTotal, bundle, slippageBps, deadline, logoStripped, step });

  if (bundle) {
    // ── ATOMIC LAUNCH + BUNDLE. Quote the pooled buy once (all minTokensOut = 0) to size each
    // recipient's floored minimum (pro-rata by USDC, the same split the contract makes), then sign.
    step("Quoting the bundle…");
    const zeros = bundle.recipients.map(() => 0n);
    const quoted = await simulateContract(wagmiConfig, {
      chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launchAndBundle",
      args: [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, zeros, deadline],
    }).catch(bundleRevert);
    const quotedTotal = quoted.result[1];
    if (quotedTotal === 0n) throw new Error("The bundle buy would fill nothing.");
    const minTokensOut = bundle.usdcAmounts.map((u) => ((quotedTotal * u) / buyTotal) * (BPS - slippageBps) / BPS);
    const args = [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, minTokensOut, deadline] as const;
    await simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launchAndBundle", args }).catch(bundleRevert);
    const data = encodeFunctionData({ abi: arcV4LauncherDynAbi, functionName: "launchAndBundle", args });
    const gas = await gasFor(client, owner, launcher, data);
    step("Confirm the launch in your wallet…");
    const hash = await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launchAndBundle", args, gas });
    step("Waiting for the launch to land…");
    const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
    if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
    const { launched, split } = verifyLaunch(launcher, receipt.logs, owner, params);
    const shares = parseArcDynBundle(launcher, receipt.logs);
    return {
      token: getAddress(launched.token), vault: getAddress(split.vault), txHash: hash,
      initialTokensOut: launched.initialTokensOut, platformBuyBps: Number(launched.platformBuyBps), platformSellBps: Number(launched.platformSellBps),
      creatorBuyBps: Number(launched.creatorBuyBps), creatorSellBps: Number(launched.creatorSellBps), logoStripped,
      bundled: shares.map((s) => ({ recipient: getAddress(s.recipient), usdcIn: s.usdcIn, tokensOut: s.tokensOut })),
    };
  }

  // ── PLAIN LAUNCH (optional single opening buy). The launch itself is the quoter. Two explicit
  // branches (not a dynamic function name) so each call carries a concrete argument tuple.
  const withAllocs = allocs.length > 0;
  const simulate = (minOut: bigint) => withAllocs
    ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline] })
    : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launch", args: [params, buyTotal, minOut, deadline] });
  step("Quoting the launch…");
  const quoted = await simulate(0n);
  const quotedOut = quoted.result[1];
  if (buyTotal > 0n && quotedOut === 0n) throw new Error("The opening buy would fill nothing.");
  const minOut = buyTotal > 0n ? (quotedOut * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
  await simulate(minOut);
  const data = withAllocs
    ? encodeFunctionData({ abi: arcV4LauncherDynAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline] })
    : encodeFunctionData({ abi: arcV4LauncherDynAbi, functionName: "launch", args: [params, buyTotal, minOut, deadline] });
  const gas = await gasFor(client, owner, launcher, data);
  step("Confirm the launch in your wallet…");
  const hash = withAllocs
    ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline], gas })
    : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi: arcV4LauncherDynAbi, functionName: "launch", args: [params, buyTotal, minOut, deadline], gas });
  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const { launched, split } = verifyLaunch(launcher, receipt.logs, owner, params);
  if (allocs.length) {
    // The allocation total must match what was signed (the launcher emits SupplyKeptAside).
    const kept = parseEventLogs({ abi: arcV4LauncherDynAbi, eventName: "SupplyKeptAside", logs: receipt.logs.filter((l) => same(l.address, launcher)) });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were signed; check it on the explorer.`);
  }
  return {
    token: getAddress(launched.token), vault: getAddress(split.vault), txHash: hash,
    initialTokensOut: launched.initialTokensOut, platformBuyBps: Number(launched.platformBuyBps), platformSellBps: Number(launched.platformSellBps),
    creatorBuyBps: Number(launched.creatorBuyBps), creatorSellBps: Number(launched.creatorSellBps), logoStripped, bundled: null,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function bundleRevert(e: any): never {
  const s = String(e?.shortMessage ?? e?.message ?? e ?? "");
  if (/RecipientExceedsMaxWallet/.test(s)) throw new Error("A bundle wallet would exceed the token's max-wallet cap. Lower that wallet's amount or raise the cap.");
  if (/BadBundle/.test(s)) throw new Error("The bundle is invalid (empty, mismatched or over the recipient cap).");
  if (/MinOpeningBuy|BadOpening/.test(s)) asRevert(e);
  throw e;
}

async function gasFor(client: NonNullable<ReturnType<typeof getPublicClient>>, owner: Address, to: Address, data: Hex): Promise<bigint> {
  const estimate = await client.estimateGas({ account: owner, to, data });
  const gas = (estimate * 125n + 99n) / 100n;
  if (gas > MAX_LAUNCH_GAS) throw new Error("The launch needs more gas than its safety budget; refusing to sign.");
  return gas;
}

function verifyLaunch(launcher: Address, logs: Log[], owner: Address, params: ReturnType<typeof arcDynLaunchParams>) {
  const { launched, split } = parseArcDynLaunch(launcher, logs);
  if (!same(launched.creator, owner)) throw new Error("Launch landed but its event does not match; check it on the explorer.");
  if (Number(launched.creatorBuyBps) !== params.creatorBuyBps || Number(launched.creatorSellBps) !== params.creatorSellBps) {
    throw new Error("Launch landed with different buy/sell fees; check it on the explorer.");
  }
  if (Number(split.holdersBps) !== params.holdersBps || Number(split.creatorBps) !== params.creatorBps || Number(split.marketingBps) !== params.marketingBps) {
    throw new Error("Launch landed with a different split; check it on the explorer.");
  }
  return { launched, split };
}

// ── ANTI-SNIPE LAUNCHER (ArcV4LauncherAS). Same flow as above with three ABI differences: LaunchParams carries the 5
// anti-snipe fields, launch/launchWithAllocations take a trailing `address[] allowlist` (always [] from the web), and
// ArcLaunched carries no fee fields / there is no BundleShare event — the stamped fees are read back from getLaunch
// and the bundle shares are the contract's own pro-rata split (ArcASLib.disperse).
type AsParams = ReturnType<typeof arcDynLaunchParams> & ReturnType<typeof arcAntiSnipeParams>;
async function launchAs(a: {
  launcher: Address; owner: Address; chainId: number; client: NonNullable<ReturnType<typeof getPublicClient>>;
  params: AsParams; allocs: ArcAllocation[]; permit: ArcAllocationPermit; buyTotal: bigint;
  bundle: { recipients: Address[]; usdcAmounts: bigint[] } | null; slippageBps: bigint; deadline: bigint; logoStripped: boolean; step: (s: string) => void;
}): Promise<ArcV4DynLaunchResult> {
  const { launcher, owner, chainId, client, params, allocs, permit, buyTotal, bundle, slippageBps, deadline, step } = a;
  const abi = arcV4LauncherASAbi;
  const allowlist: Address[] = [];
  let hash: Hex;
  if (bundle) {
    step("Quoting the bundle…");
    const zeros = bundle.recipients.map(() => 0n);
    const quoted = await simulateContract(wagmiConfig, {
      chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle",
      args: [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, zeros, deadline],
    }).catch(bundleRevert);
    const quotedTotal = quoted.result[1];
    if (quotedTotal === 0n) throw new Error("The bundle buy would fill nothing.");
    const minTokensOut = bundle.usdcAmounts.map((u) => ((quotedTotal * u) / buyTotal) * (BPS - slippageBps) / BPS);
    const args = [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, minTokensOut, deadline] as const;
    await simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args }).catch(bundleRevert);
    const gas = await gasFor(client, owner, launcher, encodeFunctionData({ abi, functionName: "launchAndBundle", args }));
    step("Confirm the launch in your wallet…");
    hash = await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args, gas });
  } else {
    const withAllocs = allocs.length > 0;
    const simulate = (minOut: bigint) => withAllocs
      ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist] }).catch(asRevert)
      : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist] }).catch(asRevert);
    step("Quoting the launch…");
    const quoted = await simulate(0n);
    const quotedOut = quoted.result[1];
    if (buyTotal > 0n && quotedOut === 0n) throw new Error("The opening buy would fill nothing.");
    const minOut = buyTotal > 0n ? (quotedOut * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
    await simulate(minOut);
    const data = withAllocs
      ? encodeFunctionData({ abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist] })
      : encodeFunctionData({ abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist] });
    const gas = await gasFor(client, owner, launcher, data);
    step("Confirm the launch in your wallet…");
    hash = withAllocs
      ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline, allowlist], gas })
      : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline, allowlist], gas });
  }
  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const mine = receipt.logs.filter((l) => same(l.address, launcher));
  const launched = parseEventLogs({ abi, eventName: "ArcLaunched", logs: mine });
  const split = parseEventLogs({ abi, eventName: "TaxSplitSet", logs: mine });
  if (launched.length !== 1 || split.length !== 1) throw new Error("The launch landed without its fee config; check it on the explorer.");
  const ev = launched[0].args;
  const sp = split[0].args;
  if (!same(ev.creator, owner)) throw new Error("Launch landed but its event does not match; check it on the explorer.");
  if (Number(sp.holdersBps) !== params.holdersBps || Number(sp.creatorBps) !== params.creatorBps || Number(sp.marketingBps) !== params.marketingBps) {
    throw new Error("Launch landed with a different split; check it on the explorer.");
  }
  // The fees actually stamped (the AS event omits them): read back from the launch record.
  const L = await readContract(wagmiConfig, { chainId, address: launcher, abi, functionName: "getLaunch", args: [ev.token] });
  if (Number(L.creatorBuyBps) !== params.creatorBuyBps || Number(L.creatorSellBps) !== params.creatorSellBps) {
    throw new Error("Launch landed with different buy/sell fees; check it on the explorer.");
  }
  if (allocs.length) {
    const kept = parseEventLogs({ abi, eventName: "SupplyKeptAside", logs: mine });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were signed; check it on the explorer.`);
  }
  let bundled: ArcV4DynLaunchResult["bundled"] = null;
  if (bundle) {
    const shares = arcAsBundleShares(bundle.usdcAmounts, ev.initialTokensOut);
    bundled = bundle.recipients.map((r, i) => ({ recipient: getAddress(r), usdcIn: bundle.usdcAmounts[i], tokensOut: shares[i] }));
  }
  return {
    token: getAddress(ev.token), vault: getAddress(sp.vault), txHash: hash, initialTokensOut: ev.initialTokensOut,
    platformBuyBps: Number(L.platformBuyBps), platformSellBps: Number(L.platformSellBps),
    creatorBuyBps: Number(L.creatorBuyBps), creatorSellBps: Number(L.creatorSellBps), logoStripped: a.logoStripped, bundled,
  };
}

// The CLEAN USDC launcher (ArcV4LauncherClean): the launchAs flow (same params tuple, same ArcLaunched/TaxSplitSet/
// SupplyKeptAside events and getLaunch shape, same anti-snipe fields) EXCEPT launch/launchWithAllocations drop the
// trailing allowlist arg (the scanner-plain UniPadToken has no on-token allowlist). launchAndBundle is identical to AS.
async function launchClean(a: {
  launcher: Address; owner: Address; chainId: number; client: NonNullable<ReturnType<typeof getPublicClient>>;
  params: AsParams; allocs: ArcAllocation[]; permit: ArcAllocationPermit; buyTotal: bigint;
  bundle: { recipients: Address[]; usdcAmounts: bigint[] } | null; slippageBps: bigint; deadline: bigint; logoStripped: boolean; step: (s: string) => void;
}): Promise<ArcV4DynLaunchResult> {
  const { launcher, owner, chainId, client, params, allocs, permit, buyTotal, bundle, slippageBps, deadline, step } = a;
  const abi = arcV4LauncherCleanAbi;
  let hash: Hex;
  if (bundle) {
    step("Quoting the bundle…");
    const zeros = bundle.recipients.map(() => 0n);
    const quoted = await simulateContract(wagmiConfig, {
      chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle",
      args: [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, zeros, deadline],
    }).catch(bundleRevert);
    const quotedTotal = quoted.result[1];
    if (quotedTotal === 0n) throw new Error("The bundle buy would fill nothing.");
    const minTokensOut = bundle.usdcAmounts.map((u) => ((quotedTotal * u) / buyTotal) * (BPS - slippageBps) / BPS);
    const args = [params, allocs, permit, bundle.recipients, bundle.usdcAmounts, minTokensOut, deadline] as const;
    await simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args }).catch(bundleRevert);
    const gas = await gasFor(client, owner, launcher, encodeFunctionData({ abi, functionName: "launchAndBundle", args }));
    step("Confirm the launch in your wallet…");
    hash = await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchAndBundle", args, gas });
  } else {
    const withAllocs = allocs.length > 0;
    const simulate = (minOut: bigint) => withAllocs
      ? simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline] }).catch(asRevert)
      : simulateContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline] }).catch(asRevert);
    step("Quoting the launch…");
    const quoted = await simulate(0n);
    const quotedOut = quoted.result[1];
    if (buyTotal > 0n && quotedOut === 0n) throw new Error("The opening buy would fill nothing.");
    const minOut = buyTotal > 0n ? (quotedOut * (BPS - slippageBps) + BPS - 1n) / BPS : 0n;
    await simulate(minOut);
    const data = withAllocs
      ? encodeFunctionData({ abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline] })
      : encodeFunctionData({ abi, functionName: "launch", args: [params, buyTotal, minOut, deadline] });
    const gas = await gasFor(client, owner, launcher, data);
    step("Confirm the launch in your wallet…");
    hash = withAllocs
      ? await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launchWithAllocations", args: [params, allocs, permit, buyTotal, minOut, deadline], gas })
      : await writeContract(wagmiConfig, { chainId, account: owner, address: launcher, abi, functionName: "launch", args: [params, buyTotal, minOut, deadline], gas });
  }
  step("Waiting for the launch to land…");
  const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 1 });
  if (receipt.status !== "success") throw new Error(`The launch reverted: ${hash}`);
  const mine = receipt.logs.filter((l) => same(l.address, launcher));
  const launched = parseEventLogs({ abi, eventName: "ArcLaunched", logs: mine });
  const split = parseEventLogs({ abi, eventName: "TaxSplitSet", logs: mine });
  if (launched.length !== 1 || split.length !== 1) throw new Error("The launch landed without its fee config; check it on the explorer.");
  const ev = launched[0].args;
  const sp = split[0].args;
  if (!same(ev.creator, owner)) throw new Error("Launch landed but its event does not match; check it on the explorer.");
  if (Number(sp.holdersBps) !== params.holdersBps || Number(sp.creatorBps) !== params.creatorBps || Number(sp.marketingBps) !== params.marketingBps) {
    throw new Error("Launch landed with a different split; check it on the explorer.");
  }
  const L = await readContract(wagmiConfig, { chainId, address: launcher, abi, functionName: "getLaunch", args: [ev.token] });
  if (Number(L.creatorBuyBps) !== params.creatorBuyBps || Number(L.creatorSellBps) !== params.creatorSellBps) {
    throw new Error("Launch landed with different buy/sell fees; check it on the explorer.");
  }
  if (allocs.length) {
    const kept = parseEventLogs({ abi, eventName: "SupplyKeptAside", logs: mine });
    if (kept.length !== 1 || kept[0].args.totalBps !== arcAllocTotalBps(allocs)) throw new Error(`Launch ${hash} landed without the allocations that were signed; check it on the explorer.`);
  }
  let bundled: ArcV4DynLaunchResult["bundled"] = null;
  if (bundle) {
    const shares = arcAsBundleShares(bundle.usdcAmounts, ev.initialTokensOut);
    bundled = bundle.recipients.map((r, i) => ({ recipient: getAddress(r), usdcIn: bundle.usdcAmounts[i], tokensOut: shares[i] }));
  }
  return {
    token: getAddress(ev.token), vault: getAddress(sp.vault), txHash: hash, initialTokensOut: ev.initialTokensOut,
    platformBuyBps: Number(L.platformBuyBps), platformSellBps: Number(L.platformSellBps),
    creatorBuyBps: Number(L.creatorBuyBps), creatorSellBps: Number(L.creatorSellBps), logoStripped: a.logoStripped, bundled,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function asRevert(e: any): never {
  const s = String(e?.shortMessage ?? e?.message ?? e ?? "");
  if (/MinOpeningBuy/.test(s)) throw new Error("The opening buy is below the minimum opening buy you set.");
  if (/BadOpening/.test(s)) throw new Error("The anti-snipe opening premium (0-50%) or window (30 s - 3 days) is out of range.");
  throw e;
}
