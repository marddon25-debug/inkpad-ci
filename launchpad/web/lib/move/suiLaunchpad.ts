/** THE PAD LAUNCHPAD ON SUI (release 2): read model, exact amounts, quotes and the transactions a
 *  wallet signs.
 *
 * Contract: contracts/sui/pad_launch (module `launchpad`; the authoritative interface is its
 * frontend.json). Anyone publishes a coin from the UniPad template (1,000,000,000 tokens, 6 decimals,
 * minted once, burn-only), then opens its `Market<T>`: a virtual-reserve bonding curve whose last
 * sale graduates the SAME market into a constant-product pool with no withdrawal path. `buy`/`sell`
 * serve both phases and take ONLY the market (its fee rate, treasury and curve are fixed at
 * creation), and `quote_buy`/`quote_sell` run the same code, so a simulated quote is what the chain
 * does at that state.
 *
 * Isomorphic: the server feed (lib/server/moveRead.ts) and the browser panels (components/move/Sui*)
 * use it. Rules this file keeps:
 *   - every u64 is a BigInt parsed from exact decimal text or BCS; a float only DISPLAYS a price;
 *   - reads go through GraphQL (the public fullnode JSON-RPC is deprecated); objects are decoded
 *     from their BCS with the Move layouts below, never from a transport's JSON rendering;
 *   - every Move call the app makes is built in ONE place (`SUI_CALLS`), so an interface change in
 *     the package is one edit;
 *   - a trade's bounds come from the chain's quote and the chosen slippage: min-out is never 0, and
 *     a buy carries `max_sui_in` = the QUOTED spend (+ slippage when it completes the curve), never
 *     the typed budget;
 *   - a transaction handed to a wallet is fully built here (object refs, gas coins, budget) and was
 *     simulated first; nothing is signed that the chain would reject at the current state.
 *
 * The wasm bytecode patcher (@mysten/move-bytecode-template) is NOT imported here: the creator panel
 * loads it in the browser and passes it in, so the server bundle never touches the wasm.
 */
import { bcs } from "@mysten/sui/bcs";
import { SuiGraphQLClient } from "@mysten/sui/graphql";
import { Transaction, coinWithBalance, type TransactionArgument, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { deriveObjectID, fromBase64, normalizeStructTag, normalizeSuiAddress, parseStructTag, toBase64 } from "@mysten/sui/utils";
import type { MoveConfig } from "../chains";
import { APP_SWAP_FEE_BPS, appFeeOf, maxSpendUnder } from "../appFee";

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SuiLaunchpadConfig {
  network: string; // testnet | mainnet
  graphqlUrl: string;
  rpcUrl: string; // JSON-RPC-capable endpoint for the wallet SDK
  packageId: string;
  /** Latest upgraded package: target of calls added by upgrades (create_custom, buy_with_clock). */
  callPackageId?: string;
  launchpadObject: string;
  decimals: number; // 6
  nativeDecimals: number; // 9
  /** The package has the 2026-10-17 entries: `buy_with_app_fee`, `buy_with_clock_and_app_fee`,
   *  `sell_with_app_fee` (the app fee charged by the module in the same call, cap 1%) and the
   *  platform share of creator fees (`platform_share_bps`, `market_platform_share_bps`). When set,
   *  every trade the app builds (single buy/sell, the opening buy, bundle legs, bulk buys) passes
   *  the app fee to those entries; when not, single trades pay none and bundles pay it as a
   *  separate transfer in the same PTB (the older packages). */
  appFeeEntry?: boolean;
}

/** The launchpad config a chain entry describes, or null when it is not a Sui launchpad. */
export function suiLaunchpadConfig(m: MoveConfig | undefined): SuiLaunchpadConfig | null {
  if (!m || m.vm !== "sui" || !m.packageId || !m.launchpadObject || !m.graphqlUrl) return null;
  return {
    network: m.network, graphqlUrl: m.graphqlUrl, rpcUrl: m.rpcUrl, packageId: m.packageId,
    callPackageId: m.latestPackageId, launchpadObject: m.launchpadObject, decimals: m.decimals, nativeDecimals: m.nativeDecimals,
    // A mainnet entry exists only once the publish watcher has published the CURRENT source (it
    // carries the app-fee entries); the testnet package (release 3) predates them.
    appFeeEntry: m.network === "mainnet",
  };
}

export const U64_MAX = (1n << 64n) - 1n;
export const SUI_COIN_TYPE = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI";
export const SUI_COIN_REGISTRY = "0x000000000000000000000000000000000000000000000000000000000000000c";
/** Genesis checkpoint digests: a GraphQL endpoint must prove it serves the configured network. */
export const SUI_GENESIS: Record<string, string> = {
  testnet: "69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD",
  mainnet: "4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S",
};
/** SUI kept back by the panel's "Max" on buys: the gas coin also pays for the transaction. The
 *  heaviest trade measured on testnet (the e2e buy that graduated its market) charged 1.0M
 *  computation + 9.4M storage before its rebate, well inside this. */
export const SUI_GAS_RESERVE = 20_000_000n; // 0.02 SUI
/** SUI a creator must still hold for transaction 2's gas when transaction 1 is signed (the e2e
 *  creation PTB charged 1.0M computation + 15.5M storage before its rebate; a graduating opening buy
 *  adds the pool's storage). Checked before step 1, so a launch is not left half-done for lack of gas. */
export const SUI_CREATE_GAS_RESERVE = 40_000_000n; // 0.04 SUI
/** Package constants (`launchpad::total_supply()`, `max_create_fee()`, `decimals()`), checked on chain
 *  by `suiLaunchConstants` before a launch. */
export const SUI_TOTAL_SUPPLY = 1_000_000_000_000_000n;
export const SUI_MAX_CREATE_FEE = 10_000_000_000n;
/** The package's `VERSION`: objects created by another version must be migrated before they trade. */
export const SUI_PACKAGE_VERSION = 1n;
const MIN_GAS = 2_000_000n; // below this no UniPad transaction can pay for itself
const MAX_PROBE_BUDGET = 200_000_000n; // budget ceiling for the pre-sign simulation (0.2 SUI)
const MAX_GAS_COINS = 250; // protocol limit is 256 gas payment objects
const MAX_TOKEN_COINS = 250;
const BPS = 10_000n;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The Move interface, in one place
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Object references a transaction can be built from offline (no resolution round trip). */
export interface SharedRef { objectId: string; initialSharedVersion: string }
export interface OwnedRef { objectId: string; version: string; digest: string }
type Arg = TransactionArgument;

/** Every call into the launchpad package, with its exact argument list (release 2, frontend.json
 *  `functions`). When the package interface changes, this object is what changes. Shared objects are
 *  passed as the inputs the caller created, with the mutability `SHARED_MUTABILITY` gives. */
export const SUI_CALLS = {
  /** quote_buy(market: &Market<T>, payment) -> (tokens_out, sui_in, fee, refund, graduates) */
  quoteBuy: (tx: Transaction, pkg: string, coinType: string, market: Arg, payment: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::quote_buy`, typeArguments: [coinType], arguments: [market, tx.pure.u64(payment)] }),
  /** quote_sell(market: &Market<T>, amount) -> (sui_out, fee) */
  quoteSell: (tx: Transaction, pkg: string, coinType: string, market: Arg, amount: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::quote_sell`, typeArguments: [coinType], arguments: [market, tx.pure.u64(amount)] }),
  /** buy(market: &mut Market<T>, payment: Coin<SUI>, min_tokens_out, max_sui_in) -> (Coin<T> tokens, Coin<SUI> refund) */
  buy: (tx: Transaction, pkg: string, coinType: string, market: Arg, payment: Arg, minTokensOut: bigint, maxSuiIn: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::buy`, typeArguments: [coinType], arguments: [market, payment, tx.pure.u64(minTokensOut), tx.pure.u64(maxSuiIn)] }),
  /** sell(market: &mut Market<T>, tokens: Coin<T>, min_sui_out) -> Coin<SUI> */
  sell: (tx: Transaction, pkg: string, coinType: string, market: Arg, tokens: Arg, minSuiOut: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::sell`, typeArguments: [coinType], arguments: [market, tokens, tx.pure.u64(minSuiOut)] }),
  // ── the app fee inside the trade call (`cfg.appFeeEntry` packages; app_fee_bps <= 100, paid to
  //    market.treasury in the same call; max_sui_in / min_sui_out bound the NET amounts) ──
  /** buy_with_app_fee(market, payment, min_tokens_out, max_sui_in, app_fee_bps) -> (tokens, refund) */
  buyWithAppFee: (tx: Transaction, pkg: string, coinType: string, market: Arg, payment: Arg, minTokensOut: bigint, maxSuiIn: bigint, appFeeBps: number) =>
    tx.moveCall({ target: `${pkg}::launchpad::buy_with_app_fee`, typeArguments: [coinType], arguments: [market, payment, tx.pure.u64(minTokensOut), tx.pure.u64(maxSuiIn), tx.pure.u64(appFeeBps)] }),
  /** buy_with_clock_and_app_fee(market, payment, min_tokens_out, max_sui_in, app_fee_bps, clock) -> (tokens, refund) */
  buyWithClockAndAppFee: (tx: Transaction, pkg: string, coinType: string, market: Arg, payment: Arg, minTokensOut: bigint, maxSuiIn: bigint, appFeeBps: number) =>
    tx.moveCall({ target: `${pkg}::launchpad::buy_with_clock_and_app_fee`, typeArguments: [coinType], arguments: [market, payment, tx.pure.u64(minTokensOut), tx.pure.u64(maxSuiIn), tx.pure.u64(appFeeBps), tx.object.clock()] }),
  /** sell_with_app_fee(market, tokens, min_sui_out, app_fee_bps) -> Coin<SUI> (net of the app fee) */
  sellWithAppFee: (tx: Transaction, pkg: string, coinType: string, market: Arg, tokens: Arg, minSuiOut: bigint, appFeeBps: number) =>
    tx.moveCall({ target: `${pkg}::launchpad::sell_with_app_fee`, typeArguments: [coinType], arguments: [market, tokens, tx.pure.u64(minSuiOut), tx.pure.u64(appFeeBps)] }),
  /** platform_share_bps(launchpad: &Launchpad) -> u64: bps of each creator fee the platform keeps (new markets). */
  platformShareBps: (tx: Transaction, pkg: string, launchpad: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::platform_share_bps`, arguments: [launchpad] }),
  /** market_platform_share_bps(market: &Market<T>) -> u64: the share this market's payouts use now. */
  marketPlatformShareBps: (tx: Transaction, pkg: string, coinType: string, market: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::market_platform_share_bps`, typeArguments: [coinType], arguments: [market] }),
  /** sync_platform_share(launchpad: &Launchpad, market: &mut Market<T>) (permissionless). */
  syncPlatformShare: (tx: Transaction, pkg: string, coinType: string, launchpad: Arg, market: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::sync_platform_share`, typeArguments: [coinType], arguments: [launchpad, market] }),
  /** burn_remainder(market: &mut Market<T>, currency: &mut Currency<T>) -> u64 (permissionless, idempotent) */
  burnRemainder: (tx: Transaction, pkg: string, coinType: string, market: Arg, currency: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::burn_remainder`, typeArguments: [coinType], arguments: [market, currency] }),
  /** create(launchpad: &mut Launchpad, pending: PendingLaunch<T>, fee_payment: &mut Coin<SUI>, max_create_fee)
   *  -> Market<T> (no store/drop: it must reach share_market in the same PTB). The fee is taken from
   *  `fee_payment` (the gas coin) and may not exceed `max_create_fee`, the fee the creator was shown. */
  create: (tx: Transaction, pkg: string, coinType: string, launchpad: Arg, pending: Arg, feePayment: Arg, maxCreateFee: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::create`, typeArguments: [coinType], arguments: [launchpad, pending, feePayment, tx.pure.u64(maxCreateFee)] }),
  /** create_custom(launchpad, pending, fee_payment, max_create_fee, virtual_native, anti_snipe_bps,
   *  anti_snipe_duration_ms, allowlist, allowlist_until_ms, max_buy_bps, max_buy_until_ms, clock)
   *  -> Market<T> (release 3; target the LATEST package). */
  createCustom: (tx: Transaction, pkg: string, coinType: string, launchpad: Arg, pending: Arg, feePayment: Arg, maxCreateFee: bigint, c: SuiCustomLaunchAbs) =>
    tx.moveCall({
      target: `${pkg}::launchpad::create_custom`, typeArguments: [coinType],
      arguments: [launchpad, pending, feePayment, tx.pure.u64(maxCreateFee), tx.pure.u64(c.virtualNative),
        tx.pure.u64(c.antiSnipeBps), tx.pure.u64(c.antiSnipeDurationMs), tx.pure.vector("address", c.allowlist),
        tx.pure.u64(c.allowlistUntilMs), tx.pure.u64(c.maxBuyBps), tx.pure.u64(c.maxBuyUntilMs), tx.object.clock()],
    }),
  /** buy_with_clock(market, payment, min_tokens_out, max_sui_in, clock) -> (tokens, refund) (release 3). */
  buyWithClock: (tx: Transaction, pkg: string, coinType: string, market: Arg, payment: Arg, minTokensOut: bigint, maxSuiIn: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::buy_with_clock`, typeArguments: [coinType], arguments: [market, payment, tx.pure.u64(minTokensOut), tx.pure.u64(maxSuiIn), tx.object.clock()] }),
  /** share_market(market: Market<T>) */
  shareMarket: (tx: Transaction, pkg: string, coinType: string, market: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::share_market`, typeArguments: [coinType], arguments: [market] }),
  /** Package constants: decimals() -> u8, total_supply() -> u64, max_create_fee() -> u64. */
  constants: (tx: Transaction, pkg: string) => [
    tx.moveCall({ target: `${pkg}::launchpad::decimals` }),
    tx.moveCall({ target: `${pkg}::launchpad::total_supply` }),
    tx.moveCall({ target: `${pkg}::launchpad::max_create_fee` }),
  ],
  finalizeRegistration: (tx: Transaction, coinType: string, registry: Arg, currency: Arg) =>
    tx.moveCall({ target: "0x2::coin_registry::finalize_registration", typeArguments: [coinType], arguments: [registry, currency] }),
  makeImmutable: (tx: Transaction, upgradeCap: Arg) =>
    tx.moveCall({ target: "0x2::package::make_immutable", arguments: [upgradeCap] }),
  // ── creator-rewards route (fresh mainnet package; lib/move/communityRewards.ts builds and reads these) ──
  /** set_creator_receiver(cap: &AdminCap, market: &mut Market<T>, receiver: address) (admin only). */
  setCreatorReceiver: (tx: Transaction, pkg: string, coinType: string, cap: Arg, market: Arg, receiver: string) =>
    tx.moveCall({ target: `${pkg}::launchpad::set_creator_receiver`, typeArguments: [coinType], arguments: [cap, market, tx.pure.address(receiver)] }),
  /** set_community(cap: &AdminCap, market: &mut Market<T>, root: vector<u8>, total_weight: u64, snapshot_ref: vector<u8>) (admin only). */
  setCommunity: (tx: Transaction, pkg: string, coinType: string, cap: Arg, market: Arg, root: Uint8Array, totalWeight: bigint, snapshotRef: Uint8Array) =>
    tx.moveCall({
      target: `${pkg}::launchpad::set_community`, typeArguments: [coinType],
      arguments: [cap, market, tx.pure(bcs.vector(bcs.u8()).serialize(root)), tx.pure.u64(totalWeight), tx.pure(bcs.vector(bcs.u8()).serialize(snapshotRef))],
    }),
  /** claim_community(market: &mut Market<T>, epoch, holder: address, weight, proof: vector<vector<u8>>): pays `holder` (anyone may call). */
  claimCommunity: (tx: Transaction, pkg: string, coinType: string, market: Arg, epoch: bigint, holder: string, weight: bigint, proof: Uint8Array[]) =>
    tx.moveCall({
      target: `${pkg}::launchpad::claim_community`, typeArguments: [coinType],
      arguments: [market, tx.pure.u64(epoch), tx.pure.address(holder), tx.pure.u64(weight), tx.pure(bcs.vector(bcs.vector(bcs.u8())).serialize(proof))],
    }),
  /** rewards_route(market: &Market<T>) -> (u8 mode, address receiver, u64 epoch) */
  rewardsRoute: (tx: Transaction, pkg: string, coinType: string, market: Arg) =>
    tx.moveCall({ target: `${pkg}::launchpad::rewards_route`, typeArguments: [coinType], arguments: [market] }),
  /** community_epoch(market, epoch) -> (root, total_weight, accrued, paid, snapshot_ref) */
  communityEpoch: (tx: Transaction, pkg: string, coinType: string, market: Arg, epoch: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::community_epoch`, typeArguments: [coinType], arguments: [market, tx.pure.u64(epoch)] }),
  /** community_claimed(market, epoch, holder) -> u64 */
  communityClaimed: (tx: Transaction, pkg: string, coinType: string, market: Arg, epoch: bigint, holder: string) =>
    tx.moveCall({ target: `${pkg}::launchpad::community_claimed`, typeArguments: [coinType], arguments: [market, tx.pure.u64(epoch), tx.pure.address(holder)] }),
  /** community_claimable(market, epoch, holder, weight) -> u64 */
  communityClaimable: (tx: Transaction, pkg: string, coinType: string, market: Arg, epoch: bigint, holder: string, weight: bigint) =>
    tx.moveCall({ target: `${pkg}::launchpad::community_claimable`, typeArguments: [coinType], arguments: [market, tx.pure.u64(epoch), tx.pure.address(holder), tx.pure.u64(weight)] }),
};

/** How each shared object is borrowed: trades and burns write the market (`&mut Market`), quotes
 *  read it; `create` writes the Launchpad; the currency and the registry are always written. */
export const SHARED_MUTABILITY = { marketInQuote: false, market: true, launchpadInCreate: true, currency: true, registry: true } as const;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Exact amounts
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Exact decimal text -> base units, or null. Accepts "1", "1.5", ".5", "1."; rejects signs,
 *  exponents, separators, whitespace, more fraction digits than the asset has, zero and anything
 *  above u64. No float ever touches the value. */
export function parseSuiAmount(text: string, decimals: number): bigint | null {
  if (typeof text !== "string" || text.length > 48 || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) return null;
  const match = /^(\d{0,20})(?:\.(\d*))?$/.exec(text);
  if (!match) return null;
  const whole = match[1];
  const fraction = match[2] ?? "";
  if (whole === "" && fraction === "") return null;
  if (fraction.length > decimals) return null;
  const raw = BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt((fraction + "0".repeat(decimals)).slice(0, decimals) || "0");
  return raw > 0n && raw <= U64_MAX ? raw : null;
}

/** Base units -> exact decimal text with thousands separators, trailing zeros trimmed. */
export function formatSuiAmount(raw: bigint | string, decimals: number, maxFraction = decimals): string {
  const value = typeof raw === "bigint" ? raw : BigInt(raw || "0");
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const unit = 10n ** BigInt(decimals);
  const whole = abs / unit;
  const digits = (abs % unit).toString().padStart(decimals, "0");
  let fraction = digits.slice(0, maxFraction).replace(/0+$/, "");
  if (!fraction && abs > 0n && whole === 0n) fraction = digits.replace(/0+$/, ""); // never show a dust amount as 0
  return `${negative ? "-" : ""}${whole.toLocaleString("en-US")}${fraction ? `.${fraction}` : ""}`;
}

