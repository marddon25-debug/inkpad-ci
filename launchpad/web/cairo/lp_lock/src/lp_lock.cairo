//! StarkPadLpLock: lock an Ekubo LP position for a time you choose, claim its trading fees while it is locked, and
//! take the position back once the lock ends.
//!
//! * Anyone may lock: an Ekubo Positions NFT they already hold (`lock`, after approving this contract for the id),
//!   or a new position minted straight into the lock (`mint_and_lock`, in one multicall after sending both tokens
//!   to Ekubo Positions, as Ekubo's own app does; the caller clears the leftovers back to itself in the same call).
//! * Only the lock's owner (whoever locked it) may claim the fees (`claim_fees`), at any time. Ekubo's
//!   `collect_fees` pays fees only; the liquidity stays in the position.
//! * The position can't leave before `unlock_at`: there is no other path out. The owner may extend a lock
//!   (`extend`, to a later time only), never shorten it.
//! * After `unlock_at`, only the owner may `withdraw`: the NFT goes back to them, with its liquidity and any fees
//!   not yet claimed.
//! * No owner, no admin, no pause, no upgrade, no fee. The only contracts it ever calls are the Ekubo Positions
//!   contract and Positions NFT fixed at deployment, and the two tokens of a position's pool (to pass on fees).
//! * Every state change emits an event (Locked, Extended, FeesClaimed, Withdrawn) keyed by NFT id and owner.

use super::ekubo::{Bounds, PoolKey};

#[derive(Copy, Drop, Serde, PartialEq, starknet::Store)]
pub struct Lock {
    /// Who locked it: the only account that can claim, extend or withdraw. Zero = no lock.
    pub owner: starknet::ContractAddress,
    pub pool_key: PoolKey,
    pub bounds: Bounds,
    /// Unix seconds: the position can be withdrawn from this time on.
    pub unlock_at: u64,
    pub locked_at: u64,
}

#[starknet::interface]
pub trait IStarkPadLpLock<TState> {
    /// Locks a position NFT the caller holds (approve this contract for `id` first) until `unlock_at`.
    fn lock(ref self: TState, id: u64, pool_key: PoolKey, bounds: Bounds, unlock_at: u64);
    /// Mints a position from the tokens already sent to Ekubo Positions in this transaction and locks it for the
    /// caller: (NFT id, liquidity). Clear the leftovers with Positions.clear(token) after it.
    fn mint_and_lock(ref self: TState, pool_key: PoolKey, bounds: Bounds, min_liquidity: u128, unlock_at: u64) -> (u64, u128);
    /// Moves the unlock later (never earlier). Owner only.
    fn extend(ref self: TState, id: u64, unlock_at: u64);
    /// Collects the position's trading fees and pays them to the owner: (amount0, amount1). Owner only, any time.
    fn claim_fees(ref self: TState, id: u64) -> (u128, u128);
    /// After the unlock: the NFT back to the owner. Owner only.
    fn withdraw(ref self: TState, id: u64);

    fn get_lock(self: @TState, id: u64) -> Lock;
    fn is_locked(self: @TState, id: u64) -> bool;
    /// Every NFT id `owner` has locked here now.
    fn locks_of(self: @TState, owner: starknet::ContractAddress) -> Array<u64>;
    /// Fees the position has earned and not yet collected: (fees0, fees1), as Ekubo reports them.
    fn pending_fees(self: @TState, id: u64) -> (u128, u128);
    /// (Ekubo Positions, Positions NFT)
    fn ekubo(self: @TState) -> (starknet::ContractAddress, starknet::ContractAddress);
    fn total_locked(self: @TState) -> u64;
}

#[starknet::interface]
pub trait IERC721Min<TState> {
    fn owner_of(self: @TState, token_id: u256) -> starknet::ContractAddress;
    fn transfer_from(ref self: TState, from: starknet::ContractAddress, to: starknet::ContractAddress, token_id: u256);
}

