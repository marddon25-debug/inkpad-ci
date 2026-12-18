// STARKPad stocks fast lane (design S v2, launchpad/docs/STOCKS_DESIGN_S_SPEC.md): THE ONE ADAPTER between this app and
// the two contracts of the lane. Everything that depends on a contract's ABI lives here and nowhere else, so when the
// Cairo escrow (launchpad/contracts/starknet/stock_escrow) or the Solidity helper change again, reconciling is a
// change to this file only.
//
//   Robinhood Chain: RhSolverDesk.sol, RhSolverSellBox.sol, RhKeeperRelay.sol were READ (2026-12-11): their ABIs below
//   are the real ones. The sell settlement is NOT the spec's "release to the solver, then RhSolverDesk.sell": route B has
//   no net-flow credit hook, its guard keeps a sale reserve that only a keeper-announced release into a sell BOX may
//   use. So the escrow's burn names the solver sell box of a route-B SellOrder (lane FAST) as `rh_recipient`, and the
//   settlement is RhKeeperRelay.sellOrRevert (announce + release + sale, one transaction).
//   Starknet: StockEscrow (contracts/starknet/stock_escrow/src/escrow.cairo) was read on 2026-12-11 and this file
//   reconciled with it; what is still assumed is in ESCROW_ASSUMPTIONS.
// Pure (no server imports): the browser builds the user's two calls with it, the solver its fills.
import { parseAbi, type Address, type Hex } from "viem";
import { hash, shortString } from "starknet";
import { hexFelt, u256 } from "./encode";
import { cairoBytes } from "../multichain/starknetRelay";

/** How this file stands against StockEscrow. RECONCILED 2026-12-11 with launchpad/contracts/starknet/stock_escrow/src/
 *  escrow.cairo (read in full; not compiled or deployed by this session). Lines marked CHECKED match the source as read;
 *  lines marked ASSUMED are still assumptions. Re-read the Cairo before a live test: that package was still being written. */
