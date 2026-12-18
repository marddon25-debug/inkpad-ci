//! StarkPadLockerV8: StarkPadBuybackLocker v7.1 (launchpad/web/cairo/starkpad/src/buyback_locker.cairo: the launch pool's
//! Ekubo extension, its only and forever-locked liquidity provider, its fee splitter, buyback, marketing bucket,
//! anti-snipe cap re-checks, early signer, locked bid) plus the v8 owner decisions
//! (launchpad/docs/STARKPAD_LAUNCHER_ALL_IN_ONE_SPEC.md section 8). It is also the PLATFORM CONFIG: one storage struct
//! the platform owner sets at any time, read by `launch` and stamped into each launch.
//!
//! NO AUTOMATIC BURN. v7 burned the token side of the holders / buyback parts, a share of the creator tax and the launch
//! dust. v8 keeps the token-side parts in the launch's TREASURY here (out of circulation, earns nothing, no payout path)
//! and returns launch dust to the creator. Tokens are burned only by a press: `buyback(id)` (the bought tokens go to
//! 0xdead when the launch's `buyback_burn` is on, the default, else to the treasury) and `burn_treasury(id)` (only while
//! `buyback_burn` is on). Anyone may press either.
//!
//! PLATFORM REVENUE (reading B). The platform keeps its fee slice inside the pool fee (as v7, lower-only per launch)
//! PLUS `share_bps` (default 10%) of every creator-side stream on `collect`: the creator pool tax, the creator bucket and
//! the marketing bucket of the base fee, in both tokens (`split_v8`, every part rounded down, the platform gets
//! exactly floor(part * share / 10000) of each). The token takes the same share of its standing buy tax (it reads
//! `platform_share_of`). Holders / buyback buckets are not cut.
//!
//! DYNAMIC, BOUNDED. Platform settings (`set_config`) apply to FUTURE launches. A launch stamps, at `launch`: its share of
//! creator fees and the CEILING that share may ever reach (`share_cap_bps` <= MAX_SHARE_BPS 20%), the platform delay
//! for raising it, the creator delay, the total cost cap, the buy tax ceiling and the anti-snipe platform and creator shares. For a
//! live launch the owner may only: lower its platform fee; lower its share at once; raise its share up to the stamped
//! ceiling after the stamped platform delay (scheduled, public, cancellable, applied only after `collect` and the
//! token's `split_tax` settle everything earned before it); change the anti-snipe community destination among holder
//! rewards / treasury (never a burn; the creator's part of that half, `snipe_creator_bps`, is frozen
//! at launch and paid as creator tax); change its own recipient. It can not touch
//! a launch's pool fee, buy tax, split, wallets, treasury, buyback balance or liquidity. There is no pause.
//!
//! CREATOR SETTINGS. Split: toward holders / buyback at once, otherwise after the launch's creator delay (48 h default),
//! cancellable, v7 caps at every point. Marketing wallet: after the creator delay; what was set aside for the old wallet
//! stays claimable by the old wallet (`claim_marketing(id, wallet)`), and the token's marketing tax is paid out to the
//! old wallet first. Buyback burn on / off: at once (the treasury can't pay anyone, so either way is safe).
//!
//! LAUNCH. `launch(params, opening)`: v7 checks plus the total cost cap (pool fee <= cap, pool fee + buy tax ceiling <=
//! cap), the buy tax ceiling cap, one creator tax mechanism (pool tax OR buy tax), the quote allow-list (M-2), the
//! RESERVE (owner 2026-12-11: an airdrop at launch of up to the platform's reserve cap, hard max 20% of supply, to at
//! most MAX_RESERVE_DROPS listed wallets; sent before the pool and before the token starts, so untaxed and unchecked;
//! afterwards the recipients are ordinary holders; duplicates are simply separate sends) and the OPENING BUNDLE: each leg {recipient, quote_in, min_out} is swapped by this contract in
//! the launch transaction (the creator pays all quote) and paid to its recipient; together <= the opening cap of supply;
//! each one passes the token's max wallet / max tx window; the token exempts them from the anti-snipe tax only while
//! the opening runs (the bundle-pays-snipe-tax fix). The creator's dev buy is a leg to itself.
//!
//! MARKET-CAP TIERS (pool launches, spec 2.j option F): this extension registers `after_swap` and forwards each swap's
//! pool price to the launch token while its tiers are live; the token holds the rule (rows fixed at deploy, 120 s hold,
//! ratchet up only) and checks every arrival (docs/STARKPAD_TIERED_MAX_WALLET.md section 6).
//!
//! No reserve or staking contracts exist (owner 2026-12-11): nothing outside Ekubo and the token is called in `launch`.

use starknet::ContractAddress;
use super::ekubo::{Bounds, PoolKey, i129};

pub const MAX_PLATFORM_FEE_BPS: u16 = 600;
pub const MIN_INTERVAL: u64 = 900;
pub const OBS_GAP: u64 = 60;
pub const BAND_SQRT_BPS: u256 = 250;
pub const IMPACT_SQRT_BPS: u256 = 49;
pub const MAX_EARLY_CAP_BPS: u256 = 100;
pub const MAX_EARLY_WALLET_BPS: u256 = 50;
pub const MIN_BUYBACK_POOL_FEE_BPS: u256 = 100;
pub const MIN_SQRT_RATIO: u256 = 18447191164202170524;
pub const MAX_SQRT_RATIO: u256 = 6276949602062853172742588666607187473671941430179807625216;
pub const SPLIT_TOTAL_BPS: u32 = 10000;
pub const SPLIT_MAX_CREATOR_MARKETING_BPS: u32 = 7000;
pub const SPLIT_MIN_HOLDERS_BUYBACK_BPS: u32 = 3000;
pub const MAX_SNIPE_BPS: u16 = 9000;
pub const MAX_SNIPE_SECS: u64 = 300;
pub const MAX_SNIPE_WHITELIST: u32 = 50;
/// Hard caps no platform setting can pass (constants of the class).
pub const MAX_BUY_TAX_BPS: u16 = 500;
pub const MAX_TOTAL_COST_BPS: u16 = 1000;
pub const MAX_RESERVE_BPS: u16 = 2000;
/// Most reserve airdrop sends in one launch (gas: one plain token transfer each, measured in t_reserve).
pub const MAX_RESERVE_DROPS: u32 = 50;
pub const MAX_OPENING_BPS: u16 = 1000;
pub const MAX_OPENING_LEGS: u32 = 100;
/// The platform's share of creator fees can never be stamped above 20%.
pub const MAX_SHARE_BPS: u16 = 2000;
pub const MIN_CREATOR_DELAY: u64 = 86400;
pub const MIN_PLATFORM_DELAY: u64 = 172800;
pub const MAX_DELAY: u64 = 2592000;
pub const MAX_TIERS: u32 = 4;
pub const MIN_TIER_BPS: u16 = 50;
pub const UTILITY_TAX_CAP: u16 = 600;
pub const MIN_BASE_FEE_BPS: u256 = 30;
pub const MAX_TICK_SPACING: u128 = 354892;
pub const MAX_TICK: u128 = 88722883;
pub const BID_SALT_OFFSET: felt252 = 0x10000000000000000;
const Q128: u256 = 0x100000000000000000000000000000000;

pub const ERR_SPLIT_SUM: felt252 = 'Locker: split must sum 10000';
pub const ERR_SPLIT_CAP: felt252 = 'Locker: creator+mkt over cap';
pub const ERR_SPLIT_FLOOR: felt252 = 'Locker: holders+bb under floor';
pub const ERR_MKT_WALLET: felt252 = 'Locker: marketing wallet';
pub const ERR_CONFIG: felt252 = 'Locker: config out of bounds';
pub const ERR_TIERS: felt252 = 'Locker: bad tiers';

/// The platform config (owner, any time; read by `launch`).
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PlatformConfig {
    /// Platform share of creator-side fees stamped into new launches (default 1000 = 10%).
    pub creator_share_bps: u16,
    /// The ceiling new launches stamp for that share (default 1000; <= MAX_SHARE_BPS).
    pub creator_share_cap_bps: u16,
    /// Platform share of anti-snipe proceeds stamped into new launches (default 5000).
    pub snipe_platform_bps: u16,
    /// Creator's share of the anti-snipe community half (what is left after the platform) stamped into new launches
    /// (default 5000 = 25% of the tax; 0..10000). Owner decision 2026-12-11, spec 8.6.
    pub snipe_creator_bps: u16,
    /// Where the rest of anti-snipe proceeds goes when flushed: 0 holder rewards, 1 treasury. LIVE.
    pub snipe_dest: u8,
    pub buy_tax_cap_bps: u16,
    pub total_cost_cap_bps: u16,
    pub reserve_cap_bps: u16,
    pub opening_cap_bps: u16,
    pub creator_delay: u64,
    pub platform_delay: u64,
}

