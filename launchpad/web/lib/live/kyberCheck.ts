// Framework-free core of the KyberSwap Limit Order integration: the exact-maths helpers and the
// EIP-712 typed-data verification (what the wallet is asked to sign). Deliberately split out of
// lib/server/live/kyber.ts — no "server-only", no viem, no I/O — so these security-critical checks
// can be unit-tested in plain Node (scripts/kyber-limits.test.mjs) and so the browser could reuse
// them if ever needed. Ported verbatim (the checks especially) from the UniPad terminal
// (paperpump lib/live/evm-limits.ts, measured 2026-10-16).
import { ARC_MAINNET_USDC, type LaunchpadChain } from "@/lib/chains";

/** DSLOProtocol: the only contract an order may name / a hard cancel may be sent to. */
export const KYBER_DSLO = "0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c";
/** Kyber's fee is packed into the signed order (feeConfig, 1/100000 units). 100 = 0.1%. Refused above 1%. */
export const MAX_LO_FEE_RATE = 1000;
export const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
export const ADDR = /^0x[0-9a-fA-F]{40}$/;
export const lower = (a: unknown): string => String(a || "").toLowerCase();

/** An author-controlled refusal: carries a status (default 400) so apiFail surfaces the message. */
export function refuse(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status, expose: true });
}

// ---- quote assets a Kyber LO can pay / receive, per launchpad chain ----
// USDC face per chainId (well-known mainnet USDC; Arc's native-USDC ERC-20 view is 0x3600…).
export const LO_USDC_BY_CHAINID: Record<number, string> = {
  5042: ARC_MAINNET_USDC.toLowerCase(), // Arc (Circle L1, USDC gas)
  8453: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", // Base
  1: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", // Ethereum
  42161: "0xaf88d065e77c8cc2239327c5edb3a432268e5831", // Arbitrum
  10: "0x0b2c639c533813f4aa9d7837caf62653d097ff85", // Optimism
  137: "0x3c499c542cef5e3811e1192ce70d8cc03d5c3359", // Polygon
  56: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", // BSC
};
export type LoQuoteKey = "USDC" | "WRAPPED";
export interface LoQuoteAsset {
  key: LoQuoteKey;
  address: string;
}
/** The quote assets a limit order on this chain may use: the chain's USDC, and the wrapped native
 *  token when the chain's base IS a wrapper (Arc's base is USDC itself, so only USDC there). */
export function loQuoteAssets(cfg: LaunchpadChain): LoQuoteAsset[] {
  const out: LoQuoteAsset[] = [];
  const usdc = LO_USDC_BY_CHAINID[cfg.chainId];
  if (usdc) out.push({ key: "USDC", address: usdc });
  const weth = lower(cfg.contracts.weth);
  if (ADDR.test(weth) && cfg.baseIsWrappedNative !== false && weth !== usdc) out.push({ key: "WRAPPED", address: weth });
  return out;
}

// ---- exact maths ----
export function toRaw(dec: string, decimals: number): bigint {
  const s = String(dec).trim();
  if (!/^\d+(\.\d+)?$/.test(s)) refuse("Amount must be a positive decimal.");
  const [whole, frac = ""] = s.split(".");
  const f = (frac + "0".repeat(decimals)).slice(0, decimals);
  return BigInt(whole + f);
}
export function fromRaw(raw: bigint | string, decimals: number): number {
  const n = BigInt(raw);
  const base = BigInt(10) ** BigInt(decimals);
  const whole = n / base;
  const frac = n % base;
  return Number(whole) + Number(frac) / Number(base);
}
/** amountRaw (inDec) × price (decimal string) → outDec base units; invert = divide by the price. Truncated. */
export function priceMul(amountRaw: bigint, inDec: number, price: string, outDec: number, invert: boolean): bigint {
  const p = String(price).trim();
  if (!/^\d{1,20}(\.\d{1,18})?$/.test(p) || !(Number(p) > 0)) refuse("Limit price: a positive number (at most 18 decimals).");
  const P = toRaw(p, 18),
    S = BigInt(10) ** BigInt(18),
    T = BigInt(10);
  return invert ? (amountRaw * S * T ** BigInt(outDec)) / (P * T ** BigInt(inDec)) : (amountRaw * P * T ** BigInt(outDec)) / (S * T ** BigInt(inDec));
}
/** A positive float as a plain decimal string with ~10 significant digits (no exponent), ≤ 18 decimals. */
export function plainDecimal(x: number): string {
  if (!(x > 0) || !Number.isFinite(x)) return "";
  const dec = Math.max(0, Math.min(18, 10 - Math.floor(Math.log10(x))));
  const s = x.toFixed(dec);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
}

