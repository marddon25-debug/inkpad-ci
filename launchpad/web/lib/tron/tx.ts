// Building, checking, broadcasting and confirming Tron contract calls, wallet-agnostic.
//
//   1. simulate   POST /wallet/triggerconstantcontract as the user (msg.sender, call_value): a
//                 call the chain would refuse stops here with its reason, before any wallet.
//   2. price      energy_used x getEnergyFee (chain parameter, 100 sun today) x 1.5 margin =
//                 fee_limit, capped (1,500 TRX trades / 3,000 TRX launches). Shown to the user.
//   3. build      POST /wallet/triggersmartcontract returns the UNSIGNED transaction. Checked
//                 against what we asked for (owner, contract, data, call_value, fee_limit, and
//                 txID = sha256(raw_data_hex)) so a bad node cannot slip in another call.
//   4. sign       by the wallet (adapter.signTransaction). Checked: same txID / raw bytes, and
//                 the signature recovers to the connected account.
//   5. broadcast  POST /wallet/broadcasttransaction, then poll /wallet/gettransactioninfobyid.
import { decodeEventLog, recoverAddress, sha256, type Abi, type Hex } from "viem";
import { hexToTron, tronToEvm, tronToHex41 } from "./address";
import { gridMessage, type TronGrid } from "./grid";
import { explainRevert, triggerConstant, TronCallError, type EncodedCall } from "./pad";
import { transferBody, verifyTransferBuilt, type TronTransferTx } from "./appFee";

export const SUN = 1_000_000n;
export const TRADE_FEE_CAP_SUN = 1_500n * SUN;
export const LAUNCH_FEE_CAP_SUN = 3_000n * SUN;
/** A floor so a tiny estimate (or a node that under-reports) still leaves headroom. */
export const MIN_FEE_LIMIT_SUN = 5n * SUN;

export interface ChainParams { energyFee: number; transactionFee: number }

const paramCache = new Map<string, { at: number; v: ChainParams }>();
export async function readChainParams(grid: TronGrid): Promise<ChainParams> {
  const hit = paramCache.get(grid.fullHost);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.v;
  const r = await grid.post<{ chainParameter?: { key: string; value?: number }[] }>("/wallet/getchainparameters", {});
  const get = (k: string, d: number) => Number(r.chainParameter?.find((p) => p.key === k)?.value ?? d);
  const v = { energyFee: get("getEnergyFee", 100), transactionFee: get("getTransactionFee", 1000) };
  paramCache.set(grid.fullHost, { at: Date.now(), v });
  return v;
}

export interface FeeEstimate {
  energy: number;
  /** Energy price, sun per unit. */
  energyPrice: number;
  /** TRX burned for the energy if the account has none staked (sun). */
  energyBurnSun: bigint;
  /** Bandwidth burn if the free daily bandwidth is used up (sun, approximate). */
  bandwidthSun: bigint;
  /** fee_limit put in the transaction: the most energy burn it can ever cost (sun). */
  feeLimitSun: bigint;
  /** The 1.5x estimate was above the cap, so the cap was used. */
  capped: boolean;
}

/** energy x price x 1.5, floored at MIN_FEE_LIMIT_SUN, capped at `capSun`. */
export function feeFromEnergy(energy: number, energyPrice: number, capSun: bigint, txBytes = 400, bandwidthPrice = 1000): FeeEstimate {
  const burn = BigInt(Math.max(0, Math.ceil(energy))) * BigInt(Math.max(0, Math.ceil(energyPrice)));
  let limit = (burn * 3n + 1n) / 2n;
  if (limit < MIN_FEE_LIMIT_SUN) limit = MIN_FEE_LIMIT_SUN;
  const capped = limit > capSun;
  if (capped) limit = capSun;
  return { energy, energyPrice, energyBurnSun: burn, bandwidthSun: BigInt(txBytes) * BigInt(bandwidthPrice), feeLimitSun: limit, capped };
}

export interface TronTx {
  txID: string;
  raw_data: {
    contract: { parameter: { value: { owner_address?: string; contract_address?: string; data?: string; call_value?: number }; type_url?: string }; type: string }[];
    fee_limit?: number;
    expiration?: number;
    [k: string]: unknown;
  };
  raw_data_hex: string;
  visible?: boolean;
  signature?: string[];
}

