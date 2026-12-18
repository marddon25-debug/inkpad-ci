"use client";
import { maxUint256, type Address, type Hex } from "viem";
import {
  estimateFeesPerGas, getAccount, getBalance, getBytecode, getPublicClient, getTransactionReceipt, readContract, readContracts, simulateContract, switchChain,
  waitForTransactionReceipt, writeContract,
} from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { bridgeFeeWaived } from "@/lib/bridge/feeWaiver";
import { assertMintWallet, hasContractWalletCode } from "@/lib/cctpRecovery";
import {
  ARC_CHAIN_ID, ARC_DOMAIN, ARC_EXPLORER, ARC_LANE, ARC_PUBLIC_RPC, CCTP_V2, FINALITY, FORWARD_HOOK_DATA, TRANSFERS_KEY, TRANSFERS_KEY_V1, ZERO_BYTES32,
  IRIS_API, addressToBytes32, attestationComplete, bridgeFeeConfig, bridgeFeeFor, BRIDGE_FLOW_GAS, burnFromReceiptLogs, erc20Abi, feeSchedule, formatUsdc, gasReserveUsdc, irisDelayReason, isAddress, isTxHash,
  messageTransmitterV2Abi, migrateTransfer, tokenMessengerV2Abi, tokenMinterV2Abi, transferId,
  type BurnLog, type CctpLane, type CctpTransfer, type FeeSchedule, type TransferMode,
} from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS, type CctpSourceChain } from "@/lib/generated/cctpChains";

// Client side of the Arc ⇄ EVM USDC bridge (Circle CCTP V2). Every transaction is signed and
// paid by the USER's wallet: the USDC approval to Circle's TokenMessengerV2, the burn
// (`depositForBurn`), and - unless the server relayer takes it (Arc-bound transfers only) -
// the mint on the destination (`receiveMessage`). The server is a read proxy to Circle's
// attestation API, an auto-finalize queue and, optionally, a gas-paying relayer on Arc.
// Nothing here custodies anything.

export const cctpChainById = (id: number): CctpSourceChain | undefined => CCTP_SOURCE_CHAINS.find((c) => c.id === id);
export const cctpChainByDomain = (domain: number): CctpSourceChain | undefined => CCTP_SOURCE_CHAINS.find((c) => c.domain === domain);
/** Any lane, Arc included. */
export const laneById = (id: number): CctpLane | undefined => (id === ARC_CHAIN_ID ? ARC_LANE : cctpChainById(id));
export const laneByDomain = (domain: number): CctpLane | undefined => (domain === ARC_DOMAIN ? ARC_LANE : cctpChainByDomain(domain));

/** `readContracts` batches through Multicall3 when the chain declares one (lib/wagmi.ts does,
 *  for chains where scripts/cctp-discover.mjs found its bytecode) and degrades to per-call
 *  reads elsewhere. Typed loosely on purpose: wagmi's typed config rejects a numeric chainId
 *  on some overloads (see simulateReceive), and these reads are checked by value right after. */
async function batchRead<T extends unknown[]>(contracts: unknown[]): Promise<T> {
  return (await readContracts(wagmiConfig, { allowFailure: false, contracts } as any)) as unknown as T;
}

const erc20TransferAbi = [
  { type: "function", name: "transfer", stateMutability: "nonpayable", inputs: [{ name: "to", type: "address" }, { name: "v", type: "uint256" }], outputs: [{ type: "bool" }] },
] as const;

// ── the platform's own fee ──────────────────────────────────────────────────────────────
// Read from the environment at module load. `NEXT_PUBLIC_*` because the BROWSER quotes the
// fee and the browser sends it: the recipient address is public information the moment the
// first transfer lands on-chain, so there is nothing here to keep server-side. No recipient
// configured => no fee at all (fail closed).
// Resolved on FIRST USE, not at module load: `process.env.NEXT_PUBLIC_*` is inlined at build
// time either way, and the offline tests load this module with a trimmed stub of @/lib/cctp.
let feeConfig: ReturnType<typeof bridgeFeeConfig> | undefined;
export function bridgeFee(): { bps: number; recipient: `0x${string}` | null } {
  if (!feeConfig) feeConfig = bridgeFeeConfig({
    bps: process.env.NEXT_PUBLIC_BRIDGE_FEE_BPS,
    recipient: process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT,
  });
  return feeConfig;
}
/** What the platform takes on `amount`, and what is left to bridge. Nothing for the owner's own wallets
 *  (bridgeFeeWaived on the sender: this fee is a transfer the sender signs, so the sender alone decides). */
export function quoteFee(amount: bigint, sender?: string | null): { fee: bigint; burn: bigint; bps: number; waived: boolean } {
  const cfg = bridgeFee();
  const waived = !!sender && bridgeFeeWaived(sender);
  const fee = waived ? 0n : bridgeFeeFor(amount, cfg.recipient ? cfg.bps : 0);
  return { fee, burn: amount - fee, bps: waived ? 0 : cfg.bps, waived };
}

// ── on-chain lane verification (both ends) ──────────────────────────────────────────────
export interface LaneCheck { ok: boolean; reason?: string; burnLimit: bigint; verifiedAt: number }
const laneCache = new Map<string, { p: Promise<LaneCheck>; at: number }>();
const LANE_TTL = 10 * 60_000;
const laneKey = (src: CctpLane, dst: CctpLane) => `${src.id}>${dst.id}`;

/** Re-reads, on the SOURCE chain and on the DESTINATION, the facts the generated list was
 *  built from: the source's CCTP domain, the destination registered as its remote messenger,
 *  the destination's USDC mapped to the expected local USDC with a non-zero burn limit - and,
 *  on the destination, the source registered with its USDC mapped back. A one-sided
 *  registration would let a burn succeed and its mint revert; checking both ends closes that.
 *  The generated file is a cache of these facts, never the authority. Cached 10 min per
 *  direction; failures not cached. */
