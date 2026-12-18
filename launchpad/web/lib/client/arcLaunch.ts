import { encodeFunctionData, getAddress, keccak256, parseAbi, parseEventLogs, type Address, type Hex } from "viem";
import { getAccount, getBlock, getBytecode, getPublicClient, readContract, simulateContract, switchChain, waitForTransactionReceipt, writeContract } from "wagmi/actions";

import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, ARC_MAINNET_V3_FACTORY, ARC_MAINNET_V3_FEE_TIER, arcV3DeploymentFor, requireChain } from "@/lib/chains";
import { arcV3LauncherAbi } from "@/lib/generated/arcV3Launcher.abi";
import { routerAbi } from "@/lib/generated/router.abi";
import { lockerAbi } from "@/lib/generated/locker.abi";
import { stripOversizeLogo } from "@/lib/client/exec";
import { ARC_V3_TOTAL_SUPPLY, arcV3EncodeSqrtPrice, arcV3TickAtSqrtPrice } from "@/lib/arcV3Preparation";
import { arcCandidateSqrtPriceAtTick } from "@/lib/arcCandidatePreparation";
import { selectedArcV3ExecutionPolicy, validateArcV3ExecutionPolicy } from "@/lib/arcV3ExecutionPolicy";
import { createArcV3WalletReview, type ArcV3WalletReview } from "@/lib/arcV3WalletReview";
import { ARC_ALLOC_HARD_CAP_BPS, arcAllocationError, arcAllocTotalBps, type ArcAllocation, type ArcAllocationPermit } from "@/lib/arcAllocations";

const USDC_ABI = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
]);
const FACTORY_ABI = parseAbi([
  "function feeAmountTickSpacing(uint24) view returns (int24)",
  "function getPool(address,address,uint24) view returns (address)",
]);
const ZERO = "0x0000000000000000000000000000000000000000";
const BPS = 10_000n;
const UINT256_MAX = (1n << 256n) - 1n;
const NATIVE_SCALE = 10n ** 12n;
const MIN_LOCK = 90 * 86400;
// Conservative pre-approval budget, then a bounded, buffered estimate for each real call.
// Arc gas and ERC-20 USDC are two views of ONE balance, never two sources of funds.
const MAX_LAUNCH_GAS = 15_000_000n;
const MAX_APPROVAL_GAS = 150_000n;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const now = () => BigInt(Math.floor(Date.now() / 1000));

function address(value: string): Address {
  const result = getAddress(value);
  if (result === ZERO) throw new Error("Arc deployment contains a zero address.");
  return result;
}

function uint(value: unknown, label: string): bigint {
  if (typeof value !== "bigint" || value < 0n || value > UINT256_MAX) throw new Error(`Invalid Arc ${label}.`);
  return value;
}

