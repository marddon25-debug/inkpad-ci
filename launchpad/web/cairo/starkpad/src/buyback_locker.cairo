//! StarkPadBuybackLocker (fee locker v7): StarkPadFeeLocker (v6) plus a per-launch
//! BUYBACK-AND-BURN share and no owner power over any launch's money.
//!
//! What it is, per launch pool, exactly as v6: the pool's Ekubo extension (nobody else can open
//! the pool, add liquidity or remove it, this contract included), its only liquidity provider
//! (liquidity locked forever, straight in Core, no Positions NFT), and its fee splitter. Swaps are
//! never touched (no swap call points).
//!
//! THE SPLIT. pool fee = base + creator tax + platform fee, fixed in the pool key forever.
//! `collect` (anyone) pays, of what the position earned:
//!     platform = fees * platform_fee / pool fee        -> platform recipient
//!     tax      = fees * tax / pool fee                 -> the creator's tax receiver
//!     base     = the rest, split by the launch's FOUR buckets (bps of the base, summing to 10000,
//!                chosen by the creator at launch and fixed forever: no setter, owner included):
//!         holders_bps   -> quote side: the token's holder rewards (24 h stream); token side burned
//!         buyback_bps   -> quote side: kept HERE for `buyback`; token side burned at once
//!         marketing_bps -> both sides to the launch's marketing wallet (fixed at launch)
//!         creator_bps   -> both sides to the creator
//!     Caps: creator + marketing <= SPLIT_MAX_CREATOR_MARKETING_BPS (70%), holders + buyback >=
//!     SPLIT_MIN_HOLDERS_BUYBACK_BPS (30%). Rounding dust: quote side to the buyback (to the holders
//!     when the launch has no buyback share), token side burned.
//!     The marketing wallet can't be zero (when marketing > 0), the token, the quote, this contract or
//!     any protocol address (core, positions, router, AVNU, vault, 0xdead): Ekubo's router and
//!     positions let anyone `clear` their balance, the others would strand the funds.
//!
//! BUYBACK. `buyback(id)` (anyone, a keeper) spends the launch's kept quote buying the launched
//! token in its OWN launch pool and sends every bought token to 0xdead. Guards:
//!   * at most once per MIN_INTERVAL per launch;
//!   * a price reference: the pool price recorded by the previous `buyback` call (so at least
//!     MIN_INTERVAL old). If the token's price is now more than BAND_SQRT_BPS (sqrt, ~5% price)
//!     above it, nothing is bought: the call only moves the reference to the current price. A
//!     pump has to be held against arbitrage for a whole interval before a buyback pays it;
//!   * one call moves the price at most IMPACT_SQRT_BPS (sqrt; ~0.98% price), enforced by the
//!     swap's sqrt_ratio_limit; what does not fit stays for the next call. Launches with a buyback
//!     share must have a pool fee of at least MIN_BUYBACK_POOL_FEE_BPS (1%), so a sandwich pays
//!     >= 2% in pool fees to capture < 1%: never profitable;
//!   * no reentrancy (one guard over launch / collect / buyback / lower_platform_fee, plus the
//!     Ekubo lock flag the callback checks).
//!
//! OWNER POWERS: the platform's own recipient, the platform fee range for future launches,
//! LOWERING one launch's platform fee (the freed part goes to the base split), and two-step
//! ownership. The owner can NOT reassign a creator, a tax receiver, the holders' share or the
//! buyback balance: those functions do not exist here (v5/v6 had admin_set_*).
//!
//! EARLY BUY: launches use StarkPadTokenV7. If its early window is on, `launch` requires the
//! token's early signer to be this contract's `early_signer` (STARKPad's permit key), so a
//! creator can't hand early access to a key of their own.
//!
//! AUDIT FIXES (2026-12-07):
//!   H-1/H-2  launch tokens read core / positions / router / pass-through hops from THIS contract (`wiring`);
//!            `launch` re-checks the token's wiring and that every pass-through hop is a protocol address.
//!   H-3      one buyback moves the sqrt price at most `safe_impact_sqrt_bps`: 3/8 of the fee a sandwicher
//!            can never get back (platform fee + the buyback share of the base, holders' share counted as
//!            rebated), capped at IMPACT_SQRT_BPS. Price impact (~2x sqrt) <= 3/4 of one leg's unrebatable
//!            fee, under the round trip's 2 legs: a sandwich loses for anyone, creator and tax receiver included.
//!   M-1      early caps <= 1% per launch / 0.5% per wallet, checked here too.
//!   M-2      the band's reference moves only from two price observations at least OBS_GAP apart
//!            (reference = the lower token price of the two), and a call checks the band against the
//!            reference from EARLIER calls: moving it takes pumps held (or repeated) at three separate
//!            times, never inside one block or tx. An out-of-band call spends nothing and does not
//!            reset the interval.
//!   L-2      `launch` starts the token's windows (`start`).
//!
//! ANTI-SNIPE BUY TAX (2026-12-09): launch tokens may carry a burned buy tax for the first minutes of public trading
//! with a tax-free whitelist (StarkPadTokenV7 header). `launch` re-checks its hard caps like M-1 (<= 90% at the open,
//! <= 300 s, <= 50 whitelisted) and the token reads this contract's `platform()` recipient once, in `start`, as the
//! fee wallet the tax exempts. Nothing here can change a launch's tax after the fact.
//!
//! Existing launches are not affected: this is a new contract; a launch opts in by being created
//! for it (its StarkPadToken names this locker).
//!
//! LOCKED BID LIQUIDITY (v7.1, 2026-12-11, launchpad/docs/STARKPAD_MIGRATION_V3_BUILD.md): a launch whose creator is
//! the platform recipient (STARKPad's own launches only) may name ONE bid depositor, once, before any trade
//! (`set_bid`). That depositor (the $STARKPAD migration contract) may only ADD quote-only liquidity in a second
//! position of the launch pool, between a fixed lower tick and the opening tick (`add_bid`): a deposit, not a swap, so
//! no pool fee is paid and no price moves. Nobody can ever remove it (no function reduces liquidity; the extension
//! refuses everyone else). The one swap `add_bid` may make crosses an EMPTY range back up to the opening price when the
//! price was pushed under it (1 wei offered; it must trade nothing). Fees the bid position earns go through `collect`
//! and the launch's normal split. Nothing else changes for any launch.

use super::ekubo::{PoolKey, i129};
use super::locker::Position;
use super::tax_pool::{Delta, SwapParameters};

/// Ekubo Core's swap (only callable while holding the lock).
#[starknet::interface]
pub trait IEkuboCoreSwap<TState> {
    fn swap(ref self: TState, pool_key: PoolKey, params: SwapParameters) -> Delta;
}

pub const MAX_PLATFORM_FEE_BPS: u16 = 600;
/// Seconds between two buybacks of one launch.
pub const MIN_INTERVAL: u64 = 900;
/// Two price observations must be at least this far apart before they move the reference (M-2).
pub const OBS_GAP: u64 = 60;
/// The most the token's sqrt price may sit above the reference (250 sqrt bps ~ 5.06% price).
pub const BAND_SQRT_BPS: u256 = 250;
/// The most one buyback moves the sqrt price (49 sqrt bps ~ 0.98% price); usually less: safe_impact_sqrt_bps.
pub const IMPACT_SQRT_BPS: u256 = 49;
/// Early caps a launch may carry (M-1), of supply.
pub const MAX_EARLY_CAP_BPS: u256 = 100;
pub const MAX_EARLY_WALLET_BPS: u256 = 50;
/// A launch with a buyback share needs a pool fee of at least 1% (sandwich round trip >= 2%).
pub const MIN_BUYBACK_POOL_FEE_BPS: u256 = 100;
pub const MIN_SQRT_RATIO: u256 = 18447191164202170524;
/// The per-launch split of the base fee: the four buckets sum to this.
pub const SPLIT_TOTAL_BPS: u32 = 10000;
/// creator + marketing may take at most 70% of the base fee.
pub const SPLIT_MAX_CREATOR_MARKETING_BPS: u32 = 7000;
/// holders + buyback get at least 30% of the base fee.
pub const SPLIT_MIN_HOLDERS_BUYBACK_BPS: u32 = 3000;
pub const ERR_SPLIT_SUM: felt252 = 'Buyback: split must sum 10000';
pub const ERR_SPLIT_CAP: felt252 = 'Buyback: creator+mkt over cap';
pub const ERR_SPLIT_FLOOR: felt252 = 'Buyback: holders+bb under floor';
pub const ERR_MKT_WALLET: felt252 = 'Buyback: marketing wallet';
pub const MAX_SQRT_RATIO: u256 = 6276949602062853172742588666607187473671941430179807625216;
/// Anti-snipe buy tax caps a launch may carry (re-checked like M-1): 90% at the open, 5 minutes, 50 tax-free addresses.
pub const MAX_SNIPE_BPS: u16 = 9000;
pub const MAX_SNIPE_SECS: u64 = 300;
pub const MAX_SNIPE_WHITELIST: u32 = 50;

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct LaunchParamsV7 {
    pub token: starknet::ContractAddress,
    pub quote: starknet::ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub initial_tick: i129,
    pub holders_bps: u16,
    pub buyback_bps: u16,
    pub marketing_bps: u16,
    pub creator_bps: u16,
    /// Must be zero when marketing_bps is 0, non-zero (and not a protocol address) otherwise.
    pub marketing_wallet: starknet::ContractAddress,
    pub tax_bps: u16,
    pub burn_bps: u16,
    pub platform_fee_bps: u16,
}

