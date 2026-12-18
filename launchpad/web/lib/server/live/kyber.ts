import "server-only";
// LIVE limit orders on the launchpad via KyberSwap's Limit Order protocol (keyless, non-custodial):
// the maker signs an EIP-712 order in their OWN wallet; it sits in Kyber's off-chain book and is
// settled on chain (DSLOProtocol — the same address on every chain Kyber serves, Arc included) when
// a taker fills it at the maker's price or better. Funds never leave the wallet until a fill: the
// protocol pulls the maker's input with an allowance, so the only transaction to PLACE an order is
// an EXACT approval of (what the maker's open orders of that token already reserve + this order) —
// none when the allowance already covers it. Cancels: gasless (the maker signs a cancel; Kyber's
// operator stops co-signing fills, up to ~5 min while a fill signature it already issued is
// outstanding) or on chain (immediate; the maker sends cancelBatchOrders and pays gas).
//
// This module NEVER signs and NEVER holds keys. It builds and CHECKS exactly what the wallet is
// asked to sign (lib/live/kyberCheck.ts — the typed data must be exactly the order asked for, on
// the allowlisted contract, with Kyber's fee under a cap), relays the maker's signature, and reads
// orders back. Ported from the UniPad terminal (paperpump lib/live/evm-limits.ts). Kyber LO on Arc
// (chainId 5042) verified live 2026-10-22: contract-address → DSLOProtocol 0xcab2…4f6C.
import { encodeFunctionData, parseAbi, recoverTypedDataAddress, type Hex } from "viem";
import { requireChain, type LaunchpadChain } from "@/lib/chains";
import { clientsFor } from "@/lib/server/client";
import { ethUsd } from "@/lib/server/prices";
import { kvLoad, kvSave } from "@/lib/server/kv";
import { isOpenStatus, type LimitStatus, type LiveLimitView, type OrderSide } from "@/lib/live/orders";
import {
  KYBER_DSLO,
  ADDR,
  lower,
  refuse,
  loQuoteAssets,
  LO_USDC_BY_CHAINID,
  toRaw,
  fromRaw,
  priceMul,
  plainDecimal,
  feeOf,
  checkOrderTypedData,
  checkCancelTypedData,
  type OrderTypedData,
  type LoQuoteKey,
} from "@/lib/live/kyberCheck";

export { KYBER_DSLO, loQuoteAssets, fromRaw, plainDecimal } from "@/lib/live/kyberCheck";
export type { LoQuoteKey, OrderTypedData } from "@/lib/live/kyberCheck";
export const KYBER_LO_API = "https://limit-order.kyberswap.com";
export const LO_CLIENT_ID = "unipad";

/** Chains where Kyber limit orders are offered here (static: a quote asset is known + mainnet). */
export function loChainKeys(): string[] {
  const { CHAINS } = require("@/lib/chains") as typeof import("@/lib/chains");
  return CHAINS.filter((c) => (c.mainnet ?? false) && loQuoteAssets(c).length).map((c) => c.key);
}

