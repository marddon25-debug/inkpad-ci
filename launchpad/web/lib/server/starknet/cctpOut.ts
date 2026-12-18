import "server-only";
import { CairoByteArray } from "starknet";
import { encodeFunctionData } from "viem";
import { ARC_LANE, CCTP_V2, FINALITY, FORWARD_HOOK_DATA, IRIS_API, feeSchedule, forwardBudget, forwardPhase, maxFeeFor, messageHeader, messageTransmitterV2Abi, type CctpLane, type FeeSchedule, type TransferMode } from "../../cctp";
import { CCTP_SOURCE_CHAINS } from "../../generated/cctpChains";
import { hexFelt, snAddress, u256, type SnCall } from "../../starknet/encode";
import { irisFetch } from "../iris";
import { evmRead, evmReceiptOk, evmRpcs } from "./bridgeRpc";
import { address, getAddressEncoder } from "@solana/kit";
import { SOLANA_CCTP_DOMAIN, forwardHookData, usdcAta } from "../../solarc/solCctp";
import { SOL_RPCS } from "./srcswap";
import { solanaLanded } from "./bridge";

/**
 * Circle CCTP V2 OUT of Starknet (domain 25): native USDC is burned on Starknet and minted as native USDC on an
 * EVM chain. Every burn carries Circle's Forwarding hook, so Circle submits the destination mint itself: the
 * receiver needs no gas there and nobody has to come back to finish.
 *
 *   fast      finality 1000: Circle's fast fee (12 bps to most chains, 3 bps to Arc, live) + delivery; ~20 s attestation
 *   standard  finality 2000: no protocol fee, delivery only; waits for Starknet's L1 finality (hours)
 *
 * With forwarding, Circle charges feeExecuted == maxFee (measured on 44 forwarded burns, lib/cctp.ts), so maxFee is
 * the PRICE, and receive = burn - maxFee exactly. Calldata is built here from our own values only.
 */
export const STARKNET_DOMAIN = 25;
export const SN_TOKEN_MESSENGER = "0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a";
export const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
/** Typical delivery time, seconds: fast = Circle's attestation (~4 Starknet blocks) + its mint; standard = Starknet's
 *  proof reaching L1 finality (Circle: 2-4 h). Estimates, said as such in the UI. */
export const CCTP_OUT_SECONDS: Record<TransferMode, number> = { fast: 40, standard: 3 * 3600 };
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });

/** Where a Starknet burn can be minted: every CCTP V2 EVM chain, plus Arc. */
export const CCTP_OUT_LANES: CctpLane[] = [...CCTP_SOURCE_CHAINS, ARC_LANE];
export const cctpOutLane = (chainId: unknown): CctpLane | null => CCTP_OUT_LANES.find((l) => l.id === Number(chainId)) ?? null;

/**
 * Solana (domain 5) as a destination. Circle's Forwarding Service mints on Solana too (developers.circle.com/cctp,
 * "Forwarding Service" column: Solana yes; fee API 25 -> 5 ?forward=true answered 2026-12-12: 12 bps fast, delivery
 * ~0.07 USDC, ~0.115 with the account setup). The mint recipient is the receiver's USDC token account (ATA), not the
 * wallet; when that account doesn't exist yet the hook asks Circle to create it (0x01 + owner, `includeRecipientSetup`).
 * The receiver needs no SOL and signs nothing for the USDC to land.
 */
export const SOLANA_OUT = { domain: SOLANA_CCTP_DOMAIN, name: "Solana" } as const;
export type CctpOutDest = { domain: number; name: string; solana: boolean };
/** Where Circle CCTP takes a Starknet burn on this network: an EVM lane by chain id, or Solana. null = no lane. */
export function cctpOutDest(type: unknown, chainId: unknown): CctpOutDest | null {
  if (type === "solana") return { ...SOLANA_OUT, solana: true };
  if (type !== "evm") return null;
  const l = cctpOutLane(chainId);
  return l ? { domain: l.domain, name: l.name, solana: false } : null;
}
const SOL_ADDR = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const solBytes = (a: string) => new Uint8Array(getAddressEncoder().encode(address(a)));
const bytesBig = (b: Uint8Array) => BigInt("0x" + Buffer.from(b).toString("hex"));
/** A Solana wallet's USDC token account (ATA) as CCTP's u256 mint recipient. */
export async function solanaRecipient(owner: string): Promise<bigint> {
  if (!SOL_ADDR.test(owner)) throw bad("that isn't a Solana address");
  let v: bigint;
  try { v = bytesBig(solBytes(await usdcAta(address(owner)))); } catch { throw bad("that isn't a Solana address"); }
  if (v === 0n) throw bad("that isn't a Solana address");
  return v;
}
/** Does the Solana wallet already have its USDC account? true / false, or null when no Solana node answered. */
export async function solanaUsdcAccountExists(owner: string): Promise<boolean | null> {
  if (!SOL_ADDR.test(owner)) return null;
  let ata: string;
  try { ata = await usdcAta(address(owner)); } catch { return null; }
  for (const url of SOL_RPCS()) {
    try {
      const r = await fetch(url, { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [ata, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }] }), signal: AbortSignal.timeout(6000) });
      const j = (await r.json().catch(() => null)) as { result?: { value: unknown }; error?: unknown } | null;
      if (!j || j.error || !j.result || !("value" in j.result)) continue;
      return j.result.value !== null;
    } catch {
      /* next endpoint */
    }
  }
  return null;
}