/// A launch's split of the base fee (bps of the base), fixed at launch.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct FeeSplitV7 {
    pub holders_bps: u16,
    pub buyback_bps: u16,
    pub marketing_bps: u16,
    pub creator_bps: u16,
    pub marketing_wallet: starknet::ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct FeeTermsV7 {
    pub pool_fee: u128,
    pub platform_fee_bps: u16,
    pub launch_platform_fee_bps: u16,
    pub tax_bps: u16,
    pub burn_bps: u16,
    pub holders_bps: u16,
    pub buyback_bps: u16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct BuybackState {
    /// Quote kept for buybacks, not spent yet.
    pub pending: u256,
    pub last_at: u64,
    pub ref_sqrt: u256,
    pub ref_at: u64,
    pub total_spent: u256,
    pub total_burned: u256,
    /// The last price observation and when (the next one >= OBS_GAP later may move the reference).
    pub obs_sqrt: u256,
    pub obs_at: u64,
}

/// v7.1: a launch's locked bid position (quote only, between `lower` and the opening tick `upper`).
#[derive(Copy, Drop, Serde, PartialEq)]
pub struct BidState {
    pub depositor: starknet::ContractAddress,
    pub lower: i129,
    pub upper: i129,
    pub liquidity: u128,
    pub quote_added: u256,
    pub open_sqrt: u256,
}

/// The bid position's salt: the launch id plus 2^64 (the launch position's salt is the id itself).
pub const BID_SALT_OFFSET: felt252 = 0x10000000000000000;

/// i129 a < b (signed).
pub fn i129_lt(a: i129, b: i129) -> bool {
    let an = a.sign && a.mag > 0;
    let bn = b.sign && b.mag > 0;
    if an != bn {
        an
    } else if an {
        a.mag > b.mag
    } else {
        a.mag < b.mag
    }
}

#[starknet::interface]
pub trait IStarkPadBuybackLocker<TState> {
    fn launch(ref self: TState, params: LaunchParamsV7) -> (u64, u128);
    /// v7.1: the creator (only when it is the platform recipient) names the launch's one bid depositor and the bid's
    /// lower tick, once, before any trade. Token0 launches only.
    fn set_bid(ref self: TState, id: u64, depositor: starknet::ContractAddress, lower: i129);
    /// v7.1: the bid depositor only: pulls `amount` quote and adds it as locked quote-only liquidity in
    /// [lower, opening tick]. No swap fee, no price move. Returns (liquidity added, quote used); the unused dust goes
    /// back to the depositor.
    fn add_bid(ref self: TState, id: u64, amount: u256) -> (u128, u256);
    fn bid(self: @TState, id: u64) -> BidState;
    /// Whether `add_bid` can run now: a depositor is set and either the price is at or above the opening price, or
    /// the bid range is still empty (the price is then restored across empty range at no cost).
    fn bid_ready(self: @TState, id: u64) -> bool;
    fn collect(ref self: TState, id: u64) -> (u128, u128);
    /// Spends kept quote buying the token in its launch pool, burns what it buys. Returns
    /// (quote spent, token burned); (0, 0) when it only (re)armed the price reference.
    fn buyback(ref self: TState, id: u64) -> (u256, u256);
    /// D-1: pays the launch's marketing wallet what collect set aside for it (quote, token). Anyone may call it.
    fn claim_marketing(ref self: TState, id: u64) -> (u256, u256);
    fn marketing_owed(self: @TState, id: u64) -> (u256, u256);
    fn position(self: @TState, id: u64) -> Position;
    fn position_of_token(self: @TState, token: starknet::ContractAddress) -> u64;
    fn is_registered(self: @TState, id: u64) -> bool;
    fn terms(self: @TState, id: u64) -> FeeTermsV7;
    /// The launch's split of the base fee (fixed at launch).
    fn get_split(self: @TState, id: u64) -> FeeSplitV7;
    fn buyback_state(self: @TState, id: u64) -> BuybackState;
    fn position_state(self: @TState, id: u64) -> (u128, u128, u128);
    fn platform(self: @TState) -> (starknet::ContractAddress, u16, u16);
    fn config(self: @TState) -> (starknet::ContractAddress, starknet::ClassHash);
    fn launch_count(self: @TState) -> u64;
    fn owner(self: @TState) -> starknet::ContractAddress;
    fn pending_owner(self: @TState) -> starknet::ContractAddress;
    fn tax_receiver(self: @TState, id: u64) -> starknet::ContractAddress;
    /// (core, positions, router, avnu_exchange, vault): what every launch token is wired to.
    fn wiring(self: @TState) -> (
        starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress,
        starknet::ContractAddress,
    );
    /// The most one buyback of `id` may move the sqrt price now (bps).
    fn impact_sqrt_bps(self: @TState, id: u64) -> u256;
    /// The EVM address whose permits a launch token's early-buy window must accept (0 = none).
    fn early_signer(self: @TState) -> felt252;
    /// Owner: the early-buy signer future launches must name (live tokens keep theirs).
    fn set_early_signer(ref self: TState, signer: felt252);

    /// The creator hands their share on.
    fn set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);
    /// The creator (only) points their tax elsewhere (0 = back to the creator).
    fn set_tax_receiver(ref self: TState, id: u64, receiver: starknet::ContractAddress);
    fn set_platform_recipient(ref self: TState, recipient: starknet::ContractAddress);
    fn set_fee_range(ref self: TState, min_bps: u16, max_bps: u16);
    fn lower_platform_fee(ref self: TState, id: u64, new_bps: u16);
    fn transfer_ownership(ref self: TState, new_owner: starknet::ContractAddress);
    fn accept_ownership(ref self: TState);
}

/// The plain split of one collect (quote side and token side), pure so it can be unit tested.
#[derive(Copy, Drop, Debug, PartialEq)]
pub struct Split {
    pub q_platform: u256,
    pub q_tax: u256,
    pub q_holders: u256,
    pub q_buyback: u256,
    pub q_marketing: u256,
    pub q_creator: u256,
    pub t_platform: u256,
    pub t_tax: u256,
    pub t_tax_burn: u256,
    pub t_burn: u256,
    pub t_marketing: u256,
    pub t_creator: u256,
}

const Q128: u256 = 0x100000000000000000000000000000000;

pub fn q128_of(bps: u16) -> u256 {
    bps.into() * Q128 / 10000
}

/// Checks a launch's split (pure): 0 when fine, else the error. `wallet_zero`: the marketing wallet is zero.
pub fn check_split(holders_bps: u16, buyback_bps: u16, marketing_bps: u16, creator_bps: u16, wallet_zero: bool) -> felt252 {
    let h: u32 = holders_bps.into();
    let b: u32 = buyback_bps.into();
    let m: u32 = marketing_bps.into();
    let c: u32 = creator_bps.into();
    if h + b + m + c != SPLIT_TOTAL_BPS {
        return ERR_SPLIT_SUM;
    }
    if c + m > SPLIT_MAX_CREATOR_MARKETING_BPS {
        return ERR_SPLIT_CAP;
    }
    if h + b < SPLIT_MIN_HOLDERS_BUYBACK_BPS {
        return ERR_SPLIT_FLOOR;
    }
    if (m > 0) == wallet_zero {
        return ERR_MKT_WALLET;
    }
    0
}

