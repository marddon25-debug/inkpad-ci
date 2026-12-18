// STARKPad launcher v8: EVERY piece of the site that depends on the v8 contracts' interfaces lives here (entry point
// names, argument order, struct layouts, view decoders, event names). When cairo/starkpad_v8/src/{token_v8,locker_v8}.cairo
// change, this file (and its golden vectors in scripts/starknet-launcher-v8.test.mjs) is
// the one place to update. Pure: no env, no network, imports only ../encode and ../maxWallet (same WalletTier /
// MaxWalletStatus shapes as curve v4). Safe for the browser, the server and node:test.
//
// Interface assumptions (read from the Cairo as it stood 2026-12-11, spec 8.8; no reserve or staking contract exists):
//  A1 StarkPadTokenV8 constructor: name, symbol (ByteArray), supply u256, creator, reward_token, locker, protect_secs u64,
//     max_wallet_bps u16, max_tx_bps u16, early_secs u64, early_signer felt, early_cap_bps u16, early_wallet_bps u16,
//     snipe_bps u16, snipe_secs u64, snipe_whitelist Span<ContractAddress>, buy_tax_bps u16, buy_tax_max_bps u16,
//     buy_tax_mkt_bps u16, max_wallet_tiers Span<WalletTier{from_mcap u256, max_bps u16, max_tx_bps u16}> (LAST).
//  A2 Locker `launch(LaunchParamsV8, Span<OpeningBuy>) -> (u64, u128)`; LaunchParamsV8 = token, quote, fee u128,
//     tick_spacing u128, initial_tick i129{mag u128, sign bool}, holders/buyback/marketing/creator bps u16,
//     marketing_wallet, tax_bps u16 (fixed pool tax), platform_fee_bps u16, reserve Span<ReserveDrop{to, amount u256}>
//     (the airdrop at launch; empty = off); OpeningBuy = {recipient, quote_in u128, min_out u256}. The locker pulls
//     sum(quote_in) of the quote by transfer_from (approve first) and takes the supply the creator sent it before
//     `launch`. The quote must be on the owner's allow-list (`quote_allowed`), else every launch reverts.
//  A3 Locker views: config() PlatformConfig (11 felts), default_tiers() Array<DefaultTier{mcap_usd u64, max_wallet_bps,
//     max_tx_bps}>, platform() (recipient, fee_min_bps, fee_max_bps), wiring_v8() 5 addresses (core, positions, router,
//     avnu, vault), quote_allowed(quote) bool, reserve_of(id) u256, launch_terms(id) LaunchTerms (15 felts),
//     get_split(id) Split4, pending_split(id), pending_marketing(id), buyback_state(id) BuybackState (18 felts),
//     position_of_token(token) u64, creator_of / tax_receiver / marketing_wallet(id), platform_fee_of(id) (u16, u16),
//     platform_share_of(id) u16, marketing_owed(id, wallet) (u256, u256), position_state(id) (liquidity, fees0,
//     fees1), position(id) PositionV8 (13 felts).
//  A4 Locker writes used: collect(id), buyback(id), burn_treasury(id), claim_marketing(id, wallet),
//     set_buyback_burn(id, bool), propose_split(id, Split4), apply_split(id), cancel_split(id),
//     propose_marketing_wallet(id, wallet), apply_marketing_wallet(id), cancel_marketing_wallet(id).
//  A5 Token views: buy_tax() (now, ceiling, mkt, pending, pending_at, delay), owed() 5 x u256, snipe_tax() (bps, secs,
//     opens_at, ends_at), snipe_whitelist() Array, max_wallet_status() (17 felts, curve v4 shape), max_wallet_tiers(),
//     total_supply(). Writes: lower_buy_tax(bps), schedule_buy_tax(bps), cancel_buy_tax(), claim_tax(), flush_snipe(),
//     open_max_wallet().
//  A6 Events (locker): OpeningBought keys [selector, id], data [recipient, quote_in u256, tokens u256];
//     ReserveSent keys [selector, id], data [to, amount u256].
//  A7 Token decimals 18 (OpenZeppelin ERC20 default). Quote = STRK (the token's reward_token must equal the quote).
import { byteArray, hexFelt, i129, u256, type SnCall } from "../encode";
import { decodeStatus, decodeTiers, tiersCalldata, MW_STATUS_FELTS, type MaxWalletStatus, type TierRow } from "../maxWallet";

