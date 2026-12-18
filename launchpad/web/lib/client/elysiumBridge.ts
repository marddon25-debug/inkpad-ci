"use client";
// Elysium's canonical Orbit bridge from the browser (the rules and addresses: lib/bridge/elysium.ts).
// The same calls the keeper session proved end to end on testnet (scripts/multichain-elysium-testnet.mjs):
//   in : HYPE -> Inbox.depositEth (value = amount); USDC -> approve the standard gateway, then
//        L1GatewayRouter.outboundTransferCustomRefund as a retryable (its HYPE fee is refunded if unused).
//   out: HYPE -> ArbSys.withdrawEth; USDC -> L2GatewayRouter.outboundTransfer. Both emit L2ToL1Tx.
//   claim (after the rollup's challenge period): NodeInterface.constructOutboxProof on Elysium, then
//        Outbox.executeTransaction on HyperEVM.
// Every send goes through lib/client/bridgeTx (simulated first, confirmed with a deadline).
import { encodeAbiParameters, encodeFunctionData, parseAbi, parseAbiItem, parseEventLogs, type Address, type Hex } from "viem";
import { getAccount, getPublicClient, readContract, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureElysiumNetwork } from "@/lib/client/elysiumNetwork";
import { sendBridgeTx } from "@/lib/client/bridgeTx";
import { ELYSIUM_ID, ELYSIUM_TOKENS, HYPEREVM_ID, NATIVE, NET, depositIncluded, depositMessageNum, type ElysiumSymbol } from "@/lib/bridge/elysium";

const INBOX = parseAbi(["function depositEth() payable returns (uint256)", "function calculateRetryableSubmissionFee(uint256 dataLength, uint256 baseFee) view returns (uint256)"]);
const L1R = parseAbi([
  "function getGateway(address token) view returns (address)",
  "function outboundTransferCustomRefund(address token, address refundTo, address to, uint256 amount, uint256 maxGas, uint256 gasPriceBid, bytes data) payable returns (bytes)",
]);
const L1G = parseAbi(["function getOutboundCalldata(address token, address from, address to, uint256 amount, bytes data) view returns (bytes)"]);
const L2R = parseAbi(["function outboundTransfer(address l1Token, address to, uint256 amount, bytes data) payable returns (bytes)"]);
const ARBSYS = "0x0000000000000000000000000000000000000064";
const ARBSYS_ABI = parseAbi(["function withdrawEth(address destination) payable returns (uint256)", "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)"]);
const NODE = "0x00000000000000000000000000000000000000C8";
const NODE_ABI = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
const OUTBOX = parseAbi([
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
  "function isSpent(uint256 index) view returns (bool)",
]);
const ROLLUP = parseAbi([
  "function latestConfirmed() view returns (bytes32)",
  "struct AssertionNode { uint64 firstChildBlock; uint64 secondChildBlock; uint64 createdAtBlock; bool isFirstChild; uint8 status; bytes32 configHash; }",
  "function getAssertion(bytes32 assertionHash) view returns (AssertionNode)",
]);
const ASSERTION_CREATED = parseAbiItem("event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)");
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)", "function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)"]);

/** A withdrawal's L2ToL1Tx, as stored in the bridge history (numbers as decimal strings). */
export interface ElysiumExit { caller: string; destination: string; position: string; arbBlockNum: string; ethBlockNum: string; timestamp: string; callvalue: string; data: string }

async function onChain(chainId: number) {
  const a = getAccount(wagmiConfig);
  if (!a.address) throw new Error("Connect a wallet first.");
  if (a.chainId !== chainId) await (chainId === ELYSIUM_ID ? ensureElysiumNetwork() : switchChain(wagmiConfig, { chainId }));
  return a.address as Address;
}

/** Balance of a bridge token on HyperEVM (side "l1") or Elysium ("l2"). */
export async function elysiumBalance(symbol: ElysiumSymbol, side: "l1" | "l2", owner: string): Promise<bigint> {
  const chainId = side === "l1" ? HYPEREVM_ID : ELYSIUM_ID;
  const t = ELYSIUM_TOKENS[symbol];
  const token = side === "l1" ? t.l1 : t.l2;
  const c = getPublicClient(wagmiConfig, { chainId });
  if (!c) throw new Error("No RPC for that chain.");
  return token === NATIVE ? c.getBalance({ address: owner as Address }) : (await c.readContract({ address: token as Address, abi: ERC20, functionName: "balanceOf", args: [owner as Address] })) as bigint;
}

/** A deposit's delayed-message number (from its HyperEVM receipt) and whether Elysium has read it yet
 *  (latest block header `nonce` = delayed messages read). Null when the receipt or the message isn't there. */