#[starknet::contract]
pub mod StarkPadLpLock {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address};
    use super::super::ekubo::{Bounds, IPositionsDispatcher, IPositionsDispatcherTrait, PoolKey};
    use super::{IERC721MinDispatcher, IERC721MinDispatcherTrait, Lock};

    /// The longest lock accepted, from now: 10 years (a typo in milliseconds would otherwise lock for ever).
    pub const MAX_LOCK_SECONDS: u64 = 3650 * 86400;

    #[storage]
    struct Storage {
        positions: ContractAddress,
        nft: ContractAddress,
        locks: Map<u64, Lock>,
        /// owner -> (index -> id), count; id -> index in its owner's list
        owned: Map<(ContractAddress, u32), u64>,
        owned_count: Map<ContractAddress, u32>,
        owned_index: Map<u64, u32>,
        total: u64,
        entered: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Locked: Locked,
        Extended: Extended,
        FeesClaimed: FeesClaimed,
        Withdrawn: Withdrawn,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Locked {
        #[key]
        pub id: u64,
        #[key]
        pub owner: ContractAddress,
        pub token0: ContractAddress,
        pub token1: ContractAddress,
        pub liquidity: u128,
        pub unlock_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Extended {
        #[key]
        pub id: u64,
        #[key]
        pub owner: ContractAddress,
        pub previous_unlock_at: u64,
        pub unlock_at: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeesClaimed {
        #[key]
        pub id: u64,
        #[key]
        pub owner: ContractAddress,
        pub token0: ContractAddress,
        pub token1: ContractAddress,
        pub amount0: u128,
        pub amount1: u128,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Withdrawn {
        #[key]
        pub id: u64,
        #[key]
        pub owner: ContractAddress,
    }

    pub mod Errors {
        pub const ZERO: felt252 = 'LpLock: zero address';
        pub const NOT_HOLDER: felt252 = 'LpLock: caller not NFT owner';
        pub const LOCKED_ALREADY: felt252 = 'LpLock: already locked';
        pub const UNKNOWN: felt252 = 'LpLock: no such lock';
        pub const NOT_OWNER: felt252 = 'LpLock: not the lock owner';
        pub const NO_LIQUIDITY: felt252 = 'LpLock: no liquidity';
        pub const NOT_RECEIVED: felt252 = 'LpLock: NFT not received';
        pub const BAD_UNLOCK: felt252 = 'LpLock: unlock not in future';
        pub const TOO_LONG: felt252 = 'LpLock: unlock over 10 years';
        pub const NOT_LATER: felt252 = 'LpLock: can only extend';
        pub const STILL_LOCKED: felt252 = 'LpLock: still locked';
        pub const REENTRANT: felt252 = 'LpLock: reentrant call';
        pub const TRANSFER: felt252 = 'LpLock: transfer failed';
    }

    #[constructor]
    fn constructor(ref self: ContractState, positions: ContractAddress, nft: ContractAddress) {
        assert(!positions.is_zero() && !nft.is_zero(), Errors::ZERO);
        self.positions.write(positions);
        self.nft.write(nft);
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _enter(ref self: ContractState) {
            assert(!self.entered.read(), Errors::REENTRANT);
            self.entered.write(true);
        }
        fn _exit(ref self: ContractState) {
            self.entered.write(false);
        }
        fn _check_unlock(unlock_at: u64) {
            let now = get_block_timestamp();
            assert(unlock_at > now, Errors::BAD_UNLOCK);
            assert(unlock_at - now <= MAX_LOCK_SECONDS, Errors::TOO_LONG);
        }
        fn _positions(self: @ContractState) -> IPositionsDispatcher {
            IPositionsDispatcher { contract_address: self.positions.read() }
        }
        fn _nft(self: @ContractState) -> IERC721MinDispatcher {
            IERC721MinDispatcher { contract_address: self.nft.read() }
        }
        /// The lock, which must exist and belong to the caller.
        fn _own(self: @ContractState, id: u64) -> Lock {
            let l = self.locks.read(id);
            assert(!l.owner.is_zero(), Errors::UNKNOWN);
            assert(l.owner == get_caller_address(), Errors::NOT_OWNER);
            l
        }
        fn _record(
            ref self: ContractState, id: u64, owner: ContractAddress, pool_key: PoolKey, bounds: Bounds,
            unlock_at: u64, liquidity: u128,
        ) {
            let locked_at = get_block_timestamp();
            self.locks.write(id, Lock { owner, pool_key, bounds, unlock_at, locked_at });
            let n = self.owned_count.read(owner);
            self.owned.write((owner, n), id);
            self.owned_index.write(id, n);
            self.owned_count.write(owner, n + 1);
            self.total.write(self.total.read() + 1);
            self.emit(Locked { id, owner, token0: pool_key.token0, token1: pool_key.token1, liquidity, unlock_at });
        }
        /// Forget lock `id` of `owner` (swap-and-pop in the owner's list).
        fn _erase(ref self: ContractState, id: u64, owner: ContractAddress) {
            let n = self.owned_count.read(owner);
            let i = self.owned_index.read(id);
            let last = n - 1;
            if i != last {
                let moved = self.owned.read((owner, last));
                self.owned.write((owner, i), moved);
                self.owned_index.write(moved, i);
            }
            self.owned.write((owner, last), 0);
            self.owned_index.write(id, 0);
            self.owned_count.write(owner, last);
            self.total.write(self.total.read() - 1);
            let zero: ContractAddress = Zero::zero();
            let mut l = self.locks.read(id);
            l.owner = zero;
            l.unlock_at = 0;
            l.locked_at = 0;
            self.locks.write(id, l);
        }
        fn _pay(token: ContractAddress, to: ContractAddress, amount: u128) {
            if amount > 0 {
                assert(IERC20Dispatcher { contract_address: token }.transfer(to, amount.into()), Errors::TRANSFER);
            }
        }
    }

    #[abi(embed_v0)]
    impl StarkPadLpLockImpl of super::IStarkPadLpLock<ContractState> {
        fn lock(ref self: ContractState, id: u64, pool_key: PoolKey, bounds: Bounds, unlock_at: u64) {
            self._enter();
            InternalImpl::_check_unlock(unlock_at);
            assert(self.locks.read(id).owner.is_zero(), Errors::LOCKED_ALREADY);
            let caller = get_caller_address();
            let this = get_contract_address();
            let nft = self._nft();
            assert(nft.owner_of(id.into()) == caller, Errors::NOT_HOLDER);
            // The key and bounds must be the position's own: it must hold liquidity under them.
            let info = self._positions().get_token_info(id, pool_key, bounds);
            assert(info.liquidity > 0, Errors::NO_LIQUIDITY);
            nft.transfer_from(caller, this, id.into());
            assert(nft.owner_of(id.into()) == this, Errors::NOT_RECEIVED);
            self._record(id, caller, pool_key, bounds, unlock_at, info.liquidity);
            self._exit();
        }

        fn mint_and_lock(
            ref self: ContractState, pool_key: PoolKey, bounds: Bounds, min_liquidity: u128, unlock_at: u64,
        ) -> (u64, u128) {
            self._enter();
            InternalImpl::_check_unlock(unlock_at);
            let caller = get_caller_address();
            let (id, liquidity) = self._positions().mint_and_deposit(pool_key, bounds, min_liquidity);
            assert(liquidity > 0, Errors::NO_LIQUIDITY);
            assert(self.locks.read(id).owner.is_zero(), Errors::LOCKED_ALREADY);
            assert(self._nft().owner_of(id.into()) == get_contract_address(), Errors::NOT_RECEIVED);
            self._record(id, caller, pool_key, bounds, unlock_at, liquidity);
            self._exit();
            (id, liquidity)
        }

        fn extend(ref self: ContractState, id: u64, unlock_at: u64) {
            self._enter();
            let mut l = self._own(id);
            assert(unlock_at > l.unlock_at, Errors::NOT_LATER);
            InternalImpl::_check_unlock(unlock_at);
            let previous_unlock_at = l.unlock_at;
            l.unlock_at = unlock_at;
            self.locks.write(id, l);
            self.emit(Extended { id, owner: l.owner, previous_unlock_at, unlock_at });
            self._exit();
        }

        fn claim_fees(ref self: ContractState, id: u64) -> (u128, u128) {
            self._enter();
            let l = self._own(id);
            let (a0, a1) = self._positions().collect_fees(id, l.pool_key, l.bounds);
            InternalImpl::_pay(l.pool_key.token0, l.owner, a0);
            InternalImpl::_pay(l.pool_key.token1, l.owner, a1);
            self
                .emit(
                    FeesClaimed {
                        id, owner: l.owner, token0: l.pool_key.token0, token1: l.pool_key.token1, amount0: a0, amount1: a1,
                    },
                );
            self._exit();
            (a0, a1)
        }

        fn withdraw(ref self: ContractState, id: u64) {
            self._enter();
            let l = self._own(id);
            assert(get_block_timestamp() >= l.unlock_at, Errors::STILL_LOCKED);
            // State first, then the one external call.
            self._erase(id, l.owner);
            self._nft().transfer_from(get_contract_address(), l.owner, id.into());
            self.emit(Withdrawn { id, owner: l.owner });
            self._exit();
        }

        fn get_lock(self: @ContractState, id: u64) -> Lock {
            self.locks.read(id)
        }
        fn is_locked(self: @ContractState, id: u64) -> bool {
            !self.locks.read(id).owner.is_zero()
        }
        fn locks_of(self: @ContractState, owner: ContractAddress) -> Array<u64> {
            let n = self.owned_count.read(owner);
            let mut out = array![];
            let mut i: u32 = 0;
            while i < n {
                out.append(self.owned.read((owner, i)));
                i += 1;
            }
            out
        }
        fn pending_fees(self: @ContractState, id: u64) -> (u128, u128) {
            let l = self.locks.read(id);
            assert(!l.owner.is_zero(), Errors::UNKNOWN);
            let info = self._positions().get_token_info(id, l.pool_key, l.bounds);
            (info.fees0, info.fees1)
        }
        fn ekubo(self: @ContractState) -> (ContractAddress, ContractAddress) {
            (self.positions.read(), self.nft.read())
        }
        fn total_locked(self: @ContractState) -> u64 {
            self.total.read()
        }
    }
}