/// The split of one collect. Base quote: holders / marketing / creator rounded down, the dust to the buyback
/// (to the holders when the launch has no buyback share: nothing could ever spend it). Base token: marketing /
/// creator rounded down, the rest (holders' + buyback's parts + dust) burned. `creator_bps` is implied
/// (10000 - holders - buyback - marketing, checked at launch).
pub fn split(
    quote_amt: u256, token_amt: u256, pool_fee: u256, plat_bps: u16, tax_bps: u16, burn_bps: u16, holders_bps: u16,
    buyback_bps: u16, marketing_bps: u16,
) -> Split {
    let pq = q128_of(plat_bps);
    let xq = q128_of(tax_bps);
    let q_platform = quote_amt * pq / pool_fee;
    let t_platform = token_amt * pq / pool_fee;
    let q_tax = quote_amt * xq / pool_fee;
    let t_tax = token_amt * xq / pool_fee;
    let t_tax_burn = t_tax * burn_bps.into() / 10000;
    let creator_bps: u256 = 10000 - holders_bps.into() - buyback_bps.into() - marketing_bps.into();
    let qb = quote_amt - q_platform - q_tax;
    let q_marketing = qb * marketing_bps.into() / 10000;
    let q_creator = qb * creator_bps / 10000;
    let (q_holders, q_buyback) = if buyback_bps > 0 {
        let h = qb * holders_bps.into() / 10000;
        (h, qb - h - q_marketing - q_creator)
    } else {
        (qb - q_marketing - q_creator, 0)
    };
    let tb = token_amt - t_platform - t_tax;
    let t_marketing = tb * marketing_bps.into() / 10000;
    let t_creator = tb * creator_bps / 10000;
    let t_burn = tb - t_marketing - t_creator;
    Split {
        q_platform, q_tax, q_holders, q_buyback, q_marketing, q_creator, t_platform, t_tax, t_tax_burn, t_burn, t_marketing,
        t_creator,
    }
}

/// Whether the token's price (sqrt) is within the band above the reference. `up` = buying the
/// token raises the pool's sqrt ratio (the token is token0).
pub fn in_band(price: u256, reference: u256, up: bool) -> bool {
    if up {
        price * 10000 <= reference * (10000 + BAND_SQRT_BPS)
    } else {
        price * (10000 + BAND_SQRT_BPS) >= reference * 10000
    }
}

/// H-3: the most one buyback may move the sqrt price, in bps. A sandwicher pays the pool fee on both legs
/// but may get back the tax, the platform fee (the platform recipient can be the sandwicher: audit 2026-12-07 D-2)
/// and the creator's and holders' parts of the base; what nobody gets back per leg is `nr` = base * buyback share. Price impact ~ 2 * sqrt impact, so 3/8 * nr keeps the impact at
/// 3/4 * nr, under the 2 * nr round trip. Capped at IMPACT_SQRT_BPS. 0 = this launch can't buy back.
pub fn safe_impact_sqrt_bps(pool_fee: u256, plat_bps: u16, tax_bps: u16, buyback_bps: u16) -> u256 {
    // rounded up: a fee made as bps * Q128 / 10000 reads back as exactly bps
    let pool_bps = (pool_fee * 10000 + Q128 - 1) / Q128;
    let fixed: u256 = plat_bps.into() + tax_bps.into();
    if pool_bps <= fixed {
        return 0;
    }
    let base = pool_bps - fixed;
    let nr = base * buyback_bps.into(); // bps * 10000
    let s = nr * 3 / 8 / 10000;
    if s > IMPACT_SQRT_BPS {
        IMPACT_SQRT_BPS
    } else {
        s
    }
}

/// The swap's sqrt_ratio_limit: at most `bps` from `price` in the buy direction, inside Ekubo's valid range.
pub fn impact_limit(price: u256, up: bool, bps: u256) -> u256 {
    if up {
        let l = price * (10000 + bps) / 10000;
        if l > MAX_SQRT_RATIO {
            MAX_SQRT_RATIO
        } else {
            l
        }
    } else {
        let l = price * 10000 / (10000 + bps);
        if l < MIN_SQRT_RATIO {
            MIN_SQRT_RATIO
        } else {
            l
        }
    }
}