export const TOKEN_DECIMALS = 18;

/** Entry point names, one table (A2-A7). */
export const EP = {
  udcDeploy: "deploy_contract",
  transfer: "transfer",
  approve: "approve",
  launch: "launch",
  collect: "collect",
  buyback: "buyback",
  burnTreasury: "burn_treasury",
  claimMarketing: "claim_marketing",
  setBuybackBurn: "set_buyback_burn",
  proposeSplit: "propose_split",
  applySplit: "apply_split",
  cancelSplit: "cancel_split",
  proposeMarketing: "propose_marketing_wallet",
  applyMarketing: "apply_marketing_wallet",
  cancelMarketing: "cancel_marketing_wallet",
  lowerBuyTax: "lower_buy_tax",
  scheduleBuyTax: "schedule_buy_tax",
  cancelBuyTax: "cancel_buy_tax",
  claimTax: "claim_tax",
  flushSnipe: "flush_snipe",
  openMaxWallet: "open_max_wallet",
} as const;

/** Exactly the new entry points the in-app signer may sign on each v8 contract (lib/starknet/signPolicy.ts). */
export const SIGN_ENTRIES = {
  lockerV8: [EP.launch, EP.collect, EP.buyback, EP.burnTreasury, EP.claimMarketing, EP.setBuybackBurn, EP.proposeSplit, EP.applySplit, EP.cancelSplit, EP.proposeMarketing, EP.applyMarketing, EP.cancelMarketing],
} as const;

/** View names (A3, A5). */
export const VIEW = {
  config: "config", defaultTiers: "default_tiers", platform: "platform", wiring: "wiring_v8", launchTerms: "launch_terms",
  getSplit: "get_split", pendingSplit: "pending_split", pendingMarketing: "pending_marketing", buybackState: "buyback_state",
  positionOfToken: "position_of_token", position: "position", creatorOf: "creator_of", taxReceiver: "tax_receiver", marketingWallet: "marketing_wallet",
  platformFeeOf: "platform_fee_of", platformShareOf: "platform_share_of", marketingOwed: "marketing_owed", positionState: "position_state",
  buyTax: "buy_tax", owed: "owed", snipeTax: "snipe_tax", snipePlatformBps: "snipe_platform_bps", snipeCreatorBps: "snipe_creator_bps",
  snipeWhitelist: "snipe_whitelist", maxWalletStatus: "max_wallet_status", maxWalletTiers: "max_wallet_tiers", launchId: "launch_id",
  quoteAllowed: "quote_allowed", reserveOf: "reserve_of", totalSupply: "total_supply",
} as const;
export const EVENT_OPENING_BOUGHT = "OpeningBought";
export const EVENT_RESERVE_SENT = "ReserveSent";

// ---- types -----------------------------------------------------------------------------------------------------
export interface PlatformConfig {
  creatorShareBps: number; creatorShareCapBps: number; snipePlatformBps: number; snipeCreatorBps: number; snipeDest: number;
  buyTaxCapBps: number; totalCostCapBps: number; reserveCapBps: number; openingCapBps: number; creatorDelay: number; platformDelay: number;
}
export interface DefaultTier { mcapUsd: number; maxWalletBps: number; maxTxBps: number }
export interface Split4 { holdersBps: number; buybackBps: number; marketingBps: number; creatorBps: number }
export interface LaunchTerms {
  shareBps: number; shareCapBps: number; platformDelay: number; creatorDelay: number; totalCostCapBps: number; buyTaxMaxBps: number;
  snipePlatformBps: number; snipeCreatorBps: number; reserveTokens: bigint; openingTokens: bigint; openingQuote: bigint; openingLegs: number;
}
export interface BuybackState {
  pending: bigint; lastAt: number; refSqrt: bigint; refAt: number; totalSpent: bigint; totalBurned: bigint; obsSqrt: bigint; obsAt: number;
  treasury: bigint; burn: boolean; totalKept: bigint;
}
export interface BuyTax { nowBps: number; maxBps: number; mktBps: number; pendingBps: number; pendingAt: number; delay: number }
export interface Owed { accrued: bigint; platform: bigint; creator: bigint; marketing: bigint; community: bigint }
export interface SnipeTax { bps: number; secs: number; opensAt: number; endsAt: number }
export interface Wiring { core: string; positions: string; router: string; avnu: string; vault: string }
export interface ReserveDrop { to: string; amount: bigint }
export interface OpeningBuy { recipient: string; quoteIn: bigint; minOut: bigint }
export interface LaunchParams {
  token: string; quote: string; fee: bigint; tickSpacing: number; initialTick: number; split: Split4; marketingWallet: string;
  taxBps: number; platformFeeBps: number; reserve: readonly ReserveDrop[];
}
export interface TokenCtor {
  name: string; symbol: string; supply: bigint; creator: string; rewardToken: string; locker: string;
  protectSecs: number; maxWalletBps: number; maxTxBps: number;
  earlySecs: number; earlySigner: string; earlyCapBps: number; earlyWalletBps: number;
  snipeBps: number; snipeSecs: number; whitelist: readonly string[];
  buyTaxBps: number; buyTaxMaxBps: number; buyTaxMktBps: number; tiers: readonly TierRow[];
}