/** Base units -> exact decimal text an input accepts back (no separators, nothing rounded). */
export function plainSuiAmount(raw: bigint, decimals: number): string {
  if (raw <= 0n) return "";
  const unit = 10n ** BigInt(decimals);
  const fraction = (raw % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${raw / unit}${fraction ? `.${fraction}` : ""}`;
}

/** floor(amount * (10000 - bps) / 10000): the least a trade may return. */
export function withSlippage(amount: bigint, bps: number): bigint {
  if (!Number.isInteger(bps) || bps < 0 || bps > 5000) throw new Error("Slippage must be between 0% and 50%.");
  return (amount * (BPS - BigInt(bps))) / BPS;
}

/** A u64 from exact decimal text, a bigint, or a JSON safe integer (GraphQL UInt53); throws otherwise. */
export function exactU64(value: unknown, label = "value"): bigint {
  let out: bigint;
  if (typeof value === "bigint") out = value;
  else if (typeof value === "string" && /^(0|[1-9]\d{0,19})$/.test(value)) out = BigInt(value);
  else if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) out = BigInt(value);
  else throw new Error(`Sui returned an unreadable ${label}.`);
  if (out < 0n || out > U64_MAX) throw new Error(`Sui returned an out-of-range ${label}.`);
  return out;
}

/** A 32-byte Sui id in canonical form, or null. */
export function suiId(value: unknown): string | null {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) return null;
  return normalizeSuiAddress(value);
}

const sameId = (a: string, b: string) => suiId(a) !== null && suiId(a) === suiId(b);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Move layouts (BCS). Struct layouts cannot change across package upgrades.
// ─────────────────────────────────────────────────────────────────────────────────────────────

const BalanceBcs = bcs.struct("Balance", { value: bcs.u64() });
const LaunchpadBcs = bcs.struct("Launchpad", {
  id: bcs.Address, version: bcs.u64(), treasury: bcs.Address, fee_bps: bcs.u64(), creator_share_bps: bcs.u64(),
  create_fee: bcs.u64(), graduation_fee: bcs.u64(), virtual_native: bcs.u64(), virtual_token: bcs.u64(),
  curve_supply: bcs.u64(), pool_supply: bcs.u64(), paused: bcs.bool(), paused_epoch: bcs.u64(), launch_count: bcs.u64(),
});
const MarketBcs = bcs.struct("Market", {
  id: bcs.Address, version: bcs.u64(), launchpad: bcs.Address, index: bcs.u64(), creator: bcs.Address,
  treasury: bcs.Address, fee_bps: bcs.u64(), creator_share_bps: bcs.u64(), graduation_fee: bcs.u64(),
  virtual_native: bcs.u64(), virtual_token: bcs.u64(), curve_supply: bcs.u64(), pool_supply: bcs.u64(), total_supply: bcs.u64(),
  v_n: bcs.u64(), v_t: bcs.u64(), real_n: BalanceBcs, real_t: BalanceBcs, pool_reserve: BalanceBcs, burn_pending: BalanceBcs,
  circulating: bcs.u64(), burned: bcs.u64(), k_last: bcs.u128(), creator_fees: bcs.u64(), treasury_fees: bcs.u64(), graduated: bcs.bool(),
});
const PendingLaunchBcs = bcs.struct("PendingLaunch", {
  id: bcs.Address, version: bcs.u64(), minted_epoch: bcs.u64(), tokens: BalanceBcs, name: bcs.string(), symbol: bcs.string(),
});
const SupplyBcs = bcs.struct("Supply", { value: bcs.u64() });
const CurrencyBcs = bcs.struct("Currency", {
  id: bcs.Address,
  decimals: bcs.u8(),
  name: bcs.string(),
  symbol: bcs.string(),
  description: bcs.string(),
  icon_url: bcs.string(),
  supply: bcs.option(bcs.enum("SupplyState", { Fixed: SupplyBcs, BurnOnly: SupplyBcs, Unknown: null })),
  regulated: bcs.enum("RegulatedState", {
    Regulated: bcs.struct("Regulated", { cap: bcs.Address, allow_global_pause: bcs.option(bcs.bool()), variant: bcs.u8() }),
    Unregulated: null,
    Unknown: null,
  }),
  treasury_cap_id: bcs.option(bcs.Address),
  metadata_cap_id: bcs.enum("MetadataCapState", { Claimed: bcs.Address, Unclaimed: null, Deleted: null }),
  extra_fields: bcs.struct("VecMap", {
    contents: bcs.vector(bcs.struct("Entry", {
      key: bcs.string(),
      value: bcs.struct("ExtraField", { type_name: bcs.struct("TypeName", { name: bcs.string() }), value: bcs.vector(bcs.u8()) }),
    })),
  }),
});
const TradeEventBcs = bcs.struct("Trade", {
  market: bcs.Address, trader: bcs.Address, is_buy: bcs.bool(), sui_amount: bcs.u64(), token_amount: bcs.u64(),
  fee: bcs.u64(), v_n: bcs.u64(), v_t: bcs.u64(), real_n: bcs.u64(), real_t: bcs.u64(), graduated: bcs.bool(),
});
const CoinValueBcs = bcs.struct("Coin", { id: bcs.Address, balance: BalanceBcs });

const typeTag = (t: string) => normalizeStructTag(t);
/** Type equality that is simply false for anything that is not a struct tag (e.g. "package"). */
const sameType = (a: string | null | undefined, b: string) => {
  try {
    return !!a && typeTag(a) === typeTag(b);
  } catch {
    return false;
  }
};
const marketTypePrefix = (cfg: Pick<SuiLaunchpadConfig, "packageId">) => `${normalizeSuiAddress(cfg.packageId)}::launchpad::Market`;

/** The coin type inside `<pkg>::launchpad::Market<COIN>`, or null when the type is not one of ours. */
export function marketCoinType(cfg: Pick<SuiLaunchpadConfig, "packageId">, repr: string): string | null {
  try {
    const tag = parseStructTag(repr);
    if (normalizeSuiAddress(tag.address) !== normalizeSuiAddress(cfg.packageId) || tag.module !== "launchpad" || tag.name !== "Market" || tag.typeParams.length !== 1) return null;
    const inner = tag.typeParams[0];
    return typeof inner === "string" ? null : normalizeStructTag(inner);
  } catch {
    return null;
  }
}

/** The shared `Currency<T>` after `finalize_registration`: a derived object of the registry (0xc). */
export function currencyObjectId(coinType: string): string {
  // `CurrencyKey<T>()` has no fields; Move stores it with one `dummy_field: bool` (false).
  return deriveObjectID(SUI_COIN_REGISTRY, `0x2::coin_registry::CurrencyKey<${typeTag(coinType)}>`, new Uint8Array([0]));
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// GraphQL transport
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** One GraphQL request. A transport error, an HTTP error or any GraphQL error throws: a partial
 *  answer is never mistaken for an empty chain. (Optional data is fetched in separate requests.) */
export async function suiGraphql<T>(cfg: Pick<SuiLaunchpadConfig, "graphqlUrl">, query: string, variables: Record<string, unknown>, fetchImpl: typeof fetch = fetch, timeoutMs = 12_000): Promise<T> {
  const response = await fetchImpl(cfg.graphqlUrl, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
  const body = (await response.json().catch(() => null)) as { data?: T; errors?: { message?: string }[] } | null;
  if (!response.ok) throw new Error(`Sui GraphQL answered HTTP ${response.status}`);
  if (body?.errors?.length) throw new Error(`Sui GraphQL: ${String(body.errors[0]?.message ?? "error").slice(0, 240)}`);
  if (!body?.data) throw new Error("Sui GraphQL returned no data");
  return body.data;
}

const clients = new Map<string, SuiGraphQLClient>();
const SDK_TIMEOUT_MS = 45_000;
/** Every SDK request gets a deadline, so a hung endpoint can never leave a panel busy forever (an
 *  execution that times out is then looked up by its digest, see `executeSuiTx`). */
const withTimeout = (f: typeof fetch): typeof fetch => (input, init) => f(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(SDK_TIMEOUT_MS) });
/** The SDK client used to simulate, execute and list coins over the same GraphQL endpoint. */
export function suiClient(cfg: Pick<SuiLaunchpadConfig, "graphqlUrl" | "network">, fetchImpl?: typeof fetch): SuiGraphQLClient {
  if (fetchImpl) return new SuiGraphQLClient({ url: cfg.graphqlUrl, network: cfg.network, fetch: withTimeout(fetchImpl) });
  const key = `${cfg.network}|${cfg.graphqlUrl}`;
  let client = clients.get(key);
  if (!client) clients.set(key, (client = new SuiGraphQLClient({ url: cfg.graphqlUrl, network: cfg.network, fetch: withTimeout((input, init) => fetch(input, init)) })));
  return client;
}

type GqlOwner = { __typename?: string; initialSharedVersion?: number | string; address?: { address?: string } | null } | null;
type GqlObject = {
  address: string;
  version: number | string;
  digest?: string;
  owner?: GqlOwner;
  asMoveObject?: { contents?: { type?: { repr?: string }; bcs?: string } | null } | null;
  previousTransaction?: { digest?: string; effects?: { timestamp?: string | null; checkpoint?: { sequenceNumber?: number | string } | null } | null } | null;
} | null;
type GqlEventsPage = {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: { contents?: { bcs?: string } | null; transaction?: { effects?: { checkpoint?: { sequenceNumber?: number | string } | null } | null } | null }[];
};

const OBJECT_FIELDS = "address version digest owner{__typename ...on Shared{initialSharedVersion} ...on AddressOwner{address{address}}} asMoveObject{contents{type{repr}bcs}}";
const TRADES_FIELDS = "pageInfo{hasPreviousPage startCursor} nodes{contents{bcs} transaction{effects{checkpoint{sequenceNumber}}}}";

function assertNetwork(cfg: Pick<SuiLaunchpadConfig, "network">, chainIdentifier: unknown) {
  const expected = SUI_GENESIS[cfg.network];
  if (expected && chainIdentifier !== expected) throw new Error(`The Sui GraphQL endpoint is not Sui ${cfg.network}.`);
}

function sharedVersion(o: GqlObject, what: string): string {
  if (!o?.owner || o.owner.__typename !== "Shared") throw new Error(`${what} is not a shared object.`);
  return exactU64(o.owner.initialSharedVersion, `${what} shared version`).toString();
}

function contentsOf(o: GqlObject, what: string): { repr: string; bytes: Uint8Array } {
  const c = o?.asMoveObject?.contents;
  if (!c?.type?.repr || typeof c.bcs !== "string") throw new Error(`${what} has no readable contents.`);
  return { repr: c.type.repr, bytes: fromBase64(c.bcs) };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Launchpad and market state
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SuiLaunchpadState {
  id: string;
  initialSharedVersion: string;
  version: bigint; // package semantics version (`migrate`)
  treasury: string;
  // Values for NEW markets; each market snapshots them at `create`.
  feeBps: bigint;
  creatorShareBps: bigint;
  createFee: bigint;
  graduationFee: bigint;
  virtualNative: bigint;
  virtualToken: bigint;
  curveSupply: bigint;
  poolSupply: bigint;
  /** The package constant (the Launchpad object no longer stores it). */
  totalSupply: bigint;
  /** Blocks `create` for tokens minted after `pausedEpoch`; the web client also refuses to publish. */
  paused: boolean;
  pausedEpoch: bigint;
  launchCount: bigint;
}

function parseLaunchpad(cfg: Pick<SuiLaunchpadConfig, "packageId" | "launchpadObject">, o: GqlObject): SuiLaunchpadState {
  if (!o) throw new Error("The launchpad object was not found on this network.");
  const { repr, bytes } = contentsOf(o, "The launchpad");
  if (!sameType(repr, `${cfg.packageId}::launchpad::Launchpad`) || !sameId(o.address, cfg.launchpadObject)) throw new Error("The configured launchpad object is not a UniPad Launchpad.");
  const l = LaunchpadBcs.parse(bytes);
  return {
    id: normalizeSuiAddress(l.id), initialSharedVersion: sharedVersion(o, "The launchpad"), version: BigInt(l.version),
    treasury: normalizeSuiAddress(l.treasury), feeBps: BigInt(l.fee_bps), creatorShareBps: BigInt(l.creator_share_bps),
    createFee: BigInt(l.create_fee), graduationFee: BigInt(l.graduation_fee), virtualNative: BigInt(l.virtual_native),
    virtualToken: BigInt(l.virtual_token), curveSupply: BigInt(l.curve_supply), poolSupply: BigInt(l.pool_supply),
    totalSupply: SUI_TOTAL_SUPPLY, paused: l.paused, pausedEpoch: BigInt(l.paused_epoch), launchCount: BigInt(l.launch_count),
  };
}

/** Everything a quote or a trade needs about one market, decoded from its BCS. */
export interface SuiMarketState {
  id: string;
  coinType: string;
  initialSharedVersion: string;
  version: string; // object version (changes with every trade)
  marketVersion: bigint; // package version the market runs (`migrate_market`)
  launchpad: string;
  index: bigint;
  creator: string;
  // Fixed at creation.
  treasury: string;
  feeBps: bigint;
  creatorShareBps: bigint;
  graduationFee: bigint;
  virtualNative: bigint;
  virtualToken: bigint;
  curveSupply: bigint;
  poolSupply: bigint;
  totalSupply: bigint;
  // Pricing state.
  vN: bigint;
  vT: bigint;
  realN: bigint;
  realT: bigint;
  poolAllocation: bigint; // Move `pool_reserve`: tokens held for the pool until graduation
  burnPending: bigint;
  circulating: bigint;
  burned: bigint;
  kLast: bigint;
  creatorFees: bigint;
  treasuryFees: bigint;
  graduated: boolean;
}

function parseMarket(cfg: Pick<SuiLaunchpadConfig, "packageId" | "launchpadObject">, o: GqlObject): SuiMarketState | null {
  if (!o) return null;
  const { repr, bytes } = contentsOf(o, "The market");
  const coinType = marketCoinType(cfg, repr);
  if (!coinType) return null;
  const m = MarketBcs.parse(bytes);
  if (!sameId(m.id, o.address) || !sameId(m.launchpad, cfg.launchpadObject)) return null;
  return {
    id: normalizeSuiAddress(m.id), coinType, initialSharedVersion: sharedVersion(o, "The market"),
    version: exactU64(o.version, "market version").toString(), marketVersion: BigInt(m.version), launchpad: normalizeSuiAddress(m.launchpad),
    index: BigInt(m.index), creator: normalizeSuiAddress(m.creator), treasury: normalizeSuiAddress(m.treasury), feeBps: BigInt(m.fee_bps),
    creatorShareBps: BigInt(m.creator_share_bps), graduationFee: BigInt(m.graduation_fee), virtualNative: BigInt(m.virtual_native),
    virtualToken: BigInt(m.virtual_token), curveSupply: BigInt(m.curve_supply), poolSupply: BigInt(m.pool_supply), totalSupply: BigInt(m.total_supply),
    vN: BigInt(m.v_n), vT: BigInt(m.v_t), realN: BigInt(m.real_n.value), realT: BigInt(m.real_t.value),
    poolAllocation: BigInt(m.pool_reserve.value), burnPending: BigInt(m.burn_pending.value), circulating: BigInt(m.circulating),
    burned: BigInt(m.burned), kLast: BigInt(m.k_last), creatorFees: BigInt(m.creator_fees), treasuryFees: BigInt(m.treasury_fees),
    graduated: m.graduated,
  };
}

export async function suiLaunchpadState(cfg: SuiLaunchpadConfig, fetchImpl?: typeof fetch): Promise<SuiLaunchpadState> {
  const data = await suiGraphql<{ chainIdentifier: string; launchpad: GqlObject }>(cfg,
    `query($lp:SuiAddress!){chainIdentifier launchpad:object(address:$lp){${OBJECT_FIELDS}}}`, { lp: normalizeSuiAddress(cfg.launchpadObject) }, fetchImpl);
  assertNetwork(cfg, data.chainIdentifier);
  return parseLaunchpad(cfg, data.launchpad);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Read model: markets for the feed and the token page
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** One market, read from chain. u64 values as decimal strings. */
export interface SuiMarketView {
  market: string; // Market<COIN> object id: the id the app routes by
  coinType: string; // <package>::<module>::<MODULE>
  name: string;
  symbol: string;
  description: string;
  iconUrl: string;
  creator: string;
  createdAtMs: number;
  graduated: boolean;
  v_n: string;
  v_t: string;
  real_n: string;
  real_t: string;
  pool_reserve: string; // pool SUI reserve once graduated ("0" on the curve)
  pool_tokens: string; // pool token reserve once graduated ("0" on the curve)
  circulating: string;
  burned: string;
  fee_bps: string; // the market's own trade fee, fixed at creation
  trades?: string; // only when every trade of the market is inside the indexed event window
  volume_native?: string; // MIST: buyers' spend (fee included) + sellers' gross; same rule as trades
  // Beyond the base contract:
  treasury?: string; // receives the market's non-creator fees, fixed at creation
  market_version?: string; // package version the market runs; trades abort (EVersion) until migrated
  index?: string; // launch index (newest first sorts by it)
  initial_shared_version?: string;
  version?: string;
  launchpad?: string;
  virtual_native?: string;
  virtual_token?: string;
  curve_supply?: string;
  pool_supply?: string;
  total_supply?: string;
  graduation_fee?: string;
  creator_share_bps?: string;
  pool_allocation?: string; // Move `pool_reserve`: tokens held for the pool until graduation
  burn_pending?: string;
  created_checkpoint?: string;
}

export interface SuiMarketFigures {
  priceNative: number; // SUI per whole token
  mcapNative: number;
  realNative: number;
  progressBps: number;
  graduated: boolean;
  soldTokens: number;
  supply: number;
  nativeToGraduate: number;
  volumeNative: number;
  trades: number;
  feeBps: number;
  createdAt: number; // unix seconds
}

interface MarketExtras { name: string; symbol: string; description: string; iconUrl: string; createdAtMs: number; createdCheckpoint: bigint | null }
// A market's creation time and its coin's metadata never change (the MetadataCap is deleted at
// launch), so they are read once per process; only a found Currency is remembered.
const extrasCache = new Map<string, MarketExtras>();
/** Forget the per-market metadata cache (tests; a forced refresh). */
export const clearSuiReadCache = () => extrasCache.clear();

/** The struct name of a coin type: the fallback symbol for a currency that was never registered. */
const typeSymbol = (coinType: string) => coinType.split("::").pop() ?? "";

async function readExtras(cfg: SuiLaunchpadConfig, markets: SuiMarketState[], fetchImpl?: typeof fetch): Promise<Map<string, MarketExtras>> {
  const out = new Map<string, MarketExtras>();
  const missing: SuiMarketState[] = [];
  for (const m of markets) {
    const hit = extrasCache.get(`${cfg.graphqlUrl}|${m.id}`);
    if (hit) out.set(m.id, hit);
    else missing.push(m);
  }
  // <= 20 markets (40 keys) per request keeps the request under the endpoint's 5,000-byte limit.
  for (let i = 0; i < missing.length; i += 20) {
    const batch = missing.slice(i, i + 20);
    const keys = batch.flatMap((m) => [{ address: m.id, version: Number(m.initialSharedVersion) }, { address: currencyObjectId(m.coinType) }]);
    const data = await suiGraphql<{ multiGetObjects: GqlObject[] }>(cfg,
      "query($keys:[ObjectKey!]!){multiGetObjects(keys:$keys){address version asMoveObject{contents{type{repr}bcs}} previousTransaction{digest effects{timestamp checkpoint{sequenceNumber}}}}}",
      { keys }, fetchImpl);
    const found = (data.multiGetObjects ?? []).filter((o): o is NonNullable<GqlObject> => !!o);
    batch.forEach((m) => {
      // The market at its initial shared version is the object `create` made: its previous
      // transaction is the creation PTB. (`create` returns a Market with neither store nor drop,
      // so it is shared in the transaction that creates it.)
      const created = found.find((o) => sameId(o.address, m.id) && String(o.version) === m.initialSharedVersion);
      const currency = found.find((o) => sameId(o.address, currencyObjectId(m.coinType)));
      const effects = created?.previousTransaction?.effects ?? null;
      const ts = effects?.timestamp ? Date.parse(effects.timestamp) : NaN;
      const checkpoint = effects?.checkpoint?.sequenceNumber;
      let meta: Pick<MarketExtras, "name" | "symbol" | "description" | "iconUrl"> | null = null;
      if (currency && sameId(currency.address, currencyObjectId(m.coinType))) {
        const c = contentsOf(currency, "The currency");
        if (sameType(c.repr, `0x2::coin_registry::Currency<${m.coinType}>`)) {
          const parsed = CurrencyBcs.parse(c.bytes);
          meta = { name: parsed.name, symbol: parsed.symbol, description: parsed.description, iconUrl: parsed.icon_url };
        }
      }
      const extras: MarketExtras = {
        ...(meta ?? { name: typeSymbol(m.coinType), symbol: typeSymbol(m.coinType), description: "", iconUrl: "" }),
        createdAtMs: Number.isFinite(ts) ? ts : 0,
        createdCheckpoint: checkpoint !== undefined && checkpoint !== null ? exactU64(checkpoint, "checkpoint") : null,
      };
      out.set(m.id, extras);
      if (meta && extras.createdAtMs > 0) extrasCache.set(`${cfg.graphqlUrl}|${m.id}`, extras);
    });
  }
  return out;
}

/** Trade counts and volume per market from `Trade` events, newest first, at most `pages` pages.
 *  GraphQL keeps events for a limited window (weeks on testnet), so a market's figures are only
 *  reported when its whole life is inside what was scanned; otherwise they stay unknown. */
async function readActivity(cfg: SuiLaunchpadConfig, first: GqlEventsPage | null, indexFirst: bigint | null, pages: number, fetchImpl?: typeof fetch) {
  const byMarket = new Map<string, { trades: bigint; volume: bigint }>();
  let page = first;
  let scanned = 0;
  let oldest: bigint | null = null;
  let exhausted = false;
  while (page) {
    scanned++;
    for (const node of page.nodes ?? []) {
      if (!node?.contents?.bcs) throw new Error("A Trade event had no contents.");
      const e = TradeEventBcs.parse(fromBase64(node.contents.bcs));
      const cp = node.transaction?.effects?.checkpoint?.sequenceNumber;
      if (cp !== undefined && cp !== null) {
        const n = exactU64(cp, "checkpoint");
        if (oldest === null || n < oldest) oldest = n;
      }
      const id = normalizeSuiAddress(e.market);
      const row = byMarket.get(id) ?? { trades: 0n, volume: 0n };
      row.trades += 1n;
      // Buy: the buyer paid sui_amount + fee. Sell: sui_amount left the reserves (the seller got it minus the fee).
      row.volume += e.is_buy ? BigInt(e.sui_amount) + BigInt(e.fee) : BigInt(e.sui_amount);
      byMarket.set(id, row);
    }
    if (!page.pageInfo?.hasPreviousPage) { exhausted = true; break; }
    if (scanned >= pages || !page.pageInfo.startCursor) break;
    const data = await suiGraphql<{ trades: GqlEventsPage | null }>(cfg,
      `query($trade:String!,$before:String){trades:events(last:50,before:$before,filter:{type:$trade}){${TRADES_FIELDS}}}`,
      { trade: `${normalizeSuiAddress(cfg.packageId)}::launchpad::Trade`, before: page.pageInfo.startCursor }, fetchImpl).catch(() => null);
    if (!data?.trades) break; // unread older events: the counts stay unknown (not exhausted)
    page = data.trades;
  }
  const complete = (createdCheckpoint: bigint | null) =>
    createdCheckpoint !== null && indexFirst !== null && createdCheckpoint >= indexFirst && (exhausted || (oldest !== null && createdCheckpoint > oldest));
  return { byMarket, complete };
}

function toView(m: SuiMarketState, x: MarketExtras, activity?: { trades: bigint; volume: bigint } | null): SuiMarketView {
  return {
    market: m.id, coinType: m.coinType, name: x.name, symbol: x.symbol, description: x.description, iconUrl: x.iconUrl,
    creator: m.creator, createdAtMs: x.createdAtMs, graduated: m.graduated,
    v_n: m.vN.toString(), v_t: m.vT.toString(), real_n: m.realN.toString(), real_t: m.realT.toString(),
    pool_reserve: m.graduated ? m.realN.toString() : "0", pool_tokens: m.graduated ? m.realT.toString() : "0",
    circulating: m.circulating.toString(), burned: m.burned.toString(), fee_bps: m.feeBps.toString(),
    ...(activity ? { trades: activity.trades.toString(), volume_native: activity.volume.toString() } : {}),
    treasury: m.treasury, market_version: m.marketVersion.toString(),
    index: m.index.toString(), initial_shared_version: m.initialSharedVersion, version: m.version, launchpad: m.launchpad,
    virtual_native: m.virtualNative.toString(), virtual_token: m.virtualToken.toString(), curve_supply: m.curveSupply.toString(),
    pool_supply: m.poolSupply.toString(), total_supply: m.totalSupply.toString(), graduation_fee: m.graduationFee.toString(),
    creator_share_bps: m.creatorShareBps.toString(), pool_allocation: m.poolAllocation.toString(), burn_pending: m.burnPending.toString(),
    ...(x.createdCheckpoint !== null ? { created_checkpoint: x.createdCheckpoint.toString() } : {}),
  };
}

async function assemble(cfg: SuiLaunchpadConfig, markets: SuiMarketState[], trades: GqlEventsPage | null, indexFirst: unknown, pages: number, fetchImpl?: typeof fetch) {
  const [extras, activity] = await Promise.all([
    readExtras(cfg, markets, fetchImpl),
    readActivity(cfg, trades, indexFirst === undefined || indexFirst === null ? null : exactU64(indexFirst, "checkpoint"), pages, fetchImpl),
  ]);
  return markets.map((m) => {
    const x = extras.get(m.id)!;
    const act = activity.complete(x.createdCheckpoint) ? activity.byMarket.get(m.id) ?? { trades: 0n, volume: 0n } : null;
    return toView(m, x, act);
  });
}

type ActivityData = { trades: GqlEventsPage | null; serviceConfig?: { availableRange?: { first?: { sequenceNumber?: number | string } | null } | null } | null };

/** The newest page of Trade events and the event index's lower bound, in their own request: it is
 *  optional (the fields are non-null in the schema, so ANY error there nulls the whole answer), and
 *  its failure only leaves trade counts unknown; it never takes the market list down. */
function readActivityStart(cfg: SuiLaunchpadConfig, fetchImpl?: typeof fetch): Promise<ActivityData | null> {
  return suiGraphql<ActivityData>(cfg,
    `query($trade:String!){trades:events(last:50,filter:{type:$trade}){${TRADES_FIELDS}} serviceConfig{availableRange(type:"Query",field:"events",filters:["type"]){first{sequenceNumber}}}}`,
    { trade: `${normalizeSuiAddress(cfg.packageId)}::launchpad::Trade` }, fetchImpl).catch(() => null);
}

let truncationWarned = false;

/** Every market on the launchpad, newest first. Markets are shared objects that can never be
 *  deleted, so they are listed by type from the live-object index (events are pruned; objects are
 *  not). Market objects of another Launchpad instance are skipped. The index pages in type order,
 *  not launch order, so every page is read before sorting; past `maxMarkets` (2,000) the list is
 *  cut and a warning is logged, because the cut is then not guaranteed to keep the newest. */
export async function suiMarkets(cfg: SuiLaunchpadConfig, fetchImpl?: typeof fetch, opts: { maxMarkets?: number; tradePages?: number } = {}): Promise<SuiMarketView[]> {
  const maxMarkets = opts.maxMarkets ?? 2000;
  const type = marketTypePrefix(cfg);
  type Page = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlObject[] };
  const [first, activity] = await Promise.all([
    suiGraphql<{ chainIdentifier: string; launchpad: GqlObject; markets: Page }>(cfg,
      `query($type:String!,$lp:SuiAddress!){chainIdentifier launchpad:object(address:$lp){${OBJECT_FIELDS}} markets:objects(first:50,filter:{type:$type}){pageInfo{hasNextPage endCursor} nodes{${OBJECT_FIELDS}}}}`,
      { type, lp: normalizeSuiAddress(cfg.launchpadObject) }, fetchImpl),
    readActivityStart(cfg, fetchImpl),
  ]);
  assertNetwork(cfg, first.chainIdentifier);
  parseLaunchpad(cfg, first.launchpad); // the configured Launchpad must be this package's
  const nodes: GqlObject[] = [...(first.markets?.nodes ?? [])];
  let pageInfo = first.markets?.pageInfo;
  const seen = new Set<string>();
  while (pageInfo?.hasNextPage && nodes.length < maxMarkets) {
    if (!pageInfo.endCursor || seen.has(pageInfo.endCursor)) throw new Error("Sui market pagination did not advance.");
    seen.add(pageInfo.endCursor);
    const next = await suiGraphql<{ markets: Page }>(cfg,
      `query($type:String!,$after:String){markets:objects(first:50,after:$after,filter:{type:$type}){pageInfo{hasNextPage endCursor} nodes{${OBJECT_FIELDS}}}}`,
      { type, after: pageInfo.endCursor }, fetchImpl);
    nodes.push(...(next.markets?.nodes ?? []));
    pageInfo = next.markets?.pageInfo;
  }
  if ((pageInfo?.hasNextPage || nodes.length > maxMarkets) && !truncationWarned) {
    truncationWarned = true;
    console.warn(`[suiMarkets] more than ${maxMarkets} markets: the list is cut in type-index order, so it may miss recent launches. Raise maxMarkets or page by launch index.`);
  }
  const markets: SuiMarketState[] = [];
  const ids = new Set<string>();
  for (const node of nodes.slice(0, maxMarkets)) {
    const m = parseMarket(cfg, node);
    if (m && !ids.has(m.id)) { ids.add(m.id); markets.push(m); }
  }
  const views = await assemble(cfg, markets, activity?.trades ?? null, activity?.serviceConfig?.availableRange?.first?.sequenceNumber, opts.tradePages ?? 2, fetchImpl);
  return views.sort((a, b) => (BigInt(b.index ?? "0") > BigInt(a.index ?? "0") ? 1 : BigInt(b.index ?? "0") < BigInt(a.index ?? "0") ? -1 : b.createdAtMs - a.createdAtMs));
}

/** One market by its object id. Throws when the id is not a market of this launchpad. */
export async function suiMarket(cfg: SuiLaunchpadConfig, market: string, fetchImpl?: typeof fetch): Promise<SuiMarketView> {
  const id = suiId(market);
  if (!id) throw new Error("That is not a Sui object id.");
  const [data, activity] = await Promise.all([
    suiGraphql<{ chainIdentifier: string; launchpad: GqlObject; market: GqlObject }>(cfg,
      `query($id:SuiAddress!,$lp:SuiAddress!){chainIdentifier launchpad:object(address:$lp){${OBJECT_FIELDS}} market:object(address:$id){${OBJECT_FIELDS}}}`,
      { id, lp: normalizeSuiAddress(cfg.launchpadObject) }, fetchImpl),
    readActivityStart(cfg, fetchImpl),
  ]);
  assertNetwork(cfg, data.chainIdentifier);
  parseLaunchpad(cfg, data.launchpad);
  const m = parseMarket(cfg, data.market);
  if (!m) throw new Error("That object is not a market on this launchpad.");
  const [view] = await assemble(cfg, [m], activity?.trades ?? null, activity?.serviceConfig?.availableRange?.first?.sequenceNumber, 4, fetchImpl);
  return view;
}

/** One executed trade on a market, from its `Trade` event (exact integers). `suiAmount` follows the
 *  event: a buy's is what entered the curve (the buyer paid it plus `fee`), a sell's is what left the
 *  reserves (the seller received it minus `fee`). */
export interface SuiTradeRow {
  digest: string;
  timeMs: number;
  trader: string;
  isBuy: boolean;
  suiAmount: bigint;
  tokenAmount: bigint;
  fee: bigint;
  /** The market's reserves right after the trade (the curve's virtual ones, or the pool's once
   *  graduated): their ratio is the spot price the trade left behind. */
  vN: bigint;
  vT: bigint;
  /** True when the market had already graduated before this trade (it filled against the pool). */
  inPool: boolean;
}

type GqlTradeTxPage = {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: ({
    digest: string;
    effects: { timestamp?: string | null; status?: string | null; events?: { nodes: ({ contents?: { type?: { repr?: string } | null; bcs?: string } | null } | null)[] } | null } | null;
  } | null)[];
};

/** A market's trades, oldest first, read from the transactions that touched the market object (the
 *  only shared object a trade takes). At most `maxPages` pages of 50 transactions, newest first, so a
 *  very old market shows its latest trades. A failed or aborted transaction contributes nothing. */
export async function suiTrades(cfg: SuiLaunchpadConfig, market: string, fetchImpl?: typeof fetch, opts: { maxPages?: number } = {}): Promise<SuiTradeRow[]> {
  const id = suiId(market);
  if (!id) throw new Error("That is not a Sui object id.");
  const tradeType = `${normalizeSuiAddress(cfg.packageId)}::launchpad::Trade`;
  // `graduated` in the event is the market's state AFTER the trade.
  const found: (Omit<SuiTradeRow, "inPool"> & { graduatedAfter: boolean })[] = [];
  let before: string | null = null;
  for (let page = 0; page < (opts.maxPages ?? 4); page++) {
    const data: { transactions: GqlTradeTxPage | null } = await suiGraphql(cfg,
      "query($m:SuiAddress!,$before:String){transactions(last:50,before:$before,filter:{affectedObject:$m}){pageInfo{hasPreviousPage startCursor} nodes{digest effects{timestamp status events(first:50){nodes{contents{type{repr}bcs}}}}}}}",
      { m: id, before }, fetchImpl);
    const txs = data.transactions;
    if (!txs) break;
    for (const tx of txs.nodes ?? []) {
      if (!tx?.effects || tx.effects.status !== "SUCCESS") continue;
      const timeMs = tx.effects.timestamp ? Date.parse(tx.effects.timestamp) : NaN;
      for (const ev of tx.effects.events?.nodes ?? []) {
        const c = ev?.contents;
        if (!c?.bcs || !sameType(c.type?.repr, tradeType)) continue;
        const e = TradeEventBcs.parse(fromBase64(c.bcs));
        if (!sameId(e.market, id)) continue;
        found.push({
          digest: tx.digest, timeMs: Number.isFinite(timeMs) ? timeMs : 0, trader: normalizeSuiAddress(e.trader), isBuy: e.is_buy,
          suiAmount: BigInt(e.sui_amount), tokenAmount: BigInt(e.token_amount), fee: BigInt(e.fee),
          vN: BigInt(e.v_n), vT: BigInt(e.v_t), graduatedAfter: e.graduated,
        });
      }
    }
    if (!txs.pageInfo?.hasPreviousPage || !txs.pageInfo.startCursor) break;
    before = txs.pageInfo.startCursor;
  }
  found.sort((a, b) => a.timeMs - b.timeMs);
  let graduated = false;
  return found.map(({ graduatedAfter, ...t }) => {
    const row: SuiTradeRow = { ...t, inPool: graduated };
    graduated = graduated || graduatedAfter;
    return row;
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Exact market math (a replay of launchpad::compute_buy / compute_sell and math.move)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** A Move abort the local replay predicts; `code` is the module's error constant. */
export class SuiMoveAbort extends Error {
  readonly module: "launchpad" | "math";
  readonly code: number;
  constructor(moveModule: "launchpad" | "math", code: number, name: string) {
    super(`${moveModule}::${name} (abort code ${code})`);
    this.module = moveModule;
    this.code = code;
  }
}
const abortMath = (code: number, name: string): never => { throw new SuiMoveAbort("math", code, name); };
const ceilDiv = (a: bigint, b: bigint): bigint => (b <= 0n ? abortMath(100, "EDivideByZero") : a === 0n ? 0n : (a - 1n) / b + 1n);
const toU64 = (v: bigint): bigint => (v > U64_MAX ? abortMath(101, "EOverflow") : v);
const feeOn = (amount: bigint, bps: bigint): bigint => (bps >= BPS ? abortMath(102, "EFeeRate") : ceilDiv(amount * bps, BPS));
function swapOut(reserveIn: bigint, reserveOut: bigint, amountIn: bigint): [bigint, bigint, bigint] {
  if (reserveIn <= 0n || reserveOut <= 0n) abortMath(103, "EEmptyReserve");
  const k = reserveIn * reserveOut;
  const newIn = reserveIn + amountIn;
  const newOut = ceilDiv(k, newIn);
  return [reserveOut - newOut, newIn, newOut];
}
function inputForOutput(reserveIn: bigint, reserveOut: bigint, amountOut: bigint): [bigint, bigint] {
  if (reserveIn <= 0n || reserveOut <= 0n) abortMath(103, "EEmptyReserve");
  if (amountOut >= reserveOut) abortMath(104, "EOutputTooLarge");
  const newIn = ceilDiv(reserveIn * reserveOut, reserveOut - amountOut);
  return [newIn - reserveIn, newIn];
}
const grossForNet = (net: bigint, bps: bigint): bigint => (bps >= BPS ? abortMath(102, "EFeeRate") : toU64(ceilDiv(net * BPS, BPS - bps)));

export interface SuiCurveState { vN: bigint; vT: bigint; realN: bigint; realT: bigint; graduated: boolean }
/** `quote_buy`: payment == suiIn + fee + refund; tokensOut == 0 means `buy` would abort. */
export interface SuiBuyQuote {
  payment: bigint; tokensOut: bigint; suiIn: bigint; fee: bigint; refund: bigint; graduates: boolean;
  /** Anti-snipe premium of a launch-rules market (release 3), 0 or absent otherwise. */
  premium?: bigint;
  /** The app fee inside this buy (`withSuiAppFee`; `*_with_app_fee` entries): payment == suiIn +
   *  fee + premium + appFee + refund. Absent = none. */
  appFee?: bigint;
  /** The rate the app fee was quoted at; the transaction must pass the same one. */
  appFeeBps?: number;
}

/** Target of trade calls: the latest package when configured. It serves every market (version 1
 *  and launch-rules markets alike, which the original package refuses), and a PTB may link only
 *  one version of a package. */
export const tradePackage = (cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId">) => cfg.callPackageId ?? cfg.packageId;
/** `quote_sell`: the reserves pay suiOut + fee; suiOut == 0 means `sell` would abort. With an app
 *  fee (`withSuiSellAppFee`) suiOut is what the seller RECEIVES, the app fee already taken. */
export interface SuiSellQuote { amount: bigint; suiOut: bigint; fee: bigint; appFee?: bigint; appFeeBps?: number }

const assertU64Input = (v: bigint, what: string) => {
  if (typeof v !== "bigint" || v < 0n || v > U64_MAX) throw new Error(`${what} must be a u64.`);
};

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The APP fee inside the trade call (`cfg.appFeeEntry` packages). The module charges it, from the
// payment on buys and from the proceeds on sells, to the market's treasury, in the same call: these
// replay its arithmetic exactly (contracts/sui/pad_launch, execute_buy_with_app_fee /
// sell_with_app_fee).
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The module's cap on app_fee_bps (1%). */
export const SUI_MAX_APP_FEE_BPS = 100;

/** The app fee rate a trade on this launchpad carries: the app's live rate (lib/appFee.ts) when the
 *  package takes it in the trade call, else 0 (older packages: single trades pay none). */
export function suiAppFeeBps(cfg: Pick<SuiLaunchpadConfig, "appFeeEntry">): number {
  if (!cfg.appFeeEntry) return 0;
  const bps = APP_SWAP_FEE_BPS;
  return Number.isInteger(bps) && bps > 0 ? Math.min(bps, SUI_MAX_APP_FEE_BPS) : 0;
}

function assertAppFeeBps(bps: number) {
  if (!Number.isInteger(bps) || bps < 0 || bps > SUI_MAX_APP_FEE_BPS) throw new Error("The app fee must be 0-1%.");
}

/** floor(payment x bps / 10,000): the app fee split off a buy's payment first. */
export const suiAppFeeMax = (payment: bigint, bps: number) => (payment * BigInt(bps)) / BPS;

/** The app fee the module keeps on a buy whose trade spent `spent` (trade fee and premium
 *  included, app fee excluded): min(appMax, floor(spent x bps / (10,000 - bps))). Equal to appMax
 *  unless a sell-out refunded part of the trade payment. */
export function suiAppFeeOnSpend(spent: bigint, appMax: bigint, bps: number): bigint {
  if (bps <= 0) return 0n;
  const fair = (spent * BigInt(bps)) / (BPS - BigInt(bps));
  return fair < appMax ? fair : appMax;
}

/** A buy quote with the app fee: `quote` prices the trade payment (payment - appMax), and the
 *  unused part of the app fee (sell-out only) joins the refund, exactly as the module does. */
export function withSuiAppFee(payment: bigint, bps: number, quote: (tradePayment: bigint) => SuiBuyQuote): SuiBuyQuote {
  assertAppFeeBps(bps);
  if (bps === 0) return quote(payment);
  const appMax = suiAppFeeMax(payment, bps);
  const q = quote(payment - appMax);
  const appFee = suiAppFeeOnSpend(q.suiIn + q.fee + (q.premium ?? 0n), appMax, bps);
  return { ...q, payment, refund: q.refund + appMax - appFee, appFee, appFeeBps: bps };
}

/** A sell quote with the app fee taken from the proceeds: suiOut becomes what the seller receives. */
export function withSuiSellAppFee(q: SuiSellQuote, bps: number): SuiSellQuote {
  assertAppFeeBps(bps);
  if (bps === 0) return q;
  const appFee = suiAppFeeMax(q.suiOut, bps);
  return { ...q, suiOut: q.suiOut - appFee, appFee, appFeeBps: bps };
}

/** The app fee one bundled leg paid, from what it spent in total (`spend` = payment - refund, app
 *  fee included), at `bps`: the module's fee is the unique a with a == min(appMax, floor((spend -
 *  a) x bps / (10,000 - bps))). */
export function suiLegAppFee(payment: bigint, spend: bigint, bps: number): bigint {
  if (bps <= 0) return 0n;
  const appMax = suiAppFeeMax(payment, bps);
  if (spend >= payment) return appMax;
  const guess = (spend * BigInt(bps)) / BPS;
  for (let d = -2n; d <= 2n; d++) {
    const a = guess + d;
    if (a >= 0n && a <= spend && suiAppFeeOnSpend(spend - a, appMax, bps) === a) return a;
  }
  return guess < appMax ? guess : appMax;
}

/** Exact replay of `compute_buy` (the code `quote_buy` and `buy` share). */
export function localQuoteBuy(s: SuiCurveState, feeBps: bigint, payment: bigint): SuiBuyQuote {
  assertU64Input(payment, "The payment");
  const fee = feeOn(payment, feeBps);
  const suiIn = payment - fee;
  const [tokensOut, newN, newT] = swapOut(s.vN, s.vT, suiIn);
  const left = s.realT;
  if (!s.graduated && tokensOut >= left) {
    const [needRaw, needN] = inputForOutput(s.vN, s.vT, left);
    const need = toU64(needRaw);
    const gross = grossForNet(need, feeBps);
    if (!(need <= suiIn && gross <= payment)) throw new SuiMoveAbort("launchpad", 13, "EInvariant");
    toU64(needN);
    return { payment, tokensOut: left, suiIn: need, fee: gross - need, refund: payment - gross, graduates: true };
  }
  toU64(newN);
  toU64(newT);
  return { payment, tokensOut, suiIn, fee, refund: 0n, graduates: false };
}

/** Exact replay of `compute_sell`. */
export function localQuoteSell(s: SuiCurveState, feeBps: bigint, amount: bigint): SuiSellQuote {
  assertU64Input(amount, "The amount");
  const [gross, newT, newN] = swapOut(s.vT, s.vN, amount);
  if (gross > s.realN) throw new SuiMoveAbort("launchpad", 10, "EInsufficientLiquidity");
  const fee = feeOn(gross, feeBps);
  toU64(newN);
  toU64(newT);
  return { amount, suiOut: gross - fee, fee };
}

/** The creator's opening buy on a fresh market (inside the creation PTB, so nothing can trade
 *  first): exact, and passed as the minimum. */
export function suiOpeningBuy(lp: Pick<SuiLaunchpadState, "feeBps" | "virtualNative" | "virtualToken" | "curveSupply">, payment: bigint): SuiBuyQuote {
  return localQuoteBuy({ vN: lp.virtualNative, vT: lp.virtualToken, realN: 0n, realT: lp.curveSupply, graduated: false }, lp.feeBps, payment);
}

/** Gross SUI (fee included, current fee) that sells the curve out now; 0 once graduated. */
export function suiNativeToGraduate(s: SuiCurveState, feeBps: bigint): bigint {
  if (s.graduated || s.realT <= 0n || s.vT <= s.realT) return 0n;
  const [need] = inputForOutput(s.vN, s.vT, s.realT);
  return grossForNet(toU64(need), feeBps);
}

/** Display figures from one market. Floats only here, and only for what a human reads. */
export function suiMarketFigures(m: SuiMarketView, cfg: Pick<SuiLaunchpadConfig, "decimals" | "nativeDecimals">): SuiMarketFigures {
  const native = 10 ** cfg.nativeDecimals;
  const unit = 10 ** cfg.decimals;
  const big = (v: string | undefined) => BigInt(v && /^\d+$/.test(v) ? v : "0");
  const vN = big(m.v_n);
  const vT = big(m.v_t);
  const realN = big(m.real_n);
  const realT = big(m.real_t);
  const curveSupply = big(m.curve_supply);
  const totalSupply = big(m.total_supply) || 1_000_000_000n * 10n ** BigInt(cfg.decimals);
  const feeBps = big(m.fee_bps);
  // Curve: the virtual reserves ARE the price. Pool: v_n == real_n and v_t == real_t (the pool reserves).
  const priceNative = vT > 0n ? Number(vN) / native / (Number(vT) / unit) : 0;
  // The supply that exists: the fixed mint minus what graduation took out of circulation (burned).
  const supplyRaw = totalSupply - big(m.burned);
  const supply = Number(supplyRaw > 0n ? supplyRaw : 0n) / unit;
  const sold = m.graduated ? curveSupply : curveSupply > realT ? curveSupply - realT : 0n;
  const bps = curveSupply > 0n ? (sold * 10000n) / curveSupply : 0n;
  const progressBps = m.graduated ? 10000 : Number(bps > 10000n ? 10000n : bps);
  let toGraduate = 0n;
  try {
    toGraduate = suiNativeToGraduate({ vN, vT, realN, realT, graduated: m.graduated }, feeBps);
  } catch {
    toGraduate = 0n;
  }
  return {
    priceNative,
    mcapNative: priceNative * supply,
    realNative: Number(realN) / native,
    progressBps,
    graduated: m.graduated,
    soldTokens: Number(sold) / unit,
    supply,
    nativeToGraduate: Number(toGraduate) / native,
    volumeNative: Number(big(m.volume_native)) / native,
    trades: Number(big(m.trades)),
    feeBps: Number(feeBps),
    createdAt: Math.floor((m.createdAtMs || 0) / 1000),
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Trading context: the launchpad, the market and its currency, read together
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SuiTradeContext {
  market: SuiMarketState;
  /** The shared `Currency<T>` (derived id), or null while it was never registered. */
  currency: SharedRef | null;
}

/** Reads the market (and proves it belongs to this launchpad and trades `coinType`) and its
 *  registered currency in one request. Trades take only the market, never the Launchpad. */
export async function suiTradeContext(cfg: SuiLaunchpadConfig, market: string, coinType: string, fetchImpl?: typeof fetch): Promise<SuiTradeContext> {
  const id = suiId(market);
  if (!id) throw new Error("That is not a Sui market id.");
  let expected: string;
  try { expected = typeTag(coinType); } catch { throw new Error("That is not a Sui coin type."); }
  const currencyId = currencyObjectId(expected);
  const data = await suiGraphql<{ chainIdentifier: string; market: GqlObject; currency: GqlObject }>(cfg,
    `query($id:SuiAddress!,$cur:SuiAddress!){chainIdentifier market:object(address:$id){${OBJECT_FIELDS}} currency:object(address:$cur){address version owner{__typename ...on Shared{initialSharedVersion}} asMoveObject{contents{type{repr}}}}}`,
    { id, cur: currencyId }, fetchImpl);
  assertNetwork(cfg, data.chainIdentifier);
  const m = parseMarket(cfg, data.market);
  if (!m) throw new Error("That object is not a market on this launchpad.");
  if (m.coinType !== expected) throw new Error("The market trades a different coin than this page shows. Reload the page.");
  let currency: SharedRef | null = null;
  const c = data.currency;
  if (c && sameId(c.address, currencyId) && sameType(c.asMoveObject?.contents?.type?.repr, `0x2::coin_registry::Currency<${expected}>`)) {
    currency = { objectId: currencyId, initialSharedVersion: sharedVersion(c, "The currency") };
  }
  return { market: m, currency };
}

const marketRef = (ctx: SuiTradeContext): SharedRef => ({ objectId: ctx.market.id, initialSharedVersion: ctx.market.initialSharedVersion });

// ─────────────────────────────────────────────────────────────────────────────────────────────
// On-chain quotes (simulated view calls: the chain's own answer at its current state)
// ─────────────────────────────────────────────────────────────────────────────────────────────

const QUOTE_SENDER = "0x0000000000000000000000000000000000000000000000000000000000000000";

async function inspect(cfg: SuiLaunchpadConfig, tx: Transaction | Uint8Array, fetchImpl?: typeof fetch): Promise<Uint8Array[][]> {
  const result = await suiClient(cfg, fetchImpl).core.simulateTransaction({ transaction: tx, include: { commandResults: true, effects: true }, checksEnabled: false });
  if (result.$kind !== "Transaction" || result.Transaction.effects?.status.success !== true) {
    const failed = result.FailedTransaction ?? result.Transaction;
    throw new Error(explainSuiError(failed?.effects?.status?.error ?? failed?.status?.error ?? "The quote failed."));
  }
  return (result.commandResults ?? []).map((c) => c.returnValues.map((v) => {
    if (!v.bcs) throw new Error("The quote returned no value.");
    return v.bcs;
  }));
}

const u64Of = (b: Uint8Array) => BigInt(bcs.u64().parse(b));
const boolOf = (b: Uint8Array) => bcs.bool().parse(b);

/** `quote_buy` simulated on chain for `payment` MIST, with the app fee this launchpad's trades carry
 *  (`suiAppFeeBps`; pass `appFeeBps` to override): the trade is priced on payment - appMax and the
 *  quote says exactly what the `*_with_app_fee` entry will charge (`withSuiAppFee`). */
export async function quoteBuy(cfg: SuiLaunchpadConfig, ctx: SuiTradeContext, payment: bigint, fetchImpl?: typeof fetch, buyer?: string, appFeeBps = suiAppFeeBps(cfg)): Promise<SuiBuyQuote> {
  assertU64Input(payment, "The payment");
  assertAppFeeBps(appFeeBps);
  if (appFeeBps === 0) return quoteBuyTrade(cfg, ctx, payment, fetchImpl, buyer);
  const trade = await quoteBuyTrade(cfg, ctx, payment - suiAppFeeMax(payment, appFeeBps), fetchImpl, buyer);
  return withSuiAppFee(payment, appFeeBps, () => trade);
}

async function quoteBuyTrade(cfg: SuiLaunchpadConfig, ctx: SuiTradeContext, payment: bigint, fetchImpl?: typeof fetch, buyer?: string): Promise<SuiBuyQuote> {
  const tx = new Transaction();
  tx.setSender(QUOTE_SENDER);
  if (cfg.callPackageId) {
    // quote_buy_with_clock prices the buy the way buy_with_clock fills it: premium included, for
    // THIS buyer (the creator pays none) at the chain's time.
    const who = (buyer && suiId(buyer)) || QUOTE_SENDER;
    tx.moveCall({
      target: `${cfg.callPackageId}::launchpad::quote_buy_with_clock`, typeArguments: [ctx.market.coinType],
      arguments: [tx.sharedObjectRef({ ...marketRef(ctx), mutable: SHARED_MUTABILITY.marketInQuote }), tx.pure.u64(payment), tx.pure.address(who), tx.object.clock()],
    });
    const [v] = await inspect(cfg, tx, fetchImpl);
    if (!v || v.length !== 6) throw new Error("quote_buy_with_clock returned an unexpected shape.");
    const q = { payment, tokensOut: u64Of(v[0]), suiIn: u64Of(v[1]), fee: u64Of(v[2]), premium: u64Of(v[3]), refund: u64Of(v[4]), graduates: boolOf(v[5]) };
    if (q.suiIn + q.fee + q.premium + q.refund !== payment) throw new Error("quote_buy_with_clock does not add up to the payment.");
    return q;
  }
  SUI_CALLS.quoteBuy(tx, cfg.packageId, ctx.market.coinType, tx.sharedObjectRef({ ...marketRef(ctx), mutable: SHARED_MUTABILITY.marketInQuote }), payment);
  const [values] = await inspect(cfg, tx, fetchImpl);
  if (!values || values.length !== 5) throw new Error("quote_buy returned an unexpected shape.");
  const q = { payment, tokensOut: u64Of(values[0]), suiIn: u64Of(values[1]), fee: u64Of(values[2]), refund: u64Of(values[3]), graduates: boolOf(values[4]) };
  if (q.suiIn + q.fee + q.refund !== payment) throw new Error("quote_buy does not add up to the payment.");
  return q;
}

/** `quote_sell` simulated on chain for `amount` base units, net of the app fee this launchpad's
 *  trades carry (`suiAppFeeBps`; `appFeeBps` overrides). */
export async function quoteSell(cfg: SuiLaunchpadConfig, ctx: SuiTradeContext, amount: bigint, fetchImpl?: typeof fetch, appFeeBps = suiAppFeeBps(cfg)): Promise<SuiSellQuote> {
  return withSuiSellAppFee(await quoteSellTrade(cfg, ctx, amount, fetchImpl), appFeeBps);
}

async function quoteSellTrade(cfg: SuiLaunchpadConfig, ctx: SuiTradeContext, amount: bigint, fetchImpl?: typeof fetch): Promise<SuiSellQuote> {
  assertU64Input(amount, "The amount");
  const tx = new Transaction();
  tx.setSender(QUOTE_SENDER);
  SUI_CALLS.quoteSell(tx, tradePackage(cfg), ctx.market.coinType, tx.sharedObjectRef({ ...marketRef(ctx), mutable: SHARED_MUTABILITY.marketInQuote }), amount);
  const [values] = await inspect(cfg, tx, fetchImpl);
  if (!values || values.length !== 2) throw new Error("quote_sell returned an unexpected shape.");
  return { amount, suiOut: u64Of(values[0]), fee: u64Of(values[1]) };
}

/** The platform's share of creator fees, in bps of each creator fee: the market's own value
 *  (`market_platform_share_bps`, what its payouts use) when `ctx` is given, else the launchpad's
 *  (`platform_share_bps`, what a new market copies). null on a package without the share (older
 *  packages pay the creator route its whole creator fee) or when the read fails. */
export async function suiPlatformShareBps(cfg: SuiLaunchpadConfig, ctx?: SuiTradeContext | null, fetchImpl?: typeof fetch): Promise<bigint | null> {
  if (!cfg.appFeeEntry) return null;
  try {
    const tx = new Transaction();
    tx.setSender(QUOTE_SENDER);
    if (ctx) SUI_CALLS.marketPlatformShareBps(tx, tradePackage(cfg), ctx.market.coinType, tx.sharedObjectRef({ ...marketRef(ctx), mutable: SHARED_MUTABILITY.marketInQuote }));
    else SUI_CALLS.platformShareBps(tx, tradePackage(cfg), tx.object(normalizeSuiAddress(cfg.launchpadObject)));
    const [v] = await inspect(cfg, tx, fetchImpl);
    return v && v.length === 1 ? u64Of(v[0]) : null;
  } catch {
    return null;
  }
}

/** The platform's cut of a NEW launch's supply, in bps of the total supply (`supply_cut_bps`); 0 on
 *  a package without the cut. A failed read throws: a launch must never be priced on a guessed curve. */
export async function suiSupplyCutBps(cfg: SuiLaunchpadConfig, fetchImpl?: typeof fetch): Promise<bigint> {
  if (!cfg.appFeeEntry) return 0n;
  const tx = new Transaction();
  tx.setSender(QUOTE_SENDER);
  tx.moveCall({ target: `${tradePackage(cfg)}::launchpad::supply_cut_bps`, arguments: [tx.object(normalizeSuiAddress(cfg.launchpadObject))] });
  const [v] = await inspect(cfg, tx, fetchImpl);
  if (!v || v.length !== 1) throw new Error("supply_cut_bps returned an unexpected shape.");
  return u64Of(v[0]);
}

/** The curve a new launch runs on, exactly as `create_internal` derives it: cut = floor(total x bps /
 *  10^4) to the treasury; virtual tokens and curve supply scaled by (total - cut) / total (floor);
 *  the pool the rest. bps 0 returns the terms unchanged. */
export function suiLaunchSplit<L extends { virtualToken: bigint; curveSupply: bigint }>(lp: L, cutBps: bigint): L & { poolSupply: bigint; supplyCut: bigint } {
  if (cutBps < 0n || cutBps > 100n) throw new Error("The launchpad's supply cut is outside 0-1%.");
  const cut = (SUI_TOTAL_SUPPLY * cutBps) / BPS;
  const keep = SUI_TOTAL_SUPPLY - cut;
  const curveSupply = (lp.curveSupply * keep) / SUI_TOTAL_SUPPLY;
  return { ...lp, virtualToken: (lp.virtualToken * keep) / SUI_TOTAL_SUPPLY, curveSupply, poolSupply: keep - curveSupply, supplyCut: cut };
}

/** What a buy spends at the quoted state: sui_in + fee + premium + app fee (the rest of the
 *  payment is refunded). */
export const quotedSpend = (q: SuiBuyQuote) => q.suiIn + q.fee + (q.premium ?? 0n) + (q.appFee ?? 0n);

/** The bounds a buy carries, all from the chain's quote and the chosen slippage:
 *  - `minTokensOut` = floor(tokens_out x (1 - slippage)), never 0;
 *  - `maxSuiIn` = the payment for an ordinary buy (it is spent in full), or the QUOTED spend plus
 *    slippage for a buy that completes the curve, so a budget typed past the sell-out can never be
 *    spent in the pool if someone else graduates the market first (the chain aborts, EMaxSuiIn);
 *  - `payment` = the amount priced by the quote; any unspent part comes back as the refund. */
export function suiBuyBounds(q: SuiBuyQuote, slippageBps: number): { payment: bigint; minTokensOut: bigint; maxSuiIn: bigint } {
  const minTokensOut = withSlippage(q.tokensOut, slippageBps);
  if (minTokensOut <= 0n) throw new Error("That amount is too small to trade at this slippage setting.");
  if (!q.graduates) return { payment: q.payment, minTokensOut, maxSuiIn: q.payment };
  const bound = ceilDiv(quotedSpend(q) * (BPS + BigInt(slippageBps)), BPS);
  return { payment: q.payment, minTokensOut, maxSuiIn: bound < q.payment ? bound : q.payment };
}

/** floor(sui_out x (1 - slippage)) for a sell, never 0. */
export function suiSellMin(q: SuiSellQuote, slippageBps: number): bigint {
  const min = withSlippage(q.suiOut, slippageBps);
  if (min <= 0n) throw new Error("That amount is too small to trade at this slippage setting.");
  return min;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Transactions: buy and sell
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SuiBuyParams {
  coinType: string;
  sender: string;
  market: SharedRef;
  /** MIST split from the gas coin (the quoted payment); the unspent part is refunded. */
  payment: bigint;
  /** From the on-chain quote and the chosen slippage (`suiBuyBounds`); never 0. */
  minTokensOut: bigint;
  /** The most the buy may spend, fee included (`suiBuyBounds`). */
  maxSuiIn: bigint;
  /** The shared Currency<T>: burns the unused pool allocation in the same PTB. */
  burnRemainder?: SharedRef | null;
  /** The app fee the module takes from the payment (the quote's `appFeeBps`); > 0 needs a package
   *  with the app-fee entries (`cfg.appFeeEntry`). Then `maxSuiIn` bounds everything spent. */
  appFeeBps?: number;
}

/** The buy call a trade uses: the app-fee entry when `appFeeBps` > 0 (refused on a package without
 *  it), else buy_with_clock (exactly buy on a market without rules) or buy. */
function buyCall(cfg: Pick<SuiLaunchpadConfig, "callPackageId" | "appFeeEntry">, tx: Transaction, pkg: string, coinType: string, market: Arg, pay: Arg, minTokensOut: bigint, maxSuiIn: bigint, appFeeBps: number, withClock: boolean) {
  assertAppFeeBps(appFeeBps);
  if (appFeeBps > 0) {
    if (!cfg.appFeeEntry) throw new Error("This Sui launchpad cannot take the app fee inside the trade.");
    return withClock
      ? SUI_CALLS.buyWithClockAndAppFee(tx, pkg, coinType, market, pay, minTokensOut, maxSuiIn, appFeeBps)
      : SUI_CALLS.buyWithAppFee(tx, pkg, coinType, market, pay, minTokensOut, maxSuiIn, appFeeBps);
  }
  return withClock
    ? SUI_CALLS.buyWithClock(tx, pkg, coinType, market, pay, minTokensOut, maxSuiIn)
    : SUI_CALLS.buy(tx, pkg, coinType, market, pay, minTokensOut, maxSuiIn);
}

function assertAmounts(pairs: [bigint, string][]) {
  for (const [v, what] of pairs) if (typeof v !== "bigint" || v <= 0n || v > U64_MAX) throw new Error(`${what} must be a positive u64.`);
}

/** Split the payment from gas, buy, send BOTH returned coins (tokens and the SUI refund) to the
 *  sender, and burn the unused pool allocation when this buy graduates the market. */
export function buildBuyTx(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, p: SuiBuyParams): Transaction {
  assertAmounts([[p.payment, "The payment"], [p.minTokensOut, "The minimum tokens out"], [p.maxSuiIn, "The spend limit"]]);
  if (p.maxSuiIn > p.payment) throw new Error("The spend limit cannot exceed the payment.");
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const coinType = typeTag(p.coinType);
  const tx = new Transaction();
  tx.setSender(sender);
  const market = tx.sharedObjectRef({ ...p.market, mutable: SHARED_MUTABILITY.market });
  const [pay] = tx.splitCoins(tx.gas, [tx.pure.u64(p.payment)]);
  const pkg = tradePackage(cfg);
  // buy_with_clock is exactly buy on a market without rules, and the only buy of one with rules.
  const [tokens, refund] = buyCall(cfg, tx, pkg, coinType, market, pay, p.minTokensOut, p.maxSuiIn, p.appFeeBps ?? 0, !!cfg.callPackageId);
  tx.transferObjects([tokens, refund], tx.pure.address(sender));
  if (p.burnRemainder) {
    SUI_CALLS.burnRemainder(tx, pkg, coinType, market, tx.sharedObjectRef({ ...p.burnRemainder, mutable: SHARED_MUTABILITY.currency }));
  }
  return tx;
}

export interface SuiCoinRef extends OwnedRef { balance: bigint }

/** The coin objects of `coinType` the owner holds outright (paginated), checked coin by coin.
 *  - A coin that is not owned by the address itself (a party-owned `ConsensusAddressOwner` coin, which
 *    anyone can send to any address) is skipped: it can be neither gas nor an input here, and one
 *    such coin must never block the account.
 *  - With `enough`, reading stops once the coins found cover it, so a wallet flooded with dust coins
 *    cannot force a scan past the page limit. */
export async function listCoinObjects(cfg: SuiLaunchpadConfig, owner: string, coinType: string, fetchImpl?: typeof fetch, opts: { enough?: bigint; maxPages?: number } = {}): Promise<SuiCoinRef[]> {
  const who = suiId(owner);
  if (!who) throw new Error("The owner is not a Sui address.");
  const client = suiClient(cfg, fetchImpl);
  const wantType = typeTag(`0x2::coin::Coin<${typeTag(coinType)}>`);
  const coins: SuiCoinRef[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let total = 0n;
  for (let page = 0; page < (opts.maxPages ?? 20); page++) {
    const res = await client.core.listCoins({ owner: who, coinType: typeTag(coinType), limit: 50, cursor });
    for (const c of res.objects) {
      const id = suiId(c.objectId);
      if (!id || ids.has(id) || typeTag(c.type) !== wantType) throw new Error("Sui returned inconsistent coin objects. Try again.");
      ids.add(id);
      if (c.owner?.$kind !== "AddressOwner" || !sameId(c.owner.AddressOwner, who)) continue;
      const balance = exactU64(c.balance, "coin balance");
      coins.push({ objectId: id, version: exactU64(c.version, "coin version").toString(), digest: String(c.digest), balance });
      total += balance;
    }
    if (!res.hasNextPage || (opts.enough !== undefined && total >= opts.enough)) return coins;
    if (!res.cursor || cursors.has(res.cursor)) throw new Error("Sui coin pagination did not advance. Try again.");
    cursors.add(res.cursor);
    cursor = res.cursor;
  }
  throw new Error("This wallet holds too many coin objects to read. Merge coins in your wallet and try again.");
}

/** What the owner holds of `coinType` as an ADDRESS BALANCE (funds outside any coin object; many
 *  active mainnet wallets keep all their SUI that way). Only the SDK's resolution can spend it. */
export async function suiAddressBalance(cfg: Pick<SuiLaunchpadConfig, "graphqlUrl" | "network">, owner: string, coinType: string, fetchImpl?: typeof fetch): Promise<bigint> {
  const who = suiId(owner);
  if (!who) throw new Error("The owner is not a Sui address.");
  const { balance } = await suiClient(cfg, fetchImpl).core.getBalance({ owner: who, coinType: typeTag(coinType) });
  return exactU64(balance.addressBalance, "address balance");
}

const coinTotal = (coins: SuiCoinRef[]) => coins.reduce((s, c) => s + c.balance, 0n);

export interface SuiSellParams {
  coinType: string;
  sender: string;
  market: SharedRef;
  amount: bigint;
  /** From the on-chain quote and the chosen slippage (`suiSellMin`); never 0. With an app fee it
   *  bounds what the seller RECEIVES (the module checks it after the app fee). */
  minSuiOut: bigint;
  /** The app fee the module takes from the proceeds (the quote's `appFeeBps`); > 0 needs
   *  `cfg.appFeeEntry`. */
  appFeeBps?: number;
}

/** Merge the seller's coins (largest first, only as many as needed), split the exact amount (the
 *  merged coin itself when it IS the amount), sell, and send the SUI to the seller. */
export function buildSellTxFromCoins(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, p: SuiSellParams, coins: SuiCoinRef[]): Transaction {
  assertAmounts([[p.amount, "The amount"], [p.minSuiOut, "The minimum SUI out"]]);
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const sorted = [...coins].filter((c) => c.balance > 0n).sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0));
  const picked: SuiCoinRef[] = [];
  let total = 0n;
  for (const c of sorted) {
    if (total >= p.amount) break;
    picked.push(c);
    total += c.balance;
  }
  if (total < p.amount) throw new Error("You hold less of this token than that amount.");
  if (picked.length > MAX_TOKEN_COINS) throw new Error("That amount is spread over too many coin objects. Merge coins in your wallet first.");
  const tx = new Transaction();
  tx.setSender(sender);
  const market = tx.sharedObjectRef({ ...p.market, mutable: SHARED_MUTABILITY.market });
  const [primary, ...rest] = picked.map((c) => tx.objectRef({ objectId: c.objectId, version: c.version, digest: c.digest }));
  if (rest.length) tx.mergeCoins(primary, rest);
  const tokens = total === p.amount ? primary : tx.splitCoins(primary, [tx.pure.u64(p.amount)])[0];
  sellCall(cfg, tx, p, sender, market, tokens);
  return tx;
}

/** Sell, then send the SUI proceeds to the seller. */
function sellCall(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, tx: Transaction, p: SuiSellParams, sender: string, market: Arg, tokens: Arg) {
  const appFeeBps = p.appFeeBps ?? 0;
  assertAppFeeBps(appFeeBps);
  if (appFeeBps > 0 && !cfg.appFeeEntry) throw new Error("This Sui launchpad cannot take the app fee inside the trade.");
  const [proceeds] = appFeeBps > 0
    ? SUI_CALLS.sellWithAppFee(tx, tradePackage(cfg), typeTag(p.coinType), market, tokens, p.minSuiOut, appFeeBps)
    : SUI_CALLS.sell(tx, tradePackage(cfg), typeTag(p.coinType), market, tokens, p.minSuiOut);
  tx.transferObjects([proceeds], tx.pure.address(sender));
}

/** A sell whose tokens are drawn by the SDK at build time (`coinWithBalance`: coin objects first,
 *  then the address balance), for a seller whose coin objects alone do not hold the amount. The
 *  transaction then needs a client to build (`prepareSuiTx` does that). */
export function buildSellTxFromBalance(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, p: SuiSellParams): Transaction {
  assertAmounts([[p.amount, "The amount"], [p.minSuiOut, "The minimum SUI out"]]);
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const tx = new Transaction();
  tx.setSender(sender);
  const market = tx.sharedObjectRef({ ...p.market, mutable: SHARED_MUTABILITY.market });
  const tokens = tx.add(coinWithBalance({ type: typeTag(p.coinType), balance: p.amount }));
  sellCall(cfg, tx, p, sender, market, tokens);
  return tx;
}

/** The sell over the seller's coins, read (paginated) now: from coin objects when they hold the
 *  amount, else from coins plus the address balance (`buildSellTxFromBalance`). */
export async function buildSellTx(cfg: SuiLaunchpadConfig, p: SuiSellParams, fetchImpl?: typeof fetch): Promise<Transaction> {
  const coins = await listCoinObjects(cfg, p.sender, p.coinType, fetchImpl, { enough: p.amount });
  if (coinTotal(coins) >= p.amount) return buildSellTxFromCoins(cfg, p, coins);
  if (coinTotal(coins) + await suiAddressBalance(cfg, p.sender, p.coinType, fetchImpl) < p.amount) throw new Error("You hold less of this token than that amount.");
  return buildSellTxFromBalance(cfg, p);
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Transactions: gas, simulation, the wallet hand-off and execution
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The SDK's own budget rule (computation + 1000 x price + storage - rebate, floored at
 *  computation + overhead), applied to a simulated run. */
export function suiGasBudget(gasUsed: { computationCost: string; storageCost: string; storageRebate: string }, price: bigint): bigint {
  const base = exactU64(gasUsed.computationCost, "gas") + 1000n * price;
  const budget = base + exactU64(gasUsed.storageCost, "gas") - exactU64(gasUsed.storageRebate, "gas");
  return budget > base ? budget : base;
}

export interface SuiPreparedTx {
  bytes: Uint8Array; // the exact TransactionData the wallet signs
  json: string; // the same transaction, serialized for the wallet standard
  budget: bigint;
  price: bigint;
  gasCoins: number;
}

/** Pays gas with the sender's SUI coin objects (never an address balance, so the bytes carry no
 *  epoch-bound expiration), simulates the transaction at the current state, sets the budget from
 *  that run, and builds the exact bytes. `spend` is the SUI the PTB itself splits from gas.
 *  When the coin objects cannot cover it (a wallet holding its SUI as an address balance) or the
 *  PTB draws tokens with `coinWithBalance`, the SDK resolves gas instead (`prepareWithAddressBalance`). */
export async function prepareSuiTx(cfg: SuiLaunchpadConfig, tx: Transaction, opts: { sender: string; spend: bigint; fetchImpl?: typeof fetch; legs?: number }): Promise<SuiPreparedTx> {
  const sender = suiId(opts.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const client = suiClient(cfg, opts.fetchImpl);
  // A multi-wallet bundle needs more gas than one trade: the probe grows with its legs.
  const maxProbe = MAX_PROBE_BUDGET + suiBundleGas(opts.legs ?? 0);
  const [coins, gasPrice] = await Promise.all([
    listCoinObjects(cfg, sender, SUI_COIN_TYPE, opts.fetchImpl, { enough: opts.spend + maxProbe }),
    suiGraphql<{ epoch: { referenceGasPrice: string | number } | null }>(cfg, "query{epoch{referenceGasPrice}}", {}, opts.fetchImpl),
  ]);
  const price = exactU64(gasPrice.epoch?.referenceGasPrice, "gas price");
  const gas = [...coins].sort((a, b) => (b.balance > a.balance ? 1 : b.balance < a.balance ? -1 : 0)).slice(0, MAX_GAS_COINS);
  const total = coinTotal(gas);
  const intents = tx.getData().commands.some((c) => c.$kind === "$Intent");
  if (intents || gas.length === 0 || total < opts.spend + MIN_GAS) {
    return prepareWithAddressBalance(cfg, tx, { sender, spend: opts.spend, price, coins: coinTotal(coins), maxProbe, fetchImpl: opts.fetchImpl });
  }
  const probe = total - opts.spend < maxProbe ? total - opts.spend : maxProbe;
  tx.setSender(sender);
  tx.setGasOwner(sender);
  tx.setGasPrice(price);
  tx.setGasPayment(gas.map(({ objectId, version, digest }) => ({ objectId, version, digest })));
  tx.setGasBudget(probe);
  const probeBytes = await tx.build();
  const sim = await client.core.simulateTransaction({ transaction: probeBytes, include: { effects: true } });
  if (sim.$kind !== "Transaction" || sim.Transaction.effects?.status.success !== true) {
    const failed = sim.FailedTransaction ?? sim.Transaction;
    throw new Error(explainSuiError(failed?.effects?.status?.error ?? failed?.status?.error ?? "The transaction would fail."));
  }
  const wanted = suiGasBudget(sim.Transaction.effects.gasUsed, price);
  const budget = wanted < probe ? wanted : probe;
  tx.setGasBudget(budget);
  const bytes = await tx.build();
  return { bytes, json: await Transaction.from(bytes).toJSON(), budget, price, gasCoins: gas.length };
}

/** The address-balance path: the SDK picks gas (the address balance as a reservation, plus any coin
 *  objects), resolves `coinWithBalance` draws and sets the budget from its own simulation (the same
 *  rule as `suiGasBudget`); the exact bytes are then simulated once more before any wallet sees them.
 *  Such bytes carry a ValidDuring expiration (this epoch and the next, about a day on mainnet): the
 *  protocol requires it for address-balance gas, and the panels build right before signing. */
async function prepareWithAddressBalance(cfg: SuiLaunchpadConfig, tx: Transaction, o: { sender: string; spend: bigint; price: bigint; coins: bigint; maxProbe: bigint; fetchImpl?: typeof fetch }): Promise<SuiPreparedTx> {
  const held = o.coins + (await suiAddressBalance(cfg, o.sender, SUI_COIN_TYPE, o.fetchImpl));
  if (held < o.spend + MIN_GAS) throw new Error("Not enough SUI for that amount plus network gas.");
  const client = suiClient(cfg, o.fetchImpl);
  tx.setSender(o.sender);
  tx.setGasOwner(o.sender);
  tx.setGasPrice(o.price);
  let bytes: Uint8Array;
  try {
    bytes = await tx.build({ client });
  } catch (e) {
    throw new Error(explainSuiError((e as { executionError?: unknown })?.executionError ?? e));
  }
  const data = Transaction.from(bytes).getData();
  const budget = BigInt(data.gasData.budget ?? 0);
  if (budget > o.maxProbe || budget > held - o.spend) throw new Error("Not enough SUI for that amount plus network gas.");
  const sim = await client.core.simulateTransaction({ transaction: bytes, include: { effects: true } });
  if (sim.$kind !== "Transaction" || sim.Transaction.effects?.status.success !== true) {
    const failed = sim.FailedTransaction ?? sim.Transaction;
    throw new Error(explainSuiError(failed?.effects?.status?.error ?? failed?.status?.error ?? "The transaction would fail."));
  }
  return { bytes, json: await Transaction.from(bytes).toJSON(), budget, price: o.price, gasCoins: data.gasData.payment?.length ?? 0 };
}

const jsonSafe = (value: unknown) => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

/** A wallet may re-select gas, but it may not change WHAT is executed or WHO sends it. */
export function assertSignedMatches(built: Uint8Array, signedBase64: string, sender: string) {
  let signed;
  try {
    signed = Transaction.from(signedBase64).getData();
  } catch {
    throw new Error("The wallet returned an unreadable transaction. Nothing was sent.");
  }
  const ours = Transaction.from(built).getData();
  if (!signed.sender || !sameId(signed.sender, sender)) throw new Error("The wallet signed for a different account. Nothing was sent.");
  if (jsonSafe(signed.inputs) !== jsonSafe(ours.inputs) || jsonSafe(signed.commands) !== jsonSafe(ours.commands)) {
    throw new Error("The wallet changed the transaction. Nothing was sent.");
  }
  if (signed.gasData.owner && !sameId(signed.gasData.owner, sender)) throw new Error("The wallet changed who pays gas. Nothing was sent.");
}

export interface SuiExecuted {
  digest: string;
  /** The epoch it executed in (a published token's PendingLaunch `minted_epoch`), when reported. */
  epoch: string | null;
  /** Event types the transaction emitted (the first 50), e.g. to tell whether a buy graduated. */
  eventTypes: string[];
  effects: {
    changedObjects: { objectId: string; outputState: string; outputVersion: string | null; outputDigest: string | null; outputOwner: unknown; idOperation: string }[];
    gasObject: { objectId: string; outputVersion: string | null } | null;
  };
  objectTypes: Record<string, string>;
}

/** Only an executed transaction whose effects say success counts. An on-chain abort (the chain
 *  still records it and charges gas) throws, so no caller can report it as done. */
export function assertExecuted(result: { $kind: string; Transaction?: unknown; FailedTransaction?: unknown }): SuiExecuted {
  type T = { digest?: string; epoch?: string | null; status?: { success?: boolean; error?: unknown }; effects?: { status?: { success?: boolean; error?: unknown } } & SuiExecuted["effects"]; objectTypes?: Record<string, string>; events?: { eventType?: string }[] };
  const t = (result.$kind === "Transaction" ? result.Transaction : result.FailedTransaction) as T | undefined;
  if (result.$kind !== "Transaction" || t?.status?.success !== true || t.effects?.status?.success !== true) {
    throw new Error(explainSuiError(t?.effects?.status?.error ?? t?.status?.error ?? "The transaction failed on chain."));
  }
  if (!t.digest || !t.effects) throw new Error("The node returned no effects for the transaction.");
  return { digest: t.digest, epoch: t.epoch ?? null, eventTypes: (t.events ?? []).map((e) => String(e.eventType ?? "")), effects: t.effects, objectTypes: t.objectTypes ?? {} };
}

/** A signed transaction whose outcome is unknown: it was sent, but neither the node's answer nor a
 *  lookup by its digest confirmed it. It may still execute, so it must never be re-signed blindly. */
export class SuiUnconfirmedError extends Error {
  readonly digest: string;
  constructor(reason: string, digest: string) {
    super(`${reason} The network did not confirm transaction ${digest}; check your wallet's activity before trying again.`);
    this.name = "SuiUnconfirmedError";
    this.digest = digest;
  }
}