const feeCache = new Map<string, { at: number; v: FeeSchedule }>();
/** Circle's fee + delivery price for Starknet -> domain (cached 60 s). `recipientSetup`: Solana only, the delivery
 *  price when Circle also creates the receiver's USDC account. */
export async function cctpOutFees(domain: number, recipientSetup = false): Promise<FeeSchedule> {
  const setup = recipientSetup && domain === SOLANA_CCTP_DOMAIN;
  const key = `${domain}:${setup ? 1 : 0}`;
  const hit = feeCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const r = await irisFetch(`${IRIS_API}/v2/burn/USDC/fees/${STARKNET_DOMAIN}/${domain}?forward=true${setup ? "&includeRecipientSetup=true" : ""}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw bad("Circle's fee service didn't answer - try again", 503);
  const v = feeSchedule(await r.json().catch(() => null));
  feeCache.set(key, { at: Date.now(), v });
  return v;
}

export interface CctpOutQuote { mode: TransferMode; burn: bigint; maxFee: bigint; protocolFee: bigint; delivery: bigint; receive: bigint; bps: number; seconds: number }
/** The exact split for burning `burn` USDC (6 dp). null = that mode isn't offered on this lane right now. */
export function cctpOutSplit(burn: bigint, s: FeeSchedule, mode: TransferMode): CctpOutQuote | null {
  const bps = mode === "fast" ? s.fastBps : s.standardBps;
  const fwd = mode === "fast" ? s.forward.fast : s.forward.standard;
  if (bps === null || !fwd) return null; // no forwarding = the receiver would need gas: not offered
  const protocolFee = maxFeeFor(burn, bps);
  const delivery = forwardBudget(fwd);
  const maxFee = protocolFee + delivery;
  if (maxFee >= burn) return null;
  return { mode, burn, maxFee, protocolFee, delivery, receive: burn - maxFee, bps, seconds: CCTP_OUT_SECONDS[mode] };
}

/** An EVM address as CCTP's u256 mint recipient. */
export function evmRecipient(a: string): bigint {
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw bad("that isn't an EVM address");
  const v = BigInt(a);
  if (v === 0n) throw bad("that isn't an EVM address");
  return v;
}

/** Circle's forwarding hook as a Cairo ByteArray (calldata felts). `hex`: the Solana variant asking Circle to create
 *  the receiver's USDC account (65 bytes); the plain 32-byte hook otherwise. */
export function forwardHookFelts(hex: string = FORWARD_HOOK_DATA): string[] {
  const bytes = Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
  return new CairoByteArray(bytes).toApiRequest().map((x) => hexFelt(BigInt(x as string)));
}

/** approve(USDC -> TokenMessengerMinterV2) + deposit_for_burn_with_hook(...), forwarding on, no destination caller.
 *  To Solana (`solana` set): the recipient is the wallet's USDC account (`solana.ata`, from solanaRecipient), and with
 *  `solana.setup` the hook asks Circle to create that account for the wallet `recipient`. */
export function cctpOutCalls(p: { burn: bigint; domain: number; recipient: string; mode: TransferMode; maxFee: bigint; solana?: { ata: bigint; setup: boolean } }): SnCall[] {
  if (p.burn <= 0n) throw bad("enter an amount");
  if (p.maxFee >= p.burn) throw bad("the amount is too small for Circle's fee");
  const toSolana = p.domain === SOLANA_CCTP_DOMAIN;
  if (!toSolana && !CCTP_OUT_LANES.some((l) => l.domain === p.domain)) throw bad("Circle CCTP doesn't reach that chain from Starknet");
  if (toSolana && (!p.solana || p.solana.ata <= 0n)) throw bad("that isn't a Solana address");
  const mintRecipient = toSolana ? p.solana!.ata : evmRecipient(p.recipient);
  const hook = toSolana && p.solana!.setup ? forwardHookFelts(forwardHookData(solBytes(p.recipient))) : forwardHookFelts();
  const messenger = snAddress(SN_TOKEN_MESSENGER), usdc = snAddress(SN_USDC);
  return [
    { contract_address: usdc, entry_point: "approve", calldata: [hexFelt(BigInt(messenger)), ...u256(p.burn)] },
    {
      contract_address: messenger,
      entry_point: "deposit_for_burn_with_hook",
      calldata: [
        ...u256(p.burn), hexFelt(p.domain), ...u256(mintRecipient), hexFelt(BigInt(usdc)), ...u256(0n), ...u256(p.maxFee), hexFelt(FINALITY[p.mode]),
        ...hook,
      ],
    },
  ];
}

/** Engine vocabulary (components/starknet/bridgeOutEngine): user_transfer_pending -> ls_transfer_pending -> completed | failed. */
/** "mint_needed": Circle won't deliver; `mint` is the attested message the receiver can submit on the destination. */
export type CctpOutStatus = {
  status: "user_transfer_pending" | "ls_transfer_pending" | "completed" | "failed" | "mint_needed"; txs: { type: string; url: string }[]; fail?: string;
  mint?: { chainId: number; chain: string; message: string; attestation: string };
};

async function receiptOk(lane: CctpLane, hash: string): Promise<boolean | null> {
  // Every known endpoint for the chain (Arc's public node rate-limits): one refusal is "unknown", not "pending forever".
  return evmReceiptOk(evmRpcs(lane.rpc, lane.id), hash);
}

/**
 * Progress of one Starknet burn. "completed" only once Circle's forwarded mint is LANDED on the destination (its
 * receipt read from the destination chain with status 1), never on Circle's word alone.
 */
export async function cctpOutStatus(txHash: string): Promise<CctpOutStatus> {
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("bad transfer");
  const hash = "0x" + BigInt(txHash).toString(16).padStart(64, "0");
  const r = await irisFetch(`${IRIS_API}/v2/messages/${STARKNET_DOMAIN}?transactionHash=${hash}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return { status: "user_transfer_pending", txs: [] };
  const j = (await r.json().catch(() => null)) as { messages?: { status?: string; message?: string; attestation?: string; forwardState?: string; forwardTxHash?: string }[] } | null;
  const m = j?.messages?.[0];
  if (!m || m.status !== "complete" || !m.message || !m.attestation || m.attestation === "PENDING") return { status: "user_transfer_pending", txs: [] };
  let head: ReturnType<typeof messageHeader>;
  try { head = messageHeader(m.message); } catch { return { status: "user_transfer_pending", txs: [] }; }
  if (head.sourceDomain !== STARKNET_DOMAIN) throw bad("that isn't a transfer out of Starknet");
  if (head.destinationDomain === SOLANA_CCTP_DOMAIN) return solanaOutStatus(m.forwardTxHash, m.forwardState);
  const lane = CCTP_OUT_LANES.find((l) => l.domain === head.destinationDomain) ?? null;
  if (!lane) return { status: "failed", txs: [], fail: "unknown destination chain" };
  const fwd = typeof m.forwardTxHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(m.forwardTxHash) ? m.forwardTxHash : null;
  const txs = fwd ? [{ type: `delivery on ${lane.name}`, url: `${lane.explorer}/tx/${fwd}` }] : [];
  const ok = fwd ? await receiptOk(lane, fwd) : null;
  if (ok === true) return { status: "completed", txs };
  // Anyone's mint counts once it's on chain (the nonce is used on the destination): Circle's, the user's own, a relayer's.
  if (await nonceUsed(lane, head.nonce)) return { status: "completed", txs };
  // Circle won't deliver (or its mint reverted): the attested message can be minted by anyone, the receiver included.
  if (forwardPhase(m.forwardState) === "failed" || ok === false)
    return { status: "mint_needed", txs, fail: `Circle didn't deliver it. Your USDC is safe: mint it on ${lane.name} yourself (you pay that chain's gas).`, mint: { chainId: lane.id, chain: lane.name, message: m.message, attestation: m.attestation } };
  return { status: "ls_transfer_pending", txs };
}

/** MessageTransmitterV2.usedNonces(nonce) on the destination (same address on every CCTP V2 EVM chain). */
async function nonceUsed(lane: CctpLane, nonce: `0x${string}`): Promise<boolean> {
  const data = encodeFunctionData({ abi: messageTransmitterV2Abi, functionName: "usedNonces", args: [nonce] });
  const r = await evmRead<string>(evmRpcs(lane.rpc, lane.id), "eth_call", [{ to: CCTP_V2.messageTransmitter, data }, "latest"]);
  return !!r && r !== "0x" && BigInt(r) !== 0n;
}

/** A burn to Solana: "completed" only once Circle's forwarded mint is confirmed on Solana (its signature read there),
 *  never on Circle's word alone. Circle failing to deliver keeps it open (mint_needed, no EVM mint payload). */
async function solanaOutStatus(forwardTxHash: unknown, forwardState: unknown): Promise<CctpOutStatus> {
  const sig = typeof forwardTxHash === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(forwardTxHash) ? forwardTxHash : null;
  const txs = sig ? [{ type: "delivery on Solana", url: `https://solscan.io/tx/${sig}` }] : [];
  const ok = sig ? await solanaLanded(sig) : null;
  if (ok === true) return { status: "completed", txs };
  if (forwardPhase(typeof forwardState === "string" ? forwardState : undefined) === "failed" || ok === false)
    return { status: "mint_needed", txs, fail: "Circle didn't deliver it on Solana yet. Your USDC is safe in the attested Circle message: it can still be minted on Solana." };
  return { status: "ls_transfer_pending", txs };
}