export const ESCROW_ASSUMPTIONS: readonly string[] = [
  "CHECKED: entry points open_buy, open_sell, fill_buy, fill_sell, decline, refund, claim_fees; views get_order, order_id_of, fee_for, token_info, message_used, solvency, token_solvency, config, tokens_list, is_paused, version.",
  "CHECKED: open_buy / open_sell take ONE Order struct, each field one felt, in this order: side (u8), user, solver, token, amount_in (u128), min_out (u128), max_fee_bps (u16), deadline (u64), nonce, quote_id.",
  "CHECKED: order_id = poseidon_hash_span([DOMAIN_TAG 'STARKPAD_STOCK_ESCROW', VERSION 1, chain_id, escrow, side, user, solver, token, amount_in, min_out, max_fee_bps, deadline, nonce, quote_id]). ASSUMED: chain_id is the felt 'SN_MAIN' (the escrow reads it from the transaction).",
  "CHECKED: fill_buy(order_id, msg_nonce u32, minted u256, metadata Bytes{size u32, data Array<u128>}); the escrow rebuilds the Hyperlane message itself with recipient = the CALLER (the solver account) and amount = minted, so the desk lock must name the solver's Starknet account as recipient; minted's low 40 bits must equal the order id's.",
  "CHECKED: fill_sell(order_id, usdc_gross u256, rh_recipient u256, hyp_fee u256): the escrow pulls fee and net from the caller's USDC (one approve of gross covers both) and burns amount_in with transfer_remote(4663, rh_recipient, amount_in, hyp_fee, Some(empty), Some(zero_fee_hook)). hyp_fee is in the fee token (STRK); the solver passes 0 (zero-fee hook).",
  "CHECKED: decline(order_id) is solver-only, refund(order_id) is open to anyone after the deadline; both emit Refunded (reason 2 / 1).",
  "CHECKED: get_order(order_id) returns nine felts: user, solver, token, min_out, amount_in, deadline, fee_bps, side, state (state 0 NONE, 1 OPEN, 2 FILLED, 3 REFUNDED, 4 DECLINED). Note min_out comes BEFORE amount_in (StoredOrder { user, solver, token, min_out, meta }).",
  "CHECKED: fee_for(user) -> u16; is_paused() -> bool; token_info(token) -> (listed, enabled, rh_router u256); solvency() -> (usdc balance u256, open_usdc u128, fees_accrued u128); token_solvency(token) -> (balance u256, open_tokens u128); config() -> 21 felts ending paused, fee_bps, holder_fee_bps, holder_min (u256), max_order_usdc.",
  "CHECKED: event OrderOpened: keys [selector, order_id, user, solver], data [token, side, amount_in, min_out, fee_bps, deadline, nonce, quote_id]. The decoded order is re-hashed with the quote's max fee and must equal the keyed order_id, so a wrong layout makes the solver ignore the order, never act on it.",
  "CHECKED: events BuyFilled / SellFilled keyed [selector, order_id, user, solver]; Refunded keyed [selector, order_id, user]. Only their presence in a SUCCESS receipt is used; amounts come from get_order and balances.",
  "CHECKED: limits in the contract: time to live 20..180 s, max fee 100 bps, buy amount_in and sell min_out between 1 USDC and config.max_order_usdc.",
  "ASSUMED: the event selectors are sn_keccak of the bare variant names (OrderOpened, BuyFilled, SellFilled, Refunded), as for a non-flat component-less event enum.",
  "ASSUMED: a reverted fill's reason reaches the solver as text or as hex short strings containing the escrow's 'SE: ...' messages; COUNTED_REVERTS / UNCOUNTED_REVERTS are matched on those words.",
  "ASSUMED (Robinhood side): the solver sell lane (RhSolverSellBox as a route B lane, lane id in stockFast.json) is registered on RhStockRoute and the solver's Robinhood key is an operator of RhKeeperRelay; the escrow's burn names that lane's box as rh_recipient.",
  // instant mode, AUDIT-FIX ABI (build notes section 9, applied 2026-12-11; re-read against escrow.cairo; re-audit build, byte-identical ABI, class 0x225e8e91013a8ae48ef15e781fd285c46db6d2450e1e41a0671e207795e8bf9; 0x2bc98301... is superseded)
  "CHECKED (instant, 9): Quote is 10 felts: side u8, user, token, amount_in u128, amount_out u128, max_fee_bps u16, valid_from u64, expiry u64, epoch u64, quote_id. A swap's calldata is 10 + 1 (min_out) + 1 (2) + r + s = 14 felts.",
  "CHECKED (instant, 9): quote_hash = poseidon_hash_span([QUOTE_TAG 'STARKPAD_STOCK_QUOTE', QUOTE_VERSION 2, chain_id, escrow, side, user, token, amount_in, amount_out, max_fee_bps, valid_from, expiry, epoch, quote_id]) (14 felts); [r, s] checked with check_ecdsa_signature against quote_key (the stark key). ASSUMED until the fork / mainnet cross-check: chain_id 'SN_MAIN' and the deployed quote_hash view equal quoteHash().",
  "CHECKED (instant, 9): check order: swaps are paused, wrong side, caller is not the user, token not available, quote not yet valid (now < valid_from), quote expired, quote lives too long (expiry - valid_from > 60), quote voided (epoch), zero quote id, quote already used, instant mode is off, bad quote signature, zero amount, max fee above the cap, fee above the signed max; then below the minimum, inventory too low; then take_limits: token not instant, swap size (shares > per_swap; usdc < 1 USDC), the band (no price band, price band stale, price below band, price above band; exact cross-multiplication), swap size (value > swap_max_usdc), hourly usdc limit (bucket + value), hourly token limit. value = ceil(shares * max_px / 1e18).",
  "CHECKED (instant, 9): views instant_config() -> 8 felts (inventory_solver, inventory_cold, band_key, quote_key, quote_epoch, swap_max_usdc, hourly_usdc, max_quote_ttl); price_band(token) -> 4 (min_px, max_px, max_age, set_at); token_swap_limits -> 2; inventory_of -> 1; quote_used -> 1; swap_room -> 6; holdings -> 5.",
  "CHECKED (instant, 9): set_price_band(token, min_px u128, max_px u128, max_age u64) by the cold address or the band key; 0 < min <= max <= 1e12, max * 10000 <= min * 10500, 1 <= max_age <= 3600. void_quotes() -> u64 by hot or cold. set_quote_key(0) by cold, hot, owner or guardian; non-zero by cold only. withdraw_inventory pays the cold address only. deposit_inventory: hot only. pause(): pauser, guardian, owner; unpause: owner only.",
  "CHECKED (instant, 9): events SwapBuy / SwapSell unchanged (keys [selector, quote_id, user, token]); PriceBandSet keys [selector, token] data [min_px, max_px, max_age, set_at, by]; QuotesVoided data [epoch, by]; InventoryWithdrawn keys [selector, asset] data [by, to, amount, inventory]; InventorySolverSet data [solver, cold, by].",
  "CHECKED (instant, re-audit): EVERY set_quote_key call (zero or not) bumps quote_epoch and emits QuotesVoided, so a key change voids every quote already signed; the quote server signs only with the epoch it read in the same instant_config read that matched its key, and never below the highest epoch it has seen (epoch fence, stockFastStore noteEpoch).",
  "CHECKED (instant, 9): hourly defaults 5,000 USDC (ceiling 25,000) and per-token hourly ceiling 5,000 shares; the leaky bucket admits at most 2 x cap in any 60 minutes.",
  "ASSUMED (instant): event selectors are sn_keccak of the bare names; the node returns the 'SE: ...' text inside a simulation's revert reason, which instantError() maps.",
];

// ───────────────────────────── order hash (spec 3.3) ─────────────────────────────

export const DOMAIN_TAG = shortString.encodeShortString("STARKPAD_STOCK_ESCROW");
export const ESCROW_VERSION = 1;
/** Starknet mainnet's chain id felt ('SN_MAIN'). */
export const SN_MAIN_CHAIN_ID = shortString.encodeShortString("SN_MAIN");
export const SIDE_BUY = 1, SIDE_SELL = 2;
export const ORDER_NONE = 0, ORDER_OPEN = 1, ORDER_FILLED = 2, ORDER_REFUNDED = 3, ORDER_DECLINED = 4;
export const TAG_BITS = 40n, TAG_MASK = (1n << TAG_BITS) - 1n;

