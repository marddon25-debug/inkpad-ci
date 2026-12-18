// The tab-closed TWAP (owner 2026-11-12 "go for all of them"): one EIP-712 TwapOrder signed by the maker plus a Permit2
// allowance; UniPad's keeper (gas key only) runs each slice in its window through UniTwapExecutor
// (contracts/src/twap/UniTwapExecutor.sol), which pulls exactly one slice from the maker's wallet per transaction and
// enforces the slice index, window, amount and all-fees price limit on chain. Nothing custodial: between slices the
// contract holds nothing, and the maker cancels on chain at any time.
// Dark until the owner deploys from /owner and sets NEXT_PUBLIC_TWAP_EXECUTOR_ARC. Pure (no React / Next / server
// imports): shared by the order UI, the API routes and the keeper; tested in scripts/twap-onchain.test.mjs.
import { getAddress, hashTypedData, isAddress, type Address, type Hex } from "viem";

export const TWAP_EXEC_CHAIN = "arc-mainnet";
export const TWAP_EXEC_CHAIN_ID: number = 5042;
/** The PadFeeRouter the executor is bound to (its constructor's immutable `router`). */
export const TWAP_EXEC_ROUTER: Address = "0x3eC3D0b5d30611F8BDB918c4c15A9F978C8360e1";
export const PERMIT2_ADDRESS: Address = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
/** The contract's MAX_KEEPER_FEE_BPS is 50; UniPad signs this much (0.1%: the keeper's gas, not a profit centre). */
export const TWAP_KEEPER_FEE_BPS = 10;
/** limitPrice is quote raw units per 1e36 token raw units (the contract's PRICE_ONE). */
export const PRICE_ONE = 10n ** 36n;
export const TWAP_EXEC_MAX_SLICES = 100;
export const TWAP_EXEC_MIN_INTERVAL_S = 60;
/** The keeper pays gas to skip a window an order missed through its own refusal at most this many times (once a slice
 *  has filled), and never for an order that has not filled at all: an order that cannot fill must not drain the keeper. */
export const TWAP_MAX_STRIKES = 2;

/** The deployed executor (NEXT_PUBLIC_TWAP_EXECUTOR_ARC), or null = the feature is dark. */
export function twapExecutorAddress(env: Record<string, string | undefined> = { NEXT_PUBLIC_TWAP_EXECUTOR_ARC: process.env.NEXT_PUBLIC_TWAP_EXECUTOR_ARC }): Address | null {
  const a = env.NEXT_PUBLIC_TWAP_EXECUTOR_ARC?.trim();
  return a && isAddress(a) ? getAddress(a) : null;
}

export const TWAP_ORDER_TYPES = {
  TwapOrder: [
    { name: "maker", type: "address" }, { name: "token", type: "address" }, { name: "quote", type: "address" },
    { name: "venue", type: "address" }, { name: "sell", type: "bool" }, { name: "totalIn", type: "uint256" },
    { name: "slices", type: "uint32" }, { name: "interval", type: "uint32" }, { name: "start", type: "uint64" },
    { name: "deadline", type: "uint64" }, { name: "limitPrice", type: "uint256" }, { name: "keeperFeeBps", type: "uint16" },
    { name: "nonce", type: "uint256" },
  ],
} as const;

export type TwapOrder = {
  maker: Address; token: Address; quote: Address; venue: Address; sell: boolean; totalIn: bigint; slices: number;
  interval: number; start: bigint; deadline: bigint; limitPrice: bigint; keeperFeeBps: number; nonce: bigint;
};
/** The JSON shape (bigints as decimal strings) the API stores and returns. */
export type TwapOrderJson = Omit<TwapOrder, "totalIn" | "start" | "deadline" | "limitPrice" | "nonce"> & { totalIn: string; start: string; deadline: string; limitPrice: string; nonce: string };

export const toJson = (o: TwapOrder): TwapOrderJson => ({ ...o, totalIn: String(o.totalIn), start: String(o.start), deadline: String(o.deadline), limitPrice: String(o.limitPrice), nonce: String(o.nonce) });
export const fromJson = (o: TwapOrderJson): TwapOrder => ({
  maker: getAddress(o.maker), token: getAddress(o.token), quote: getAddress(o.quote), venue: getAddress(o.venue), sell: o.sell === true,
  totalIn: BigInt(o.totalIn), slices: Number(o.slices), interval: Number(o.interval), start: BigInt(o.start), deadline: BigInt(o.deadline),
  limitPrice: BigInt(o.limitPrice), keeperFeeBps: Number(o.keeperFeeBps), nonce: BigInt(o.nonce),
});

