//! StarkPadTaxPool: the Ekubo extension of every taxed STARKPad launch pool.
//!
//! A taxed launch charges the creator's tax inside the pool fee (fee = tier + tax), and the
//! locker pays the tax share of the launch position's fees to the creator. Any other liquidity in
//! the pool would earn the same fee - tax included - so this extension lets the pool hold ONE
//! position: the one deposited through Ekubo's Positions in the transaction that opened the pool
//! (the launch multicall mints it there, then hands its NFT to the locker). After that:
//!
//!   - nobody can add liquidity: not a third party, not the creator, not STARKPad;
//!   - nobody can remove liquidity from the pool, ever: the launch position stays locked even if
//!     its NFT were somewhere other than the locker;
//!   - swaps are never touched (no swap call points), and fees are collected as usual.
//!
//! Only a StarkPadToken made for STARKPad's locker can get a pool with it, opened by that token's
//! creator, so a pool can never be opened before its token exists (the token is deployed in the
//! launch transaction) or by anyone else.
//! There is no owner, no setter and no upgrade: the rule can never change.

use super::ekubo::{Bounds, PoolKey, i129};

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

#[starknet::interface]
pub trait ICoreExtensions<TState> {
    fn set_call_points(ref self: TState, call_points: CallPoints);
}

#[starknet::interface]
pub trait IStarkPadTaxPool<TState> {
    /// (claimed, Positions salt = NFT id, bounds) of the one position a pool may hold.
    fn launch_position(self: @TState, pool_key: PoolKey) -> (bool, felt252, Bounds);
    /// (Ekubo core, Ekubo Positions, STARKPad locker, StarkPadToken class hash)
    fn config(self: @TState) -> (starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress, starknet::ClassHash);
}

#[starknet::contract]
pub mod StarkPadTaxPool {
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::syscalls::get_class_hash_at_syscall;
    use starknet::{ClassHash, ContractAddress, SyscallResultTrait, get_caller_address, get_contract_address, get_tx_info};
    use super::super::ekubo::{Bounds, PoolKey, i129};
    use super::super::token::{IStarkPadTokenDispatcher, IStarkPadTokenDispatcherTrait};
    use super::{CallPoints, Delta, ICoreExtensionsDispatcher, ICoreExtensionsDispatcherTrait, SwapParameters, UpdatePositionParameters};

    #[derive(Copy, Drop, Serde, starknet::Store)]
    struct Claim {
        /// The transaction that opened the pool: the only one that may deposit.
        init_tx: felt252,
        claimed: bool,
        salt: felt252,
        bounds: Bounds,
    }

    #[storage]
    struct Storage {
        core: ContractAddress,
        positions: ContractAddress,
        locker: ContractAddress,
        token_class: ClassHash,
        claims: Map<felt252, Claim>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        PoolOpened: PoolOpened,
        LaunchPosition: LaunchPosition,
    }

    #[derive(Drop, starknet::Event)]
    struct PoolOpened {
        #[key]
        token: ContractAddress,
        quote: ContractAddress,
        fee: u128,
        tick_spacing: u128,
    }

    #[derive(Drop, starknet::Event)]
    struct LaunchPosition {
        #[key]
        token0: ContractAddress,
        #[key]
        token1: ContractAddress,
        fee: u128,
        tick_spacing: u128,
        salt: felt252,
        bounds: Bounds,
    }

    pub mod Errors {
        pub const NOT_CORE: felt252 = 'TaxPool: only Ekubo core';
        pub const WRONG_POOL: felt252 = 'TaxPool: not this extension';
        pub const NOT_LAUNCH_TOKEN: felt252 = 'TaxPool: not a STARKPad token';
        pub const NOT_CREATOR: felt252 = 'TaxPool: not the token creator';
        pub const LOCKED: felt252 = 'TaxPool: liquidity is locked';
        pub const POSITIONS_ONLY: felt252 = 'TaxPool: Positions only';
        pub const LAUNCH_TX_ONLY: felt252 = 'TaxPool: launch tx only';
        pub const ONE_POSITION: felt252 = 'TaxPool: one position per pool';
        pub const ZERO: felt252 = 'TaxPool: zero address';
        pub const UNUSED: felt252 = 'TaxPool: call point not used';
    }

    #[constructor]
    fn constructor(
        ref self: ContractState, core: ContractAddress, positions: ContractAddress, locker: ContractAddress, token_class: ClassHash,
    ) {
        assert(!core.is_zero() && !positions.is_zero() && !locker.is_zero() && !token_class.is_zero(), Errors::ZERO);
        self.core.write(core);
        self.positions.write(positions);
        self.locker.write(locker);
        self.token_class.write(token_class);
        // Only the two checks below; swaps and fee collection never call this contract.
        ICoreExtensionsDispatcher { contract_address: core }
            .set_call_points(
                CallPoints {
                    before_initialize_pool: true,
                    after_initialize_pool: false,
                    before_swap: false,
                    after_swap: false,
                    before_update_position: true,
                    after_update_position: false,
                    before_collect_fees: false,
                    after_collect_fees: false,
                },
            );
    }

