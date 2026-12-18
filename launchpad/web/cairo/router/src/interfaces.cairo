//! Token and pair interfaces, each named exactly as the deployed contract's entrypoints so the
//! selectors match. JediSwap v1 and 10KSwap pairs are Cairo 0: their Uint256 serializes as
//! (low, high) like u256, `felt*` with its length like Array<felt252>.

use starknet::ContractAddress;

#[starknet::interface]
pub trait IERC20<T> {
    fn balanceOf(self: @T, account: ContractAddress) -> u256;
    fn transfer(ref self: T, recipient: ContractAddress, amount: u256) -> bool;
    fn transferFrom(ref self: T, sender: ContractAddress, recipient: ContractAddress, amount: u256) -> bool;
    fn approve(ref self: T, spender: ContractAddress, amount: u256) -> bool;
}

/// Nostra Pools pair (volatile and stable classes share this surface). `out_given_in` is the
/// pair's own math, stable invariant and rate providers included.
#[starknet::interface]
pub trait INostraPair<T> {
    fn token_0(self: @T) -> ContractAddress;
    fn token_1(self: @T) -> ContractAddress;
    fn out_given_in(self: @T, amount_in: u256, first_token_in: bool) -> u256;
    fn swap(ref self: T, amount_0_out: u256, amount_1_out: u256, to: ContractAddress, data: Array<felt252>);
}

/// JediSwap v1 pair (Uniswap V2, Cairo 0 behind a proxy).
#[starknet::interface]
pub trait IJediPair<T> {
    fn token0(self: @T) -> ContractAddress;
    fn token1(self: @T) -> ContractAddress;
    fn get_reserves(self: @T) -> (u256, u256, felt252);
    fn swap(ref self: T, amount0Out: u256, amount1Out: u256, to: ContractAddress, data: Array<felt252>);
}

/// 10KSwap pair (Uniswap V2, Cairo 0; reserves are plain felts).
#[starknet::interface]
pub trait ITenKPair<T> {
    fn token0(self: @T) -> ContractAddress;
    fn token1(self: @T) -> ContractAddress;
    fn getReserves(self: @T) -> (felt252, felt252, felt252);
    fn swap(ref self: T, amount0Out: u256, amount1Out: u256, to: ContractAddress);
}
