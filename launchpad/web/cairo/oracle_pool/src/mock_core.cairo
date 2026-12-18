// Test-only: an Ekubo Core stub for the extension's path-B tests (tests/ext_probes.cairo). Only set_call_points works;
// path A runs against real Ekubo on a mainnet-fork devnet (scripts/oracle-ext-arc-parity-fork.mjs).
#[starknet::contract]
pub mod MockCore {
    use super::super::ekubo::{CallPoints, Delta, ICore, PoolKey, PoolPrice, UpdatePositionParameters, SwapParameters, Bounds, i129};
    use starknet::ContractAddress;
    #[storage]
    struct Storage {}
    #[abi(embed_v0)]
    impl CoreImpl of ICore<ContractState> {
        fn get_pool_price(self: @ContractState, pool_key: PoolKey) -> PoolPrice { panic!("no") }
        fn get_pool_liquidity(self: @ContractState, pool_key: PoolKey) -> u128 { 0 }
        fn lock(ref self: ContractState, data: Span<felt252>) -> Span<felt252> { panic!("no") }
        fn initialize_pool(ref self: ContractState, pool_key: PoolKey, initial_tick: i129) -> u256 { 0 }
        fn update_position(ref self: ContractState, pool_key: PoolKey, params: UpdatePositionParameters) -> Delta { panic!("no") }
        fn collect_fees(ref self: ContractState, pool_key: PoolKey, salt: felt252, bounds: Bounds) -> Delta { panic!("no") }
        fn swap(ref self: ContractState, pool_key: PoolKey, params: SwapParameters) -> Delta { panic!("no") }
        fn pay(ref self: ContractState, token_address: ContractAddress) {}
        fn withdraw(ref self: ContractState, token_address: ContractAddress, recipient: ContractAddress, amount: u128) {}
        fn set_call_points(ref self: ContractState, call_points: CallPoints) {}
    }
}