export interface FastOrder {
  side: 1 | 2; user: string; solver: string; token: string;
  amountIn: bigint; minOut: bigint; maxFeeBps: number; deadline: bigint; nonce: string; quoteId: string;
}
const felt = (v: bigint | number | string) => hexFelt(BigInt(v));
/** The order struct's calldata (and the order part of the hash preimage), field order of spec 3.3. */
export const orderFelts = (o: FastOrder): string[] => [
  felt(o.side), felt(o.user), felt(o.solver), felt(o.token), felt(o.amountIn), felt(o.minOut), felt(o.maxFeeBps), felt(o.deadline), felt(o.nonce), felt(o.quoteId),
];
export function orderId(escrow: string, o: FastOrder, chainId: string = SN_MAIN_CHAIN_ID): string {
  return felt(hash.computePoseidonHashOnElements([DOMAIN_TAG, felt(ESCROW_VERSION), felt(chainId), felt(escrow), ...orderFelts(o)]));
}

// ───────────────────────────── escrow calls ─────────────────────────────

export const ESCROW_ENTRY = {
  openBuy: "open_buy", openSell: "open_sell", fillBuy: "fill_buy", fillSell: "fill_sell", decline: "decline", refund: "refund", claimFees: "claim_fees",
  getOrder: "get_order", feeFor: "fee_for", isPaused: "is_paused", config: "config", tokenInfo: "token_info", solvency: "solvency", tokenSolvency: "token_solvency",
  // instant mode
  swapBuy: "swap_buy", swapSell: "swap_sell", depositInventory: "deposit_inventory", withdrawInventory: "withdraw_inventory", pause: "pause", setQuoteKey: "set_quote_key",
  setPriceBand: "set_price_band", voidQuotes: "void_quotes", priceBand: "price_band",
  instantConfig: "instant_config", tokenSwapLimits: "token_swap_limits", inventoryOf: "inventory_of", quoteUsed: "quote_used", quoteHash: "quote_hash", swapRoom: "swap_room", holdings: "holdings",
} as const;
export type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
const call = (to: string, entry: string, calldata: string[]): SnCall => ({ contract_address: felt(to), entry_point: entry, calldata });
const approve = (token: string, spender: string, amount: bigint) => call(token, "approve", [felt(spender), ...u256(amount)]);

/** Exactly what the USER signs: [pay-token.approve(escrow, amount_in), escrow.open_*(order)]. Buy pays USDC, sell the S- token. */
export function openCalls(p: { escrow: string; usdc: string; order: FastOrder }): SnCall[] {
  const o = p.order, pay = o.side === SIDE_BUY ? p.usdc : o.token;
  return [approve(pay, p.escrow, o.amountIn), call(p.escrow, o.side === SIDE_BUY ? ESCROW_ENTRY.openBuy : ESCROW_ENTRY.openSell, orderFelts(o))];
}
/** The solver's buy fill: [S-.approve(escrow, minted), escrow.fill_buy(id, msg_nonce, minted, metadata)]. */
export function fillBuyCalls(p: { escrow: string; sToken: string; id: string; msgNonce: number; minted: bigint; metadata: Hex }): SnCall[] {
  return [approve(p.sToken, p.escrow, p.minted), call(p.escrow, ESCROW_ENTRY.fillBuy, [felt(p.id), felt(p.msgNonce), ...u256(p.minted), ...cairoBytes(p.metadata).map(felt)])];
}
/** The solver's sell fill: [USDC.approve(escrow, gross), escrow.fill_sell(id, gross, rh_recipient, hyp_fee)]. */
export function fillSellCalls(p: { escrow: string; usdc: string; id: string; gross: bigint; rhRecipient: Address; hypFee?: bigint }): SnCall[] {
  return [approve(p.usdc, p.escrow, p.gross), call(p.escrow, ESCROW_ENTRY.fillSell, [felt(p.id), ...u256(p.gross), ...u256(BigInt(p.rhRecipient)), ...u256(p.hypFee ?? 0n)])];
}
export const declineCall = (escrow: string, id: string) => call(escrow, ESCROW_ENTRY.decline, [felt(id)]);
export const refundCall = (escrow: string, id: string) => call(escrow, ESCROW_ENTRY.refund, [felt(id)]);
export const claimFeesCall = (escrow: string) => call(escrow, ESCROW_ENTRY.claimFees, []);

// ───────────────────────────── escrow reads and events ─────────────────────────────

export interface StoredOrder { user: string; solver: string; token: string; amountIn: bigint; minOut: bigint; deadline: bigint; feeBps: number; side: number; state: number }
/** get_order's answer: user, solver, token, min_out, amount_in, deadline, fee_bps, side, state. null = not that shape. */
export function decodeStoredOrder(r: readonly string[] | null | undefined): StoredOrder | null {
  if (!r || r.length < 9) return null;
  try {
    const b = r.map((x) => BigInt(x));
    const state = Number(b[8]), side = Number(b[7]);
    if (state < 0 || state > 4 || side < 0 || side > 2) return null;
    return { user: felt(b[0]), solver: felt(b[1]), token: felt(b[2]), minOut: b[3], amountIn: b[4], deadline: b[5], feeBps: Number(b[6]), side, state };
  } catch { return null; }
}
export interface EscrowConfig { usdc: string; feeToken: string; mailbox: string; zeroFeeHook: string; sweepRecipient: string; owner: string; guardian: string; pauser: string; paused: boolean; feeBps: number; holderFeeBps: number; holderMin: bigint; maxOrderUsdc: bigint }
/** config()'s 21 felts: usdc, fee_token, mailbox, sn_domain, synthetic_class, sn_rh_ism, ism_class, zero_fee_hook, fee_recipient,
 *  sweep_recipient, holder_token, owner, pending_owner, guardian, pauser, paused, fee_bps, holder_fee_bps, holder_min (2), max_order_usdc. */