export function verifyLane(src: CctpLane, dst: CctpLane = ARC_LANE): Promise<LaneCheck> {
  const key = laneKey(src, dst);
  const hit = laneCache.get(key);
  if (hit && Date.now() - hit.at < LANE_TTL) return hit.p;
  const p = (async (): Promise<LaneCheck> => {
    const bad = (reason: string): LaneCheck => ({ ok: false, reason, burnLimit: 0n, verifiedAt: Date.now() });
    // One batched call per chain (Multicall3 where wagmi knows the chain has it, else wagmi
    // falls back to single reads): a public RPC that 429s a burst of six parallel calls -
    // Base's default endpoint does, measured 2026-09-16 - must not turn into "HTTP request
    // failed." on the default lane.
    const [[domain, remote, local, limit], [dstRemote, dstLocal]] = await Promise.all([
      batchRead<[number, string, string, bigint]>([
        { chainId: src.id, address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi, functionName: "localDomain" },
        { chainId: src.id, address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "remoteTokenMessengers", args: [dst.domain] },
        { chainId: src.id, address: CCTP_V2.tokenMinter, abi: tokenMinterV2Abi, functionName: "getLocalToken", args: [dst.domain, addressToBytes32(dst.usdc)] },
        { chainId: src.id, address: CCTP_V2.tokenMinter, abi: tokenMinterV2Abi, functionName: "burnLimitsPerMessage", args: [src.usdc] },
      ]),
      batchRead<[string, string]>([
        { chainId: dst.id, address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "remoteTokenMessengers", args: [src.domain] },
        { chainId: dst.id, address: CCTP_V2.tokenMinter, abi: tokenMinterV2Abi, functionName: "getLocalToken", args: [src.domain, addressToBytes32(src.usdc)] },
      ]),
    ]);
    if (Number(domain) !== src.domain) return bad(`${src.name} reports CCTP domain ${domain}, expected ${src.domain}`);
    if (String(remote).toLowerCase() !== addressToBytes32(CCTP_V2.tokenMessenger)) return bad(`${dst.name} is not registered on ${src.name}'s CCTP messenger`);
    if (String(local).toLowerCase() !== src.usdc.toLowerCase()) return bad(`${dst.name}'s USDC maps to ${local} on ${src.name}, not the expected USDC`);
    if ((limit as bigint) === 0n) return bad(`USDC burns are disabled on ${src.name} right now`);
    if (String(dstRemote).toLowerCase() !== addressToBytes32(CCTP_V2.tokenMessenger)) return bad(`${src.name} is not registered on ${dst.name}'s CCTP messenger yet - a burn would not be mintable`);
    if (String(dstLocal).toLowerCase() !== dst.usdc.toLowerCase()) return bad(`${dst.name} does not map ${src.name}'s USDC to its native USDC yet`);
    return { ok: true, burnLimit: limit as bigint, verifiedAt: Date.now() };
  })();
  laneCache.set(key, { p, at: Date.now() });
  p.then((r) => { if (!r.ok) laneCache.delete(key); }, () => laneCache.delete(key));
  return p;
}
export const forgetLane = (srcId: number, dstId: number = ARC_CHAIN_ID) => laneCache.delete(`${srcId}>${dstId}`);
/** Warm the lanes people pick most so switching the chain is instant. Staggered, not all at
 *  once: each lane is two batched reads, and public endpoints throttle bursts from one browser. */
export function prefetchLanes(pairs: Array<[number, number]>): void {
  pairs.forEach(([s, d], i) => { const src = laneById(s), dst = laneById(d); if (src && dst) setTimeout(() => verifyLane(src, dst).catch(() => {}), i * 700); });
}

// ── balances / accounts ─────────────────────────────────────────────────────────────────
export async function usdcBalance(lane: CctpLane, owner: string): Promise<bigint> {
  if (!isAddress(owner)) return 0n;
  return (await readContract(wagmiConfig, { chainId: lane.id, address: lane.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner] })) as bigint;
}
/** Balance AND the allowance Circle's messenger already has, in one batched read.
 *
 *  The allowance is read for the UI, not for safety - `burnUsdc` re-reads both from the chain
 *  before it signs anything. It is here so the form can say how many wallet confirmations the
 *  transfer will take BEFORE the user starts it. Three prompts arriving unannounced is the
 *  single most confusing thing about this flow, and the app already knows the answer. */