export class TronTxError extends Error {
  txid?: string;
  constructor(message: string, txid?: string) {
    super(message);
    this.name = "TronTxError";
    this.txid = txid;
  }
}

export interface CallSpec {
  owner: string;
  contract: string;
  call: EncodedCall;
  callValue?: bigint;
}

/** Simulate as the user. Throws TronTxError with the contract's reason when it would revert. */
export async function simulateCall(grid: TronGrid, s: CallSpec): Promise<{ energy: number; result: Hex }> {
  const r = await triggerConstant(grid, { contract: s.contract, call: s.call, owner: s.owner, callValue: s.callValue });
  if (!r.ok) throw new TronTxError(r.revert ?? "The contract refused it.");
  return { energy: r.energyUsed, result: r.result };
}

/** Check an unsigned transaction is exactly the call we asked for. Throws on any mismatch. */
export function verifyBuilt(tx: TronTx, s: CallSpec & { feeLimitSun: bigint }, nowMs = Date.now()): void {
  const bad = (why: string) => { throw new TronTxError(`The node built a different transaction than requested (${why}). Nothing was signed.`); };
  if (!tx || typeof tx.txID !== "string" || typeof tx.raw_data_hex !== "string" || !tx.raw_data) bad("malformed");
  const raw = tx.raw_data_hex.toLowerCase();
  if (!/^([0-9a-f]{2})+$/.test(raw)) bad("raw bytes");
  if (sha256(`0x${raw}` as Hex).slice(2) !== tx.txID.toLowerCase()) bad("txID");
  const c = tx.raw_data.contract;
  if (!Array.isArray(c) || c.length !== 1 || c[0].type !== "TriggerSmartContract") bad("contract type");
  const v = c[0].parameter?.value ?? {};
  const owner = tronToHex41(s.owner);
  const target = tronToHex41(s.contract);
  const data = s.call.data.slice(2).toLowerCase();
  if ((v.owner_address ?? "").toLowerCase() !== owner) bad("owner");
  if ((v.contract_address ?? "").toLowerCase() !== target) bad("contract");
  if ((v.data ?? "").toLowerCase() !== data) bad("call data");
  if (BigInt(v.call_value ?? 0) !== (s.callValue ?? 0n)) bad("TRX amount");
  if (BigInt(tx.raw_data.fee_limit ?? 0) !== s.feeLimitSun) bad("fee limit");
  // The protobuf bytes that are signed carry the same fields verbatim.
  if (!raw.includes(owner) || !raw.includes(target) || !raw.includes(data)) bad("signed bytes");
  if (typeof tx.raw_data.expiration === "number" && tx.raw_data.expiration <= nowMs) bad("already expired");
}

/** POST /wallet/triggersmartcontract: the unsigned transaction, verified. */
export async function buildCall(grid: TronGrid, s: CallSpec & { feeLimitSun: bigint }): Promise<TronTx> {
  const body: Record<string, unknown> = {
    owner_address: tronToHex41(s.owner),
    contract_address: tronToHex41(s.contract),
    function_selector: s.call.signature,
    parameter: s.call.parameter,
    fee_limit: Number(s.feeLimitSun),
    call_value: Number(s.callValue ?? 0n),
    visible: false,
  };
  const r = await grid.post<{ result?: { result?: boolean; code?: string; message?: string }; transaction?: TronTx; Error?: string }>("/wallet/triggersmartcontract", body);
  if (r.Error) throw new TronTxError(`TronGrid: ${r.Error}`);
  if (!r.result?.result || !r.transaction) throw new TronTxError(explainRevert(undefined, r.result?.message || r.result?.code));
  verifyBuilt(r.transaction, s);
  return r.transaction;
}

export interface PreparedCall {
  spec: CallSpec;
  tx: TronTx;
  fee: FeeEstimate;
}

/** Simulate, price and build. The fee estimate is what the UI shows before the wallet opens. */
/** Energy a curve buy can need if it turns out to be the one that GRADUATES the launch
 *  (SunSwap createPair + first mint + LP burn: 2.5M measured on Nile and mainnet, plus room for a
 *  rebalance). java-tron has no 63/64 rule, so an under-funded graduating buy is not deferred - it
 *  fails and burns its whole fee_limit. Buys near the target are therefore priced for graduation. */
export const GRADUATION_ENERGY = 4_000_000;

