//! StarkPadTokenV8: StarkPadTokenV7 (holder rewards in the quote, early-buy window, max wallet / max tx window, anti-snipe
//! buy tax with whitelist, hop detection and refund credit; launchpad/web/cairo/starkpad/src/token_v7.cairo) plus the
//! v8 owner decisions (launchpad/docs/STARKPAD_LAUNCHER_ALL_IN_ONE_SPEC.md section 8):
//!
//! * NOTHING IS BURNED AUTOMATICALLY. The v7 anti-snipe burn is gone. Every tax this token takes moves from the buyer to
//!   this contract (excluded from rewards) and is accounted in owed buckets that only ever pay out to their named
//!   destinations (`balance_of(this) == accrued + owed_* + token rewards not yet claimed`).
//! * ANTI-SNIPE PROCEEDS: `snipe_platform_bps` (stamped by the locker at `start`, platform default 5000 = 50%) go to the
//!   platform; the rest is COMMUNITY money: `flush_snipe` sends it to the destination the locker's platform config
//!   names at flush time: 0 = this token's TOKEN-denominated holder-reward stream (24 h, same rules as the quote
//!   stream), 1 = the launch treasury in the locker (out of circulation, burned only by a button press). Owner decision 2026-12-11 (spec 8.6): `snipe_creator_bps` of the community half
//!   (stamped at `start`, platform default 5000 = half of it, 0..10000) is the CREATOR's: it joins `owed_creator` at
//!   once and is paid to the tax receiver by `claim_tax` (no second platform cut; the platform already took its
//!   half). Only the rest is `owed_community` and goes to the destination above. Accepted risk: a creator earns from
//!   snipes in their own launch window.
//! * STANDING BUY TAX (changeable): `buy_tax_bps` now, a ceiling `buy_tax_max_bps` fixed at deploy (<= MAX_BUY_TAX_BPS,
//!   5%; the locker re-checks it against its platform caps and the total cost cap). The creator (the locker's current
//!   `creator_of`, so a hand-over moves the right) lowers it at once, or schedules ONE raise up to the ceiling that
//!   applies `creator_delay` seconds later (stamped by the locker at `start`, 48 h by default) and can be cancelled. It
//!   is taken on BUYS only (arrivals from the pool path, after the refund credit), never on sells or wallet transfers
//!   (I1). Inside the anti-snipe window the rate is the HIGHER of the two, never the sum; the buy-tax part of it is the
//!   creator's (as outside the window) and the excess is anti-snipe proceeds. Whitelisted addresses and declared
//!   opening legs are exempt from the anti-snipe tax only, never from the buy tax.
//! * BUY TAX MONEY: accrued as one amount; `split_tax` (anyone) splits it at the launch's CURRENT platform share of
//!   creator fees (the locker's `platform_share_of`, default 10%; the locker splits first before any change, so a change
//!   never applies to tax taken before it): platform part, then `buy_tax_mkt_bps` of the rest to the marketing wallet and
//!   the rest to the tax receiver. `claim_tax` (anyone) pays all three, in tokens.
//! * OPENING BUNDLE (spec 2.h, the bundle-pays-snipe-tax fix): the locker passes the declared opening recipients to
//!   `start` and swaps their legs in the launch transaction; while `opening_open` (set by `start`, cleared by
//!   `close_opening` before `launch` returns) those recipients take their leg free of the anti-snipe tax. The creator's
//!   v7 launch-block exemption is gone: its dev buy is an opening leg (counted in the locker's opening cap).
//! * RESERVE: an airdrop by the locker before `start` (plain transfers); the recipients are ordinary holders. There are no
//!   reserve or staking contracts (owner 2026-12-11).
//! * MARKET-CAP TIERS (max wallet / max per buy, spec 2.j option F): 0-4 rows fixed at deploy (curve v4 bounds and
//!   shapes), thresholds in the quote converted once to pool sqrt ratios. The locker's Ekubo `after_swap` forwards every
//!   swap's end price (`observe_price`); a tier is in force only after the market cap stayed at or above its threshold
//!   at every swap end for TIER_HOLD_SECS (a same-transaction or same-block push confirms nothing), ratchet up only.
//!   Every arrival at a non-system address is checked: balance <= the tier's max ('MAX_WALLET_EXCEEDED', wallet
//!   transfers included, so splitting does not help) and, on buys, delivered tokens <= its max per buy
//!   ('MAX_TX_EXCEEDED'). Sells / arrivals at system addresses and payouts by this token or the locker are never
//!   checked. The creator may only remove the rule (`open_max_wallet`).
//! * No pause, no blocklist, no mint after construction, no upgrade, no owner.

use starknet::ContractAddress;

#[starknet::interface]
pub trait IStarkPadTokenV8<TState> {
    fn reward_token(self: @TState) -> ContractAddress;
    fn locker(self: @TState) -> ContractAddress;
    fn creator(self: @TState) -> ContractAddress;
    fn launch_id(self: @TState) -> u64;
    /// (launched_at, protect_until, max_wallet, max_tx)
    fn protection(self: @TState) -> (u64, u64, u256, u256);
    fn is_excluded(self: @TState, account: ContractAddress) -> bool;
    fn eligible_supply(self: @TState) -> u256;
    fn claimable(self: @TState, account: ContractAddress) -> u256;
    fn reward_totals(self: @TState) -> (u256, u256, u256);
    fn reward_stream(self: @TState) -> (u256, u64);
    fn deposit_rewards(ref self: TState, amount: u256);
    fn claim(ref self: TState) -> u256;
    fn claim_for(ref self: TState, account: ContractAddress) -> u256;
    /// The token-denominated holder-reward stream (anti-snipe community proceeds, destination 0).
    fn claimable_tokens(self: @TState, account: ContractAddress) -> u256;
    /// (total deposited, total claimed, held back)
    fn token_reward_totals(self: @TState) -> (u256, u256, u256);
    fn token_reward_stream(self: @TState) -> (u256, u64);
    fn claim_tokens(ref self: TState) -> u256;
    fn claim_tokens_for(ref self: TState, account: ContractAddress) -> u256;
    fn early(self: @TState) -> (u64, felt252, u256, u256, u256);
    fn early_left(self: @TState, account: ContractAddress) -> u256;
    fn early_message_hash(self: @TState, buyer: ContractAddress, max_amount: u256, deadline: u64) -> u256;
    fn early_register(ref self: TState, max_amount: u256, deadline: u64, r: u256, s: u256, y_parity: bool);
    fn early_config(self: @TState) -> (u64, felt252, u256, u256);
    /// (core, positions, router)
    fn wiring(self: @TState) -> (ContractAddress, ContractAddress, ContractAddress);
    fn pass_through(self: @TState) -> Array<ContractAddress>;
    fn is_exempt(self: @TState, account: ContractAddress) -> bool;
    /// The locker only, once, in `launch`: windows start now; the stamped platform terms; the opening recipients;
    /// the pool's opening sqrt ratio (the starting tier). Returns true when the market-cap tiers are live (the locker
    /// then forwards every swap's price to `observe_price`).
    fn start(
        ref self: TState, id: u64, creator_delay: u64, snipe_platform_bps: u16, snipe_creator_bps: u16,
        fee_wallet: ContractAddress, opening: Span<ContractAddress>, open_sqrt: u256,
    ) -> bool;
    /// The locker only, at the end of `launch`: the opening exemption ends.
    fn close_opening(ref self: TState);
    fn is_opening(self: @TState, account: ContractAddress) -> bool;
    /// (bps at the open, window secs, opens_at, ends_at)
    fn snipe_tax(self: @TState) -> (u16, u64, u64, u64);
    fn snipe_rate_now(self: @TState) -> u16;
    fn snipe_rate_at(self: @TState, timestamp: u64) -> u16;
    /// The platform's share of anti-snipe proceeds, stamped at `start`.
    fn snipe_platform_bps(self: @TState) -> u16;
    /// The creator's share of the anti-snipe community half (the rest of the tax after the platform), stamped at `start`.
    fn snipe_creator_bps(self: @TState) -> u16;
    fn is_tax_free(self: @TState, account: ContractAddress) -> bool;
    fn snipe_whitelist(self: @TState) -> Array<ContractAddress>;
    fn snipe_fee_wallet(self: @TState) -> ContractAddress;
    /// What a buy of `gross` from the pool path to `account` nets now: (net, tax, anti-snipe bps, buy tax bps).
    fn tax_quote(self: @TState, account: ContractAddress, gross: u256) -> (u256, u256, u16, u16);
    /// (bps in force now, ceiling, marketing part of the creator side, pending bps, pending effective_at, delay)
    fn buy_tax(self: @TState) -> (u16, u16, u16, u16, u64, u64);
    fn lower_buy_tax(ref self: TState, bps: u16);
    fn schedule_buy_tax(ref self: TState, bps: u16);
    fn cancel_buy_tax(ref self: TState);
    fn apply_buy_tax(ref self: TState);
    /// (buy tax not split yet, platform owed, creator owed, marketing owed, anti-snipe community owed), in tokens.
    fn owed(self: @TState) -> (u256, u256, u256, u256, u256);
    /// Splits the accrued buy tax at the launch's current platform share. Anyone.
    fn split_tax(ref self: TState);
    /// Splits, then pays the platform, the tax receiver and the marketing wallet. Anyone. Returns what each got.
    fn claim_tax(ref self: TState) -> (u256, u256, u256);
    /// Sends the anti-snipe community proceeds to the platform config's destination now. Anyone. Returns (amount, dest).
    fn flush_snipe(ref self: TState) -> (u256, u8);
    /// MARKET-CAP TIERS. The locker only, from its Ekubo `after_swap` (every swap of this token's pool not made by the
    /// locker itself): the pool's sqrt ratio after the swap. Confirms a matured tier, then records for each higher tier
    /// when the market cap went at or above its threshold (cleared when a swap ends below). Returns false once the rule
    /// is off for good (removed, or the last tier is the open one): the locker stops calling.
    fn observe_price(ref self: TState, sqrt_ratio: u256) -> bool;
    /// The launch's current creator removes the rule for good (loosening only).
    fn open_max_wallet(ref self: TState);
    fn max_wallet_tiers(self: @TState) -> Array<WalletTier>;
    /// The rule as it applies to a transfer landing now (matured confirmations included). `mcap` = at the last swap.
    fn max_wallet_status(self: @TState) -> MaxWalletStatus;
    /// (MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, TIER_HOLD_SECS)
    fn max_wallet_limits(self: @TState) -> (u8, u16, u64);
}