/** Executes wallet-signed bytes through the configured endpoint and waits until reads see them.
 *  If the node's answer is lost (a timeout, a dropped connection), the transaction may still have
 *  executed: it is looked up by its digest before anything is reported, so a retry can never double
 *  a trade that already went through. `onExecuted` runs as soon as successful effects are in hand,
 *  before the wait for the index (the creator panel saves its resume point there); it must not throw. */
export async function executeSuiTx(cfg: SuiLaunchpadConfig, signedBase64: string, signature: string, fetchImpl?: typeof fetch, lookupMs = 20_000, onExecuted?: (done: SuiExecuted) => void): Promise<SuiExecuted> {
  const client = suiClient(cfg, fetchImpl);
  const bytes = fromBase64(signedBase64);
  const digest = await Transaction.from(bytes).getDigest();
  let result;
  try {
    result = await client.core.executeTransaction({ transaction: bytes, signatures: [signature], include: { effects: true, objectTypes: true, events: true } });
  } catch (sendError) {
    try {
      result = await client.core.waitForTransaction({ digest, timeout: lookupMs, include: { effects: true, objectTypes: true, events: true } });
    } catch {
      throw new SuiUnconfirmedError(explainSuiError(sendError), digest);
    }
  }
  const done = assertExecuted(result);
  onExecuted?.(done);
  try {
    await client.core.waitForTransaction({ digest: done.digest, timeout: 20_000 });
  } catch {
    /* executed and final; the index may simply lag behind for a few seconds */
  }
  return done;
}