export function decodeConfig(r: readonly string[] | null | undefined): EscrowConfig | null {
  if (!r || r.length !== 21) return null;
  try {
    const b = r.map((x) => BigInt(x));
    if (b[15] > 1n || b[16] > 100n || b[17] > b[16]) return null;
    return { usdc: felt(b[0]), feeToken: felt(b[1]), mailbox: felt(b[2]), zeroFeeHook: felt(b[7]), sweepRecipient: felt(b[9]), owner: felt(b[11]), guardian: felt(b[13]), pauser: felt(b[14]), paused: b[15] === 1n, feeBps: Number(b[16]), holderFeeBps: Number(b[17]), holderMin: b[18] + (b[19] << 128n), maxOrderUsdc: b[20] };
  } catch { return null; }
}
/** token_info(token): listed, enabled, rh_router (u256). */
export function decodeTokenInfo(r: readonly string[] | null | undefined): { listed: boolean; enabled: boolean; rhRouter: bigint } | null {
  if (!r || r.length !== 4) return null;
  try { return { listed: BigInt(r[0]) === 1n, enabled: BigInt(r[1]) === 1n, rhRouter: BigInt(r[2]) + (BigInt(r[3]) << 128n) }; } catch { return null; }
}
export const EVENT = {
  OrderOpened: hash.getSelectorFromName("OrderOpened"), BuyFilled: hash.getSelectorFromName("BuyFilled"), SellFilled: hash.getSelectorFromName("SellFilled"),
  Refunded: hash.getSelectorFromName("Refunded"),
};
export interface SnEventLike { from_address: string; keys: string[]; data: string[] }
const eq = (a: string | bigint | undefined, b: string | bigint) => { try { return a !== undefined && BigInt(a) === BigInt(b); } catch { return false; } };
export interface Opened { id: string; order: Omit<FastOrder, "maxFeeBps">; feeBps: number }
/** One OrderOpened of `escrow`. The event carries the APPLIED fee, not max_fee_bps, so the id can't be re-hashed from
 *  the event alone: the caller re-hashes with the quote's max_fee_bps (openedMatches). null = not one. */
export function decodeOrderOpened(e: SnEventLike, escrow: string): Opened | null {
  try {
    if (!eq(e.from_address, escrow) || !eq(e.keys[0], EVENT.OrderOpened) || e.keys.length < 4 || e.data.length < 8) return null;
    const d = e.data.map((x) => BigInt(x));
    const side = Number(d[1]);
    if (side !== SIDE_BUY && side !== SIDE_SELL) return null;
    return {
      id: felt(e.keys[1]), feeBps: Number(d[4]),
      order: { side, user: felt(e.keys[2]), solver: felt(e.keys[3]), token: felt(d[0]), amountIn: d[2], minOut: d[3], deadline: d[5], nonce: felt(d[6]), quoteId: felt(d[7]) },
    };
  } catch { return null; }
}
/** Does the event's order, with the quote's max fee, hash to the id the escrow keyed it under? */
export const openedMatches = (escrow: string, ev: Opened, maxFeeBps: number, chainId?: string) => eq(orderId(escrow, { ...ev.order, maxFeeBps }, chainId), ev.id);
/** Is there a `name` event of this order from the escrow among a SUCCESS receipt's events? */
export const hasOrderEvent = (events: readonly SnEventLike[], escrow: string, name: keyof typeof EVENT, id: string) =>
  events.some((e) => eq(e.from_address, escrow) && eq(e.keys[0], EVENT[name]) && eq(e.keys[1], id));

/** Reverts of a fill that count toward the kill switch (spec 5.6), and the ones that never do. Matched on the revert
 *  text, lower case. A reason in neither list is not counted (unknown is never a reason to kill, it is logged). */
export const COUNTED_REVERTS = ["not open", "ism", "verify", "transfer", "tag", "short delivery", "short payment", "burn mismatch", "already used", "below the minimum"] as const;
export const UNCOUNTED_REVERTS = ["deadline", "nonce", "resource", "bounds", "max fee", "insufficient"] as const;
/** A revert reason with its hex short strings ('0x53453a20...') turned back into text, so the words can be matched. */
export function revertText(reason: string | null | undefined): string {
  return (reason ?? "").replace(/0x[0-9a-fA-F]{2,62}/g, (h) => {
    const hex = h.slice(2).length % 2 ? "0" + h.slice(2) : h.slice(2);
    let out = "";
    for (let i = 0; i < hex.length; i += 2) { const c = parseInt(hex.slice(i, i + 2), 16); if (c < 32 || c > 126) return h; out += String.fromCharCode(c); }
    return `${h} (${out})`;
  });
}
export function fillRevertCounts(reason: string | null | undefined): boolean {
  const r = revertText(reason).toLowerCase();
  if (!r || UNCOUNTED_REVERTS.some((w) => r.includes(w))) return false;
  return COUNTED_REVERTS.some((w) => r.includes(w));
}

