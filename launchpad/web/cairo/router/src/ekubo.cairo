//! The slice of Ekubo Core the router uses, laid out exactly as Ekubo's own ABI on Starknet
//! mainnet (core 0x00000005dd3d…5b4b) so calls serialize identically.
//!
//! Flash accounting: a locker calls `lock`, Core calls back `locked`, and inside it every `swap`
//! only records deltas (positive = the locker owes Core, negative = Core owes the locker). Before
//! `locked` returns, every delta must be zero: `pay` settles a debt by pulling EXACTLY the
//! allowance the locker granted (Core asserts the transfer moved that much), `withdraw` takes
//! what Core owes.

use starknet::ContractAddress;

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct i129 {
    pub mag: u128,
    /// true = negative
    pub sign: bool,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct PoolKey {
    pub token0: ContractAddress,
    pub token1: ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub extension: ContractAddress,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct SwapParameters {
    pub amount: i129,
    pub is_token1: bool,
    pub sqrt_ratio_limit: u256,
    pub skip_ahead: u128,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Delta {
    pub amount0: i129,
    pub amount1: i129,
}

pub const MIN_SQRT_RATIO: u256 = 18446748437148339061;
pub const MAX_SQRT_RATIO: u256 = 6277100250585753475930931601400621808602321654880405518632;

#[starknet::interface]
pub trait IEkuboCore<T> {
    fn lock(ref self: T, data: Span<felt252>) -> Span<felt252>;
    fn swap(ref self: T, pool_key: PoolKey, params: SwapParameters) -> Delta;
    fn pay(ref self: T, token_address: ContractAddress);
    fn withdraw(ref self: T, token_address: ContractAddress, recipient: ContractAddress, amount: u128);
}

#[starknet::interface]
pub trait ILocker<T> {
    fn locked(ref self: T, id: u32, data: Span<felt252>) -> Span<felt252>;
}