/** Waits until the coin listing shows the gas coin a transaction left behind, so the next
 *  transaction is not built from stale coin versions. */
export async function waitForGasCoin(cfg: SuiLaunchpadConfig, owner: string, executed: SuiExecuted, fetchImpl?: typeof fetch, timeoutMs = 20_000): Promise<void> {
  const gas = executed.effects.gasObject;
  if (!gas?.outputVersion) return;
  const want = BigInt(gas.outputVersion);
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const coins = await listCoinObjects(cfg, owner, SUI_COIN_TYPE, fetchImpl).catch(() => null);
    if (coins) {
      // Gone from the listing (merged away) or already at the new version: the index has caught up.
      const hit = coins.find((c) => sameId(c.objectId, gas.objectId));
      if (!hit || BigInt(hit.version) >= want) return;
    }
    await new Promise((r) => setTimeout(r, 1000)); // a failed or stale listing: look again until the deadline
  }
}

const LAUNCHPAD_ABORTS: Record<number, string> = {
  1: "Only the launchpad admin can do that.",
  2: "New launches were paused before this token was minted, so its market cannot open yet. Trading is not affected.",
  3: "The launch fee is higher than the fee you were shown (or your SUI cannot cover it). Nothing was charged; review and try again.",
  4: "This token was minted with a supply the launchpad does not accept.",
  5: "The launchpad rejected that configuration.",
  6: "The symbol must be 1-10 letters or digits (A-Z, a-z, 0-9).",
  7: "Enter an amount above zero.",
  8: "That amount is too small to receive anything.",
  9: "The price moved past your slippage limit, so nothing was traded. Try again or raise the tolerance.",
  10: "The market cannot pay out that much SUI.",
  12: "This market or launchpad runs an older package version and must be migrated before it can trade.",
  13: "The market's accounting check failed, so the chain refused the trade. Nothing moved.",
  14: "This buy would spend more SUI than the quote allowed (someone traded first). Nothing was traded; get a fresh quote.",
  15: "The name must be 1-32 printable ASCII characters, with no leading, trailing or double spaces.",
  16: "The description must be printable ASCII (or line breaks), at most 1000 characters.",
  18: "This market has launch rules; it trades through the latest launchpad package. Reload the page.",
  19: "Those launch rules are outside the allowed limits.",
  20: "Only allowlisted wallets can buy this token right now. The allowlist window ends soon after launch.",
  21: "That buy is over this launch's max-buy limit for one transaction. Buy less, or wait until the window ends.",
  22: "The starting virtual liquidity is below the 950 SUI minimum.",
  23: "That community snapshot is invalid: the root must be 32 bytes, the total weight above zero and the snapshot reference at most 256 bytes (or the receiver was the zero address).",
  24: "That claim's proof does not match this epoch's snapshot, so nothing was paid. Reload the proof and try again.",
  25: "This market has no community epoch with that number.",
  28: "The platform share of creator fees can be at most 50%.",
  29: "The app fee can be at most 1%, so the chain refused the trade. Nothing moved.",
  30: "That market belongs to another launchpad.",
  17:"The image link must be an https://, ipfs:// or ar:// URL of at most 512 characters, without spaces, @, quotes or <>^`{|}.",
};
const MATH_ABORTS: Record<number, string> = {
  100: "The market math divided by zero; nothing moved.",
  101: "That amount is outside what the market can process.",
  102: "The fee rate is invalid.",
  103: "The market has an empty reserve.",
  104: "That trade would empty the market.",
};