// ───────────────────────────── Robinhood Chain (real ABIs, read from the Solidity) ─────────────────────────────

export const deskAbi = parseAbi([
  "function buyAndLock(bytes32 orderId, address stock, uint256 usdgIn, uint256 minStock, bytes route, bytes32 snRecipient) payable returns (bytes32 messageId, uint256 locked)",
  "function sell(bytes32 orderId, address stock, uint256 amount, uint256 minUsdg, bytes route) returns (uint256 got)",
  "function repair(address stock, uint256 usdgIn, uint256 minStock, bytes route) returns (uint256 donated)",
  "function sweep(address token)",
  "function doneFor(address solver, bytes32 orderId) view returns (bool)",
  "function lockable(bytes32 orderId, uint256 got) pure returns (uint256)",
  "function VENUE_ID() view returns (uint8)",
  "event Bought(bytes32 indexed orderId, address indexed solver, address indexed stock, uint256 usdgIn, uint256 got, uint256 locked, bytes32 messageId, bytes32 snRecipient)",
  "event Sold(bytes32 indexed orderId, address indexed solver, address indexed stock, uint256 amount, uint256 got)",
  "event Donated(address indexed solver, address indexed stock, uint256 usdgIn, uint256 donated, address router)",
]);
const SELL_ORDER = "(bytes32 snUser, address token, uint256 amount, uint256 minOut, uint256 keeperFee, uint16 feeBps, uint64 deadline, bytes32 lsId, address lsReceiver, uint256 lsAmount, uint64 lsExpiry, bool lsAll, bytes32 salt, uint8 lane)";
/** RhKeeperRelay: the settlement of a fast-lane sale (and of a stranded buy's unwind). The solver's Robinhood key must
 *  be an OPERATOR of the relay (owner: setOperator), and the relay a keeper of RhStockRoute. */
export const relayAbi = parseAbi([
  `function sellOrRevert(bytes metadata, bytes message, ${SELL_ORDER} o, uint8 venueId, bytes route, uint256 value) payable returns (address box)`,
  "function operator(address) view returns (bool)",
]);
export const solverBoxAbi = parseAbi([
  "event SolverSold(bytes32 indexed orderHash, bytes32 indexed snOrderId, address indexed payTo, uint256 amountIn, uint256 got, uint256 keeperFee)",
  "function state() view returns (uint8)",
]);
export const routeLaneAbi = parseAbi([
  "function sellImplOf(uint8 lane) view returns (address)",
  "function laneOn(uint8 lane) view returns (bool)",
  `function returnSell(${SELL_ORDER} o) payable returns (bytes32)`,
]);
/** The Starknet order id as the bytes32 the Robinhood contracts take. */
export const idBytes32 = (id: string): Hex => `0x${BigInt(id).toString(16).padStart(64, "0")}`;
/** RhSolverDesk.lockable: the largest amount not above `got` whose lowest 40 bits equal the order id's (0 if below the tag). */
export function lockable(id: string, got: bigint): bigint {
  const tag = BigInt(id) & TAG_MASK;
  return got < tag ? 0n : got - ((got - tag) & TAG_MASK);
}
export const tagOk = (id: string, amount: bigint) => (amount & TAG_MASK) === (BigInt(id) & TAG_MASK);

// ───────────────────────────── instant mode (escrow.cairo section "instant mode", build notes section 8) ─────────────────────────────

export const QUOTE_TAG = shortString.encodeShortString("STARKPAD_STOCK_QUOTE");
export const QUOTE_VERSION = 2;
/** The contract's limits, compiled in (escrow.cairo constants). */
export const INSTANT_LIMITS = {
  maxQuoteTtlS: 60, minUsdc6: 1_000_000n,
  hardMaxSwapUsdc6: 5_000_000_000n, hardMaxHourlyUsdc6: 25_000_000_000n,
  hardMaxSwapTokens: 1_000n * 10n ** 18n, hardMaxHourlyTokens: 5_000n * 10n ** 18n, limitWindowS: 3_600,
} as const;
/** The signer refuses (and Cairo's ECDSA cannot verify) a message hash of 2^251 or more. */
export const ECDSA_HASH_BOUND = 1n << 251n;

// ── THE ABI-DEPENDENT CORE OF INSTANT MODE: build notes section 9 "Audit fix changes (ABI)" (2026-12-11), applied.
// Quote version 2: + valid_from, + epoch (both hashed, 14-felt preimage); a per-token price band enforced on chain
// (prices = raw USDC per whole share, 1e18 raw); instant_config is 8 felts; withdrawals pay the cold address only.
// Everything ABI-dependent of instant mode is this block (QUOTE_IX is mirrored in stockFastSign.ts; a test pins both).
export const AUDIT_ABI = true;
export interface InstantQuote {
  side: 1 | 2; user: string; token: string; amountIn: bigint; amountOut: bigint; maxFeeBps: number;
  validFrom: bigint; expiry: bigint; epoch: bigint; quoteId: string;
}
/** Positions of the quote's fields in swap_* calldata, and the quote's felt count (escrow.cairo `struct Quote`). */
export const QUOTE_IX = { side: 0, user: 1, token: 2, amountIn: 3, amountOut: 4, maxFeeBps: 5, validFrom: 6, expiry: 7, epoch: 8, quoteId: 9, len: 10 } as const;
/** Quote struct calldata, field order of escrow.cairo `struct Quote`. */
export const quoteFelts = (q: InstantQuote): string[] => [
  felt(q.side), felt(q.user), felt(q.token), felt(q.amountIn), felt(q.amountOut), felt(q.maxFeeBps), felt(q.validFrom), felt(q.expiry), felt(q.epoch), felt(q.quoteId),
];
/** compute_quote_hash: fourteen felts, [tag, 2, chain, escrow, side, user, token, in, out, max_fee_bps, valid_from,
 *  expiry, epoch, quote_id]. MUST equal the deployed `quote_hash` view (launch checklist). */
