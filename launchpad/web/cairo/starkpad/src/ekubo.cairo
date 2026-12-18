//! The slice of Ekubo's interface StarkPad uses (types and Positions), laid out exactly as Ekubo's
//! own ABI on Starknet mainnet so calls serialize identically.

#[derive(Copy, Drop, Serde, PartialEq, starknet::Store)]
pub struct i129 {
    pub mag: u128,
    pub sign: bool,
}

#[derive(Copy, Drop, Serde, PartialEq, starknet::Store)]
pub struct PoolKey {
    pub token0: starknet::ContractAddress,
    pub token1: starknet::ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub extension: starknet::ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, starknet::Store)]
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
pub struct GetTokenInfoResult {
    pub pool_price: PoolPrice,
    pub liquidity: u128,
    pub amount0: u128,
    pub amount1: u128,
    pub fees0: u128,
    pub fees1: u128,
}

#[starknet::interface]
pub trait IPositions<TState> {
    fn get_token_info(self: @TState, id: u64, pool_key: PoolKey, bounds: Bounds) -> GetTokenInfoResult;
    fn collect_fees(ref self: TState, id: u64, pool_key: PoolKey, bounds: Bounds) -> (u128, u128);
}