/** A Move abort, a gas failure, a congestion cancellation or a wallet refusal, as the page should say it. */
export function explainSuiError(error: unknown): string {
  if (error instanceof SuiMoveAbort) return (error.module === "math" ? MATH_ABORTS : LAUNCHPAD_ABORTS)[error.code] ?? error.message;
  // Written for the page already, and must stay whole (a digest, the list of what changed).
  if (error instanceof SuiUnconfirmedError || error instanceof SuiTermsChangedError) return error.message;
  const many = (error as { errors?: unknown[] } | null)?.errors;
  if (Array.isArray(many) && many.length && !(error as { message?: string }).message) return explainSuiError(many[0]);
  const e = error as { $kind?: unknown; message?: unknown; MoveAbort?: { abortCode?: unknown; location?: { module?: unknown } } } | null;
  const text = typeof error === "string" ? error : String(e?.message ?? error ?? "");
  const kind = typeof e?.$kind === "string" ? e.$kind : "";
  const code = e?.MoveAbort?.abortCode !== undefined ? Number(e.MoveAbort.abortCode) : Number(/abort code:?\s*(\d+)/i.exec(text)?.[1] ?? NaN);
  const where = String(e?.MoveAbort?.location?.module ?? /::(launchpad|math)::/.exec(text)?.[1] ?? "");
  if (Number.isInteger(code)) {
    if (where === "math" && MATH_ABORTS[code]) return MATH_ABORTS[code];
    if (where === "launchpad" && LAUNCHPAD_ABORTS[code]) return LAUNCHPAD_ABORTS[code];
  }
  // The network, not the wallet, cancelled it: congestion on a shared object, or a certificate the
  // validators refused. It was sequenced (it has a digest) but nothing traded.
  if (/congest|CancelledDueTo|cancelled due to|CertificateDenied|deferred/i.test(`${kind} ${text}`)) return "The network was congested and cancelled this transaction; nothing was traded. Try again in a moment.";
  if (/InsufficientGas|InsufficientCoinBalance|insufficient.*(gas|balance|funds)|GasBalanceTooLow|not enough sui/i.test(`${kind} ${text}`)) return "Not enough SUI for that amount plus network gas.";
  // Only an error that did not come from an executed transaction can be the user's refusal.
  if (!kind && /reject|denied|declined|user cancel|cancell?ed by (the )?user|cancell?ed the request/i.test(text)) return "You cancelled the request in your wallet. Nothing was sent.";
  return text.slice(0, 180) || "The Sui transaction failed.";
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Balances
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Spendable balances: what the coin objects the address owns outright hold plus its address
 *  balance (both are spendable by the PTBs here; party-owned coins are not). */
export async function suiBalances(cfg: SuiLaunchpadConfig, owner: string, coinType: string, fetchImpl?: typeof fetch): Promise<{ sui: bigint; token: bigint }> {
  const [sui, token, suiAb, tokenAb] = await Promise.all([
    listCoinObjects(cfg, owner, SUI_COIN_TYPE, fetchImpl),
    listCoinObjects(cfg, owner, coinType, fetchImpl),
    suiAddressBalance(cfg, owner, SUI_COIN_TYPE, fetchImpl),
    suiAddressBalance(cfg, owner, coinType, fetchImpl),
  ]);
  return { sui: coinTotal(sui) + suiAb, token: coinTotal(token) + tokenAb };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The creator flow, transaction 1: publish the patched coin template
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The compiled `pad_coin_template::template` module (contracts/sui/tools/template-bytecode.json),
 *  built against the deployed launchpad (release 2). A test pins it to that file and to the module
 *  the e2e run published on testnet. */
export const SUI_COIN_TEMPLATE = {
  moduleBase64:
    "oRzrCwcAAAUKAQAKAgoMAxYgBDYEBTo4B3KJAQj7AYABBvsCfgr5AwUM/gNIAAwDCAEOAgMCDQABAgADAAcABAICAAAFAAEAAQoKAQECAgcHCAEAAwYEAwADCQMEAAMLBQMAAgYBCQIIAAcIAgAGCgIKAgoCCAEKAgoCAQoCAQgBAQcIAQECAQYKCQABAQEIAAYJAAoCCgIKAgoCBwgCA0JDUwhURU1QTEFURQlUeENvbnRleHQDYmNzC2R1bW15X2ZpZWxkBGluaXQUaW50b19yZW1haW5kZXJfYnl0ZXMIaXNfZW1wdHkJbGF1bmNocGFkA25ldwluZXdfdG9rZW4LcGVlbF92ZWNfdTgIdGVtcGxhdGUKdHhfY29udGV4dAZ2ZWN0b3IAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAALSSy5e6Jz6Rz9Wq9dp1cFuKuZSEffZCO8toI9Ue94WhwoCcXAEVE1QTBRBUkNQYWQgVGVtcGxhdGUgQ29pbixBUkNQYWQgdGVtcGxhdGUgY29pbiBkZXNjcmlwdGlvbiBwbGFjZWhvbGRlcihodHRwczovL2FyY3BhZC5pbnZhbGlkL3RlbXBsYXRlLWljb24ucG5nAwgAAAAAAAAAAAACAQQBAAAAAAIiBwARBAwFDQURBQwHDQURBQwGDQURBQwDDQURBQwECwURAwwCDgI4AAQWBRoLAQEHAScLAAsHCwYLAwsECwE4AQIAAA==",
  dependencies: [
    "0x0000000000000000000000000000000000000000000000000000000000000001",
    "0x0000000000000000000000000000000000000000000000000000000000000002",
    "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687",
  ],
  launchpadPackage: "0xd24b2e5ee89cfa473f56abd769d5c16e2ae65211f7d908ef2da08f547bde1687",
} as const;

export const TEMPLATE_MODULE = "template";
export const TEMPLATE_OTW = "TEMPLATE";

/** Limits `launchpad::new_token` enforces on chain (bytes; every field is ASCII). */
export const SUI_METADATA_LIMITS = { symbol: 10, name: 32, description: 1_000, iconUrl: 512 } as const;

/** The four fields the template's METADATA constant carries. The supply is not one of them:
 *  `new_token` always mints the package constant (`SUI_TOTAL_SUPPLY`). */
export interface TokenMetadata {
  symbol: string;
  name: string;
  description: string;
  iconUrl: string;
}

/** The template's own METADATA constant (tools/template.ts TEMPLATE_DEFAULTS). */
export const TEMPLATE_DEFAULTS: TokenMetadata = {
  symbol: "TMPL",
  name: "Pad Template Coin",
  description: "Pad template coin description placeholder",
  iconUrl: "https://pad.invalid/template-icon.png",
};

/** The subset of @mysten/move-bytecode-template this file uses (injected: see the header). */
export interface BytecodeTemplate {
  deserialize(binary: Uint8Array): { identifiers: string[]; address_identifiers?: string[] };
  /** The module JSON (as `deserialize` returns it) back to bytecode: used only to relink. */
  serialize?(json: unknown): Uint8Array;
  update_identifiers(binary: Uint8Array, map: Record<string, string>): Uint8Array;
  update_constants(binary: Uint8Array, newValue: Uint8Array, expectedValue: Uint8Array, expectedType: string): Uint8Array;
  get_constants(binary: Uint8Array): { type_: string; value_bcs: number[] }[];
}

// Move keywords (legal in bytecode but confusing in explorers and source tooling) and `init`.
const RESERVED = new Set([
  "abort", "acquires", "as", "break", "const", "continue", "copy", "else", "entry", "enum", "false",
  "for", "friend", "fun", "has", "if", "invariant", "let", "loop", "macro", "match", "module", "move",
  "mut", "native", "phantom", "public", "return", "script", "spec", "struct", "true", "type", "use",
  "while", "init",
]);
const FORBIDDEN_URL_BYTES = new Set(Array.from("@\\\"'<>^`{|}", (c) => c.charCodeAt(0)));

/** Symbol: 1-10 ASCII letters or digits (`valid_symbol`). */
export const validSymbol = (s: string) => /^[A-Za-z0-9]{1,10}$/.test(s);
/** Name: 1-32 printable ASCII (0x20-0x7E) bytes, no leading, trailing or double space (`valid_name`). */
export function validName(s: string): boolean {
  if (!/^[\x20-\x7e]{1,32}$/.test(s)) return false;
  return !s.startsWith(" ") && !s.endsWith(" ") && !s.includes("  ");
}
/** Description: at most 1000 bytes of printable ASCII (0x20-0x7E) or newline (`valid_description`). */
export const validDescription = (s: string) => /^[\x20-\x7e\n]{0,1000}$/.test(s);
/** Icon URL: 1-512 bytes, `https://`, `ipfs://` or `ar://` followed by at least one byte; every byte
 *  0x21-0x7E except @ \ " ' < > ^ ` { | } (`valid_icon_url`: javascript:, data:, http: are rejected). */
export function validIconUrl(s: string): boolean {
  if (s.length < 1 || s.length > SUI_METADATA_LIMITS.iconUrl) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x21 || c > 0x7e || FORBIDDEN_URL_BYTES.has(c)) return false;
  }
  return ["https://", "ipfs://", "ar://"].some((p) => s.startsWith(p) && s.length > p.length);
}