export function quoteHash(escrow: string, q: InstantQuote, chainId: string = SN_MAIN_CHAIN_ID): string {
  return felt(hash.computePoseidonHashOnElements([QUOTE_TAG, felt(QUOTE_VERSION), felt(chainId), felt(escrow), ...quoteFelts(q)]));
}
/** swap_buy / swap_sell calldata: quote (10), min_out, signature as a span (length 2, r, s). */
export const swapCalldata = (q: InstantQuote, minOut: bigint, sig: readonly [string, string]): string[] => [...quoteFelts(q), felt(minOut), felt(2), felt(sig[0]), felt(sig[1])];
/** Exactly what the USER signs for an instant trade: [pay-token.approve(escrow, amount_in), escrow.swap_*(quote, min_out, [r, s])].
 *  Buy pays USDC, sell pays the S- token. The approval is the exact amount the swap pulls, so nothing is left standing. */
export function swapCalls(p: { escrow: string; usdc: string; quote: InstantQuote; minOut: bigint; sig: readonly [string, string] }): SnCall[] {
  const q = p.quote, buy = q.side === SIDE_BUY;
  return [approve(buy ? p.usdc : q.token, p.escrow, q.amountIn), call(p.escrow, buy ? ESCROW_ENTRY.swapBuy : ESCROW_ENTRY.swapSell, swapCalldata(q, p.minOut, p.sig))];
}
/** The hot solver's deposit (hot only); its withdrawal ALWAYS pays the cold address (hot or cold may call it). */
export const depositInventoryCalls = (escrow: string, asset: string, amount: bigint): SnCall[] => [approve(asset, escrow, amount), call(escrow, ESCROW_ENTRY.depositInventory, [felt(asset), felt(amount)])];
export const withdrawInventoryCall = (escrow: string, asset: string, amount: bigint): SnCall => call(escrow, ESCROW_ENTRY.withdrawInventory, [felt(asset), felt(amount)]);
/** Safety calls: pause (pauser, guardian, owner); quote key to 0 (cold, hot, owner or guardian); void_quotes (hot or
 *  cold: bumps the epoch so every quote already signed reverts, "cancel all quotes"). */
export const pauseCall = (escrow: string): SnCall => call(escrow, ESCROW_ENTRY.pause, []);
export const quoteKeyOffCall = (escrow: string): SnCall => call(escrow, ESCROW_ENTRY.setQuoteKey, [felt(0)]);
export const voidQuotesCall = (escrow: string): SnCall => call(escrow, ESCROW_ENTRY.voidQuotes, []);

/** The per-token price band (escrow.cairo `struct PriceBand`): raw USDC (6 dp) per WHOLE share, its max age, when set. */
export interface PriceBand { minPx: bigint; maxPx: bigint; maxAgeS: number; setAt: number }
export const PX_SCALE = 10n ** 18n, MAX_PX = 10n ** 12n, BAND_MAX_WIDTH_BPS = 500, BAND_MAX_AGE_S = 3_600;
/** set_price_band(token, min_px u128, max_px u128, max_age u64): cold address or band key. Refuses a band the escrow
 *  would refuse (0 < min <= max <= MAX_PX, max * 10_000 <= min * 10_500, 1 <= max_age <= 3_600). */
export function bandCall(escrow: string, token: string, b: { minPx: bigint; maxPx: bigint; maxAgeS: number }): SnCall {
  if (!bandShapeOk(b)) throw new Error("That price band is outside what the escrow accepts.");
  return call(escrow, ESCROW_ENTRY.setPriceBand, [felt(token), felt(b.minPx), felt(b.maxPx), felt(b.maxAgeS)]);
}
export const bandShapeOk = (b: { minPx: bigint; maxPx: bigint; maxAgeS: number }) =>
  b.minPx > 0n && b.minPx <= b.maxPx && b.maxPx <= MAX_PX && b.maxPx * 10_000n <= b.minPx * 10_500n && Number.isInteger(b.maxAgeS) && b.maxAgeS >= 1 && b.maxAgeS <= BAND_MAX_AGE_S;