function usdcUnits(value: string, label: string): bigint {
  // parseUnits rounds excess precision. Reject it BEFORE any wallet interaction instead.
  if (typeof value !== "string" || value.length > 85 || !/^(?:0|[1-9]\d*)(?:\.\d{1,6})?$/.test(value)) {
    throw new Error(`${label} must be a nonnegative USDC amount with at most 6 decimals.`);
  }
  const [whole, fraction = ""] = value.split(".");
  return uint(BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0")), `${label} amount`);
}

type ArcLaunchParams = {
  name: string; symbol: string; metadataURI: string;
  taxBps: number; launchTaxBps: number; launchTaxDuration: number;
  lpMode: 0 | 1; lockDuration: number;
  startMarketCapUsdc?: string; endMarketCapUsdc?: string; initialBuyUsdc?: string;
  slippageBps?: number;
  /** Supply kept aside (launchWithAllocations). Empty/absent = the plain `launch`. */
  allocations?: ArcAllocation[];
  /** Fetches the passkey-gated permit right before signing; not called for the launcher owner. */
  fetchAllocationPermit?: (q: { launcher: Address; creator: Address; allocations: ArcAllocation[]; name: string; symbol: string; deadline: bigint }) => Promise<ArcAllocationPermit>;
};

function validateBothRanges(start: bigint, end: bigint) {
  // CREATE ordering is not known yet and can change before inclusion. Neither ordering
  // may collapse after the actual Solidity floor-sqrt, floor-tick and spacing alignment.
  for (const token0 of [true, false]) {
    const tick = (cap: bigint) => arcV3TickAtSqrtPrice(token0
      ? arcV3EncodeSqrtPrice(cap, ARC_V3_TOTAL_SUPPLY)
      : arcV3EncodeSqrtPrice(ARC_V3_TOTAL_SUPPLY, cap));
    const startTick = tick(start); const endTick = tick(end);
    const lower = Math.floor((token0 ? startTick : endTick) / 200) * 200;
    const upper = Math.ceil((token0 ? endTick : startTick) / 200) * 200;
    if (lower >= upper || lower < -887272 || upper > 887272) throw new Error("Arc caps produce an empty or invalid source-aligned V3 range; widen the range before signing.");
    const sqrtLower = arcCandidateSqrtPriceAtTick(lower); const sqrtUpper = arcCandidateSqrtPriceAtTick(upper);
    const q96 = 1n << 96n;
    const liquidity = token0
      ? ARC_V3_TOTAL_SUPPLY * (sqrtLower * sqrtUpper / q96) / (sqrtUpper - sqrtLower)
      : ARC_V3_TOTAL_SUPPLY * q96 / (sqrtUpper - sqrtLower);
    if (liquidity <= 0n || liquidity >= 1n << 128n) throw new Error("Arc caps cannot seed a positive uint128 V3 liquidity position.");
  }
}

function validated(p: ArcLaunchParams) {
  if (!p || typeof p.name !== "string" || typeof p.symbol !== "string" || typeof p.metadataURI !== "string") throw new Error("Token name, symbol and metadata must be strings.");
  if (!p.name || p.name !== p.name.trim() || new TextEncoder().encode(p.name).length > 128 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(p.name)) throw new Error("Token name must contain 1–128 bytes without outer whitespace or control characters.");
  if (!/^[A-Za-z0-9]{1,16}$/.test(p.symbol)) throw new Error("Token symbol must contain 1–16 letters or digits.");
  if (p.metadataURI.length > 64_000 || new TextEncoder().encode(p.metadataURI).length > 64_000 || /[\u0000-\u001f\u007f\uD800-\uDFFF]/u.test(p.metadataURI) || stripOversizeLogo(p.metadataURI).logoStripped) throw new Error("Token metadata or logo is too large or contains control characters; edit the draft before signing.");
  const startMarketCapUsdc = usdcUnits(p.startMarketCapUsdc === undefined ? "3000" : p.startMarketCapUsdc, "Start market cap");
  const endMarketCapUsdc = usdcUnits(p.endMarketCapUsdc === undefined ? "69000" : p.endMarketCapUsdc, "End market cap");
  const initialBuyUsdc = usdcUnits(p.initialBuyUsdc === undefined ? "40" : p.initialBuyUsdc, "Opening buy");
  if (startMarketCapUsdc < 100_000_000n) throw new Error("Start market cap must be at least 100 USDC.");
  if (endMarketCapUsdc <= startMarketCapUsdc || endMarketCapUsdc > 10_000_000_000_000_000n) throw new Error("End market cap must exceed the start and be at most 10 billion USDC.");
  if (!Number.isInteger(p.taxBps) || p.taxBps < 0 || p.taxBps > 200) throw new Error("Arc creator tax must be between 0% and 2%.");
  if (!Number.isInteger(p.launchTaxBps) || p.launchTaxBps < 0 || p.launchTaxBps > 3000 || (p.launchTaxBps !== 0 && p.launchTaxBps < p.taxBps)) throw new Error("Arc launch tax must be 0–30% and cannot be below creator tax when enabled.");
  if (!Number.isInteger(p.launchTaxDuration) || p.launchTaxDuration < 0 || p.launchTaxDuration > 7 * 86400 || (p.launchTaxBps > p.taxBps) !== (p.launchTaxDuration > 0)) throw new Error("An elevated Arc launch tax needs a duration of at most 7 days.");
  if (p.lpMode !== 0 && p.lpMode !== 1) throw new Error("Arc LP mode must be lock or burn.");
  if (!Number.isInteger(p.lockDuration) || p.lockDuration < 0 || p.lockDuration > 0xffff_ffff || (p.lpMode === 0 && p.lockDuration < MIN_LOCK) || (p.lpMode === 1 && p.lockDuration !== 0)) throw new Error("Locked LP requires at least 90 days; burned LP must have zero lock duration.");
  const slippageBps = p.slippageBps === undefined ? 200 : p.slippageBps;
  if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 5000) throw new Error("Arc slippage must be a whole number between 0 and 5000 basis points.");
  validateBothRanges(startMarketCapUsdc, endMarketCapUsdc);
  return { params: { name: p.name, symbol: p.symbol, metadataURI: p.metadataURI, taxBps: p.taxBps, launchTaxBps: p.launchTaxBps,
    launchTaxDuration: p.launchTaxDuration, lpMode: p.lpMode, lockDuration: p.lockDuration,
    startMarketCapUsdc, endMarketCapUsdc }, initialBuyUsdc, slippageBps };
}

type ArcLaunchResult = {
  token: Address; pool: Address; txHash: Hex; initialTokensOut: bigint; minTokensOut: bigint;
  creationFeeUsdc: bigint; logoStripped: boolean;
};
type SubmittedTransactions = { approvals: Hex[]; launch?: Hex; pendingWrite?: "approval" | "launch" };

/** Recovery context survives any RPC/wallet/receipt failure AFTER a submission.
 * A failure is not evidence that a submitted launch did not mine. Never auto-resend it. */