// ---- encoders ----------------------------------------------------------------------------------------------------
const h = (v: bigint | number | string) => hexFelt(BigInt(v));
const addr = (a: string) => hexFelt(BigInt(a || "0x0"));
const U128 = 1n << 128n;
const u16 = (n: number) => { if (!Number.isInteger(n) || n < 0 || n > 0xffff) throw new Error(`u16 out of range: ${n}`); return h(n); };
const u64 = (n: number) => { if (!Number.isSafeInteger(n) || n < 0) throw new Error(`u64 out of range: ${n}`); return h(n); };
const u128 = (v: bigint) => { if (v < 0n || v >= U128) throw new Error("u128 out of range"); return h(v); };

/** A1: StarkPadTokenV8 constructor calldata. */
export function tokenCtorCalldata(c: TokenCtor): string[] {
  return [
    ...byteArray(c.name), ...byteArray(c.symbol), ...u256(c.supply), addr(c.creator), addr(c.rewardToken), addr(c.locker),
    u64(c.protectSecs), u16(c.maxWalletBps), u16(c.maxTxBps),
    u64(c.earlySecs), addr(c.earlySigner || "0x0"), u16(c.earlyCapBps), u16(c.earlyWalletBps),
    u16(c.snipeBps), u64(c.snipeSecs), h(c.whitelist.length), ...c.whitelist.map(addr),
    u16(c.buyTaxBps), u16(c.buyTaxMaxBps), u16(c.buyTaxMktBps),
    ...tiersCalldata(c.tiers),
  ];
}

export const split4Calldata = (s: Split4): string[] => [u16(s.holdersBps), u16(s.buybackBps), u16(s.marketingBps), u16(s.creatorBps)];

/** A2: `launch(params, opening)` calldata. */
export function launchCalldata(p: LaunchParams, opening: readonly OpeningBuy[]): string[] {
  return [
    addr(p.token), addr(p.quote), u128(p.fee), u128(BigInt(p.tickSpacing)), ...i129(p.initialTick), ...split4Calldata(p.split),
    addr(p.marketingWallet), u16(p.taxBps), u16(p.platformFeeBps),
    h(p.reserve.length), ...p.reserve.flatMap((r) => [addr(r.to), ...u256(r.amount)]),
    h(opening.length), ...opening.flatMap((o) => [addr(o.recipient), u128(o.quoteIn), ...u256(o.minOut)]),
  ];
}
/** LaunchParamsV8 is 13 fixed felts + the reserve span (1 + 3 per ReserveDrop); each OpeningBuy 4 felts. */
export const LAUNCH_PARAMS_FIXED_FELTS = 13;
export const RESERVE_DROP_FELTS = 3;
export const OPENING_LEG_FELTS = 4;
/** The reserve drops and opening legs of a `launch` calldata (sign policy, client re-check); null when malformed. */
export function openingOfLaunch(d: readonly string[]): { quote: string; reserve: ReserveDrop[]; legs: OpeningBuy[] } | null {
  try {
    const r = Number(BigInt(d[LAUNCH_PARAMS_FIXED_FELTS]));
    if (!Number.isSafeInteger(r) || r < 0 || r > 50) return null;
    const at0 = LAUNCH_PARAMS_FIXED_FELTS + 1 + RESERVE_DROP_FELTS * r;
    const n = Number(BigInt(d[at0]));
    if (!Number.isSafeInteger(n) || n < 0 || n > 100 || d.length !== at0 + 1 + OPENING_LEG_FELTS * n) return null;
    const reserve: ReserveDrop[] = [];
    for (let k = 0; k < r; k++) {
      const at = LAUNCH_PARAMS_FIXED_FELTS + 1 + RESERVE_DROP_FELTS * k;
      reserve.push({ to: d[at], amount: BigInt(d[at + 1]) + (BigInt(d[at + 2]) << 128n) });
    }
    const legs: OpeningBuy[] = [];
    for (let k = 0; k < n; k++) {
      const at = at0 + 1 + OPENING_LEG_FELTS * k;
      legs.push({ recipient: d[at], quoteIn: BigInt(d[at + 1]), minOut: BigInt(d[at + 2]) + (BigInt(d[at + 3]) << 128n) });
    }
    return { quote: d[1], reserve, legs };
  } catch { return null; }
}