export async function depositArrival(srcHash: string): Promise<{ msg: bigint; included: boolean } | null> {
  const l1 = getPublicClient(wagmiConfig, { chainId: HYPEREVM_ID }), l2 = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID });
  if (!l1 || !l2) return null;
  const rc = await l1.getTransactionReceipt({ hash: srcHash as Hex });
  const msg = depositMessageNum(rc.logs);
  if (msg === null) return null;
  const head = (await l2.request({ method: "eth_getBlockByNumber", params: ["latest", false] } as never)) as { nonce?: Hex } | null;
  if (!head?.nonce) return null;
  return { msg, included: depositIncluded(msg, BigInt(head.nonce)) };
}

/** The retryable's HYPE cost for a USDC deposit (submission fee x3 + gas budget at 1.5x the Elysium price).
 *  Unused HYPE is refunded on Elysium to the sender. */
async function retryableFor(from: Address, to: Address, amount: bigint) {
  const t = ELYSIUM_TOKENS.USDC;
  const l1 = getPublicClient(wagmiConfig, { chainId: HYPEREVM_ID })!, l2 = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID })!;
  const gateway = (await l1.readContract({ address: NET.l1GatewayRouter!, abi: L1R, functionName: "getGateway", args: [t.l1 as Address] })) as Address;
  const outbound = (await l1.readContract({ address: gateway, abi: L1G, functionName: "getOutboundCalldata", args: [t.l1 as Address, from, to, amount, "0x"] })) as Hex;
  const baseFee = (await l1.getBlock()).baseFeePerGas ?? (await l1.getGasPrice());
  const subFee = ((await l1.readContract({ address: NET.inbox!, abi: INBOX, functionName: "calculateRetryableSubmissionFee", args: [BigInt((outbound.length - 2) / 2), baseFee] })) as bigint) * 3n + 1n;
  const maxGas = 300_000n; // the L2 token already exists (8.3k USDC on Elysium); a plain gateway mint
  const gasPriceBid = ((await l2.getGasPrice()) * 3n) / 2n;
  return { gateway, subFee, maxGas, gasPriceBid, value: subFee + maxGas * gasPriceBid };
}

/** The HYPE a deposit costs beyond the amount (0 for HYPE: depositEth carries no retryable fee). */
export async function elysiumDepositFee(symbol: ElysiumSymbol, owner: string, amount: bigint): Promise<bigint> {
  if (symbol === "HYPE") return 0n;
  return (await retryableFor(owner as Address, owner as Address, amount > 0n ? amount : 1n)).value;
}

/** HyperEVM -> Elysium. Returns the HyperEVM tx hash once it confirmed. */
export async function elysiumDeposit(symbol: ElysiumSymbol, amount: bigint, to: string, onHash?: (h: Hex) => void): Promise<Hex> {
  const me = await onChain(HYPEREVM_ID);
  if (symbol === "HYPE") {
    return sendBridgeTx({ chainId: HYPEREVM_ID, account: me, to: NET.inbox!, data: encodeFunctionData({ abi: INBOX, functionName: "depositEth" }), value: amount, label: "Elysium deposit", onHash });
  }
  const t = ELYSIUM_TOKENS.USDC;
  const r = await retryableFor(me, to as Address, amount);
  const have = (await readContract(wagmiConfig, { chainId: HYPEREVM_ID, address: t.l1 as Address, abi: ERC20, functionName: "allowance", args: [me, r.gateway] })) as bigint;
  if (have < amount) {
    await sendBridgeTx({ chainId: HYPEREVM_ID, account: me, to: t.l1 as Address, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [r.gateway, amount] }), value: 0n, label: "USDC approval" });
  }
  const data = encodeFunctionData({ abi: L1R, functionName: "outboundTransferCustomRefund", args: [t.l1 as Address, me, to as Address, amount, r.maxGas, r.gasPriceBid, encodeAbiParameters([{ type: "uint256" }, { type: "bytes" }], [r.subFee, "0x"])] });
  return sendBridgeTx({ chainId: HYPEREVM_ID, account: me, to: NET.l1GatewayRouter!, data, value: r.value, label: "Elysium deposit", onHash });
}

/** Elysium -> HyperEVM (starts the exit; it is claimable after the rollup's challenge period). Returns the tx hash and the exit to claim later. */
export async function elysiumWithdraw(symbol: ElysiumSymbol, amount: bigint, to: string, onHash?: (h: Hex) => void): Promise<{ hash: Hex; exit: ElysiumExit | null }> {
  const me = await onChain(ELYSIUM_ID);
  const req = symbol === "HYPE"
    ? { to: ARBSYS as Address, data: encodeFunctionData({ abi: ARBSYS_ABI, functionName: "withdrawEth", args: [to as Address] }), value: amount }
    : { to: NET.l2GatewayRouter!, data: encodeFunctionData({ abi: L2R, functionName: "outboundTransfer", args: [ELYSIUM_TOKENS.USDC.l1 as Address, to as Address, amount, "0x"] }), value: 0n };
  const hash = await sendBridgeTx({ chainId: ELYSIUM_ID, account: me, ...req, label: "Elysium withdrawal", onHash });
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ELYSIUM_ID, hash });
  return { hash, exit: exitOf(rc.logs) };
}

