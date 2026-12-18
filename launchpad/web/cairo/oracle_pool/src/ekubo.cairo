//! The slice of Ekubo Core's interface the oracle extension uses, laid out exactly as Ekubo's own ABI on Starknet
//! mainnet so calls serialize identically (as ../starkpad/src/ekubo.cairo does). Declarations only: no Ekubo code.
use starknet::ContractAddress;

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

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Bounds {
    pub lower: i129,
    pub upper: i129,
}

#[derive(Copy, Drop, Serde, Debug)]
pub struct PoolPrice {
    pub sqrt_ratio: u256,
    pub tick: i129,
}

#[derive(Copy, Drop, Serde, Debug)]
pub struct SwapParameters {
    pub amount: i129,
    pub is_token1: bool,
    pub sqrt_ratio_limit: u256,
    pub skip_ahead: u128,
}

#[derive(Copy, Drop, Serde, Debug)]
pub struct UpdatePositionParameters {
    pub salt: felt252,
    pub bounds: Bounds,
    pub liquidity_delta: i129,
}

#[derive(Copy, Drop, Serde, Debug)]
pub struct Delta {
    pub amount0: i129,
    pub amount1: i129,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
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

#[starknet::interface]
pub trait ICore<TState> {
    fn get_pool_price(self: @TState, pool_key: PoolKey) -> PoolPrice;
    fn get_pool_liquidity(self: @TState, pool_key: PoolKey) -> u128;
    fn lock(ref self: TState, data: Span<felt252>) -> Span<felt252>;
    fn initialize_pool(ref self: TState, pool_key: PoolKey, initial_tick: i129) -> u256;
    fn update_position(ref self: TState, pool_key: PoolKey, params: UpdatePositionParameters) -> Delta;
    fn collect_fees(ref self: TState, pool_key: PoolKey, salt: felt252, bounds: Bounds) -> Delta;
    fn swap(ref self: TState, pool_key: PoolKey, params: SwapParameters) -> Delta;
    fn pay(ref self: TState, token_address: ContractAddress);
    fn withdraw(ref self: TState, token_address: ContractAddress, recipient: ContractAddress, amount: u128);
    fn set_call_points(ref self: TState, call_points: CallPoints);
}

/// What Core calls back on the contract holding a lock.
#[starknet::interface]
pub trait ILocker<TState> {
    fn locked(ref self: TState, id: u32, data: Span<felt252>) -> Span<felt252>;
}

/// What Core calls on a pool's extension at its registered call points.
#[starknet::interface]
pub trait IExtension<TState> {
    fn before_initialize_pool(ref self: TState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129);
    fn after_initialize_pool(ref self: TState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129);
    fn before_swap(ref self: TState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters);
    fn after_swap(ref self: TState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta);
    fn before_update_position(ref self: TState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters);
    fn after_update_position(ref self: TState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta);
    fn before_collect_fees(ref self: TState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds);
    fn after_collect_fees(ref self: TState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta);
}

/// A tick as a plain signed integer (ticks are far below 2^127).
pub fn tick_i(t: i129) -> i128 {
    let m: i128 = t.mag.try_into().unwrap();
    if t.sign { -m } else { m }
}