export async function usdcBalanceAndAllowance(lane: CctpLane, owner: string): Promise<{ balance: bigint; allowance: bigint }> {
  if (!isAddress(owner)) return { balance: 0n, allowance: 0n };
  const [balance, allowance] = await batchRead<[bigint, bigint]>([
    { chainId: lane.id, address: lane.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
    { chainId: lane.id, address: lane.usdc, abi: erc20Abi, functionName: "allowance", args: [owner, CCTP_V2.tokenMessenger] },
  ]);
  return { balance, allowance };
}

/** Native gas balance on a chain (18 decimals; on Arc that is USDC itself). */
export async function nativeBalance(chainId: number, owner: string): Promise<bigint> {
  if (!isAddress(owner)) return 0n;
  return (await getBalance(wagmiConfig, { address: owner, chainId })).value;
}
export const arcNativeBalance = (owner: string) => nativeBalance(ARC_CHAIN_ID, owner);
/** Native cost of one `receiveMessage` on a chain (measured 208k gas on Arc), in wei. */
export async function finalizeGasEstimate(chainId: number): Promise<bigint> {
  const f = await estimateFeesPerGas(wagmiConfig, { chainId });
  const price = (f as { maxFeePerGas?: bigint; gasPrice?: bigint }).maxFeePerGas ?? (f as { gasPrice?: bigint }).gasPrice ?? 0n;
  return price * 230_000n;
}
export const arcFinalizeGasEstimate = () => finalizeGasEstimate(ARC_CHAIN_ID);

/** On Arc the gas coin IS USDC, so the money being bridged and the money that pays to bridge it
 *  are one balance. Sending all of it leaves nothing to sign the approval with, and the wallet's
 *  own words for that ("insufficient funds") arrive at the approval prompt with no hint that the
 *  AMOUNT is what caused it. So "max" holds this much back, and the burn refuses below it.
 *
 *  Covers all three transactions a bridge out of Arc can need - approve, the fee transfer and
 *  `depositForBurn` - at the chain's current price, with headroom. Everywhere else gas is a
 *  different coin entirely and nothing needs reserving, so this returns 0.
 *
 *  Returned in USDC base units (6 dp). Arc's native balance is 18 dp for the same money, which
 *  is the 1e12 below - not a unit conversion between two assets, the same asset counted twice. */
export async function sourceGasReserve(src: CctpLane): Promise<bigint> {
  if (src.id !== ARC_CHAIN_ID) return 0n;
  let wei = 0n;
  try {
    const f = await estimateFeesPerGas(wagmiConfig, { chainId: src.id });
    const price = (f as { maxFeePerGas?: bigint; gasPrice?: bigint }).maxFeePerGas ?? (f as { gasPrice?: bigint }).gasPrice ?? 0n;
    wei = price * BRIDGE_FLOW_GAS;
  } catch { /* unreadable price: gasReserveUsdc still keeps its floor back */ }
  return gasReserveUsdc(wei);
}
/** A smart-contract account (Safe, AA wallet) on the source chain usually does NOT exist at
 *  the same address on the destination; minting to it would strand the funds. EIP-7702
 *  delegation markers count as EOAs (lib/cctpRecovery.ts). */
export async function isContractAccount(chainId: number, address: string): Promise<boolean> {
  if (!isAddress(address)) return false;
  const code = await getBytecode(wagmiConfig, { chainId, address });
  return hasContractWalletCode(code);
}
/** Authoritative "did the mint happen" read, straight from the destination's transmitter. */
export async function isMintedOn(chainId: number, nonce: Hex): Promise<boolean> {
  const used = (await readContract(wagmiConfig, { chainId, address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi, functionName: "usedNonces", args: [nonce] })) as bigint;
  return used !== 0n;
}
export const isMintedOnArc = (nonce: Hex) => isMintedOn(ARC_CHAIN_ID, nonce);

// ── the burn ────────────────────────────────────────────────────────────────────────────
export type BurnStep = "switch" | "approve" | "approving" | "check" | "fee" | "feeing" | "burn" | "burning";
export type ApprovalMode = "exact" | "unlimited";
export interface BurnInput {
  /** `amount` is what the USER parts with. The platform fee comes out of it and the burn
   *  carries the rest, exactly as the quote said. */
  src: CctpLane; dst: CctpLane; amount: bigint; recipient: Address; mode: TransferMode; maxFee: bigint; approval: ApprovalMode;
  /** Ask Circle's Forwarding Service to mint on the destination (`depositForBurnWithHook` with
   *  FORWARD_HOOK_DATA). `maxFee` must then already include the delivery budget - Circle takes
   *  all of it - which is the caller's quote to make, not this function's. */
  forward?: boolean;
  /** Take NO platform fee - burn the full `amount`. Only for the OWNER sweeping their own fee
   *  wallet to Arc: the fee recipient is that same wallet, so charging it would just self-transfer
   *  2% and strand it on the source chain each sweep. Never set on a user-facing bridge. */
  skipPlatformFee?: boolean;
  /** A fee already paid for THIS attempt (the user rejected the burn and came back). Never
   *  charge the same transfer twice. */
  feeAlreadyPaid?: Hex;
  onStep?: (s: BurnStep) => void;
  /** Fires with the fee transfer's hash the moment the wallet returns it, so a rejected burn
   *  afterwards cannot lose the record that the fee was taken. */
  onFeePaid?: (hash: Hex, amount: bigint) => void;
  /** Fires when that transfer turns out to have REVERTED. A hash is not proof the money moved,
   *  and without this the caller would remember a failed fee as paid and skip it on the retry -
   *  bridging for free and showing a receipt link to a transaction that did nothing. */
  onFeeFailed?: (hash: Hex) => void;
  /** Fires the instant the wallet returns the burn hash - the caller persists it HERE, before
   *  the receipt, so a refresh or a slow block never loses the only handle to the money. */
  onHash?: (hash: Hex) => void;
}
export type BurnOutcome =
  | { status: "burned"; hash: Hex; submittedHash: Hex; burn: BurnLog; blockNumber: bigint; fee: bigint; feeTx?: Hex }
  | { status: "pending"; hash: Hex; note?: string; fee: bigint; feeTx?: Hex }; // mined-ness unknown after the wait window; the poll takes over
export class BurnCancelledError extends Error { constructor(readonly hash: Hex, readonly kind: "cancelled" | "replaced" | "reverted", msg: string) { super(msg); } }
const isTimeout = (e: any) => e?.name === "WaitForTransactionReceiptTimeoutError" || /timed out/i.test(String(e?.shortMessage ?? e?.message ?? ""));

/** Put the wallet on `chainId` if it is not already there. Exported so a caller can start the
 *  switch (a wallet round trip, sometimes a slow one) at the same time as its own network calls
 *  instead of after them; `burnUsdc` still makes the same check for itself, so calling this is
 *  an optimisation and never a requirement. */
export async function ensureChain(chainId: number): Promise<void> {
  if (getAccount(wagmiConfig).chainId !== chainId) await switchChain(wagmiConfig, { chainId });
}

/** Approve (only if needed) and burn USDC from `src` toward `dst`. Every step is checked
 *  on-chain, not inferred from a receipt's `status`: a wallet "cancel" mines a 0-value
 *  self-transfer that reports success, and a "speed-up" mines under another hash. The receipt
 *  must carry Circle's DepositForBurn log for THIS amount to `dst`, and the hash returned is
 *  the one that MINED. Once the wallet has returned a hash, nothing here throws for a transport
 *  problem - the caller keeps the record and the poll finds the receipt later. */
export async function burnUsdc(i: BurnInput): Promise<BurnOutcome> {
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet first.");
  if (!isAddress(i.recipient)) throw new Error(`Recipient must be an address on ${i.dst.name}.`);
  if (i.amount <= 0n) throw new Error("Enter an amount.");
  if (i.maxFee >= i.amount) throw new Error("Amount is too small to cover the transfer fee.");
  const chainId = i.src.id;
  if (acct.chainId !== chainId) { i.onStep?.("switch"); await switchChain(wagmiConfig, { chainId }); }
  const owner = acct.address;

  // Balance AND allowance in ONE batched read, not two sequential ones: this sits between the
  // click and the wallet opening, so every round trip here is dead time the user watches.
  // Both come from the chain, not the UI's cached number - a stale "max" must fail here,
  // before an approval costs gas.
  // Both start now and are read after the batch: neither depends on it, so neither adds a
  // round trip to the time between the click and the wallet opening.
  const reserving = sourceGasReserve(i.src);                          // 0 off Arc, instantly
  const gasFunds = nativeBalance(chainId, owner).catch(() => null);   // null = unreadable, not empty

  const [bal, allowance] = await batchRead<[bigint, bigint]>([
    { chainId, address: i.src.usdc, abi: erc20Abi, functionName: "balanceOf", args: [owner] },
    { chainId, address: i.src.usdc, abi: erc20Abi, functionName: "allowance", args: [owner, CCTP_V2.tokenMessenger] },
  ]);
  if (bal < i.amount) throw new Error(`This wallet holds ${(Number(bal) / 1e6).toLocaleString()} USDC on ${i.src.name}, less than the amount.`);

  // On Arc the gas coin IS the USDC being bridged, so an amount that empties the wallet leaves
  // nothing to sign the APPROVAL with - and the wallet reports that as "insufficient funds" at
  // the confirmation screen, where nothing points back at the amount. Say it here instead.
  const reserve = await reserving.catch(() => 0n);
  if (reserve > 0n && bal - i.amount < reserve) {
    throw new Error(`On ${i.src.name}, USDC also pays the gas. Leave about ${formatUsdc(reserve)} USDC in the wallet - press "max" to fill in the largest amount you can actually bridge.`);
  }
  // Everywhere else gas is a different coin, and having NONE of it is the other way the
  // approval dies at the wallet prompt with an error about funds the user can see plenty of.
  // Only an outright zero is refused here: a gas estimate is an estimate, and this must not
  // block a transfer over an approximation. A wallet with some gas gets to try.
  const native = await gasFunds;
  if (reserve === 0n && native === 0n) {
    throw new Error(`This wallet has no ${i.src.name} gas to sign with. Add a little to ${i.src.name} and try again - nothing was burned and nothing was charged.`);
  }

  // The platform fee, taken from the amount the user entered; the burn carries the remainder.
  // Nothing can be taken at the destination - the mint recipient is sealed in Circle's message.
  const { fee } = i.skipPlatformFee ? { fee: 0n } : quoteFee(i.amount, owner);
  const burnAmount = i.amount - fee;
  if (burnAmount <= i.maxFee) throw new Error("Amount is too small to cover the fees.");
  let feeTx: Hex | undefined = i.feeAlreadyPaid;

  if (allowance < burnAmount) {
    i.onStep?.("approve");
    const value = i.approval === "unlimited" ? maxUint256 : burnAmount;
    // Simulated first, like the burn: a transaction that would revert never reaches the wallet.
    const { request: approveReq } = await simulateContract(wagmiConfig, { chainId, account: owner, address: i.src.usdc, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger, value] });
    const ah = await writeContract(wagmiConfig, approveReq);
    i.onStep?.("approving");
    let replaced: { reason: "replaced" | "repriced" | "cancelled" } | null = null;
    let mined: { status: "success" | "reverted" } | null = null;
    try {
      mined = await waitForTransactionReceipt(wagmiConfig, { hash: ah, chainId, pollingInterval: 1_000, timeout: 5 * 60_000, onReplaced: (r) => { replaced = r; } });
    } catch {
      // A timeout or a transport error while WAITING is not a failed approval - the wallet
      // already handed us a hash. The allowance below is the only thing that settles it, so a
      // dropped poll must not end a transfer the user has already signed for.
    }
    // Read the allowance, with patience. The receipt comes from whichever node answered the
    // poll, and the next read can land on one a block behind it: a single read there reports
    // "no allowance" for an approval that plainly succeeded, and the user is told their
    // approval failed while the chain says otherwise.
    let after = allowance;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt) await sleep(900);
      try {
        after = (await readContract(wagmiConfig, { chainId, address: i.src.usdc, abi: erc20Abi, functionName: "allowance", args: [owner, CCTP_V2.tokenMessenger] })) as bigint;
      } catch { continue; } // unreadable right now; try again rather than call it a failure
      if (after >= burnAmount) break;
      if (mined?.status === "reverted") break; // it is not coming
    }
    if (after < burnAmount) {
      // `onReplaced` fires for a speed-up and a cancel alike, so branch on WHICH: telling
      // someone who sped their approval up that they cancelled it sends them looking for a
      // mistake they did not make.
      const rep = replaced as { reason: "replaced" | "repriced" | "cancelled" } | null;
      throw new Error(
        rep?.reason === "cancelled" ? "The approval was cancelled in your wallet; nothing was burned."
        : rep ? "The approval was replaced in your wallet and the new one has not landed yet; nothing was burned."
        : mined?.status === "reverted" ? "The USDC approval reverted on-chain; nothing was burned."
        : "The USDC approval has not landed yet; nothing was burned. Check it in your wallet, then press Bridge again.",
      );
    }
  }

  // Simulate the burn BEFORE a single unit of the fee moves.
  //
  // The fee is an ordinary USDC transfer and is irreversible the moment it mines. Taking it
  // first meant any revert here - a burn limit Circle lowered while the page sat open, a
  // paused lane, a balance the wallet's own gas accounting eats into on Arc - charged the user
  // for a transfer that was never going to happen. Simulating first is free, and at this point
  // the wallet still holds the WHOLE amount, so the simulation is if anything more permissive
  // than the state the burn will actually execute in.
  i.onStep?.("check");
  // The same burn either way; forwarding adds Circle's hook, and no destinationCaller (Circle
  // does not forward a message only one caller may receive).
  // Each branch keeps its own simulated request (typed to its function) and sends exactly that.
  let sendBurn: () => Promise<Hex>;
  if (i.forward) {
    const { request } = await simulateContract(wagmiConfig, {
      chainId, account: owner, address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook",
      args: [burnAmount, i.dst.domain, addressToBytes32(i.recipient), i.src.usdc, ZERO_BYTES32, i.maxFee, FINALITY[i.mode], FORWARD_HOOK_DATA],
    });
    sendBurn = () => writeContract(wagmiConfig, request);
  } else {
    const { request } = await simulateContract(wagmiConfig, {
      chainId, account: owner, address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "depositForBurn",
      args: [burnAmount, i.dst.domain, addressToBytes32(i.recipient), i.src.usdc, ZERO_BYTES32, i.maxFee, FINALITY[i.mode]],
    });
    sendBurn = () => writeContract(wagmiConfig, request);
  }

  // Fee transfer, once. A wallet has no way to sign a fee and a burn as one action without a
  // contract of ours on every source chain (the honest one-transaction upgrade, see
  // ARC_BRIDGE.md), so it is its own transaction - named in the wallet prompt and in the UI,
  // and remembered by the caller so a retry after a rejected burn never pays it twice.
  const feeRecipient = bridgeFee().recipient;
  if (fee > 0n && feeRecipient && !feeTx) {
    i.onStep?.("fee");
    const { request: feeReq } = await simulateContract(wagmiConfig, { chainId, account: owner, address: i.src.usdc, abi: erc20TransferAbi, functionName: "transfer", args: [feeRecipient, fee] });
    const fh = await writeContract(wagmiConfig, feeReq);
    feeTx = fh; i.onFeePaid?.(fh, fee);
    i.onStep?.("feeing");
    const fr = await waitForTransactionReceipt(wagmiConfig, { hash: fh, chainId, pollingInterval: 1_000, timeout: 5 * 60_000 }).catch(() => null);
    if (fr && fr.status !== "success") {
      // The hash exists but the money did not move: un-remember it, or the retry skips the fee
      // and the record shows a receipt link to a transaction that did nothing.
      feeTx = undefined; i.onFeeFailed?.(fh);
      throw new Error("The bridge fee transfer reverted; nothing was burned and nothing was charged.");
    }
  }

  i.onStep?.("burn");
  const hash = await sendBurn();
  i.onHash?.(hash);
  i.onStep?.("burning");
  let replaced: { reason: "replaced" | "repriced" | "cancelled"; transaction: { hash: Hex } } | null = null;
  let rcpt;
  try {
    rcpt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId, pollingInterval: 1_000, timeout: 10 * 60_000, onReplaced: (r) => { replaced = r as typeof replaced; } });
  } catch (e: any) {
    // A hash exists: a timeout OR an RPC hiccup while waiting is not a failed burn. The record
    // stays "submitted" and the poll re-reads the receipt.
    return { status: "pending", hash, fee, feeTx, note: isTimeout(e) ? undefined : `The RPC could not confirm the burn yet (${String(e?.shortMessage ?? e?.message ?? e).slice(0, 60)}).` };
  }
  const rep = replaced as { reason: "replaced" | "repriced" | "cancelled"; transaction: { hash: Hex } } | null;
  const burn = burnFromReceiptLogs(rcpt.logs);
  if (rcpt.status !== "success") throw new BurnCancelledError(rcpt.transactionHash, "reverted", `The burn reverted on ${i.src.name}; your USDC was not burned (gas was spent).`);
  if (!burn || burn.destinationDomain !== i.dst.domain || burn.amount !== burnAmount) {
    if (rep?.reason === "cancelled" || !burn) throw new BurnCancelledError(rcpt.transactionHash, "cancelled", "The burn was cancelled in your wallet; nothing was burned.");
    throw new BurnCancelledError(rcpt.transactionHash, "replaced", "The transaction that mined is not the burn that was requested; nothing to track under this hash.");
  }
  return { status: "burned", hash: rcpt.transactionHash, submittedHash: hash, burn, blockNumber: rcpt.blockNumber, fee, feeTx };
}
export const burnToArc = burnUsdc;