/** price_band(token) -> PriceBand { min_px, max_px, max_age, set_at } (4 felts). min_px 0 = no band (null). */
export function decodeBand(r: readonly string[] | null | undefined): PriceBand | null {
  if (!r || r.length !== 4) return null;
  try { const b = r.map((x) => BigInt(x)); return b[0] > 0n && b[1] >= b[0] ? { minPx: b[0], maxPx: b[1], maxAgeS: Number(b[2]), setAt: Number(b[3]) } : null; } catch { return null; }
}
/** escrow.cairo check_band, exactly (cross-multiplication, no division): is a swap of `usdc` against `shares` inside a
 *  band that is fresh at `atS`? `strict` additionally keeps it off the edges (the server quotes strictly inside). */
export function bandAllows(b: PriceBand | null, usdc: bigint, shares: bigint, atS: number, strict = false): boolean {
  if (!b || b.minPx <= 0n || shares <= 0n) return false;
  const age = atS > b.setAt ? atS - b.setAt : 0;
  if (age > b.maxAgeS) return false;
  const paid = usdc * PX_SCALE, lo = shares * b.minPx, hi = shares * b.maxPx;
  return strict ? paid > lo && paid < hi : paid >= lo && paid <= hi;
}
/** The USDC value the caps count for a swap: ceil(shares * max_px / 1e18) (escrow.cairo check_band). */
export const bandValue = (b: PriceBand, shares: bigint) => (shares * b.maxPx + PX_SCALE - 1n) / PX_SCALE;

/** instant_config() -> 8 felts: inventory_solver (hot), inventory_cold, band_key, quote_key, quote_epoch,
 *  swap_max_usdc, hourly_usdc, max_quote_ttl. */
export interface InstantConfig { inventorySolver: string; inventoryCold: string; bandKey: string; quoteKey: string; quoteEpoch: bigint; swapMaxUsdc6: bigint; hourlyUsdc6: bigint; maxQuoteTtlS: number }
export function decodeInstantConfig(r: readonly string[] | null | undefined): InstantConfig | null {
  if (!r || r.length !== 8) return null;
  try {
    const b = r.map((x) => BigInt(x));
    if (b[7] > 3_600n) return null;
    return { inventorySolver: felt(b[0]), inventoryCold: felt(b[1]), bandKey: felt(b[2]), quoteKey: felt(b[3]), quoteEpoch: b[4], swapMaxUsdc6: b[5], hourlyUsdc6: b[6], maxQuoteTtlS: Number(b[7]) };
  } catch { return null; }
}
export interface SwapRoom { usdcInventory: bigint; tokenInventory: bigint; swapMaxUsdc6: bigint; swapMaxTokens: bigint; usdcHourlyRoom: bigint; tokenHourlyRoom: bigint }
export function decodeSwapRoom(r: readonly string[] | null | undefined): SwapRoom | null {
  if (!r || r.length !== 6) return null;
  try { const b = r.map((x) => BigInt(x)); return { usdcInventory: b[0], tokenInventory: b[1], swapMaxUsdc6: b[2], swapMaxTokens: b[3], usdcHourlyRoom: b[4], tokenHourlyRoom: b[5] }; } catch { return null; }
}
export function decodeSwapLimits(r: readonly string[] | null | undefined): { perSwap: bigint; hourly: bigint } | null {
  if (!r || r.length !== 2) return null;
  try { return { perSwap: BigInt(r[0]), hourly: BigInt(r[1]) }; } catch { return null; }
}
/** holdings(asset): (balance u256, open-order funds, unclaimed fees (USDC only), inventory). */
export function decodeHoldings(r: readonly string[] | null | undefined): { balance: bigint; open: bigint; fees: bigint; inventory: bigint } | null {
  if (!r || r.length !== 5) return null;
  try { const b = r.map((x) => BigInt(x)); return { balance: b[0] + (b[1] << 128n), open: b[2], fees: b[3], inventory: b[4] }; } catch { return null; }
}
export const decodeBool = (r: readonly string[] | null | undefined): boolean | null => { if (!r || r.length !== 1) return null; try { const v = BigInt(r[0]); return v === 0n ? false : v === 1n ? true : null; } catch { return null; } };

export const INSTANT_EVENT = {
  SwapBuy: hash.getSelectorFromName("SwapBuy"), SwapSell: hash.getSelectorFromName("SwapSell"),
  InventoryDeposited: hash.getSelectorFromName("InventoryDeposited"), InventoryWithdrawn: hash.getSelectorFromName("InventoryWithdrawn"),
  QuoteKeySet: hash.getSelectorFromName("QuoteKeySet"), Paused: hash.getSelectorFromName("Paused"),
  PriceBandSet: hash.getSelectorFromName("PriceBandSet"), QuotesVoided: hash.getSelectorFromName("QuotesVoided"),
};
export interface SwapEvent { side: "buy" | "sell"; quoteId: string; user: string; token: string; usdcIn: bigint; tokensOut: bigint; tokensIn: bigint; usdcGross: bigint; usdcToUser: bigint; fee: bigint; feeBps: number }
/** One SwapBuy / SwapSell of `escrow`; null = not one. */
export function decodeSwapEvent(e: SnEventLike, escrow: string): SwapEvent | null {
  try {
    if (!eq(e.from_address, escrow) || e.keys.length < 4) return null;
    const d = e.data.map((x) => BigInt(x));
    const base = { quoteId: felt(e.keys[1]), user: felt(e.keys[2]), token: felt(e.keys[3]) };
    if (eq(e.keys[0], INSTANT_EVENT.SwapBuy) && d.length >= 4) return { side: "buy", ...base, usdcIn: d[0], tokensOut: d[1], tokensIn: 0n, usdcGross: 0n, usdcToUser: 0n, fee: d[2], feeBps: Number(d[3]) };
    if (eq(e.keys[0], INSTANT_EVENT.SwapSell) && d.length >= 5) return { side: "sell", ...base, usdcIn: 0n, tokensOut: 0n, tokensIn: d[0], usdcGross: d[1], usdcToUser: d[2], fee: d[3], feeBps: Number(d[4]) };
    return null;
  } catch { return null; }
}
/** The swap of `quoteId` among a SUCCESS receipt's events (the only source of a trade row). */
export const swapOf = (events: readonly SnEventLike[], escrow: string, quoteId: string): SwapEvent | null => {
  for (const e of events) { const s = decodeSwapEvent(e, escrow); if (s && eq(s.quoteId, quoteId)) return s; }
  return null;
};

