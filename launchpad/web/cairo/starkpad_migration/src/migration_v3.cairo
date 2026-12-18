//! StarkpadMigrationV3: the $STARKPAD move from the old token to STARKPad's own v7.1 token and pool, as built in
//! launchpad/docs/STARKPAD_MIGRATION_V3_BUILD.md (the v2 design's Appendix A "hybrid", with the owner's 2026-12-11
//! terms). It closes the v1 audit's C-1, H-1, H-2, H-3 and M-1..M-5 (docs/audit/MIGRATION_AUDIT.md).
//!
//! Terms (fixed in this class, not parameters):
//!   * new supply 1,350,000,000: the holder reserve (the snapshot total, held HERE) + the pool side (1B - reserve,
//!     in the v7 launch position) + 350,000,000 to the team wallet at launch (no lock, no vesting, not enforced here);
//!   * the launch pool: fee 4% (400 bps as the locker's q128), split holders 2500 / buyback 2500 / marketing 5000 /
//!     creator 0, platform fee 0, tax 0, marketing wallet MARKETING_WALLET. The constructor reads all of it back from
//!     the locker and refuses anything else (H-3), and also refuses a launch that has traded or a reserve that is not
//!     exactly funded.
//!
//! Phases (C-1: the contract never sells while a 1:1 claim is open):
//!   1. CLAIM window (claim_secs, 7 to 60 days at deploy; the owner may lengthen it, see below; plus paused time given
//!      back, see Pause): `migrate` takes old tokens
//!      from the snapshot holder (the caller, leaf = poseidon(MAIN_TAG, old token, snapshot block, holder, amount))
//!      and pays the same amount of new tokens from the reserve, to any recipient, never more than the leaf in total.
//!      No pool is touched (M-5) and no fee is taken.
//!   2. SWEEP (anyone, once the claim window has closed and claims are over for good): sells every handed-in old token
//!      into the old pool in one Ekubo lock (the old pool's own 1% is the only fee) and hands all the STRK to the
//!      locker's `add_bid`: locked quote-only liquidity between `bid_lower` and the opening tick of the new pool. A
//!      deposit, not a swap: no 4% fee (M-1), no price move, nothing to buy ahead of (H-2). If the new price was pushed
//!      under the opening price the locker moves it back across the empty range for free, so the first sweep can not
//!      stall (H-1). Nothing is burned: the reserve that is never claimed simply stays here (no function moves it except
//!      a claim).
//!
//! There is NO late lane (audit v3 H-1): after deploy no entry point can add or widen anyone's entitlement. The only
//! root is the snapshot root fixed in the constructor; the only claim is `migrate`, inside the claim window, before any
//! sale. Holders who miss the window are served by its length (7 to 60 days at deploy, extendable as below).
//!
//! Deadline (owner decision 2026-12-11: "a deadline, not too harsh, dynamic"): `owner` (set once at deploy, 0 = never)
//! may call `extend_claim_window(new_end)`. Rules, all in this bytecode:
//!   * only LATER: new_end > claim_until (never shortens);
//!   * only while the window is OPEN: now < claim_until, no sweep has sold anything, not paused (never reopens);
//!   * at most MAX_EXTEND_STEP (30 days) past the current end per call;
//!   * never past start + MAX_CLAIM_WINDOW (90 days), however many calls.
//! It changes nothing else: the root, the snapshot block, the total and the 1:1 rule are fixed in the constructor and
//! no entry point adds or widens anyone's entitlement (audit v3 H-1). A longer window only gives snapshot holders more
//! time to claim what their leaf already says.
//!
//! Pause (team, no fixed term, owner decision; bounded where it touches funds, audit M-2): `pauser` may pause and
//! unpause at any time, as often as it likes. While paused, `migrate` refuses. It moves nothing, changes no term and no
//! rate. Paused time is given back to the claim window when the pause ends, only if the pause BEGAN inside the open
//! window and no sweep has sold anything, and at most MAX_PAUSE_CREDIT (30 days) in total over the contract's life.
//! The sweep: refused while paused UNTIL `claim_until + SWEEP_GRACE` (30 days after the window closed); from then on
//! anyone may sweep whether or not the contract is paused, so the pause can never hold the migrated value for good.
//! Hard bounds (worst case, every lever pulled): claim_until <= start + 90 + 30 = 120 days; anyone can run the sale no
//! later than 150 days after the start. Because MAX_PAUSE_CREDIT <= SWEEP_GRACE, a pause that outlives the grace can
//! never reopen claims when it is lifted. After the grace the pauser can still flip the flag, but it then blocks
//! nothing: claims are closed for good, the sweep and `recycle_rewards` ignore it.
//! Nothing a user owns is ever held here: claims are atomic exchanges. `recycle_rewards` and every view work while
//! paused.
//!
//! No upgrade, no withdraw. The owner key's only power is lengthening an open window within the bounds above; the
//! pauser's only power is the pause above. Old tokens leave only into the old pool (core); new tokens only to
//! claimants; STRK only to the locker's bid position or, as rounding dust, to the new token's holder rewards.

use starknet::ContractAddress;
use starkpad::ekubo::{PoolKey, i129};

