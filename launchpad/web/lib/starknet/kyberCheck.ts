// KyberSwap's build answer, checked against what was asked before it reaches the user's wallet:
// the router's calldata is decoded (MetaAggregationRouterV2 swap / swapSimpleMode / swapGeneric,
// verified against real build answers on 2026-10-15) and its recipient, tokens, amount and minimum
// must be the user's own. Only the router address and value were checked before: a build answer
// paying someone else would have gone to the wallet unchanged.
import { decodeFunctionData, parseAbi } from "viem";

const DESC = "(address srcToken, address dstToken, address[] srcReceivers, uint256[] srcAmounts, address[] feeReceivers, uint256[] feeAmounts, address dstReceiver, uint256 amount, uint256 minReturnAmount, uint256 flags, bytes permit)";
const ABI = parseAbi([
  `function swap((address callTarget, address approveTarget, bytes targetData, ${DESC} desc, bytes clientData) execution) payable returns (uint256, uint256)`,
  `function swapGeneric((address callTarget, address approveTarget, bytes targetData, ${DESC} desc, bytes clientData) execution) payable returns (uint256, uint256)`,
  `function swapSimpleMode(address caller, ${DESC} desc, bytes executorData, bytes clientData) returns (uint256, uint256)`,
]);
const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const norm = (a: string, native: boolean) => (native ? NATIVE : a.toLowerCase());
const isNative = (a: string) => /^0x0{40}$/i.test(a) || a.toLowerCase() === NATIVE;

/** "" when the calldata does what was asked; else what is wrong (the leg is then refused). */
export function kyberCalldataProblem(data: string, want: { user: string; fromToken: string; toToken: string; amount: bigint; amountOut: bigint; maxSlippageBps?: number }): string {
  let desc: { srcToken: string; dstToken: string; dstReceiver: string; amount: bigint; minReturnAmount: bigint };
  try {
    const d = decodeFunctionData({ abi: ABI, data: data as `0x${string}` });
    desc = (d.functionName === "swapSimpleMode" ? d.args[1] : d.args[0].desc) as typeof desc;
  } catch {
    return "calldata";
  }
  if (desc.dstReceiver.toLowerCase() !== want.user.toLowerCase()) return "recipient";
  if (norm(desc.srcToken, isNative(desc.srcToken)) !== norm(want.fromToken, isNative(want.fromToken))) return "token in";
  if (norm(desc.dstToken, isNative(desc.dstToken)) !== norm(want.toToken, isNative(want.toToken))) return "token out";
  if (desc.amount !== want.amount) return "amount";
  // The router's own minimum may not be looser than the slippage asked for (default 2%).
  if (desc.minReturnAmount * 10_000n < want.amountOut * BigInt(10_000 - (want.maxSlippageBps ?? 200))) return "minimum";
  return "";
}