    fn pool_id(k: PoolKey) -> felt252 {
        poseidon_hash_span(array![k.token0.into(), k.token1.into(), k.fee.into(), k.tick_spacing.into(), k.extension.into()].span())
    }

    fn same_tick(a: i129, b: i129) -> bool {
        a.mag == b.mag && (a.mag == 0 || a.sign == b.sign)
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn only_core(self: @ContractState, pool_key: PoolKey) {
            assert(get_caller_address() == self.core.read(), Errors::NOT_CORE);
            assert(pool_key.extension == get_contract_address(), Errors::WRONG_POOL);
        }

        /// A StarkPadToken (by class) that names STARKPad's locker.
        fn is_launch_token(self: @ContractState, token: ContractAddress) -> bool {
            let class = get_class_hash_at_syscall(token).unwrap_syscall();
            if class != self.token_class.read() {
                return false;
            }
            IStarkPadTokenDispatcher { contract_address: token }.locker() == self.locker.read()
        }
    }

    #[abi(embed_v0)]
    impl ExtensionImpl of super::IExtension<ContractState> {
        fn before_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            self.only_core(pool_key);
            let (token, quote) = if self.is_launch_token(pool_key.token0) {
                (pool_key.token0, pool_key.token1)
            } else {
                assert(self.is_launch_token(pool_key.token1), Errors::NOT_LAUNCH_TOKEN);
                (pool_key.token1, pool_key.token0)
            };
            // Opened by the token's creator (the launch account), nobody else.
            assert(caller == IStarkPadTokenDispatcher { contract_address: token }.creator(), Errors::NOT_CREATOR);
            let id = pool_id(pool_key);
            let mut c = self.claims.read(id);
            // (core refuses a second initialization right after this call)
            c.init_tx = get_tx_info().unbox().transaction_hash;
            self.claims.write(id, c);
            self.emit(PoolOpened { token, quote, fee: pool_key.fee, tick_spacing: pool_key.tick_spacing });
        }

        fn before_update_position(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters,
        ) {
            self.only_core(pool_key);
            // Zero-liquidity updates (Positions refreshes an extension pool's price with one) move
            // nothing and are always fine.
            if params.liquidity_delta.mag == 0 {
                return;
            }
            // No removal, by anyone, ever.
            assert(!params.liquidity_delta.sign, Errors::LOCKED);
            // Deposits: only through Ekubo's Positions (an NFT the locker can hold), only in the
            // transaction that opened the pool, and only into one position.
            assert(caller == self.positions.read(), Errors::POSITIONS_ONLY);
            let id = pool_id(pool_key);
            let mut c = self.claims.read(id);
            assert(c.init_tx != 0 && c.init_tx == get_tx_info().unbox().transaction_hash, Errors::LAUNCH_TX_ONLY);
            if c.claimed {
                assert(
                    c.salt == params.salt
                        && same_tick(c.bounds.lower, params.bounds.lower)
                        && same_tick(c.bounds.upper, params.bounds.upper),
                    Errors::ONE_POSITION,
                );
                return;
            }
            c.claimed = true;
            c.salt = params.salt;
            c.bounds = params.bounds;
            self.claims.write(id, c);
            self
                .emit(
                    LaunchPosition {
                        token0: pool_key.token0,
                        token1: pool_key.token1,
                        fee: pool_key.fee,
                        tick_spacing: pool_key.tick_spacing,
                        salt: params.salt,
                        bounds: params.bounds,
                    },
                );
        }

        // Not registered with core: never called. Refused if anything else calls them.
        fn after_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            core::panic_with_felt252(Errors::UNUSED);
        }
        fn before_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters) {
            core::panic_with_felt252(Errors::UNUSED);
        }
        fn after_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta) {
            core::panic_with_felt252(Errors::UNUSED);
        }
        fn after_update_position(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta,
        ) {
            core::panic_with_felt252(Errors::UNUSED);
        }
        fn before_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds) {
            core::panic_with_felt252(Errors::UNUSED);
        }
        fn after_collect_fees(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta,
        ) {
            core::panic_with_felt252(Errors::UNUSED);
        }
    }

    #[abi(embed_v0)]
    impl TaxPoolImpl of super::IStarkPadTaxPool<ContractState> {
        fn launch_position(self: @ContractState, pool_key: PoolKey) -> (bool, felt252, Bounds) {
            let c = self.claims.read(pool_id(pool_key));
            (c.claimed, c.salt, c.bounds)
        }
        fn config(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress, ClassHash) {
            (self.core.read(), self.positions.read(), self.locker.read(), self.token_class.read())
        }
    }
}