// ---- Kyber API ----
export async function kyber<T = any>(
  path: string,
  { method = "GET", body, origin }: { method?: string; body?: unknown; origin?: string } = {},
): Promise<{ ok: boolean; status: number; data: T & { code?: number; message?: string } }> {
  let r: Response;
  try {
    r = await fetch(KYBER_LO_API + path, {
      method,
      headers: { "content-type": "application/json", "x-client-id": LO_CLIENT_ID, ...(origin ? { origin } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(12000),
      cache: "no-store",
    });
  } catch (e) {
    refuse("KyberSwap limit orders are unreachable right now (" + ((e as Error).name === "TimeoutError" ? "timed out" : "network error") + "). Nothing was sent.", 503);
  }
  const data = (await r.json().catch(() => ({}))) as T & { code?: number; message?: string };
  return { ok: r.ok && (data?.code === 0 || data?.code == null), status: r.status, data };
}
// Kyber's codes are not stable across endpoints; map the messages we have measured.
export function kyberReason(d: { code?: number; message?: string } | null | undefined): string {
  const m = String(d?.message || "");
  if (/out of range: ?makingAmount/i.test(m)) return "your balance or allowance of the input token does not cover this order plus your open orders of it";
  if (/invalid: ?signature/i.test(m)) return "the signature does not match the order (sign with the wallet that placed it)";
  if (/expire/i.test(m)) return "the expiry is too close or in the past";
  if (/chain/i.test(m) && /invalid|support/i.test(m)) return "this chain is not supported by KyberSwap limit orders";
  return (m || "KyberSwap refused the request").slice(0, 160);
}
const contractMemo = new Map<number, { at: number; v: string }>();
/** Kyber's current limit-order contract for a chain; refused unless it is the allowlisted DSLOProtocol. */
export async function loContract(cfg: LaunchpadChain): Promise<string> {
  const hit = contractMemo.get(cfg.chainId);
  if (hit && Date.now() - hit.at < 600000) return hit.v;
  const r = await kyber<{ data?: { latest?: string } }>("/read-ks/api/v1/configs/contract-address?chainId=" + cfg.chainId);
  const v = lower((r.data as any)?.data?.latest);
  if (!r.ok || !ADDR.test(v)) refuse(`KyberSwap limit orders do not serve ${cfg.label}.`, 409);
  if (v !== KYBER_DSLO) refuse(`KyberSwap answered an unknown limit-order contract on ${cfg.label} (${v.slice(0, 10)}…): refused.`, 502);
  contractMemo.set(cfg.chainId, { at: Date.now(), v });
  return v;
}

// ---- chain reads (viem public client) ----
const ERC20 = parseAbi([
  "function approve(address spender,uint256 amount) returns (bool)",
  "function allowance(address owner,address spender) view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
]);
const readClient = (chainKey: string) => clientsFor(chainKey).publicClient;
export async function balanceOf(chainKey: string, token: string, owner: string): Promise<bigint> {
  try {
    return (await readClient(chainKey).readContract({ address: token as Hex, abi: ERC20, functionName: "balanceOf", args: [owner as Hex] })) as bigint;
  } catch {
    return 0n;
  }
}
export async function allowanceOf(chainKey: string, token: string, owner: string, spender: string): Promise<bigint> {
  try {
    return (await readClient(chainKey).readContract({ address: token as Hex, abi: ERC20, functionName: "allowance", args: [owner as Hex, spender as Hex] })) as bigint;
  } catch {
    return 0n;
  }
}
type Meta = { address: string; symbol: string; decimals: number };
async function meta(chainKey: string, address: string): Promise<Meta> {
  const c = readClient(chainKey);
  const [dec, sym] = await Promise.all([
    c.readContract({ address: address as Hex, abi: ERC20, functionName: "decimals" }).catch(() => 18),
    c.readContract({ address: address as Hex, abi: ERC20, functionName: "symbol" }).catch(() => "TOKEN"),
  ]);
  return { address: lower(address), symbol: String(sym).slice(0, 16) || "TOKEN", decimals: Number(dec) };
}
/** What the maker's OPEN Kyber orders of this input token already reserve (Kyber's own tally). */
export async function activeMaking(cfg: LaunchpadChain, maker: string, makerAsset: string): Promise<bigint> {
  const r = await kyber<{ data?: { activeMakingAmount?: string } }>(
    `/read-ks/api/v1/orders/active-making-amount?chainId=${cfg.chainId}&makerAsset=${makerAsset}&maker=${maker}`,
  );
  const v = String((r.data as any)?.data?.activeMakingAmount ?? "");
  if (!r.ok || !/^\d+$/.test(v)) refuse("KyberSwap could not report the amount your open orders reserve; nothing was built.", 503);
  return BigInt(v);
}

/** viem wants bigint for uint fields. */
function typedForViem(td: OrderTypedData) {
  const { EIP712Domain: _d, ...types } = td.types;
  void _d;
  const uint = new Set(td.types[td.primaryType]?.filter((f) => /^uint/.test(f.type)).map((f) => f.name));
  const arr = new Set(td.types[td.primaryType]?.filter((f) => /^uint\d*\[\]$/.test(f.type)).map((f) => f.name));
  const message = Object.fromEntries(
    Object.entries(td.message).map(([k, v]) => [k, arr.has(k) && Array.isArray(v) ? (v as unknown[]).map((x) => BigInt(x as string)) : uint.has(k) && !arr.has(k) ? BigInt(v as string) : v]),
  );
  return { domain: { ...td.domain, chainId: Number(td.domain.chainId) }, types, primaryType: td.primaryType, message } as any;
}
/** Is this signature the maker's (EOA)? Smart-contract wallets (ERC-1271) are left to Kyber's own check. */
async function signedByMaker(chainKey: string, td: OrderTypedData, signature: string, maker: string): Promise<boolean> {
  let who = "";
  try {
    who = lower(await recoverTypedDataAddress({ ...typedForViem(td), signature: signature as Hex }));
  } catch {
    who = "";
  }
  if (who === lower(maker)) return true;
  const code = await readClient(chainKey)
    .getCode({ address: maker as Hex })
    .catch(() => "0x");
  return !!code && code !== "0x";
}

// ---- create ----
export type EvmLimitRequest = { maker: string; chain: string; side: OrderSide; token: string; amount: string; limitPrice?: string; limitPriceUsd?: number; quoteAsset?: LoQuoteKey; expiresAt?: number };
export type EvmLimitBuild = {
  id: string;
  chain: string;
  chainId: number;
  contract: string;
  venue: "KyberSwap Limit Order";
  typedData: OrderTypedData;
  side: OrderSide;
  token: string;
  tokenIn: Meta;
  tokenOut: Meta;
  makingAmount: string;
  takingAmount: string;
  limitPrice: string;
  limitPriceUsd: number | null;
  quote: { key: LoQuoteKey; address: string; symbol: string; usd: number | null };
  feeBps: number;
  feeAsset: string;
  expiresAt: number;
  balance: string;
  allowance: string;
  reserved: string;
  needed: string;
  steps: { kind: "approve"; description: string; tx: { to: string; data: string; value: string; from: string } }[];
  warnings: string[];
  blocking: string[];
};
const buildKey = (id: string) => `live:kyberbuild:${id}`;
async function quoteUsdOf(_cfg: LaunchpadChain, key: LoQuoteKey): Promise<number | null> {
  if (key === "USDC") return 1;
  return ethUsd().catch(() => null);
}
export async function createEvmLimit(r: EvmLimitRequest, now = Date.now()): Promise<EvmLimitBuild> {
  if (!ADDR.test(String(r.maker || ""))) refuse("Connect an EVM wallet first.");
  const cfg = requireChain(r.chain);
  if (!cfg.mainnet) refuse("Limit orders are only placed on live networks.");
  const token = lower(r.token);
  if (!ADDR.test(token)) refuse("Choose an ERC-20 token.");
  if (r.side !== "buy" && r.side !== "sell") refuse("Side: buy or sell.");
  const options = loQuoteAssets(cfg);
  if (!options.length) refuse("KyberSwap limit orders are not available on " + cfg.label + ".");
  const q = options.find((o) => o.key === (r.quoteAsset || options[0].key)) || refuse("Limit orders on " + cfg.label + " need USDC or the wrapped native token.");
  if (q.address === token) refuse("Choose a token other than the quote asset.");
  const nowS = Math.floor(now / 1000);
  const expiredAt = r.expiresAt == null ? nowS + 7 * 86400 : Math.floor(Number(r.expiresAt));
  if (!(expiredAt > nowS + 60 && expiredAt <= nowS + 365 * 86400)) refuse("Expiry: between a minute and a year from now.");
  const contract = await loContract(cfg);
  const [tok, quo, qUsd] = await Promise.all([meta(cfg.key, token), meta(cfg.key, q.address), quoteUsdOf(cfg, q.key).catch(() => null)]);
  let price = String(r.limitPrice ?? "").trim();
  if (!price) {
    const u = Number(r.limitPriceUsd);
    if (!(u > 0)) refuse("Limit price: a positive number.");
    if (!(qUsd && qUsd > 0)) refuse(`No USD price for ${quo.symbol} right now: enter the limit price in ${quo.symbol}.`, 409);
    price = plainDecimal(u / qUsd!);
  }
  const [tin, tout] = r.side === "buy" ? [quo, tok] : [tok, quo];
  const making = toRaw(r.amount, tin.decimals),
    taking = priceMul(making, tin.decimals, price, tout.decimals, r.side === "buy");
  if (making <= BigInt(0) || taking <= BigInt(0)) refuse("Amount is too small for this price.");
  const s = await kyber<any>("/write/api/v1/orders/sign-message", {
    method: "POST",
    body: { chainId: String(cfg.chainId), makerAsset: tin.address, takerAsset: tout.address, maker: lower(r.maker), makingAmount: String(making), takingAmount: String(taking), expiredAt },
  });
  if (!s.ok) refuse("KyberSwap could not build the order: " + kyberReason(s.data) + ".", s.status >= 500 ? 503 : 409);
  const td = s.data?.data as OrderTypedData;
  const bad = checkOrderTypedData(td, { chainId: cfg.chainId, contract, maker: r.maker, makerAsset: tin.address, takerAsset: tout.address, makingAmount: making, takingAmount: taking, expiredAt });
  if (bad) refuse("Refused: " + bad + ".", 502);
  const [bal, allow, reserved] = await Promise.all([balanceOf(cfg.key, tin.address, r.maker), allowanceOf(cfg.key, tin.address, r.maker, contract), activeMaking(cfg, lower(r.maker), tin.address)]);
  const needed = reserved + making,
    warnings: string[] = [],
    blocking: string[] = [];
  if (bal < needed) blocking.push(`Not enough ${tin.symbol}: need ${fromRaw(needed, tin.decimals)}, have ${fromRaw(bal, tin.decimals)}.`);
  if (reserved > BigInt(0)) warnings.push(`Open orders already reserve ${fromRaw(reserved, tin.decimals)} ${tin.symbol}.`);
  const fee = feeOf(td.message.feeConfig),
    feeBps = fee.rate / 10;
  const steps: EvmLimitBuild["steps"] = [];
  if (allow < needed) {
    // USDT-style tokens refuse a non-zero → non-zero approval change (reset to 0 first).
    if (allow > BigInt(0) && cfg.chainId === 1 && tin.address === "0xdac17f958d2ee523a2206206994597c13d831ec7")
      steps.push({ kind: "approve", description: `Reset ${tin.symbol} allowance`, tx: { to: tin.address, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [contract as Hex, BigInt(0)] }), value: "0", from: r.maker } });
    steps.push({ kind: "approve", description: `Approve ${fromRaw(needed, tin.decimals)} ${tin.symbol}`, tx: { to: tin.address, data: encodeFunctionData({ abi: ERC20, functionName: "approve", args: [contract as Hex, needed] }), value: "0", from: r.maker } });
  }
  const id = "kyberlimit:" + crypto.randomUUID();
  const build: EvmLimitBuild = {
    id,
    chain: cfg.key,
    chainId: cfg.chainId,
    contract,
    venue: "KyberSwap Limit Order",
    typedData: td,
    side: r.side,
    token,
    tokenIn: tin,
    tokenOut: tout,
    makingAmount: String(making),
    takingAmount: String(taking),
    limitPrice: price,
    limitPriceUsd: qUsd ? Number(price) * qUsd : null,
    quote: { key: q.key, address: quo.address, symbol: quo.symbol, usd: qUsd },
    feeBps,
    feeAsset: fee.takerAssetFee ? tout.symbol : tin.symbol,
    expiresAt: expiredAt * 1000,
    balance: String(bal),
    allowance: String(allow),
    reserved: String(reserved),
    needed: String(needed),
    steps,
    warnings,
    blocking,
  };
  await kvSave(buildKey(id), { createdAt: now, build });
  return build;
}
/** Relays the maker's signature for a stored build to Kyber's book. */
export async function submitEvmLimit(input: { id: string; maker: string; signature: string }, now = Date.now()): Promise<{ orderId: number; chain: string }> {
  if (!ADDR.test(String(input.maker || "")) || !/^0x[0-9a-fA-F]{130,}$/.test(String(input.signature || ""))) refuse("Send {id, maker, signature}.");
  const stored = await kvLoad<{ createdAt: number; build: EvmLimitBuild } | null>(buildKey(String(input.id || "")), null);
  const b = stored?.build;
  if (!b) refuse("Unknown order: build it again.", 404);
  if (lower(b.typedData.message.maker) !== lower(input.maker)) refuse("This order belongs to another wallet.", 403);
  if (stored!.createdAt < now - 30 * 60000) refuse("This order was built too long ago: build it again.", 409);
  if (!(await signedByMaker(b.chain, b.typedData, input.signature, input.maker))) refuse("The signature is not from the maker wallet.", 400);
  const m = b.typedData.message;
  const body = { chainId: String(b.chainId), makerAsset: m.makerAsset, takerAsset: m.takerAsset, maker: lower(m.maker), makingAmount: m.makingAmount, takingAmount: m.takingAmount, expiredAt: Math.floor(b.expiresAt / 1000), salt: m.salt, signature: input.signature };
  const r = await kyber<any>("/write/api/v1/orders", { method: "POST", body });
  const orderId = Number(r.data?.data?.id);
  if (!r.ok || !Number.isInteger(orderId)) refuse("KyberSwap did not accept the order: " + kyberReason(r.data) + ".", r.status >= 500 ? 503 : 409);
  return { orderId, chain: b.chain };
}

