//! StarkPadVault: time locks for tokens and NFTs (Ekubo LP positions included), for anyone.
//!
//! Lock an ERC20 amount or an NFT until a date for a beneficiary. Before that date nothing can
//! take it out: not the beneficiary, not STARKPad (the contract has no owner, no admin, no
//! upgrade). The beneficiary may only push the date later (extend), hand the lock to another
//! wallet (transfer_lock), and, for an Ekubo position, collect its trading fees while it stays
//! locked. After the date the beneficiary withdraws. A lock dated far in the future is a burn
//! that still earns its fees.

#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct Lock {
    /// 0 = ERC20 amount, 1 = NFT
    pub kind: u8,
    pub asset: starknet::ContractAddress,
    /// The amount (ERC20) or the token id (NFT).
    pub amount: u256,
    pub owner: starknet::ContractAddress,
    pub locked_at: u64,
    pub unlock_at: u64,
    pub withdrawn: bool,
}

#[starknet::interface]
pub trait IStarkPadVault<TState> {
    fn lock_tokens(ref self: TState, token: starknet::ContractAddress, amount: u256, unlock_at: u64, owner: starknet::ContractAddress) -> u64;
    fn lock_nft(ref self: TState, nft: starknet::ContractAddress, token_id: u256, unlock_at: u64, owner: starknet::ContractAddress) -> u64;
    fn extend(ref self: TState, id: u64, unlock_at: u64);
    fn transfer_lock(ref self: TState, id: u64, new_owner: starknet::ContractAddress);
    fn withdraw(ref self: TState, id: u64);
    /// An Ekubo position's fees, to the lock's owner, while it stays locked: (amount0, amount1).
    fn collect_fees(ref self: TState, id: u64, pool_key: super::ekubo::PoolKey, bounds: super::ekubo::Bounds) -> (u128, u128);
    fn lock(self: @TState, id: u64) -> Lock;
    fn lock_count(self: @TState) -> u64;
    /// Locks a wallet made for itself (nobody else can add to this list, so it can't be spammed).
    fn locks_of(self: @TState, owner: starknet::ContractAddress) -> Array<u64>;
    /// Locks others made for (or handed to) a wallet: counted and paged, newest last.
    fn gift_count(self: @TState, owner: starknet::ContractAddress) -> u64;
    fn gifts_of(self: @TState, owner: starknet::ContractAddress, from: u64, n: u64) -> Array<u64>;
    /// Locks on an asset: counted and paged.
    fn asset_lock_count(self: @TState, asset: starknet::ContractAddress) -> u64;
    fn locks_of_asset(self: @TState, asset: starknet::ContractAddress, from: u64, n: u64) -> Array<u64>;
    /// An ERC20's amount locked right now (locked less withdrawn), whatever the lists hold.
    fn locked_total(self: @TState, asset: starknet::ContractAddress) -> u256;
}

#[starknet::contract]
pub mod StarkPadVault {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_interfaces::token::erc721::{IERC721Dispatcher, IERC721DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address};
    use super::super::ekubo::{Bounds, IPositionsDispatcher, IPositionsDispatcherTrait, PoolKey};
    use super::Lock;

    const KIND_TOKEN: u8 = 0;
    const KIND_NFT: u8 = 1;

    #[storage]
    struct Storage {
        positions: ContractAddress,
        positions_nft: ContractAddress,
        count: u64,
        locks: Map<u64, Lock>,
        owner_count: Map<ContractAddress, u64>,
        owner_lock: Map<(ContractAddress, u64), u64>,
        gift_count: Map<ContractAddress, u64>,
        gift_lock: Map<(ContractAddress, u64), u64>,
        asset_count: Map<ContractAddress, u64>,
        asset_lock: Map<(ContractAddress, u64), u64>,
        locked: Map<ContractAddress, u256>,
        entered: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        Locked: Locked,
        Extended: Extended,
        LockTransferred: LockTransferred,
        Withdrawn: Withdrawn,
        FeesCollected: FeesCollected,
    }