export async function prepareCall(grid: TronGrid, s: CallSpec, capSun: bigint, minEnergy = 0): Promise<PreparedCall> {
  const sim0 = await simulateCall(grid, s);
  const sim = { ...sim0, energy: Math.max(sim0.energy, minEnergy) };
  const params = await readChainParams(grid);
  const fee0 = feeFromEnergy(sim.energy, params.energyFee, capSun);
  const tx = await buildCall(grid, { ...s, feeLimitSun: fee0.feeLimitSun });
  // Bandwidth: the transaction bytes plus one 65-byte signature and protobuf framing.
  const fee = feeFromEnergy(sim.energy, params.energyFee, capSun, tx.raw_data_hex.length / 2 + 65 + 64, params.transactionFee);
  return { spec: s, tx, fee };
}

/** Estimate only (no build): for showing the cost next to a quote. */
export async function estimateCall(grid: TronGrid, s: CallSpec, capSun: bigint): Promise<FeeEstimate> {
  const sim = await simulateCall(grid, s);
  const params = await readChainParams(grid);
  return feeFromEnergy(sim.energy, params.energyFee, capSun, 400, params.transactionFee);
}

/** The wallet must return OUR transaction, signed by the connected account. */
export async function verifySigned(unsigned: TronTx, signed: TronTx, owner: string): Promise<void> {
  if (!signed || signed.txID !== unsigned.txID || signed.raw_data_hex !== unsigned.raw_data_hex) {
    throw new TronTxError("The wallet returned a different transaction. Nothing was sent.");
  }
  const sig = signed.signature?.[0];
  if (!sig || !/^(0x)?[0-9a-fA-F]{130}$/.test(sig)) throw new TronTxError("The wallet returned no valid signature. Nothing was sent.");
  let who: string;
  try {
    who = await recoverAddress({ hash: `0x${unsigned.txID}` as Hex, signature: (sig.startsWith("0x") ? sig : `0x${sig}`) as Hex });
  } catch {
    throw new TronTxError("The wallet's signature could not be checked. Nothing was sent.");
  }
  if (who.toLowerCase() !== tronToEvm(owner)) throw new TronTxError("The transaction was signed by a different account than the one connected. Nothing was sent.");
}

/** POST /wallet/broadcasttransaction. A duplicate (already accepted) counts as sent. */
export async function broadcast(grid: TronGrid, signed: TronTx): Promise<string> {
  const r = await grid.post<{ result?: boolean; txid?: string; code?: string; message?: string }>("/wallet/broadcasttransaction", signed);
  if (r.result === true || r.code === "DUP_TRANSACTION_ERROR") return signed.txID;
  const msg = gridMessage(r.message);
  if (r.code === "TRANSACTION_EXPIRATION_ERROR" || /expir/i.test(msg)) throw new TronTxError("The transaction expired before it was sent (Tron gives about a minute to sign). Try again.");
  if (r.code === "SIGERROR") throw new TronTxError("The network rejected the signature. Nothing was sent.");
  if (r.code === "CONTRACT_VALIDATE_ERROR" && /balance/i.test(msg)) throw new TronTxError("Your TRX balance is too low for this transaction (amount plus fees).");
  throw new TronTxError(`The network refused the transaction (${r.code ?? "error"}${msg ? `: ${msg}` : ""}).`);
}

export interface TronLog { address: string; topics: Hex[]; data: Hex }

export interface TronReceipt {
  txid: string;
  success: boolean;
  /** receipt.result: SUCCESS / REVERT / OUT_OF_ENERGY / … */
  result: string;
  energyUsed: number;
  /** Total TRX burned (energy + bandwidth), sun. */
  feeSun: bigint;
  blockNumber: number;
  blockTimeMs: number;
  logs: TronLog[];
  contractResult: Hex;
  error?: string;
}

interface TxInfo {
  id?: string;
  fee?: number;
  blockNumber?: number;
  blockTimeStamp?: number;
  contractResult?: string[];
  receipt?: { result?: string; energy_usage_total?: number };
  log?: { address?: string; topics?: string[]; data?: string }[];
  result?: string;
  resMessage?: string;
}