export class ArcV3LaunchError extends Error {
  readonly approvalTxHashes: readonly Hex[];
  readonly launchTxHash: Hex | undefined;
  readonly unknownSubmission: "approval" | "launch" | null;
  constructor(error: unknown, submitted: SubmittedTransactions) {
    const reason = error instanceof Error ? error.message.slice(0, 300) : "Arc launch could not be verified.";
    const recovery = submitted.launch
      ? `Launch submitted: ${submitted.launch}. Verify its receipt before retrying; do not submit a duplicate launch.`
      : submitted.approvals.length
        ? `Approval transaction(s): ${submitted.approvals.join(", ")}. An allowance may remain; verify the receipts and revoke unused allowance before retrying.`
        : "";
    const unknown = submitted.pendingWrite
      ? `An Arc ${submitted.pendingWrite} wallet request was invoked but no valid transaction hash was returned. Submission status is unknown. Check wallet activity and chain receipts before retrying; do not submit a duplicate.`
      : "";
    super([reason, recovery, unknown].filter(Boolean).join(" "));
    this.name = "ArcV3LaunchError";
    this.approvalTxHashes = Object.freeze([...submitted.approvals]);
    this.launchTxHash = submitted.launch;
    this.unknownSubmission = submitted.pendingWrite ?? null;
  }
}

/** Inactive without an explicitly source-selected review record. Exact expected runtime,
 * ownership and economics pins supplement continuity; they do not perform an audit. */
export async function launchArcV3Client(chainKey: string, p: ArcLaunchParams, review?: (request: ArcV3WalletReview) => Promise<boolean>, signal?: AbortSignal): Promise<ArcLaunchResult> {
  const submitted: SubmittedTransactions = { approvals: [] };
  try { return await executeArcV3Launch(chainKey, p, submitted, review, signal); }
  catch (error) {
    if (submitted.approvals.length || submitted.launch || submitted.pendingWrite) throw new ArcV3LaunchError(error, submitted);
    throw error;
  }
}