/** Mirrors `launchpad::new_token`'s checks; null when the metadata would publish. */
export function suiMetadataProblem(meta: TokenMetadata): string | null {
  if (!validSymbol(meta.symbol)) return LAUNCHPAD_ABORTS[6];
  if (!validName(meta.name)) return LAUNCHPAD_ABORTS[15];
  if (!validDescription(meta.description)) return LAUNCHPAD_ABORTS[16];
  if (!validIconUrl(meta.iconUrl)) return LAUNCHPAD_ABORTS[17];
  return null;
}

/** Throwing form of `suiMetadataProblem` (tools/template.ts validateMetadata). */
export function validateTokenMetadata(meta: TokenMetadata): void {
  const problem = suiMetadataProblem(meta);
  if (problem) throw new Error(problem);
}

/** Module name and one-time-witness name for a symbol (tools/template.ts deriveIdentifiers). */
export function deriveIdentifiers(symbol: string, taken: Iterable<string> = []): { moduleName: string; otwName: string } {
  const used = new Set(taken);
  let base = symbol.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-z]/.test(base)) base = base ? `coin_${base}` : "coin";
  base = base.slice(0, 32).replace(/_+$/g, "");
  let moduleName = base;
  const clash = (m: string) => RESERVED.has(m) || used.has(m) || used.has(m.toUpperCase());
  for (let i = 0; clash(moduleName); i++) moduleName = i === 0 ? `${base}_coin` : `${base}_coin${i + 1}`;
  return { moduleName, otwName: moduleName.toUpperCase() };
}

/** BCS of the template's METADATA constant: (symbol, name, description, icon_url). */
export function encodeMetadata(meta: TokenMetadata): Uint8Array {
  const bytes = (s: string) => Array.from(new TextEncoder().encode(s));
  return bcs
    .struct("Metadata", {
      symbol: bcs.vector(bcs.u8()),
      name: bcs.vector(bcs.u8()),
      description: bcs.vector(bcs.u8()),
      icon_url: bcs.vector(bcs.u8()),
    })
    .serialize({ symbol: bytes(meta.symbol), name: bytes(meta.name), description: bytes(meta.description), icon_url: bytes(meta.iconUrl) })
    .toBytes();
}

const asConstant = (bytes: Uint8Array) => bcs.vector(bcs.u8()).serialize(Array.from(bytes)).toBytes();
const equalBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

export interface PatchedToken { bytes: Uint8Array; moduleName: string; otwName: string; metadata: TokenMetadata }

export const templateModuleBytes = () => fromBase64(SUI_COIN_TEMPLATE.moduleBase64);

/** Patches the template module for `meta` exactly as tools/template.ts patchTemplate does: rename
 *  the module and the witness, replace the single metadata constant, then verify the output. */
export function patchTemplate(template: BytecodeTemplate, templateBytes: Uint8Array, meta: TokenMetadata): PatchedToken {
  validateTokenMetadata(meta);
  const original = template.deserialize(templateBytes);
  const identifiers: string[] = original.identifiers;
  if (!identifiers.includes(TEMPLATE_MODULE) || !identifiers.includes(TEMPLATE_OTW)) throw new Error("input is not the UniPad template module");
  const taken = identifiers.filter((id) => id !== TEMPLATE_MODULE && id !== TEMPLATE_OTW);
  const { moduleName, otwName } = deriveIdentifiers(meta.symbol, taken);

  // A symbol such as TEMPLATE maps onto the template's own names: the rename is then the identity.
  let bytes = template.update_identifiers(templateBytes, { [TEMPLATE_OTW]: otwName, [TEMPLATE_MODULE]: moduleName });
  const oldBlob = asConstant(encodeMetadata(TEMPLATE_DEFAULTS));
  const newBlob = asConstant(encodeMetadata(meta));
  bytes = template.update_constants(bytes, newBlob, oldBlob, "Vector(U8)");

  // Verify the result instead of trusting the patcher.
  const ids: string[] = template.deserialize(bytes).identifiers;
  if (!ids.includes(moduleName) || !ids.includes(otwName)) throw new Error("identifier patch did not apply");
  if ((moduleName !== TEMPLATE_MODULE && ids.includes(TEMPLATE_MODULE)) || (otwName !== TEMPLATE_OTW && ids.includes(TEMPLATE_OTW)))
    throw new Error("template identifiers survived the patch");
  if (new Set(ids).size !== ids.length) throw new Error("identifier pool has duplicates");
  const blobs = template.get_constants(bytes).filter((c) => c.type_ === "Vector(U8)");
  if (blobs.length !== 1 || !equalBytes(Uint8Array.from(blobs[0].value_bcs), newBlob)) throw new Error("metadata constant patch did not apply");
  return { bytes, moduleName, otwName, metadata: meta };
}

const hex64 = (a: string) => normalizeSuiAddress(a).slice(2);

/** The template module relinked from one launchpad package to another: the launchpad package's
 *  address in the module's address pool (`address_identifiers`, the address its `launchpad::
 *  new_token` call resolves through) is replaced, nothing else. The compiled template links the
 *  TESTNET package; a mainnet (or localnet) launchpad is the same source at another address.
 *  Self-checked: the result deserializes, its identifiers and constants (the METADATA blob) are
 *  byte-for-byte the input's, the old address is gone, the new one appears exactly once, and the
 *  pool keeps its size and order. Pure; `template` is @mysten/move-bytecode-template. */