/** For a burn that was submitted but whose receipt was never seen (timeout, refresh): look
 *  again. `null` = still not mined (or unknown to this RPC). */
export async function checkBurnReceipt(chainId: number, hash: Hex): Promise<{ burn: BurnLog | null; reverted: boolean; blockNumber: bigint } | null> {
  try {
    const r = await getTransactionReceipt(wagmiConfig, { chainId, hash });
    return { burn: burnFromReceiptLogs(r.logs), reverted: r.status !== "success", blockNumber: r.blockNumber };
  } catch { return null; }
}

// ── the mint (from the user's own wallet, on the destination chain) ─────────────────────

/** Simulation of `receiveMessage` on `dst` from `owner`; a revert surfaces here as a readable
 *  message instead of a failed wallet signature. Pinned to the destination's own client so a
 *  wallet network change mid-flight cannot redirect it. */
async function simulateReceive(dst: CctpLane, owner: Address, message: Hex, attestation: Hex) {
  if (getAccount(wagmiConfig).chainId !== dst.id) throw new Error(`Switch your wallet to ${dst.name} (chain ${dst.id}) to mint.`);
  const client = getPublicClient(wagmiConfig, { chainId: dst.id });
  if (!client || client.chain.id !== dst.id) throw new Error(`${dst.id === ARC_CHAIN_ID ? "Arc Mainnet" : dst.name} read client is unavailable.`);
  const { request } = await client.simulateContract({
    account: owner, address: CCTP_V2.messageTransmitter, abi: messageTransmitterV2Abi,
    functionName: "receiveMessage", args: [message, attestation],
  });
  return request;
}
function assertWalletOn(dst: CctpLane, expected: { address: string; connectorUid?: string }) {
  const current = getAccount(wagmiConfig);
  if (dst.id === ARC_CHAIN_ID) { assertMintWallet(current, expected); return; }
  if (current.chainId !== dst.id) throw new Error(`Select ${dst.name} (${dst.id}) in your wallet before finalizing. No mint was submitted.`);
  if (current.address?.toLowerCase() !== expected.address.toLowerCase() || current.connector?.uid !== expected.connectorUid) {
    throw new Error("Your connected wallet changed. Reconnect the intended wallet and review the mint again. No mint was submitted.");
  }
}
export type MintOutcome = { status: "minted"; hash: Hex } | { status: "minted_elsewhere"; hash: Hex };