async function executeArcV3Launch(chainKey: string, p: ArcLaunchParams, submitted: SubmittedTransactions, review?: (request: ArcV3WalletReview) => Promise<boolean>, signal?: AbortSignal): Promise<ArcLaunchResult> {
  const requireActive = () => { if (signal?.aborted) throw new Error("Arc wallet workflow cancelled. Any already-open wallet request must be checked in the wallet."); };
  const transactionHash = (value: unknown): Hex => {
    if (typeof value !== "string" || !/^0x[0-9a-f]{64}$/i.test(value) || /^0x0{64}$/i.test(value)) throw new Error("Arc wallet did not return a valid transaction hash.");
    return value as Hex;
  };
  requireActive();
  const { params, initialBuyUsdc, slippageBps } = validated(p);
  const deployment = arcV3DeploymentFor(requireChain(chainKey));
  if (!deployment) throw new Error("Arc Mainnet is not activated: verified launcher and router addresses are still required.");
  if (deployment.chainId !== ARC_MAINNET_CHAIN_ID || !same(deployment.factory, ARC_MAINNET_V3_FACTORY) || !same(deployment.usdc, ARC_MAINNET_USDC) || deployment.feeTier !== ARC_MAINNET_V3_FEE_TIER) throw new Error("Refusing an Arc launch with noncanonical deployment identity.");
  const selectedPolicy = selectedArcV3ExecutionPolicy();
  if (!selectedPolicy) throw new Error("Arc Mainnet is not activated: no reviewed local execution policy is selected.");
  // A detached immutable snapshot prevents a caller retaining a reference from changing
  // the policy while the user is reviewing a wallet request. No parameter can inject it.
  const policy = validateArcV3ExecutionPolicy(selectedPolicy);
  if (typeof review !== "function") throw new Error("Arc launch requires an explicit per-transaction wallet review.");
  const policyFingerprint = JSON.stringify(policy);
  const requireSelectedPolicy = () => {
    const current = selectedArcV3ExecutionPolicy();
    if (!current || JSON.stringify(validateArcV3ExecutionPolicy(current)) !== policyFingerprint) throw new Error("Arc reviewed execution policy changed; restart the review before signing.");
  };
  const chainId: number = ARC_MAINNET_CHAIN_ID;
  const launcher = address(deployment.launcher); const router = address(deployment.router);
  const usdc = address(deployment.usdc); const factory = address(deployment.factory);
  if (new Set([launcher, router, usdc, factory].map(x => x.toLowerCase())).size !== 4) throw new Error("Arc deployment addresses overlap.");
  if (!same(launcher, policy.pins.launcher.address) || !same(router, policy.pins.router.address) || !same(usdc, policy.pins.usdc.address) || !same(factory, policy.pins.factory.address)) throw new Error("Arc deployment does not match the reviewed execution policy addresses.");
  requireActive();
  const client = getPublicClient(wagmiConfig, { chainId });
  if (!client) throw new Error("Arc has no configured public client.");
  const requireRpcChain = async () => {
    const id = await client.request({ method: "eth_chainId" });
    if (typeof id !== "string" || !/^0x[0-9a-f]+$/i.test(id) || BigInt(id) !== BigInt(chainId)) throw new Error("Arc RPC returned the wrong raw chain ID.");
  };
  await requireRpcChain();
  requireActive();
  const initial = getAccount(wagmiConfig);
  if (!initial.address || !initial.connector) throw new Error("Connect a wallet first.");
  const owner = address(initial.address); const connectorUid = initial.connector.uid;
  requireActive();
  const provider = await initial.connector.getProvider({ chainId }) as { request?: (args: { method: string }) => Promise<unknown> };
  requireActive();
  if (!provider || typeof provider.request !== "function") throw new Error("Wallet cannot verify its raw network and account.");
  const rawChain = () => { requireActive(); return provider.request!({ method: "eth_chainId" }); };
  const walletChain = await rawChain();
  if (typeof walletChain !== "string" || !/^0x[0-9a-f]+$/i.test(walletChain)) throw new Error("Wallet returned an invalid raw chain ID.");
  if (BigInt(walletChain) !== BigInt(chainId) || initial.chainId !== chainId) { requireActive(); await switchChain(wagmiConfig, { chainId, connector: initial.connector }); }
  const identity = async () => {
    requireActive();
    const [id, accounts] = await Promise.all([rawChain(), provider.request!({ method: "eth_accounts" }), requireRpcChain()]);
    requireActive();
    const current = getAccount(wagmiConfig);
    if (typeof id !== "string" || !/^0x[0-9a-f]+$/i.test(id) || BigInt(id) !== BigInt(chainId) || !Array.isArray(accounts) || typeof accounts[0] !== "string" || !same(accounts[0], owner) || !current.address || !same(current.address, owner) || current.chainId !== chainId || current.connector?.uid !== connectorUid) throw new Error("Wallet account, connector or network changed. If a transaction was submitted, check its receipt before retrying.");
  };
  await identity();
  type Head = { number: bigint; hash: Hex; timestamp: bigint };
  const head = async (): Promise<Head> => {
    const block = await getBlock(wagmiConfig, { chainId, blockTag: "latest" });
    if (typeof block.number !== "bigint" || block.number < 0n || !block.hash || !/^0x[0-9a-f]{64}$/i.test(block.hash) || typeof block.timestamp !== "bigint" || block.timestamp + 180n < now() || block.timestamp > now() + 30n) throw new Error("Arc RPC is stale or returned an invalid block.");
    return { number: block.number, hash: block.hash, timestamp: block.timestamp };
  };
  const continuity = async (block: Head) => {
    const sameBlock = await getBlock(wagmiConfig, { chainId, blockNumber: block.number });
    if (sameBlock.number !== block.number || sameBlock.hash !== block.hash || sameBlock.timestamp !== block.timestamp) throw new Error("Arc block continuity changed; refresh before retrying.");
    await identity();
  };
  const codeHash = async (target: Address, blockNumber: bigint) => {
    const code = await getBytecode(wagmiConfig, { chainId, address: target, blockNumber });
    if (!code || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) throw new Error("Arc deployment bytecode is missing or malformed.");
    return keccak256(code);
  };
  let baseline: string | undefined;
  let previous: Head | undefined;
  const checkpoint = async () => {
    await identity();
    if (previous) await continuity(previous);
    const block = await head(); const blockNumber = block.number;
    if (previous && blockNumber < previous.number) throw new Error("Arc RPC head moved backwards.");
    const common = { chainId, blockNumber };
    const [lf, lu, lr, tier, treasury, tradeFee, tokenFee, creationFee, lockerValue, launcherMin, launcherOwner, launcherPendingOwner, rf, rb, rt, rl, rr, rfee, sellVersion, decimals, tickSpacing, codes] = await Promise.all([
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "factory" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "usdc" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "router" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "FEE_TIER" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "feeRecipient" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "tradeFeeBps" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "tokenFeeBps" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "creationFeeUsdc" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "locker" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "MIN_LOCK" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "owner" }),
      readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "pendingOwner" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "factory" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "base" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "feeTier" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "launchpad" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "platformRecipient" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "platformFeeBps" }),
      readContract(wagmiConfig, { ...common, address: router, abi: routerAbi, functionName: "SELL_TAX_POLICY_VERSION" }),
      readContract(wagmiConfig, { ...common, address: usdc, abi: USDC_ABI, functionName: "decimals" }),
      readContract(wagmiConfig, { ...common, address: factory, abi: FACTORY_ABI, functionName: "feeAmountTickSpacing", args: [deployment.feeTier] }),
      Promise.all([launcher, router, usdc, factory, policy.pins.library.address].map(target => codeHash(target, blockNumber))),
    ]);
    const locker = address(lockerValue); address(treasury);
    if ([launcher, router, usdc, factory].some(target => same(target, locker))) throw new Error("Arc locker address overlaps another component.");
    const [lp, recipient, creatorFee, principalVersion, lockerMin, lockerOwner, lockerPendingOwner, lockerCode] = await Promise.all([
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "launchpad" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "protocolFeeRecipient" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "creatorFeeBps" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "PRINCIPAL_ROUTING_VERSION" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "MIN_LOCK" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "owner" }),
      readContract(wagmiConfig, { ...common, address: locker, abi: lockerAbi, functionName: "pendingOwner" }),
      codeHash(locker, blockNumber),
    ]);
    if (!same(lf, factory) || !same(lu, usdc) || !same(lr, router) || tier !== deployment.feeTier || !same(rf, factory) || !same(rb, usdc) || rt !== deployment.feeTier || !same(rl, launcher) || !same(rr, treasury) || rfee !== tradeFee || !Number.isInteger(tradeFee) || tradeFee < 0 || tradeFee > 100 || !Number.isInteger(tokenFee) || tokenFee < 0 || tokenFee > 200 || decimals !== 6 || tickSpacing !== 200 || !same(lp, launcher) || !same(recipient, treasury) || !Number.isInteger(creatorFee) || creatorFee < 0 || creatorFee > 10000 || sellVersion !== 2n || principalVersion !== 2n || launcherMin !== BigInt(MIN_LOCK) || lockerMin !== BigInt(MIN_LOCK)) throw new Error("Arc deployment wiring, fee settings or safety policy versions do not match.");
    const creationFeeUsdc = uint(creationFee, "creation fee");
    const fingerprint = JSON.stringify([codes, lockerCode, locker, launcherOwner, launcherPendingOwner, lockerOwner, lockerPendingOwner, treasury, tradeFee, tokenFee, creatorFee, creationFeeUsdc.toString()]);
    if (baseline !== undefined && fingerprint !== baseline) throw new Error("Arc deployment code or fee policy changed during launch.");
    const expectedCodes = [policy.pins.launcher, policy.pins.router, policy.pins.usdc, policy.pins.factory, policy.pins.library].map(pin => pin.runtimeHash);
    if (codes.some((hash, i) => !same(hash, expectedCodes[i])) || !same(lockerCode, policy.pins.locker.runtimeHash) || !same(locker, policy.pins.locker.address)) throw new Error("Arc deployment bytecode does not match reviewed runtime pins.");
    if (!same(launcherOwner, policy.ownership.launcherOwner) || !same(lockerOwner, policy.ownership.lockerOwner) || !same(launcherPendingOwner, ZERO) || !same(lockerPendingOwner, ZERO)) throw new Error("Arc ownership is not the accepted reviewed ownership policy.");
    if (!same(treasury, policy.economics.feeRecipient) || tradeFee !== policy.economics.tradeFeeBps || tokenFee !== policy.economics.tokenFeeBps || creatorFee !== policy.economics.creatorLpFeeBps || creationFeeUsdc !== BigInt(policy.economics.creationFeeUsdcRaw)) throw new Error("Arc fee settings do not match the reviewed economics policy.");
    await continuity(block); baseline = fingerprint; previous = block;
    return { block, creationFeeUsdc, locker };
  };
  const first = await checkpoint(); const creationFeeUsdc = first.creationFeeUsdc;
  const confirmReview = async (request: ArcV3WalletReview, block: Head, verifyFresh: (block: Head) => Promise<void>) => {
    if (await review(request) !== true) throw new Error("Arc wallet review cancelled; no transaction was requested for this step.");
    requireSelectedPolicy();
    // A user may leave the review open while governance or bytecode changes. Verify a
    // fresh pinned checkpoint as well as the quote's original canonical block.
    const fresh = await checkpoint();
    await verifyFresh(fresh.block);
    await continuity(fresh.block);
    await continuity(block);
    requireSelectedPolicy();
    if (now() >= BigInt(request.expiresAt)) throw new Error("Arc wallet review expired; refresh before signing.");
  };
  const totalUsdc = uint(initialBuyUsdc + creationFeeUsdc, "total USDC");
  const allowanceAt = (blockNumber: bigint) => readContract(wagmiConfig, { chainId, blockNumber, address: usdc, abi: USDC_ABI, functionName: "allowance", args: [owner, launcher] });
  const budget = async (block: Head, gas: bigint, reviewedFees?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => {
    const [rawBalance, native, fees] = await Promise.all([
      readContract(wagmiConfig, { chainId, blockNumber: block.number, address: usdc, abi: USDC_ABI, functionName: "balanceOf", args: [owner] }),
      client.getBalance({ address: owner, blockNumber: block.number }),
      // After a user review, fund the exact gas-price cap they saw. Never replace
      // that cap with a new estimate without another explicit confirmation.
      reviewedFees ?? client.estimateFeesPerGas({ type: "eip1559" }),
    ]);
    const balance = uint(rawBalance, "USDC balance"); uint(native, "native balance");
    const maxFeePerGas = uint(fees.maxFeePerGas, "maximum gas fee"); const maxPriorityFeePerGas = uint(fees.maxPriorityFeePerGas, "priority gas fee");
    if (maxFeePerGas === 0n || maxPriorityFeePerGas > maxFeePerGas) throw new Error("Arc gas fee estimate is invalid.");
    if (native / NATIVE_SCALE !== balance) throw new Error("Arc native and ERC-20 USDC views disagree at the pinned block.");
    if (balance < totalUsdc || native < totalUsdc * NATIVE_SCALE + gas * maxFeePerGas) throw new Error("Not enough shared Arc USDC for the opening buy, creation fee and gas reserve.");
    await continuity(block);
    return { maxFeePerGas, maxPriorityFeePerGas };
  };
  const checkedReceipt = async (hash: Hex, target: Address) => {
    requireActive();
    const receipt = await waitForTransactionReceipt(wagmiConfig, { chainId, hash, confirmations: 2 });
    await identity();
    if (receipt.status !== "success" || receipt.transactionHash !== hash || !same(receipt.from, owner) || !receipt.to || !same(receipt.to, target)) throw new Error("Arc transaction reverted, was replaced, or has an unexpected sender/recipient. Check its receipt before retrying.");
    const block = await getBlock(wagmiConfig, { chainId, blockNumber: receipt.blockNumber });
    if (block.hash !== receipt.blockHash || block.number !== receipt.blockNumber || !block.hash) throw new Error("Arc transaction receipt is no longer on the observed canonical block.");
    return { receipt, block: { number: block.number, hash: block.hash, timestamp: block.timestamp } };
  };
  let allowance = uint(await allowanceAt(first.block.number), "USDC allowance");
  const steps = allowance === totalUsdc ? [] : [...(allowance > 0n ? [0n] : []), ...(totalUsdc > 0n ? [totalUsdc] : [])];
  for (let i = 0; i < steps.length; i++) {
    const { block } = await checkpoint();
    if (uint(await allowanceAt(block.number), "USDC allowance") !== allowance) throw new Error("Arc USDC allowance changed before approval.");
    const amount = steps[i]; const args = [launcher, amount] as const;
    const fee = await budget(block, MAX_LAUNCH_GAS + MAX_APPROVAL_GAS * BigInt(steps.length - i));
    const approval = await simulateContract(wagmiConfig, { chainId, blockNumber: block.number, account: owner, address: usdc, abi: USDC_ABI, functionName: "approve", args });
    if (approval.result !== true) throw new Error("Arc USDC approval simulation did not return true.");
    const data = encodeFunctionData({ abi: USDC_ABI, functionName: "approve", args });
    const estimate = uint(await client.estimateGas({ account: owner, blockNumber: block.number, to: usdc, data, ...fee }), "approval gas estimate");
    const gas = (estimate * 125n + 99n) / 100n;
    if (gas === 0n || gas > MAX_APPROVAL_GAS) throw new Error("Arc approval gas exceeds its safety budget.");
    await continuity(block);
    if (now() > block.timestamp + 180n) throw new Error("Arc approval preflight expired; refresh before signing.");
    await confirmReview(createArcV3WalletReview({ kind: "approval", account: owner, to: usdc, data, gas, ...fee, block, expiresAt: block.timestamp + 180n, policy }), block, async fresh => {
      if (uint(await allowanceAt(fresh.number), "USDC allowance") !== allowance) throw new Error("Arc USDC allowance changed during wallet review; refresh before signing.");
      await budget(fresh, MAX_LAUNCH_GAS + MAX_APPROVAL_GAS * BigInt(steps.length - i), fee);
      const simulation = await simulateContract(wagmiConfig, { chainId, blockNumber: fresh.number, account: owner, address: usdc, abi: USDC_ABI, functionName: "approve", args });
      if (simulation.result !== true) throw new Error("Arc USDC approval simulation did not return true after wallet review.");
      const freshEstimate = uint(await client.estimateGas({ account: owner, blockNumber: fresh.number, to: usdc, data, ...fee }), "approval gas estimate");
      if (freshEstimate === 0n || (freshEstimate * 125n + 99n) / 100n > gas) throw new Error("Arc reviewed approval gas is no longer sufficient; refresh before signing.");
    });
    requireActive();
    // Invocation can submit even if the wallet transport loses its response. Mark
    // ambiguity BEFORE awaiting; cancellation cannot retract an open wallet prompt.
    submitted.pendingWrite = "approval";
    const hash = transactionHash(await writeContract(wagmiConfig, { chainId, connector: initial.connector, account: owner, address: usdc, abi: USDC_ABI, functionName: "approve", args, gas, ...fee }));
    submitted.approvals.push(hash);
    submitted.pendingWrite = undefined;
    const { block: mined } = await checkedReceipt(hash, usdc);
    allowance = uint(await allowanceAt(mined.number), "USDC allowance");
    if (allowance !== amount) throw new Error("Arc approval receipt did not establish the exact requested allowance.");
    await continuity(mined);
  }
  const { block } = await checkpoint();
  if (uint(await allowanceAt(block.number), "USDC allowance") !== totalUsdc) throw new Error("Arc launch requires the exact USDC allowance.");
  const deadline = now() + 20n * 60n;
  // Supply kept aside: checked against the launcher's own live cap and plumbing, then the
  // passkey-gated permit is fetched only now, right before the quote that has to carry it.
  const allocs = p.allocations ?? [];
  const allocTotal = arcAllocTotalBps(allocs);
  let permit: ArcAllocationPermit = { salt: `0x${"0".repeat(64)}`, nonce: 0n, deadline: 0n, signature: "0x" };
  if (allocs.length) {
    const at = { chainId, blockNumber: block.number };
    const [capValue, launcherOwnerNow, vaultValue] = await Promise.all([
      readContract(wagmiConfig, { ...at, address: launcher, abi: arcV3LauncherAbi, functionName: "allocCapBps" }),
      readContract(wagmiConfig, { ...at, address: launcher, abi: arcV3LauncherAbi, functionName: "owner" }),
      readContract(wagmiConfig, { ...at, address: launcher, abi: arcV3LauncherAbi, functionName: "allocVault" }),
    ]);
    const ownerLaunch = same(launcherOwnerNow, owner);
    const why = arcAllocationError(allocs, block.timestamp, ownerLaunch ? ARC_ALLOC_HARD_CAP_BPS : Number(capValue), [launcher, router, usdc, first.locker, address(vaultValue), policy.economics.feeRecipient]);
    if (why) throw new Error(why);
    if (!ownerLaunch) {
      if (typeof p.fetchAllocationPermit !== "function") throw new Error("Keeping supply aside needs the passkey permit.");
      requireActive();
      permit = await p.fetchAllocationPermit({ launcher, creator: owner, allocations: allocs, name: params.name, symbol: params.symbol, deadline });
      requireActive();
      if (permit.deadline !== deadline) throw new Error("The allocation permit does not match this launch; refresh before signing.");
    }
  }
  const simulateLaunch = (blockNumber: bigint, minOut: bigint) => allocs.length
    ? simulateContract(wagmiConfig, { chainId, blockNumber, account: owner, address: launcher, abi: arcV3LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minOut, deadline] })
    : simulateContract(wagmiConfig, { chainId, blockNumber, account: owner, address: launcher, abi: arcV3LauncherAbi, functionName: "launch", args: [params, initialBuyUsdc, minOut, deadline] });
  const quote = await simulateLaunch(block.number, 0n);
  const [predictedToken, predictedPool, output] = quote.result;
  address(predictedToken); address(predictedPool); const quotedTokensOut = uint(output, "quoted token output");
  if (same(predictedToken, predictedPool) || same(predictedToken, usdc) || (initialBuyUsdc === 0n ? quotedTokensOut !== 0n : quotedTokensOut === 0n)) throw new Error("Arc opening-buy simulation returned inconsistent output.");
  // Ceiling rounding never weakens the requested tolerance or erases dust protection.
  const minTokensOut = (quotedTokensOut * (BPS - BigInt(slippageBps)) + BPS - 1n) / BPS;
  const args = [params, initialBuyUsdc, minTokensOut, deadline] as const;
  const protectedCall = await simulateLaunch(block.number, minTokensOut);
  if (!same(protectedCall.result[0], predictedToken) || !same(protectedCall.result[1], predictedPool) || uint(protectedCall.result[2], "protected token output") !== quotedTokensOut || protectedCall.result[2] < minTokensOut) throw new Error("Arc protected simulation changed its token, pool or minimum output.");
  const data = allocs.length
    ? encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minTokensOut, deadline] })
    : encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launch", args });
  const estimate = uint(await client.estimateGas({ account: owner, blockNumber: block.number, to: launcher, data }), "launch gas estimate");
  const gas = (estimate * 125n + 99n) / 100n;
  if (gas === 0n || gas > MAX_LAUNCH_GAS) throw new Error("Arc launch gas exceeds its safety budget.");
  const fee = await budget(block, gas);
  if (now() > block.timestamp + 180n || now() + 60n >= deadline) throw new Error("Arc launch quote expired; refresh before signing.");
  await continuity(block);
  const expiresAt = block.timestamp + 180n < deadline - 60n ? block.timestamp + 180n : deadline - 60n;
  await confirmReview(createArcV3WalletReview({ kind: "launch", account: owner, to: launcher, data, gas, ...fee, block, expiresAt, policy, quotedTokensOut }), block, async fresh => {
    if (uint(await allowanceAt(fresh.number), "USDC allowance") !== totalUsdc) throw new Error("Arc launch allowance changed during wallet review; refresh before signing.");
    await budget(fresh, gas, fee);
    const simulation = await simulateLaunch(fresh.number, minTokensOut);
    if (!same(simulation.result[0], predictedToken) || !same(simulation.result[1], predictedPool) || uint(simulation.result[2], "reviewed token output") !== quotedTokensOut) throw new Error("Arc protected quote changed during wallet review; refresh before signing.");
    const freshEstimate = uint(await client.estimateGas({ account: owner, blockNumber: fresh.number, to: launcher, data, ...fee }), "launch gas estimate");
    if (freshEstimate === 0n || (freshEstimate * 125n + 99n) / 100n > gas) throw new Error("Arc reviewed launch gas is no longer sufficient; refresh before signing.");
  });
  requireActive();
  submitted.pendingWrite = "launch";
  const hash = transactionHash(await (allocs.length
    ? writeContract(wagmiConfig, { chainId, connector: initial.connector, account: owner, address: launcher, abi: arcV3LauncherAbi, functionName: "launchWithAllocations", args: [params, allocs, permit, initialBuyUsdc, minTokensOut, deadline], gas, ...fee })
    : writeContract(wagmiConfig, { chainId, connector: initial.connector, account: owner, address: launcher, abi: arcV3LauncherAbi, functionName: "launch", args, gas, ...fee })));
  submitted.launch = hash;
  submitted.pendingWrite = undefined;
  const { receipt, block: mined } = await checkedReceipt(hash, launcher);
  const events = parseEventLogs({ abi: arcV3LauncherAbi, eventName: "ArcLaunched", strict: true, logs: receipt.logs.filter(log => same(log.address, launcher)) });
  if (events.length !== 1) throw new Error("Arc launch receipt must contain exactly one event from the configured launcher.");
  const e = events[0].args; const token = address(e.token); const pool = address(e.pool);
  // CREATE addresses can legitimately change between simulation and inclusion if another
  // user launches first. Authenticate the mined addresses against the own registry instead.
  if (!same(e.creator, owner) || same(token, pool) || same(token, usdc) || e.name !== params.name || e.symbol !== params.symbol || e.metadataURI !== params.metadataURI || e.startMarketCapUsdc !== params.startMarketCapUsdc || e.endMarketCapUsdc !== params.endMarketCapUsdc || e.initialBuyUsdc !== initialBuyUsdc || e.lpMode !== params.lpMode || e.initialTokensOut < minTokensOut || (initialBuyUsdc === 0n && e.initialTokensOut !== 0n) || e.tickLower >= e.tickUpper || e.tickLower < -887272 || e.tickUpper > 887272 || (params.lpMode === 1 ? e.unlockTime !== 0n : e.unlockTime !== mined.timestamp + BigInt(params.lockDuration))) throw new Error("Arc launch event does not match the submitted launch or minimum output.");
  const common = { chainId, blockNumber: mined.number };
  const [canonical, registered, remaining, poolCode, tokenCode] = await Promise.all([
    readContract(wagmiConfig, { ...common, address: factory, abi: FACTORY_ABI, functionName: "getPool", args: [token, usdc, deployment.feeTier] }),
    readContract(wagmiConfig, { ...common, address: launcher, abi: arcV3LauncherAbi, functionName: "getLaunch", args: [token] }),
    allowanceAt(mined.number), codeHash(pool, mined.number), codeHash(token, mined.number),
  ]);
  if (!poolCode || !tokenCode || !same(canonical, pool) || !same(registered.creator, owner) || !same(registered.pool, pool) || registered.lpMode !== params.lpMode || registered.tickLower !== e.tickLower || registered.tickUpper !== e.tickUpper || registered.unlockTime !== e.unlockTime || registered.createdAt !== mined.timestamp || registered.startMarketCapUsdc !== params.startMarketCapUsdc || registered.endMarketCapUsdc !== params.endMarketCapUsdc || registered.initialBuyUsdc !== initialBuyUsdc || remaining !== 0n || Number(registered.allocatedBps ?? 0) !== allocTotal) throw new Error("Arc launch registry, canonical pool or consumed allowance does not match the receipt.");
  if (allocs.length) {
    const kept = parseEventLogs({ abi: arcV3LauncherAbi, eventName: "SupplyKeptAside", strict: true, logs: receipt.logs.filter(log => same(log.address, launcher)) });
    if (kept.length !== 1 || !same(kept[0].args.token, token) || kept[0].args.totalBps !== allocTotal || kept[0].args.count !== BigInt(allocs.length)) throw new Error("Arc launch receipt does not show the allocations that were signed.");
  }
  await continuity(mined);
  return { token, pool, txHash: hash, initialTokensOut: e.initialTokensOut, minTokensOut, creationFeeUsdc, logoStripped: false };
}
