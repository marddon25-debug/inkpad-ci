//! StarkpadMigration: moves $STARKPAD from the old token to the new STARKPad v7 token, 1:1, and moves the old
//! pool's STRK into the new pool with no STRK from anyone (launchpad/docs/STARKPAD_MIGRATION_PLAN.md).
//!
//! Claims. A snapshot of old-token balances is committed as a merkle root at deploy:
//!   leaf = poseidon(MAIN_TAG, old_token, snapshot_block, holder, amount.low, amount.high)
//!   node = poseidon(min(a, b), max(a, b))
//! `migrate` takes old tokens from the CALLER (the leaf's holder) and pays the same amount of new tokens to any
//! recipient, never more in total than the holder's leaf (partial migrations allowed). Old tokens bought after
//! the snapshot carry no claim, and a holder who sold since can migrate only what they still hold.
//!
//! Steps. `step` (anyone; `migrate` also tries one while steps keep succeeding, see AUTO_STEP_STALE) sells handed-in old tokens into the old pool and, inside the
//! SAME Ekubo lock, spends that STRK buying the new token in its pool and sends what it buys to 0xdead. STRK nets
//! out inside the lock: the contract never holds STRK at rest (a keeper bounty goes straight to the caller, and
//! the rounding dust, if any, is deposited as the new token's holder rewards before the call returns). Guards:
//! each step moves the old pool's sqrt price at most `old_impact` bps (hard cap 25 = 0.498% in price) and the new
//! pool's at most `new_impact`; both prices must sit inside a band around a reference built from EARLIER
//! observations at least OBS_GAP apart (the v7 buyback's reference); at most one step per `min_interval`.
//!
//! Powers. No owner. Nothing can take the reserve, the old tokens or STRK. Two optional powers, each off when its
//! address is zero at deploy: a SUPPLEMENT SETTER who may set one extra root (its own tag, a capped total) once,
//! before a deadline; a GUARDIAN who may pause migrate/step once, for at most 7 days (it ends by itself; the
//! guardian may end it early). After `claim_until` anyone may `finalize`: the unclaimed reserve and any unsold
//! old tokens go to 0xdead.
//!
//! Both pools must hold the token as token0 against the quote (STRK) as token1: the old pool does
//! (0x039d.. < 0x0471..), and the deploy kit grinds the new token's UDC salt for an address below STRK's.

use starknet::ContractAddress;

pub const MAIN_TAG: felt252 = 'STARKPAD_MIG_V1';
pub const SUP_TAG: felt252 = 'STARKPAD_MIG_SUP_V1';
/// Observations closer than this do not move the band's reference (as the v7 buyback).
pub const OBS_GAP: u64 = 60;
/// Hard caps on the deploy-time guards. 25 sqrt bps down = the price falls at most 1 - (10000/10025)^2 = 0.498%.
pub const MAX_OLD_IMPACT_SQRT_BPS: u16 = 25;
pub const MAX_NEW_IMPACT_SQRT_BPS: u16 = 25;
pub const MAX_BAND_SQRT_BPS: u16 = 500;
pub const MAX_INTERVAL: u64 = 86_400;
pub const MIN_CLAIM_SECS: u64 = 7_776_000; // 90 days
pub const MAX_CLAIM_SECS: u64 = 94_608_000; // 3 years
pub const MAX_PAUSE_SECS: u64 = 604_800; // 7 days
pub const MAX_SUPPLEMENT_SECS: u64 = 2_592_000; // 30 days
/// The supplemental tree may pay at most 3% of the snapshot total (the plan's default cap, 12M, is 1.8%): a claim
/// still needs old tokens handed in, but old tokens bought cheap after the snapshot must not become a large lane.
pub const MAX_SUPPLEMENT_BPS: u256 = 300;
pub const MAX_BOUNTY_BPS: u16 = 100;
pub const MAX_BOUNTY_CAP: u256 = 5_000_000_000_000_000_000; // 5 STRK per step
pub const MIN_SQRT_RATIO: u256 = 18447191164202170524;
pub const MAX_SQRT_RATIO: u256 = 6276949602062853172742588666607187473671941430179807625216;
pub const Q128: u256 = 0x100000000000000000000000000000000;
const MAX_I129: u256 = 0x7fffffffffffffffffffffffffffffff;
pub const DEAD: felt252 = 0xdead;
/// `migrate` also tries a step, but only while trading steps keep succeeding: after this long with none (from the
/// first observation or the last trading step) it stops trying, so a pool that ever refuses our swaps (say the old
/// pool's extension changes) can hold up claims for at most a day. `step()` itself always tries, and any trading
/// step turns the automatic steps back on.
pub const AUTO_STEP_STALE: u64 = 86_400;
const ACT_STEP: felt252 = 'MIG_STEP';