/** Submits `receiveMessage` on the destination and proves the mint with `usedNonces`
 *  afterwards - never with the receipt's status, which a wallet-cancel also reports as
 *  success. Resolves with the hash that mined the mint; throws when the mint is not proven. */
export async function finalizeWithWallet(message: Hex, attestation: Hex, nonce: Hex, onHash?: (h: Hex) => void, dstLane?: CctpLane): Promise<Hex> {
  // Arc unless told otherwise. (The `?? {…}` keeps a minimal module stub - the offline
  // finalize tests load this file with a trimmed "@/lib/cctp" - on the Arc path.)
  const dst: CctpLane = dstLane ?? ARC_LANE ?? ({ id: ARC_CHAIN_ID, name: "Arc" } as CctpLane);
  const acct = getAccount(wagmiConfig);
  if (!acct.address) throw new Error("Connect a wallet first.");
  const owner: Address = acct.address;
  const expectedWallet = { address: owner, connectorUid: acct.connector?.uid };
  if (acct.chainId !== dst.id) await switchChain(wagmiConfig, { chainId: dst.id });
  assertWalletOn(dst, expectedWallet);
  if (await isMintedOn(dst.id, nonce)) throw new Error(`This transfer was already minted on ${dst.name}.`);
  // Say the real reason in words before the wallet sees anything: on Arc the gas coin is
  // USDC, and a fresh recipient usually holds none of it yet.
  const gasSymbol = dst.id === ARC_CHAIN_ID ? "USDC" : "gas";
  const [gasBal, gasNeed] = await Promise.all([nativeBalance(dst.id, owner), finalizeGasEstimate(dst.id).catch(() => 0n)]);
  const need = gasNeed || 4_000_000_000_000_000n;
  if (gasBal < need) {
    throw new Error(`${owner.slice(0, 6)}…${owner.slice(-4)} holds ${Number(gasBal) / 1e18 === 0 ? "no" : (Number(gasBal) / 1e18).toFixed(4)} ${gasSymbol} on ${dst.name}, but the mint costs about ${(Number(need) / 1e18).toFixed(4)} ${gasSymbol} of gas. Fund this wallet on ${dst.name} (or finalize from any funded wallet), then try again.`);
  }
  let request;
  try { request = await simulateReceive(dst, owner, message, attestation); }
  catch (e: any) {
    const m = String(e?.shortMessage ?? e?.message ?? e);
    if (/insufficient funds/i.test(m)) throw new Error(`This wallet cannot pay the mint's gas on ${dst.name}. Fund it and try again.`);
    if (/nonce already used|already used/i.test(m)) throw new Error(`This transfer was already minted on ${dst.name}.`);
    if (/HTTP request failed|fetch|network|timeout/i.test(m)) throw new Error(`${dst.name} could not be reached to simulate the mint (${m.slice(0, 80)}). Nothing was sent - try again in a moment.`);
    throw new Error(`${dst.name} rejected the mint in simulation: ${m.slice(0, 160)}`);
  }
  assertWalletOn(dst, expectedWallet);
  // Chains are assembled at runtime, so the registry's ID type is `number`. Keep that generic
  // broad while pinning the actual request to the destination.
  const hash = await writeContract<typeof wagmiConfig, typeof messageTransmitterV2Abi, "receiveMessage", readonly [Hex, Hex], number>(
    wagmiConfig, { ...request, abi: messageTransmitterV2Abi, chainId: dst.id },
  );
  onHash?.(hash);
  let mined: Hex = hash;
  let receiptOk: boolean | null = null;
  try {
    const rcpt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: dst.id, pollingInterval: 1_000, timeout: 3 * 60_000, onReplaced: (r) => { mined = r.transaction.hash; onHash?.(mined); } });
    mined = rcpt.transactionHash;
    receiptOk = rcpt.status === "success";
  } catch (e: any) {
    if (!isTimeout(e)) throw e;
  }
  if (!(await isMintedOn(dst.id, nonce))) throw new Error(`The mint is not yet verified on ${dst.name}. Keep tracking its transaction hash before considering another submission.`);
  // The nonce is consumed, but if OUR transaction reverted, someone else's mint landed first:
  // the money arrived, this hash did not deliver it.
  if (receiptOk === false) throw new MintedElsewhereError(mined, `Another transaction minted this transfer first; yours reverted and only gas was spent. The USDC is on ${dst.name}.`);
  return mined;
}
export class MintedElsewhereError extends Error { constructor(readonly hash: Hex, msg: string) { super(msg); } }

