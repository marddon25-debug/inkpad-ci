import { decodeFunctionData, encodeFunctionData, getAddress, keccak256, parseAbi, stringToHex, type Address, type Hex } from "viem";
import { arcV3LauncherAbi } from "./generated/arcV3Launcher.abi";
import { validateArcV3ExecutionPolicy, type ArcV3ExecutionPolicy } from "./arcV3ExecutionPolicy";

const APPROVE_ABI = parseAbi(["function approve(address spender,uint256 amount) returns (bool)"]);
const U256 = (1n << 256n) - 1n;
const DOMAIN = "0xvault.arc-v3-wallet-review.v1";
type ReadonlyDeep<T> = T extends object ? { readonly [K in keyof T]: ReadonlyDeep<T[K]> } : T;
export type ArcV3WalletReview = ReadonlyDeep<{
  schemaVersion: 1;
  kind: "approval" | "launch";
  fingerprint: Hex;
  fingerprintIsAuthorization: false;
  chainId: 5042;
  account: Address;
  to: Address;
  data: Hex;
  value: "0";
  gasLimitRaw: string;
  maxFeePerGasRaw: string;
  maxPriorityFeePerGasRaw: string;
  maximumNetworkFeeNativeRaw: string;
  expiresAt: string;
  block: { number: string; hash: Hex; timestamp: string };
  policy: { reviewId: string; sourceSetHash: string; approvalRecordHash: string; feeRecipient: string;
    tradeFeeBps: number; tokenFeeBps: number; creatorLpFeeBps: number; creationFeeUsdcRaw: string };
  approval: { spender: Address; allowanceUsdcRaw: string; action: "clear-allowance" | "set-exact-allowance" } | null;
  launch: { name: string; symbol: string; metadataURI: string; creatorTaxBps: number; launchTaxBps: number;
    launchTaxDurationSeconds: number; lpMode: "lock" | "burn"; lockDurationSeconds: number;
    startMarketCapUsdcRaw: string; endMarketCapUsdcRaw: string; openingBuyUsdcRaw: string;
    quotedTokensOutRaw: string; minimumTokensOutRaw: string; deadline: string } | null;
}>;

function check(value: unknown, message = "Invalid Arc wallet review."): asserts value { if (!value) throw new Error(message); }
function uint(value: bigint) { check(typeof value === "bigint" && value >= 0n && value <= U256); return value; }
function freeze<T>(value: T): ReadonlyDeep<T> {
  if (value && typeof value === "object") { for (const child of Object.values(value)) freeze(child); Object.freeze(value); }
  return value as ReadonlyDeep<T>;
}
function equal(a: string, b: string) { return a.toLowerCase() === b.toLowerCase(); }

/** Decode the exact simulated calldata. Displayed amounts cannot diverge from the wallet call.
 * This is a per-call confirmation, not a signature, deployment approval or source audit. */