export const twapDomain = (executor: Address, chainId = TWAP_EXEC_CHAIN_ID) => ({ name: "UniTwapExecutor", version: "1", chainId, verifyingContract: executor }) as const;

/** The order's EIP-712 digest: what the contract's hashOrder returns, and the key everything is stored under. */
export const twapOrderHash = (o: TwapOrder, executor: Address, chainId = TWAP_EXEC_CHAIN_ID): Hex =>
  hashTypedData({ domain: twapDomain(executor, chainId), types: TWAP_ORDER_TYPES, primaryType: "TwapOrder", message: o });

/** Mirrors the contract: the last slice takes the division's remainder. */
export function sliceAmount(o: Pick<TwapOrder, "totalIn" | "slices">, i: number): bigint {
  const base = o.totalIn / BigInt(o.slices);
  return i === o.slices - 1 ? o.totalIn - base * BigInt(o.slices - 1) : base;
}
/** Slice i's half-open window [open, close) in unix seconds, exactly as the contract checks it. */
export function sliceWindow(o: Pick<TwapOrder, "start" | "interval">, i: number): { open: number; close: number } {
  const open = Number(o.start) + i * o.interval;
  return { open, close: open + o.interval };
}

/** A per-whole-token USD-quoted price limit as the contract's limitPrice (quote raw per 1e36 token raw). Rounded in the
 *  maker's favour: a buy limit down, a sell limit up. */
export function limitPriceFrom(pricePerToken: number, tokenDecimals: number, quoteDecimals: number, sell: boolean): bigint {
  if (!(pricePerToken > 0) || !Number.isFinite(pricePerToken)) throw new Error("Enter a price limit above 0.");
  // 18 significant digits through a decimal string, never a float multiply of the big scale
  const [w, f = ""] = pricePerToken.toFixed(18).split(".");
  const scaled = BigInt(w + f.padEnd(18, "0").slice(0, 18)); // price * 1e18
  // limit = price * 10^quoteDec * 1e36 / 10^tokenDec  =  scaled * 10^(quoteDec + 18 - tokenDec)
  const e = quoteDecimals + 18 - tokenDecimals;
  if (e >= 0) return scaled * 10n ** BigInt(e);
  const d = 10n ** BigInt(-e);
  return sell ? (scaled + d - 1n) / d : scaled / d;
}
/** The contract's limitPrice back as a per-whole-token price (display only). */
export function limitPriceToNumber(limit: bigint, tokenDecimals: number, quoteDecimals: number): number {
  const e = quoteDecimals + 18 - tokenDecimals;
  const scaled = e >= 0 ? limit / 10n ** BigInt(e) : limit * 10n ** BigInt(-e);
  return Number(scaled) / 1e18;
}

/** Shape checks the API applies before storing an order (the contract re-checks all of this on every slice). */
export function validateTwapOrder(o: TwapOrder, nowS: number): string | null {
  if (o.slices < 2 || o.slices > TWAP_EXEC_MAX_SLICES) return `Use 2 to ${TWAP_EXEC_MAX_SLICES} slices.`;
  if (o.interval < TWAP_EXEC_MIN_INTERVAL_S) return `Slices must be at least ${TWAP_EXEC_MIN_INTERVAL_S} s apart.`;
  if (o.totalIn < BigInt(o.slices)) return "The total is too small to split.";
  if (o.limitPrice <= 0n) return "A price limit is required.";
  if (o.keeperFeeBps !== TWAP_KEEPER_FEE_BPS) return "Unexpected keeper fee.";
  if (o.token.toLowerCase() === o.quote.toLowerCase()) return "Token and quote are the same.";
  const end = Number(o.start) + o.slices * o.interval;
  if (Number(o.deadline) < end) return "The deadline ends before the last slice.";
  if (Number(o.deadline) < nowS) return "This order has expired.";
  if (Number(o.start) > nowS + 86_400) return "Start within a day.";
  if (Number(o.deadline) > nowS + 31 * 86_400) return "Orders run for 30 days at most.";
  return null;
}