// ── server proxy (Circle attestation API, queue, optional relayer) ──────────────────────
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function api(qs: string, init?: RequestInit, attempt = 0): Promise<any> {
  const r = await fetch(withBase(`/api/cctp?${qs}`), { cache: "no-store", ...init });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) {
    if ((r.status === 502 || r.status === 504) && attempt < 2 && !init) { await sleep(800 * 2 ** attempt); return api(qs, init, attempt + 1); }
    throw Object.assign(new Error(d?.error || `request failed (${r.status})`), { status: r.status, data: d });
  }
  return d;
}
export async function fetchFees(sourceDomain: number, destinationDomain: number = ARC_DOMAIN, fresh = false): Promise<FeeSchedule> {
  return feeSchedule((await api(`action=fees&src=${sourceDomain}&dst=${destinationDomain}${fresh ? "&fresh=1" : ""}`)).rows);
}
export interface StatusResult {
  status: "pending_confirmations" | "complete" | "unknown";
  notFound?: boolean;
  version: number | null; eventNonce: Hex | null; message: Hex | null; attestation: Hex | null; delayReason: string | null;
  decoded: null | { sourceDomain: number; destinationDomain: number; mintRecipient: Hex | null; amount: string | null; feeExecuted: string | null; minFinalityThreshold: number | null; finalityThresholdExecuted: number | null; expirationBlock: string | null };
  sourceDomain: number | null; destinationDomain: number | null; destinationChainId: number | null;
  /** The destination's answer: true = the nonce is consumed (the money arrived); false = not
   *  yet; null = not attested yet OR the destination unreadable (then `mintedError` says so). */
  minted: boolean | null; mintedError?: string;
  expirationBlock: string | null; dstHead: string | null; arcHead: string | null; expired: boolean | null;
  /** "unknown" = the destination node has never seen the mint hash: it was dropped. */
  arcTxStatus?: "pending" | "success" | "reverted" | "unknown";
  /** The burn asked Circle to deliver it, and Circle's word on that delivery (older servers omit these). */
  forwarded?: boolean; forwardState?: string | null; forwardTxHash?: Hex | null;
}
export async function fetchStatus(sourceDomain: number, burnTx: string, mintTx?: string): Promise<StatusResult> {
  return api(`action=status&src=${sourceDomain}&tx=${burnTx}${mintTx ? `&arcTx=${mintTx}` : ""}`);
}

