//! The slice of Ekubo Core the v8 contracts use, laid out exactly as Ekubo's own ABI on Starknet mainnet (copied from
//! ../starkpad/src/{ekubo,tax_pool,fee_locker}.cairo, unchanged, so calls serialize identically).

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct i129 {
    pub mag: u128,
    pub sign: bool,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct PoolKey {
    pub token0: starknet::ContractAddress,
    pub token1: starknet::ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub extension: starknet::ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Bounds {
    pub lower: i129,
    pub upper: i129,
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
pub struct UpdatePositionParameters {
    pub salt: felt252,
    pub bounds: Bounds,
    pub liquidity_delta: i129,
}

#[derive(Copy, Drop, Serde)]
pub struct Delta {
    pub amount0: i129,
    pub amount1: i129,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct CallPoints {
    pub before_initialize_pool: bool,
    pub after_initialize_pool: bool,
    pub before_swap: bool,
    pub after_swap: bool,
    pub before_update_position: bool,
    pub after_update_position: bool,
    pub before_collect_fees: bool,
    pub after_collect_fees: bool,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct PositionKey {
    pub salt: felt252,
    pub owner: starknet::ContractAddress,
    pub bounds: Bounds,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct FeesPerLiquidity {
    pub value0: felt252,
    pub value1: felt252,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct CorePosition {
    pub liquidity: u128,
    pub fees_per_liquidity_inside_last: FeesPerLiquidity,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct GetPositionWithFeesResult {
    pub position: CorePosition,
    pub fees0: u128,
    pub fees1: u128,
    pub fees_per_liquidity_inside_current: FeesPerLiquidity,
}

/// Ekubo core's extension interface (called by core at the registered call points).
#[starknet::interface]
pub trait IExtension<TState> {
    fn before_initialize_pool(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, initial_tick: i129);
    fn after_initialize_pool(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, initial_tick: i129);
    fn before_swap(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, params: SwapParameters);
    fn after_swap(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta);
    fn before_update_position(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters);
    fn after_update_position(
        ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta,
    );
    fn before_collect_fees(ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds);
    fn after_collect_fees(
        ref self: TState, caller: starknet::ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta,
    );
}

/// The slice of Ekubo Core the locker uses (laid out as Core's mainnet ABI).
#[starknet::interface]
pub trait IEkuboCoreFull<TState> {
    fn get_pool_price(self: @TState, pool_key: PoolKey) -> PoolPrice;
    fn get_pool_liquidity(self: @TState, pool_key: PoolKey) -> u128;
    fn get_position_with_fees(self: @TState, pool_key: PoolKey, position_key: PositionKey) -> GetPositionWithFeesResult;
    fn initialize_pool(ref self: TState, pool_key: PoolKey, initial_tick: i129) -> u256;
    fn lock(ref self: TState, data: Span<felt252>) -> Span<felt252>;
    fn update_position(ref self: TState, pool_key: PoolKey, params: UpdatePositionParameters) -> Delta;
    fn collect_fees(ref self: TState, pool_key: PoolKey, salt: felt252, bounds: Bounds) -> Delta;
    fn pay(ref self: TState, token_address: starknet::ContractAddress);
    fn withdraw(ref self: TState, token_address: starknet::ContractAddress, recipient: starknet::ContractAddress, amount: u128);
    fn set_call_points(ref self: TState, call_points: CallPoints);
}

/// Ekubo Core's swap (only callable while holding the lock).
#[starknet::interface]
pub trait IEkuboCoreSwap<TState> {
    fn swap(ref self: TState, pool_key: PoolKey, params: SwapParameters) -> Delta;
}

#[starknet::interface]
pub trait ICoreLocker<TState> {
    fn locked(ref self: TState, id: u32, data: Span<felt252>) -> Span<felt252>;
}

use core::integer::u512;
use core::num::traits::WideMul;

/// floor(a * b / 2^128), refusing anything that does not fit 256 bits.
pub fn mul_shr128(a: u256, b: u256) -> u256 {
    let w: u512 = WideMul::wide_mul(a, b);
    assert(w.limb3 == 0, 'FeeLocker: overflow');
    u256 { low: w.limb1, high: w.limb2 }
}

/// The liquidity a single-sided deposit of `amount` buys at the current price `sqrt_ratio` (X128), rounded so the
/// deposit never needs more than `amount` (as ../starkpad fee_locker::single_sided_liquidity).
pub fn single_sided_liquidity(amount: u256, sqrt_ratio: u256, is_token0: bool) -> u128 {
    let l: u256 = if is_token0 {
        mul_shr128(amount, sqrt_ratio)
    } else {
        assert(amount.high == 0, 'FeeLocker: amount too large');
        u256 { low: 0, high: amount.low } / sqrt_ratio
    };
    assert(l.high == 0, 'FeeLocker: liquidity too large');
    l.low
}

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