pub const MAIN_TAG: felt252 = 'STARKPAD_MIG_V3';
pub const ONE: u256 = 1_000_000_000_000_000_000;
/// 1,350,000,000 new tokens (18 decimals).
pub const NEW_SUPPLY: u256 = 1_350_000_000_000_000_000_000_000_000;
/// Holder reserve + pool side = 1,000,000,000; the team's 350,000,000 is the rest.
pub const HOLDERS_AND_POOL: u256 = 1_000_000_000_000_000_000_000_000_000;
pub const TEAM: u256 = 350_000_000_000_000_000_000_000_000;
/// 4% as the v7 locker's q128_of(400) = 400 * 2^128 / 10000.
pub const POOL_FEE: u128 = 0xa3d70a3d70a3d70a3d70a3d70a3d70a;
pub const SPLIT_HOLDERS: u16 = 2500;
pub const SPLIT_BUYBACK: u16 = 2500;
pub const SPLIT_MARKETING: u16 = 5000;
pub const SPLIT_CREATOR: u16 = 0;
/// The owner fee wallet: marketing wallet, v7 owner and platform recipient.
pub const MARKETING_WALLET: felt252 = 0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5;
pub const MIN_CLAIM_SECS: u64 = 604_800; // 7 days (the constructor's bound on the initial window)
pub const MAX_CLAIM_SECS: u64 = 5_184_000; // 60 days (the constructor's bound on the initial window)
/// `extend_claim_window`: at most this far past the current end per call (30 days).
pub const MAX_EXTEND_STEP: u64 = 2_592_000;
/// `extend_claim_window`: never past start + this (90 days).
pub const MAX_CLAIM_WINDOW: u64 = 7_776_000;
/// Paused time given back to the claim window, in total over the contract's life (30 days). Must stay <= SWEEP_GRACE.
pub const MAX_PAUSE_CREDIT: u64 = 2_592_000;
/// From claim_until + SWEEP_GRACE (30 days) the sweep ignores the pause (audit M-2).
pub const SWEEP_GRACE: u64 = 2_592_000;
/// The new pool's tick spacing (audit L-2: pinned, not whatever the launch used).
pub const SPACING: u128 = 19802;
/// Opening-tick sanity band against the old pool's spot at deploy (audit L-2 / M-3 point 5), as sqrt-price factors
/// scaled by 1e18: open tick <= old spot tick + 19,802 (sqrt factor 1.000001^9,901, rounded up) and
/// open tick >= old spot tick - 1,000,000 (about -63% in price; sqrt factor 1.000001^-500,000, rounded down).
/// A guard against a stale or mistyped tick in a pool that can never be re-opened, not a price oracle.
pub const BAND_UP_E18: u256 = 1_009_950_172_067_459_225;
pub const BAND_DOWN_E18: u256 = 606_530_811_345_216_217;
pub const E18: u256 = 1_000_000_000_000_000_000;
/// What the v7 launch may burn as rounding dust when it sizes its position (wei).
pub const LAUNCH_DUST: u256 = 1_000_000_000_000;
pub const MIN_SQRT_RATIO: u256 = 18447191164202170524;
const MAX_I129: u256 = 0x7fffffffffffffffffffffffffffffff;
pub const DEAD: felt252 = 0xdead;
const ACT_SELL: felt252 = 'MIG3_SELL';