/** "Has Circle attested this burn yet?", asked of Circle DIRECTLY from the browser.
 *
 *  Why it exists: while a burn is only waiting to be attested, that yes/no is the ONLY thing
 *  that can change, and routing the question through our own server adds a second network hop
 *  plus the age of the server's cache to every second the user spends watching a spinner.
 *  Circle serves this endpoint with `access-control-allow-origin: *`, so the browser can ask
 *  it itself. It also means each visitor spends their own rate limit instead of a shared one.
 *
 *  It is a PROBE and nothing else. A "yes" only ends the wait; the message, the attestation
 *  and the destination chain's own view of whether the nonce is already spent are still read
 *  from our server exactly as before, so nothing answered here can steer or forge a mint.
 *  Anything short of a clear answer - blocked request, 404, unfamiliar shape, timeout -
 *  returns null and the caller polls the server as it always did.
 *
 *  The one thing it changes for the user: their browser now talks to Circle directly, so
 *  Circle sees the request. Their burn is already public on the chain Circle is attesting. */
export async function attestedDirect(sourceDomain: number, burnTx: string): Promise<boolean | null> {
  if (!isTxHash(burnTx)) return null;
  try {
    const r = await fetch(`${IRIS_API}/v2/messages/${sourceDomain}?transactionHash=${burnTx}`, {
      signal: AbortSignal.timeout(6_000), headers: { accept: "application/json" }, cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer",
    });
    if (!r.ok) return null; // 404 = Circle has no record yet; let the server path decide what that means
    const body = await r.json();
    const complete = attestationComplete(body);
    // A burn Circle has flagged as delayed must show that reason, and the reason only travels
    // with the full status - so a delay ends the fast path and the caller polls the server.
    return complete === false && irisDelayReason(body) ? null : complete;
  } catch { return null; }
}
export interface RelayerInfo { enabled: boolean; funded: boolean | null; guards?: "kv" | "process" | null; sweeper?: "interval" | "cron" | "none"; queue?: boolean; reason?: string | null; unreachable?: boolean }
export async function fetchRelayer(): Promise<RelayerInfo> {
  try { return await api("action=relayer"); } catch { return { enabled: false, funded: null, unreachable: true }; }
}
const post = (action: string, body: unknown) => api(`action=${action}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
/** Tell the server about a burn so its queue finalizes it even after this tab closes. */
export async function registerBurn(sourceDomain: number, destinationDomain: number, burnTx: string): Promise<{ queued: boolean; relayer: boolean; reason?: string }> {
  return post("register", { src: sourceDomain, dst: destinationDomain, tx: burnTx });
}
export type RelayResult = { arcTx?: Hex; pending?: boolean; alreadyMinted?: boolean; inProgress?: boolean };
export async function relayFinalize(sourceDomain: number, burnTx: string): Promise<RelayResult> {
  return post("finalize", { src: sourceDomain, tx: burnTx });
}
export async function requestReattest(sourceDomain: number, burnTx: string): Promise<{ requested?: boolean; alreadyMinted?: boolean }> {
  return post("reattest", { src: sourceDomain, tx: burnTx });
}

// ── local persistence of transfers ─────────────────────────────────────────────────────
// React state is the source of truth while the page lives; storage is the copy that
// survives a refresh. Every write is best-effort (private mode, quota) and every read
// migrates the previous record shape.
export function loadTransfers(): CctpTransfer[] {
  try {
    if (typeof localStorage === "undefined") return [];
    const v2 = localStorage.getItem(TRANSFERS_KEY);
    const v1 = localStorage.getItem(TRANSFERS_KEY_V1);
    const rows = [...(v2 ? JSON.parse(v2) : []), ...(v1 ? JSON.parse(v1) : [])];
    const seen = new Set<string>(); const out: CctpTransfer[] = [];
    for (const r of rows) { const t = migrateTransfer(r); if (t && !seen.has(t.id)) { seen.add(t.id); out.push(t); } }
    out.sort((a, b) => b.createdAt - a.createdAt);
    if (v1) { localStorage.setItem(TRANSFERS_KEY, JSON.stringify(out)); localStorage.removeItem(TRANSFERS_KEY_V1); }
    return out;
  } catch { return []; }
}
export function saveTransfers(list: CctpTransfer[]): void {
  try { localStorage.setItem(TRANSFERS_KEY, JSON.stringify(list)); } catch { /* the UI still holds the list in memory */ }
}
// ── the unspent-fee record ─────────────────────────────────────────────────────────────
// The 2% fee is its own irreversible USDC transfer, sent BEFORE the burn. If the user then
// rejects the burn prompt, that fee is paid and nothing else exists to show for it: no transfer
// row (those are created from the burn hash, which never arrived) and, until this, no record at
// all beyond one in-memory variable. A refresh, or simply bridging something else in between,
// erased it - and the next attempt charged the fee a second time.
//
// So it is written to disk, keyed by the exact intent it was paid for (source, destination,
// amount, recipient). A retry of the SAME transfer reuses it; a different transfer does not
// match and correctly pays its own fee. Entries expire after a day, long after any burn the
// user is still going to sign.
const FEE_PAID_KEY = "0xvault.cctp.feepaid.v1";
const FEE_PAID_TTL = 24 * 60 * 60_000;
export interface PaidFee { hash: Hex; amount: string; at: number }
type PaidFees = Record<string, PaidFee>;
function readPaidFees(): PaidFees {
  try {
    const raw = JSON.parse(localStorage.getItem(FEE_PAID_KEY) || "{}") as PaidFees;
    if (!raw || typeof raw !== "object") return {};
    const now = Date.now();
    const kept: PaidFees = {};
    for (const [k, v] of Object.entries(raw)) if (v && typeof v.at === "number" && now - v.at < FEE_PAID_TTL) kept[k] = v;
    return kept;
  } catch { return {}; }
}
const writePaidFees = (m: PaidFees) => { try { localStorage.setItem(FEE_PAID_KEY, JSON.stringify(m)); } catch { /* memory-only for this tab */ } };
/** Identifies the transfer a fee was paid for. Anything that changes what the burn will do has
 *  to be in here, or a fee paid for one transfer would be credited against a different one. */
export const feeIntentKey = (src: CctpLane, dst: CctpLane, amount: bigint, recipient: string) =>
  `${src.id}:${dst.id}:${amount.toString()}:${recipient.toLowerCase()}`;
export function rememberFeePaid(key: string, hash: Hex, amount: bigint): void {
  const m = readPaidFees(); m[key] = { hash, amount: amount.toString(), at: Date.now() }; writePaidFees(m);
}
export const recallFeePaid = (key: string): PaidFee | undefined => readPaidFees()[key];
export function forgetFeePaid(key: string): void {
  const m = readPaidFees(); if (!(key in m)) return; delete m[key]; writePaidFees(m);
}

export function newTransfer(src: CctpLane, dst: CctpLane, burnTx: Hex, amount: bigint, recipient: Address, mode: TransferMode, phase: CctpTransfer["phase"] = "submitted", forwarded = false): CctpTransfer {
  const now = Date.now();
  return { v: 2, id: transferId(src.domain, burnTx), sourceChainId: src.id, sourceDomain: src.domain, destinationChainId: dst.id, destinationDomain: dst.domain, burnTx: burnTx.toLowerCase() as Hex, amount: amount.toString(), recipient: recipient.toLowerCase() as Hex, mode, createdAt: now, phase, nextPollAt: now + 1_500, ...(forwarded ? { forwarded: true } : {}) };
}

/** Hand the connected wallet Arc's network details, spelled out.
 *
 *  This exists because of one fact people meet exactly once, painfully: on Arc, USDC IS the gas
 *  coin. It is the NATIVE currency at 18 decimals, so a wallet shows it as the account balance,
 *  not in the token list - and only if the network was added with `nativeCurrency.symbol` USDC.
 *  Added with the wrong symbol (or pointed at a dead RPC), the wallet shows 0 while the money
 *  sits there. `wallet_addEthereumChain` with the verified values fixes that in one click.
 *
 *  The same money also has an ERC-20 view at 0x3600…0000 with SIX decimals. Importing that as a
 *  token makes a wallet display the balance twice, so this never suggests it. */
export async function addArcToWallet(): Promise<"added" | "exists"> {
  const acct = getAccount(wagmiConfig);
  const provider = (await acct.connector?.getProvider?.()) as { request?: (a: { method: string; params?: unknown[] }) => Promise<unknown> } | undefined;
  if (!provider?.request) throw new Error("Connect a wallet first.");
  const rpc = (process.env.NEXT_PUBLIC_RPC_ARC_MAINNET ?? "").trim() || ARC_PUBLIC_RPC || "https://rpc.mainnet.arc.io";
  try {
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [{
        chainId: "0x13b2", // 5042
        chainName: "Arc",
        nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
        rpcUrls: [rpc],
        blockExplorerUrls: [ARC_EXPLORER || "https://arc-scan.org"],
      }],
    });
    return "added";
  } catch (e: any) {
    // 4001 = the user declined. Anything else usually means the wallet already holds an Arc
    // entry and will not overwrite it - which is precisely the broken case, so say so.
    if (e?.code === 4001) throw new Error("Cancelled.");
    throw new Error("Your wallet already has an Arc network saved and won't replace it. Delete \u201cArc\u201d in the wallet's network list, then press this again.");
  }
}

export const txUrl = (lane: CctpLane | undefined, hash: string) => (lane?.explorer ? `${lane.explorer.replace(/\/$/, "")}/tx/${hash}` : "");
export const addressUrl = (lane: CctpLane | undefined, addr: string) => (lane?.explorer ? `${lane.explorer.replace(/\/$/, "")}/address/${addr}` : "");
export const arcTxUrl = (hash: string) => txUrl(ARC_LANE, hash);
export const arcAddressUrl = (addr: string) => addressUrl(ARC_LANE, addr);
export const sourceTxUrl = txUrl;
