// Minimal Ekubo (Starknet) ABI surface the pad talks to.
//
// These are interface declarations only, written against the ABI the LIVE mainnet contracts
// publish (starknet_getClassAt on Core 0x00000005dd3d…5b4b and Positions 0x02e0af29…4067,
// read 2026-10-11): struct member order and types must match it exactly or calldata decodes
// wrong. No Ekubo source is vendored here.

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

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Bounds {
    pub lower: i129,
    pub upper: i129,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct PoolPrice {
    pub sqrt_ratio: u256,
    pub tick: i129,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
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

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct SwapParameters {
    pub amount: i129,
    pub is_token1: bool,
    pub sqrt_ratio_limit: u256,
    pub skip_ahead: u128,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct UpdatePositionParameters {
    pub salt: felt252,
    pub bounds: Bounds,
    pub liquidity_delta: i129,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct GetTokenInfoResult {
    pub pool_price: PoolPrice,
    pub liquidity: u128,
    pub amount0: u128,
    pub amount1: u128,
    pub fees0: u128,
    pub fees1: u128,
}

#[starknet::interface]
pub trait IEkuboCore<TContractState> {
    fn get_pool_price(self: @TContractState, pool_key: PoolKey) -> PoolPrice;
    fn get_pool_liquidity(self: @TContractState, pool_key: PoolKey) -> u128;
    fn get_call_points(self: @TContractState, extension: ContractAddress) -> CallPoints;
    fn lock(ref self: TContractState, data: Span<felt252>) -> Span<felt252>;
    fn initialize_pool(ref self: TContractState, pool_key: PoolKey, initial_tick: i129) -> u256;
    fn maybe_initialize_pool(
        ref self: TContractState, pool_key: PoolKey, initial_tick: i129,
    ) -> Option<u256>;
    fn swap(ref self: TContractState, pool_key: PoolKey, params: SwapParameters) -> Delta;
    fn update_position(
        ref self: TContractState, pool_key: PoolKey, params: UpdatePositionParameters,
    ) -> Delta;
    fn pay(ref self: TContractState, token_address: ContractAddress);
    fn withdraw(
        ref self: TContractState,
        token_address: ContractAddress,
        recipient: ContractAddress,
        amount: u128,
    );
    fn set_call_points(ref self: TContractState, call_points: CallPoints);
}

#[starknet::interface]
pub trait IEkuboPositions<TContractState> {
    fn get_nft_address(self: @TContractState) -> ContractAddress;
    fn get_token_info(
        self: @TContractState, id: u64, pool_key: PoolKey, bounds: Bounds,
    ) -> GetTokenInfoResult;
    fn mint_and_deposit_and_clear_both(
        ref self: TContractState, pool_key: PoolKey, bounds: Bounds, min_liquidity: u128,
    ) -> (u64, u128, u256, u256);
    fn collect_fees(
        ref self: TContractState, id: u64, pool_key: PoolKey, bounds: Bounds,
    ) -> (u128, u128);
}

#[starknet::interface]
pub trait IEkuboRouterLite<TContractState> {
    fn clear(ref self: TContractState, token: ContractAddress) -> u256;
}

// Implemented by the pad: Ekubo calls `locked` on whoever called `lock`.
#[starknet::interface]
pub trait ILocker<TContractState> {
    fn locked(ref self: TContractState, id: u32, data: Span<felt252>) -> Span<felt252>;
}

// Implemented by the pad: it is the extension of every graduation pool it opens.
#[starknet::interface]
pub trait IExtension<TContractState> {
    fn before_initialize_pool(
        ref self: TContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129,
    );
    fn after_initialize_pool(
        ref self: TContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129,
    );
    fn before_swap(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        params: SwapParameters,
    );
    fn after_swap(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        params: SwapParameters,
        delta: Delta,
    );
    fn before_update_position(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        params: UpdatePositionParameters,
    );
    fn after_update_position(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        params: UpdatePositionParameters,
        delta: Delta,
    );
    fn before_collect_fees(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        salt: felt252,
        bounds: Bounds,
    );
    fn after_collect_fees(
        ref self: TContractState,
        caller: ContractAddress,
        pool_key: PoolKey,
        salt: felt252,
        bounds: Bounds,
        delta: Delta,
    );
}

// Ekubo constants (public protocol parameters, documented at docs.ekubo.org).
pub const MAX_TICK_MAGNITUDE: u128 = 88722883;
pub const MIN_SQRT_RATIO: u256 = 18446748437148339061;
pub const MAX_SQRT_RATIO: u256 = 6277100250585753475930931601400621808602321654880405518632;

pub fn full_range_bounds(tick_spacing: u128) -> Bounds {
    let mag = (MAX_TICK_MAGNITUDE / tick_spacing) * tick_spacing;
    Bounds { lower: i129 { mag, sign: true }, upper: i129 { mag, sign: false } }
}