/// One max-wallet row, as curve v4: from `from_mcap` (market cap in the quote's base units, fixed at deploy) up, a
/// wallet may hold at most `max_bps` of supply (10000 = no limit) and one buy may deliver at most `max_tx_bps`
/// (0 = the same as `max_bps`).
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct WalletTier {
    pub from_mcap: u256,
    pub max_bps: u16,
    pub max_tx_bps: u16,
}

/// `max_wallet_status`, the curve v4 shape: `tiers` 0 = no rule. `max_tokens` 0 = no limit now. `pending_tier` 0 =
/// none, else a higher tier whose hold is running, confirming at `pending_at` if the market cap stays at or above it.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct MaxWalletStatus {
    pub tiers: u8,
    pub tier: u8,
    pub max_bps: u16,
    pub max_tokens: u256,
    pub mcap: u256,
    pub pending_tier: u8,
    pub pending_at: u64,
    pub pending_max_tokens: u256,
    pub removed: bool,
    pub max_tx_bps: u16,
    pub max_tx_tokens: u256,
    pub pending_max_tx_tokens: u256,
}

pub const MAX_WALLET_TIERS: u8 = 4;
/// 0.5% of supply: the tightest tier a launch may set.
pub const MIN_WALLET_TIER_BPS: u16 = 50;
/// How long the market cap must stay at or above a threshold (at every swap end) before its tier is in force.
pub const TIER_HOLD_SECS: u64 = 120;
const MW_Q128: u256 = 0x100000000000000000000000000000000;
const MW_Q64: u256 = 0x10000000000000000;
const U256_MAX: u256 = 0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff;

/// The pool sqrt ratio (Ekubo X128) at which the market cap (the token's price in the quote x `supply`) is `mcap`.
/// Token0: price = (sqrt / 2^128)^2, so sqrt = sqrt(mcap * 2^128 / supply) * 2^64; token1: price = (2^128 / sqrt)^2.
/// Needs mcap, supply < 2^128 (checked at deploy).
pub fn mcap_sqrt(mcap: u256, supply: u256, is_token0: bool) -> u256 {
    let r: u256 = if is_token0 {
        mcap * MW_Q128 / supply
    } else {
        supply * MW_Q128 / mcap
    };
    let s: u128 = core::num::traits::Sqrt::sqrt(r);
    let su: u256 = s.into();
    su * MW_Q64
}

/// The market cap at `sqrt` is at or above the threshold whose sqrt ratio is `thr`.
pub fn mcap_at_or_above(sqrt: u256, thr: u256, is_token0: bool) -> bool {
    if is_token0 {
        sqrt >= thr
    } else {
        sqrt <= thr
    }
}

/// The market cap at a pool sqrt ratio (saturates at the u256 max; 0 = unknown). Views only.
pub fn mcap_of(sqrt: u256, supply: u256, is_token0: bool) -> u256 {
    if sqrt == 0 {
        return 0;
    }
    if is_token0 {
        let w: core::integer::u512 = core::num::traits::WideMul::wide_mul(sqrt, supply);
        if w.limb3 != 0 {
            return U256_MAX;
        }
        let x = u256 { low: w.limb1, high: w.limb2 };
        let v: core::integer::u512 = core::num::traits::WideMul::wide_mul(x, sqrt);
        if v.limb3 != 0 {
            return U256_MAX;
        }
        u256 { low: v.limb1, high: v.limb2 }
    } else {
        if supply.high != 0 {
            return U256_MAX;
        }
        let y = supply * MW_Q128 / sqrt;
        if y.high != 0 {
            return U256_MAX;
        }
        y * MW_Q128 / sqrt
    }
}

/// What the token reads from its locker (StarkPadLockerV8).
#[starknet::interface]
pub trait IStarkPadV8Locker<TState> {
    /// (core, positions, router, avnu_exchange, vault)
    fn wiring_v8(self: @TState) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress, ContractAddress);
    /// (platform recipient, fee min bps, fee max bps)
    fn platform(self: @TState) -> (ContractAddress, u16, u16);
    fn creator_of(self: @TState, id: u64) -> ContractAddress;
    fn tax_receiver(self: @TState, id: u64) -> ContractAddress;
    fn marketing_wallet(self: @TState, id: u64) -> ContractAddress;
    fn platform_share_of(self: @TState, id: u64) -> u16;
    fn snipe_dest(self: @TState) -> u8;
    fn credit_treasury(ref self: TState, id: u64, amount: u256);
}

pub const MAX_SNIPE_BPS: u16 = 9000;
pub const MAX_SNIPE_SECS: u64 = 300;
pub const MAX_SNIPE_WHITELIST: u32 = 50;
/// The standing buy tax hard cap (5%).
pub const MAX_BUY_TAX_BPS: u16 = 500;
pub const MAX_OPENING_LEGS: u32 = 100;
pub const HOP_SWAP: u8 = 1;
pub const HOP_RELAY: u8 = 2;
pub const DEST_HOLDERS: u8 = 0;
pub const DEST_TREASURY: u8 = 1;
pub const EARLY_TAG: felt252 = 'STARKPAD_EARLY_V1';
pub const MAX_EARLY_SECS: u64 = 600;
pub const MAX_EARLY_CAP_BPS: u16 = 100;
pub const MAX_EARLY_WALLET_BPS: u16 = 50;

/// The anti-snipe rate at `now` (bps), as v7: linear from `snipe_bps` at `opens_at` to 0 at `opens_at + snipe_secs`.
pub fn snipe_rate_bps(snipe_bps: u16, snipe_secs: u64, opens_at: u64, now: u64) -> u16 {
    if snipe_bps == 0 || snipe_secs == 0 || opens_at == 0 || now < opens_at {
        return 0;
    }
    let ends_at = opens_at + snipe_secs;
    if now >= ends_at {
        return 0;
    }
    let left: u256 = (ends_at - now).into();
    let bps: u256 = snipe_bps.into() * left / snipe_secs.into();
    bps.try_into().unwrap()
}

/// The tax on a buy of `gross` at `rate_bps`: gross - floor(gross * (10000 - rate) / 10000) (rounded up, as v7).
pub fn tax_of(gross: u256, rate_bps: u16) -> u256 {
    if rate_bps == 0 {
        return 0;
    }
    let keep: u256 = (10000_u16 - rate_bps).into();
    gross - gross * keep / 10000
}

/// How a buy's `tax` (taken at max(snipe, buy)) splits: (buy-tax part, anti-snipe part). The buy-tax part is
/// floor(tax * buy / total); the anti-snipe part is the rest. When the buy tax is the higher rate it is all buy tax.
pub fn tax_parts(tax: u256, snipe_bps: u16, buy_bps: u16) -> (u256, u256) {
    if buy_bps >= snipe_bps {
        return (tax, 0);
    }
    let b = tax * buy_bps.into() / snipe_bps.into();
    (b, tax - b)
}

/// The buy tax and launch guard in ONE storage slot (the transfer hot path reads it once).
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct TaxGuard {
    /// The later of protect_until and the anti-snipe window's end; 0 until `start`.
    pub guard_until: u64,
    pub bps: u16,
    pub max: u16,
    pub mkt: u16,
    pub pending: u16,
    pub pending_at: u64,
}

const S16: u256 = 0x10000;
const S64: u256 = 0x10000000000000000;

pub impl TaxGuardPacking of starknet::storage_access::StorePacking<TaxGuard, felt252> {
    fn pack(value: TaxGuard) -> felt252 {
        let mut v: u256 = value.pending_at.into();
        v = v * S16 + value.pending.into();
        v = v * S16 + value.mkt.into();
        v = v * S16 + value.max.into();
        v = v * S16 + value.bps.into();
        v = v * S64 + value.guard_until.into();
        v.try_into().unwrap()
    }
    fn unpack(value: felt252) -> TaxGuard {
        let mut v: u256 = value.into();
        let guard_until: u64 = (v % S64).try_into().unwrap();
        v = v / S64;
        let bps: u16 = (v % S16).try_into().unwrap();
        v = v / S16;
        let max: u16 = (v % S16).try_into().unwrap();
        v = v / S16;
        let mkt: u16 = (v % S16).try_into().unwrap();
        v = v / S16;
        let pending: u16 = (v % S16).try_into().unwrap();
        v = v / S16;
        let pending_at: u64 = v.try_into().unwrap();
        TaxGuard { guard_until, bps, max, mkt, pending, pending_at }
    }
}