export function parseTxInfo(txid: string, info: TxInfo): TronReceipt | null {
  if (!info || !info.id) return null;
  const result = info.receipt?.result ?? (info.result === "FAILED" ? "FAILED" : "SUCCESS");
  const contractResult = `0x${(info.contractResult?.[0] ?? "").replace(/^0x/, "")}` as Hex;
  const success = result === "SUCCESS" && info.result !== "FAILED";
  return {
    txid,
    success,
    result,
    energyUsed: Number(info.receipt?.energy_usage_total ?? 0),
    feeSun: BigInt(info.fee ?? 0),
    blockNumber: Number(info.blockNumber ?? 0),
    blockTimeMs: Number(info.blockTimeStamp ?? 0),
    logs: (info.log ?? []).map((l) => ({
      address: hexToTron(l.address ?? "0".repeat(40)),
      topics: (l.topics ?? []).map((t) => `0x${t.replace(/^0x/, "")}` as Hex),
      data: `0x${(l.data ?? "").replace(/^0x/, "")}` as Hex,
    })),
    contractResult,
    error: success ? undefined
      : result === "OUT_OF_ENERGY" ? "The transaction ran out of energy (its fee limit was too low). The TRX burned for energy is not refunded."
        : explainRevert(contractResult, info.resMessage),
  };
}

/** Poll /wallet/gettransactioninfobyid until the transaction is in a block (or time runs out). */
export async function waitForReceipt(grid: TronGrid, txid: string, o: { timeoutMs?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {}): Promise<TronReceipt> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const end = now() + (o.timeoutMs ?? 90_000);
  for (;;) {
    let info: TxInfo | null = null;
    try { info = await grid.post<TxInfo>("/wallet/gettransactioninfobyid", { value: txid }); } catch { /* keep polling */ }
    const r = info ? parseTxInfo(txid, info) : null;
    if (r) return r;
    if (now() >= end) throw new TronTxError(`Sent, but not confirmed within ${Math.round((o.timeoutMs ?? 90_000) / 1000)}s. Check it on Tronscan.`, txid);
    await sleep(o.intervalMs ?? 3000);
  }
}

/** Decode the logs of a receipt that came from `contract` with `abi` (unknown topics skipped). */
export function decodeReceiptLogs(abi: Abi, logs: TronLog[], contract?: string): { eventName: string; args: Record<string, unknown>; address: string }[] {
  const out: { eventName: string; args: Record<string, unknown>; address: string }[] = [];
  for (const l of logs) {
    if (contract && l.address !== contract) continue;
    try {
      const d = decodeEventLog({ abi, topics: l.topics as [Hex, ...Hex[]], data: l.data });
      out.push({ eventName: String(d.eventName), args: (d.args ?? {}) as unknown as Record<string, unknown>, address: l.address });
    } catch { /* not ours */ }
  }
  return out;
}

export interface SignFn { (tx: TronTx): Promise<TronTx> }

/** Sign (wallet), verify, broadcast and confirm one prepared call. */
export async function signSendConfirm(grid: TronGrid, p: PreparedCall, sign: SignFn, hooks: { onSent?: (txid: string) => void } = {}): Promise<TronReceipt> {
  const signed = await sign(p.tx);
  await verifySigned(p.tx, signed, p.spec.owner);
  const txid = await broadcast(grid, signed);
  hooks.onSent?.(txid);
  const r = await waitForReceipt(grid, txid);
  if (!r.success) throw new TronTxError(r.error ?? "The transaction failed on chain.", txid);
  return r;
}

export { TronCallError };

/** A plain TRX transfer (the app fee, lib/tron/appFee.ts): built by TronGrid, checked to be
 *  exactly `amount` sun from `owner` to `to`, signed by the wallet, checked again, broadcast and
 *  confirmed. Only ever called AFTER the trade it belongs to is confirmed. */
export async function sendTrxTransfer(grid: TronGrid, owner: string, to: string, amount: bigint, sign: SignFn, hooks: { onSent?: (txid: string) => void } = {}): Promise<TronReceipt> {
  const r = await grid.post<TronTransferTx & { Error?: string }>("/wallet/createtransaction", transferBody(owner, to, amount));
  if (r.Error) throw new TronTxError(`TronGrid: ${gridMessage(r.Error)}`);
  verifyTransferBuilt(r, owner, to, amount);
  const unsigned = r as unknown as TronTx;
  const signed = await sign(unsigned);
  await verifySigned(unsigned, signed, owner);
  const txid = await broadcast(grid, signed);
  hooks.onSent?.(txid);
  const rec = await waitForReceipt(grid, txid);
  if (!rec.success) throw new TronTxError(rec.error ?? "The transfer failed on chain.", txid);
  return rec;
}
