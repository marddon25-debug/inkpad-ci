//! The slice of Ekubo's Positions interface the LP lock uses, laid out exactly as Ekubo's own ABI on Starknet
//! mainnet (Positions 0x02e0af29...4067) so calls serialize identically. Same types as ../starkpad/src/ekubo.cairo.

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
    /// Pays the position's fees to the caller (the NFT's owner or an approved account); liquidity is untouched.
    fn collect_fees(ref self: TState, id: u64, pool_key: PoolKey, bounds: Bounds) -> (u128, u128);
    /// Mints a new position NFT to the caller and deposits the tokens already sent to Positions.
    fn mint_and_deposit(ref self: TState, pool_key: PoolKey, bounds: Bounds, min_liquidity: u128) -> (u64, u128);
}