export function createArcV3WalletReview(input: {
  kind: "approval" | "launch"; account: Address; to: Address; data: Hex;
  gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint;
  block: { number: bigint; hash: Hex; timestamp: bigint }; expiresAt: bigint;
  policy: ArcV3ExecutionPolicy; quotedTokensOut?: bigint;
}): ArcV3WalletReview {
  const policy = validateArcV3ExecutionPolicy(input.policy);
  const account = getAddress(input.account); const to = getAddress(input.to);
  check(BigInt(account) !== 0n && BigInt(to) !== 0n);
  const gas = uint(input.gas); const fee = uint(input.maxFeePerGas); const tip = uint(input.maxPriorityFeePerGas);
  check(gas > 0n && gas <= 15_000_000n && fee > 0n && tip <= fee);
  const maximumNetworkFee = uint(gas * fee);
  const blockNumber = uint(input.block.number); const timestamp = uint(input.block.timestamp); const expiresAt = uint(input.expiresAt);
  check(blockNumber < 1n << 64n && timestamp < 1n << 64n && expiresAt > timestamp && expiresAt <= timestamp + 180n);
  check(/^0x[0-9a-f]{64}$/i.test(input.block.hash) && BigInt(input.block.hash) !== 0n);
  check(typeof input.data === "string" && /^0x(?:[0-9a-f]{2})+$/i.test(input.data) && input.data.length <= 140_000);
  let approval: ArcV3WalletReview["approval"] = null;
  let launch: ArcV3WalletReview["launch"] = null;
  if (input.kind === "approval") {
    check(equal(to, policy.pins.usdc.address) && gas <= 150_000n && input.quotedTokensOut === undefined);
    const decoded = decodeFunctionData({ abi: APPROVE_ABI, data: input.data });
    check(decoded.functionName === "approve" && equal(decoded.args[0], policy.pins.launcher.address));
    check(equal(encodeFunctionData({ abi: APPROVE_ABI, functionName: "approve", args: decoded.args }), input.data), "Noncanonical approval calldata.");
    approval = { spender: getAddress(decoded.args[0]), allowanceUsdcRaw: decoded.args[1].toString(),
      action: decoded.args[1] === 0n ? "clear-allowance" : "set-exact-allowance" };
  } else {
    check(input.kind === "launch" && equal(to, policy.pins.launcher.address));
    const decoded = decodeFunctionData({ abi: arcV3LauncherAbi, data: input.data });
    check(decoded.functionName === "launch", "Only the reviewed launch call is supported.");
    const [params, opening, minimum, deadline] = decoded.args;
    check(equal(encodeFunctionData({ abi: arcV3LauncherAbi, functionName: "launch", args: decoded.args }), input.data), "Noncanonical launch calldata.");
    const quoted = uint(input.quotedTokensOut!);
    check(quoted >= minimum && (opening === 0n ? quoted === 0n && minimum === 0n : minimum > 0n) && deadline > expiresAt + 59n);
    check(params.lpMode === 0 || params.lpMode === 1);
    launch = { name: params.name, symbol: params.symbol, metadataURI: params.metadataURI,
      creatorTaxBps: params.taxBps, launchTaxBps: params.launchTaxBps,
      launchTaxDurationSeconds: params.launchTaxDuration, lpMode: params.lpMode === 0 ? "lock" : "burn",
      lockDurationSeconds: params.lockDuration, startMarketCapUsdcRaw: params.startMarketCapUsdc.toString(),
      endMarketCapUsdcRaw: params.endMarketCapUsdc.toString(), openingBuyUsdcRaw: opening.toString(),
      quotedTokensOutRaw: quoted.toString(), minimumTokensOutRaw: minimum.toString(), deadline: deadline.toString() };
  }
  const body = { schemaVersion: 1 as const, kind: input.kind, fingerprintIsAuthorization: false as const,
    chainId: 5042 as const, account, to, data: input.data.toLowerCase() as Hex, value: "0" as const,
    gasLimitRaw: gas.toString(), maxFeePerGasRaw: fee.toString(), maxPriorityFeePerGasRaw: tip.toString(),
    maximumNetworkFeeNativeRaw: maximumNetworkFee.toString(), expiresAt: expiresAt.toString(),
    block: { number: blockNumber.toString(), hash: input.block.hash.toLowerCase() as Hex, timestamp: timestamp.toString() },
    policy: { reviewId: policy.reviewId, sourceSetHash: policy.sourceSetHash, approvalRecordHash: policy.approvalRecordHash, ...policy.economics }, approval, launch };
  return freeze({ ...body, fingerprint: keccak256(stringToHex(`${DOMAIN}\n${JSON.stringify(body)}`)) });
}

/** Exact fixed-point display, never a floating-point amount or rounded-up quote. */
export function formatArcV3ReviewUnits(raw: string, decimals: 6 | 18): string {
  check(/^(?:0|[1-9]\d{0,77})$/.test(raw) && BigInt(raw) <= U256);
  check(decimals === 6 || decimals === 18);
  const scale = 10n ** BigInt(decimals); const n = BigInt(raw);
  const fraction = (n % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${n / scale}${fraction ? `.${fraction}` : ""}`;
}