#[derive(Copy, Drop, Serde)]
pub struct MigrationParamsV3 {
    pub old_token: ContractAddress,
    pub new_token: ContractAddress,
    /// STRK: the quote of both pools and the new token's reward token.
    pub quote: ContractAddress,
    pub core: ContractAddress,
    /// The v7.1 locker that launched the new token (the launch is looked up by token).
    pub locker: ContractAddress,
    pub old_pool: PoolKey,
    pub root: felt252,
    pub snapshot_block: u64,
    /// The sum of the snapshot tree's amounts = the reserve sent here before this contract is deployed.
    pub main_total: u256,
    /// The opening tick (the launch position's lower bound) and the bid's lower tick, both as committed in the kit.
    pub open_tick: i129,
    pub bid_lower: i129,
    pub claim_secs: u64,
    /// The team's pause key (0 = no pause, ever).
    pub pauser: ContractAddress,
    /// The owner key: may only lengthen an open claim window, within MAX_EXTEND_STEP / MAX_CLAIM_WINDOW (0 = never).
    pub owner: ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct SetupV3 {
    pub old_token: ContractAddress,
    pub new_token: ContractAddress,
    pub quote: ContractAddress,
    pub core: ContractAddress,
    pub locker: ContractAddress,
    pub launch_id: u64,
    pub root: felt252,
    pub snapshot_block: u64,
    pub main_total: u256,
    pub pauser: ContractAddress,
    pub owner: ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct WindowsV3 {
    pub start: u64,
    pub claim_until: u64,
    pub paused: bool,
    pub paused_at: u64,
    pub paused_total: u64,
    pub swept_at: u64,
    pub swept_block: u64,
    /// The window length chosen at deploy.
    pub claim_secs: u64,
    /// The owner's extensions, in total. claim_until == start + claim_secs + extended_by + pause_credit, always.
    pub extended_by: u64,
    /// Paused time given back to the window, in total (<= MAX_PAUSE_CREDIT).
    pub pause_credit: u64,
    /// start + MAX_CLAIM_WINDOW: no extension may end later.
    pub extend_cap: u64,
    /// claim_until + SWEEP_GRACE: from then on the sweep ignores the pause.
    pub sweep_free_at: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct TotalsV3 {
    pub migrated: u256,
    pub old_sold: u256,
    pub strk_out: u256,
    pub strk_to_bids: u256,
    pub liquidity_added: u128,
    pub dust_to_rewards: u256,
    pub rewards_recycled: u256,
    pub sweeps: u64,
}

/// 0 claim window open, 1 claims closed / first sweep allowed, 2 swept: claims over for good (only leftover sweeps).
pub const PHASE_CLAIM: u8 = 0;
pub const PHASE_SWEEP: u8 = 1;
pub const PHASE_DONE: u8 = 2;

#[starknet::interface]
pub trait IStarkpadMigrationV3<T> {
    /// Hand in `amount` old tokens (approve first, same multicall) for `amount` new tokens to `recipient`, inside the
    /// claim window. The caller must be the leaf's holder; returns the caller's claimed total.
    fn migrate(ref self: T, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256;
    /// Anyone, after the claim window: sell every handed-in old token in the old pool and add the STRK as locked bid
    /// liquidity. Returns (old sold, STRK out, STRK into the bids, liquidity added); zeros when there is nothing to do
    /// or the bid can not take it yet (later sweeps only, see the locker's `bid_ready`).
    fn sweep(ref self: T) -> (u256, u256, u256, u128);
    /// Anyone: hand this contract's holder rewards (it holds the reserve) back to the new token's holders.
    fn recycle_rewards(ref self: T) -> u256;
    fn pause(ref self: T);
    fn unpause(ref self: T);
    /// The owner only: move the end of the OPEN, unpaused, unswept claim window to `new_end` (later than now's end, at
    /// most 30 days later, at most start + 90 days). Returns the new end. Adds no entitlement.
    fn extend_claim_window(ref self: T, new_end: u64) -> u64;

    fn claimed(self: @T, account: ContractAddress) -> u256;
    fn setup(self: @T) -> SetupV3;
    /// (old pool, new pool, launch id, opening tick, bid lower tick).
    fn pools(self: @T) -> (PoolKey, PoolKey, u64, i129, i129);
    fn windows(self: @T) -> WindowsV3;
    fn totals(self: @T) -> TotalsV3;
    fn phase(self: @T) -> u8;
    fn pending_old(self: @T) -> u256;
    fn reserve_left(self: @T) -> u256;
    fn leaf_of(self: @T, account: ContractAddress, amount: u256) -> felt252;
}

/// Ekubo core, the slice used here (starkpad::ekubo types, Ekubo's mainnet ABI layout).
#[starknet::interface]
pub trait IEkuboCoreV3<T> {
    fn get_pool_price(self: @T, pool_key: PoolKey) -> starkpad::ekubo::PoolPrice;
    fn lock(ref self: T, data: Span<felt252>) -> Span<felt252>;
    fn swap(ref self: T, pool_key: PoolKey, params: starkpad::tax_pool::SwapParameters) -> starkpad::tax_pool::Delta;
    fn pay(ref self: T, token_address: ContractAddress);
    fn withdraw(ref self: T, token_address: ContractAddress, recipient: ContractAddress, amount: u128);
}

/// The slice of StarkPadTokenV7 used here: holder rewards and supply.
#[starknet::interface]
pub trait IRewardTokenV3<T> {
    fn reward_token(self: @T) -> ContractAddress;
    fn claim(ref self: T) -> u256;
    fn deposit_rewards(ref self: T, amount: u256);
}

#[starknet::interface]
pub trait ICoreLockerV3<T> {
    fn locked(ref self: T, id: u32, data: Span<felt252>) -> Span<felt252>;
}

pub fn leaf_of(tag: felt252, old_token: ContractAddress, block: u64, holder: ContractAddress, amount: u256) -> felt252 {
    core::poseidon::poseidon_hash_span(
        array![tag, old_token.into(), block.into(), holder.into(), amount.low.into(), amount.high.into()].span(),
    )
}

pub fn merkle_root_of(leaf: felt252, proof: Span<felt252>) -> felt252 {
    let mut h = leaf;
    for p in proof {
        let a: u256 = h.into();
        let b: u256 = (*p).into();
        h =
            if a < b {
                core::poseidon::poseidon_hash_span(array![h, *p].span())
            } else {
                core::poseidon::poseidon_hash_span(array![*p, h].span())
            };
    }
    h
}

pub fn i129_eq(a: i129, b: i129) -> bool {
    (a.mag == 0 && b.mag == 0) || (a.mag == b.mag && a.sign == b.sign)
}

pub mod Errors {
    pub const ZERO: felt252 = 'MIG3: zero address';
    pub const ORIENTATION: felt252 = 'MIG3: token must be token0';
    pub const POOL: felt252 = 'MIG3: pool/token mismatch';
    pub const REWARD: felt252 = 'MIG3: reward token != quote';
    pub const ROOT: felt252 = 'MIG3: zero root';
    pub const TOTAL: felt252 = 'MIG3: bad total';
    pub const WINDOWS: felt252 = 'MIG3: bad windows';
    pub const OLD_POOL: felt252 = 'MIG3: old pool not live';
    pub const CORE: felt252 = 'MIG3: core != locker core';
    pub const SPACING: felt252 = 'MIG3: tick spacing not 19802';
    pub const BAND: felt252 = 'MIG3: open tick out of band';
    pub const NO_LAUNCH: felt252 = 'MIG3: no launch';
    pub const FEE: felt252 = 'MIG3: launch fee not 4%';
    pub const SPLIT: felt252 = 'MIG3: launch split mismatch';
    pub const MARKETING: felt252 = 'MIG3: marketing wallet';
    pub const PLATFORM: felt252 = 'MIG3: platform fee or tax';
    pub const CREATOR: felt252 = 'MIG3: creator not platform';
    pub const BOUNDS: felt252 = 'MIG3: opening tick mismatch';
    pub const BID: felt252 = 'MIG3: bid not ours';
    pub const TRADED: felt252 = 'MIG3: launch already traded';
    pub const SUPPLY: felt252 = 'MIG3: supply not 1.35B';
    pub const RESERVE: felt252 = 'MIG3: reserve not funded';
    pub const POOL_SIDE: felt252 = 'MIG3: pool side not 1B-reserve';
    pub const NOTHING: felt252 = 'MIG3: nothing to migrate';
    pub const BAD_PROOF: felt252 = 'MIG3: bad proof';
    pub const OVER: felt252 = 'MIG3: over snapshot amount';
    pub const OVER_TOTAL: felt252 = 'MIG3: over total';
    pub const CLOSED: felt252 = 'MIG3: claims closed';
    pub const OPEN: felt252 = 'MIG3: claims still open';
    pub const PAUSED: felt252 = 'MIG3: paused';
    pub const NOT_PAUSER: felt252 = 'MIG3: not pauser';
    pub const NOT_PAUSED: felt252 = 'MIG3: not paused';
    pub const NOT_OWNER: felt252 = 'MIG3: not owner';
    pub const NOT_LATER: felt252 = 'MIG3: end not later';
    pub const STEP: felt252 = 'MIG3: over 30 days per call';
    pub const CAP: felt252 = 'MIG3: past the 90-day cap';
    pub const TRANSFER: felt252 = 'MIG3: transfer failed';
    pub const NOT_CORE: felt252 = 'MIG3: not core';
    pub const DELTA: felt252 = 'MIG3: bad delta';
    pub const REENTRY: felt252 = 'MIG3: reentry';
}

#[starknet::contract]
pub mod StarkpadMigrationV3 {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_number, get_block_timestamp, get_caller_address, get_contract_address};
    use starkpad::buyback_locker::{IStarkPadBuybackLockerDispatcher, IStarkPadBuybackLockerDispatcherTrait};
    use starkpad::ekubo::{PoolKey, i129};
    use starkpad::tax_pool::SwapParameters;
    use super::{
        ACT_SELL, BAND_DOWN_E18, BAND_UP_E18, E18, Errors, HOLDERS_AND_POOL, IEkuboCoreV3Dispatcher,
        IEkuboCoreV3DispatcherTrait, IRewardTokenV3Dispatcher, IRewardTokenV3DispatcherTrait, LAUNCH_DUST, MAIN_TAG,
        MARKETING_WALLET, MAX_CLAIM_SECS, MAX_CLAIM_WINDOW, MAX_EXTEND_STEP, MAX_I129, MAX_PAUSE_CREDIT, MIN_CLAIM_SECS,
        MIN_SQRT_RATIO, MigrationParamsV3, NEW_SUPPLY, PHASE_CLAIM, PHASE_DONE, PHASE_SWEEP, POOL_FEE, SPACING,
        SPLIT_BUYBACK, SPLIT_CREATOR, SPLIT_HOLDERS, SPLIT_MARKETING, SWEEP_GRACE, SetupV3, TotalsV3, WindowsV3, i129_eq,
        leaf_of, merkle_root_of,
    };

    #[storage]
    struct Storage {
        old_token: ContractAddress,
        new_token: ContractAddress,
        quote: ContractAddress,
        core: ContractAddress,
        locker: ContractAddress,
        launch_id: u64,
        old_pool: PoolKey,
        new_pool: PoolKey,
        open_tick: i129,
        bid_lower: i129,
        root: felt252,
        snapshot_block: u64,
        main_total: u256,
        start: u64,
        claim_until: u64,
        claim_secs: u64,
        extended_by: u64,
        pause_credit: u64,
        owner: ContractAddress,
        pauser: ContractAddress,
        paused: bool,
        paused_at: u64,
        paused_total: u64,
        swept_at: u64,
        swept_block: u64,
        claimed: Map<ContractAddress, u256>,
        migrated: u256,
        old_sold: u256,
        strk_out: u256,
        strk_to_bids: u256,
        liquidity_added: u128,
        dust: u256,
        recycled: u256,
        sweeps: u64,
        entered: bool,
        locking: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Configured: Configured,
        Migrated: Migrated,
        Swept: Swept,
        SweepWaiting: SweepWaiting,
        Recycled: Recycled,
        Paused: Paused,
        Unpaused: Unpaused,
        ClaimWindowExtended: ClaimWindowExtended,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Configured {
        pub launch_id: u64,
        pub root: felt252,
        pub snapshot_block: u64,
        pub main_total: u256,
        pub claim_until: u64,
        pub pauser: ContractAddress,
        pub owner: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Migrated {
        #[key]
        pub holder: ContractAddress,
        pub recipient: ContractAddress,
        pub amount: u256,
        pub claimed: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Swept {
        #[key]
        pub caller: ContractAddress,
        pub old_sold: u256,
        pub strk_out: u256,
        pub strk_to_bids: u256,
        pub liquidity: u128,
        pub dust_to_rewards: u256,
        pub old_sqrt_before: u256,
        pub old_sqrt_after: u256,
        pub new_sqrt_after: u256,
        pub first: bool,
    }
    /// A later sweep that could not run yet: the new price sits inside a bid range that already holds liquidity (or the
    /// old pool is at its lowest price). Nothing moved; anyone may retry.
    #[derive(Drop, starknet::Event)]
    pub struct SweepWaiting {
        pub pending_old: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Recycled {
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Paused {
        pub at: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Unpaused {
        pub at: u64,
        pub paused_for: u64,
        /// The part of `paused_for` given back to the window (0 when the pause began after the end, after a sale, or
        /// once MAX_PAUSE_CREDIT is used up).
        pub credited: u64,
        pub claim_until: u64,
    }
    /// The owner lengthened the open claim window. Entitlement is unchanged.
    #[derive(Drop, starknet::Event)]
    pub struct ClaimWindowExtended {
        pub old_until: u64,
        pub new_until: u64,
        /// All extensions so far (seconds).
        pub extended_by: u64,
        pub at: u64,
    }

    /// Deployed in the launch multicall AFTER the launch, `set_bid` and the reserve transfer: everything is checked here
    /// once, against the locker's own state, and the whole multicall reverts on any mismatch (H-3).
    #[constructor]
    fn constructor(ref self: ContractState, params: MigrationParamsV3) {
        let p = params;
        assert(
            !p.old_token.is_zero() && !p.new_token.is_zero() && !p.quote.is_zero() && !p.core.is_zero()
                && !p.locker.is_zero(),
            Errors::ZERO,
        );
        assert(p.old_token != p.new_token, Errors::POOL);
        assert(p.old_pool.token0 == p.old_token && p.old_pool.token1 == p.quote, Errors::ORIENTATION);
        assert(p.new_token < p.quote, Errors::ORIENTATION);
        assert(IRewardTokenV3Dispatcher { contract_address: p.new_token }.reward_token() == p.quote, Errors::REWARD);
        assert(p.root != 0, Errors::ROOT);
        assert(p.main_total > 0 && p.main_total < HOLDERS_AND_POOL, Errors::TOTAL);
        assert(p.claim_secs >= MIN_CLAIM_SECS && p.claim_secs <= MAX_CLAIM_SECS, Errors::WINDOWS);

        // --- the launch, read back from the locker (H-3) -------------------------------------------------------------
        let lk = IStarkPadBuybackLockerDispatcher { contract_address: p.locker };
        // L-2: the core passed here is the one the locker launched into (checked before anything calls p.core)
        let (lk_core, _) = lk.config();
        assert(lk_core == p.core, Errors::CORE);
        let id = lk.position_of_token(p.new_token);
        assert(id != 0, Errors::NO_LAUNCH);
        let pos = lk.position(id);
        assert(pos.token == p.new_token && pos.quote == p.quote, Errors::POOL);
        let key = pos.pool_key;
        assert(key.token0 == p.new_token && key.token1 == p.quote && key.extension == p.locker, Errors::POOL);
        assert(key.fee == POOL_FEE, Errors::FEE);
        assert(key.tick_spacing == SPACING, Errors::SPACING);
        let (platform, _, _) = lk.platform();
        assert(pos.creator == platform, Errors::CREATOR);
        let terms = lk.terms(id);
        assert(
            terms.platform_fee_bps == 0 && terms.launch_platform_fee_bps == 0 && terms.tax_bps == 0
                && terms.burn_bps == 0,
            Errors::PLATFORM,
        );
        let s = lk.get_split(id);
        assert(
            s.holders_bps == SPLIT_HOLDERS && s.buyback_bps == SPLIT_BUYBACK && s.marketing_bps == SPLIT_MARKETING
                && s.creator_bps == SPLIT_CREATOR,
            Errors::SPLIT,
        );
        let mkt: ContractAddress = MARKETING_WALLET.try_into().unwrap();
        assert(s.marketing_wallet == mkt, Errors::MARKETING);
        assert(i129_eq(pos.bounds.lower, p.open_tick), Errors::BOUNDS);
        let this = get_contract_address();
        let bid = lk.bid(id);
        assert(bid.depositor == this && i129_eq(bid.lower, p.bid_lower) && bid.liquidity == 0, Errors::BID);
        let core = IEkuboCoreV3Dispatcher { contract_address: p.core };
        assert(core.get_pool_price(key).sqrt_ratio == bid.open_sqrt, Errors::TRADED);
        // L-2: the old pool key names a live pool (a wrong fee, spacing or extension would make every sweep revert)
        let old_sqrt = core.get_pool_price(p.old_pool).sqrt_ratio;
        assert(old_sqrt != 0, Errors::OLD_POOL);
        // M-3 point 5: the opening price sits in [old spot - 1,000,000 ticks, old spot + 19,802 ticks] (both pools are
        // token/STRK with the token as token0, so their sqrt prices compare directly)
        let o = bid.open_sqrt;
        assert(o * E18 <= old_sqrt * BAND_UP_E18 && o * E18 >= old_sqrt * BAND_DOWN_E18, Errors::BAND);

        // --- supply accounting: 1.35B = reserve (here) + pool side (core) + team (the rest) -----------------------------
        let nt = IERC20Dispatcher { contract_address: p.new_token };
        assert(nt.total_supply() == NEW_SUPPLY, Errors::SUPPLY);
        assert(nt.balance_of(this) == p.main_total, Errors::RESERVE);
        let pool_side = HOLDERS_AND_POOL - p.main_total;
        let in_core = nt.balance_of(p.core);
        assert(in_core <= pool_side && pool_side - in_core <= LAUNCH_DUST, Errors::POOL_SIDE);

        let now = get_block_timestamp();
        self.old_token.write(p.old_token);
        self.new_token.write(p.new_token);
        self.quote.write(p.quote);
        self.core.write(p.core);
        self.locker.write(p.locker);
        self.launch_id.write(id);
        self.old_pool.write(p.old_pool);
        self.new_pool.write(key);
        self.open_tick.write(p.open_tick);
        self.bid_lower.write(p.bid_lower);
        self.root.write(p.root);
        self.snapshot_block.write(p.snapshot_block);
        self.main_total.write(p.main_total);
        self.start.write(now);
        self.claim_until.write(now + p.claim_secs);
        self.claim_secs.write(p.claim_secs);
        self.pauser.write(p.pauser);
        self.owner.write(p.owner);
        self
            .emit(
                Configured {
                    launch_id: id,
                    root: p.root,
                    snapshot_block: p.snapshot_block,
                    main_total: p.main_total,
                    claim_until: now + p.claim_secs, pauser: p.pauser, owner: p.owner,
                },
            );
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _enter(ref self: ContractState) {
            assert(!self.entered.read(), Errors::REENTRY);
            self.entered.write(true);
        }
        fn _exit(ref self: ContractState) {
            self.entered.write(false);
        }
        fn _not_paused(self: @ContractState) {
            assert(!self.paused.read(), Errors::PAUSED);
        }
        /// The one 1:1 exchange: old in (balance-delta checked), new out from the reserve.
        fn _swap_in(ref self: ContractState, holder: ContractAddress, recipient: ContractAddress, amount: u256) {
            let this = get_contract_address();
            let old = IERC20Dispatcher { contract_address: self.old_token.read() };
            let before = old.balance_of(this);
            assert(old.transfer_from(holder, this, amount), Errors::TRANSFER);
            assert(old.balance_of(this) == before + amount, Errors::TRANSFER);
            assert(IERC20Dispatcher { contract_address: self.new_token.read() }.transfer(recipient, amount), Errors::TRANSFER);
        }
        fn _check_main(self: @ContractState, holder: ContractAddress, entitled: u256, proof: Span<felt252>) {
            let leaf = leaf_of(MAIN_TAG, self.old_token.read(), self.snapshot_block.read(), holder, entitled);
            assert(merkle_root_of(leaf, proof) == self.root.read(), Errors::BAD_PROOF);
        }
        fn _phase(self: @ContractState) -> u8 {
            if self.swept_at.read() != 0 {
                return PHASE_DONE;
            }
            if get_block_timestamp() < self.claim_until.read() {
                PHASE_CLAIM
            } else {
                PHASE_SWEEP
            }
        }
    }

    #[abi(embed_v0)]
    impl MigrationImpl of super::IStarkpadMigrationV3<ContractState> {
        fn migrate(ref self: ContractState, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256 {
            self._enter();
            self._not_paused();
            // C-1: 1:1 only inside the claim window, and never once a sweep has sold anything
            assert(self.swept_at.read() == 0 && get_block_timestamp() < self.claim_until.read(), Errors::CLOSED);
            assert(amount > 0, Errors::NOTHING);
            assert(!recipient.is_zero(), Errors::ZERO);
            let holder = get_caller_address();
            self._check_main(holder, entitled, proof);
            let done = self.claimed.read(holder) + amount;
            assert(done <= entitled, Errors::OVER);
            let total = self.migrated.read() + amount;
            assert(total <= self.main_total.read(), Errors::OVER_TOTAL);
            self.claimed.write(holder, done);
            self.migrated.write(total);
            self._swap_in(holder, recipient, amount);
            self.emit(Migrated { holder, recipient, amount, claimed: done });
            self._exit();
            done
        }

        fn sweep(ref self: ContractState) -> (u256, u256, u256, u128) {
            self._enter();
            let now = get_block_timestamp();
            let cu = self.claim_until.read();
            assert(now >= cu, Errors::OPEN);
            // audit M-2: the pause holds the sweep back for at most SWEEP_GRACE after the window closed; from then on
            // anyone may sweep, paused or not (the destination is fixed: the locker's bid; nothing goes to anyone)
            if self.paused.read() {
                assert(now >= cu + SWEEP_GRACE, Errors::PAUSED);
            }
            let this = get_contract_address();
            let old = IERC20Dispatcher { contract_address: self.old_token.read() };
            let pending = old.balance_of(this);
            if pending == 0 {
                self._exit();
                return (0, 0, 0, 0);
            }
            let core = IEkuboCoreV3Dispatcher { contract_address: self.core.read() };
            let old_pool = self.old_pool.read();
            let so = core.get_pool_price(old_pool).sqrt_ratio;
            let lk = IStarkPadBuybackLockerDispatcher { contract_address: self.locker.read() };
            let id = self.launch_id.read();
            // the bid must be able to take the STRK before anything is sold (always true for the first sweep: H-1)
            if so <= MIN_SQRT_RATIO + 1 || !lk.bid_ready(id) {
                self.emit(SweepWaiting { pending_old: pending });
                self._exit();
                return (0, 0, 0, 0);
            }
            let sell: u256 = if pending > MAX_I129 {
                MAX_I129
            } else {
                pending
            };
            let mut data: Array<felt252> = array![ACT_SELL];
            sell.serialize(ref data);
            self.locking.write(true);
            let mut out = core.lock(data.span());
            self.locking.write(false);
            let x: u256 = Serde::deserialize(ref out).unwrap();
            let s_out: u256 = Serde::deserialize(ref out).unwrap();
            let quote = IERC20Dispatcher { contract_address: self.quote.read() };
            let (mut liq, mut used, mut dust) = (0_u128, 0_u256, 0_u256);
            if s_out > 0 {
                assert(quote.approve(lk.contract_address, s_out), Errors::TRANSFER);
                let (l, u) = lk.add_bid(id, s_out);
                liq = l;
                used = u;
                assert(used <= s_out, Errors::DELTA);
                dust = s_out - used;
                if dust > 0 {
                    // rounding dust (wei): to the new token's holders, never kept here
                    let new_token = self.new_token.read();
                    assert(quote.approve(new_token, dust), Errors::TRANSFER);
                    IRewardTokenV3Dispatcher { contract_address: new_token }.deposit_rewards(dust);
                }
            }
            let first = self.swept_at.read() == 0 && x > 0;
            if first {
                self.swept_at.write(get_block_timestamp());
                self.swept_block.write(get_block_number());
            }
            self.old_sold.write(self.old_sold.read() + x);
            self.strk_out.write(self.strk_out.read() + s_out);
            self.strk_to_bids.write(self.strk_to_bids.read() + used);
            self.liquidity_added.write(self.liquidity_added.read() + liq);
            self.dust.write(self.dust.read() + dust);
            if x > 0 {
                self.sweeps.write(self.sweeps.read() + 1);
            }
            let so2 = core.get_pool_price(old_pool).sqrt_ratio;
            let sn2 = core.get_pool_price(self.new_pool.read()).sqrt_ratio;
            self
                .emit(
                    Swept {
                        caller: get_caller_address(), old_sold: x, strk_out: s_out, strk_to_bids: used, liquidity: liq,
                        dust_to_rewards: dust, old_sqrt_before: so, old_sqrt_after: so2, new_sqrt_after: sn2, first,
                    },
                );
            self._exit();
            (x, s_out, used, liq)
        }

        fn recycle_rewards(ref self: ContractState) -> u256 {
            self._enter();
            let this = get_contract_address();
            let new_token = self.new_token.read();
            let quote = IERC20Dispatcher { contract_address: self.quote.read() };
            IRewardTokenV3Dispatcher { contract_address: new_token }.claim();
            let amount = quote.balance_of(this);
            if amount > 0 {
                assert(quote.approve(new_token, amount), Errors::TRANSFER);
                IRewardTokenV3Dispatcher { contract_address: new_token }.deposit_rewards(amount);
                self.recycled.write(self.recycled.read() + amount);
                self.emit(Recycled { amount });
            }
            self._exit();
            amount
        }

        fn pause(ref self: ContractState) {
            let g = self.pauser.read();
            assert(!g.is_zero() && get_caller_address() == g, Errors::NOT_PAUSER);
            assert(!self.paused.read(), Errors::PAUSED);
            let now = get_block_timestamp();
            self.paused.write(true);
            self.paused_at.write(now);
            self.emit(Paused { at: now });
        }

        fn unpause(ref self: ContractState) {
            let g = self.pauser.read();
            assert(!g.is_zero() && get_caller_address() == g, Errors::NOT_PAUSER);
            assert(self.paused.read(), Errors::NOT_PAUSED);
            let now = get_block_timestamp();
            let at = self.paused_at.read();
            let d = now - at;
            // paused time is given back to the window only when the pause began inside it, never after a sale (C-1),
            // and at most MAX_PAUSE_CREDIT in total. As MAX_PAUSE_CREDIT <= SWEEP_GRACE, a pause lifted after the
            // grace can not reopen claims: cu + credit <= cu + SWEEP_GRACE <= now.
            let mut cu = self.claim_until.read();
            let mut credited = 0_u64;
            if self.swept_at.read() == 0 && at < cu {
                let left = MAX_PAUSE_CREDIT - self.pause_credit.read();
                credited = if d < left {
                    d
                } else {
                    left
                };
                cu += credited;
                self.claim_until.write(cu);
                self.pause_credit.write(self.pause_credit.read() + credited);
            }
            self.paused.write(false);
            self.paused_total.write(self.paused_total.read() + d);
            self.emit(Unpaused { at: now, paused_for: d, credited, claim_until: cu });
        }

        fn extend_claim_window(ref self: ContractState, new_end: u64) -> u64 {
            let o = self.owner.read();
            assert(!o.is_zero() && get_caller_address() == o, Errors::NOT_OWNER);
            assert(!self.paused.read(), Errors::PAUSED);
            let now = get_block_timestamp();
            let cu = self.claim_until.read();
            // only an open window: never reopens a closed one, never after a sale
            assert(self.swept_at.read() == 0 && now < cu, Errors::CLOSED);
            assert(new_end > cu, Errors::NOT_LATER);
            assert(new_end - cu <= MAX_EXTEND_STEP, Errors::STEP);
            assert(new_end <= self.start.read() + MAX_CLAIM_WINDOW, Errors::CAP);
            let ext = self.extended_by.read() + (new_end - cu);
            self.claim_until.write(new_end);
            self.extended_by.write(ext);
            self.emit(ClaimWindowExtended { old_until: cu, new_until: new_end, extended_by: ext, at: now });
            new_end
        }

        fn claimed(self: @ContractState, account: ContractAddress) -> u256 {
            self.claimed.read(account)
        }
        fn setup(self: @ContractState) -> SetupV3 {
            SetupV3 {
                old_token: self.old_token.read(),
                new_token: self.new_token.read(),
                quote: self.quote.read(),
                core: self.core.read(),
                locker: self.locker.read(),
                launch_id: self.launch_id.read(),
                root: self.root.read(),
                snapshot_block: self.snapshot_block.read(),
                main_total: self.main_total.read(),
                pauser: self.pauser.read(),
                owner: self.owner.read(),
            }
        }
        fn pools(self: @ContractState) -> (PoolKey, PoolKey, u64, i129, i129) {
            (self.old_pool.read(), self.new_pool.read(), self.launch_id.read(), self.open_tick.read(), self.bid_lower.read())
        }
        fn windows(self: @ContractState) -> WindowsV3 {
            let start = self.start.read();
            let cu = self.claim_until.read();
            WindowsV3 {
                start,
                claim_until: cu,
                paused: self.paused.read(),
                paused_at: self.paused_at.read(),
                paused_total: self.paused_total.read(),
                swept_at: self.swept_at.read(),
                swept_block: self.swept_block.read(),
                claim_secs: self.claim_secs.read(),
                extended_by: self.extended_by.read(),
                pause_credit: self.pause_credit.read(),
                extend_cap: start + MAX_CLAIM_WINDOW,
                sweep_free_at: cu + SWEEP_GRACE,
            }
        }
        fn totals(self: @ContractState) -> TotalsV3 {
            TotalsV3 {
                migrated: self.migrated.read(),
                old_sold: self.old_sold.read(),
                strk_out: self.strk_out.read(),
                strk_to_bids: self.strk_to_bids.read(),
                liquidity_added: self.liquidity_added.read(),
                dust_to_rewards: self.dust.read(),
                rewards_recycled: self.recycled.read(),
                sweeps: self.sweeps.read(),
            }
        }
        fn phase(self: @ContractState) -> u8 {
            self._phase()
        }
        fn pending_old(self: @ContractState) -> u256 {
            IERC20Dispatcher { contract_address: self.old_token.read() }.balance_of(get_contract_address())
        }
        fn reserve_left(self: @ContractState) -> u256 {
            IERC20Dispatcher { contract_address: self.new_token.read() }.balance_of(get_contract_address())
        }
        fn leaf_of(self: @ContractState, account: ContractAddress, amount: u256) -> felt252 {
            leaf_of(MAIN_TAG, self.old_token.read(), self.snapshot_block.read(), account, amount)
        }
    }

    /// Ekubo core's callback for `sweep`: sell the old tokens (exact input, any price down to the minimum: one swap,
    /// after claims are closed), pay core in old tokens, take the STRK here (it goes to the locker's bid right after,
    /// in the same transaction). Only core, only inside this contract's own `sweep`.
    #[abi(embed_v0)]
    impl LockerImpl of super::ICoreLockerV3<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = IEkuboCoreV3Dispatcher { contract_address: self.core.read() };
            assert(get_caller_address() == core.contract_address && self.locking.read(), Errors::NOT_CORE);
            let mut d = data;
            let act: felt252 = Serde::deserialize(ref d).unwrap();
            assert(act == ACT_SELL, Errors::DELTA);
            let sell: u256 = Serde::deserialize(ref d).unwrap();
            let old_token = self.old_token.read();
            let r = core
                .swap(
                    self.old_pool.read(),
                    SwapParameters {
                        amount: i129 { mag: sell.low, sign: false }, is_token1: false, sqrt_ratio_limit: MIN_SQRT_RATIO,
                        skip_ahead: 0,
                    },
                );
            // old owed to core (>= 0), STRK paid out (<= 0)
            assert(r.amount0.mag == 0 || !r.amount0.sign, Errors::DELTA);
            assert(r.amount1.mag == 0 || r.amount1.sign, Errors::DELTA);
            let x: u256 = r.amount0.mag.into();
            let s_out: u256 = r.amount1.mag.into();
            assert(x <= sell, Errors::DELTA);
            if x > 0 {
                assert(IERC20Dispatcher { contract_address: old_token }.approve(core.contract_address, x), Errors::TRANSFER);
                core.pay(old_token);
            }
            if s_out > 0 {
                core.withdraw(self.quote.read(), get_contract_address(), s_out.low);
            }
            let mut out: Array<felt252> = array![];
            x.serialize(ref out);
            s_out.serialize(ref out);
            out.span()
        }
    }
}