/** The L2ToL1Tx of a withdrawal receipt, as plain strings (null when there is none). */
export function exitOf(logs: { address: string; data: Hex; topics: [Hex, ...Hex[]] | [] }[]): ElysiumExit | null {
  const ev = parseEventLogs({ abi: ARBSYS_ABI, logs: logs.filter((l) => l.address.toLowerCase() === ARBSYS) as never, eventName: "L2ToL1Tx" })[0]?.args;
  if (!ev) return null;
  return { caller: ev.caller, destination: ev.destination, position: String(ev.position), arbBlockNum: String(ev.arbBlockNum), ethBlockNum: String(ev.ethBlockNum), timestamp: String(ev.timestamp), callvalue: String(ev.callvalue), data: ev.data };
}

/** The newest confirmed send count, read off the rollup itself (BOLD): latestConfirmed() -> its
 *  createdAtBlock -> that block's AssertionCreated (one block, no log scan) -> the afterState's Elysium
 *  block -> its sendCount. Verified on mainnet 2026-11-03: assertion at HyperEVM 49,769,849 -> Elysium
 *  block 30,960, sendCount 148, its sendRoot known to the Outbox, and constructOutboxProof(148, 147)
 *  reproducing that root. 0 when it can't be read. */
async function confirmedSendCount(): Promise<bigint> {
  const l1 = getPublicClient(wagmiConfig, { chainId: HYPEREVM_ID })!, l2 = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID })!;
  const h = (await l1.readContract({ address: NET.rollup!, abi: ROLLUP, functionName: "latestConfirmed" })) as Hex;
  const a = (await l1.readContract({ address: NET.rollup!, abi: ROLLUP, functionName: "getAssertion", args: [h] })) as { createdAtBlock: bigint };
  const logs = await l1.getLogs({ address: NET.rollup!, event: ASSERTION_CREATED, args: { assertionHash: h }, fromBlock: a.createdAtBlock, toBlock: a.createdAtBlock });
  const blockHash = logs[0]?.args.assertion?.afterState.globalState.bytes32Vals[0];
  if (!blockHash) return 0n;
  const b = (await l2.request({ method: "eth_getBlockByHash" as never, params: [blockHash, false] as never })) as { sendCount?: string } | null;
  return b?.sendCount ? BigInt(b.sendCount) : 0n;
}

export type ExitState = "waiting" | "claimable" | "claimed";
/** Where a withdrawal is: still inside the challenge period, ready to claim, or already claimed. */
export async function exitState(exit: ElysiumExit): Promise<ExitState> {
  const l1 = getPublicClient(wagmiConfig, { chainId: HYPEREVM_ID })!;
  if (await l1.readContract({ address: NET.outbox!, abi: OUTBOX, functionName: "isSpent", args: [BigInt(exit.position)] })) return "claimed";
  return (await confirmedSendCount()) > BigInt(exit.position) ? "claimable" : "waiting";
}

/** Claim a confirmed withdrawal on HyperEVM (Outbox.executeTransaction with its proof). */
export async function elysiumClaim(exit: ElysiumExit, onHash?: (h: Hex) => void): Promise<Hex> {
  const size = await confirmedSendCount();
  if (size <= BigInt(exit.position)) throw new Error("Not claimable yet: the challenge period hasn't passed for this withdrawal.");
  const l2 = getPublicClient(wagmiConfig, { chainId: ELYSIUM_ID })!;
  const [, , proof] = (await l2.readContract({ address: NODE, abi: NODE_ABI, functionName: "constructOutboxProof", args: [size, BigInt(exit.position)] })) as readonly [Hex, Hex, readonly Hex[]];
  const me = await onChain(HYPEREVM_ID);
  const data = encodeFunctionData({ abi: OUTBOX, functionName: "executeTransaction", args: [[...proof], BigInt(exit.position), exit.caller as Address, exit.destination as Address, BigInt(exit.arbBlockNum), BigInt(exit.ethBlockNum), BigInt(exit.timestamp), BigInt(exit.callvalue), exit.data as Hex] });
  return sendBridgeTx({ chainId: HYPEREVM_ID, account: me, to: NET.outbox!, data, value: 0n, label: "Elysium claim", onHash });
}