// ---- read ----
const STATUSES: LimitStatus[] = ["open", "partially_filled", "cancelling", "filled", "cancelled", "expired"];
function explorerTx(cfg: LaunchpadChain, hash: string): string {
  return cfg.explorer ? `${cfg.explorer.replace(/\/$/, "")}/tx/${hash}` : "";
}
/** A Kyber order row as a view (side from which leg is the chain's quote asset). */
export function kyberView(o: any, cfgByChainId: Map<number, LaunchpadChain>): LiveLimitView | null {
  const cfg = cfgByChainId.get(Number(o?.chainId));
  if (!cfg || !Number.isInteger(Number(o?.id))) return null;
  const quotes = new Set(loQuoteAssets(cfg).map((q) => q.address));
  const ma = lower(o.makerAsset),
    ta = lower(o.takerAsset);
  const side: OrderSide = quotes.has(ma) && !quotes.has(ta) ? "buy" : "sell";
  const md = Number(o.makerAssetDecimals),
    tdc = Number(o.takerAssetDecimals);
  if (!Number.isInteger(md) || !Number.isInteger(tdc)) return null;
  const making = fromRaw(String(o.makingAmount || "0"), md),
    taking = fromRaw(String(o.takingAmount || "0"), tdc);
  const fMaking = fromRaw(String(o.filledMakingAmount || "0"), md),
    fTaking = fromRaw(String(o.filledTakingAmount || "0"), tdc);
  const [tokenAmount, quoteAmount, ftok, fquo] = side === "buy" ? [taking, making, fTaking, fMaking] : [making, taking, fMaking, fTaking];
  const tokenAddr = side === "buy" ? ta : ma,
    quoteAddr = side === "buy" ? ma : ta,
    quoteSym = String(side === "buy" ? o.makerAssetSymbol : o.takerAssetSymbol || "") || "QUOTE";
  const status = (STATUSES.includes(o.status) ? o.status : "unknown") as LimitStatus,
    price = tokenAmount > 0 ? quoteAmount / tokenAmount : null;
  const usdQuote = quoteAddr === LO_USDC_BY_CHAINID[cfg.chainId] ? 1 : null;
  const fills = (Array.isArray(o.transactions) ? o.transactions : [])
    .map((t: any) => {
      const mk = fromRaw(String(t.makingAmount || "0"), md),
        tk = fromRaw(String(t.takingAmount || "0"), tdc);
      const [tok, quo] = side === "buy" ? [tk, mk] : [mk, tk];
      const usd = Number(side === "buy" ? t.makingAmountUSD : t.takingAmountUSD);
      return { txHash: lower(t.txHash), at: Number(t.txTime) > 0 ? Number(t.txTime) * 1000 : null, tokenAmount: tok, quoteAmount: quo, usd: Number.isFinite(usd) && usd > 0 ? usd : usdQuote != null ? quo * usdQuote : null, explorer: /^0x[0-9a-f]{64}$/.test(lower(t.txHash)) ? explorerTx(cfg, lower(t.txHash)) : "" };
    })
    .filter((f: { tokenAmount: number }) => f.tokenAmount > 0);
  return {
    chain: cfg.key,
    id: String(o.id),
    side,
    token: tokenAddr,
    symbol: String(side === "buy" ? o.takerAssetSymbol : o.makerAssetSymbol || "") || "TOKEN",
    quote: { address: quoteAddr, symbol: quoteSym, usd: usdQuote },
    limitPrice: price,
    limitPriceUsd: price != null && usdQuote != null ? price * usdQuote : null,
    tokenAmount,
    quoteAmount,
    filledTokenAmount: ftok,
    filledQuoteAmount: fquo,
    filledPct: status === "filled" ? 100 : making > 0 ? Math.min(100, (fMaking / making) * 100) : 0,
    status,
    open: isOpenStatus(status),
    createdAt: Number(o.createdAt) > 0 ? Number(o.createdAt) * 1000 : null,
    expiresAt: Number(o.expiredAt) > 0 ? Number(o.expiredAt) * 1000 : null,
    contract: lower(o.contractAddress) || undefined,
    cancel: isOpenStatus(status) ? (status === "cancelling" ? ["onchain"] : ["gasless", "onchain"]) : [],
    fills,
    venue: "KyberSwap Limit Order",
  };
}
/** The maker's Kyber orders on a chain (or every live LO chain): active or closed. */
export async function listEvmLimits(maker: string, status: "active" | "closed" = "active", chain?: string): Promise<{ orders: LiveLimitView[] }> {
  if (!ADDR.test(String(maker || ""))) refuse("Not an EVM wallet address.");
  const { CHAINS } = require("@/lib/chains") as typeof import("@/lib/chains");
  const chains = (chain ? [requireChain(chain)] : CHAINS).filter((c) => (c.mainnet ?? false) && loQuoteAssets(c).length);
  if (!chains.length) refuse("No live KyberSwap limit-order chain.");
  const cfgByChainId = new Map(chains.map((c) => [c.chainId, c]));
  const q = new URLSearchParams({ maker: lower(maker), status, pageSize: "100" });
  for (const c of chains) q.append("chainIds", String(c.chainId));
  const r = await kyber<any>("/read-ks/api/v1/orders?" + q);
  if (!r.ok) refuse("KyberSwap orders are unavailable right now: " + kyberReason(r.data) + ".", 503);
  const rows = Array.isArray(r.data?.data?.orders) ? r.data.data.orders : [];
  return { orders: rows.map((o: any) => kyberView(o, cfgByChainId)).filter((o: LiveLimitView | null): o is LiveLimitView => !!o) };
}
async function activeOwned(cfg: LaunchpadChain, maker: string, orderIds: number[]): Promise<string> {
  if (!orderIds.length || orderIds.length > 50 || !orderIds.every((n) => Number.isInteger(n) && n > 0)) refuse("orderIds: 1-50 order ids.");
  const { orders } = await listEvmLimits(maker, "active", cfg.key),
    mine = new Map(orders.map((o) => [Number(o.id), o]));
  const missing = orderIds.filter((id) => !mine.has(id));
  if (missing.length) refuse(`Order ${missing.join(", ")} is not an open order of this wallet on ${cfg.label}.`, 409);
  const contracts = new Set(orderIds.map((id) => mine.get(id)!.contract || KYBER_DSLO));
  if (contracts.size !== 1 || [...contracts][0] !== KYBER_DSLO) refuse("These orders live on an unknown contract: cancel them on KyberSwap.", 409);
  return KYBER_DSLO;
}
/** Gasless cancel, step 1: the typed data the maker signs (checked). */
export async function cancelSignEvm(input: { maker: string; chain: string; orderIds: number[] }): Promise<{ typedData: OrderTypedData }> {
  const cfg = requireChain(input.chain);
  if (!ADDR.test(String(input.maker || ""))) refuse("Connect an EVM wallet first.");
  const ids = input.orderIds.map(Number);
  await activeOwned(cfg, input.maker, ids);
  const r = await kyber<any>("/write/api/v1/orders/cancel-sign", { method: "POST", body: { chainId: String(cfg.chainId), maker: lower(input.maker), orderIds: ids } });
  if (!r.ok) refuse("KyberSwap could not build the cancel: " + kyberReason(r.data) + ".", 409);
  const td = r.data?.data;
  const bad = checkCancelTypedData(td, { chainId: cfg.chainId, maker: input.maker, orderIds: ids });
  if (bad) refuse("Refused: " + bad + ".", 502);
  return { typedData: td };
}
/** Gasless cancel, step 2: relays the maker's signature (Kyber requires an Origin header here). */
export async function cancelEvm(input: { maker: string; chain: string; orderIds: number[]; signature: string }): Promise<{ orders: { id: number; cancelsAt: number }[] }> {
  const cfg = requireChain(input.chain);
  if (!ADDR.test(String(input.maker || "")) || !/^0x[0-9a-fA-F]{130,}$/.test(String(input.signature || ""))) refuse("Send {maker, chain, orderIds, signature}.");
  const ids = input.orderIds.map(Number);
  if (!ids.length || ids.length > 50 || !ids.every((n) => Number.isInteger(n) && n > 0)) refuse("orderIds: 1-50 order ids.");
  const r = await kyber<any>("/write/api/v1/orders/cancel", { method: "POST", origin: "https://kyberswap.com", body: { chainId: String(cfg.chainId), maker: lower(input.maker), orderIds: ids, signature: input.signature } });
  if (!r.ok) refuse("KyberSwap did not cancel: " + kyberReason(r.data) + ". Cancel on chain instead (immediate, costs gas).", 409);
  const rows = Array.isArray(r.data?.data?.orders) ? r.data.data.orders : [];
  return { orders: rows.map((o: any) => ({ id: Number(o.id), cancelsAt: Number(o.operatorSignatureExpiredAt) > 0 ? Number(o.operatorSignatureExpiredAt) * 1000 : 0 })) };
}
/** On-chain cancel: one cancelBatchOrders transaction the maker sends to the protocol (simulated first). */
export async function cancelOnchainEvm(input: { maker: string; chain: string; orderIds: number[] }): Promise<{ steps: { kind: "evmTx"; description: string; tx: { to: string; data: string; value: string; from: string }; chainId: number }[] }> {
  const cfg = requireChain(input.chain);
  if (!ADDR.test(String(input.maker || ""))) refuse("Connect an EVM wallet first.");
  const ids = input.orderIds.map(Number),
    contract = await activeOwned(cfg, input.maker, ids);
  const r = await kyber<any>("/read-ks/api/v1/encode/cancel-batch-orders", { method: "POST", body: { orderIds: ids } });
  const data = String(r.data?.data?.encodedData || "");
  if (!r.ok || !/^0x[0-9a-fA-F]{8,}$/.test(data)) refuse("KyberSwap could not encode the cancel: " + kyberReason(r.data) + ".", 409);
  try {
    await readClient(cfg.key).call({ account: input.maker as Hex, to: contract as Hex, data: data as Hex });
  } catch (e) {
    refuse("The cancel would revert on chain (" + String((e as Error).message || "").slice(0, 100) + ").", 409);
  }
  return { steps: [{ kind: "evmTx", description: `Cancel ${ids.length > 1 ? ids.length + " KyberSwap limit orders" : "KyberSwap limit order #" + ids[0]} on ${cfg.label} (immediate; costs gas)`, tx: { to: contract, data, value: "0", from: input.maker }, chainId: cfg.chainId }] };
}