/// The buy tax rate in force at `now` (a scheduled raise applies from its effective time, lazily).
pub fn buy_rate_at(g: TaxGuard, now: u64) -> u16 {
    if g.pending_at != 0 && now >= g.pending_at {
        g.pending
    } else {
        g.bps
    }
}

#[starknet::contract]
pub mod StarkPadTokenV8 {
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component};
    use starknet::eth_signature::is_eth_signature_valid;
    use starknet::secp256_trait::Signature;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{
        ContractAddress, EthAddress, get_block_number, get_block_timestamp, get_caller_address, get_contract_address,
        get_tx_info,
    };
    use super::{
        DEST_TREASURY, EARLY_TAG, HOP_RELAY, HOP_SWAP, IStarkPadV8LockerDispatcher, IStarkPadV8LockerDispatcherTrait,
        MAX_BUY_TAX_BPS, MAX_EARLY_CAP_BPS, MAX_EARLY_SECS, MAX_EARLY_WALLET_BPS, MAX_OPENING_LEGS, MAX_SNIPE_BPS,
        MAX_SNIPE_SECS, MAX_SNIPE_WHITELIST, MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, MaxWalletStatus, TIER_HOLD_SECS,
        TaxGuard, WalletTier, buy_rate_at, mcap_at_or_above, mcap_of, mcap_sqrt, snipe_rate_bps, tax_of, tax_parts,
    };

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    #[abi(embed_v0)]
    impl ERC20MixinImpl = ERC20Component::ERC20MixinImpl<ContractState>;
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    const MAG: u256 = 0x100000000000000000000000000000000;
    const MAX_PROTECT_SECS: u64 = 3600;
    pub const REWARD_PERIOD: u64 = 86400;
    const DEAD: felt252 = 0xdead;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        avnu: ContractAddress,
        vault: ContractAddress,
        launch_id: u64,
        launched_at: u64,
        early_secs: u64,
        protect_secs: u64,
        protect_until: u64,
        max_wallet: u256,
        max_tx: u256,
        exempt_to: Map<ContractAddress, bool>,
        buy_block: Map<ContractAddress, u64>,
        bought_in_block: Map<ContractAddress, u256>,
        excluded: Map<ContractAddress, bool>,
        eligible_supply: u256,
        // the quote reward stream (v7)
        per_share: u256,
        paid_per_share: Map<ContractAddress, u256>,
        pending: Map<ContractAddress, u256>,
        reward_rate: u256,
        period_finish: u64,
        last_update: u64,
        deposited: u256,
        claimed: u256,
        unshared: u256,
        // the token reward stream (v8: anti-snipe community proceeds, destination 0)
        t_per_share: u256,
        t_paid: Map<ContractAddress, u256>,
        t_pending: Map<ContractAddress, u256>,
        t_rate: u256,
        t_finish: u64,
        t_last: u64,
        t_deposited: u256,
        t_claimed: u256,
        t_unshared: u256,
        early_until: u64,
        early_signer: felt252,
        early_cap: u256,
        early_used: u256,
        early_wallet_max: u256,
        early_allow: Map<ContractAddress, u256>,
        early_registered: Map<ContractAddress, bool>,
        snipe_bps: u16,
        snipe_secs: u64,
        snipe_opens: u64,
        snipe_ends: u64,
        snipe_platform_bps: u16,
        snipe_creator_bps: u16,
        /// The buy tax and the guard, one slot.
        tg: TaxGuard,
        creator_delay: u64,
        hop: Map<ContractAddress, u8>,
        /// Whitelisted at launch (anti-snipe tax only).
        snipe_free: Map<ContractAddress, bool>,
        snipe_list: Map<u32, ContractAddress>,
        snipe_list_len: u32,
        /// Never taxed as a recipient (either tax): locker, 0xdead, this token, fee wallet.
        free_to: Map<ContractAddress, bool>,
        snipe_fee_wallet: ContractAddress,
        opening: Map<ContractAddress, bool>,
        opening_open: bool,
        credit_tx: Map<ContractAddress, felt252>,
        credit: Map<ContractAddress, u256>,
        /// Buy tax taken and not split yet; then the owed buckets (all held by this contract, in tokens).
        tax_accrued: u256,
        owed_platform: u256,
        owed_creator: u256,
        owed_marketing: u256,
        owed_community: u256,
        // market-cap tiers (pool launches): rows fixed at deploy, the confirmed tier, hold starts, the last swap price
        mw_n: u8,
        mw_tier: u8,
        mw_live: bool,
        mw_removed: bool,
        mw_from: Map<u8, u256>,
        mw_bps: Map<u8, u16>,
        mw_tx: Map<u8, u16>,
        mw_thr: Map<u8, u256>,
        mw_since: Map<u8, u64>,
        mw_sqrt: u256,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
        RewardsDeposited: RewardsDeposited,
        RewardsClaimed: RewardsClaimed,
        TokenRewardsDeposited: TokenRewardsDeposited,
        TokenRewardsClaimed: TokenRewardsClaimed,
        EarlyRegistered: EarlyRegistered,
        Taxed: Taxed,
        SnipeTaxScheduled: SnipeTaxScheduled,
        BuyTaxLowered: BuyTaxLowered,
        BuyTaxScheduled: BuyTaxScheduled,
        BuyTaxApplied: BuyTaxApplied,
        BuyTaxCancelled: BuyTaxCancelled,
        TaxSplit: TaxSplit,
        TaxClaimed: TaxClaimed,
        SnipeFlushed: SnipeFlushed,
        OpeningClosed: OpeningClosed,
        MaxWalletSet: MaxWalletSet,
        MaxWalletTier: MaxWalletTier,
        MaxWalletOpened: MaxWalletOpened,
    }

    /// The tiers went live at `start`; `tier` = the tier at the opening price.
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletSet {
        pub tiers: u8,
        pub tier: u8,
    }

    /// A higher tier is in force from now on (the market cap held its threshold for TIER_HOLD_SECS).
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletTier {
        pub tier: u8,
        pub max_bps: u16,
        pub max_tx_bps: u16,
        pub since: u64,
    }

    /// The creator removed the rule.
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletOpened {
        pub by: ContractAddress,
    }

    /// A taxed buy: `buyer` received `gross` from the pool path; `tax` moved to this contract (`buy_part` buy tax,
    /// `snipe_part` anti-snipe proceeds, `snipe_platform` of it the platform's, `snipe_creator` the creator's, the rest
    /// community); `refund` was untaxed credit.
    #[derive(Drop, starknet::Event)]
    pub struct Taxed {
        #[key]
        pub buyer: ContractAddress,
        pub gross: u256,
        pub tax: u256,
        pub snipe_bps: u16,
        pub buy_bps: u16,
        pub refund: u256,
        pub buy_part: u256,
        pub snipe_part: u256,
        pub snipe_platform: u256,
        pub snipe_creator: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SnipeTaxScheduled {
        pub bps: u16,
        pub secs: u64,
        pub opens_at: u64,
        pub ends_at: u64,
        pub fee_wallet: ContractAddress,
        pub platform_bps: u16,
        pub creator_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuyTaxLowered {
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuyTaxScheduled {
        pub from_bps: u16,
        pub to_bps: u16,
        pub effective_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuyTaxApplied {
        pub bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuyTaxCancelled {
        pub bps: u16,
        pub effective_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TaxSplit {
        pub amount: u256,
        pub share_bps: u16,
        pub platform: u256,
        pub creator: u256,
        pub marketing: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TaxClaimed {
        pub platform_to: ContractAddress,
        pub platform: u256,
        pub creator_to: ContractAddress,
        pub creator: u256,
        pub marketing_to: ContractAddress,
        pub marketing: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SnipeFlushed {
        pub amount: u256,
        pub dest: u8,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OpeningClosed {}

    #[derive(Drop, starknet::Event)]
    pub struct EarlyRegistered {
        #[key]
        pub buyer: ContractAddress,
        pub max_amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RewardsDeposited {
        #[key]
        pub from: ContractAddress,
        pub amount: u256,
        pub period_finish: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RewardsClaimed {
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TokenRewardsDeposited {
        pub amount: u256,
        pub period_finish: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TokenRewardsClaimed {
        #[key]
        pub account: ContractAddress,
        pub amount: u256,
    }

    pub mod Errors {
        pub const MAX_TX: felt252 = 'StarkPad: max buy at launch';
        pub const MAX_WALLET: felt252 = 'StarkPad: max wallet at launch';
        pub const BAD_PROTECTION: felt252 = 'StarkPad: bad protection';
        pub const ZERO: felt252 = 'StarkPad: zero address';
        pub const REWARD_TRANSFER: felt252 = 'StarkPad: reward transfer';
        pub const BAD_EARLY: felt252 = 'StarkPad: bad early window';
        pub const EARLY_ONLY: felt252 = 'StarkPad: early buyers only';
        pub const EARLY_CAP: felt252 = 'StarkPad: early cap reached';
        pub const EARLY_CLOSED: felt252 = 'StarkPad: early window closed';
        pub const EARLY_EXPIRED: felt252 = 'StarkPad: permit expired';
        pub const EARLY_USED: felt252 = 'StarkPad: permit already used';
        pub const EARLY_SIG: felt252 = 'StarkPad: bad early permit';
        pub const EARLY_WALLET: felt252 = 'StarkPad: over early wallet cap';
        pub const NOT_LOCKER: felt252 = 'StarkPad: only the locker';
        pub const NOT_CREATOR: felt252 = 'StarkPad: only the creator';
        pub const STARTED: felt252 = 'StarkPad: already started';
        pub const NOT_STARTED: felt252 = 'StarkPad: not started';
        pub const BAD_SNIPE: felt252 = 'StarkPad: bad snipe tax';
        pub const BAD_SNIPE_LIST: felt252 = 'StarkPad: bad snipe whitelist';
        pub const BAD_BUY_TAX: felt252 = 'StarkPad: bad buy tax';
        pub const NOT_LOWER: felt252 = 'StarkPad: buy tax not lower';
        pub const NOT_RAISE: felt252 = 'StarkPad: raise over ceiling';
        pub const PENDING: felt252 = 'StarkPad: raise already pending';
        pub const NO_PENDING: felt252 = 'StarkPad: no pending raise';
        pub const BAD_OPENING: felt252 = 'StarkPad: bad opening leg';
        pub const BAD_SHARE: felt252 = 'StarkPad: bad platform share';
    }

    /// v7's arguments plus the standing buy tax: `buy_tax_bps` now, `buy_tax_max_bps` its ceiling (both 0 = off,
    /// ceiling <= 5%), `buy_tax_mkt_bps` the marketing wallet's part of the creator side (0..10000).
    #[constructor]
    fn constructor(
        ref self: ContractState,
        name: ByteArray,
        symbol: ByteArray,
        supply: u256,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        protect_secs: u64,
        max_wallet_bps: u16,
        max_tx_bps: u16,
        early_secs: u64,
        early_signer: felt252,
        early_cap_bps: u16,
        early_wallet_bps: u16,
        snipe_bps: u16,
        snipe_secs: u64,
        snipe_whitelist: Span<ContractAddress>,
        buy_tax_bps: u16,
        buy_tax_max_bps: u16,
        buy_tax_mkt_bps: u16,
        max_wallet_tiers: Span<WalletTier>,
    ) {
        assert(!creator.is_zero() && !reward_token.is_zero() && !locker.is_zero(), Errors::ZERO);
        let (core, positions, router, avnu, vault) = IStarkPadV8LockerDispatcher {
            contract_address: locker,
        }
            .wiring_v8();
        assert(!core.is_zero() && !positions.is_zero() && !router.is_zero(), Errors::ZERO);
        assert(protect_secs <= MAX_PROTECT_SECS, Errors::BAD_PROTECTION);
        if protect_secs > 0 {
            assert(max_wallet_bps >= 1 && max_wallet_bps <= 10000, Errors::BAD_PROTECTION);
            assert(max_tx_bps >= 1 && max_tx_bps <= max_wallet_bps, Errors::BAD_PROTECTION);
        }
        self.erc20.initializer(name, symbol);
        self.creator.write(creator);
        self.reward_token.write(reward_token);
        self.locker.write(locker);
        self.core.write(core);
        self.positions.write(positions);
        self.router.write(router);
        self.avnu.write(avnu);
        self.vault.write(vault);
        assert(early_secs <= MAX_EARLY_SECS, Errors::BAD_EARLY);
        if early_secs > 0 {
            let signer: Option<EthAddress> = early_signer.try_into();
            assert(early_signer != 0 && signer.is_some(), Errors::BAD_EARLY);
            assert(early_cap_bps >= 1 && early_cap_bps <= MAX_EARLY_CAP_BPS, Errors::BAD_EARLY);
            assert(early_wallet_bps >= 1 && early_wallet_bps <= early_cap_bps, Errors::BAD_EARLY);
            assert(early_wallet_bps <= MAX_EARLY_WALLET_BPS, Errors::BAD_EARLY);
            self.early_signer.write(early_signer);
            self.early_cap.write(supply * early_cap_bps.into() / 10000);
            self.early_wallet_max.write(supply * early_wallet_bps.into() / 10000);
        }
        self.early_secs.write(early_secs);
        self.protect_secs.write(protect_secs);
        self.last_update.write(get_block_timestamp());
        self.max_wallet.write(supply * max_wallet_bps.into() / 10000);
        self.max_tx.write(supply * max_tx_bps.into() / 10000);
        let this = get_contract_address();
        let dead: ContractAddress = DEAD.try_into().unwrap();
        // Holding but never earning.
        for a in array![core, positions, router, locker, dead, this] {
            self.excluded.write(a, true);
        }
        for a in array![avnu, vault] {
            if !a.is_zero() {
                self.excluded.write(a, true);
                self.exempt_to.write(a, true);
            }
        }
        // Never taxed as a recipient.
        for a in array![locker, dead, this] {
            if !a.is_zero() {
                self.free_to.write(a, true);
            }
        }
        for a in array![positions, vault] {
            if !a.is_zero() {
                self.hop.write(a, HOP_RELAY);
            }
        }
        for a in array![core, router, avnu] {
            if !a.is_zero() {
                self.hop.write(a, HOP_SWAP);
            }
        }
        assert(snipe_bps <= MAX_SNIPE_BPS && snipe_secs <= MAX_SNIPE_SECS, Errors::BAD_SNIPE);
        assert((snipe_bps == 0) == (snipe_secs == 0), Errors::BAD_SNIPE);
        assert(snipe_whitelist.len() <= MAX_SNIPE_WHITELIST, Errors::BAD_SNIPE_LIST);
        assert(snipe_bps > 0 || snipe_whitelist.len() == 0, Errors::BAD_SNIPE_LIST);
        self.snipe_bps.write(snipe_bps);
        self.snipe_secs.write(snipe_secs);
        let mut n: u32 = 0;
        for a in snipe_whitelist {
            let a = *a;
            assert(!a.is_zero() && a != creator && !self.free_to.read(a) && self.hop.read(a) == 0, Errors::BAD_SNIPE_LIST);
            assert(!self.snipe_free.read(a), Errors::BAD_SNIPE_LIST); // duplicates refused (spec 2.f)
            self.snipe_free.write(a, true);
            self.snipe_list.write(n, a);
            n += 1;
        }
        self.snipe_list_len.write(n);
        // The standing buy tax: ceiling <= 5%, now <= ceiling, marketing part a share.
        assert(buy_tax_max_bps <= MAX_BUY_TAX_BPS && buy_tax_bps <= buy_tax_max_bps, Errors::BAD_BUY_TAX);
        assert(buy_tax_mkt_bps <= 10000, Errors::BAD_BUY_TAX);
        assert(buy_tax_max_bps > 0 || buy_tax_mkt_bps == 0, Errors::BAD_BUY_TAX);
        self
            .tg
            .write(
                TaxGuard {
                    guard_until: 0, bps: buy_tax_bps, max: buy_tax_max_bps, mkt: buy_tax_mkt_bps, pending: 0, pending_at: 0,
                },
            );
        // market-cap tiers (curve v4 bounds): 0-4 rows, first from 0, thresholds strictly increasing (< 2^128),
        // each max 0.5%..100%, max per buy 0 or 0.5%..its max. Thresholds become pool sqrt ratios here, once.
        assert(max_wallet_tiers.len() <= MAX_WALLET_TIERS.into(), 'MAX_WALLET_TIERS');
        let is0 = get_contract_address() < reward_token;
        let mut k: u8 = 0;
        let mut prev: u256 = 0;
        for row in max_wallet_tiers {
            let r = *row;
            assert(r.max_bps >= MIN_WALLET_TIER_BPS && r.max_bps <= 10000, 'MAX_WALLET_BPS');
            assert(r.max_tx_bps == 0 || (r.max_tx_bps >= MIN_WALLET_TIER_BPS && r.max_tx_bps <= r.max_bps), 'MAX_TX_BPS');
            if k == 0 {
                assert(r.from_mcap == 0 && supply.high == 0 && supply > 0, 'MAX_WALLET_FROM');
            } else {
                assert(r.from_mcap > prev && r.from_mcap.high == 0, 'MAX_WALLET_FROM');
                self.mw_thr.write(k, mcap_sqrt(r.from_mcap, supply, is0));
            }
            self.mw_from.write(k, r.from_mcap);
            self.mw_bps.write(k, r.max_bps);
            self.mw_tx.write(k, r.max_tx_bps);
            prev = r.from_mcap;
            k += 1;
        }
        self.mw_n.write(k);
        self.erc20.mint(creator, supply);
    }

    impl ERC20HooksImpl of ERC20Component::ERC20HooksTrait<ContractState> {
        fn before_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            c._update();
            let tps = c._update_t();
            if !from.is_zero() {
                c._settle(from);
                c._settle_t(from, tps);
            }
            if !recipient.is_zero() {
                c._settle(recipient);
                c._settle_t(recipient, tps);
            }
        }

        fn after_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            let from_counts = !from.is_zero() && !c.excluded.read(from);
            let to_counts = !recipient.is_zero() && !c.excluded.read(recipient);
            if from_counts && !to_counts {
                c.eligible_supply.write(c.eligible_supply.read() - amount);
            } else if to_counts && !from_counts {
                c.eligible_supply.write(c.eligible_supply.read() + amount);
            }
            c._guard(from, recipient, amount);
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        // ---------- the quote stream (v7, unchanged) ----------
        fn _accrued(self: @ContractState) -> (u256, u256) {
            let finish = self.period_finish.read();
            let last = self.last_update.read();
            let now = get_block_timestamp();
            let end = if now < finish {
                now
            } else {
                finish
            };
            let per_share = self.per_share.read();
            let unshared = self.unshared.read();
            if end <= last {
                return (per_share, unshared);
            }
            let streamed = (end - last).into() * self.reward_rate.read();
            let eligible = self.eligible_supply.read();
            if eligible == 0 {
                (per_share, unshared + streamed / MAG)
            } else {
                (per_share + streamed / eligible, unshared)
            }
        }

        fn _update(ref self: ContractState) {
            let (per_share, unshared) = self._accrued();
            self.per_share.write(per_share);
            self.unshared.write(unshared);
            let now = get_block_timestamp();
            if now > self.last_update.read() {
                self.last_update.write(now);
            }
        }

        fn _earned(self: @ContractState, account: ContractAddress, per_share: u256) -> u256 {
            if self.excluded.read(account) {
                return 0;
            }
            let delta = per_share - self.paid_per_share.read(account);
            if delta == 0 {
                return 0;
            }
            delta * self.erc20.ERC20_balances.read(account) / MAG
        }

        fn _settle(ref self: ContractState, account: ContractAddress) {
            let per_share = self.per_share.read();
            let owed = self._earned(account, per_share);
            if owed > 0 {
                self.pending.write(account, self.pending.read(account) + owed);
            }
            self.paid_per_share.write(account, per_share);
        }

        // ---------- the token stream (v8; same rules, its own state; idle until the first deposit) ----------
        fn _accrued_t(self: @ContractState) -> (u256, u256) {
            let finish = self.t_finish.read();
            let per_share = self.t_per_share.read();
            let unshared = self.t_unshared.read();
            if finish == 0 {
                return (per_share, unshared);
            }
            let last = self.t_last.read();
            let now = get_block_timestamp();
            let end = if now < finish {
                now
            } else {
                finish
            };
            if end <= last {
                return (per_share, unshared);
            }
            let streamed = (end - last).into() * self.t_rate.read();
            let eligible = self.eligible_supply.read();
            if eligible == 0 {
                (per_share, unshared + streamed / MAG)
            } else {
                (per_share + streamed / eligible, unshared)
            }
        }

        /// Brings the token stream up to date; returns its per-share value.
        fn _update_t(ref self: ContractState) -> u256 {
            let finish = self.t_finish.read();
            if finish == 0 {
                return 0;
            }
            let last = self.t_last.read();
            let now = get_block_timestamp();
            if now <= last || last >= finish {
                return self.t_per_share.read();
            }
            let (per_share, unshared) = self._accrued_t();
            self.t_per_share.write(per_share);
            self.t_unshared.write(unshared);
            self.t_last.write(now);
            per_share
        }

        fn _earned_t(self: @ContractState, account: ContractAddress, per_share: u256) -> u256 {
            if per_share == 0 || self.excluded.read(account) {
                return 0;
            }
            let delta = per_share - self.t_paid.read(account);
            if delta == 0 {
                return 0;
            }
            delta * self.erc20.ERC20_balances.read(account) / MAG
        }

        fn _settle_t(ref self: ContractState, account: ContractAddress, per_share: u256) {
            if per_share == 0 {
                return;
            }
            let paid = self.t_paid.read(account);
            if paid == per_share {
                return;
            }
            if !self.excluded.read(account) {
                let owed = (per_share - paid) * self.erc20.ERC20_balances.read(account) / MAG;
                if owed > 0 {
                    self.t_pending.write(account, self.t_pending.read(account) + owed);
                }
            }
            self.t_paid.write(account, per_share);
        }

        /// A new token stream of `amount` (already held by this contract), as `deposit_rewards` does for the quote.
        fn _deposit_t(ref self: ContractState, amount: u256) {
            if amount == 0 {
                return;
            }
            let now = get_block_timestamp();
            if self.t_finish.read() == 0 {
                self.t_last.write(now);
            }
            // bring the stream up to now on the current balances (finish may be 0: first deposit)
            let (per_share, unshared) = self._accrued_t();
            self.t_per_share.write(per_share);
            self.t_last.write(now);
            self.t_deposited.write(self.t_deposited.read() + amount);
            let finish = self.t_finish.read();
            let leftover = if now < finish {
                (finish - now).into() * self.t_rate.read()
            } else {
                0
            };
            let total = amount * MAG + leftover + unshared * MAG;
            self.t_unshared.write(0);
            let stretch: u64 = (REWARD_PERIOD.into() * amount * MAG / total).try_into().unwrap();
            let mut new_finish = now + stretch;
            if new_finish < finish {
                new_finish = finish;
            }
            if new_finish <= now {
                new_finish = now + 1;
            }
            self.t_rate.write(total / (new_finish - now).into());
            self.t_finish.write(new_finish);
            self.emit(TokenRewardsDeposited { amount, period_finish: new_finish });
        }

        fn _pay(ref self: ContractState, account: ContractAddress) -> u256 {
            self._update();
            self._settle(account);
            let amount = self.pending.read(account);
            if amount == 0 {
                return 0;
            }
            self.pending.write(account, 0);
            self.claimed.write(self.claimed.read() + amount);
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }.transfer(account, amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.emit(RewardsClaimed { account, amount });
            amount
        }

        fn _pay_t(ref self: ContractState, account: ContractAddress) -> u256 {
            let tps = self._update_t();
            self._settle_t(account, tps);
            let amount = self.t_pending.read(account);
            if amount == 0 {
                return 0;
            }
            self.t_pending.write(account, 0);
            self.t_claimed.write(self.t_claimed.read() + amount);
            self.erc20._transfer(get_contract_address(), account, amount);
            self.emit(TokenRewardsClaimed { account, amount });
            amount
        }

        // ---------- the guard ----------

        /// Runs after every balance update. With the windows over and no buy tax: one read, then a plain ERC20.
        fn _guard(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256) {
            let g = self.tg.read();
            if g.guard_until == 0 || from.is_zero() {
                return; // not started (constructor mint, pre-launch moves) or a mint
            }
            let now = get_block_timestamp();
            let in_window = now < g.guard_until;
            let buy = buy_rate_at(g, now);
            if in_window || buy != 0 {
                let (tax, refund) = self._tax(from, to, amount, now, in_window, buy);
                if in_window {
                    self._check_protection(from, to, amount, now);
                }
                self._mw(from, to, amount - tax, refund, now);
            } else if self.mw_live.read() {
                // the tiers alone: keep the refund credit so a partial-fill refund is not an arrival (audit L-2)
                let mut refund: u256 = 0;
                if amount > 0 && self.hop.read(from) != 0 {
                    if self.hop.read(to) == 0 {
                        refund = self._take_credit(to, amount);
                    }
                } else if amount > 0 && self.hop.read(to) != 0 {
                    self._credit_in(from, amount);
                }
                self._mw(from, to, amount, refund, now);
            }
        }

        // ---------- market-cap tiers ----------

        fn _is0(self: @ContractState) -> bool {
            get_contract_address() < self.reward_token.read()
        }

        /// The max per buy of `tier` in bps (0 stored = the tier's max wallet; 10000 = none).
        fn _mw_tx_bps(self: @ContractState, tier: u8) -> u16 {
            let tx = self.mw_tx.read(tier);
            if tx == 0 {
                self.mw_bps.read(tier)
            } else {
                tx
            }
        }

        /// Tokens for `bps` of supply, 0 = no limit.
        fn _mw_tokens(self: @ContractState, bps: u16) -> u256 {
            if bps >= 10000 {
                return 0;
            }
            self.erc20.ERC20_total_supply.read() * bps.into() / 10000
        }

        /// The confirmed tier as of `now`: the stored one, or a higher one whose hold has run (no writes).
        fn _mw_matured(self: @ContractState, n: u8, now: u64) -> u8 {
            let tier = self.mw_tier.read();
            if n == 0 {
                return tier;
            }
            let mut k = n - 1;
            while k > tier {
                let since = self.mw_since.read(k);
                if since != 0 && now >= since + TIER_HOLD_SECS {
                    return k;
                }
                k -= 1;
            }
            tier
        }

        /// Writes a matured tier (once per tier, ratchet up only); the last tier with no limits ends the rule for good.
        fn _mw_confirm(ref self: ContractState, n: u8, now: u64) -> u8 {
            let tier = self._mw_matured(n, now);
            if tier != self.mw_tier.read() {
                self.mw_tier.write(tier);
                let max_bps = self.mw_bps.read(tier);
                let max_tx_bps = self._mw_tx_bps(tier);
                self.emit(MaxWalletTier { tier, max_bps, max_tx_bps, since: self.mw_since.read(tier) });
                if tier == n - 1 && max_bps >= 10000 && max_tx_bps >= 10000 {
                    self.mw_live.write(false);
                }
            }
            tier
        }

        /// After every balance update while the tiers are live: the recipient's balance must fit the tier's max wallet
        /// ('MAX_WALLET_EXCEEDED', checked first), and a buy (paid by core / router / AVNU) its max per buy on the tokens
        /// it delivered after tax ('MAX_TX_EXCEEDED'). Wallet-to-wallet transfers are checked like buys on the balance.
        /// Never checked: arrivals at system addresses (pool path hops, locker, 0xdead, this token, AVNU, vault,
        /// platform fee wallet), so sells are never blocked; payouts by this token or the locker (rewards, fee claims).
        fn _mw(ref self: ContractState, from: ContractAddress, to: ContractAddress, got: u256, refund: u256, now: u64) {
            if !self.mw_live.read() {
                return;
            }
            // a refund of what `to` sent into the pool path in this transaction is not a new arrival (audit L-2)
            if got <= refund || from == get_contract_address() || from == self.locker.read() || self.hop.read(to) != 0
                || self.free_to.read(to) || self.exempt_to.read(to) {
                return;
            }
            let n = self.mw_n.read();
            let tier = self._mw_confirm(n, now);
            if !self.mw_live.read() {
                return;
            }
            let cap = self._mw_tokens(self.mw_bps.read(tier));
            if cap != 0 {
                assert(self.erc20.ERC20_balances.read(to) <= cap, 'MAX_WALLET_EXCEEDED');
            }
            if self.hop.read(from) == HOP_SWAP {
                let tx_cap = self._mw_tokens(self._mw_tx_bps(tier));
                if tx_cap != 0 {
                    assert(got <= tx_cap, 'MAX_TX_EXCEEDED');
                }
            }
        }

        /// Both taxes on a buy (a hop paying an address that is not free); refund credit on anything into the pool path.
        fn _tax(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256, now: u64, in_window: bool, buy: u16) -> (u256, u256) {
            if amount == 0 {
                return (0, 0);
            }
            if self.hop.read(from) != 0 {
                if self.hop.read(to) == HOP_SWAP || self.free_to.read(to) {
                    return (0, 0);
                }
                if self.hop.read(to) == HOP_RELAY && from == self.core.read() {
                    return (0, 0); // core paying positions / the vault: an LP withdrawal or fee relay, taxed when handed on
                }
                let snipe = if in_window && !self._snipe_free(to, now) {
                    snipe_rate_bps(self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), now)
                } else {
                    0
                };
                let rate = if snipe > buy {
                    snipe
                } else {
                    buy
                };
                if rate == 0 {
                    return (0, self._take_credit(to, amount)); // untaxed, but a refund is still a refund (L-2)
                }
                let refund = self._take_credit(to, amount);
                let tax = tax_of(amount - refund, rate);
                let (buy_part, snipe_part) = tax_parts(tax, snipe, buy);
                let snipe_platform = snipe_part * self.snipe_platform_bps.read().into() / 10000;
                let snipe_creator = (snipe_part - snipe_platform) * self.snipe_creator_bps.read().into() / 10000;
                let snipe_community = snipe_part - snipe_platform - snipe_creator;
                if tax > 0 {
                    if buy_part > 0 {
                        self.tax_accrued.write(self.tax_accrued.read() + buy_part);
                    }
                    if snipe_platform > 0 {
                        self.owed_platform.write(self.owed_platform.read() + snipe_platform);
                    }
                    if snipe_creator > 0 {
                        self.owed_creator.write(self.owed_creator.read() + snipe_creator);
                    }
                    if snipe_community > 0 {
                        self.owed_community.write(self.owed_community.read() + snipe_community);
                    }
                    // Through the hooks like any transfer: rewards settled first; this contract earns nothing, is free.
                    self.erc20._transfer(to, get_contract_address(), tax);
                }
                self
                    .emit(
                        Taxed {
                            buyer: to, gross: amount, tax, snipe_bps: snipe, buy_bps: buy, refund, buy_part, snipe_part,
                            snipe_platform, snipe_creator,
                        },
                    );
                (tax, refund)
            } else if self.hop.read(to) != 0 {
                self._credit_in(from, amount);
                (0, 0)
            } else {
                (0, 0)
            }
        }

        /// Records `amount` sent into the pool path by `from` in this transaction (the refund credit).
        fn _credit_in(ref self: ContractState, from: ContractAddress, amount: u256) {
            let tx = get_tx_info().unbox().transaction_hash;
            if self.credit_tx.read(from) == tx {
                self.credit.write(from, self.credit.read(from) + amount);
            } else {
                self.credit_tx.write(from, tx);
                self.credit.write(from, amount);
            }
        }

        /// Free of the ANTI-SNIPE tax only: the whitelist, and a declared opening leg while the locker runs the opening.
        fn _snipe_free(self: @ContractState, account: ContractAddress, now: u64) -> bool {
            if self.snipe_free.read(account) {
                return true;
            }
            self.opening_open.read() && self.opening.read(account) && now == self.launched_at.read()
        }

        fn _take_credit(ref self: ContractState, account: ContractAddress, amount: u256) -> u256 {
            let tx = get_tx_info().unbox().transaction_hash;
            if self.credit_tx.read(account) != tx {
                return 0;
            }
            let have = self.credit.read(account);
            if have == 0 {
                return 0;
            }
            let used = if have < amount {
                have
            } else {
                amount
            };
            self.credit.write(account, have - used);
            used
        }

        /// v7's launch limits, after the balance update. v8: this contract paying out (rewards, owed taxes) is not a
        /// buy; an opening leg skips the early-window rule (it is capped by the locker) but not max_tx / max_wallet.
        fn _check_protection(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256, now: u64) {
            if now >= self.protect_until.read() {
                return;
            }
            let this = get_contract_address();
            if from.is_zero() || from == self.creator.read() || from == self.locker.read() || from == this {
                return;
            }
            let early = now < self.early_until.read();
            if to == self.core.read() || to == self.router.read() || self.exempt_to.read(to) || to == self.locker.read()
                || to == DEAD.try_into().unwrap() || to == this {
                return;
            }
            // audit R1 H-1: no launch-block exemption for the creator (its dev buy is an opening leg)
            if to == self.creator.read() && !early {
                return;
            }
            let leg = self.opening_open.read() && self.opening.read(to) && now == self.launched_at.read();
            if early && !leg {
                let left = self.early_allow.read(to);
                assert(left > 0, Errors::EARLY_ONLY);
                assert(amount <= left, Errors::EARLY_WALLET);
                let used = self.early_used.read() + amount;
                assert(used <= self.early_cap.read(), Errors::EARLY_CAP);
                self.early_allow.write(to, left - amount);
                self.early_used.write(used);
                return;
            }
            let block = get_block_number();
            let so_far = if self.buy_block.read(to) == block {
                self.bought_in_block.read(to)
            } else {
                0
            };
            let total = so_far + amount;
            assert(total <= self.max_tx.read(), Errors::MAX_TX);
            self.buy_block.write(to, block);
            self.bought_in_block.write(to, total);
            let after = self.erc20.ERC20_balances.read(to);
            assert(after <= self.max_wallet.read(), Errors::MAX_WALLET);
        }

        fn _lk(self: @ContractState) -> IStarkPadV8LockerDispatcher {
            IStarkPadV8LockerDispatcher { contract_address: self.locker.read() }
        }

        fn _only_creator(self: @ContractState) {
            let id = self.launch_id.read();
            assert(id != 0, Errors::NOT_STARTED);
            assert(get_caller_address() == self._lk().creator_of(id), Errors::NOT_CREATOR);
        }

        /// A scheduled raise whose time has come becomes the rate in storage.
        fn _fold(ref self: ContractState) -> TaxGuard {
            let mut g = self.tg.read();
            if g.pending_at != 0 && get_block_timestamp() >= g.pending_at {
                g.bps = g.pending;
                g.pending = 0;
                g.pending_at = 0;
                self.tg.write(g);
                self.emit(BuyTaxApplied { bps: g.bps });
            }
            g
        }

        fn _split(ref self: ContractState) {
            let amount = self.tax_accrued.read();
            if amount == 0 {
                return;
            }
            let id = self.launch_id.read();
            let share = self._lk().platform_share_of(id);
            assert(share <= 10000, Errors::BAD_SHARE);
            let platform = amount * share.into() / 10000;
            let rest = amount - platform;
            let marketing = rest * self.tg.read().mkt.into() / 10000;
            let creator = rest - marketing;
            self.tax_accrued.write(0);
            self.owed_platform.write(self.owed_platform.read() + platform);
            self.owed_creator.write(self.owed_creator.read() + creator);
            self.owed_marketing.write(self.owed_marketing.read() + marketing);
            self.emit(TaxSplit { amount, share_bps: share, platform, creator, marketing });
        }

        fn _send_held(ref self: ContractState, to: ContractAddress, amount: u256) {
            if amount > 0 {
                self.erc20._transfer(get_contract_address(), to, amount);
            }
        }
    }

    #[abi(embed_v0)]
    impl StarkPadTokenImpl of super::IStarkPadTokenV8<ContractState> {
        fn reward_token(self: @ContractState) -> ContractAddress {
            self.reward_token.read()
        }
        fn locker(self: @ContractState) -> ContractAddress {
            self.locker.read()
        }
        fn creator(self: @ContractState) -> ContractAddress {
            self.creator.read()
        }
        fn launch_id(self: @ContractState) -> u64 {
            self.launch_id.read()
        }
        fn protection(self: @ContractState) -> (u64, u64, u256, u256) {
            (self.launched_at.read(), self.protect_until.read(), self.max_wallet.read(), self.max_tx.read())
        }
        fn is_excluded(self: @ContractState, account: ContractAddress) -> bool {
            self.excluded.read(account)
        }
        fn eligible_supply(self: @ContractState) -> u256 {
            self.eligible_supply.read()
        }
        fn claimable(self: @ContractState, account: ContractAddress) -> u256 {
            let (per_share, _) = self._accrued();
            self.pending.read(account) + self._earned(account, per_share)
        }
        fn reward_totals(self: @ContractState) -> (u256, u256, u256) {
            let (_, unshared) = self._accrued();
            (self.deposited.read(), self.claimed.read(), unshared)
        }
        fn reward_stream(self: @ContractState) -> (u256, u64) {
            (self.reward_rate.read(), self.period_finish.read())
        }

        fn deposit_rewards(ref self: ContractState, amount: u256) {
            if amount == 0 {
                return;
            }
            let from = get_caller_address();
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }
                .transfer_from(from, get_contract_address(), amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.deposited.write(self.deposited.read() + amount);
            self._update();
            let now = get_block_timestamp();
            let finish = self.period_finish.read();
            let leftover = if now < finish {
                (finish - now).into() * self.reward_rate.read()
            } else {
                0
            };
            let old = leftover + self.unshared.read() * MAG;
            let total = amount * MAG + old;
            self.unshared.write(0);
            let stretch: u64 = (REWARD_PERIOD.into() * amount * MAG / total).try_into().unwrap();
            let mut new_finish = now + stretch;
            if new_finish < finish {
                new_finish = finish;
            }
            if new_finish <= now {
                new_finish = now + 1;
            }
            self.reward_rate.write(total / (new_finish - now).into());
            self.period_finish.write(new_finish);
            self.last_update.write(now);
            self.emit(RewardsDeposited { from, amount, period_finish: new_finish });
        }

        fn claim(ref self: ContractState) -> u256 {
            self._pay(get_caller_address())
        }
        fn claim_for(ref self: ContractState, account: ContractAddress) -> u256 {
            self._pay(account)
        }

        fn claimable_tokens(self: @ContractState, account: ContractAddress) -> u256 {
            let (per_share, _) = self._accrued_t();
            self.t_pending.read(account) + self._earned_t(account, per_share)
        }
        fn token_reward_totals(self: @ContractState) -> (u256, u256, u256) {
            let (_, unshared) = self._accrued_t();
            (self.t_deposited.read(), self.t_claimed.read(), unshared)
        }
        fn token_reward_stream(self: @ContractState) -> (u256, u64) {
            (self.t_rate.read(), self.t_finish.read())
        }
        fn claim_tokens(ref self: ContractState) -> u256 {
            self._pay_t(get_caller_address())
        }
        fn claim_tokens_for(ref self: ContractState, account: ContractAddress) -> u256 {
            self._pay_t(account)
        }

        fn early(self: @ContractState) -> (u64, felt252, u256, u256, u256) {
            (
                self.early_until.read(), self.early_signer.read(), self.early_cap.read(), self.early_used.read(),
                self.early_wallet_max.read(),
            )
        }
        fn early_left(self: @ContractState, account: ContractAddress) -> u256 {
            if get_block_timestamp() >= self.early_until.read() {
                return 0;
            }
            self.early_allow.read(account)
        }
        fn early_message_hash(self: @ContractState, buyer: ContractAddress, max_amount: u256, deadline: u64) -> u256 {
            let chain = get_tx_info().unbox().chain_id;
            let h = poseidon_hash_span(
                array![
                    EARLY_TAG, chain, get_contract_address().into(), buyer.into(), max_amount.low.into(),
                    max_amount.high.into(), deadline.into(),
                ]
                    .span(),
            );
            h.into()
        }
        fn early_register(ref self: ContractState, max_amount: u256, deadline: u64, r: u256, s: u256, y_parity: bool) {
            let now = get_block_timestamp();
            assert(now < self.early_until.read(), Errors::EARLY_CLOSED);
            assert(now <= deadline, Errors::EARLY_EXPIRED);
            let buyer = get_caller_address();
            assert(!self.early_registered.read(buyer), Errors::EARLY_USED);
            assert(max_amount > 0 && max_amount <= self.early_wallet_max.read(), Errors::EARLY_WALLET);
            let hash = self.early_message_hash(buyer, max_amount, deadline);
            let signer: EthAddress = self.early_signer.read().try_into().unwrap();
            assert(is_eth_signature_valid(hash, Signature { r, s, y_parity }, signer).is_ok(), Errors::EARLY_SIG);
            self.early_registered.write(buyer, true);
            self.early_allow.write(buyer, max_amount);
            self.emit(EarlyRegistered { buyer, max_amount });
        }
        fn early_config(self: @ContractState) -> (u64, felt252, u256, u256) {
            (self.early_secs.read(), self.early_signer.read(), self.early_cap.read(), self.early_wallet_max.read())
        }
        fn wiring(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress) {
            (self.core.read(), self.positions.read(), self.router.read())
        }
        fn pass_through(self: @ContractState) -> Array<ContractAddress> {
            let mut out: Array<ContractAddress> = array![];
            for a in array![self.avnu.read(), self.vault.read()] {
                if !a.is_zero() {
                    out.append(a);
                }
            }
            out
        }
        fn is_exempt(self: @ContractState, account: ContractAddress) -> bool {
            self.exempt_to.read(account)
        }

        fn start(
            ref self: ContractState, id: u64, creator_delay: u64, snipe_platform_bps: u16, snipe_creator_bps: u16,
            fee_wallet: ContractAddress, opening: Span<ContractAddress>, open_sqrt: u256,
        ) -> bool {
            assert(get_caller_address() == self.locker.read(), Errors::NOT_LOCKER);
            assert(self.launched_at.read() == 0, Errors::STARTED);
            assert(id != 0, Errors::NOT_STARTED);
            assert(snipe_platform_bps <= 10000 && snipe_creator_bps <= 10000, Errors::BAD_SHARE);
            let now = get_block_timestamp();
            self.launch_id.write(id);
            self.creator_delay.write(creator_delay);
            self.snipe_platform_bps.write(snipe_platform_bps);
            self.snipe_creator_bps.write(snipe_creator_bps);
            let early_secs = self.early_secs.read();
            self.launched_at.write(now);
            if early_secs > 0 {
                self.early_until.write(now + early_secs);
            }
            let opens = now + early_secs;
            let protect_until = opens + self.protect_secs.read();
            self.protect_until.write(protect_until);
            let mut guard = protect_until;
            let bps = self.snipe_bps.read();
            if bps > 0 {
                let secs = self.snipe_secs.read();
                let ends = opens + secs;
                self.snipe_opens.write(opens);
                self.snipe_ends.write(ends);
                if ends > guard {
                    guard = ends;
                }
            }
            if !fee_wallet.is_zero() {
                self.snipe_fee_wallet.write(fee_wallet);
                self.free_to.write(fee_wallet, true);
            }
            if bps > 0 {
                self
                    .emit(
                        SnipeTaxScheduled {
                            bps, secs: self.snipe_secs.read(), opens_at: opens, ends_at: self.snipe_ends.read(), fee_wallet,
                            platform_bps: snipe_platform_bps, creator_bps: snipe_creator_bps,
                        },
                    );
            }
            // never 0 once started: the hot path tells "started" from it
            if guard <= now {
                guard = now;
            }
            let mut g = self.tg.read();
            g.guard_until = if guard == 0 {
                1
            } else {
                guard
            };
            self.tg.write(g);
            // the declared opening recipients (spec 2.h): exempt from the anti-snipe tax while the locker runs them
            assert(opening.len() <= MAX_OPENING_LEGS, Errors::BAD_OPENING);
            for a in opening {
                let a = *a;
                assert(!a.is_zero() && self.hop.read(a) == 0 && !self.free_to.read(a), Errors::BAD_OPENING);
                assert(!self.snipe_free.read(a) && !self.exempt_to.read(a), Errors::BAD_OPENING);
                assert(!self.opening.read(a), Errors::BAD_OPENING);
                self.opening.write(a, true);
            }
            if opening.len() > 0 {
                self.opening_open.write(true);
            }
            // market-cap tiers: the opening price is the creator's choice, not a trade, so the launch starts in the
            // tier it sits in (as curve v4's create-time tier)
            let n = self.mw_n.read();
            if n == 0 {
                return false;
            }
            let is0 = self._is0();
            let mut tier: u8 = 0;
            let mut k: u8 = 1;
            while k < n {
                if mcap_at_or_above(open_sqrt, self.mw_thr.read(k), is0) {
                    tier = k;
                }
                k += 1;
            }
            self.mw_tier.write(tier);
            self.mw_sqrt.write(open_sqrt);
            let live = !(tier == n - 1 && self.mw_bps.read(tier) >= 10000 && self._mw_tx_bps(tier) >= 10000);
            self.mw_live.write(live);
            self.emit(MaxWalletSet { tiers: n, tier });
            live
        }

        fn close_opening(ref self: ContractState) {
            assert(get_caller_address() == self.locker.read(), Errors::NOT_LOCKER);
            if self.opening_open.read() {
                self.opening_open.write(false);
                self.emit(OpeningClosed {});
            }
        }
        fn is_opening(self: @ContractState, account: ContractAddress) -> bool {
            self.opening.read(account)
        }

        fn snipe_tax(self: @ContractState) -> (u16, u64, u64, u64) {
            (self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), self.snipe_ends.read())
        }
        fn snipe_rate_now(self: @ContractState) -> u16 {
            self.snipe_rate_at(get_block_timestamp())
        }
        fn snipe_rate_at(self: @ContractState, timestamp: u64) -> u16 {
            snipe_rate_bps(self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), timestamp)
        }
        fn snipe_platform_bps(self: @ContractState) -> u16 {
            self.snipe_platform_bps.read()
        }
        fn snipe_creator_bps(self: @ContractState) -> u16 {
            self.snipe_creator_bps.read()
        }
        fn is_tax_free(self: @ContractState, account: ContractAddress) -> bool {
            self.hop.read(account) == HOP_SWAP || self.free_to.read(account)
        }
        fn snipe_whitelist(self: @ContractState) -> Array<ContractAddress> {
            let mut out: Array<ContractAddress> = array![];
            let n = self.snipe_list_len.read();
            let mut i: u32 = 0;
            while i < n {
                out.append(self.snipe_list.read(i));
                i += 1;
            }
            out
        }
        fn snipe_fee_wallet(self: @ContractState) -> ContractAddress {
            self.snipe_fee_wallet.read()
        }
        fn tax_quote(self: @ContractState, account: ContractAddress, gross: u256) -> (u256, u256, u16, u16) {
            let now = get_block_timestamp();
            let g = self.tg.read();
            if g.guard_until == 0 || self.hop.read(account) == HOP_SWAP || self.free_to.read(account) {
                return (gross, 0, 0, 0);
            }
            let buy = buy_rate_at(g, now);
            let snipe = if now < g.guard_until && !self._snipe_free(account, now) {
                self.snipe_rate_at(now)
            } else {
                0
            };
            let rate = if snipe > buy {
                snipe
            } else {
                buy
            };
            let tax = tax_of(gross, rate);
            (gross - tax, tax, snipe, buy)
        }

        fn buy_tax(self: @ContractState) -> (u16, u16, u16, u16, u64, u64) {
            let g = self.tg.read();
            let now = get_block_timestamp();
            let (pending, at) = if g.pending_at != 0 && now >= g.pending_at {
                (0, 0)
            } else {
                (g.pending, g.pending_at)
            };
            (buy_rate_at(g, now), g.max, g.mkt, pending, at, self.creator_delay.read())
        }

        fn lower_buy_tax(ref self: ContractState, bps: u16) {
            self._only_creator();
            let mut g = self._fold();
            assert(bps < g.bps, Errors::NOT_LOWER);
            let from_bps = g.bps;
            g.bps = bps;
            self.tg.write(g);
            self.emit(BuyTaxLowered { from_bps, to_bps: bps });
        }

        fn schedule_buy_tax(ref self: ContractState, bps: u16) {
            self._only_creator();
            let mut g = self._fold();
            assert(g.pending_at == 0, Errors::PENDING);
            assert(bps > g.bps && bps <= g.max, Errors::NOT_RAISE);
            let effective_at = get_block_timestamp() + self.creator_delay.read();
            g.pending = bps;
            g.pending_at = effective_at;
            self.tg.write(g);
            self.emit(BuyTaxScheduled { from_bps: g.bps, to_bps: bps, effective_at });
        }

        fn cancel_buy_tax(ref self: ContractState) {
            self._only_creator();
            let mut g = self._fold();
            assert(g.pending_at != 0, Errors::NO_PENDING);
            let (bps, effective_at) = (g.pending, g.pending_at);
            g.pending = 0;
            g.pending_at = 0;
            self.tg.write(g);
            self.emit(BuyTaxCancelled { bps, effective_at });
        }

        fn apply_buy_tax(ref self: ContractState) {
            self._fold();
        }

        fn owed(self: @ContractState) -> (u256, u256, u256, u256, u256) {
            (
                self.tax_accrued.read(), self.owed_platform.read(), self.owed_creator.read(), self.owed_marketing.read(),
                self.owed_community.read(),
            )
        }

        fn split_tax(ref self: ContractState) {
            self._split();
        }

        fn claim_tax(ref self: ContractState) -> (u256, u256, u256) {
            assert(self.launch_id.read() != 0, Errors::NOT_STARTED);
            self._split();
            let id = self.launch_id.read();
            let lk = self._lk();
            let (platform_to, _, _) = lk.platform();
            let creator_to = lk.tax_receiver(id);
            let mut marketing_to = lk.marketing_wallet(id);
            if marketing_to.is_zero() {
                marketing_to = creator_to;
            }
            let p = self.owed_platform.read();
            let c = self.owed_creator.read();
            let m = self.owed_marketing.read();
            self.owed_platform.write(0);
            self.owed_creator.write(0);
            self.owed_marketing.write(0);
            self._send_held(platform_to, p);
            self._send_held(creator_to, c);
            self._send_held(marketing_to, m);
            self.emit(TaxClaimed { platform_to, platform: p, creator_to, creator: c, marketing_to, marketing: m });
            (p, c, m)
        }

        fn flush_snipe(ref self: ContractState) -> (u256, u8) {
            let id = self.launch_id.read();
            assert(id != 0, Errors::NOT_STARTED);
            let amount = self.owed_community.read();
            if amount == 0 {
                return (0, 0);
            }
            let lk = self._lk();
            let mut dest = lk.snipe_dest();
            if dest > DEST_TREASURY {
                dest = 0;
            }
            self.owed_community.write(0);
            if dest == DEST_TREASURY {
                let locker = self.locker.read();
                self.erc20._transfer(get_contract_address(), locker, amount);
                lk.credit_treasury(id, amount);
            } else {
                // holder rewards, in the token: the tokens stay here and stream out over REWARD_PERIOD
                self._deposit_t(amount);
            }
            self.emit(SnipeFlushed { amount, dest });
            (amount, dest)
        }

        fn observe_price(ref self: ContractState, sqrt_ratio: u256) -> bool {
            assert(get_caller_address() == self.locker.read(), Errors::NOT_LOCKER);
            if !self.mw_live.read() {
                return false;
            }
            let now = get_block_timestamp();
            let n = self.mw_n.read();
            // history first: a hold that ran its time before this swap confirms even if this swap ends below
            let tier = self._mw_confirm(n, now);
            if !self.mw_live.read() {
                return false;
            }
            self.mw_sqrt.write(sqrt_ratio);
            let is0 = self._is0();
            let mut k = tier + 1;
            while k < n {
                let since = self.mw_since.read(k);
                if mcap_at_or_above(sqrt_ratio, self.mw_thr.read(k), is0) {
                    if since == 0 {
                        self.mw_since.write(k, now);
                    }
                } else if since != 0 {
                    self.mw_since.write(k, 0);
                }
                k += 1;
            }
            true
        }

        fn open_max_wallet(ref self: ContractState) {
            self._only_creator();
            assert(self.mw_n.read() != 0 && !self.mw_removed.read(), 'NO_MAX_WALLET');
            self.mw_removed.write(true);
            self.mw_live.write(false);
            self.emit(MaxWalletOpened { by: get_caller_address() });
        }

        fn max_wallet_tiers(self: @ContractState) -> Array<WalletTier> {
            let n = self.mw_n.read();
            let mut out: Array<WalletTier> = array![];
            let mut k: u8 = 0;
            while k < n {
                out
                    .append(
                        WalletTier {
                            from_mcap: self.mw_from.read(k), max_bps: self.mw_bps.read(k), max_tx_bps: self.mw_tx.read(k),
                        },
                    );
                k += 1;
            }
            out
        }

        fn max_wallet_status(self: @ContractState) -> MaxWalletStatus {
            let n = self.mw_n.read();
            let removed = self.mw_removed.read();
            let mcap = mcap_of(self.mw_sqrt.read(), self.erc20.ERC20_total_supply.read(), self._is0());
            let mut st = MaxWalletStatus {
                tiers: n, tier: 0, max_bps: 10000, max_tokens: 0, mcap, pending_tier: 0, pending_at: 0,
                pending_max_tokens: 0, removed, max_tx_bps: 10000, max_tx_tokens: 0, pending_max_tx_tokens: 0,
            };
            if n == 0 {
                return st;
            }
            let tier = self._mw_matured(n, get_block_timestamp());
            st.tier = tier;
            if removed {
                return st;
            }
            st.max_bps = self.mw_bps.read(tier);
            st.max_tokens = self._mw_tokens(st.max_bps);
            st.max_tx_bps = self._mw_tx_bps(tier);
            st.max_tx_tokens = self._mw_tokens(st.max_tx_bps);
            // the highest tier whose hold is running
            let mut k = n - 1;
            while k > tier {
                let since = self.mw_since.read(k);
                if since != 0 {
                    st.pending_tier = k;
                    st.pending_at = since + TIER_HOLD_SECS;
                    st.pending_max_tokens = self._mw_tokens(self.mw_bps.read(k));
                    st.pending_max_tx_tokens = self._mw_tokens(self._mw_tx_bps(k));
                    break;
                }
                k -= 1;
            }
            st
        }

        fn max_wallet_limits(self: @ContractState) -> (u8, u16, u64) {
            (MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, TIER_HOLD_SECS)
        }
    }
}