#[starknet::contract]
pub mod StarkPadBuybackLocker {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::syscalls::get_class_hash_at_syscall;
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address, get_contract_address,
    };
    use super::super::ekubo::{Bounds, PoolKey, i129};
    use super::super::fee_locker::{
        ICoreLocker, IEkuboCoreFullDispatcher, IEkuboCoreFullDispatcherTrait, PositionKey, single_sided_liquidity,
    };
    use super::super::tax_pool::{CallPoints, Delta, IExtension, SwapParameters, UpdatePositionParameters};
    use super::super::token::{IStarkPadTokenDispatcher, IStarkPadTokenDispatcherTrait};
    use super::super::token_v7::{IStarkPadTokenV7Dispatcher, IStarkPadTokenV7DispatcherTrait};
    use super::{
        BID_SALT_OFFSET, BidState, i129_lt,
        BuybackState, ERR_MKT_WALLET, FeeSplitV7, FeeTermsV7, IEkuboCoreSwapDispatcher, IEkuboCoreSwapDispatcherTrait, LaunchParamsV7, MAX_EARLY_CAP_BPS,
        MAX_EARLY_WALLET_BPS, MAX_PLATFORM_FEE_BPS, MAX_SNIPE_BPS, MAX_SNIPE_SECS, MAX_SNIPE_WHITELIST, MIN_BUYBACK_POOL_FEE_BPS, MIN_INTERVAL, OBS_GAP, Position, Q128,
        check_split, impact_limit, in_band, q128_of, safe_impact_sqrt_bps, split,
    };

    pub const UTILITY_TAX_CAP: u16 = 600;
    pub const MAX_BURN_BPS: u16 = 5000;
    pub const MIN_BASE_FEE_BPS: u256 = 30;
    pub const MAX_TICK_SPACING: u128 = 354892;
    pub const MAX_TICK: u128 = 88722883;
    const DEAD: felt252 = 0xdead;
    const ACT_DEPOSIT: felt252 = 1;
    const ACT_COLLECT: felt252 = 2;
    const ACT_BUYBACK: felt252 = 3;
    const ACT_BID: felt252 = 4;

    #[storage]
    struct Storage {
        owner: ContractAddress,
        pending_owner: ContractAddress,
        platform_recipient: ContractAddress,
        fee_min_bps: u16,
        fee_max_bps: u16,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        avnu: ContractAddress,
        vault: ContractAddress,
        token_class: ClassHash,
        count: u64,
        registered: Map<u64, bool>,
        position: Map<u64, Position>,
        by_token: Map<ContractAddress, u64>,
        platform_fee: Map<u64, u16>,
        launch_platform_fee: Map<u64, u16>,
        buyback_bps: Map<u64, u16>,
        marketing_bps: Map<u64, u16>,
        marketing_to: Map<u64, ContractAddress>,
        /// D-1: the marketing wallet's share, owed until claim_marketing pays it (a blocklisted wallet can't stop collect)
        mkt_owed_q: Map<u64, u256>,
        mkt_owed_t: Map<u64, u256>,
        tax_to: Map<u64, ContractAddress>,
        bb_pending: Map<u64, u256>,
        bb_last: Map<u64, u64>,
        bb_ref: Map<u64, u256>,
        bb_ref_at: Map<u64, u64>,
        bb_spent: Map<u64, u256>,
        bb_burned: Map<u64, u256>,
        bb_obs: Map<u64, u256>,
        bb_obs_at: Map<u64, u64>,
        /// Set only while this contract holds Ekubo's lock.
        in_lock: bool,
        /// Reentrancy guard over every state-changing entry point that moves funds.
        entered: bool,
        /// The quote amount offered to the swap in the running buyback lock.
        bb_offer: u256,
        early_signer: felt252,
        /// v7.1: the opening sqrt price of each launch (the launch position's lower bound), and its bid position.
        open_sqrt: Map<u64, u256>,
        bid_by: Map<u64, ContractAddress>,
        bid_lower: Map<u64, i129>,
        bid_liq: Map<u64, u128>,
        bid_quote: Map<u64, u256>,
        /// The quote amount offered in the running add_bid lock.
        bid_offer: u256,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Launched: Launched,
        Collected: Collected,
        BoughtBack: BoughtBack,
        MarketingClaimed: MarketingClaimed,
        BuybackArmed: BuybackArmed,
        PlatformFeeLowered: PlatformFeeLowered,
        FeeRangeSet: FeeRangeSet,
        PlatformRecipientSet: PlatformRecipientSet,
        OwnershipTransferred: OwnershipTransferred,
        OwnershipProposed: OwnershipProposed,
        CreatorSet: CreatorSet,
        TaxReceiverSet: TaxReceiverSet,
        EarlySignerSet: EarlySignerSet,
        BidSet: BidSet,
        BidAdded: BidAdded,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BidSet {
        #[key]
        pub id: u64,
        pub depositor: ContractAddress,
        pub lower: i129,
        pub upper: i129,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BidAdded {
        #[key]
        pub id: u64,
        pub depositor: ContractAddress,
        pub offered: u256,
        pub used: u256,
        pub liquidity: u128,
        /// The price had been pushed under the opening price and was moved back across the empty range first.
        pub restored: bool,
    }

    #[derive(Drop, starknet::Event)]
    pub struct EarlySignerSet {
        pub signer: felt252,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Launched {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub creator: ContractAddress,
        pub quote: ContractAddress,
        pub pool_fee: u128,
        pub tick_spacing: u128,
        pub bounds: Bounds,
        pub holders_bps: u16,
        pub buyback_bps: u16,
        pub marketing_bps: u16,
        pub creator_bps: u16,
        pub marketing_wallet: ContractAddress,
        pub tax_bps: u16,
        pub burn_bps: u16,
        pub platform_fee_bps: u16,
        pub liquidity: u128,
        pub token_deposited: u256,
        pub dust_burned: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Collected {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub quote_amount: u128,
        pub token_amount: u128,
        pub platform_fee_bps: u16,
        pub to_platform_quote: u256,
        pub to_platform_token: u256,
        pub to_holders_quote: u256,
        pub to_buyback_quote: u256,
        pub to_marketing_quote: u256,
        pub to_creator_quote: u256,
        pub burned_token: u256,
        pub to_marketing_token: u256,
        pub to_creator_token: u256,
        pub tax_quote: u256,
        pub tax_token: u256,
        pub tax_burned: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BoughtBack {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub quote_spent: u256,
        pub token_burned: u256,
        pub sqrt_before: u256,
        pub sqrt_after: u256,
        pub pending_left: u256,
    }

    /// No buy: the price was outside the band of the reference. `reference` is the reference now (it moves only
    /// from observations OBS_GAP apart); the interval was NOT reset.
    /// D-1: the marketing wallet's set-aside share, paid out.
    #[derive(Drop, starknet::Event)]
    pub struct MarketingClaimed {
        #[key]
        pub id: u64,
        pub to: ContractAddress,
        pub quote_amount: u256,
        pub token_amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuybackArmed {
        #[key]
        pub id: u64,
        pub sqrt_ratio: u256,
        pub reference: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformFeeLowered {
        #[key]
        pub id: u64,
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeeRangeSet {
        pub min_bps: u16,
        pub max_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformRecipientSet {
        pub recipient: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OwnershipTransferred {
        pub previous: ContractAddress,
        pub new_owner: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OwnershipProposed {
        pub owner: ContractAddress,
        pub proposed: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CreatorSet {
        #[key]
        pub id: u64,
        pub creator: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TaxReceiverSet {
        #[key]
        pub id: u64,
        pub receiver: ContractAddress,
    }

    pub mod Errors {
        pub const NOT_OWNER: felt252 = 'Buyback: not the owner';
        pub const NOT_PENDING: felt252 = 'Buyback: not pending owner';
        pub const NOT_CREATOR: felt252 = 'Buyback: not the creator';
        pub const UNKNOWN: felt252 = 'Buyback: unknown launch';
        pub const NO_LIQUIDITY: felt252 = 'Buyback: no liquidity';
        pub const BAD_TOKEN: felt252 = 'Buyback: not a STARKPad token';
        pub const BAD_BPS: felt252 = 'Buyback: bps out of range';
        pub const BAD_FEE: felt252 = 'Buyback: fee out of range';
        pub const BAD_POOL: felt252 = 'Buyback: bad pool params';
        pub const ZERO: felt252 = 'Buyback: zero address';
        pub const TRANSFER: felt252 = 'Buyback: transfer failed';
        pub const TOKEN_TAKEN: felt252 = 'Buyback: token launched';
        pub const TOO_LITTLE: felt252 = 'Buyback: under 80% of supply';
        pub const BAD_TAX: felt252 = 'Buyback: tax over cap or fee';
        pub const NOT_LOWER: felt252 = 'Buyback: fee can only go down';
        pub const NOT_CORE: felt252 = 'Buyback: only Ekubo core';
        pub const OPEN_REFUSED: felt252 = 'Buyback: pools open by launch';
        pub const LOCKED: felt252 = 'Buyback: liquidity is locked';
        pub const BAD_DELTA: felt252 = 'Buyback: unexpected delta';
        pub const REENTRANT: felt252 = 'Buyback: reentrant call';
        pub const TOO_SOON: felt252 = 'Buyback: too soon';
        pub const NOTHING: felt252 = 'Buyback: nothing to buy';
        pub const NO_BUYBACK: felt252 = 'Buyback: launch has no buyback';
        pub const BAD_EARLY: felt252 = 'Buyback: early signer mismatch';
        pub const BAD_WIRING: felt252 = 'Buyback: token wiring mismatch';
        pub const EARLY_CAPS: felt252 = 'Buyback: early caps too high';
        pub const SNIPE_CAPS: felt252 = 'Buyback: snipe tax too high';
        pub const BID_PLATFORM: felt252 = 'Buyback: bid platform only';
        pub const BID_SET: felt252 = 'Buyback: bid already set';
        pub const BID_TOKEN0: felt252 = 'Buyback: bid needs token0';
        pub const BID_BOUNDS: felt252 = 'Buyback: bad bid bounds';
        pub const BID_TRADED: felt252 = 'Buyback: bid after trading';
        pub const NOT_BIDDER: felt252 = 'Buyback: not the bid depositor';
        pub const BID_IN_RANGE: felt252 = 'Buyback: price in bid range';
        pub const BID_AMOUNT: felt252 = 'Buyback: bad bid amount';
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        platform_recipient: ContractAddress,
        fee_min_bps: u16,
        fee_max_bps: u16,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        avnu: ContractAddress,
        vault: ContractAddress,
        token_class: ClassHash,
        early_signer: felt252,
    ) {
        assert(!owner.is_zero() && !platform_recipient.is_zero() && !core.is_zero(), Errors::ZERO);
        assert(!positions.is_zero() && !router.is_zero(), Errors::ZERO);
        self.positions.write(positions);
        self.router.write(router);
        self.avnu.write(avnu);
        self.vault.write(vault);
        assert(!token_class.is_zero(), Errors::ZERO);
        assert(fee_min_bps <= fee_max_bps && fee_max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
        self.owner.write(owner);
        self.platform_recipient.write(platform_recipient);
        self.fee_min_bps.write(fee_min_bps);
        self.fee_max_bps.write(fee_max_bps);
        self.core.write(core);
        self.token_class.write(token_class);
        self.early_signer.write(early_signer);
        IEkuboCoreFullDispatcher { contract_address: core }
            .set_call_points(
                CallPoints {
                    before_initialize_pool: true,
                    after_initialize_pool: false,
                    before_swap: false,
                    after_swap: false,
                    before_update_position: true,
                    after_update_position: false,
                    before_collect_fees: false,
                    after_collect_fees: false,
                },
            );
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _enter(ref self: ContractState) {
            assert(!self.entered.read(), Errors::REENTRANT);
            self.entered.write(true);
        }
        fn _exit(ref self: ContractState) {
            self.entered.write(false);
        }
        fn _send(token: ContractAddress, to: ContractAddress, amount: u256) {
            if amount > 0 {
                assert(IERC20Dispatcher { contract_address: token }.transfer(to, amount), Errors::TRANSFER);
            }
        }
        fn _only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), Errors::NOT_OWNER);
        }
        fn _known(self: @ContractState, id: u64) -> Position {
            assert(self.registered.read(id), Errors::UNKNOWN);
            self.position.read(id)
        }
        fn _tax_wallet(self: @ContractState, id: u64, creator: ContractAddress) -> ContractAddress {
            let set = self.tax_to.read(id);
            if set.is_zero() {
                creator
            } else {
                set
            }
        }
        fn _core(self: @ContractState) -> IEkuboCoreFullDispatcher {
            IEkuboCoreFullDispatcher { contract_address: self.core.read() }
        }
        fn _lock(ref self: ContractState, action: felt252, id: u64) -> Span<felt252> {
            self.in_lock.write(true);
            let r = self._core().lock(array![action, id.into()].span());
            self.in_lock.write(false);
            r
        }
        fn _is_launch_token(self: @ContractState, token: ContractAddress) -> bool {
            let class = get_class_hash_at_syscall(token).unwrap_syscall();
            class == self.token_class.read()
                && IStarkPadTokenDispatcher { contract_address: token }.locker() == get_contract_address()
        }

        fn _collect(ref self: ContractState, id: u64) -> (u128, u128) {
            let p = self._known(id);
            let mut out = self._lock(ACT_COLLECT, id);
            let f0: u128 = Serde::deserialize(ref out).unwrap();
            let f1: u128 = Serde::deserialize(ref out).unwrap();
            let (quote_amt, token_amt) = if p.pool_key.token0 == p.token {
                (f1, f0)
            } else {
                (f0, f1)
            };
            let plat_bps = self.platform_fee.read(id);
            let s = split(
                quote_amt.into(),
                token_amt.into(),
                p.pool_key.fee.into(),
                plat_bps,
                p.tax_bps,
                p.burn_bps,
                p.holders_bps,
                self.buyback_bps.read(id),
                self.marketing_bps.read(id),
            );
            let dead: ContractAddress = DEAD.try_into().unwrap();
            let tax_wallet = self._tax_wallet(id, p.creator);
            // effects first: the buyback balance is this launch's, kept here
            if s.q_buyback > 0 {
                self.bb_pending.write(id, self.bb_pending.read(id) + s.q_buyback);
            }
            Self::_send(p.quote, self.platform_recipient.read(), s.q_platform);
            Self::_send(p.token, self.platform_recipient.read(), s.t_platform);
            Self::_send(p.quote, tax_wallet, s.q_tax);
            Self::_send(p.token, tax_wallet, s.t_tax - s.t_tax_burn);
            Self::_send(p.quote, p.creator, s.q_creator);
            Self::_send(p.token, p.creator, s.t_creator);
            // D-1 (audit 2026-12-07): the fixed marketing wallet is owed, not paid here: a wallet the quote refuses
            // (USDC blocklist) would otherwise revert every collect forever (holders, buyback, platform included).
            // claim_marketing pays it out; anyone may call it, it pays only that wallet.
            if s.q_marketing > 0 {
                self.mkt_owed_q.write(id, self.mkt_owed_q.read(id) + s.q_marketing);
            }
            if s.t_marketing > 0 {
                self.mkt_owed_t.write(id, self.mkt_owed_t.read(id) + s.t_marketing);
            }
            Self::_send(p.token, dead, s.t_burn + s.t_tax_burn);
            if s.q_holders > 0 {
                assert(IERC20Dispatcher { contract_address: p.quote }.approve(p.token, s.q_holders), Errors::TRANSFER);
                IStarkPadTokenDispatcher { contract_address: p.token }.deposit_rewards(s.q_holders);
            }
            self
                .emit(
                    Collected {
                        id,
                        token: p.token,
                        quote_amount: quote_amt,
                        token_amount: token_amt,
                        platform_fee_bps: plat_bps,
                        to_platform_quote: s.q_platform,
                        to_platform_token: s.t_platform,
                        to_holders_quote: s.q_holders,
                        to_buyback_quote: s.q_buyback,
                        to_marketing_quote: s.q_marketing,
                        to_creator_quote: s.q_creator,
                        burned_token: s.t_burn,
                        to_marketing_token: s.t_marketing,
                        to_creator_token: s.t_creator,
                        tax_quote: s.q_tax,
                        tax_token: s.t_tax,
                        tax_burned: s.t_tax_burn,
                    },
                );
            (quote_amt, token_amt)
        }

        /// A protocol address a launch token may treat as a pass-through hop (H-2).
        fn _protocol(self: @ContractState, a: ContractAddress) -> bool {
            !a.is_zero()
                && (a == get_contract_address() || a == self.core.read() || a == self.positions.read()
                    || a == self.router.read() || a == self.avnu.read() || a == self.vault.read()
                    || a == DEAD.try_into().unwrap())
        }

        /// M-2: a price observation. Only once the previous observation is OBS_GAP old does the reference move,
        /// to the LOWER token price of the two (one pumped sample, or a pump-observe-dump inside one tx, can't raise it).
        /// The caller checks the band against the reference as it was BEFORE this observation, so a spend needs
        /// the price confirmed by two earlier observations OBS_GAP apart and still in band now.
        /// `up`: the token is token0 (a dearer token = a higher sqrt ratio); "lower" means the cheaper token price.
        fn _observe(ref self: ContractState, id: u64, price: u256, now: u64, up: bool) {
            let obs_at = self.bb_obs_at.read(id);
            if now >= obs_at + OBS_GAP {
                let obs = self.bb_obs.read(id);
                let r = if (obs < price) == up {
                    obs
                } else {
                    price
                };
                self.bb_ref.write(id, r);
                self.bb_ref_at.write(id, now);
                self.bb_obs.write(id, price);
                self.bb_obs_at.write(id, now);
            }
        }

        /// v7.1: adds `liquidity` to the launch's bid position; returns the quote it costs. The position lies at or
        /// below the price, so it must need quote only.
        fn _bid_update(self: @ContractState, lid: u64, p: Position, liquidity: u128) -> u256 {
            let bb = Bounds { lower: self.bid_lower.read(lid), upper: p.bounds.lower };
            let d = self
                ._core()
                .update_position(
                    p.pool_key,
                    UpdatePositionParameters {
                        salt: lid.into() + BID_SALT_OFFSET, bounds: bb, liquidity_delta: i129 { mag: liquidity, sign: false },
                    },
                );
            // token0 = the launch token (set_bid checks it): no token may be needed, the quote is owed (>= 0)
            assert(d.amount0.mag == 0 && (d.amount1.mag == 0 || !d.amount1.sign), Errors::BAD_DELTA);
            d.amount1.mag.into()
        }

        /// v7.1, inside the lock: restore the opening price across an EMPTY range if it was pushed under it, then add
        /// the offered quote as bid liquidity in two passes (the second sizes itself from what core charged for the
        /// first, so no tick maths is needed here and the total never exceeds the offer). Returns (liquidity, used,
        /// restored).
        fn _bid_in_lock(ref self: ContractState, lid: u64, p: Position) -> (u128, u256, bool) {
            let core = self._core();
            let offer = self.bid_offer.read();
            assert(offer.high == 0 && offer.low > 0, Errors::BID_AMOUNT);
            let top = self.open_sqrt.read(lid);
            let price = core.get_pool_price(p.pool_key).sqrt_ratio;
            let mut restored = false;
            if price < top {
                // H-1 (migration audit): under the opening price there is only the bid range; while it is empty a
                // swap up to the opening price trades nothing and costs nothing. Once it holds liquidity, refuse.
                assert(self.bid_liq.read(lid) == 0, Errors::BID_IN_RANGE);
                let d: Delta = IEkuboCoreSwapDispatcher { contract_address: core.contract_address }
                    .swap(
                        p.pool_key,
                        SwapParameters {
                            amount: i129 { mag: 1, sign: false }, is_token1: true, sqrt_ratio_limit: top, skip_ahead: 0,
                        },
                    );
                assert(d.amount0.mag == 0 && d.amount1.mag == 0, Errors::BAD_DELTA);
                assert(core.get_pool_price(p.pool_key).sqrt_ratio == top, Errors::BAD_DELTA);
                restored = true;
            }
            // pass 1: L1 = offer * 2^128 / top; quote needed = L1 * (top - lower) / 2^128 < offer
            let l1 = single_sided_liquidity(offer, top, false);
            let mut liq: u128 = 0;
            let mut used: u256 = 0;
            if l1 > 0 {
                let d1 = self._bid_update(lid, p, l1);
                liq = l1;
                used = d1;
                // pass 2: the rest at the rate core just charged (rounded down, so it never needs more than the rest)
                let rest = offer - d1;
                if rest > 0 && d1 > 0 {
                    let l2w: u256 = rest * l1.into() / d1;
                    let l2: u128 = l2w.try_into().expect('Buyback: liquidity too large');
                    if l2 > 0 {
                        let d2 = self._bid_update(lid, p, l2);
                        liq += l2;
                        used += d2;
                    }
                }
            }
            assert(used <= offer, Errors::BAD_DELTA);
            if used > 0 {
                assert(IERC20Dispatcher { contract_address: p.quote }.approve(core.contract_address, used), Errors::TRANSFER);
                core.pay(p.quote);
            }
            (liq, used, restored)
        }
    }

    #[abi(embed_v0)]
    impl BuybackLockerImpl of super::IStarkPadBuybackLocker<ContractState> {
        fn launch(ref self: ContractState, params: LaunchParamsV7) -> (u64, u128) {
            self._enter();
            let LaunchParamsV7 {
                token,
                quote,
                fee,
                tick_spacing,
                initial_tick,
                holders_bps,
                buyback_bps,
                marketing_bps,
                creator_bps,
                marketing_wallet,
                tax_bps,
                burn_bps,
                platform_fee_bps,
            } = params;
            let this = get_contract_address();
            assert(token != quote && !quote.is_zero(), Errors::BAD_POOL);
            assert(self._is_launch_token(token), Errors::BAD_TOKEN);
            let t = IStarkPadTokenDispatcher { contract_address: token };
            assert(t.reward_token() == quote, Errors::BAD_TOKEN);
            let creator = get_caller_address();
            assert(creator == t.creator(), Errors::NOT_CREATOR);
            assert(self.by_token.read(token) == 0, Errors::TOKEN_TAKEN);
            let v7 = IStarkPadTokenV7Dispatcher { contract_address: token };
            // H-1: the token's pool / position manager / router are this contract's
            let (w_core, w_positions, w_router) = v7.wiring();
            assert(
                w_core == self.core.read() && w_positions == self.positions.read() && w_router == self.router.read(),
                Errors::BAD_WIRING,
            );
            // H-2: every pass-through hop is a protocol address
            for a in v7.pass_through() {
                assert(self._protocol(a), Errors::BAD_WIRING);
            }
            let (early_secs, early_by, early_cap, early_wallet) = v7.early_config();
            if early_secs > 0 {
                let mine = self.early_signer.read();
                assert(mine != 0 && early_by == mine, Errors::BAD_EARLY);
                // M-1: hard caps
                let supply = IERC20Dispatcher { contract_address: token }.total_supply();
                assert(
                    early_cap * 10000 <= supply * MAX_EARLY_CAP_BPS && early_wallet * 10000 <= supply * MAX_EARLY_WALLET_BPS,
                    Errors::EARLY_CAPS,
                );
            }
            // Anti-snipe buy tax: the hard caps, re-checked like M-1
            let (snipe_bps, snipe_secs, _, _) = v7.snipe_tax();
            assert(
                snipe_bps <= MAX_SNIPE_BPS && snipe_secs <= MAX_SNIPE_SECS
                    && v7.snipe_whitelist().len() <= MAX_SNIPE_WHITELIST,
                Errors::SNIPE_CAPS,
            );
            assert(platform_fee_bps >= self.fee_min_bps.read() && platform_fee_bps <= self.fee_max_bps.read(), Errors::BAD_FEE);
            assert(platform_fee_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            // the split: four buckets summing to 10000, capped; fixed forever from here
            let bad = check_split(holders_bps, buyback_bps, marketing_bps, creator_bps, marketing_wallet.is_zero());
            assert(bad == 0, bad);
            if marketing_bps > 0 {
                assert(
                    marketing_wallet != token && marketing_wallet != quote && !self._protocol(marketing_wallet),
                    ERR_MKT_WALLET,
                );
            }
            assert(tax_bps <= UTILITY_TAX_CAP && burn_bps <= MAX_BURN_BPS, Errors::BAD_TAX);
            let need = q128_of(platform_fee_bps) + q128_of(tax_bps) + MIN_BASE_FEE_BPS * Q128 / 10000;
            assert(fee.into() >= need && fee.into() < Q128, Errors::BAD_TAX);
            if buyback_bps > 0 {
                assert(fee.into() >= MIN_BUYBACK_POOL_FEE_BPS * Q128 / 10000, Errors::BAD_FEE);
                // H-3: a buyback must be able to move the price at all with the platform fee at 0 (it can be lowered)
                assert(safe_impact_sqrt_bps(fee.into(), 0, tax_bps, buyback_bps) > 0, Errors::BAD_FEE);
            }
            assert(tick_spacing > 0 && tick_spacing <= MAX_TICK_SPACING, Errors::BAD_POOL);
            assert(initial_tick.mag % tick_spacing == 0, Errors::BAD_POOL);
            let top = MAX_TICK / tick_spacing * tick_spacing;
            assert(initial_tick.mag < top, Errors::BAD_POOL);
            let is_token0 = token < quote;
            let (token0, token1) = if is_token0 {
                (token, quote)
            } else {
                (quote, token)
            };
            let bounds = if is_token0 {
                Bounds { lower: initial_tick, upper: i129 { mag: top, sign: false } }
            } else {
                Bounds { lower: i129 { mag: top, sign: true }, upper: initial_tick }
            };
            let pool_key = PoolKey { token0, token1, fee, tick_spacing, extension: this };
            let id = self.count.read() + 1;
            self.count.write(id);
            self.registered.write(id, true);
            self.by_token.write(token, id);
            self.position.write(id, Position { token, quote, pool_key, bounds, creator, holders_bps, tax_bps, burn_bps });
            self.platform_fee.write(id, platform_fee_bps);
            self.launch_platform_fee.write(id, platform_fee_bps);
            self.buyback_bps.write(id, buyback_bps);
            self.marketing_bps.write(id, marketing_bps);
            self.marketing_to.write(id, marketing_wallet);

            let tk = IERC20Dispatcher { contract_address: token };
            let held = tk.balance_of(this);
            self._core().initialize_pool(pool_key, initial_tick);
            let mut out = self._lock(ACT_DEPOSIT, id);
            let liquidity: u128 = Serde::deserialize(ref out).unwrap();
            let paid: u256 = Serde::deserialize(ref out).unwrap();
            assert(liquidity > 0, Errors::NO_LIQUIDITY);
            if creator != self.platform_recipient.read() {
                assert(paid * 1000 >= tk.total_supply() * 799, Errors::TOO_LITTLE);
            }
            let dust = held - paid;
            let dead: ContractAddress = DEAD.try_into().unwrap();
            InternalImpl::_send(token, dead, dust);
            // M-2: the first observation and reference = the opening price
            let open = self._core().get_pool_price(pool_key).sqrt_ratio;
            let now = get_block_timestamp();
            self.bb_obs.write(id, open);
            self.bb_obs_at.write(id, now);
            self.bb_ref.write(id, open);
            self.bb_ref_at.write(id, now);
            // v7.1: the opening price, the bid position's upper edge
            self.open_sqrt.write(id, open);
            // L-2: the token's early + public windows start now
            v7.start();
            self
                .emit(
                    Launched {
                        id,
                        token,
                        creator,
                        quote,
                        pool_fee: fee,
                        tick_spacing,
                        bounds,
                        holders_bps,
                        buyback_bps,
                        marketing_bps,
                        creator_bps,
                        marketing_wallet,
                        tax_bps,
                        burn_bps,
                        platform_fee_bps,
                        liquidity,
                        token_deposited: paid,
                        dust_burned: dust,
                    },
                );
            self._exit();
            (id, liquidity)
        }

        fn set_bid(ref self: ContractState, id: u64, depositor: ContractAddress, lower: i129) {
            let p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            // only STARKPad's own launches (creator = platform recipient) can ever have a bid depositor
            assert(p.creator == self.platform_recipient.read(), Errors::BID_PLATFORM);
            assert(self.bid_by.read(id).is_zero(), Errors::BID_SET);
            assert(!depositor.is_zero(), Errors::ZERO);
            assert(p.pool_key.token0 == p.token, Errors::BID_TOKEN0);
            let sp = p.pool_key.tick_spacing;
            let top = MAX_TICK / sp * sp;
            assert(lower.mag % sp == 0 && (!lower.sign || lower.mag <= top), Errors::BID_BOUNDS);
            assert(i129_lt(lower, p.bounds.lower), Errors::BID_BOUNDS);
            // fixed before any trade: the price is still exactly the opening price
            assert(self._core().get_pool_price(p.pool_key).sqrt_ratio == self.open_sqrt.read(id), Errors::BID_TRADED);
            self.bid_by.write(id, depositor);
            self.bid_lower.write(id, lower);
            self.emit(BidSet { id, depositor, lower, upper: p.bounds.lower });
        }

        fn add_bid(ref self: ContractState, id: u64, amount: u256) -> (u128, u256) {
            self._enter();
            let p = self._known(id);
            let by = self.bid_by.read(id);
            assert(!by.is_zero() && get_caller_address() == by, Errors::NOT_BIDDER);
            let max128: u256 = 0x7fffffffffffffffffffffffffffffff;
            assert(amount > 0 && amount <= max128, Errors::BID_AMOUNT);
            let this = get_contract_address();
            let q = IERC20Dispatcher { contract_address: p.quote };
            let before = q.balance_of(this);
            assert(q.transfer_from(by, this, amount), Errors::TRANSFER);
            assert(q.balance_of(this) == before + amount, Errors::TRANSFER);
            self.bid_offer.write(amount);
            let mut out = self._lock(ACT_BID, id);
            self.bid_offer.write(0);
            let liq: u128 = Serde::deserialize(ref out).unwrap();
            let used: u256 = Serde::deserialize(ref out).unwrap();
            let restored: bool = Serde::deserialize(ref out).unwrap();
            assert(used <= amount, Errors::BAD_DELTA);
            self.bid_liq.write(id, self.bid_liq.read(id) + liq);
            self.bid_quote.write(id, self.bid_quote.read(id) + used);
            // the rounding dust goes back: the locker keeps no depositor quote at rest
            InternalImpl::_send(p.quote, by, amount - used);
            self.emit(BidAdded { id, depositor: by, offered: amount, used, liquidity: liq, restored });
            self._exit();
            (liq, used)
        }

        fn bid(self: @ContractState, id: u64) -> BidState {
            let p = self._known(id);
            BidState {
                depositor: self.bid_by.read(id),
                lower: self.bid_lower.read(id),
                upper: p.bounds.lower,
                liquidity: self.bid_liq.read(id),
                quote_added: self.bid_quote.read(id),
                open_sqrt: self.open_sqrt.read(id),
            }
        }

        fn bid_ready(self: @ContractState, id: u64) -> bool {
            if !self.registered.read(id) || self.bid_by.read(id).is_zero() {
                return false;
            }
            let p = self.position.read(id);
            self._core().get_pool_price(p.pool_key).sqrt_ratio >= self.open_sqrt.read(id) || self.bid_liq.read(id) == 0
        }

        fn collect(ref self: ContractState, id: u64) -> (u128, u128) {
            self._enter();
            let r = self._collect(id);
            self._exit();
            r
        }

        fn buyback(ref self: ContractState, id: u64) -> (u256, u256) {
            self._enter();
            let p = self._known(id);
            assert(self.buyback_bps.read(id) > 0, Errors::NO_BUYBACK);
            let pending = self.bb_pending.read(id);
            assert(pending > 0, Errors::NOTHING);
            let now = get_block_timestamp();
            let last = self.bb_last.read(id);
            assert(last == 0 || now >= last + MIN_INTERVAL, Errors::TOO_SOON);
            let up = p.pool_key.token0 == p.token;
            let price = self._core().get_pool_price(p.pool_key).sqrt_ratio;
            // the band's reference comes from EARLIER observations only; this call's price is recorded for later
            let reference = self.bb_ref.read(id);
            self._observe(id, price, now, up);
            // a price above the band: spend nothing, keep the interval (M-2: no griefing reset)
            if !in_band(price, reference, up) {
                self.emit(BuybackArmed { id, sqrt_ratio: price, reference });
                self._exit();
                return (0, 0);
            }
            assert(self.impact_sqrt_bps(id) > 0, Errors::BAD_FEE);
            self.bb_last.write(id, now);
            // L-3: never more than a u128 per call
            let max128: u256 = 0xffffffffffffffffffffffffffffffff;
            self.bb_offer.write(if pending > max128 {
                max128
            } else {
                pending
            });
            let mut out = self._lock(ACT_BUYBACK, id);
            self.bb_offer.write(0);
            let spent: u256 = Serde::deserialize(ref out).unwrap();
            let burned: u256 = Serde::deserialize(ref out).unwrap();
            assert(spent <= pending, Errors::BAD_DELTA);
            let left = pending - spent;
            self.bb_pending.write(id, left);
            self.bb_spent.write(id, self.bb_spent.read(id) + spent);
            self.bb_burned.write(id, self.bb_burned.read(id) + burned);
            let after = self._core().get_pool_price(p.pool_key).sqrt_ratio;
            self
                .emit(
                    BoughtBack {
                        id, token: p.token, quote_spent: spent, token_burned: burned, sqrt_before: price, sqrt_after: after,
                        pending_left: left,
                    },
                );
            self._exit();
            (spent, burned)
        }

        fn claim_marketing(ref self: ContractState, id: u64) -> (u256, u256) {
            self._enter();
            let p = self._known(id);
            let q = self.mkt_owed_q.read(id);
            let t = self.mkt_owed_t.read(id);
            assert(q > 0 || t > 0, Errors::NOTHING);
            // effects first, then the two plain transfers to the fixed wallet
            self.mkt_owed_q.write(id, 0);
            self.mkt_owed_t.write(id, 0);
            let to = self.marketing_to.read(id);
            InternalImpl::_send(p.quote, to, q);
            InternalImpl::_send(p.token, to, t);
            self.emit(MarketingClaimed { id, to, quote_amount: q, token_amount: t });
            self._exit();
            (q, t)
        }

        fn marketing_owed(self: @ContractState, id: u64) -> (u256, u256) {
            (self.mkt_owed_q.read(id), self.mkt_owed_t.read(id))
        }

        fn position(self: @ContractState, id: u64) -> Position {
            self._known(id)
        }
        fn position_of_token(self: @ContractState, token: ContractAddress) -> u64 {
            self.by_token.read(token)
        }
        fn is_registered(self: @ContractState, id: u64) -> bool {
            self.registered.read(id)
        }
        fn terms(self: @ContractState, id: u64) -> FeeTermsV7 {
            let p = self._known(id);
            FeeTermsV7 {
                pool_fee: p.pool_key.fee,
                platform_fee_bps: self.platform_fee.read(id),
                launch_platform_fee_bps: self.launch_platform_fee.read(id),
                tax_bps: p.tax_bps,
                burn_bps: p.burn_bps,
                holders_bps: p.holders_bps,
                buyback_bps: self.buyback_bps.read(id),
            }
        }
        fn get_split(self: @ContractState, id: u64) -> FeeSplitV7 {
            let p = self._known(id);
            let buyback_bps = self.buyback_bps.read(id);
            let marketing_bps = self.marketing_bps.read(id);
            FeeSplitV7 {
                holders_bps: p.holders_bps,
                buyback_bps,
                marketing_bps,
                creator_bps: 10000 - p.holders_bps - buyback_bps - marketing_bps,
                marketing_wallet: self.marketing_to.read(id),
            }
        }
        fn buyback_state(self: @ContractState, id: u64) -> BuybackState {
            self._known(id);
            BuybackState {
                pending: self.bb_pending.read(id),
                last_at: self.bb_last.read(id),
                ref_sqrt: self.bb_ref.read(id),
                ref_at: self.bb_ref_at.read(id),
                total_spent: self.bb_spent.read(id),
                total_burned: self.bb_burned.read(id),
                obs_sqrt: self.bb_obs.read(id),
                obs_at: self.bb_obs_at.read(id),
            }
        }
        fn position_state(self: @ContractState, id: u64) -> (u128, u128, u128) {
            let p = self._known(id);
            let r = self
                ._core()
                .get_position_with_fees(p.pool_key, PositionKey { salt: id.into(), owner: get_contract_address(), bounds: p.bounds });
            (r.position.liquidity, r.fees0, r.fees1)
        }
        fn wiring(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress, ContractAddress) {
            (self.core.read(), self.positions.read(), self.router.read(), self.avnu.read(), self.vault.read())
        }
        fn impact_sqrt_bps(self: @ContractState, id: u64) -> u256 {
            let p = self._known(id);
            safe_impact_sqrt_bps(p.pool_key.fee.into(), self.platform_fee.read(id), p.tax_bps, self.buyback_bps.read(id))
        }
        fn platform(self: @ContractState) -> (ContractAddress, u16, u16) {
            (self.platform_recipient.read(), self.fee_min_bps.read(), self.fee_max_bps.read())
        }
        fn config(self: @ContractState) -> (ContractAddress, ClassHash) {
            (self.core.read(), self.token_class.read())
        }
        fn launch_count(self: @ContractState) -> u64 {
            self.count.read()
        }
        fn owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }
        fn pending_owner(self: @ContractState) -> ContractAddress {
            self.pending_owner.read()
        }
        fn tax_receiver(self: @ContractState, id: u64) -> ContractAddress {
            let p = self._known(id);
            self._tax_wallet(id, p.creator)
        }

        fn set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            let mut p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            assert(!new_creator.is_zero(), Errors::ZERO);
            p.creator = new_creator;
            self.position.write(id, p);
            self.emit(CreatorSet { id, creator: new_creator });
        }

        fn set_tax_receiver(ref self: ContractState, id: u64, receiver: ContractAddress) {
            let p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            self.tax_to.write(id, receiver);
            self.emit(TaxReceiverSet { id, receiver });
        }

        fn early_signer(self: @ContractState) -> felt252 {
            self.early_signer.read()
        }
        fn set_early_signer(ref self: ContractState, signer: felt252) {
            self._only_owner();
            self.early_signer.write(signer);
            self.emit(EarlySignerSet { signer });
        }

        fn set_platform_recipient(ref self: ContractState, recipient: ContractAddress) {
            self._only_owner();
            assert(!recipient.is_zero(), Errors::ZERO);
            self.platform_recipient.write(recipient);
            self.emit(PlatformRecipientSet { recipient });
        }

        fn set_fee_range(ref self: ContractState, min_bps: u16, max_bps: u16) {
            self._only_owner();
            assert(min_bps <= max_bps && max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            self.fee_min_bps.write(min_bps);
            self.fee_max_bps.write(max_bps);
            self.emit(FeeRangeSet { min_bps, max_bps });
        }

        fn lower_platform_fee(ref self: ContractState, id: u64, new_bps: u16) {
            self._only_owner();
            self._enter();
            self._known(id);
            let cur = self.platform_fee.read(id);
            assert(new_bps < cur, Errors::NOT_LOWER);
            self._collect(id);
            self.platform_fee.write(id, new_bps);
            self.emit(PlatformFeeLowered { id, from_bps: cur, to_bps: new_bps });
            self._exit();
        }

        fn transfer_ownership(ref self: ContractState, new_owner: ContractAddress) {
            self._only_owner();
            self.pending_owner.write(new_owner);
            self.emit(OwnershipProposed { owner: self.owner.read(), proposed: new_owner });
        }

        fn accept_ownership(ref self: ContractState) {
            let caller = get_caller_address();
            let pending = self.pending_owner.read();
            assert(!pending.is_zero() && caller == pending, Errors::NOT_PENDING);
            let previous = self.owner.read();
            self.owner.write(pending);
            self.pending_owner.write(Zero::zero());
            self.emit(OwnershipTransferred { previous, new_owner: pending });
        }
    }

    #[abi(embed_v0)]
    impl CoreLockerImpl of ICoreLocker<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = self._core();
            assert(get_caller_address() == core.contract_address, Errors::NOT_CORE);
            assert(self.in_lock.read(), Errors::NOT_CORE);
            let action = *data.at(0);
            let lid: u64 = (*data.at(1)).try_into().unwrap();
            let p = self.position.read(lid);
            let this = get_contract_address();
            let mut out: Array<felt252> = array![];
            let is_token0 = p.pool_key.token0 == p.token;
            if action == ACT_DEPOSIT {
                let amount = IERC20Dispatcher { contract_address: p.token }.balance_of(this);
                let price = core.get_pool_price(p.pool_key).sqrt_ratio;
                let liquidity = single_sided_liquidity(amount, price, is_token0);
                assert(liquidity > 0, Errors::NO_LIQUIDITY);
                let d = core
                    .update_position(
                        p.pool_key,
                        UpdatePositionParameters {
                            salt: lid.into(), bounds: p.bounds, liquidity_delta: i129 { mag: liquidity, sign: false },
                        },
                    );
                let (owed, other) = if is_token0 {
                    (d.amount0, d.amount1)
                } else {
                    (d.amount1, d.amount0)
                };
                assert(!owed.sign && other.mag == 0, Errors::BAD_DELTA);
                let paid: u256 = owed.mag.into();
                assert(paid <= amount, Errors::BAD_DELTA);
                if paid > 0 {
                    assert(IERC20Dispatcher { contract_address: p.token }.approve(core.contract_address, paid), Errors::TRANSFER);
                    core.pay(p.token);
                }
                liquidity.serialize(ref out);
                paid.serialize(ref out);
            } else if action == ACT_COLLECT {
                let d = core.collect_fees(p.pool_key, lid.into(), p.bounds);
                assert((d.amount0.mag == 0 || d.amount0.sign) && (d.amount1.mag == 0 || d.amount1.sign), Errors::BAD_DELTA);
                let mut f0 = d.amount0.mag;
                let mut f1 = d.amount1.mag;
                // v7.1: the bid position's fees join the same split
                if self.bid_liq.read(lid) > 0 {
                    let bb = Bounds { lower: self.bid_lower.read(lid), upper: p.bounds.lower };
                    let e = core.collect_fees(p.pool_key, lid.into() + BID_SALT_OFFSET, bb);
                    assert((e.amount0.mag == 0 || e.amount0.sign) && (e.amount1.mag == 0 || e.amount1.sign), Errors::BAD_DELTA);
                    f0 += e.amount0.mag;
                    f1 += e.amount1.mag;
                }
                if f0 > 0 {
                    core.withdraw(p.pool_key.token0, this, f0);
                }
                if f1 > 0 {
                    core.withdraw(p.pool_key.token1, this, f1);
                }
                f0.serialize(ref out);
                f1.serialize(ref out);
            } else if action == ACT_BID {
                let (liq, used, restored) = self._bid_in_lock(lid, p);
                liq.serialize(ref out);
                used.serialize(ref out);
                restored.serialize(ref out);
            } else {
                assert(action == ACT_BUYBACK, Errors::BAD_DELTA);
                let offer = self.bb_offer.read();
                assert(offer.high == 0 && offer.low > 0, Errors::NOTHING);
                let price = core.get_pool_price(p.pool_key).sqrt_ratio;
                let bps = safe_impact_sqrt_bps(p.pool_key.fee.into(), self.platform_fee.read(lid), p.tax_bps, self.buyback_bps.read(lid));
                // exact input of the quote; the limit caps this call's price move
                let d: Delta = IEkuboCoreSwapDispatcher { contract_address: core.contract_address }
                    .swap(
                        p.pool_key,
                        SwapParameters {
                            amount: i129 { mag: offer.low, sign: false },
                            is_token1: is_token0,
                            sqrt_ratio_limit: impact_limit(price, is_token0, bps),
                            skip_ahead: 0,
                        },
                    );
                let (q, t) = if is_token0 {
                    (d.amount1, d.amount0)
                } else {
                    (d.amount0, d.amount1)
                };
                // the quote is owed to core (positive), the token paid out (negative)
                assert(q.mag == 0 || !q.sign, Errors::BAD_DELTA);
                assert(t.mag == 0 || t.sign, Errors::BAD_DELTA);
                assert(q.mag <= offer.low, Errors::BAD_DELTA);
                if q.mag > 0 {
                    assert(IERC20Dispatcher { contract_address: p.quote }.approve(core.contract_address, q.mag.into()), Errors::TRANSFER);
                    core.pay(p.quote);
                }
                if t.mag > 0 {
                    core.withdraw(p.token, DEAD.try_into().unwrap(), t.mag);
                }
                let spent: u256 = q.mag.into();
                let burned: u256 = t.mag.into();
                spent.serialize(ref out);
                burned.serialize(ref out);
            }
            out.span()
        }
    }

    #[abi(embed_v0)]
    impl ExtensionImpl of IExtension<ContractState> {
        fn before_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            core::panic_with_felt252(Errors::OPEN_REFUSED);
        }
        fn before_update_position(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters) {
            if params.liquidity_delta.mag == 0 {
                return;
            }
            core::panic_with_felt252(Errors::LOCKED);
        }
        fn after_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {}
        fn before_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters) {}
        fn after_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta) {}
        fn after_update_position(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta,
        ) {}
        fn before_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds) {}
        fn after_collect_fees(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta,
        ) {}
    }
}