export const TWAP_EXECUTOR_ABI = [
  { type: "function", name: "executeSlice", stateMutability: "nonpayable", inputs: [{ name: "o", type: "tuple", components: TWAP_ORDER_TYPES.TwapOrder }, { name: "signature", type: "bytes" }, { name: "i", type: "uint32" }], outputs: [{ name: "out", type: "uint256" }] },
  { type: "function", name: "skipMissed", stateMutability: "nonpayable", inputs: [{ name: "o", type: "tuple", components: TWAP_ORDER_TYPES.TwapOrder }, { name: "i", type: "uint32" }], outputs: [] },
  { type: "function", name: "cancel", stateMutability: "nonpayable", inputs: [{ name: "o", type: "tuple", components: TWAP_ORDER_TYPES.TwapOrder }], outputs: [] },
  { type: "function", name: "invalidateNonces", stateMutability: "nonpayable", inputs: [{ name: "newMin", type: "uint256" }], outputs: [] },
  { type: "function", name: "filled", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "uint32" }] },
  { type: "function", name: "cancelled", stateMutability: "view", inputs: [{ name: "", type: "bytes32" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "minNonce", stateMutability: "view", inputs: [{ name: "", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "router", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "permit2", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "event", name: "SliceFilled", anonymous: false, inputs: [
    { name: "orderHash", type: "bytes32", indexed: true }, { name: "maker", type: "address", indexed: true }, { name: "index", type: "uint32", indexed: false },
    { name: "amountIn", type: "uint256", indexed: false }, { name: "amountOut", type: "uint256", indexed: false }, { name: "keeperFee", type: "uint256", indexed: false }, { name: "keeper", type: "address", indexed: false },
  ] },
  { type: "event", name: "SliceSkipped", anonymous: false, inputs: [{ name: "orderHash", type: "bytes32", indexed: true }, { name: "maker", type: "address", indexed: true }, { name: "index", type: "uint32", indexed: false }] },
  ...["BadSignature", "OrderCancelledOrVoid", "WrongSlice", "TooEarly", "Missed", "NotMissed", "Expired", "BadOrder", "NotMaker", "WrongQuote", "LimitNotMet"].map((name) => ({ type: "error" as const, name, inputs: [] as const })),
] as const;

export const PERMIT2_ABI = [
  { type: "function", name: "approve", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "spender", type: "address" }, { name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }], outputs: [] },
  { type: "function", name: "allowance", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "token", type: "address" }, { name: "spender", type: "address" }], outputs: [{ name: "amount", type: "uint160" }, { name: "expiration", type: "uint48" }, { name: "nonce", type: "uint48" }] },
] as const;

/** A slice as recorded from its success receipt (landed only: a sent-but-unconfirmed slice is never a row). */
export type TwapSliceFill = { i: number; hash: Hex; amountIn: string; amountOut: string; keeperFee: string; at: number };
export type TwapOnchainRecord = {
  hash: Hex; order: TwapOrderJson; sig: Hex; createdAt: number;
  fills: TwapSliceFill[]; skipped: number[];
  /** "open" until the chain says it is done: every slice filled/skipped, cancelled, voided by nonce, or past the deadline */
  state: "open" | "done" | "cancelled" | "expired" | "stopped";
  lastError?: string | null; lastTryAt?: number;
  /** the slice index whose window saw a refusal (price outside the limit, allowance or balance short) */
  refusedSlice?: number;
  /** windows missed through the order's own refusals; the keeper stops paying to skip after TWAP_MAX_STRIKES */
  strikes?: number;
};

/** Plain words for the contract's custom errors and the usual Permit2 / balance reverts. */
export function twapErrorText(raw: string): string {
  const m: [RegExp, string][] = [
    [/LimitNotMet|Slippage/, "price outside your limit"], [/TooEarly/, "slice not open yet"], [/Missed/, "slice window passed"],
    [/Expired/, "order expired"], [/OrderCancelledOrVoid/, "order cancelled"], [/WrongSlice/, "slice already done"],
    [/BadSignature/, "signature not valid"], [/WrongQuote/, "venue does not trade this pair"],
    [/AllowanceExpired|InsufficientAllowance|0xd81b2f2e|0xf96fb071/i, "Permit2 allowance too low or expired"],
    [/TRANSFER_FROM_FAILED|transfer amount exceeds balance|InsufficientBalance/i, "not enough balance in the wallet"],
  ];
  for (const [re, t] of m) if (re.test(raw)) return t;
  return raw.length > 120 ? raw.slice(0, 117) + "…" : raw;
}