// ---- typed-data checks (what the wallet is asked to sign) ----
export type OrderTypedData = {
  types: Record<string, { name: string; type: string }[]>;
  domain: { name: string; version: string; chainId: number | string; verifyingContract: string };
  primaryType: string;
  message: Record<string, string>;
};
export const ORDER_FIELDS =
  "salt:uint256,makerAsset:address,takerAsset:address,maker:address,receiver:address,allowedSender:address,makingAmount:uint256,takingAmount:uint256,feeConfig:uint256,makerAssetData:bytes,takerAssetData:bytes,getMakerAmount:bytes,getTakerAmount:bytes,predicate:bytes,interaction:bytes";
const word = (v: bigint | string): string => BigInt(v).toString(16).padStart(64, "0");
export function feeOf(feeConfig: string) {
  const f = BigInt(feeConfig || "0");
  return {
    takerAssetFee: ((f >> BigInt(192)) & BigInt(1)) === BigInt(1),
    rate: Number((f >> BigInt(160)) & BigInt(0xffffffff)),
    recipient: "0x" + (f & ((BigInt(1) << BigInt(160)) - BigInt(1))).toString(16).padStart(40, "0"),
  };
}
/** null = the typed data is exactly the order asked for; else why it is refused. */
export function checkOrderTypedData(
  td: OrderTypedData,
  w: { chainId: number; contract: string; maker: string; makerAsset: string; takerAsset: string; makingAmount: bigint; takingAmount: bigint; expiredAt: number },
): string | null {
  if (!td || td.primaryType !== "Order" || !td.domain || !td.message || !td.types?.Order) return "the order message is malformed";
  if (td.types.Order.map((f) => f.name + ":" + f.type).join(",") !== ORDER_FIELDS) return "the order has unexpected fields";
  if (lower(td.domain.verifyingContract) !== w.contract || w.contract !== KYBER_DSLO) return "the order names another contract";
  if (Number(td.domain.chainId) !== w.chainId) return "the order is for another chain";
  if (td.domain.name !== "Kyber DSLO Protocol") return "the order is for another protocol";
  const m = td.message;
  if (lower(m.maker) !== lower(w.maker)) return "the order names another maker";
  if (lower(m.receiver) !== lower(w.maker)) return "the order pays another receiver";
  if (lower(m.allowedSender) !== ZERO_ADDR) return "the order restricts who can fill it";
  if (lower(m.makerAsset) !== lower(w.makerAsset) || lower(m.takerAsset) !== lower(w.takerAsset)) return "the order trades other tokens";
  if (String(m.makingAmount) !== String(w.makingAmount) || String(m.takingAmount) !== String(w.takingAmount)) return "the order carries other amounts";
  if (m.interaction !== "0x" || m.makerAssetData !== "0x" || m.takerAssetData !== "0x") return "the order runs extra calls on fill";
  if (!/^\d{1,78}$/.test(String(m.salt)) || !/^\d{1,78}$/.test(String(m.feeConfig))) return "the order salt / fee is malformed";
  const fee = feeOf(m.feeConfig);
  if (fee.rate > MAX_LO_FEE_RATE) return `KyberSwap's fee ${(fee.rate / 1000).toFixed(2)}% is above the ${MAX_LO_FEE_RATE / 1000}% cap`;
  const amounts = word(w.makingAmount) + word(w.takingAmount);
  if (lower(m.getMakerAmount) !== "0xf4a215c3" + amounts || lower(m.getTakerAmount) !== "0x296637bf" + amounts) return "the order prices fills differently";
  // predicate = and(nonceEquals(maker, nonce), timestampBelow(expiredAt)) on the protocol itself
  const p = lower(m.predicate);
  if (!p.startsWith("0x961d5b1e")) return "the order validity rule is unexpected";
  if (!p.includes("63592c2b" + word(BigInt(w.expiredAt)))) return "the order expires at another time";
  if (!p.includes("cf6fc6e3" + word(w.maker))) return "the order validity is tied to another maker";
  if (!p.includes(word(w.contract))) return "the order validity is checked by another contract";
  return null;
}
export function checkCancelTypedData(td: OrderTypedData & { message: any }, w: { chainId: number; maker: string; orderIds: number[] }): string | null {
  if (!td || td.primaryType !== "CancelOrder" || !td.types?.CancelOrder || !td.message) return "the cancel message is malformed";
  if (Number(td.domain?.chainId) !== w.chainId || Number(td.message.chainId) !== w.chainId) return "the cancel is for another chain";
  if (lower(td.message.maker) !== lower(w.maker)) return "the cancel names another maker";
  const ids = (Array.isArray(td.message.orderIds) ? td.message.orderIds : []).map(Number);
  if (ids.length !== w.orderIds.length || ids.some((x: number, i: number) => x !== w.orderIds[i])) return "the cancel names other orders";
  return null;
}