// --- Ekubo's types, laid out as Ekubo's own ABI on Starknet mainnet -----------------------------------------------

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct i129 {
    pub mag: u128,
    pub sign: bool,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PoolKey {
    pub token0: ContractAddress,
    pub token1: ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub extension: ContractAddress,
}

#[derive(Copy, Drop, Serde)]
pub struct PoolPrice {
    pub sqrt_ratio: u256,
    pub tick: i129,
}

#[derive(Copy, Drop, Serde)]
pub struct SwapParameters {
    pub amount: i129,
    pub is_token1: bool,
    pub sqrt_ratio_limit: u256,
    pub skip_ahead: u128,
}

#[derive(Copy, Drop, Serde)]
pub struct Delta {
    pub amount0: i129,
    pub amount1: i129,
}

#[starknet::interface]
pub trait IEkuboCoreMig<T> {
    fn get_pool_price(self: @T, pool_key: PoolKey) -> PoolPrice;
    fn get_pool_liquidity(self: @T, pool_key: PoolKey) -> u128;
    fn lock(ref self: T, data: Span<felt252>) -> Span<felt252>;
    fn swap(ref self: T, pool_key: PoolKey, params: SwapParameters) -> Delta;
    fn pay(ref self: T, token_address: ContractAddress);
    fn withdraw(ref self: T, token_address: ContractAddress, recipient: ContractAddress, amount: u128);
}

/// The slice of StarkPadTokenV7 the migration uses: holder rewards.
#[starknet::interface]
pub trait IRewardTokenMig<T> {
    fn reward_token(self: @T) -> ContractAddress;
    fn claim(ref self: T) -> u256;
    fn deposit_rewards(ref self: T, amount: u256);
}

// --- deploy-time parameters and views ------------------------------------------------------------------------------

#[derive(Copy, Drop, Serde)]
pub struct MigrationParams {
    pub old_token: ContractAddress,
    pub new_token: ContractAddress,
    /// STRK: the quote of both pools and the new token's reward token.
    pub quote: ContractAddress,
    pub core: ContractAddress,
    pub old_pool: PoolKey,
    pub new_pool: PoolKey,
    pub root: felt252,
    pub snapshot_block: u64,
    /// The sum of the snapshot tree's amounts (the reserve sent here = main_total + supplement_cap).
    pub main_total: u256,
    /// Bounty-paying (keeper) window and claim window, in seconds from deploy.
    pub active_secs: u64,
    pub claim_secs: u64,
    pub old_impact_sqrt_bps: u16,
    pub new_impact_sqrt_bps: u16,
    pub band_sqrt_bps: u16,
    pub min_interval: u64,
    /// Per step, during the active window: min(bounty_cap, STRK out * bounty_bps / 10000) to the caller.
    pub bounty_cap: u256,
    pub bounty_bps: u16,
    /// Optional supplemental root: zero setter = off (cap and secs must then be 0).
    pub supplement_setter: ContractAddress,
    pub supplement_cap: u256,
    pub supplement_secs: u64,
    /// Optional one-time pause: zero guardian = off (pause_secs must then be 0).
    pub guardian: ContractAddress,
    pub pause_secs: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Totals {
    pub migrated: u256,
    pub migrated_supplement: u256,
    pub old_sold: u256,
    pub strk_moved: u256,
    pub new_burned: u256,
    pub bounty_paid: u256,
    pub rewards_recycled: u256,
    pub steps: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Windows {
    pub start: u64,
    pub active_until: u64,
    pub claim_until: u64,
    pub supplement_deadline: u64,
    pub paused_until: u64,
    pub pause_used: bool,
    pub finalized: bool,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Setup {
    pub old_token: ContractAddress,
    pub new_token: ContractAddress,
    pub quote: ContractAddress,
    pub core: ContractAddress,
    pub root: felt252,
    pub supplement_root: felt252,
    pub snapshot_block: u64,
    pub main_total: u256,
    pub supplement_cap: u256,
    pub guardian: ContractAddress,
    pub supplement_setter: ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Guards {
    pub old_impact_sqrt_bps: u16,
    pub new_impact_sqrt_bps: u16,
    pub band_sqrt_bps: u16,
    pub min_interval: u64,
    pub bounty_cap: u256,
    pub bounty_bps: u16,
    pub last_step: u64,
    /// The last trading step (or the first observation): `migrate` tries steps while now < last_trade + 1 day.
    pub last_trade: u64,
    pub ref_old: u256,
    pub ref_new: u256,
}

#[starknet::interface]
pub trait IStarkpadMigration<T> {
    /// Hand in `amount` old tokens (approve first, same multicall) for `amount` new tokens to `recipient`.
    /// The caller must be the leaf's holder; returns the caller's migrated total.
    fn migrate(ref self: T, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256;
    fn migrate_supplement(ref self: T, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256;
    /// Anyone: one guarded sell-old / buy-new-and-burn step. Returns (old sold, STRK into the new pool, new burned,
    /// bounty paid); all zero when no step is due or a price is outside its band.
    fn step(ref self: T) -> (u256, u256, u256, u256);
    /// Anyone: hand this contract's holder rewards (and any STRK sent here) back to the new token's holders.
    fn recycle_rewards(ref self: T) -> u256;
    /// Anyone, after `claim_until`: burn the unclaimed reserve and any unsold old tokens. Returns (new, old) burned.
    fn finalize(ref self: T) -> (u256, u256);
    fn set_supplement_root(ref self: T, root: felt252);
    fn pause(ref self: T);
    fn unpause(ref self: T);

    fn claimed(self: @T, account: ContractAddress) -> u256;
    fn claimed_supplement(self: @T, account: ContractAddress) -> u256;
    fn totals(self: @T) -> Totals;
    fn windows(self: @T) -> Windows;
    fn setup(self: @T) -> Setup;
    fn guards(self: @T) -> Guards;
    fn pending_old(self: @T) -> u256;
    fn step_due(self: @T) -> bool;
    fn leaf_of(self: @T, account: ContractAddress, amount: u256) -> felt252;
    fn supplement_leaf_of(self: @T, account: ContractAddress, amount: u256) -> felt252;
}

#[starknet::interface]
pub trait ICoreLockerMig<T> {
    fn locked(ref self: T, id: u32, data: Span<felt252>) -> Span<felt252>;
}

// --- pure helpers (unit tested) --------------------------------------------------------------------------------------

pub fn leaf_of(tag: felt252, old_token: ContractAddress, snapshot_block: u64, holder: ContractAddress, amount: u256) -> felt252 {
    core::poseidon::poseidon_hash_span(
        array![tag, old_token.into(), snapshot_block.into(), holder.into(), amount.low.into(), amount.high.into()].span(),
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

/// Whether `price` (a sqrt ratio) is inside the band around `reference`. `up` = the step pushes this pool's price
/// up (the new pool: a buy), so a price pumped above the band is refused; otherwise (the old pool: a sell) a price
/// dumped below the band is refused.
pub fn in_band(price: u256, reference: u256, up: bool, band_sqrt_bps: u16) -> bool {
    if up {
        price * 10000 <= reference * (10000 + band_sqrt_bps.into())
    } else {
        price * (10000 + band_sqrt_bps.into()) >= reference * 10000
    }
}

/// The lowest sqrt ratio a sell may reach: price * 10000 / (10000 + bps) (the v7 `impact_limit`, down).
pub fn down_limit(price: u256, bps: u16) -> u256 {
    let l = price * 10000 / (10000 + bps.into());
    if l < MIN_SQRT_RATIO {
        MIN_SQRT_RATIO
    } else {
        l
    }
}

/// The highest sqrt ratio a buy may reach: price * (10000 + bps) / 10000.
pub fn up_limit(price: u256, bps: u16) -> u256 {
    let l = price * (10000 + bps.into()) / 10000;
    if l > MAX_SQRT_RATIO {
        MAX_SQRT_RATIO
    } else {
        l
    }
}

fn wide_div(a: u256, b: u256, c: u256) -> (u256, u256) {
    let p: core::integer::u512 = core::num::traits::WideMul::wide_mul(a, b);
    let nz: NonZero<u256> = c.try_into().expect('MIG: div by zero');
    let (q, r) = core::integer::u512_safe_div_rem_by_u256(p, nz);
    assert(q.limb2 == 0 && q.limb3 == 0, 'MIG: overflow');
    (u256 { low: q.limb0, high: q.limb1 }, r)
}

pub fn mul_div_floor(a: u256, b: u256, c: u256) -> u256 {
    let (q, _) = wide_div(a, b, c);
    q
}

pub fn mul_div_ceil(a: u256, b: u256, c: u256) -> u256 {
    let (q, r) = wide_div(a, b, c);
    if r != 0 {
        q + 1
    } else {
        q
    }
}

/// One step's plan, both pools holding the token as token0 against STRK as token1 and one liquidity range over
/// the step's (small) price move: the STRK the step may move, and the old pool's sqrt limit for it. `so`/`lo` are
/// the old pool's sqrt ratio and active liquidity, `sn`/`ln` the new pool's, `new_fee` its fee (0.128 fixed point).
///   old: a sell from so down to at most down_limit(so, b_old) pays out STRK = lo * (so - s) / 2^128;
///   new: a buy from sn up to at most up_limit(sn, b_new) takes STRK (after fee) = ln * (s - sn) / 2^128,
///        i.e. a gross input of that * 2^128 / (2^128 - fee).
/// target = the smaller of the two (so the new pool always absorbs what the old pool pays, give or take rounding);
/// the old limit is the sqrt ratio at which `target` STRK has come out (never below down_limit).
/// Returns (target STRK, old sqrt limit, new sqrt limit).
pub fn step_plan(so: u256, lo: u128, sn: u256, ln: u128, new_fee: u128, b_old: u16, b_new: u16) -> (u256, u256, u256) {
    let so_lim = down_limit(so, b_old);
    let sn_lim = up_limit(sn, b_new);
    if lo == 0 || ln == 0 || so <= so_lim || sn_lim <= sn {
        return (0, so_lim, sn_lim);
    }
    let cap_old = mul_div_floor(lo.into(), so - so_lim, Q128);
    let net_new = mul_div_floor(ln.into(), sn_lim - sn, Q128);
    let cap_new = mul_div_floor(net_new, Q128, Q128 - new_fee.into());
    let target = if cap_old < cap_new {
        cap_old
    } else {
        cap_new
    };
    if target == 0 {
        return (0, so_lim, sn_lim);
    }
    let ds = mul_div_ceil(target, Q128, lo.into());
    let s_t = if so > ds && so - ds > so_lim {
        so - ds
    } else {
        so_lim
    };
    (target, s_t, sn_lim)
}

pub mod Errors {
    pub const ZERO: felt252 = 'MIG: zero address';
    pub const ORIENTATION: felt252 = 'MIG: token must be token0';
    pub const POOL: felt252 = 'MIG: pool/token mismatch';
    pub const REWARD: felt252 = 'MIG: reward token != quote';
    pub const ROOT: felt252 = 'MIG: zero root';
    pub const TOTAL: felt252 = 'MIG: zero total';
    pub const WINDOWS: felt252 = 'MIG: bad windows';
    pub const GUARDS: felt252 = 'MIG: bad guards';
    pub const BOUNTY: felt252 = 'MIG: bad bounty';
    pub const SUPPLEMENT: felt252 = 'MIG: bad supplement';
    pub const PAUSE_CFG: felt252 = 'MIG: bad pause';
    pub const NOTHING: felt252 = 'MIG: nothing to migrate';
    pub const BAD_PROOF: felt252 = 'MIG: bad proof';
    pub const OVER: felt252 = 'MIG: over snapshot amount';
    pub const OVER_TOTAL: felt252 = 'MIG: over total';
    pub const CLOSED: felt252 = 'MIG: claims closed';
    pub const PAUSED: felt252 = 'MIG: paused';
    pub const FINALIZED: felt252 = 'MIG: finalized';
    pub const NOT_YET: felt252 = 'MIG: claim window open';
    pub const NOT_SETTER: felt252 = 'MIG: not supplement setter';
    pub const NO_SUPPLEMENT: felt252 = 'MIG: no supplement root';
    pub const LATE: felt252 = 'MIG: supplement deadline';
    pub const SET: felt252 = 'MIG: supplement already set';
    pub const NOT_GUARDIAN: felt252 = 'MIG: not guardian';
    pub const PAUSE_USED: felt252 = 'MIG: pause used';
    pub const NOT_PAUSED: felt252 = 'MIG: not paused';
    pub const TRANSFER: felt252 = 'MIG: transfer failed';
    pub const NOT_CORE: felt252 = 'MIG: not core';
    pub const DELTA: felt252 = 'MIG: bad delta';
    pub const REENTRY: felt252 = 'MIG: reentry';
}

#[starknet::contract]
pub mod StarkpadMigration {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address};
    use super::{
        ACT_STEP, AUTO_STEP_STALE, DEAD, Errors, Guards, IEkuboCoreMigDispatcher, IEkuboCoreMigDispatcherTrait,
        IRewardTokenMigDispatcher, IRewardTokenMigDispatcherTrait, MAIN_TAG, MAX_BAND_SQRT_BPS, MAX_BOUNTY_BPS,
        MAX_BOUNTY_CAP, MAX_CLAIM_SECS, MAX_I129, MAX_INTERVAL, MAX_NEW_IMPACT_SQRT_BPS, MAX_OLD_IMPACT_SQRT_BPS,
        MAX_PAUSE_SECS, MAX_SUPPLEMENT_BPS, MAX_SUPPLEMENT_SECS, MIN_CLAIM_SECS, MigrationParams, OBS_GAP, PoolKey, SUP_TAG, Setup,
        SwapParameters, Totals, Windows, i129, in_band, leaf_of, merkle_root_of, step_plan,
    };

    #[storage]
    struct Storage {
        old_token: ContractAddress,
        new_token: ContractAddress,
        quote: ContractAddress,
        core: ContractAddress,
        old_pool: PoolKey,
        new_pool: PoolKey,
        root: felt252,
        snapshot_block: u64,
        main_total: u256,
        start: u64,
        active_until: u64,
        claim_until: u64,
        old_impact: u16,
        new_impact: u16,
        band: u16,
        min_interval: u64,
        bounty_cap: u256,
        bounty_bps: u16,
        supplement_setter: ContractAddress,
        supplement_cap: u256,
        supplement_deadline: u64,
        supplement_root: felt252,
        guardian: ContractAddress,
        pause_secs: u64,
        paused_until: u64,
        pause_used: bool,
        finalized: bool,
        claimed: Map<ContractAddress, u256>,
        claimed_sup: Map<ContractAddress, u256>,
        migrated: u256,
        migrated_sup: u256,
        old_sold: u256,
        strk_moved: u256,
        new_burned: u256,
        bounty_paid: u256,
        recycled: u256,
        steps: u64,
        last_step: u64,
        /// When the first observation was taken: no step trades within OBS_GAP of it.
        armed_at: u64,
        last_trade: u64,
        ref_old: u256,
        obs_old: u256,
        obs_old_at: u64,
        ref_new: u256,
        obs_new: u256,
        obs_new_at: u64,
        entered: bool,
        locking: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Migrated: Migrated,
        Stepped: Stepped,
        Armed: Armed,
        Recycled: Recycled,
        Finalized: Finalized,
        SupplementRootSet: SupplementRootSet,
        Paused: Paused,
        Unpaused: Unpaused,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Migrated {
        #[key]
        pub holder: ContractAddress,
        pub recipient: ContractAddress,
        pub amount: u256,
        pub claimed: u256,
        pub supplement: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Stepped {
        #[key]
        pub caller: ContractAddress,
        pub old_sold: u256,
        pub strk_out: u256,
        pub strk_moved: u256,
        pub new_burned: u256,
        pub bounty: u256,
        pub to_rewards: u256,
        pub old_sqrt_before: u256,
        pub old_sqrt_after: u256,
        pub new_sqrt_before: u256,
        pub new_sqrt_after: u256,
    }
    /// A step that only observed: the first one, or a price outside its band.
    #[derive(Drop, starknet::Event)]
    pub struct Armed {
        pub old_sqrt: u256,
        pub new_sqrt: u256,
        pub ref_old: u256,
        pub ref_new: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Recycled {
        pub amount: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Finalized {
        pub new_burned: u256,
        pub old_burned: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct SupplementRootSet {
        pub root: felt252,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Paused {
        pub until: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Unpaused {
        pub at: u64,
    }

    #[constructor]
    fn constructor(ref self: ContractState, params: MigrationParams) {
        let p = params;
        assert(!p.old_token.is_zero() && !p.new_token.is_zero() && !p.quote.is_zero() && !p.core.is_zero(), Errors::ZERO);
        assert(p.old_token != p.new_token, Errors::POOL);
        // both pools: token0 = the token, token1 = the quote
        assert(p.old_pool.token0 == p.old_token && p.new_pool.token0 == p.new_token, Errors::ORIENTATION);
        assert(p.old_pool.token1 == p.quote && p.new_pool.token1 == p.quote, Errors::POOL);
        let fee: u256 = p.new_pool.fee.into();
        assert(fee < super::Q128 && p.new_pool.tick_spacing > 0 && p.old_pool.tick_spacing > 0, Errors::POOL);
        assert(
            IRewardTokenMigDispatcher { contract_address: p.new_token }.reward_token() == p.quote, Errors::REWARD,
        );
        assert(p.root != 0, Errors::ROOT);
        assert(p.main_total > 0, Errors::TOTAL);
        assert(p.claim_secs >= MIN_CLAIM_SECS && p.claim_secs <= MAX_CLAIM_SECS, Errors::WINDOWS);
        assert(p.active_secs <= p.claim_secs, Errors::WINDOWS);
        assert(
            p.old_impact_sqrt_bps > 0 && p.old_impact_sqrt_bps <= MAX_OLD_IMPACT_SQRT_BPS && p.new_impact_sqrt_bps > 0
                && p.new_impact_sqrt_bps <= MAX_NEW_IMPACT_SQRT_BPS,
            Errors::GUARDS,
        );
        assert(p.band_sqrt_bps > 0 && p.band_sqrt_bps <= MAX_BAND_SQRT_BPS, Errors::GUARDS);
        assert(p.min_interval >= OBS_GAP && p.min_interval <= MAX_INTERVAL, Errors::GUARDS);
        assert(p.bounty_bps <= MAX_BOUNTY_BPS && p.bounty_cap <= MAX_BOUNTY_CAP, Errors::BOUNTY);
        if p.supplement_setter.is_zero() {
            assert(p.supplement_cap == 0 && p.supplement_secs == 0, Errors::SUPPLEMENT);
        } else {
            assert(p.supplement_cap > 0 && p.supplement_secs > 0 && p.supplement_secs <= MAX_SUPPLEMENT_SECS, Errors::SUPPLEMENT);
            assert(p.supplement_cap * 10000 <= p.main_total * MAX_SUPPLEMENT_BPS, Errors::SUPPLEMENT);
        }
        if p.guardian.is_zero() {
            assert(p.pause_secs == 0, Errors::PAUSE_CFG);
        } else {
            assert(p.pause_secs > 0 && p.pause_secs <= MAX_PAUSE_SECS, Errors::PAUSE_CFG);
        }
        let now = get_block_timestamp();
        self.old_token.write(p.old_token);
        self.new_token.write(p.new_token);
        self.quote.write(p.quote);
        self.core.write(p.core);
        self.old_pool.write(p.old_pool);
        self.new_pool.write(p.new_pool);
        self.root.write(p.root);
        self.snapshot_block.write(p.snapshot_block);
        self.main_total.write(p.main_total);
        self.start.write(now);
        self.active_until.write(now + p.active_secs);
        self.claim_until.write(now + p.claim_secs);
        self.old_impact.write(p.old_impact_sqrt_bps);
        self.new_impact.write(p.new_impact_sqrt_bps);
        self.band.write(p.band_sqrt_bps);
        self.min_interval.write(p.min_interval);
        self.bounty_cap.write(p.bounty_cap);
        self.bounty_bps.write(p.bounty_bps);
        self.supplement_setter.write(p.supplement_setter);
        self.supplement_cap.write(p.supplement_cap);
        self.supplement_deadline.write(if p.supplement_setter.is_zero() {
            0
        } else {
            now + p.supplement_secs
        });
        self.guardian.write(p.guardian);
        self.pause_secs.write(p.pause_secs);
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
        fn _paused(self: @ContractState) -> bool {
            get_block_timestamp() < self.paused_until.read()
        }
        /// Claims may run: not finalized, inside the claim window, not paused.
        fn _open(self: @ContractState) {
            assert(!self.finalized.read(), Errors::FINALIZED);
            assert(get_block_timestamp() < self.claim_until.read(), Errors::CLOSED);
            assert(!self._paused(), Errors::PAUSED);
        }
        fn _swap_in(ref self: ContractState, holder: ContractAddress, recipient: ContractAddress, amount: u256) {
            let this = get_contract_address();
            let old = IERC20Dispatcher { contract_address: self.old_token.read() };
            let before = old.balance_of(this);
            assert(old.transfer_from(holder, this, amount), Errors::TRANSFER);
            assert(old.balance_of(this) == before + amount, Errors::TRANSFER);
            assert(IERC20Dispatcher { contract_address: self.new_token.read() }.transfer(recipient, amount), Errors::TRANSFER);
        }
        /// `migrate`'s own step runs while trading steps keep succeeding (AUTO_STEP_STALE).
        fn _auto_step(self: @ContractState) -> bool {
            let t = self.last_trade.read();
            t == 0 || get_block_timestamp() < t + AUTO_STEP_STALE
        }
        fn _bounty_now(self: @ContractState) -> bool {
            get_block_timestamp() < self.active_until.read()
        }
        /// Selling the old token: the reference is the HIGHER of two observations OBS_GAP apart, so a dump just
        /// before a step can not drag it down (the v7 buyback's `_observe`, down side).
        fn _observe_old(ref self: ContractState, price: u256, now: u64) {
            let at = self.obs_old_at.read();
            if at == 0 {
                self.ref_old.write(price);
                self.obs_old.write(price);
                self.obs_old_at.write(now);
            } else if now >= at + OBS_GAP {
                let obs = self.obs_old.read();
                self.ref_old.write(if obs > price {
                    obs
                } else {
                    price
                });
                self.obs_old.write(price);
                self.obs_old_at.write(now);
            }
        }
        /// Buying the new token: the reference is the LOWER of two observations (a pump can not drag it up).
        fn _observe_new(ref self: ContractState, price: u256, now: u64) {
            let at = self.obs_new_at.read();
            if at == 0 {
                self.ref_new.write(price);
                self.obs_new.write(price);
                self.obs_new_at.write(now);
            } else if now >= at + OBS_GAP {
                let obs = self.obs_new.read();
                self.ref_new.write(if obs < price {
                    obs
                } else {
                    price
                });
                self.obs_new.write(price);
                self.obs_new_at.write(now);
            }
        }
        fn _due(self: @ContractState) -> bool {
            let last = self.last_step.read();
            if self.finalized.read() || self._paused() {
                return false;
            }
            if last != 0 && get_block_timestamp() < last + self.min_interval.read() {
                return false;
            }
            IERC20Dispatcher { contract_address: self.old_token.read() }.balance_of(get_contract_address()) > 0
        }
        /// One step. Never reverts for "not due" / "out of band": it returns zeros (and observes).
        fn _step(ref self: ContractState, caller: ContractAddress) -> (u256, u256, u256, u256) {
            if !self._due() {
                return (0, 0, 0, 0);
            }
            let this = get_contract_address();
            let now = get_block_timestamp();
            let core = IEkuboCoreMigDispatcher { contract_address: self.core.read() };
            let old_pool = self.old_pool.read();
            let new_pool = self.new_pool.read();
            let so = core.get_pool_price(old_pool).sqrt_ratio;
            let sn = core.get_pool_price(new_pool).sqrt_ratio;
            if so == 0 || sn == 0 {
                return (0, 0, 0, 0); // the new pool is not open yet
            }
            // the band's references come from EARLIER observations; this call's prices are recorded for later
            let ref_o = self.ref_old.read();
            let ref_n = self.ref_new.read();
            if self.armed_at.read() == 0 {
                self.armed_at.write(now);
                self.last_trade.write(now);
            }
            self._observe_old(so, now);
            self._observe_new(sn, now);
            let band = self.band.read();
            // the very first observation is not a reference yet: it must be at least OBS_GAP old
            let young = now < self.armed_at.read() + OBS_GAP;
            if young || ref_o == 0 || ref_n == 0 || !in_band(so, ref_o, false, band) || !in_band(sn, ref_n, true, band) {
                self.emit(Armed { old_sqrt: so, new_sqrt: sn, ref_old: ref_o, ref_new: ref_n });
                return (0, 0, 0, 0);
            }
            let lo = core.get_pool_liquidity(old_pool);
            let ln = core.get_pool_liquidity(new_pool);
            let (target, old_limit, new_limit) = step_plan(
                so, lo, sn, ln, new_pool.fee, self.old_impact.read(), self.new_impact.read(),
            );
            if target == 0 {
                return (0, 0, 0, 0);
            }
            let pending = IERC20Dispatcher { contract_address: self.old_token.read() }.balance_of(this);
            let sell: u256 = if pending > MAX_I129 {
                MAX_I129
            } else {
                pending
            };
            let (bcap, bbps) = if self._bounty_now() {
                (self.bounty_cap.read(), self.bounty_bps.read())
            } else {
                (0, 0)
            };
            self.last_step.write(now);
            let mut data: Array<felt252> = array![ACT_STEP];
            sell.serialize(ref data);
            old_limit.serialize(ref data);
            new_limit.serialize(ref data);
            caller.serialize(ref data);
            bcap.serialize(ref data);
            bbps.serialize(ref data);
            self.locking.write(true);
            let mut out = core.lock(data.span());
            self.locking.write(false);
            let x: u256 = Serde::deserialize(ref out).unwrap();
            let s_out: u256 = Serde::deserialize(ref out).unwrap();
            let c: u256 = Serde::deserialize(ref out).unwrap();
            let n: u256 = Serde::deserialize(ref out).unwrap();
            let b: u256 = Serde::deserialize(ref out).unwrap();
            let e: u256 = Serde::deserialize(ref out).unwrap();
            // rounding dust the new pool did not take: straight to the new token's holders (never kept here)
            if e > 0 {
                let new_token = self.new_token.read();
                assert(IERC20Dispatcher { contract_address: self.quote.read() }.approve(new_token, e), Errors::TRANSFER);
                IRewardTokenMigDispatcher { contract_address: new_token }.deposit_rewards(e);
                self.recycled.write(self.recycled.read() + e);
            }
            self.last_trade.write(now);
            self.old_sold.write(self.old_sold.read() + x);
            self.strk_moved.write(self.strk_moved.read() + c);
            self.new_burned.write(self.new_burned.read() + n);
            self.bounty_paid.write(self.bounty_paid.read() + b);
            if x > 0 {
                self.steps.write(self.steps.read() + 1);
            }
            let so2 = core.get_pool_price(old_pool).sqrt_ratio;
            let sn2 = core.get_pool_price(new_pool).sqrt_ratio;
            self
                .emit(
                    Stepped {
                        caller, old_sold: x, strk_out: s_out, strk_moved: c, new_burned: n, bounty: b, to_rewards: e,
                        old_sqrt_before: so, old_sqrt_after: so2, new_sqrt_before: sn, new_sqrt_after: sn2,
                    },
                );
            (x, c, n, b)
        }
        fn _recycle(ref self: ContractState) -> u256 {
            let this = get_contract_address();
            let new_token = self.new_token.read();
            let quote = IERC20Dispatcher { contract_address: self.quote.read() };
            IRewardTokenMigDispatcher { contract_address: new_token }.claim();
            let amount = quote.balance_of(this);
            if amount > 0 {
                assert(quote.approve(new_token, amount), Errors::TRANSFER);
                IRewardTokenMigDispatcher { contract_address: new_token }.deposit_rewards(amount);
                self.recycled.write(self.recycled.read() + amount);
                self.emit(Recycled { amount });
            }
            amount
        }
    }

    #[abi(embed_v0)]
    impl MigrationImpl of super::IStarkpadMigration<ContractState> {
        fn migrate(ref self: ContractState, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress) -> u256 {
            self._enter();
            self._open();
            assert(amount > 0, Errors::NOTHING);
            assert(!recipient.is_zero(), Errors::ZERO);
            let holder = get_caller_address();
            let leaf = leaf_of(MAIN_TAG, self.old_token.read(), self.snapshot_block.read(), holder, entitled);
            assert(merkle_root_of(leaf, proof) == self.root.read(), Errors::BAD_PROOF);
            let done = self.claimed.read(holder) + amount;
            assert(done <= entitled, Errors::OVER);
            let total = self.migrated.read() + amount;
            assert(total <= self.main_total.read(), Errors::OVER_TOTAL);
            self.claimed.write(holder, done);
            self.migrated.write(total);
            self._swap_in(holder, recipient, amount);
            self.emit(Migrated { holder, recipient, amount, claimed: done, supplement: false });
            if self._auto_step() {
                self._step(holder);
            }
            self._exit();
            done
        }

        fn migrate_supplement(
            ref self: ContractState, amount: u256, entitled: u256, proof: Span<felt252>, recipient: ContractAddress,
        ) -> u256 {
            self._enter();
            self._open();
            let root = self.supplement_root.read();
            assert(root != 0, Errors::NO_SUPPLEMENT);
            assert(amount > 0, Errors::NOTHING);
            assert(!recipient.is_zero(), Errors::ZERO);
            let holder = get_caller_address();
            let leaf = leaf_of(SUP_TAG, self.old_token.read(), self.snapshot_block.read(), holder, entitled);
            assert(merkle_root_of(leaf, proof) == root, Errors::BAD_PROOF);
            let done = self.claimed_sup.read(holder) + amount;
            assert(done <= entitled, Errors::OVER);
            let total = self.migrated_sup.read() + amount;
            assert(total <= self.supplement_cap.read(), Errors::OVER_TOTAL);
            self.claimed_sup.write(holder, done);
            self.migrated_sup.write(total);
            self._swap_in(holder, recipient, amount);
            self.emit(Migrated { holder, recipient, amount, claimed: done, supplement: true });
            if self._auto_step() {
                self._step(holder);
            }
            self._exit();
            done
        }

        fn step(ref self: ContractState) -> (u256, u256, u256, u256) {
            self._enter();
            assert(!self.finalized.read(), Errors::FINALIZED);
            assert(!self._paused(), Errors::PAUSED);
            let r = self._step(get_caller_address());
            self._exit();
            r
        }

        fn recycle_rewards(ref self: ContractState) -> u256 {
            self._enter();
            let r = self._recycle();
            self._exit();
            r
        }

        fn finalize(ref self: ContractState) -> (u256, u256) {
            self._enter();
            assert(!self.finalized.read(), Errors::FINALIZED);
            assert(get_block_timestamp() >= self.claim_until.read(), Errors::NOT_YET);
            self.finalized.write(true);
            let this = get_contract_address();
            let dead: ContractAddress = DEAD.try_into().unwrap();
            let new = IERC20Dispatcher { contract_address: self.new_token.read() };
            let old = IERC20Dispatcher { contract_address: self.old_token.read() };
            let n = new.balance_of(this);
            let o = old.balance_of(this);
            if n > 0 {
                assert(new.transfer(dead, n), Errors::TRANSFER);
            }
            if o > 0 {
                assert(old.transfer(dead, o), Errors::TRANSFER);
            }
            self.emit(Finalized { new_burned: n, old_burned: o });
            self._exit();
            (n, o)
        }

        fn set_supplement_root(ref self: ContractState, root: felt252) {
            let setter = self.supplement_setter.read();
            assert(!setter.is_zero() && get_caller_address() == setter, Errors::NOT_SETTER);
            assert(get_block_timestamp() < self.supplement_deadline.read(), Errors::LATE);
            assert(self.supplement_root.read() == 0, Errors::SET);
            assert(root != 0, Errors::ROOT);
            self.supplement_root.write(root);
            self.emit(SupplementRootSet { root });
        }

        fn pause(ref self: ContractState) {
            let g = self.guardian.read();
            assert(!g.is_zero() && get_caller_address() == g, Errors::NOT_GUARDIAN);
            assert(!self.pause_used.read(), Errors::PAUSE_USED);
            assert(!self.finalized.read(), Errors::FINALIZED);
            let until = get_block_timestamp() + self.pause_secs.read();
            self.pause_used.write(true);
            self.paused_until.write(until);
            self.emit(Paused { until });
        }

        fn unpause(ref self: ContractState) {
            let g = self.guardian.read();
            assert(!g.is_zero() && get_caller_address() == g, Errors::NOT_GUARDIAN);
            assert(self._paused(), Errors::NOT_PAUSED);
            let now = get_block_timestamp();
            self.paused_until.write(now);
            self.emit(Unpaused { at: now });
        }

        fn claimed(self: @ContractState, account: ContractAddress) -> u256 {
            self.claimed.read(account)
        }
        fn claimed_supplement(self: @ContractState, account: ContractAddress) -> u256 {
            self.claimed_sup.read(account)
        }
        fn totals(self: @ContractState) -> Totals {
            Totals {
                migrated: self.migrated.read(),
                migrated_supplement: self.migrated_sup.read(),
                old_sold: self.old_sold.read(),
                strk_moved: self.strk_moved.read(),
                new_burned: self.new_burned.read(),
                bounty_paid: self.bounty_paid.read(),
                rewards_recycled: self.recycled.read(),
                steps: self.steps.read(),
            }
        }
        fn windows(self: @ContractState) -> Windows {
            Windows {
                start: self.start.read(),
                active_until: self.active_until.read(),
                claim_until: self.claim_until.read(),
                supplement_deadline: self.supplement_deadline.read(),
                paused_until: self.paused_until.read(),
                pause_used: self.pause_used.read(),
                finalized: self.finalized.read(),
            }
        }
        fn setup(self: @ContractState) -> Setup {
            Setup {
                old_token: self.old_token.read(),
                new_token: self.new_token.read(),
                quote: self.quote.read(),
                core: self.core.read(),
                root: self.root.read(),
                supplement_root: self.supplement_root.read(),
                snapshot_block: self.snapshot_block.read(),
                main_total: self.main_total.read(),
                supplement_cap: self.supplement_cap.read(),
                guardian: self.guardian.read(),
                supplement_setter: self.supplement_setter.read(),
            }
        }
        fn guards(self: @ContractState) -> Guards {
            Guards {
                old_impact_sqrt_bps: self.old_impact.read(),
                new_impact_sqrt_bps: self.new_impact.read(),
                band_sqrt_bps: self.band.read(),
                min_interval: self.min_interval.read(),
                bounty_cap: self.bounty_cap.read(),
                bounty_bps: self.bounty_bps.read(),
                last_step: self.last_step.read(),
                last_trade: self.last_trade.read(),
                ref_old: self.ref_old.read(),
                ref_new: self.ref_new.read(),
            }
        }
        fn pending_old(self: @ContractState) -> u256 {
            IERC20Dispatcher { contract_address: self.old_token.read() }.balance_of(get_contract_address())
        }
        fn step_due(self: @ContractState) -> bool {
            self._due()
        }
        fn leaf_of(self: @ContractState, account: ContractAddress, amount: u256) -> felt252 {
            leaf_of(MAIN_TAG, self.old_token.read(), self.snapshot_block.read(), account, amount)
        }
        fn supplement_leaf_of(self: @ContractState, account: ContractAddress, amount: u256) -> felt252 {
            leaf_of(SUP_TAG, self.old_token.read(), self.snapshot_block.read(), account, amount)
        }
    }

    /// Ekubo core's callback for `step`: sell old (exact input, limited) -> buy new with that STRK (exact input,
    /// limited) -> pay core in old tokens, send the new tokens to 0xdead, the bounty to the caller and the dust
    /// back here (deposited as holder rewards right after). Only core, only inside this contract's own `step`.
    #[abi(embed_v0)]
    impl LockerImpl of super::ICoreLockerMig<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = IEkuboCoreMigDispatcher { contract_address: self.core.read() };
            assert(get_caller_address() == core.contract_address && self.locking.read(), Errors::NOT_CORE);
            let mut d = data;
            let act: felt252 = Serde::deserialize(ref d).unwrap();
            assert(act == ACT_STEP, Errors::DELTA);
            let sell: u256 = Serde::deserialize(ref d).unwrap();
            let old_limit: u256 = Serde::deserialize(ref d).unwrap();
            let new_limit: u256 = Serde::deserialize(ref d).unwrap();
            let caller: ContractAddress = Serde::deserialize(ref d).unwrap();
            let bcap: u256 = Serde::deserialize(ref d).unwrap();
            let bbps: u16 = Serde::deserialize(ref d).unwrap();
            let old_token = self.old_token.read();
            let new_token = self.new_token.read();
            let quote = self.quote.read();
            let this = get_contract_address();

            // 1. sell old tokens (token0 in) into the old pool, stopping at old_limit
            let d1 = core
                .swap(
                    self.old_pool.read(),
                    SwapParameters {
                        amount: i129 { mag: sell.low, sign: false }, is_token1: false, sqrt_ratio_limit: old_limit,
                        skip_ahead: 0,
                    },
                );
            // old owed to core (>= 0), STRK paid out (<= 0)
            assert(d1.amount0.mag == 0 || !d1.amount0.sign, Errors::DELTA);
            assert(d1.amount1.mag == 0 || d1.amount1.sign, Errors::DELTA);
            let x: u256 = d1.amount0.mag.into();
            let s_out: u256 = d1.amount1.mag.into();
            assert(x <= sell, Errors::DELTA);

            // 2. the keeper bounty, then the rest buys the new token (token1 = STRK in), stopping at new_limit
            let by_bps = s_out * bbps.into() / 10000;
            let b = if by_bps < bcap {
                by_bps
            } else {
                bcap
            };
            let spend = s_out - b;
            let (c, n): (u256, u256) = if spend > 0 {
                let d2 = core
                    .swap(
                        self.new_pool.read(),
                        SwapParameters {
                            amount: i129 { mag: spend.low, sign: false }, is_token1: true, sqrt_ratio_limit: new_limit,
                            skip_ahead: 0,
                        },
                    );
                // new paid out (<= 0), STRK owed (>= 0)
                assert(d2.amount0.mag == 0 || d2.amount0.sign, Errors::DELTA);
                assert(d2.amount1.mag == 0 || !d2.amount1.sign, Errors::DELTA);
                let c: u256 = d2.amount1.mag.into();
                assert(c <= spend, Errors::DELTA);
                (c, d2.amount0.mag.into())
            } else {
                (0, 0)
            };
            let e = spend - c;

            // 3. settle: STRK nets to b + e (paid out below), old paid in, new burned
            if x > 0 {
                assert(IERC20Dispatcher { contract_address: old_token }.approve(core.contract_address, x), Errors::TRANSFER);
                core.pay(old_token);
            }
            if n > 0 {
                core.withdraw(new_token, DEAD.try_into().unwrap(), n.low);
            }
            if b > 0 {
                core.withdraw(quote, caller, b.low);
            }
            if e > 0 {
                core.withdraw(quote, this, e.low);
            }
            let mut out: Array<felt252> = array![];
            x.serialize(ref out);
            s_out.serialize(ref out);
            c.serialize(ref out);
            n.serialize(ref out);
            b.serialize(ref out);
            e.serialize(ref out);
            out.span()
        }
    }
}