/** One call on a v8 contract by its table name (keeps raw entry point strings in this file). */
export const call = (to: string, entry: (typeof EP)[keyof typeof EP], calldata: string[] = []): SnCall => ({ contract_address: addr(to), entry_point: entry, calldata });
export const idArg = (id: bigint | number) => h(id);
export const boolArg = (b: boolean) => (b ? "0x1" : "0x0");
export const addrArg = addr;
export const u16Arg = u16;
export const u256Args = u256;

// ---- decoders ----------------------------------------------------------------------------------------------------
const n = (f: string | undefined) => { if (f === undefined) throw new Error("short answer"); return Number(BigInt(f)); };
const b = (f: string | undefined) => { if (f === undefined) throw new Error("short answer"); return BigInt(f); };
const w = (f: readonly string[], i: number) => b(f[i]) + (b(f[i + 1]) << 128n);
const a = (f: string | undefined) => "0x" + b(f).toString(16).padStart(64, "0");
const need = (f: readonly string[], k: number, what: string) => { if (f.length < k) throw new Error(`${what}: short answer`); };

export function decodeConfig(f: readonly string[]): PlatformConfig {
  need(f, 11, "config");
  return { creatorShareBps: n(f[0]), creatorShareCapBps: n(f[1]), snipePlatformBps: n(f[2]), snipeCreatorBps: n(f[3]), snipeDest: n(f[4]), buyTaxCapBps: n(f[5]), totalCostCapBps: n(f[6]), reserveCapBps: n(f[7]), openingCapBps: n(f[8]), creatorDelay: n(f[9]), platformDelay: n(f[10]) };
}
export function decodeDefaultTiers(f: readonly string[]): DefaultTier[] {
  const len = n(f[0]);
  need(f, 1 + 3 * len, "default_tiers");
  return Array.from({ length: len }, (_, i) => ({ mcapUsd: n(f[1 + 3 * i]), maxWalletBps: n(f[2 + 3 * i]), maxTxBps: n(f[3 + 3 * i]) }));
}
export function decodePlatform(f: readonly string[]): { recipient: string; feeMinBps: number; feeMaxBps: number } {
  need(f, 3, "platform");
  return { recipient: a(f[0]), feeMinBps: n(f[1]), feeMaxBps: n(f[2]) };
}
export function decodeWiring(f: readonly string[]): Wiring {
  need(f, 5, "wiring_v8");
  return { core: a(f[0]), positions: a(f[1]), router: a(f[2]), avnu: a(f[3]), vault: a(f[4]) };
}
/** PositionV8 { token, quote, pool_key{token0, token1, fee u128, tick_spacing u128, extension}, bounds{i129, i129}, creator, tax_bps }: 13 felts. */
export function decodePosition(f: readonly string[]): { token: string; quote: string; token0: string; fee: bigint; tickSpacing: number; creator: string; taxBps: number } {
  need(f, 13, "position");
  return { token: a(f[0]), quote: a(f[1]), token0: a(f[2]), fee: b(f[4]), tickSpacing: n(f[5]), creator: a(f[11]), taxBps: n(f[12]) };
}
export function decodeTerms(f: readonly string[]): LaunchTerms {
  need(f, 15, "launch_terms");
  return { shareBps: n(f[0]), shareCapBps: n(f[1]), platformDelay: n(f[2]), creatorDelay: n(f[3]), totalCostCapBps: n(f[4]), buyTaxMaxBps: n(f[5]), snipePlatformBps: n(f[6]), snipeCreatorBps: n(f[7]), reserveTokens: w(f, 8), openingTokens: w(f, 10), openingQuote: w(f, 12), openingLegs: n(f[14]) };
}
export function decodeSplit(f: readonly string[], at = 0): Split4 {
  need(f, at + 4, "split");
  return { holdersBps: n(f[at]), buybackBps: n(f[at + 1]), marketingBps: n(f[at + 2]), creatorBps: n(f[at + 3]) };
}
export function decodePendingSplit(f: readonly string[]): { split: Split4; effectiveAt: number } {
  need(f, 5, "pending_split");
  return { split: decodeSplit(f), effectiveAt: n(f[4]) };
}
export function decodePendingWallet(f: readonly string[]): { wallet: string; effectiveAt: number } {
  need(f, 2, "pending_marketing");
  return { wallet: a(f[0]), effectiveAt: n(f[1]) };
}
export function decodeBuyback(f: readonly string[]): BuybackState {
  need(f, 18, "buyback_state");
  return { pending: w(f, 0), lastAt: n(f[2]), refSqrt: w(f, 3), refAt: n(f[5]), totalSpent: w(f, 6), totalBurned: w(f, 8), obsSqrt: w(f, 10), obsAt: n(f[12]), treasury: w(f, 13), burn: b(f[15]) !== 0n, totalKept: w(f, 16) };
}
export function decodeBuyTax(f: readonly string[]): BuyTax {
  need(f, 6, "buy_tax");
  return { nowBps: n(f[0]), maxBps: n(f[1]), mktBps: n(f[2]), pendingBps: n(f[3]), pendingAt: n(f[4]), delay: n(f[5]) };
}
export function decodeOwed(f: readonly string[]): Owed {
  need(f, 10, "owed");
  return { accrued: w(f, 0), platform: w(f, 2), creator: w(f, 4), marketing: w(f, 6), community: w(f, 8) };
}
export function decodeSnipe(f: readonly string[]): SnipeTax {
  need(f, 4, "snipe_tax");
  return { bps: n(f[0]), secs: n(f[1]), opensAt: n(f[2]), endsAt: n(f[3]) };
}
export function decodeAddressArray(f: readonly string[]): string[] {
  const len = n(f[0]);
  need(f, 1 + len, "address array");
  return f.slice(1, 1 + len).map(a);
}
export const decodeU256 = (f: readonly string[]): bigint => { need(f, 2, "u256"); return w(f, 0); };
export const decodeNum = (f: readonly string[]): number => { need(f, 1, "number"); return n(f[0]); };
export const decodeAddr = (f: readonly string[]): string => { need(f, 1, "address"); return a(f[0]); };
export function decodePair256(f: readonly string[]): [bigint, bigint] { need(f, 4, "pair"); return [w(f, 0), w(f, 2)]; }
/** A6: an OpeningBought event's data. */
export function decodeOpeningBought(data: readonly string[]): { recipient: string; quoteIn: bigint; tokens: bigint } {
  need(data, 5, "OpeningBought");
  return { recipient: a(data[0]), quoteIn: w(data, 1), tokens: w(data, 3) };
}
/** A6: a ReserveSent event's data. */
export function decodeReserveSent(data: readonly string[]): { to: string; amount: bigint } {
  need(data, 3, "ReserveSent");
  return { to: a(data[0]), amount: w(data, 1) };
}
export const decodeBool = (f: readonly string[]): boolean => { need(f, 1, "bool"); return b(f[0]) !== 0n; };
export { decodeStatus as decodeMaxWalletStatus, decodeTiers as decodeMaxWalletTiers, MW_STATUS_FELTS };
export type { MaxWalletStatus, TierRow };