    #[derive(Drop, starknet::Event)]
    struct Locked {
        #[key]
        id: u64,
        #[key]
        asset: ContractAddress,
        #[key]
        owner: ContractAddress,
        kind: u8,
        amount: u256,
        unlock_at: u64,
    }
    #[derive(Drop, starknet::Event)]
    struct Extended {
        #[key]
        id: u64,
        unlock_at: u64,
    }
    #[derive(Drop, starknet::Event)]
    struct LockTransferred {
        #[key]
        id: u64,
        from: ContractAddress,
        to: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    struct Withdrawn {
        #[key]
        id: u64,
        to: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    struct FeesCollected {
        #[key]
        id: u64,
        amount0: u128,
        amount1: u128,
    }

    pub mod Errors {
        pub const ZERO: felt252 = 'Vault: zero address';
        pub const AMOUNT: felt252 = 'Vault: nothing to lock';
        pub const DATE: felt252 = 'Vault: unlock date in the past';
        pub const LATER: felt252 = 'Vault: can only extend';
        pub const NOT_OWNER: felt252 = 'Vault: not the lock owner';
        pub const LOCKED: felt252 = 'Vault: still locked';
        pub const DONE: felt252 = 'Vault: already withdrawn';
        pub const UNKNOWN: felt252 = 'Vault: unknown lock';
        pub const NOT_HELD: felt252 = 'Vault: NFT not received';
        pub const NOT_POSITION: felt252 = 'Vault: not an Ekubo position';
        pub const TRANSFER: felt252 = 'Vault: transfer failed';
        pub const REENTRY: felt252 = 'Vault: reentrant call';
    }

    #[constructor]
    fn constructor(ref self: ContractState, positions: ContractAddress, positions_nft: ContractAddress) {
        assert(!positions.is_zero() && !positions_nft.is_zero(), Errors::ZERO);
        self.positions.write(positions);
        self.positions_nft.write(positions_nft);
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _enter(ref self: ContractState) {
            assert(!self.entered.read(), Errors::REENTRY);
            self.entered.write(true);
        }
        fn _exit(ref self: ContractState) {
            self.entered.write(false);
        }

        /// The owner's own list only when the owner made the lock; anyone else's lock for them
        /// goes to their gift list (so nobody can bury a wallet's own locks under dust).
        fn _index_owner(ref self: ContractState, id: u64, owner: ContractAddress) {
            if get_caller_address() == owner {
                let n = self.owner_count.read(owner);
                self.owner_lock.write((owner, n), id);
                self.owner_count.write(owner, n + 1);
            } else {
                let n = self.gift_count.read(owner);
                self.gift_lock.write((owner, n), id);
                self.gift_count.write(owner, n + 1);
            }
        }

        fn _index(ref self: ContractState, id: u64, owner: ContractAddress, asset: ContractAddress) {
            self._index_owner(id, owner);
            let m = self.asset_count.read(asset);
            self.asset_lock.write((asset, m), id);
            self.asset_count.write(asset, m + 1);
        }

        fn _page(self: @ContractState, count: u64, from: u64, n: u64, asset: Option<ContractAddress>, gift_of: Option<ContractAddress>) -> Array<u64> {
            let mut out = array![];
            let end = if n > count || from > count - n { count } else { from + n };
            let mut i = from;
            while i < end {
                match asset {
                    Option::Some(a) => out.append(self.asset_lock.read((a, i))),
                    Option::None => out.append(self.gift_lock.read((gift_of.unwrap(), i))),
                }
                i += 1;
            }
            out
        }

        fn _new(ref self: ContractState, l: Lock) -> u64 {
            let id = self.count.read() + 1;
            self.count.write(id);
            self.locks.write(id, l);
            self._index(id, l.owner, l.asset);
            self.emit(Locked { id, asset: l.asset, owner: l.owner, kind: l.kind, amount: l.amount, unlock_at: l.unlock_at });
            id
        }

        fn _mine(self: @ContractState, id: u64) -> Lock {
            assert(id > 0 && id <= self.count.read(), Errors::UNKNOWN);
            let l = self.locks.read(id);
            assert(get_caller_address() == l.owner, Errors::NOT_OWNER);
            assert(!l.withdrawn, Errors::DONE);
            l
        }
    }

    #[abi(embed_v0)]
    impl StarkPadVaultImpl of super::IStarkPadVault<ContractState> {
        fn lock_tokens(ref self: ContractState, token: ContractAddress, amount: u256, unlock_at: u64, owner: ContractAddress) -> u64 {
            self._enter();
            assert(!token.is_zero() && !owner.is_zero(), Errors::ZERO);
            assert(amount > 0, Errors::AMOUNT);
            let now = get_block_timestamp();
            assert(unlock_at > now, Errors::DATE);
            // What actually arrived (a token that takes a cut on transfer locks less).
            let erc20 = IERC20Dispatcher { contract_address: token };
            let me = get_contract_address();
            let before = erc20.balance_of(me);
            assert(erc20.transfer_from(get_caller_address(), me, amount), Errors::TRANSFER);
            let received = erc20.balance_of(me) - before;
            assert(received > 0, Errors::AMOUNT);
            self.locked.write(token, self.locked.read(token) + received);
            let id = self._new(Lock { kind: KIND_TOKEN, asset: token, amount: received, owner, locked_at: now, unlock_at, withdrawn: false });
            self._exit();
            id
        }

        fn lock_nft(ref self: ContractState, nft: ContractAddress, token_id: u256, unlock_at: u64, owner: ContractAddress) -> u64 {
            self._enter();
            assert(!nft.is_zero() && !owner.is_zero(), Errors::ZERO);
            let now = get_block_timestamp();
            assert(unlock_at > now, Errors::DATE);
            let erc721 = IERC721Dispatcher { contract_address: nft };
            let me = get_contract_address();
            erc721.transfer_from(get_caller_address(), me, token_id);
            assert(erc721.owner_of(token_id) == me, Errors::NOT_HELD);
            let id = self._new(Lock { kind: KIND_NFT, asset: nft, amount: token_id, owner, locked_at: now, unlock_at, withdrawn: false });
            self._exit();
            id
        }

        fn extend(ref self: ContractState, id: u64, unlock_at: u64) {
            let mut l = self._mine(id);
            assert(unlock_at > l.unlock_at && unlock_at > get_block_timestamp(), Errors::LATER);
            l.unlock_at = unlock_at;
            self.locks.write(id, l);
            self.emit(Extended { id, unlock_at });
        }

        fn transfer_lock(ref self: ContractState, id: u64, new_owner: ContractAddress) {
            assert(!new_owner.is_zero(), Errors::ZERO);
            let mut l = self._mine(id);
            let from = l.owner;
            l.owner = new_owner;
            self.locks.write(id, l);
            self._index_owner(id, new_owner);
            self.emit(LockTransferred { id, from, to: new_owner });
        }

        fn withdraw(ref self: ContractState, id: u64) {
            self._enter();
            let mut l = self._mine(id);
            assert(get_block_timestamp() >= l.unlock_at, Errors::LOCKED);
            // State first, then the transfer.
            l.withdrawn = true;
            self.locks.write(id, l);
            if l.kind == KIND_TOKEN {
                self.locked.write(l.asset, self.locked.read(l.asset) - l.amount);
                assert(IERC20Dispatcher { contract_address: l.asset }.transfer(l.owner, l.amount), Errors::TRANSFER);
            } else {
                IERC721Dispatcher { contract_address: l.asset }.transfer_from(get_contract_address(), l.owner, l.amount);
            }
            self.emit(Withdrawn { id, to: l.owner });
            self._exit();
        }

        fn collect_fees(ref self: ContractState, id: u64, pool_key: PoolKey, bounds: Bounds) -> (u128, u128) {
            let l = self._mine(id);
            assert(l.kind == KIND_NFT && l.asset == self.positions_nft.read(), Errors::NOT_POSITION);
            let pid: u64 = l.amount.try_into().expect(Errors::NOT_POSITION);
            self._enter();
            // Forward what actually ARRIVED (a token that takes a cut or rebases must not pay out
            // of other locks of the same token).
            let me = get_contract_address();
            let t0 = IERC20Dispatcher { contract_address: pool_key.token0 };
            let t1 = IERC20Dispatcher { contract_address: pool_key.token1 };
            let (b0, b1) = (t0.balance_of(me), t1.balance_of(me));
            IPositionsDispatcher { contract_address: self.positions.read() }.collect_fees(pid, pool_key, bounds);
            let (n0, n1) = (t0.balance_of(me), t1.balance_of(me));
            let got0 = if n0 > b0 { n0 - b0 } else { 0 };
            let got1 = if n1 > b1 { n1 - b1 } else { 0 };
            if got0 > 0 {
                assert(t0.transfer(l.owner, got0), Errors::TRANSFER);
            }
            if got1 > 0 {
                assert(t1.transfer(l.owner, got1), Errors::TRANSFER);
            }
            let a0: u128 = got0.try_into().unwrap_or(0xffffffffffffffffffffffffffffffff);
            let a1: u128 = got1.try_into().unwrap_or(0xffffffffffffffffffffffffffffffff);
            self.emit(FeesCollected { id, amount0: a0, amount1: a1 });
            self._exit();
            (a0, a1)
        }

        fn lock(self: @ContractState, id: u64) -> Lock {
            assert(id > 0 && id <= self.count.read(), Errors::UNKNOWN);
            self.locks.read(id)
        }
        fn lock_count(self: @ContractState) -> u64 {
            self.count.read()
        }
        fn locks_of(self: @ContractState, owner: ContractAddress) -> Array<u64> {
            let mut out = array![];
            let n = self.owner_count.read(owner);
            let mut i = 0;
            while i < n {
                out.append(self.owner_lock.read((owner, i)));
                i += 1;
            }
            out
        }
        fn gift_count(self: @ContractState, owner: ContractAddress) -> u64 {
            self.gift_count.read(owner)
        }
        fn gifts_of(self: @ContractState, owner: ContractAddress, from: u64, n: u64) -> Array<u64> {
            self._page(self.gift_count.read(owner), from, n, Option::None, Option::Some(owner))
        }
        fn asset_lock_count(self: @ContractState, asset: ContractAddress) -> u64 {
            self.asset_count.read(asset)
        }
        fn locks_of_asset(self: @ContractState, asset: ContractAddress, from: u64, n: u64) -> Array<u64> {
            self._page(self.asset_count.read(asset), from, n, Option::Some(asset), Option::None)
        }
        fn locked_total(self: @ContractState, asset: ContractAddress) -> u256 {
            self.locked.read(asset)
        }
    }
}