export function relinkSuiTemplate(template: BytecodeTemplate, bytes: Uint8Array, fromPackage: string, toPackage: string): Uint8Array {
  if (!template.serialize) throw new Error("The bytecode patcher cannot serialize modules.");
  const from = suiId(fromPackage);
  const to = suiId(toPackage);
  if (!from || !to) throw new Error("Relinking needs two Sui package ids.");
  if (/^0x0+$/.test(to) || BigInt(to) < 0x10n) throw new Error("Refusing to relink the template to a system address.");
  if (from === to) return bytes;
  const before = template.deserialize(bytes) as { identifiers: string[]; address_identifiers?: string[] } & Record<string, unknown>;
  const pool = (before.address_identifiers ?? []).map((a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0"));
  const at = pool.indexOf(hex64(from));
  if (at < 0 || pool.indexOf(hex64(from), at + 1) >= 0) throw new Error("The template does not link the expected launchpad package exactly once.");
  if (pool.includes(hex64(to))) throw new Error("The template's address pool already holds the new package.");
  // The pool's own spelling (bare 64 hex, no 0x) is kept for every untouched entry.
  const relinked = { ...before, address_identifiers: (before.address_identifiers ?? []).map((a, i) => (i === at ? hex64(to) : a)) };
  const out = template.serialize(relinked);
  const after = template.deserialize(out) as { identifiers: string[]; address_identifiers?: string[] };
  const afterPool = (after.address_identifiers ?? []).map((a) => a.toLowerCase().replace(/^0x/, "").padStart(64, "0"));
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (!same(after.identifiers, before.identifiers)) throw new Error("Relinking changed the template's identifiers.");
  if (afterPool.length !== pool.length || afterPool.includes(hex64(from)) || afterPool.filter((a) => a === hex64(to)).length !== 1) throw new Error("Relinking did not move the launchpad address.");
  if (!afterPool.every((a, i) => (i === at ? a === hex64(to) : a === pool[i]))) throw new Error("Relinking touched another address.");
  if (!same(template.get_constants(out), template.get_constants(bytes))) throw new Error("Relinking changed the template's constants.");
  return out;
}

/** The template module for `cfg`'s launchpad package: the pinned bytes as-is for the package they
 *  were compiled against (testnet), relinked for any other (mainnet, localnet). */
export function suiTemplateBytesFor(cfg: Pick<SuiLaunchpadConfig, "packageId">, template: BytecodeTemplate): Uint8Array {
  const pkg = normalizeSuiAddress(cfg.packageId);
  return pkg === SUI_COIN_TEMPLATE.launchpadPackage ? templateModuleBytes() : relinkSuiTemplate(template, templateModuleBytes(), SUI_COIN_TEMPLATE.launchpadPackage, pkg);
}

/** The publish dependencies for `cfg`'s package: 0x1, 0x2 and the launchpad package it links. */
export function suiTemplateDependencies(cfg: Pick<SuiLaunchpadConfig, "packageId">): string[] {
  const pkg = normalizeSuiAddress(cfg.packageId);
  return pkg === SUI_COIN_TEMPLATE.launchpadPackage ? [...SUI_COIN_TEMPLATE.dependencies] : [normalizeSuiAddress("0x1"), normalizeSuiAddress("0x2"), pkg];
}

/** Tx 1: Publish(patched module) then `0x2::package::make_immutable`, so the coin package can never
 *  change. The caller must have checked (preflight) that launches are not paused and that the
 *  package's `total_supply()` is the supply the page shows (`suiLaunchConstants`). The pinned
 *  template is used as-is for the testnet package it was built against and relinked to
 *  `cfg.packageId` for any other (dependencies [0x1, 0x2, cfg.packageId]). */
export function publishTokenTx(cfg: Pick<SuiLaunchpadConfig, "packageId">, template: BytecodeTemplate, meta: TokenMetadata, sender: string): { tx: Transaction; token: PatchedToken } {
  const who = suiId(sender);
  if (!who) throw new Error("The sender is not a Sui address.");
  const token = patchTemplate(template, suiTemplateBytesFor(cfg, template), meta);
  const tx = new Transaction();
  tx.setSender(who);
  const [upgradeCap] = tx.publish({ modules: [toBase64(token.bytes)], dependencies: suiTemplateDependencies(cfg) });
  SUI_CALLS.makeImmutable(tx, upgradeCap);
  return { tx, token };
}

/** The package constants, read from the chain (simulated view calls). */
export async function suiLaunchConstants(cfg: SuiLaunchpadConfig, fetchImpl?: typeof fetch): Promise<{ decimals: number; totalSupply: bigint; maxCreateFee: bigint }> {
  const tx = new Transaction();
  tx.setSender(QUOTE_SENDER);
  SUI_CALLS.constants(tx, cfg.packageId);
  const [[decimals], [totalSupply], [maxCreateFee]] = await inspect(cfg, tx, fetchImpl);
  if (!decimals || !totalSupply || !maxCreateFee) throw new Error("The launchpad constants are unreadable.");
  return { decimals: bcs.u8().parse(decimals), totalSupply: u64Of(totalSupply), maxCreateFee: u64Of(maxCreateFee) };
}

export interface SuiPublished {
  packageId: string;
  coinType: string;
  pending: OwnedRef; // PendingLaunch<T>, owned by the creator
  registryCurrency: OwnedRef; // Currency<T>, owned by 0xc until finalize_registration
}

const ownerAddress = (owner: unknown): string | null => {
  const o = owner as { $kind?: string; AddressOwner?: string } | null;
  return o?.$kind === "AddressOwner" && o.AddressOwner ? normalizeSuiAddress(o.AddressOwner) : null;
};
const typeOf = (types: Record<string, string>, id: string) => {
  for (const [k, v] of Object.entries(types)) if (sameId(k, id)) return v;
  return "";
};

/** The objects transaction 2 needs, from transaction 1's effects (never predicted). */
export function parsePublishEffects(cfg: Pick<SuiLaunchpadConfig, "packageId">, executed: SuiExecuted, sender: string, token: Pick<PatchedToken, "moduleName" | "otwName">): SuiPublished {
  const created = executed.effects.changedObjects.filter((c) => c.idOperation === "Created");
  const pkg = created.filter((c) => c.outputState === "PackageWrite");
  if (pkg.length !== 1) throw new Error("The publish effects hold no single new package.");
  const packageId = normalizeSuiAddress(pkg[0].objectId);
  const coinType = typeTag(`${packageId}::${token.moduleName}::${token.otwName}`);
  const pendingType = typeTag(`${cfg.packageId}::launchpad::PendingLaunch<${coinType}>`);
  const currencyType = typeTag(`0x2::coin_registry::Currency<${coinType}>`);
  const ref = (c: (typeof created)[number]): OwnedRef => {
    if (!c.outputVersion || !c.outputDigest) throw new Error("The publish effects lack an object version.");
    return { objectId: normalizeSuiAddress(c.objectId), version: c.outputVersion, digest: c.outputDigest };
  };
  const pending = created.find((c) => sameType(typeOf(executed.objectTypes, c.objectId), pendingType) && ownerAddress(c.outputOwner) === normalizeSuiAddress(sender));
  const currency = created.find((c) => sameType(typeOf(executed.objectTypes, c.objectId), currencyType) && ownerAddress(c.outputOwner) === SUI_COIN_REGISTRY);
  if (!pending || !currency) throw new Error("The publish effects lack the PendingLaunch or the new Currency.");
  return { packageId, coinType, pending: ref(pending), registryCurrency: ref(currency) };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The creator flow, transaction 2: register, create, opening buy, share
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** Release 3 custom launch, as the creator sets it: windows are durations from creation. */
export interface SuiCustomLaunch {
  /** Starting virtual SUI (MIST), >= SUI_CUSTOM_MIN_VIRTUAL_NATIVE. */
  virtualNative: bigint;
  antiSnipeBps: bigint;
  antiSnipeDurationMs: bigint;
  allowlist: string[];
  allowlistWindowMs: bigint;
  maxBuyBps: bigint;
  maxBuyWindowMs: bigint;
}
/** The same with absolute Clock times, as `create_custom` takes them. */
export interface SuiCustomLaunchAbs {
  virtualNative: bigint; antiSnipeBps: bigint; antiSnipeDurationMs: bigint; allowlist: string[];
  allowlistUntilMs: bigint; maxBuyBps: bigint; maxBuyUntilMs: bigint;
}

/** `create_custom`'s floor: 950 SUI of starting virtual liquidity (about $1,000 when set). */
export const SUI_CUSTOM_MIN_VIRTUAL_NATIVE = 950_000_000_000n;
/** Bounds `create_custom` enforces on the rules (launchpad::rule_limits). */
export const SUI_RULE_LIMITS = { maxAntiSnipeBps: 3_000n, maxAntiSnipeMs: 3_600_000n, maxWindowMs: 86_400_000n, maxAllowlist: 500, minMaxBuyBps: 10n } as const;

/** Why a custom launch would be refused on chain, or null. Mirrors launchpad::validate_rules and the floor. */
export function suiCustomLaunchProblem(c: SuiCustomLaunch): string | null {
  const L = SUI_RULE_LIMITS;
  if (c.virtualNative < SUI_CUSTOM_MIN_VIRTUAL_NATIVE) return "Starting virtual liquidity must be at least 950 SUI.";
  if (c.virtualNative > 576_460_752_303_423_487n) return "Starting virtual liquidity is too large.";
  if ((c.antiSnipeBps === 0n) !== (c.antiSnipeDurationMs === 0n)) return "Set both the anti-snipe premium and its duration, or neither.";
  if (c.antiSnipeBps > L.maxAntiSnipeBps) return "The anti-snipe premium is at most 30%.";
  if (c.antiSnipeDurationMs > L.maxAntiSnipeMs) return "The anti-snipe premium lasts at most one hour.";
  if ((c.allowlistWindowMs === 0n) !== (c.allowlist.length === 0)) return "An allowlist needs both addresses and a window.";
  if (c.allowlist.length > L.maxAllowlist) return "The allowlist holds at most 500 addresses.";
  if (c.allowlist.some((a) => !suiId(a))) return "Every allowlist entry must be a Sui address.";
  if (c.allowlistWindowMs > L.maxWindowMs) return "The allowlist window is at most one day.";
  if ((c.maxBuyBps === 0n) !== (c.maxBuyWindowMs === 0n)) return "Set both the max buy and its window, or neither.";
  if (c.maxBuyBps !== 0n && (c.maxBuyBps < L.minMaxBuyBps || c.maxBuyBps > 10_000n)) return "The max buy is between 0.1% and 100% of the supply.";
  if (c.maxBuyWindowMs > L.maxWindowMs) return "The max-buy window is at most one day.";
  return null;
}

/** Absolute times for `create_custom`, from `nowMs` (the build time; the chain's Clock is within seconds). */
export function suiCustomLaunchAbs(c: SuiCustomLaunch, nowMs: bigint): SuiCustomLaunchAbs {
  return {
    virtualNative: c.virtualNative, antiSnipeBps: c.antiSnipeBps, antiSnipeDurationMs: c.antiSnipeDurationMs,
    allowlist: c.allowlist.map((a) => suiId(a)!),
    allowlistUntilMs: c.allowlistWindowMs > 0n ? nowMs + c.allowlistWindowMs : 0n,
    maxBuyBps: c.maxBuyBps, maxBuyUntilMs: c.maxBuyWindowMs > 0n ? nowMs + c.maxBuyWindowMs : 0n,
  };
}

export interface SuiCreateParams {
  coinType: string;
  sender: string;
  launchpad: SharedRef;
  pending: OwnedRef;
  /** The coin registry (0xc) and the Currency<T> it still holds: only when the currency is not
   *  registered yet. `finalize_registration` is permissionless, so a call for a currency someone
   *  already registered would fail the whole PTB. */
  register: { registry: SharedRef; currency: OwnedRef } | null;
  /** The creation fee the creator was SHOWN; `create` aborts if the launchpad now charges more. */
  maxCreateFee: bigint;
  /** The opening buy's payment (0 for none) and its bounds, from the exact fresh-market quote. */
  initialBuy: bigint;
  minTokensOut: bigint;
  maxSuiIn: bigint;
  /** The already-shared Currency<T>, when the opening buy graduates the market and the currency was
   *  registered before this PTB (a currency registered IN this PTB cannot be used again in it). */
  burnRemainder?: SharedRef | null;
  /** Release 3: create through `create_custom` (own virtual SUI, rules) on `callPackageId`. */
  custom?: { callPackageId: string; launch: SuiCustomLaunchAbs } | null;
  /** Bundled launch buys, after the opening buy and before share_market: the creator pays each
   *  leg from gas and `recipient` receives its tokens (<= SUI_MAX_BUNDLE legs, exact bounds from
   *  `suiLaunchPlan`). */
  bundle?: SuiBundleLeg[] | null;
  /** Where the APP fee on the bundled legs goes (`suiBundleAppFee`, split from gas in this same
   *  PTB): the launchpad's on-chain treasury, read live. null = no app fee (an unreadable
   *  recipient is never guessed). The creator's opening buy is a curve trade and pays none.
   *  Older packages only: with `appFeeBps` > 0 the module takes the fee and this is ignored. */
  appFeeTo: string | null;
  /** `cfg.appFeeEntry` packages: the app fee rate the opening buy and every leg pass to the
   *  `*_with_app_fee` entries (inside each payment, `suiLaunchPlan(..., appFeeBps)`). */
  appFeeBps?: number;
}

/** One bundled launch buy as the PTB carries it. */
export interface SuiBundleLeg {
  recipient: string;
  /** MIST split from gas for this leg (fee included); any unspent part is merged back into gas. */
  payment: bigint;
  /** The leg's exact quote: nothing can trade between legs (the market is not shared yet). */
  minTokensOut: bigint;
  /** The leg's quoted spend (fee included). */
  maxSuiIn: bigint;
}

/** Measured multi-wallet capacity of one Sui PTB, in buy legs (scratchpad bundle200/sui proof,
 *  localnet protocol 133; testnet 139 / mainnet 138 carry the same limits). A leg costs 2 commands
 *  (buy + TransferObjects) plus one argument in the shared SplitCoins and MergeCoins; the binding
 *  limits are 1024 commands (hit at 508 legs in a creation PTB) and 512 arguments per command (the
 *  single SplitCoins / MergeCoins). 200 legs: 405 commands, 39 KB of the 128 KiB tx cap, ~0.1 SUI
 *  computation (bucket cap 5 SUI at 1000 MIST), 201 events of 1024; as built bytes the public GraphQL
 *  request is 57 KB of its 179,763 B cap. So a 200-wallet bundle is ONE transaction, atomic with the
 *  market's creation, and a post-launch bulk buy is likewise one transaction (dry-run on testnet). */
export const SUI_BUNDLE_CAPACITY = { atLaunch: 200, perChunk: 200 } as const;
/** At most this many bundled buys in one creation PTB (and in one bulk-buy PTB). */
export const SUI_MAX_BUNDLE = SUI_BUNDLE_CAPACITY.atLaunch;
/** Gas one bundled leg may add (MIST): measured at most ~1.2M computation + ~1.4M storage per leg
 *  (200 non-creator legs on a launch-rules market); about 2x that, for the probe budget and the
 *  creator's up-front affordability check. */
export const SUI_GAS_PER_LEG = 5_000_000n;
export const suiBundleGas = (legs: number) => SUI_GAS_PER_LEG * BigInt(Math.max(0, Math.floor(legs)));
/** Arguments per SplitCoins / MergeCoins command (protocol max_arguments 512, minus the coin). */
const MAX_COIN_ARGS = 500;

/** N buy legs with the fewest commands: ONE SplitCoins(gas, [p1..pN]) for every payment, then per
 *  leg buy (or buy_with_clock) + TransferObjects(tokens -> recipient), then ONE MergeCoins(gas,
 *  refunds). `market` is the unshared Market of a creation PTB or the shared market input. */
function addBuyLegs(tx: Transaction, pkg: string, coinType: string, market: Arg, legs: SuiBundleLeg[], recipients: string[], withClock: boolean, appFee: { cfg: Pick<SuiLaunchpadConfig, "callPackageId" | "appFeeEntry">; bps: number } = { cfg: {}, bps: 0 }) {
  if (!legs.length) return;
  if (legs.length > SUI_MAX_BUNDLE) throw new Error(`At most ${SUI_MAX_BUNDLE} bundled buys in one transaction.`);
  const refunds: TransactionObjectArgument[] = [];
  for (let s = 0; s < legs.length; s += MAX_COIN_ARGS) {
    const part = legs.slice(s, s + MAX_COIN_ARGS);
    const pays = tx.splitCoins(tx.gas, part.map((l) => tx.pure.u64(l.payment)));
    part.forEach((l, j) => {
      const [tokens, refund] = buyCall(appFee.cfg, tx, pkg, coinType, market, pays[j], l.minTokensOut, l.maxSuiIn, appFee.bps, withClock);
      tx.transferObjects([tokens], tx.pure.address(recipients[s + j]));
      refunds.push(refund);
    });
  }
  for (let s = 0; s < refunds.length; s += MAX_COIN_ARGS) tx.mergeCoins(tx.gas, refunds.slice(s, s + MAX_COIN_ARGS));
}

/** Legs checked as the chain will check them; returns each recipient in canonical form. */
function checkLegs(legs: SuiBundleLeg[]): string[] {
  if (legs.length > SUI_MAX_BUNDLE) throw new Error(`At most ${SUI_MAX_BUNDLE} bundled buys.`);
  return legs.map((l, i) => {
    assertAmounts([[l.payment, `Bundled buy ${i + 1}'s payment`], [l.minTokensOut, `Bundled buy ${i + 1}'s minimum`], [l.maxSuiIn, `Bundled buy ${i + 1}'s spend limit`]]);
    if (l.maxSuiIn > l.payment) throw new Error(`Bundled buy ${i + 1}'s spend limit cannot exceed its payment.`);
    const to = suiId(l.recipient);
    if (!to || /^0x0+$/.test(to)) throw new Error(`Bundled buy ${i + 1} needs a Sui recipient address.`);
    return to;
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The APP fee on a bundle (lib/appFee.ts). A single buy or sell on the pad is a trade on the pad's
// own contract, which already takes the protocol fee in-contract: it pays no app fee. A BUNDLE
// (the other wallets' legs at launch, a post-launch bulk buy) is the app's product and pays 0.3% ON
// TOP of the on-chain fee, atomically: one SplitCoins(gas, [fee]) + TransferObjects(-> treasury)
// in the same PTB, so the fee is paid exactly when every leg fills, never without them.
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** The app fee a bundle pays: APP_SWAP_FEE_BPS of the most its legs may spend (each leg's spend
 *  limit, on-chain fee included), rounded down; 0 when it rounds to 0 (dust: no transfer at all). */
export function suiBundleAppFee(legs: readonly Pick<SuiBundleLeg, "maxSuiIn">[]): bigint {
  return appFeeOf(legs.reduce((s, l) => s + l.maxSuiIn, 0n), APP_SWAP_FEE_BPS);
}

/** The largest total the bundled wallets may be given out of `available` MIST so that the legs
 *  plus the app fee on top still fit (`withAppFeeOnTop(result) <= available`). */
export function suiBundleBudget(available: bigint): bigint {
  return maxSpendUnder(available, APP_SWAP_FEE_BPS);
}

/** Appends the app-fee transfer for `legs` to `tx` (nothing when there is no recipient or the fee
 *  rounds to 0) and returns the fee. A recipient that is not a Sui address is refused outright. */
function addAppFee(tx: Transaction, legs: readonly SuiBundleLeg[], to: string | null | undefined): bigint {
  if (to === null || to === undefined || !legs.length) return 0n;
  const recipient = suiId(to);
  if (!recipient || /^0x0+$/.test(recipient)) throw new Error("The app fee recipient is not a Sui address.");
  const fee = suiBundleAppFee(legs);
  if (fee <= 0n) return 0n;
  const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(fee)]);
  tx.transferObjects([coin], tx.pure.address(recipient));
  return fee;
}

/** [finalize_registration] -> create(launchpad, pending, gas, max_create_fee) -> [opening buy] ->
 *  [SplitCoins(gas, every leg) -> per leg buy + transfer the tokens -> MergeCoins(gas, every refund)
 *  -> app fee: SplitCoins(gas, [fee]) + TransferObjects(-> treasury)] -> [burn_remainder] ->
 *  share_market (frontend.json recipe). */
export function buildCreateMarketTx(cfg: Pick<SuiLaunchpadConfig, "packageId" | "appFeeEntry">, p: SuiCreateParams): Transaction {
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  if (typeof p.maxCreateFee !== "bigint" || p.maxCreateFee < 0n || p.maxCreateFee > SUI_MAX_CREATE_FEE) throw new Error("The launch fee bound must be between 0 and 10 SUI.");
  if (typeof p.initialBuy !== "bigint" || p.initialBuy < 0n || p.initialBuy > U64_MAX) throw new Error("The opening buy must be a u64.");
  if (p.initialBuy > 0n) {
    assertAmounts([[p.minTokensOut, "The opening buy's minimum"], [p.maxSuiIn, "The opening buy's spend limit"]]);
    if (p.maxSuiIn > p.initialBuy) throw new Error("The spend limit cannot exceed the payment.");
  }
  const bundle = p.bundle ?? [];
  const recipients = checkLegs(bundle);
  const coinType = typeTag(p.coinType);
  const tx = new Transaction();
  tx.setSender(sender);
  if (p.register) {
    SUI_CALLS.finalizeRegistration(tx, coinType,
      tx.sharedObjectRef({ ...p.register.registry, mutable: SHARED_MUTABILITY.registry }),
      tx.receivingRef(p.register.currency));
  }
  const launchpad = tx.sharedObjectRef({ ...p.launchpad, mutable: SHARED_MUTABILITY.launchpadInCreate });
  const custom = p.custom ?? null;
  // One PTB may link only ONE version of a package (else InvalidLinkage, measured on testnet): a
  // custom launch calls create_custom on the latest version, so every launchpad call here does.
  const callPkg = custom ? custom.callPackageId : cfg.packageId;
  const [market] = custom
    ? SUI_CALLS.createCustom(tx, custom.callPackageId, coinType, launchpad, tx.objectRef(p.pending), tx.gas, p.maxCreateFee, custom.launch)
    : SUI_CALLS.create(tx, cfg.packageId, coinType, launchpad, tx.objectRef(p.pending), tx.gas, p.maxCreateFee);
  const appFeeBps = p.appFeeBps ?? 0;
  const feeCfg = { callPackageId: custom?.callPackageId, appFeeEntry: cfg.appFeeEntry };
  if (p.initialBuy > 0n) {
    const [pay] = tx.splitCoins(tx.gas, [tx.pure.u64(p.initialBuy)]);
    // A custom market may carry rules, which only buy_with_clock serves (the creator is exempt).
    const [tokens, refund] = buyCall(feeCfg, tx, callPkg, coinType, market, pay, p.minTokensOut, p.maxSuiIn, appFeeBps, !!custom);
    tx.transferObjects([tokens], tx.pure.address(sender));
    tx.mergeCoins(tx.gas, [refund]);
  }
  // Bundled buys: the creator (the signer, exempt from launch rules) pays each leg from gas; the
  // recipient gets the tokens and the refunds go back into gas. Same call package as the opening
  // buy (one PTB links one package version).
  addBuyLegs(tx, callPkg, coinType, market, bundle, recipients, !!custom, { cfg: feeCfg, bps: appFeeBps });
  // Older packages: the app fee on the bundled legs (not the opening buy), in this same atomic PTB.
  // With the app-fee entries the module already took it inside every buy above.
  if (appFeeBps === 0) addAppFee(tx, bundle, p.appFeeTo);
  // After every buy: the one that graduated the market (the last, see suiLaunchPlan) left the
  // unused pool allocation to burn.
  if ((p.initialBuy > 0n || bundle.length > 0) && p.burnRemainder) {
    SUI_CALLS.burnRemainder(tx, callPkg, coinType, market, tx.sharedObjectRef({ ...p.burnRemainder, mutable: SHARED_MUTABILITY.currency }));
  }
  SUI_CALLS.shareMarket(tx, callPkg, coinType, market);
  return tx;
}

/** Local curve state after a buy priced by `localQuoteBuy` (exactly what execute_buy applies). */
function stateAfterBuy(s: SuiCurveState, q: SuiBuyQuote): SuiCurveState {
  return { vN: s.vN + q.suiIn, vT: s.vT - q.tokensOut, realN: s.realN + q.suiIn, realT: s.realT - q.tokensOut, graduated: q.graduates };
}

export interface SuiLaunchPlan {
  opening: SuiBuyQuote | null;
  legs: (SuiBuyQuote & { recipient: string })[];
  /** MIST split from gas for every buy (refunds come back), and what they actually spend. */
  totalPayment: bigint;
  totalSpend: bigint;
  /** The app fee on the bundled legs (`suiBundleAppFee` of their exact spends), on top of
   *  `totalPayment`; 0 without legs. The opening buy pays none. Older packages only: 0 when the
   *  module takes the app fee inside each buy (`appFeeInside`). */
  bundleAppFee: bigint;
  /** `appFeeBps` > 0: the app fee the module takes INSIDE the opening buy and every leg (already
   *  part of `totalPayment` / `totalSpend`, never on top). */
  appFeeInside: bigint;
  graduates: boolean;
}

/** The opening buy and then each bundled leg, replayed in order on the fresh market (premium 0:
 *  the creator signs every buy and is exempt). Exact: the market is not shared until the end of the
 *  PTB, so nothing can trade between them, and each leg's minimum is its exact quote.
 *  SAFE BEHAVIOUR: the buy that sells the curve out must be the last one (its refund returns to gas
 *  and the remainder is burned as for the opening buy). A leg after it would trade the freshly
 *  seeded pool, which this plan refuses to price, so such a plan throws. */
export function suiLaunchPlan(
  lp: Pick<SuiLaunchpadState, "feeBps" | "virtualNative" | "virtualToken" | "curveSupply">,
  initialBuy: bigint,
  bundle: { recipient: string; payment: bigint }[] = [],
  appFeeBps = 0,
): SuiLaunchPlan {
  if (bundle.length > SUI_MAX_BUNDLE) throw new Error(`At most ${SUI_MAX_BUNDLE} bundled buys.`);
  let state: SuiCurveState = { vN: lp.virtualNative, vT: lp.virtualToken, realN: 0n, realT: lp.curveSupply, graduated: false };
  const step = (payment: bigint): SuiBuyQuote => {
    if (state.graduated) throw new Error("A bundled buy comes after the curve sells out. Lower the opening buy or the bundle, or remove the later buys.");
    const q = withSuiAppFee(payment, appFeeBps, (trade) => localQuoteBuy(state, lp.feeBps, trade));
    if (q.tokensOut <= 0n) throw new Error(LAUNCHPAD_ABORTS[8]);
    state = stateAfterBuy(state, q);
    return q;
  };
  const opening = initialBuy > 0n ? step(initialBuy) : null;
  const legs = bundle.map((l) => {
    const to = suiId(l.recipient);
    if (!to || /^0x0+$/.test(to)) throw new Error("Every bundled buy needs a Sui recipient address.");
    return { ...step(l.payment), recipient: to };
  });
  const all = [...(opening ? [opening] : []), ...legs];
  return {
    opening, legs,
    totalPayment: all.reduce((s, q) => s + q.payment, 0n),
    totalSpend: all.reduce((s, q) => s + quotedSpend(q), 0n),
    bundleAppFee: appFeeBps > 0 ? 0n : suiBundleAppFee(legs.map((l) => ({ maxSuiIn: quotedSpend(l) }))),
    appFeeInside: all.reduce((s, q) => s + (q.appFee ?? 0n), 0n),
    graduates: state.graduated,
  };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Post-launch bulk buy: one payer, up to SUI_MAX_BUNDLE recipients, ONE PTB on the shared market
// ─────────────────────────────────────────────────────────────────────────────────────────────

export interface SuiBulkBuyParams {
  coinType: string;
  sender: string;
  market: SharedRef;
  /** Per recipient: payment split from the payer's gas, and its bounds (`suiBulkLegs`). */
  legs: SuiBundleLeg[];
  /** The shared Currency<T>, when a leg graduates the market (or a burn is pending). */
  burnRemainder?: SharedRef | null;
  /** Where the APP fee goes (`suiBundleAppFee` of the legs): the market's on-chain treasury, read
   *  live with the market. null = no app fee (never a guessed address). Older packages only. */
  appFeeTo: string | null;
  /** `cfg.appFeeEntry` packages: every leg passes this rate to the app-fee entry (the module takes
   *  the fee inside each leg's payment; the quote must use the same rate, `quoteBulkBuy`). */
  appFeeBps?: number;
}

/** SplitCoins(gas, every payment) -> per leg buy(_with_clock) + TransferObjects(tokens -> recipient)
 *  -> MergeCoins(gas, every refund) -> [app fee: SplitCoins(gas, [fee]) + TransferObjects(-> treasury)]
 *  [-> burn_remainder]. Atomic: every leg fills and the fee is paid, or nothing happens. */
export function buildBulkBuyTx(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, p: SuiBulkBuyParams): Transaction {
  if (!p.legs.length) throw new Error("Add at least one wallet to buy for.");
  const recipients = checkLegs(p.legs);
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const coinType = typeTag(p.coinType);
  const tx = new Transaction();
  tx.setSender(sender);
  const market = tx.sharedObjectRef({ ...p.market, mutable: SHARED_MUTABILITY.market });
  const pkg = tradePackage(cfg);
  // buy_with_clock is exactly buy on a market without rules, and the only buy of one with rules.
  const appFeeBps = p.appFeeBps ?? 0;
  addBuyLegs(tx, pkg, coinType, market, p.legs, recipients, !!cfg.callPackageId, { cfg, bps: appFeeBps });
  if (appFeeBps === 0) addAppFee(tx, p.legs, p.appFeeTo);
  if (p.burnRemainder) {
    SUI_CALLS.burnRemainder(tx, pkg, coinType, market, tx.sharedObjectRef({ ...p.burnRemainder, mutable: SHARED_MUTABILITY.currency }));
  }
  return tx;
}

/** `buy_terms` for one payer now: anti-snipe premium rate, allowlist admission, and the per-
 *  transaction max-buy cap in tokens (null = no cap: no window, or the payer is the creator). */
export interface SuiBuyTerms { premiumBps: bigint; allowed: boolean; cap: bigint | null }
export interface SuiBulkLegQuote { recipient: string; payment: bigint; tokensOut: bigint; refund: bigint; spend: bigint; graduates: boolean }
export interface SuiBulkQuote {
  /** The app fee rate the legs were simulated with (inside each leg's spend); 0 = none inside. */
  appFeeBps?: number;
  /** The app fee inside the legs' spends (`suiLegAppFee` per leg); 0 when `appFeeBps` is 0. */
  appFeeInside?: bigint;
  legs: SuiBulkLegQuote[];
  terms: SuiBuyTerms | null;
  totalPayment: bigint;
  totalSpend: bigint;
  totalTokens: bigint;
  graduates: boolean;
}

/** Every leg priced by the chain itself: the bulk PTB (loose bounds) is simulated for `sender` at
 *  the current state, in order, and each buy's returned coins are read, so premiums, the sell-out
 *  and pool legs after it are exactly what executing it now would do. With the upgraded package the
 *  payer's `buy_terms` are read in the same simulation (before the legs). An over-cap max-buy
 *  bulk aborts here (EMaxBuy) as it would on chain. */
export async function quoteBulkBuy(cfg: SuiLaunchpadConfig, ctx: SuiTradeContext, sender: string | null | undefined, legs: { recipient: string; payment: bigint }[], fetchImpl?: typeof fetch, appFeeBps = suiAppFeeBps(cfg)): Promise<SuiBulkQuote> {
  const tx = bulkQuoteTx(cfg, ctx.market, sender, legs, appFeeBps);
  // Simulated as BUILT bytes: the unbuilt form is sent as JSON, ~800 B per leg (161 KB for 200 legs,
  // measured), against the public GraphQL request cap of 179,763 B; the bytes are ~57 KB. Gas is
  // mocked (checks off), so no coins are selected.
  tx.setGasPayment([]);
  tx.setGasBudget(BULK_QUOTE_BUDGET);
  const bytes = await tx.build({ client: suiClient(cfg, fetchImpl) });
  return withBulkAppFee(parseBulkQuote(cfg, ctx.market, legs, await inspect(cfg, bytes, fetchImpl)), appFeeBps);
}

/** Marks a parsed bulk quote with the app fee its legs were simulated with (inside their spends). */
export function withBulkAppFee(q: SuiBulkQuote, appFeeBps: number): SuiBulkQuote {
  if (appFeeBps <= 0) return { ...q, appFeeBps: 0, appFeeInside: 0n };
  return { ...q, appFeeBps, appFeeInside: q.legs.reduce((a, l) => a + suiLegAppFee(l.payment, l.spend, appFeeBps), 0n) };
}

const BULK_QUOTE_BUDGET = 50_000_000_000n; // mock gas for the quote simulation (checks off)

/** The simulation `quoteBulkBuy` runs (exported for transports other than GraphQL, e.g. a localnet). */
export function bulkQuoteTx(cfg: Pick<SuiLaunchpadConfig, "packageId" | "callPackageId" | "appFeeEntry">, market: Pick<SuiMarketState, "id" | "initialSharedVersion" | "coinType">, sender: string | null | undefined, legs: { recipient: string; payment: bigint }[], appFeeBps = 0): Transaction {
  if (!legs.length) throw new Error("Add at least one wallet to buy for.");
  const who = (sender && suiId(sender)) || QUOTE_SENDER;
  const loose: SuiBundleLeg[] = legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: 1n, maxSuiIn: l.payment }));
  const recipients = checkLegs(loose);
  const coinType = typeTag(market.coinType);
  const tx = new Transaction();
  tx.setSender(who);
  const m = tx.sharedObjectRef({ objectId: market.id, initialSharedVersion: market.initialSharedVersion, mutable: SHARED_MUTABILITY.market });
  if (cfg.callPackageId) {
    tx.moveCall({ target: `${cfg.callPackageId}::launchpad::buy_terms`, typeArguments: [coinType], arguments: [m, tx.pure.address(who), tx.object.clock()] });
  }
  addBuyLegs(tx, tradePackage(cfg), coinType, m, loose, recipients, !!cfg.callPackageId, { cfg, bps: appFeeBps });
  return tx;
}

/** Each command's return values of that simulation -> the per-leg quote. */
export function parseBulkQuote(cfg: Pick<SuiLaunchpadConfig, "callPackageId">, market: Pick<SuiMarketState, "graduated" | "realT">, legs: { recipient: string; payment: bigint }[], results: Uint8Array[][]): SuiBulkQuote {
  let k = 0;
  let terms: SuiBuyTerms | null = null;
  if (cfg.callPackageId) {
    const t = results[k++];
    if (!t || t.length !== 3) throw new Error("buy_terms returned an unexpected shape.");
    const cap = u64Of(t[2]);
    terms = { premiumBps: u64Of(t[0]), allowed: boolOf(t[1]), cap: cap === U64_MAX ? null : cap };
  }
  // The leg whose tokens complete the curve graduates the market (exactly the sell-out may refund 0).
  let curveLeft = market.graduated ? -1n : market.realT;
  const out: SuiBulkLegQuote[] = [];
  // Command layout from addBuyLegs: per block of MAX_COIN_ARGS legs, one SplitCoins then 2 per leg.
  for (let s = 0; s < legs.length; s += MAX_COIN_ARGS) {
    k++; // SplitCoins
    for (let j = s; j < Math.min(legs.length, s + MAX_COIN_ARGS); j++) {
      const r = results[k];
      if (!r || r.length !== 2) throw new Error("The bulk buy simulation returned an unexpected shape.");
      const tokensOut = coinValue(r[0]);
      const refund = coinValue(r[1]);
      if (refund > legs[j].payment) throw new Error("The bulk buy simulation does not add up.");
      const graduates = curveLeft > 0n && tokensOut >= curveLeft;
      curveLeft = curveLeft > 0n ? (graduates ? -1n : curveLeft - tokensOut) : curveLeft;
      out.push({ recipient: suiId(legs[j].recipient)!, payment: legs[j].payment, tokensOut, refund, spend: legs[j].payment - refund, graduates });
      k += 2;
    }
  }
  return {
    legs: out, terms, graduates: out.some((l) => l.graduates),
    totalPayment: out.reduce((a, l) => a + l.payment, 0n),
    totalSpend: out.reduce((a, l) => a + l.spend, 0n),
    totalTokens: out.reduce((a, l) => a + l.tokensOut, 0n),
  };
}

/** Signed bounds per leg from a bulk quote: min = floor(quote x (1 - slippage)), never 0; spend
 *  limit = the payment, or (the leg that sells the curve out) its quoted spend plus the slippage. */
export function suiBulkLegs(q: Pick<SuiBulkQuote, "legs">, slippageBps: number): SuiBundleLeg[] {
  return q.legs.map((l, i) => {
    const minTokensOut = withSlippage(l.tokensOut, slippageBps);
    if (minTokensOut <= 0n) throw new Error(`Wallet ${i + 1}: that amount is too small to trade at this slippage setting.`);
    let maxSuiIn = l.payment;
    if (l.graduates) {
      const bound = ceilDiv(l.spend * (BPS + BigInt(slippageBps)), BPS);
      maxSuiIn = bound < l.payment ? bound : l.payment;
    }
    return { recipient: l.recipient, payment: l.payment, minTokensOut, maxSuiIn };
  });
}

/** A launch between its two transactions: only public ids, as persisted by the creator panel. */
export interface SuiPendingLaunch { packageId: string; pendingLaunchId: string; coinType: string }

/** One resume slot per network, launchpad AND account: only the account holding a PendingLaunch can
 *  finish it, and another account using the same browser must not displace it. */
export const pendingLaunchStorageKey = (cfg: Pick<SuiLaunchpadConfig, "network" | "launchpadObject">, owner: string) =>
  `pad:sui:pending-launch:v1:${cfg.network}:${normalizeSuiAddress(cfg.launchpadObject)}:${normalizeSuiAddress(owner)}`;

/** Strict parse of a stored pending launch; anything else is ignored. */
export function parsePendingLaunch(raw: unknown): SuiPendingLaunch | null {
  try {
    const v = (typeof raw === "string" ? JSON.parse(raw) : raw) as Partial<SuiPendingLaunch> | null;
    if (!v || typeof v !== "object" || Object.keys(v).sort().join(",") !== "coinType,packageId,pendingLaunchId") return null;
    const packageId = typeof v.packageId === "string" && /^0x[0-9a-f]{64}$/.test(v.packageId) ? v.packageId : null;
    const pendingLaunchId = typeof v.pendingLaunchId === "string" && /^0x[0-9a-f]{64}$/.test(v.pendingLaunchId) ? v.pendingLaunchId : null;
    if (!packageId || !pendingLaunchId || typeof v.coinType !== "string") return null;
    const m = /^(0x[0-9a-f]{64})::([a-z][a-z0-9_]{0,63})::([A-Z][A-Z0-9_]{0,63})$/.exec(v.coinType);
    if (!m || m[1] !== packageId || m[3] !== m[2].toUpperCase()) return null;
    return { packageId, pendingLaunchId, coinType: v.coinType };
  } catch {
    return null;
  }
}

export interface SuiLaunchStatus {
  launchpad: SuiLaunchpadState;
  /** Set once the market exists: the launch is complete. */
  market: string | null;
  pending: (OwnedRef & { owner: string | null; tokens: bigint; mintedEpoch: bigint; packageVersion: bigint; name: string; symbol: string }) | null;
  /** The shared Currency<T> when registered. */
  currency: SharedRef | null;
  /** The Currency<T> still owned by the registry, when not registered yet. */
  registryCurrency: OwnedRef | null;
  registry: SharedRef | null;
}

/** Where a two-transaction launch stands, from chain state alone. */
export async function suiLaunchStatus(cfg: SuiLaunchpadConfig, p: Pick<SuiPendingLaunch, "pendingLaunchId" | "coinType">, fetchImpl?: typeof fetch): Promise<SuiLaunchStatus> {
  const coinType = typeTag(p.coinType);
  const pendingId = suiId(p.pendingLaunchId);
  if (!pendingId) throw new Error("That is not a PendingLaunch id.");
  const currencyId = currencyObjectId(coinType);
  type Data = {
    chainIdentifier: string; launchpad: GqlObject; pending: GqlObject; currency: GqlObject; registry: GqlObject;
    waiting: { objects: { nodes: GqlObject[] } } | null; markets: { nodes: GqlObject[] };
  };
  const data = await suiGraphql<Data>(cfg,
    `query($lp:SuiAddress!,$p:SuiAddress!,$cur:SuiAddress!,$reg:SuiAddress!,$ct:String!,$mt:String!){chainIdentifier launchpad:object(address:$lp){${OBJECT_FIELDS}} pending:object(address:$p){${OBJECT_FIELDS}} currency:object(address:$cur){address version owner{__typename ...on Shared{initialSharedVersion}} asMoveObject{contents{type{repr}}}} registry:object(address:$reg){address owner{__typename ...on Shared{initialSharedVersion}}} waiting:address(address:$reg){objects(first:5,filter:{type:$ct}){nodes{address version digest}}} markets:objects(first:5,filter:{type:$mt}){nodes{${OBJECT_FIELDS}}}}`,
    {
      lp: normalizeSuiAddress(cfg.launchpadObject), p: pendingId, cur: currencyId, reg: SUI_COIN_REGISTRY,
      ct: typeTag(`0x2::coin_registry::Currency<${coinType}>`), mt: typeTag(`${cfg.packageId}::launchpad::Market<${coinType}>`),
    }, fetchImpl);
  assertNetwork(cfg, data.chainIdentifier);
  const launchpad = parseLaunchpad(cfg, data.launchpad);
  const market = (data.markets?.nodes ?? []).map((n) => parseMarket(cfg, n)).find((m) => m && m.coinType === coinType) ?? null;
  let pending: SuiLaunchStatus["pending"] = null;
  if (data.pending) {
    const { repr, bytes } = contentsOf(data.pending, "The pending launch");
    if (!sameType(repr, `${cfg.packageId}::launchpad::PendingLaunch<${coinType}>`)) throw new Error("That object is not this token's PendingLaunch.");
    const parsed = PendingLaunchBcs.parse(bytes);
    const owner = data.pending.owner?.__typename === "AddressOwner" && data.pending.owner.address?.address ? normalizeSuiAddress(data.pending.owner.address.address) : null;
    if (!data.pending.digest) throw new Error("The pending launch has no digest.");
    pending = {
      objectId: pendingId, version: exactU64(data.pending.version, "version").toString(), digest: data.pending.digest, owner,
      tokens: BigInt(parsed.tokens.value), mintedEpoch: BigInt(parsed.minted_epoch), packageVersion: BigInt(parsed.version),
      name: parsed.name, symbol: parsed.symbol,
    };
  }
  let currency: SharedRef | null = null;
  const c = data.currency;
  if (c && sameId(c.address, currencyId) && sameType(c.asMoveObject?.contents?.type?.repr, `0x2::coin_registry::Currency<${coinType}>`)) {
    currency = { objectId: currencyId, initialSharedVersion: sharedVersion(c, "The currency") };
  }
  const waiting = data.waiting?.objects?.nodes?.[0] ?? null;
  const registryCurrency = !currency && waiting?.digest ? { objectId: normalizeSuiAddress(waiting.address), version: exactU64(waiting.version, "version").toString(), digest: waiting.digest } : null;
  const registry = data.registry ? { objectId: SUI_COIN_REGISTRY, initialSharedVersion: sharedVersion(data.registry, "The coin registry") } : null;
  return { launchpad, market: market?.id ?? null, pending, currency, registryCurrency, registry };
}

export interface SuiOwnedLaunch extends SuiPendingLaunch {
  name: string;
  symbol: string;
  mintedEpoch: bigint;
  /** The transaction that published the coin (the PendingLaunch's previous transaction). */
  publishedBy: string | null;
}

/** The unfinished launches (PendingLaunch objects) an account holds, newest first: transaction 2
 *  can resume from the chain alone (another browser, cleared storage, a lost answer after step 1). */
export async function suiOwnedPendingLaunches(cfg: SuiLaunchpadConfig, owner: string, fetchImpl?: typeof fetch): Promise<SuiOwnedLaunch[]> {
  const who = suiId(owner);
  if (!who) throw new Error("The owner is not a Sui address.");
  type Node = { address: string; version: number | string; previousTransaction?: { digest?: string } | null; contents?: { type?: { repr?: string }; bcs?: string } | null };
  const data = await suiGraphql<{ chainIdentifier: string; address: { objects: { nodes: Node[] } } | null }>(cfg,
    "query($a:SuiAddress!,$t:String!){chainIdentifier address(address:$a){objects(first:50,filter:{type:$t}){nodes{address version previousTransaction{digest} contents{type{repr} bcs}}}}}",
    { a: who, t: `${normalizeSuiAddress(cfg.packageId)}::launchpad::PendingLaunch` }, fetchImpl);
  assertNetwork(cfg, data.chainIdentifier);
  const out: (SuiOwnedLaunch & { version: bigint })[] = [];
  for (const n of data.address?.objects?.nodes ?? []) {
    const repr = n.contents?.type?.repr;
    if (!repr || typeof n.contents?.bcs !== "string") continue;
    let coinType: string | null = null;
    try {
      const tag = parseStructTag(repr);
      const inner = tag.typeParams[0];
      if (normalizeSuiAddress(tag.address) === normalizeSuiAddress(cfg.packageId) && tag.module === "launchpad" && tag.name === "PendingLaunch" && inner && typeof inner !== "string") coinType = normalizeStructTag(inner);
    } catch {
      coinType = null;
    }
    const pending = coinType ? parsePendingLaunch({ packageId: coinType.split("::")[0], pendingLaunchId: normalizeSuiAddress(n.address), coinType }) : null;
    if (!pending) continue; // not a coin from the UniPad template (module/witness naming)
    const parsed = PendingLaunchBcs.parse(fromBase64(n.contents.bcs));
    out.push({ ...pending, name: parsed.name, symbol: parsed.symbol, mintedEpoch: BigInt(parsed.minted_epoch), publishedBy: n.previousTransaction?.digest ?? null, version: exactU64(n.version, "version") });
  }
  return out.sort((a, b) => (b.version > a.version ? 1 : b.version < a.version ? -1 : 0)).map(({ version: _v, ...rest }) => rest);
}

/** What became of a signed publish (transaction 1) whose answer was lost, from the chain alone:
 *  `published` (its PendingLaunch, owned by `owner`, was created by exactly that digest), `failed`
 *  (it executed and aborted: nothing was published, a new attempt is safe) or `unknown` (not
 *  indexed yet, or never executed: do not publish again blindly). */
export async function suiPublishOutcome(cfg: SuiLaunchpadConfig, owner: string, digest: string, fetchImpl?: typeof fetch): Promise<{ state: "published"; launch: SuiOwnedLaunch } | { state: "failed" } | { state: "unknown" }> {
  const data = await suiGraphql<{ transaction: { effects: { status: string | null } | null } | null }>(cfg,
    "query($d:String!){transaction(digest:$d){effects{status}}}", { d: digest }, fetchImpl);
  const status = data.transaction?.effects?.status ?? null;
  if (status === "FAILURE") return { state: "failed" };
  if (status !== "SUCCESS") return { state: "unknown" };
  const launch = (await suiOwnedPendingLaunches(cfg, owner, fetchImpl)).find((l) => l.publishedBy === digest);
  return launch ? { state: "published", launch } : { state: "unknown" };
}

/** `create` refuses a token minted after the epoch in which launches were paused (EPaused); a token
 *  minted before (or in) that epoch can always be launched, so nothing is stranded by a pause. */
export const pauseBlocksCreate = (lp: Pick<SuiLaunchpadState, "paused" | "pausedEpoch">, mintedEpoch: bigint) => lp.paused && mintedEpoch > lp.pausedEpoch;

/** The launchpad settings a new market copies at `create` and keeps for life, plus the launch fee:
 *  what the creator was shown and must see again if the admin changes any of it meanwhile. */
export type SuiLaunchTerms = Pick<SuiLaunchpadState, "treasury" | "feeBps" | "creatorShareBps" | "createFee" | "graduationFee" | "virtualNative" | "virtualToken" | "curveSupply" | "poolSupply">;

const pctText = (bps: bigint) => `${bps / 100n}${bps % 100n ? `.${(bps % 100n).toString().padStart(2, "0").replace(/0$/, "")}` : ""}%`;

/** A description of what moved between the terms shown and the live ones, or null. A lower launch
 *  fee is not a change the creator must re-confirm (the chain charges the live fee, never more than shown). */
export function suiLaunchTermsChanged(shown: SuiLaunchTerms, live: SuiLaunchTerms): string | null {
  const changes: string[] = [];
  if (live.createFee > shown.createFee) changes.push(`launch fee ${formatSuiAmount(shown.createFee, 9)} to ${formatSuiAmount(live.createFee, 9)} SUI`);
  if (live.feeBps !== shown.feeBps) changes.push(`trade fee ${pctText(shown.feeBps)} to ${pctText(live.feeBps)}`);
  if (live.creatorShareBps !== shown.creatorShareBps) changes.push(`creator share ${pctText(shown.creatorShareBps)} to ${pctText(live.creatorShareBps)}`);
  if (live.graduationFee !== shown.graduationFee) changes.push(`graduation fee ${formatSuiAmount(shown.graduationFee, 9)} to ${formatSuiAmount(live.graduationFee, 9)} SUI`);
  if (live.virtualNative !== shown.virtualNative || live.virtualToken !== shown.virtualToken || live.curveSupply !== shown.curveSupply || live.poolSupply !== shown.poolSupply) changes.push("curve settings");
  if (!sameId(live.treasury, shown.treasury)) changes.push("fee recipient");
  return changes.length ? changes.join(", ") : null;
}

/** The launchpad's terms moved since the page showed them; carries the live state to show instead. */
export class SuiTermsChangedError extends Error {
  readonly launchpad: SuiLaunchpadState;
  constructor(what: string, launchpad: SuiLaunchpadState) {
    super(`The launchpad's terms changed since this page read them (${what}). Nothing was sent; review the updated figures and confirm again.`);
    this.name = "SuiTermsChangedError";
    this.launchpad = launchpad;
  }
}

/** Tx 2 from chain state: checks ownership, the pause rule, the supply, the fee the creator was
 *  shown and the registration, and prices the opening buy exactly on the fresh market (it runs
 *  before the market is shared, so nothing can trade first: min-out and max-spend are exact).
 *  `known` lets the panel pass transaction 1's refs so a lagging index cannot stall it. */
export async function createMarketTx(
  cfg: SuiLaunchpadConfig,
  p: {
    coinType: string; pendingLaunchId: string; sender: string; initialBuy: bigint;
    /** The creation fee the page showed; the chain aborts if the launchpad charges more. */
    maxCreateFee: bigint;
    /** The launchpad terms the page showed (fees, curve): the new market keeps them for life and the
     *  opening buy is priced by them, so any change is refused (SuiTermsChangedError) for review. */
    shown?: SuiLaunchTerms;
    known?: Partial<Pick<SuiPublished, "pending" | "registryCurrency">> & { mintedEpoch?: bigint };
    /** Release 3 custom launch (own virtual SUI, rules); needs `cfg.callPackageId`. */
    custom?: SuiCustomLaunch | null;
    /** Bundled launch buys (<= SUI_MAX_BUNDLE), priced exactly after the opening buy. */
    bundle?: { recipient: string; payment: bigint }[] | null;
  },
  fetchImpl?: typeof fetch,
): Promise<{ tx: Transaction; registers: boolean; openingBuy: SuiBuyQuote | null; createFee: bigint; status: SuiLaunchStatus; plan: SuiLaunchPlan; appFee: bigint }> {
  if (p.custom) {
    if (!cfg.callPackageId) throw new Error("Custom launches need the upgraded launchpad, which this network does not have yet.");
    const problem = suiCustomLaunchProblem(p.custom);
    if (problem) throw new Error(problem);
  }
  const sender = suiId(p.sender);
  if (!sender) throw new Error("The sender is not a Sui address.");
  const status = await suiLaunchStatus(cfg, p, fetchImpl);
  if (status.market) throw new Error("This token's market already exists.");
  const lp = status.launchpad;
  const changed = p.shown ? suiLaunchTermsChanged(p.shown, lp) : null;
  if (changed) throw new SuiTermsChangedError(changed, lp);
  if (lp.createFee > p.maxCreateFee) throw new Error(`The launch fee is now ${formatSuiAmount(lp.createFee, 9)} SUI, more than the ${formatSuiAmount(p.maxCreateFee, 9)} SUI shown. Review it and try again.`);
  const pending = status.pending ?? (p.known?.pending && p.known.mintedEpoch !== undefined
    ? { ...p.known.pending, owner: sender, tokens: SUI_TOTAL_SUPPLY, mintedEpoch: p.known.mintedEpoch, packageVersion: SUI_PACKAGE_VERSION, name: "", symbol: "" }
    : null);
  if (!pending) throw new Error("The PendingLaunch for this token was not found.");
  if (pending.owner !== sender) throw new Error(`This launch belongs to ${pending.owner ?? "another account"}. Connect that wallet to finish it.`);
  if (pending.tokens !== SUI_TOTAL_SUPPLY) throw new Error(LAUNCHPAD_ABORTS[4]);
  if (pending.packageVersion !== SUI_PACKAGE_VERSION) throw new Error(LAUNCHPAD_ABORTS[12]);
  if (pauseBlocksCreate(lp, pending.mintedEpoch)) throw new Error(LAUNCHPAD_ABORTS[2]);
  let register: SuiCreateParams["register"] = null;
  if (!status.currency) {
    const currency = status.registryCurrency ?? p.known?.registryCurrency ?? null;
    if (!currency || !status.registry) throw new Error("The new currency is neither registered nor waiting at the registry.");
    register = { registry: status.registry, currency };
  }
  // The platform's cut of the supply comes first: the opening buy and the legs run on the scaled curve.
  const curve = suiLaunchSplit(p.custom ? { ...lp, virtualNative: p.custom.virtualNative } : lp, await suiSupplyCutBps(cfg, fetchImpl));
  // The app-fee entries take the app's fee inside the opening buy and every leg (0 = older package).
  const appFeeBps = suiAppFeeBps(cfg);
  const plan = suiLaunchPlan(curve, p.initialBuy, p.bundle ?? [], appFeeBps);
  const openingBuy = plan.opening;
  if (openingBuy && openingBuy.tokensOut <= 0n) throw new Error(LAUNCHPAD_ABORTS[8]);
  const tx = buildCreateMarketTx(cfg, {
    coinType: p.coinType, sender,
    launchpad: { objectId: lp.id, initialSharedVersion: lp.initialSharedVersion },
    pending: { objectId: pending.objectId, version: pending.version, digest: pending.digest },
    register, maxCreateFee: p.maxCreateFee,
    initialBuy: openingBuy ? openingBuy.payment : 0n,
    // Exact: the opening buy is the market's first trade, inside its creation.
    minTokensOut: openingBuy ? openingBuy.tokensOut : 0n,
    maxSuiIn: openingBuy ? quotedSpend(openingBuy) : 0n,
    burnRemainder: plan.graduates && status.currency ? status.currency : null,
    custom: p.custom ? { callPackageId: cfg.callPackageId!, launch: suiCustomLaunchAbs(p.custom, BigInt(Date.now())) } : null,
    // Exact, like the opening buy: each leg's minimum is its quote and its cap its quoted spend.
    bundle: plan.legs.map((l) => ({ recipient: l.recipient, payment: l.payment, minTokensOut: l.tokensOut, maxSuiIn: quotedSpend(l) })),
    // The app fee on the bundled legs goes to the launchpad's treasury, read live just above (the
    // address the new market copies for its own on-chain fee). Older packages only.
    appFeeTo: plan.legs.length && appFeeBps === 0 ? lp.treasury : null,
    appFeeBps,
  });
  // `plan.bundleAppFee` is exactly what the PTB transfers on top (the legs' spend limits are their
  // quoted spends); 0 with the app-fee entries, whose fee is inside the payments (`plan.appFeeInside`).
  return { tx, registers: register !== null, openingBuy, createFee: lp.createFee, status, plan, appFee: plan.bundleAppFee };
}

/** Whether an executed transaction graduated a market (it emitted `Graduated`). */
export const suiGraduatedIn = (cfg: Pick<SuiLaunchpadConfig, "packageId">, executed: Pick<SuiExecuted, "eventTypes">) =>
  executed.eventTypes.some((t) => sameType(t, `${cfg.packageId}::launchpad::Graduated`));

/** The Market<T> created by transaction 2, from its effects. */
export function marketIdFromEffects(cfg: Pick<SuiLaunchpadConfig, "packageId">, executed: SuiExecuted, coinType: string): string {
  const want = typeTag(`${cfg.packageId}::launchpad::Market<${typeTag(coinType)}>`);
  const hit = executed.effects.changedObjects.find((c) => c.idOperation === "Created" && sameType(typeOf(executed.objectTypes, c.objectId), want));
  if (!hit) throw new Error("The transaction created no market.");
  return normalizeSuiAddress(hit.objectId);
}

/** The Coin<T> balance a simulated command returned (e.g. the tokens of a creation PTB's buy). */
export const coinValue = (b: Uint8Array) => BigInt(CoinValueBcs.parse(b).balance.value);