/// What a launch stamped at `launch` (frozen) plus its live platform share.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct LaunchTerms {
    pub share_bps: u16,
    pub share_cap_bps: u16,
    pub platform_delay: u64,
    pub creator_delay: u64,
    pub total_cost_cap_bps: u16,
    pub buy_tax_max_bps: u16,
    pub snipe_platform_bps: u16,
    pub snipe_creator_bps: u16,
    pub reserve_tokens: u256,
    pub opening_tokens: u256,
    pub opening_quote: u256,
    pub opening_legs: u32,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Split4 {
    pub holders_bps: u16,
    pub buyback_bps: u16,
    pub marketing_bps: u16,
    pub creator_bps: u16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingSplit {
    pub split: Split4,
    pub effective_at: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingWallet {
    pub wallet: ContractAddress,
    pub effective_at: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PendingShare {
    pub bps: u16,
    pub effective_at: u64,
}

/// One reserve airdrop at launch: `amount` tokens (base units) to `to`.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct ReserveDrop {
    pub to: ContractAddress,
    pub amount: u256,
}

/// A default max-wallet tier row for the launch form (market cap in whole USD; max per buy 0 = same as the wallet).
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct DefaultTier {
    pub mcap_usd: u64,
    pub max_wallet_bps: u16,
    pub max_tx_bps: u16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct LaunchParamsV8 {
    pub token: ContractAddress,
    pub quote: ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub initial_tick: i129,
    pub holders_bps: u16,
    pub buyback_bps: u16,
    pub marketing_bps: u16,
    pub creator_bps: u16,
    pub marketing_wallet: ContractAddress,
    /// The fixed creator pool tax (inside the pool fee). Refused together with a standing buy tax.
    pub tax_bps: u16,
    pub platform_fee_bps: u16,
    /// The reserve airdrop (empty = off, the default): <= MAX_RESERVE_DROPS sends, sum <= the reserve cap of supply.
    pub reserve: Span<ReserveDrop>,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct OpeningBuy {
    pub recipient: ContractAddress,
    pub quote_in: u128,
    /// Gross tokens out of the pool (before the token's buy tax) at least this.
    pub min_out: u256,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PositionV8 {
    pub token: ContractAddress,
    pub quote: ContractAddress,
    pub pool_key: PoolKey,
    pub bounds: Bounds,
    pub creator: ContractAddress,
    pub tax_bps: u16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct BuybackState {
    pub pending: u256,
    pub last_at: u64,
    pub ref_sqrt: u256,
    pub ref_at: u64,
    pub total_spent: u256,
    pub total_burned: u256,
    pub obs_sqrt: u256,
    pub obs_at: u64,
    /// Tokens held for the launch (never paid out; burned only by a press while `burn` is on).
    pub treasury: u256,
    pub burn: bool,
    pub total_kept: u256,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct BidState {
    pub depositor: ContractAddress,
    pub lower: i129,
    pub upper: i129,
    pub liquidity: u128,
    pub quote_added: u256,
    pub open_sqrt: u256,
}

/// One collect's split (both tokens).
#[derive(Copy, Drop, Debug, PartialEq)]
pub struct SplitV8 {
    pub q_platform: u256,
    pub q_tax: u256,
    pub q_holders: u256,
    pub q_buyback: u256,
    pub q_marketing: u256,
    pub q_creator: u256,
    pub t_platform: u256,
    pub t_tax: u256,
    pub t_treasury: u256,
    pub t_marketing: u256,
    pub t_creator: u256,
}

pub fn q128_of(bps: u16) -> u256 {
    bps.into() * Q128 / 10000
}

/// The pool fee in bps, rounded up (a fee made as bps * Q128 / 10000 reads back as exactly bps).
pub fn pool_fee_bps(pool_fee: u256) -> u256 {
    (pool_fee * 10000 + Q128 - 1) / Q128
}

pub fn check_split(s: Split4, wallet_zero: bool) -> felt252 {
    let h: u32 = s.holders_bps.into();
    let b: u32 = s.buyback_bps.into();
    let m: u32 = s.marketing_bps.into();
    let c: u32 = s.creator_bps.into();
    if h + b + m + c != SPLIT_TOTAL_BPS {
        return ERR_SPLIT_SUM;
    }
    if c + m > SPLIT_MAX_CREATOR_MARKETING_BPS {
        return ERR_SPLIT_CAP;
    }
    if h + b < SPLIT_MIN_HOLDERS_BUYBACK_BPS {
        return ERR_SPLIT_FLOOR;
    }
    if m > 0 && wallet_zero {
        return ERR_MKT_WALLET;
    }
    0
}

/// Every platform setting inside its hard bounds (0 = fine).
pub fn check_config(c: PlatformConfig) -> felt252 {
    if c.creator_share_cap_bps > MAX_SHARE_BPS || c.creator_share_bps > c.creator_share_cap_bps {
        return ERR_CONFIG;
    }
    if c.snipe_platform_bps > 10000 || c.snipe_creator_bps > 10000 || c.snipe_dest > 1 {
        return ERR_CONFIG;
    }
    if c.buy_tax_cap_bps > MAX_BUY_TAX_BPS || c.total_cost_cap_bps > MAX_TOTAL_COST_BPS {
        return ERR_CONFIG;
    }
    if c.reserve_cap_bps > MAX_RESERVE_BPS || c.opening_cap_bps > MAX_OPENING_BPS {
        return ERR_CONFIG;
    }
    if c.creator_delay < MIN_CREATOR_DELAY || c.creator_delay > MAX_DELAY {
        return ERR_CONFIG;
    }
    if c.platform_delay < MIN_PLATFORM_DELAY || c.platform_delay > MAX_DELAY {
        return ERR_CONFIG;
    }
    0
}

pub fn default_config() -> PlatformConfig {
    PlatformConfig {
        creator_share_bps: 1000,
        creator_share_cap_bps: 1000,
        snipe_platform_bps: 5000,
        snipe_creator_bps: 5000,
        snipe_dest: 0,
        buy_tax_cap_bps: 500,
        total_cost_cap_bps: 1000,
        reserve_cap_bps: 2000,
        opening_cap_bps: 1000,
        creator_delay: 172800,
        platform_delay: 172800,
    }
}

/// Default tier rows: 1-4, first from 0, strictly increasing, wallet 0.5%..100%, per buy 0 or 0.5%..wallet.
pub fn check_tiers(rows: Span<DefaultTier>) -> bool {
    if rows.len() == 0 || rows.len() > MAX_TIERS {
        return false;
    }
    let mut prev: u64 = 0;
    let mut i: u32 = 0;
    let mut ok = true;
    for r in rows {
        let r = *r;
        if i == 0 && r.mcap_usd != 0 {
            ok = false;
        }
        if i > 0 && r.mcap_usd <= prev {
            ok = false;
        }
        if r.max_wallet_bps < MIN_TIER_BPS || r.max_wallet_bps > 10000 {
            ok = false;
        }
        if r.max_tx_bps != 0 && (r.max_tx_bps < MIN_TIER_BPS || r.max_tx_bps > r.max_wallet_bps) {
            ok = false;
        }
        prev = r.mcap_usd;
        i += 1;
    }
    ok
}

/// floor(x * bps / 10000)
fn cut(x: u256, bps: u16) -> u256 {
    x * bps.into() / 10000
}

/// The split of one collect. Quote: platform slice and creator tax as v7; the base by the four buckets (holders /
/// marketing / creator rounded down, dust to the buyback, or to the holders when there is no buyback share); then the
/// platform takes floor(share) of the tax, marketing and creator parts. Token: the same, except the holders' and
/// buyback's parts (and dust) go to the launch treasury, never burned. Sum of parts == the amounts collected.
pub fn split_v8(
    quote_amt: u256, token_amt: u256, pool_fee: u256, plat_bps: u16, tax_bps: u16, s: Split4, share_bps: u16,
) -> SplitV8 {
    let pq = q128_of(plat_bps);
    let xq = q128_of(tax_bps);
    let q_slice = quote_amt * pq / pool_fee;
    let t_slice = token_amt * pq / pool_fee;
    let q_tax_g = quote_amt * xq / pool_fee;
    let t_tax_g = token_amt * xq / pool_fee;
    let qb = quote_amt - q_slice - q_tax_g;
    let q_mkt_g = cut(qb, s.marketing_bps);
    let q_cre_g = cut(qb, s.creator_bps);
    let (q_holders, q_buyback) = if s.buyback_bps > 0 {
        let h = cut(qb, s.holders_bps);
        (h, qb - h - q_mkt_g - q_cre_g)
    } else {
        (qb - q_mkt_g - q_cre_g, 0)
    };
    let tb = token_amt - t_slice - t_tax_g;
    let t_mkt_g = cut(tb, s.marketing_bps);
    let t_cre_g = cut(tb, s.creator_bps);
    let t_treasury = tb - t_mkt_g - t_cre_g;
    let (qc1, qc2, qc3) = (cut(q_tax_g, share_bps), cut(q_mkt_g, share_bps), cut(q_cre_g, share_bps));
    let (tc1, tc2, tc3) = (cut(t_tax_g, share_bps), cut(t_mkt_g, share_bps), cut(t_cre_g, share_bps));
    SplitV8 {
        q_platform: q_slice + qc1 + qc2 + qc3,
        q_tax: q_tax_g - qc1,
        q_holders,
        q_buyback,
        q_marketing: q_mkt_g - qc2,
        q_creator: q_cre_g - qc3,
        t_platform: t_slice + tc1 + tc2 + tc3,
        t_tax: t_tax_g - tc1,
        t_treasury,
        t_marketing: t_mkt_g - tc2,
        t_creator: t_cre_g - tc3,
    }
}

pub fn in_band(price: u256, reference: u256, up: bool) -> bool {
    if up {
        price * 10000 <= reference * (10000 + BAND_SQRT_BPS)
    } else {
        price * (10000 + BAND_SQRT_BPS) >= reference * 10000
    }
}

/// H-3 (v7): the most one buyback may move the sqrt price, in bps.
pub fn safe_impact_sqrt_bps(pool_fee: u256, plat_bps: u16, tax_bps: u16, buyback_bps: u16) -> u256 {
    let pool_bps = pool_fee_bps(pool_fee);
    let fixed: u256 = plat_bps.into() + tax_bps.into();
    if pool_bps <= fixed {
        return 0;
    }
    let base = pool_bps - fixed;
    let nr = base * buyback_bps.into();
    let s = nr * 3 / 8 / 10000;
    if s > IMPACT_SQRT_BPS {
        IMPACT_SQRT_BPS
    } else {
        s
    }
}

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

#[starknet::interface]
pub trait IStarkPadLockerV8<TState> {
    fn launch(ref self: TState, params: LaunchParamsV8, opening: Span<OpeningBuy>) -> (u64, u128);
    fn collect(ref self: TState, id: u64) -> (u128, u128);
    fn buyback(ref self: TState, id: u64) -> (u256, u256);
    fn burn_treasury(ref self: TState, id: u64) -> u256;
    fn claim_marketing(ref self: TState, id: u64, wallet: ContractAddress) -> (u256, u256);
    fn marketing_owed(self: @TState, id: u64, wallet: ContractAddress) -> (u256, u256);
    // creator
    fn set_creator(ref self: TState, id: u64, new_creator: ContractAddress);
    fn set_tax_receiver(ref self: TState, id: u64, receiver: ContractAddress);
    fn propose_split(ref self: TState, id: u64, split: Split4);
    fn apply_split(ref self: TState, id: u64);
    fn cancel_split(ref self: TState, id: u64);
    fn propose_marketing_wallet(ref self: TState, id: u64, wallet: ContractAddress);
    fn apply_marketing_wallet(ref self: TState, id: u64);
    fn cancel_marketing_wallet(ref self: TState, id: u64);
    fn set_buyback_burn(ref self: TState, id: u64, burn: bool);
    fn set_bid(ref self: TState, id: u64, depositor: ContractAddress, lower: i129);
    fn add_bid(ref self: TState, id: u64, amount: u256) -> (u128, u256);
    // platform owner
    fn set_config(ref self: TState, config: PlatformConfig);
    fn set_default_tiers(ref self: TState, rows: Span<DefaultTier>);
    fn set_fee_range(ref self: TState, min_bps: u16, max_bps: u16);
    fn set_platform_recipient(ref self: TState, recipient: ContractAddress);
    fn set_early_signer(ref self: TState, signer: felt252);
    /// M-2: the quotes new launches may use (STRK at least). Existing launches are not affected.
    fn set_quote(ref self: TState, quote: ContractAddress, allowed: bool);
    fn lower_platform_fee(ref self: TState, id: u64, new_bps: u16);
    fn set_launch_share(ref self: TState, id: u64, bps: u16);
    fn apply_launch_share(ref self: TState, id: u64);
    fn cancel_launch_share(ref self: TState, id: u64);
    fn transfer_ownership(ref self: TState, new_owner: ContractAddress);
    fn accept_ownership(ref self: TState);
    // the launch token
    fn credit_treasury(ref self: TState, id: u64, amount: u256);
    // views
    fn config(self: @TState) -> PlatformConfig;
    fn default_tiers(self: @TState) -> Array<DefaultTier>;
    fn launch_terms(self: @TState, id: u64) -> LaunchTerms;
    fn get_split(self: @TState, id: u64) -> Split4;
    fn pending_split(self: @TState, id: u64) -> PendingSplit;
    fn pending_marketing(self: @TState, id: u64) -> PendingWallet;
    fn pending_share(self: @TState, id: u64) -> PendingShare;
    fn platform_fee_of(self: @TState, id: u64) -> (u16, u16);
    fn buyback_state(self: @TState, id: u64) -> BuybackState;
    fn bid(self: @TState, id: u64) -> BidState;
    fn position(self: @TState, id: u64) -> PositionV8;
    fn position_of_token(self: @TState, token: ContractAddress) -> u64;
    fn position_state(self: @TState, id: u64) -> (u128, u128, u128);
    fn launch_count(self: @TState) -> u64;
    fn owner(self: @TState) -> ContractAddress;
    fn pending_owner(self: @TState) -> ContractAddress;
    fn token_class(self: @TState) -> starknet::ClassHash;
    fn impact_sqrt_bps(self: @TState, id: u64) -> u256;
    fn early_signer(self: @TState) -> felt252;
    fn quote_allowed(self: @TState, quote: ContractAddress) -> bool;
    /// The reserve airdropped at launch, in tokens (the recipients are in the `ReserveSent` events).
    fn reserve_of(self: @TState, id: u64) -> u256;
    // read by the token (IStarkPadV8Locker): (core, positions, router, avnu, vault)
    fn wiring_v8(self: @TState) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress, ContractAddress);
    fn platform(self: @TState) -> (ContractAddress, u16, u16);
    fn creator_of(self: @TState, id: u64) -> ContractAddress;
    fn tax_receiver(self: @TState, id: u64) -> ContractAddress;
    fn marketing_wallet(self: @TState, id: u64) -> ContractAddress;
    fn platform_share_of(self: @TState, id: u64) -> u16;
    fn snipe_dest(self: @TState) -> u8;
}

#[starknet::contract]
pub mod StarkPadLockerV8 {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::syscalls::get_class_hash_at_syscall;
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address, get_contract_address,
    };
    use super::super::ekubo::{
        Bounds, CallPoints, Delta, ICoreLocker, IEkuboCoreFullDispatcher, IEkuboCoreFullDispatcherTrait,
        IEkuboCoreSwapDispatcher, IEkuboCoreSwapDispatcherTrait, IExtension, PoolKey, PositionKey, SwapParameters,
        UpdatePositionParameters, i129, i129_lt, single_sided_liquidity,
    };
    use super::super::token_v8::{
        IStarkPadTokenV8Dispatcher,
        IStarkPadTokenV8DispatcherTrait,
    };
    use super::{
        BID_SALT_OFFSET, BidState, BuybackState, DefaultTier, ERR_CONFIG, ERR_MKT_WALLET, ERR_TIERS, LaunchParamsV8,
        LaunchTerms, MAX_BUY_TAX_BPS, MAX_RESERVE_BPS, MAX_RESERVE_DROPS, ReserveDrop, MAX_EARLY_CAP_BPS, MAX_EARLY_WALLET_BPS, MAX_OPENING_LEGS, MAX_PLATFORM_FEE_BPS,
        MAX_SNIPE_BPS, MAX_SNIPE_SECS, MAX_SNIPE_WHITELIST, MAX_SQRT_RATIO, MAX_TICK, MAX_TICK_SPACING,
        MIN_BASE_FEE_BPS, MIN_BUYBACK_POOL_FEE_BPS, MIN_INTERVAL, MIN_SQRT_RATIO, OBS_GAP, OpeningBuy, PendingShare,
        PendingSplit, PendingWallet, PlatformConfig, PositionV8, Q128, Split4, UTILITY_TAX_CAP, check_config,
        check_split, check_tiers, default_config, impact_limit, in_band, pool_fee_bps, q128_of, safe_impact_sqrt_bps,
        split_v8,
    };

    const DEAD: felt252 = 0xdead;
    const ACT_DEPOSIT: felt252 = 1;
    const ACT_COLLECT: felt252 = 2;
    const ACT_BUYBACK: felt252 = 3;
    const ACT_BID: felt252 = 4;
    const ACT_OPENING: felt252 = 5;

    #[storage]
    struct Storage {
        owner: ContractAddress,
        pending_owner: ContractAddress,
        platform_recipient: ContractAddress,
        fee_min_bps: u16,
        fee_max_bps: u16,
        cfg: PlatformConfig,
        tiers: Map<u32, DefaultTier>,
        tiers_len: u32,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        avnu: ContractAddress,
        vault: ContractAddress,
        quote_ok: Map<ContractAddress, bool>,
        token_class: ClassHash,
        early_signer: felt252,
        count: u64,
        registered: Map<u64, bool>,
        position: Map<u64, PositionV8>,
        by_token: Map<ContractAddress, u64>,
        /// (token0, token1) of a launch pool whose market-cap tiers are live -> its token (zero = not forwarded).
        mw_pool: Map<(ContractAddress, ContractAddress), ContractAddress>,
        terms: Map<u64, LaunchTerms>,
        platform_fee: Map<u64, u16>,
        launch_platform_fee: Map<u64, u16>,
        split: Map<u64, Split4>,
        pending_split: Map<u64, PendingSplit>,
        marketing_to: Map<u64, ContractAddress>,
        pending_mkt: Map<u64, PendingWallet>,
        pending_share: Map<u64, PendingShare>,
        /// D-1: set aside per (launch, wallet) until claimed; a wallet change never moves past accruals.
        mkt_owed_q: Map<(u64, ContractAddress), u256>,
        mkt_owed_t: Map<(u64, ContractAddress), u256>,
        tax_to: Map<u64, ContractAddress>,
        bb_pending: Map<u64, u256>,
        bb_last: Map<u64, u64>,
        bb_ref: Map<u64, u256>,
        bb_ref_at: Map<u64, u64>,
        bb_spent: Map<u64, u256>,
        bb_burned: Map<u64, u256>,
        bb_kept: Map<u64, u256>,
        bb_obs: Map<u64, u256>,
        bb_obs_at: Map<u64, u64>,
        /// false = "burn what was bought" (default); true = keep bought tokens in the treasury.
        bb_keep: Map<u64, bool>,
        treasury: Map<u64, u256>,
        in_lock: bool,
        entered: bool,
        bb_offer: u256,
        open_sqrt: Map<u64, u256>,
        bid_by: Map<u64, ContractAddress>,
        bid_lower: Map<u64, i129>,
        bid_liq: Map<u64, u128>,
        bid_quote: Map<u64, u256>,
        bid_offer: u256,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Launched: Launched,
        OpeningBought: OpeningBought,
        ReserveSent: ReserveSent,
        Collected: Collected,
        BoughtBack: BoughtBack,
        BuybackArmed: BuybackArmed,
        TreasuryBurned: TreasuryBurned,
        TreasuryCredited: TreasuryCredited,
        BuybackBurnSet: BuybackBurnSet,
        MarketingClaimed: MarketingClaimed,
        SplitProposed: SplitProposed,
        SplitApplied: SplitApplied,
        SplitCancelled: SplitCancelled,
        MarketingWalletProposed: MarketingWalletProposed,
        MarketingWalletApplied: MarketingWalletApplied,
        MarketingWalletCancelled: MarketingWalletCancelled,
        ConfigSet: ConfigSet,
        DefaultTiersSet: DefaultTiersSet,
        LaunchShareLowered: LaunchShareLowered,
        LaunchShareScheduled: LaunchShareScheduled,
        LaunchShareApplied: LaunchShareApplied,
        LaunchShareCancelled: LaunchShareCancelled,
        PlatformFeeLowered: PlatformFeeLowered,
        FeeRangeSet: FeeRangeSet,
        PlatformRecipientSet: PlatformRecipientSet,
        QuoteSet: QuoteSet,
        EarlySignerSet: EarlySignerSet,
        OwnershipTransferred: OwnershipTransferred,
        OwnershipProposed: OwnershipProposed,
        CreatorSet: CreatorSet,
        TaxReceiverSet: TaxReceiverSet,
        BidSet: BidSet,
        BidAdded: BidAdded,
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
        pub split: Split4,
        pub marketing_wallet: ContractAddress,
        pub tax_bps: u16,
        pub platform_fee_bps: u16,
        pub terms: LaunchTerms,
        pub liquidity: u128,
        pub token_deposited: u256,
        pub dust_returned: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OpeningBought {
        #[key]
        pub id: u64,
        pub recipient: ContractAddress,
        pub quote_in: u256,
        pub tokens: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct ReserveSent {
        #[key]
        pub id: u64,
        pub to: ContractAddress,
        pub amount: u256,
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
        pub share_bps: u16,
        pub to_platform_quote: u256,
        pub to_platform_token: u256,
        pub to_holders_quote: u256,
        pub to_buyback_quote: u256,
        pub to_marketing_quote: u256,
        pub to_creator_quote: u256,
        pub to_treasury_token: u256,
        pub to_marketing_token: u256,
        pub to_creator_token: u256,
        pub tax_quote: u256,
        pub tax_token: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BoughtBack {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub quote_spent: u256,
        pub tokens: u256,
        pub burned: bool,
        pub sqrt_before: u256,
        pub sqrt_after: u256,
        pub pending_left: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuybackArmed {
        #[key]
        pub id: u64,
        pub sqrt_ratio: u256,
        pub reference: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TreasuryBurned {
        #[key]
        pub id: u64,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct TreasuryCredited {
        #[key]
        pub id: u64,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct BuybackBurnSet {
        #[key]
        pub id: u64,
        pub burn: bool,
    }

    #[derive(Drop, starknet::Event)]
    pub struct MarketingClaimed {
        #[key]
        pub id: u64,
        pub to: ContractAddress,
        pub quote_amount: u256,
        pub token_amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SplitProposed {
        #[key]
        pub id: u64,
        pub split: Split4,
        pub effective_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SplitApplied {
        #[key]
        pub id: u64,
        pub split: Split4,
    }

    #[derive(Drop, starknet::Event)]
    pub struct SplitCancelled {
        #[key]
        pub id: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct MarketingWalletProposed {
        #[key]
        pub id: u64,
        pub wallet: ContractAddress,
        pub effective_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct MarketingWalletApplied {
        #[key]
        pub id: u64,
        pub old_wallet: ContractAddress,
        pub wallet: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct MarketingWalletCancelled {
        #[key]
        pub id: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct ConfigSet {
        pub config: PlatformConfig,
    }

    #[derive(Drop, starknet::Event)]
    pub struct DefaultTiersSet {
        pub rows: u32,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LaunchShareLowered {
        #[key]
        pub id: u64,
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LaunchShareScheduled {
        #[key]
        pub id: u64,
        pub from_bps: u16,
        pub to_bps: u16,
        pub effective_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LaunchShareApplied {
        #[key]
        pub id: u64,
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LaunchShareCancelled {
        #[key]
        pub id: u64,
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
    pub struct QuoteSet {
        pub quote: ContractAddress,
        pub allowed: bool,
    }

    #[derive(Drop, starknet::Event)]
    pub struct EarlySignerSet {
        pub signer: felt252,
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
        pub restored: bool,
    }

    pub mod Errors {
        pub const NOT_OWNER: felt252 = 'Locker: not the owner';
        pub const NOT_PENDING: felt252 = 'Locker: not pending owner';
        pub const NOT_CREATOR: felt252 = 'Locker: not the creator';
        pub const NOT_TOKEN: felt252 = 'Locker: not the launch token';
        pub const UNKNOWN: felt252 = 'Locker: unknown launch';
        pub const NO_LIQUIDITY: felt252 = 'Locker: no liquidity';
        pub const BAD_TOKEN: felt252 = 'Locker: not a STARKPad token';
        pub const BAD_FEE: felt252 = 'Locker: fee out of range';
        pub const BAD_POOL: felt252 = 'Locker: bad pool params';
        pub const ZERO: felt252 = 'Locker: zero address';
        pub const TRANSFER: felt252 = 'Locker: transfer failed';
        pub const TOKEN_TAKEN: felt252 = 'Locker: token launched';
        pub const TOO_LITTLE: felt252 = 'Locker: under 80% of supply';
        pub const BAD_TAX: felt252 = 'Locker: tax over cap or fee';
        pub const NOT_LOWER: felt252 = 'Locker: fee can only go down';
        pub const NOT_CORE: felt252 = 'Locker: only Ekubo core';
        pub const OPEN_REFUSED: felt252 = 'Locker: pools open by launch';
        pub const LOCKED: felt252 = 'Locker: liquidity is locked';
        pub const BAD_DELTA: felt252 = 'Locker: unexpected delta';
        pub const REENTRANT: felt252 = 'Locker: reentrant call';
        pub const TOO_SOON: felt252 = 'Locker: too soon';
        pub const NOTHING: felt252 = 'Locker: nothing to do';
        pub const NO_BUYBACK: felt252 = 'Locker: launch has no buyback';
        pub const BAD_EARLY: felt252 = 'Locker: early signer mismatch';
        pub const BAD_WIRING: felt252 = 'Locker: token wiring mismatch';
        pub const EARLY_CAPS: felt252 = 'Locker: early caps too high';
        pub const SNIPE_CAPS: felt252 = 'Locker: snipe tax too high';
        pub const COST_CAP: felt252 = 'Locker: over total cost cap';
        pub const BUY_TAX_CAP: felt252 = 'Locker: buy tax over cap';
        pub const TWO_TAXES: felt252 = 'Locker: pool tax and buy tax';
        pub const RESERVE_CAP: felt252 = 'Locker: reserve over cap';
        pub const BAD_RESERVE: felt252 = 'Locker: bad reserve drop';
        pub const BAD_QUOTE: felt252 = 'Locker: quote not allowed';
        pub const OPENING_CAP: felt252 = 'Locker: opening over cap';
        pub const BAD_LEG: felt252 = 'Locker: bad opening leg';
        pub const SLIPPAGE: felt252 = 'Locker: opening min out';
        pub const SHARE_CAP: felt252 = 'Locker: share over ceiling';
        pub const PENDING_EXISTS: felt252 = 'Locker: change already pending';
        pub const NO_PENDING: felt252 = 'Locker: nothing pending';
        pub const NOT_YET: felt252 = 'Locker: delay not over';
        pub const BURN_OFF: felt252 = 'Locker: buyback burn is off';
        pub const BID_PLATFORM: felt252 = 'Locker: bid platform only';
        pub const BID_SET: felt252 = 'Locker: bid already set';
        pub const BID_TOKEN0: felt252 = 'Locker: bid needs token0';
        pub const BID_BOUNDS: felt252 = 'Locker: bad bid bounds';
        pub const BID_TRADED: felt252 = 'Locker: bid after trading';
        pub const NOT_BIDDER: felt252 = 'Locker: not the bid depositor';
        pub const BID_IN_RANGE: felt252 = 'Locker: price in bid range';
        pub const BID_AMOUNT: felt252 = 'Locker: bad bid amount';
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
        assert(!positions.is_zero() && !router.is_zero() && !token_class.is_zero(), Errors::ZERO);
        assert(fee_min_bps <= fee_max_bps && fee_max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
        self.owner.write(owner);
        self.platform_recipient.write(platform_recipient);
        self.fee_min_bps.write(fee_min_bps);
        self.fee_max_bps.write(fee_max_bps);
        self.core.write(core);
        self.positions.write(positions);
        self.router.write(router);
        self.avnu.write(avnu);
        self.vault.write(vault);
        self.token_class.write(token_class);
        self.early_signer.write(early_signer);
        self.cfg.write(default_config());
        let rows = array![
            DefaultTier { mcap_usd: 0, max_wallet_bps: 200, max_tx_bps: 0 },
            DefaultTier { mcap_usd: 10000, max_wallet_bps: 150, max_tx_bps: 0 },
            DefaultTier { mcap_usd: 50000, max_wallet_bps: 10000, max_tx_bps: 0 },
        ];
        self._write_tiers(rows.span());
        IEkuboCoreFullDispatcher { contract_address: core }
            .set_call_points(
                CallPoints {
                    before_initialize_pool: true,
                    after_initialize_pool: false,
                    before_swap: false,
                    after_swap: true,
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
        fn _known(self: @ContractState, id: u64) -> PositionV8 {
            assert(self.registered.read(id), Errors::UNKNOWN);
            self.position.read(id)
        }
        fn _only_creator(self: @ContractState, id: u64) -> PositionV8 {
            let p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            p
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
        fn _lock(ref self: ContractState, data: Span<felt252>) -> Span<felt252> {
            self.in_lock.write(true);
            let r = self._core().lock(data);
            self.in_lock.write(false);
            r
        }
        fn _lock_id(ref self: ContractState, action: felt252, id: u64) -> Span<felt252> {
            self._lock(array![action, id.into()].span())
        }
        fn _is_launch_token(self: @ContractState, token: ContractAddress) -> bool {
            let class = get_class_hash_at_syscall(token).unwrap_syscall();
            class == self.token_class.read()
                && IStarkPadTokenV8Dispatcher { contract_address: token }.locker() == get_contract_address()
        }
        /// A protocol address (H-2).
        fn _protocol(self: @ContractState, a: ContractAddress) -> bool {
            !a.is_zero()
                && (a == get_contract_address() || a == self.core.read() || a == self.positions.read()
                    || a == self.router.read() || a == self.avnu.read() || a == self.vault.read()
                    || a == DEAD.try_into().unwrap())
        }
        fn _write_tiers(ref self: ContractState, rows: Span<DefaultTier>) {
            assert(check_tiers(rows), ERR_TIERS);
            let mut i: u32 = 0;
            for r in rows {
                self.tiers.write(i, *r);
                i += 1;
            }
            self.tiers_len.write(i);
        }
        /// A marketing wallet the launch may name (v7 list + the token's whitelist).
        fn _check_wallet(self: @ContractState, p: PositionV8, w: ContractAddress) {
            assert(!w.is_zero() && w != p.token && w != p.quote && !self._protocol(w), ERR_MKT_WALLET);
            let wl = IStarkPadTokenV8Dispatcher { contract_address: p.token }.snipe_whitelist();
            for a in wl {
                assert(a != w, ERR_MKT_WALLET);
            }
        }

        fn _collect(ref self: ContractState, id: u64) -> (u128, u128) {
            let p = self._known(id);
            let mut out = self._lock_id(ACT_COLLECT, id);
            let f0: u128 = Serde::deserialize(ref out).unwrap();
            let f1: u128 = Serde::deserialize(ref out).unwrap();
            let (quote_amt, token_amt) = if p.pool_key.token0 == p.token {
                (f1, f0)
            } else {
                (f0, f1)
            };
            let plat_bps = self.platform_fee.read(id);
            let share = self.terms.read(id).share_bps;
            let sp = self.split.read(id);
            let s = split_v8(quote_amt.into(), token_amt.into(), p.pool_key.fee.into(), plat_bps, p.tax_bps, sp, share);
            let tax_wallet = self._tax_wallet(id, p.creator);
            let mkt = self.marketing_to.read(id);
            if s.q_buyback > 0 {
                self.bb_pending.write(id, self.bb_pending.read(id) + s.q_buyback);
            }
            if s.t_treasury > 0 {
                self.treasury.write(id, self.treasury.read(id) + s.t_treasury);
            }
            // D-1: the marketing wallet is owed (per wallet), paid by claim_marketing
            if s.q_marketing > 0 {
                self.mkt_owed_q.write((id, mkt), self.mkt_owed_q.read((id, mkt)) + s.q_marketing);
            }
            if s.t_marketing > 0 {
                self.mkt_owed_t.write((id, mkt), self.mkt_owed_t.read((id, mkt)) + s.t_marketing);
            }
            let recipient = self.platform_recipient.read();
            Self::_send(p.quote, recipient, s.q_platform);
            Self::_send(p.token, recipient, s.t_platform);
            Self::_send(p.quote, tax_wallet, s.q_tax);
            Self::_send(p.token, tax_wallet, s.t_tax);
            Self::_send(p.quote, p.creator, s.q_creator);
            Self::_send(p.token, p.creator, s.t_creator);
            if s.q_holders > 0 {
                assert(IERC20Dispatcher { contract_address: p.quote }.approve(p.token, s.q_holders), Errors::TRANSFER);
                IStarkPadTokenV8Dispatcher { contract_address: p.token }.deposit_rewards(s.q_holders);
            }
            self
                .emit(
                    Collected {
                        id,
                        token: p.token,
                        quote_amount: quote_amt,
                        token_amount: token_amt,
                        platform_fee_bps: plat_bps,
                        share_bps: share,
                        to_platform_quote: s.q_platform,
                        to_platform_token: s.t_platform,
                        to_holders_quote: s.q_holders,
                        to_buyback_quote: s.q_buyback,
                        to_marketing_quote: s.q_marketing,
                        to_creator_quote: s.q_creator,
                        to_treasury_token: s.t_treasury,
                        to_marketing_token: s.t_marketing,
                        to_creator_token: s.t_creator,
                        tax_quote: s.q_tax,
                        tax_token: s.t_tax,
                    },
                );
            (quote_amt, token_amt)
        }

        /// Everything earned under the current terms is split under them (pool fees here, the buy tax in the token).
        fn _settle_terms(ref self: ContractState, id: u64) {
            self._collect(id);
            let p = self.position.read(id);
            IStarkPadTokenV8Dispatcher { contract_address: p.token }.split_tax();
        }

        fn _apply_split_now(ref self: ContractState, id: u64, p: PositionV8, s: Split4) {
            self._collect(id);
            self.split.write(id, s);
            // a launch whose buyback share went to 0 can't spend its kept quote any more: it goes to the holders
            if s.buyback_bps == 0 {
                let left = self.bb_pending.read(id);
                if left > 0 {
                    self.bb_pending.write(id, 0);
                    assert(IERC20Dispatcher { contract_address: p.quote }.approve(p.token, left), Errors::TRANSFER);
                    IStarkPadTokenV8Dispatcher { contract_address: p.token }.deposit_rewards(left);
                }
            }
            self.emit(SplitApplied { id, split: s });
        }

        fn _check_new_split(self: @ContractState, id: u64, p: PositionV8, s: Split4) {
            let bad = check_split(s, self.marketing_to.read(id).is_zero());
            assert(bad == 0, bad);
            if s.buyback_bps > 0 {
                assert(p.pool_key.fee.into() >= MIN_BUYBACK_POOL_FEE_BPS * Q128 / 10000, Errors::BAD_FEE);
                assert(safe_impact_sqrt_bps(p.pool_key.fee.into(), 0, p.tax_bps, s.buyback_bps) > 0, Errors::BAD_FEE);
            }
        }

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

        fn _bid_update(self: @ContractState, lid: u64, p: PositionV8, liquidity: u128) -> u256 {
            let bb = Bounds { lower: self.bid_lower.read(lid), upper: p.bounds.lower };
            let d = self
                ._core()
                .update_position(
                    p.pool_key,
                    UpdatePositionParameters {
                        salt: lid.into() + BID_SALT_OFFSET, bounds: bb, liquidity_delta: i129 { mag: liquidity, sign: false },
                    },
                );
            assert(d.amount0.mag == 0 && (d.amount1.mag == 0 || !d.amount1.sign), Errors::BAD_DELTA);
            d.amount1.mag.into()
        }

        fn _bid_in_lock(ref self: ContractState, lid: u64, p: PositionV8) -> (u128, u256, bool) {
            let core = self._core();
            let offer = self.bid_offer.read();
            assert(offer.high == 0 && offer.low > 0, Errors::BID_AMOUNT);
            let top = self.open_sqrt.read(lid);
            let price = core.get_pool_price(p.pool_key).sqrt_ratio;
            let mut restored = false;
            if price < top {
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
            let l1 = single_sided_liquidity(offer, top, false);
            let mut liq: u128 = 0;
            let mut used: u256 = 0;
            if l1 > 0 {
                let d1 = self._bid_update(lid, p, l1);
                liq = l1;
                used = d1;
                let rest = offer - d1;
                if rest > 0 && d1 > 0 {
                    let l2w: u256 = rest * l1.into() / d1;
                    let l2: u128 = l2w.try_into().expect('Locker: liquidity too large');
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

        /// One exact-in quote -> token swap in the launch pool inside the lock; pays the quote, sends the token to `to`.
        /// Returns (quote spent, tokens out).
        fn _buy_in_lock(ref self: ContractState, p: PositionV8, quote_in: u128, limit: u256, to: ContractAddress) -> (u256, u256) {
            let core = self._core();
            let is_token0 = p.pool_key.token0 == p.token;
            let d: Delta = IEkuboCoreSwapDispatcher { contract_address: core.contract_address }
                .swap(
                    p.pool_key,
                    SwapParameters {
                        amount: i129 { mag: quote_in, sign: false }, is_token1: is_token0, sqrt_ratio_limit: limit,
                        skip_ahead: 0,
                    },
                );
            let (q, t) = if is_token0 {
                (d.amount1, d.amount0)
            } else {
                (d.amount0, d.amount1)
            };
            assert(q.mag == 0 || !q.sign, Errors::BAD_DELTA);
            assert(t.mag == 0 || t.sign, Errors::BAD_DELTA);
            assert(q.mag <= quote_in, Errors::BAD_DELTA);
            if q.mag > 0 {
                assert(IERC20Dispatcher { contract_address: p.quote }.approve(core.contract_address, q.mag.into()), Errors::TRANSFER);
                core.pay(p.quote);
            }
            if t.mag > 0 {
                core.withdraw(p.token, to, t.mag);
            }
            (q.mag.into(), t.mag.into())
        }

        /// The launch checks on the token and the params (no state written). Returns the launch's terms.
        fn _check_launch(self: @ContractState, params: LaunchParamsV8, creator: ContractAddress, cfg: PlatformConfig) -> LaunchTerms {
            let LaunchParamsV8 {
                token, quote, fee, tick_spacing, initial_tick, holders_bps, buyback_bps, marketing_bps, creator_bps,
                marketing_wallet, tax_bps, platform_fee_bps, reserve,
            } = params;
            assert(token != quote && !quote.is_zero(), Errors::BAD_POOL);
            assert(self.quote_ok.read(quote), Errors::BAD_QUOTE);
            assert(self._is_launch_token(token), Errors::BAD_TOKEN);
            let t = IStarkPadTokenV8Dispatcher { contract_address: token };
            assert(t.reward_token() == quote, Errors::BAD_TOKEN);
            assert(creator == t.creator(), Errors::NOT_CREATOR);
            assert(self.by_token.read(token) == 0, Errors::TOKEN_TAKEN);
            let (w_core, w_positions, w_router) = t.wiring();
            assert(
                w_core == self.core.read() && w_positions == self.positions.read() && w_router == self.router.read(),
                Errors::BAD_WIRING,
            );
            for a in t.pass_through() {
                assert(self._protocol(a), Errors::BAD_WIRING);
            }
            let supply = IERC20Dispatcher { contract_address: token }.total_supply();
            let (early_secs, early_by, early_cap, early_wallet) = t.early_config();
            if early_secs > 0 {
                let mine = self.early_signer.read();
                assert(mine != 0 && early_by == mine, Errors::BAD_EARLY);
                assert(
                    early_cap * 10000 <= supply * MAX_EARLY_CAP_BPS && early_wallet * 10000 <= supply * MAX_EARLY_WALLET_BPS,
                    Errors::EARLY_CAPS,
                );
            }
            let (snipe_bps, snipe_secs, _, _) = t.snipe_tax();
            let wl = t.snipe_whitelist();
            assert(snipe_bps <= MAX_SNIPE_BPS && snipe_secs <= MAX_SNIPE_SECS && wl.len() <= MAX_SNIPE_WHITELIST, Errors::SNIPE_CAPS);
            assert(platform_fee_bps >= self.fee_min_bps.read() && platform_fee_bps <= self.fee_max_bps.read(), Errors::BAD_FEE);
            assert(platform_fee_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            let s = Split4 { holders_bps, buyback_bps, marketing_bps, creator_bps };
            let (_, buy_max, buy_mkt, _, _, _) = t.buy_tax();
            let bad = check_split(s, marketing_wallet.is_zero());
            assert(bad == 0, bad);
            if marketing_bps > 0 || buy_mkt > 0 || !marketing_wallet.is_zero() {
                assert(!marketing_wallet.is_zero(), ERR_MKT_WALLET);
                assert(marketing_wallet != token && marketing_wallet != quote && !self._protocol(marketing_wallet), ERR_MKT_WALLET);
                for a in wl.span() {
                    assert(*a != marketing_wallet, ERR_MKT_WALLET);
                }
            }
            assert(tax_bps <= UTILITY_TAX_CAP, Errors::BAD_TAX);
            let need = q128_of(platform_fee_bps) + q128_of(tax_bps) + MIN_BASE_FEE_BPS * Q128 / 10000;
            assert(fee.into() >= need && fee.into() < Q128, Errors::BAD_TAX);
            if buyback_bps > 0 {
                assert(fee.into() >= MIN_BUYBACK_POOL_FEE_BPS * Q128 / 10000, Errors::BAD_FEE);
                assert(safe_impact_sqrt_bps(fee.into(), 0, tax_bps, buyback_bps) > 0, Errors::BAD_FEE);
            }
            // v8: the standing buy tax and the total cost cap (spec 2.a, 2.k 1 and 3)
            assert(buy_max <= cfg.buy_tax_cap_bps && buy_max <= MAX_BUY_TAX_BPS, Errors::BUY_TAX_CAP);
            assert(tax_bps == 0 || buy_max == 0, Errors::TWO_TAXES);
            let pool_bps = pool_fee_bps(fee.into());
            let cap: u256 = cfg.total_cost_cap_bps.into();
            assert(pool_bps <= cap && pool_bps + buy_max.into() <= cap, Errors::COST_CAP);
            assert(tick_spacing > 0 && tick_spacing <= MAX_TICK_SPACING, Errors::BAD_POOL);
            assert(initial_tick.mag % tick_spacing == 0, Errors::BAD_POOL);
            let top = MAX_TICK / tick_spacing * tick_spacing;
            assert(initial_tick.mag < top, Errors::BAD_POOL);
            // the reserve airdrop: bounded list, each send > 0 to an ordinary wallet, the sum within the cap
            assert(reserve.len() <= MAX_RESERVE_DROPS, Errors::BAD_RESERVE);
            let mut r_total: u256 = 0;
            for d in reserve {
                let ReserveDrop { to, amount } = *d;
                assert(amount > 0 && !to.is_zero() && to != token && to != quote && !self._protocol(to), Errors::BAD_RESERVE);
                r_total += amount;
            }
            let r_cap = if cfg.reserve_cap_bps < MAX_RESERVE_BPS {
                cfg.reserve_cap_bps
            } else {
                MAX_RESERVE_BPS
            };
            assert(r_total * 10000 <= supply * r_cap.into(), Errors::RESERVE_CAP);
            LaunchTerms {
                share_bps: cfg.creator_share_bps,
                share_cap_bps: cfg.creator_share_cap_bps,
                platform_delay: cfg.platform_delay,
                creator_delay: cfg.creator_delay,
                total_cost_cap_bps: cfg.total_cost_cap_bps,
                buy_tax_max_bps: buy_max,
                snipe_platform_bps: cfg.snipe_platform_bps,
                snipe_creator_bps: cfg.snipe_creator_bps,
                reserve_tokens: r_total,
                opening_tokens: 0,
                opening_quote: 0,
                opening_legs: 0,
            }
        }
    }

    #[abi(embed_v0)]
    impl LockerImpl of super::IStarkPadLockerV8<ContractState> {
        fn launch(ref self: ContractState, params: LaunchParamsV8, opening: Span<OpeningBuy>) -> (u64, u128) {
            self._enter();
            let creator = get_caller_address();
            let cfg = self.cfg.read();
            let mut terms = self._check_launch(params, creator, cfg);
            let this = get_contract_address();
            let token = params.token;
            let quote = params.quote;
            let tk = IERC20Dispatcher { contract_address: token };
            let supply = tk.total_supply();
            // opening legs: recipients checked here, the rest by the token in `start`
            assert(opening.len() <= MAX_OPENING_LEGS, Errors::BAD_LEG);
            let mut total_quote: u256 = 0;
            let mut recipients: Array<ContractAddress> = array![];
            for leg in opening {
                let leg = *leg;
                let r = leg.recipient;
                assert(leg.quote_in > 0, Errors::BAD_LEG);
                assert(!r.is_zero() && r != token && r != quote && !self._protocol(r), Errors::BAD_LEG);
                assert(r != params.marketing_wallet, Errors::BAD_LEG);
                total_quote += leg.quote_in.into();
                recipients.append(r);
            }
            let is_token0 = token < quote;
            let (token0, token1) = if is_token0 {
                (token, quote)
            } else {
                (quote, token)
            };
            let tick_spacing = params.tick_spacing;
            let initial_tick = params.initial_tick;
            let top = MAX_TICK / tick_spacing * tick_spacing;
            let bounds = if is_token0 {
                Bounds { lower: initial_tick, upper: i129 { mag: top, sign: false } }
            } else {
                Bounds { lower: i129 { mag: top, sign: true }, upper: initial_tick }
            };
            let pool_key = PoolKey { token0, token1, fee: params.fee, tick_spacing, extension: this };
            let id = self.count.read() + 1;
            self.count.write(id);
            self.registered.write(id, true);
            self.by_token.write(token, id);
            self.position.write(id, PositionV8 { token, quote, pool_key, bounds, creator, tax_bps: params.tax_bps });
            self.platform_fee.write(id, params.platform_fee_bps);
            self.launch_platform_fee.write(id, params.platform_fee_bps);
            let s = Split4 {
                holders_bps: params.holders_bps, buyback_bps: params.buyback_bps, marketing_bps: params.marketing_bps,
                creator_bps: params.creator_bps,
            };
            self.split.write(id, s);
            self.marketing_to.write(id, params.marketing_wallet);
            // the reserve airdrop first: its tokens never enter the pool; the token has not started, so the sends are
            // plain transfers (no tax, no window, no tier); afterwards the recipients are ordinary holders
            let held = tk.balance_of(this);
            assert(terms.reserve_tokens <= held, Errors::TRANSFER);
            for d in params.reserve {
                let ReserveDrop { to, amount } = *d;
                InternalImpl::_send(token, to, amount);
                self.emit(ReserveSent { id, to, amount });
            }
            self._core().initialize_pool(pool_key, initial_tick);
            let mut out = self._lock_id(ACT_DEPOSIT, id);
            let liquidity: u128 = Serde::deserialize(ref out).unwrap();
            let paid: u256 = Serde::deserialize(ref out).unwrap();
            assert(liquidity > 0, Errors::NO_LIQUIDITY);
            if creator != self.platform_recipient.read() {
                assert(paid * 1000 >= supply * 799, Errors::TOO_LITTLE);
            }
            // v8: the rounding dust goes back to the creator (no automatic burn)
            let dust = held - terms.reserve_tokens - paid;
            InternalImpl::_send(token, creator, dust);
            let open = self._core().get_pool_price(pool_key).sqrt_ratio;
            let now = get_block_timestamp();
            self.bb_obs.write(id, open);
            self.bb_obs_at.write(id, now);
            self.bb_ref.write(id, open);
            self.bb_ref_at.write(id, now);
            self.open_sqrt.write(id, open);
            // the token's windows start now, with the stamped terms and the opening recipients
            let t = IStarkPadTokenV8Dispatcher { contract_address: token };
            let tiers_live = t
                .start(
                    id, terms.creator_delay, terms.snipe_platform_bps, terms.snipe_creator_bps,
                    self.platform_recipient.read(), recipients.span(), open,
                );
            if tiers_live {
                self.mw_pool.write((token0, token1), token);
            }
            // the opening bundle (spec 2.h): the creator pays every leg; each leg is a pool swap paid to its recipient
            if opening.len() > 0 {
                let q = IERC20Dispatcher { contract_address: quote };
                let before = q.balance_of(this);
                assert(q.transfer_from(creator, this, total_quote), Errors::TRANSFER);
                assert(q.balance_of(this) == before + total_quote, Errors::TRANSFER);
                let mut data: Array<felt252> = array![ACT_OPENING, id.into()];
                opening.serialize(ref data);
                let mut res = self._lock(data.span());
                let outs: Array<(u256, u256)> = Serde::deserialize(ref res).unwrap();
                let mut spent_all: u256 = 0;
                let mut got_all: u256 = 0;
                let mut i: u32 = 0;
                for leg in opening {
                    let (spent, got) = *outs.at(i);
                    assert(got >= *leg.min_out, Errors::SLIPPAGE);
                    spent_all += spent;
                    got_all += got;
                    self.emit(OpeningBought { id, recipient: *leg.recipient, quote_in: spent, tokens: got });
                    i += 1;
                }
                assert(got_all * 10000 <= supply * cfg.opening_cap_bps.into(), Errors::OPENING_CAP);
                InternalImpl::_send(quote, creator, total_quote - spent_all);
                terms.opening_tokens = got_all;
                terms.opening_quote = spent_all;
                terms.opening_legs = opening.len();
            }
            t.close_opening();
            self.terms.write(id, terms);
            self
                .emit(
                    Launched {
                        id, token, creator, quote, pool_fee: params.fee, tick_spacing, bounds, split: s,
                        marketing_wallet: params.marketing_wallet, tax_bps: params.tax_bps,
                        platform_fee_bps: params.platform_fee_bps, terms, liquidity, token_deposited: paid,
                        dust_returned: dust,
                    },
                );
            self._exit();
            (id, liquidity)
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
            assert(self.split.read(id).buyback_bps > 0, Errors::NO_BUYBACK);
            let pending = self.bb_pending.read(id);
            assert(pending > 0, Errors::NOTHING);
            let now = get_block_timestamp();
            let last = self.bb_last.read(id);
            assert(last == 0 || now >= last + MIN_INTERVAL, Errors::TOO_SOON);
            let up = p.pool_key.token0 == p.token;
            let price = self._core().get_pool_price(p.pool_key).sqrt_ratio;
            let reference = self.bb_ref.read(id);
            self._observe(id, price, now, up);
            if !in_band(price, reference, up) {
                self.emit(BuybackArmed { id, sqrt_ratio: price, reference });
                self._exit();
                return (0, 0);
            }
            assert(self.impact_sqrt_bps(id) > 0, Errors::BAD_FEE);
            self.bb_last.write(id, now);
            let max128: u256 = 0xffffffffffffffffffffffffffffffff;
            self.bb_offer.write(if pending > max128 {
                max128
            } else {
                pending
            });
            let mut out = self._lock_id(ACT_BUYBACK, id);
            self.bb_offer.write(0);
            let spent: u256 = Serde::deserialize(ref out).unwrap();
            let got: u256 = Serde::deserialize(ref out).unwrap();
            assert(spent <= pending, Errors::BAD_DELTA);
            let left = pending - spent;
            self.bb_pending.write(id, left);
            self.bb_spent.write(id, self.bb_spent.read(id) + spent);
            let burn = !self.bb_keep.read(id);
            if burn {
                self.bb_burned.write(id, self.bb_burned.read(id) + got);
            } else {
                self.bb_kept.write(id, self.bb_kept.read(id) + got);
                self.treasury.write(id, self.treasury.read(id) + got);
            }
            let after = self._core().get_pool_price(p.pool_key).sqrt_ratio;
            self
                .emit(
                    BoughtBack {
                        id, token: p.token, quote_spent: spent, tokens: got, burned: burn, sqrt_before: price,
                        sqrt_after: after, pending_left: left,
                    },
                );
            self._exit();
            (spent, got)
        }

        fn burn_treasury(ref self: ContractState, id: u64) -> u256 {
            self._enter();
            let p = self._known(id);
            assert(!self.bb_keep.read(id), Errors::BURN_OFF);
            let amount = self.treasury.read(id);
            assert(amount > 0, Errors::NOTHING);
            self.treasury.write(id, 0);
            self.bb_burned.write(id, self.bb_burned.read(id) + amount);
            InternalImpl::_send(p.token, DEAD.try_into().unwrap(), amount);
            self.emit(TreasuryBurned { id, amount });
            self._exit();
            amount
        }

        fn claim_marketing(ref self: ContractState, id: u64, wallet: ContractAddress) -> (u256, u256) {
            self._enter();
            let p = self._known(id);
            let q = self.mkt_owed_q.read((id, wallet));
            let t = self.mkt_owed_t.read((id, wallet));
            assert(q > 0 || t > 0, Errors::NOTHING);
            self.mkt_owed_q.write((id, wallet), 0);
            self.mkt_owed_t.write((id, wallet), 0);
            InternalImpl::_send(p.quote, wallet, q);
            InternalImpl::_send(p.token, wallet, t);
            self.emit(MarketingClaimed { id, to: wallet, quote_amount: q, token_amount: t });
            self._exit();
            (q, t)
        }

        fn marketing_owed(self: @ContractState, id: u64, wallet: ContractAddress) -> (u256, u256) {
            (self.mkt_owed_q.read((id, wallet)), self.mkt_owed_t.read((id, wallet)))
        }

        fn set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            let mut p = self._only_creator(id);
            assert(!new_creator.is_zero(), Errors::ZERO);
            p.creator = new_creator;
            self.position.write(id, p);
            self.emit(CreatorSet { id, creator: new_creator });
        }

        fn set_tax_receiver(ref self: ContractState, id: u64, receiver: ContractAddress) {
            self._only_creator(id);
            self.tax_to.write(id, receiver);
            self.emit(TaxReceiverSet { id, receiver });
        }

        fn propose_split(ref self: ContractState, id: u64, split: Split4) {
            let p = self._only_creator(id);
            self._check_new_split(id, p, split);
            let cur = self.split.read(id);
            if split.creator_bps <= cur.creator_bps && split.marketing_bps <= cur.marketing_bps {
                // only holders / buyback grow: a loosening, at once (a pending change is dropped)
                self._enter();
                self.pending_split.write(id, PendingSplit { split: cur, effective_at: 0 });
                self._apply_split_now(id, p, split);
                self._exit();
                return;
            }
            assert(self.pending_split.read(id).effective_at == 0, Errors::PENDING_EXISTS);
            let effective_at = get_block_timestamp() + self.terms.read(id).creator_delay;
            self.pending_split.write(id, PendingSplit { split, effective_at });
            self.emit(SplitProposed { id, split, effective_at });
        }

        fn apply_split(ref self: ContractState, id: u64) {
            let p = self._known(id);
            let ps = self.pending_split.read(id);
            assert(ps.effective_at != 0, Errors::NO_PENDING);
            assert(get_block_timestamp() >= ps.effective_at, Errors::NOT_YET);
            // the caps may have been made unreachable since (marketing wallet): re-check
            self._check_new_split(id, p, ps.split);
            self._enter();
            self.pending_split.write(id, PendingSplit { split: ps.split, effective_at: 0 });
            self._apply_split_now(id, p, ps.split);
            self._exit();
        }

        fn cancel_split(ref self: ContractState, id: u64) {
            self._only_creator(id);
            let ps = self.pending_split.read(id);
            assert(ps.effective_at != 0, Errors::NO_PENDING);
            self.pending_split.write(id, PendingSplit { split: ps.split, effective_at: 0 });
            self.emit(SplitCancelled { id });
        }

        fn propose_marketing_wallet(ref self: ContractState, id: u64, wallet: ContractAddress) {
            let p = self._only_creator(id);
            self._check_wallet(p, wallet);
            assert(self.pending_mkt.read(id).effective_at == 0, Errors::PENDING_EXISTS);
            let effective_at = get_block_timestamp() + self.terms.read(id).creator_delay;
            self.pending_mkt.write(id, PendingWallet { wallet, effective_at });
            self.emit(MarketingWalletProposed { id, wallet, effective_at });
        }

        fn apply_marketing_wallet(ref self: ContractState, id: u64) {
            let p = self._known(id);
            let pw = self.pending_mkt.read(id);
            assert(pw.effective_at != 0, Errors::NO_PENDING);
            assert(get_block_timestamp() >= pw.effective_at, Errors::NOT_YET);
            self._enter();
            // settle on change: pool fees so far accrue to the OLD wallet's account here; the token pays the old
            // wallet its marketing part of the buy tax
            self._collect(id);
            IStarkPadTokenV8Dispatcher { contract_address: p.token }.claim_tax();
            let old_wallet = self.marketing_to.read(id);
            self.marketing_to.write(id, pw.wallet);
            self.pending_mkt.write(id, PendingWallet { wallet: pw.wallet, effective_at: 0 });
            self.emit(MarketingWalletApplied { id, old_wallet, wallet: pw.wallet });
            self._exit();
        }

        fn cancel_marketing_wallet(ref self: ContractState, id: u64) {
            self._only_creator(id);
            let pw = self.pending_mkt.read(id);
            assert(pw.effective_at != 0, Errors::NO_PENDING);
            self.pending_mkt.write(id, PendingWallet { wallet: pw.wallet, effective_at: 0 });
            self.emit(MarketingWalletCancelled { id });
        }

        fn set_buyback_burn(ref self: ContractState, id: u64, burn: bool) {
            self._only_creator(id);
            self.bb_keep.write(id, !burn);
            self.emit(BuybackBurnSet { id, burn });
        }

        fn set_bid(ref self: ContractState, id: u64, depositor: ContractAddress, lower: i129) {
            let p = self._only_creator(id);
            assert(p.creator == self.platform_recipient.read(), Errors::BID_PLATFORM);
            assert(self.bid_by.read(id).is_zero(), Errors::BID_SET);
            assert(!depositor.is_zero(), Errors::ZERO);
            assert(p.pool_key.token0 == p.token, Errors::BID_TOKEN0);
            let sp = p.pool_key.tick_spacing;
            let top = MAX_TICK / sp * sp;
            assert(lower.mag % sp == 0 && (!lower.sign || lower.mag <= top), Errors::BID_BOUNDS);
            assert(i129_lt(lower, p.bounds.lower), Errors::BID_BOUNDS);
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
            let mut out = self._lock_id(ACT_BID, id);
            self.bid_offer.write(0);
            let liq: u128 = Serde::deserialize(ref out).unwrap();
            let used: u256 = Serde::deserialize(ref out).unwrap();
            let restored: bool = Serde::deserialize(ref out).unwrap();
            assert(used <= amount, Errors::BAD_DELTA);
            self.bid_liq.write(id, self.bid_liq.read(id) + liq);
            self.bid_quote.write(id, self.bid_quote.read(id) + used);
            InternalImpl::_send(p.quote, by, amount - used);
            self.emit(BidAdded { id, depositor: by, offered: amount, used, liquidity: liq, restored });
            self._exit();
            (liq, used)
        }

        fn set_config(ref self: ContractState, config: PlatformConfig) {
            self._only_owner();
            let bad = check_config(config);
            assert(bad == 0, bad);
            self.cfg.write(config);
            self.emit(ConfigSet { config });
        }

        fn set_default_tiers(ref self: ContractState, rows: Span<DefaultTier>) {
            self._only_owner();
            self._write_tiers(rows);
            self.emit(DefaultTiersSet { rows: rows.len() });
        }

        fn set_fee_range(ref self: ContractState, min_bps: u16, max_bps: u16) {
            self._only_owner();
            assert(min_bps <= max_bps && max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            self.fee_min_bps.write(min_bps);
            self.fee_max_bps.write(max_bps);
            self.emit(FeeRangeSet { min_bps, max_bps });
        }

        fn set_platform_recipient(ref self: ContractState, recipient: ContractAddress) {
            self._only_owner();
            assert(!recipient.is_zero(), Errors::ZERO);
            self.platform_recipient.write(recipient);
            self.emit(PlatformRecipientSet { recipient });
        }

        fn set_early_signer(ref self: ContractState, signer: felt252) {
            self._only_owner();
            self.early_signer.write(signer);
            self.emit(EarlySignerSet { signer });
        }

        fn set_quote(ref self: ContractState, quote: ContractAddress, allowed: bool) {
            self._only_owner();
            assert(!quote.is_zero(), Errors::ZERO);
            self.quote_ok.write(quote, allowed);
            self.emit(QuoteSet { quote, allowed });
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

        fn set_launch_share(ref self: ContractState, id: u64, bps: u16) {
            self._only_owner();
            self._known(id);
            let mut t = self.terms.read(id);
            let cur = t.share_bps;
            if bps < cur {
                self._enter();
                self._settle_terms(id);
                t.share_bps = bps;
                self.terms.write(id, t);
                // a raise pending above the new rate stays as announced; one below it is moot
                self.emit(LaunchShareLowered { id, from_bps: cur, to_bps: bps });
                self._exit();
                return;
            }
            assert(bps > cur && bps <= t.share_cap_bps, Errors::SHARE_CAP);
            assert(self.pending_share.read(id).effective_at == 0, Errors::PENDING_EXISTS);
            let effective_at = get_block_timestamp() + t.platform_delay;
            self.pending_share.write(id, PendingShare { bps, effective_at });
            self.emit(LaunchShareScheduled { id, from_bps: cur, to_bps: bps, effective_at });
        }

        fn apply_launch_share(ref self: ContractState, id: u64) {
            self._known(id);
            let ps = self.pending_share.read(id);
            assert(ps.effective_at != 0, Errors::NO_PENDING);
            assert(get_block_timestamp() >= ps.effective_at, Errors::NOT_YET);
            let mut t = self.terms.read(id);
            assert(ps.bps <= t.share_cap_bps, Errors::SHARE_CAP);
            self._enter();
            self._settle_terms(id);
            let from_bps = t.share_bps;
            t.share_bps = ps.bps;
            self.terms.write(id, t);
            self.pending_share.write(id, PendingShare { bps: 0, effective_at: 0 });
            self.emit(LaunchShareApplied { id, from_bps, to_bps: ps.bps });
            self._exit();
        }

        fn cancel_launch_share(ref self: ContractState, id: u64) {
            self._only_owner();
            self._known(id);
            assert(self.pending_share.read(id).effective_at != 0, Errors::NO_PENDING);
            self.pending_share.write(id, PendingShare { bps: 0, effective_at: 0 });
            self.emit(LaunchShareCancelled { id });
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

        fn credit_treasury(ref self: ContractState, id: u64, amount: u256) {
            let p = self._known(id);
            assert(get_caller_address() == p.token, Errors::NOT_TOKEN);
            self.treasury.write(id, self.treasury.read(id) + amount);
            self.emit(TreasuryCredited { id, amount });
        }

        fn config(self: @ContractState) -> PlatformConfig {
            self.cfg.read()
        }
        fn default_tiers(self: @ContractState) -> Array<DefaultTier> {
            let mut out: Array<DefaultTier> = array![];
            let n = self.tiers_len.read();
            let mut i: u32 = 0;
            while i < n {
                out.append(self.tiers.read(i));
                i += 1;
            }
            out
        }
        fn launch_terms(self: @ContractState, id: u64) -> LaunchTerms {
            self._known(id);
            self.terms.read(id)
        }
        fn get_split(self: @ContractState, id: u64) -> Split4 {
            self._known(id);
            self.split.read(id)
        }
        fn pending_split(self: @ContractState, id: u64) -> PendingSplit {
            self.pending_split.read(id)
        }
        fn pending_marketing(self: @ContractState, id: u64) -> PendingWallet {
            self.pending_mkt.read(id)
        }
        fn pending_share(self: @ContractState, id: u64) -> PendingShare {
            self.pending_share.read(id)
        }
        fn platform_fee_of(self: @ContractState, id: u64) -> (u16, u16) {
            (self.platform_fee.read(id), self.launch_platform_fee.read(id))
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
                treasury: self.treasury.read(id),
                burn: !self.bb_keep.read(id),
                total_kept: self.bb_kept.read(id),
            }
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
        fn position(self: @ContractState, id: u64) -> PositionV8 {
            self._known(id)
        }
        fn position_of_token(self: @ContractState, token: ContractAddress) -> u64 {
            self.by_token.read(token)
        }
        fn position_state(self: @ContractState, id: u64) -> (u128, u128, u128) {
            let p = self._known(id);
            let r = self
                ._core()
                .get_position_with_fees(p.pool_key, PositionKey { salt: id.into(), owner: get_contract_address(), bounds: p.bounds });
            (r.position.liquidity, r.fees0, r.fees1)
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
        fn token_class(self: @ContractState) -> ClassHash {
            self.token_class.read()
        }
        fn impact_sqrt_bps(self: @ContractState, id: u64) -> u256 {
            let p = self._known(id);
            safe_impact_sqrt_bps(p.pool_key.fee.into(), self.platform_fee.read(id), p.tax_bps, self.split.read(id).buyback_bps)
        }
        fn early_signer(self: @ContractState) -> felt252 {
            self.early_signer.read()
        }
        fn quote_allowed(self: @ContractState, quote: ContractAddress) -> bool {
            self.quote_ok.read(quote)
        }
        fn reserve_of(self: @ContractState, id: u64) -> u256 {
            self._known(id);
            self.terms.read(id).reserve_tokens
        }
        fn wiring_v8(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress, ContractAddress) {
            (self.core.read(), self.positions.read(), self.router.read(), self.avnu.read(), self.vault.read())
        }
        fn platform(self: @ContractState) -> (ContractAddress, u16, u16) {
            (self.platform_recipient.read(), self.fee_min_bps.read(), self.fee_max_bps.read())
        }
        fn creator_of(self: @ContractState, id: u64) -> ContractAddress {
            self._known(id).creator
        }
        fn tax_receiver(self: @ContractState, id: u64) -> ContractAddress {
            let p = self._known(id);
            self._tax_wallet(id, p.creator)
        }
        fn marketing_wallet(self: @ContractState, id: u64) -> ContractAddress {
            self._known(id);
            self.marketing_to.read(id)
        }
        fn platform_share_of(self: @ContractState, id: u64) -> u16 {
            self._known(id);
            self.terms.read(id).share_bps
        }
        fn snipe_dest(self: @ContractState) -> u8 {
            self.cfg.read().snipe_dest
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
                // the launch supply held here, minus what is already set aside (the reserve was sent before)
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
            } else if action == ACT_OPENING {
                let mut rest = data.slice(2, data.len() - 2);
                let legs: Array<OpeningBuy> = Serde::deserialize(ref rest).unwrap();
                let limit = if is_token0 {
                    MAX_SQRT_RATIO
                } else {
                    MIN_SQRT_RATIO
                };
                let mut res: Array<(u256, u256)> = array![];
                for leg in legs {
                    res.append(self._buy_in_lock(p, leg.quote_in, limit, leg.recipient));
                }
                res.serialize(ref out);
            } else {
                assert(action == ACT_BUYBACK, Errors::BAD_DELTA);
                let offer = self.bb_offer.read();
                assert(offer.high == 0 && offer.low > 0, Errors::NOTHING);
                let price = core.get_pool_price(p.pool_key).sqrt_ratio;
                let bps = safe_impact_sqrt_bps(
                    p.pool_key.fee.into(), self.platform_fee.read(lid), p.tax_bps, self.split.read(lid).buyback_bps,
                );
                // burn on (default): the bought tokens go straight to 0xdead; off: they stay here, in the treasury
                let to: ContractAddress = if self.bb_keep.read(lid) {
                    this
                } else {
                    DEAD.try_into().unwrap()
                };
                let (spent, got) = self._buy_in_lock(p, offer.low, impact_limit(price, is_token0, bps), to);
                spent.serialize(ref out);
                got.serialize(ref out);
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
        /// Market-cap tiers (spec 2.j, option F): every swap of a launch pool ends here (Ekubo skips the extension
        /// only for swaps this contract makes itself: opening legs and buybacks, which only move the price up). While a
        /// launch's tiers are live the pool price after the swap goes to its token; once the token reports the rule off
        /// for good the pool is dropped and its swaps pay one storage read here.
        fn after_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta) {
            let core = self._core();
            assert(get_caller_address() == core.contract_address, Errors::NOT_CORE);
            let key = (pool_key.token0, pool_key.token1);
            let token = self.mw_pool.read(key);
            if token.is_zero() {
                return;
            }
            let sqrt = core.get_pool_price(pool_key).sqrt_ratio;
            let tk = IStarkPadTokenV8Dispatcher { contract_address: token };
            if !tk.observe_price(sqrt) {
                self.mw_pool.write(key, Zero::zero());
            }
        }
        fn after_update_position(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta,
        ) {}
        fn before_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds) {}
        fn after_collect_fees(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta,
        ) {}
    }
}