/** A swap's revert, as what the page does about it and the words it shows. Every one is a revert: the user's funds
 *  never moved. `requote`: fetch a new quote (one tap). `fallback`: instant can't take it; use the order path.
 *  `paused`: say so. `wallet`: the user's own balance or allowance. `unknown`: show the plain fallback line. */
export type InstantFix = "requote" | "fallback" | "paused" | "wallet" | "unknown";
export const INSTANT_ERRORS: readonly { match: string; fix: InstantFix; text: string }[] = [
  { match: "quote expired", fix: "requote", text: "The price expired before your wallet sent it. Get a new price: one tap." },
  { match: "quote lives too long", fix: "requote", text: "That price isn't valid on chain. Get a new price." },
  { match: "quote already used", fix: "requote", text: "That price was already used. Get a new price." },
  { match: "bad quote signature", fix: "requote", text: "That price is no longer signed by STARKPad's current key. Get a new price." },
  { match: "zero quote id", fix: "requote", text: "That price is malformed. Get a new price." },
  { match: "quote not yet valid", fix: "requote", text: "That price isn't valid yet on Starknet's clock. Get a new price." },
  { match: "quote voided", fix: "requote", text: "STARKPad cancelled all open prices. Get a new price." },
  { match: "no price band", fix: "fallback", text: "Instant has no price range for this stock right now." },
  { match: "price band stale", fix: "fallback", text: "Instant's price range for this stock is being updated." },
  { match: "price below band", fix: "requote", text: "The market moved: that price is outside instant's range. Get a new price." },
  { match: "price above band", fix: "requote", text: "The market moved: that price is outside instant's range. Get a new price." },
  { match: "below the minimum", fix: "requote", text: "The price and your minimum disagree. Get a new price." },
  { match: "fee above the signed max", fix: "requote", text: "The STARKPad fee for your wallet changed. Get a new price." },
  { match: "max fee above the cap", fix: "requote", text: "That price is malformed. Get a new price." },
  { match: "zero amount", fix: "requote", text: "That price is malformed. Get a new price." },
  { match: "zero min out", fix: "requote", text: "That price is malformed. Get a new price." },
  { match: "inventory too low", fix: "fallback", text: "Instant can't fill this size right now: another trade used the stock first." },
  { match: "swap size", fix: "fallback", text: "This amount is outside instant's per-trade limit." },
  { match: "token not instant", fix: "fallback", text: "This stock isn't open for instant trades." },
  { match: "hourly usdc limit", fix: "fallback", text: "Instant has reached its hourly limit." },
  { match: "hourly token limit", fix: "fallback", text: "Instant has reached its hourly limit for this stock." },
  { match: "token not available", fix: "fallback", text: "This stock isn't open on the fast lane." },
  { match: "instant mode is off", fix: "fallback", text: "Instant trades are switched off." },
  { match: "swaps are paused", fix: "paused", text: "Instant trades are paused for a safety check." },
  { match: "caller is not the user", fix: "requote", text: "That price is for a different wallet. Get a new price." },
  { match: "wrong side", fix: "requote", text: "That price is for the other side. Get a new price." },
  { match: "short transfer in", fix: "wallet", text: "Your wallet didn't send the exact amount." },
  { match: "transfer_from failed", fix: "wallet", text: "Your wallet doesn't hold enough, or the approval is missing." },
  { match: "u256_sub overflow", fix: "wallet", text: "Your wallet doesn't hold enough for this trade." },
  { match: "insufficient", fix: "wallet", text: "Your wallet doesn't hold enough for this trade." },
  { match: "short delivery", fix: "fallback", text: "The stock token didn't move as expected: instant is unavailable." },
  { match: "transfer failed", fix: "fallback", text: "A token transfer failed: instant is unavailable." },
  { match: "reentrant", fix: "fallback", text: "Instant is unavailable right now." },
];
/** Map a revert reason (text or hex short strings) to the page's action and a plain sentence. Never raw node text. */
export function instantError(reason: string | null | undefined): { fix: InstantFix; text: string; code: string | null } {
  const r = revertText(reason).toLowerCase();
  for (const e of INSTANT_ERRORS) if (r.includes(e.match)) return { fix: e.fix, text: e.text, code: e.match };
  return { fix: "unknown", text: "This trade would fail on chain right now. Nothing was sent.", code: null };
}
