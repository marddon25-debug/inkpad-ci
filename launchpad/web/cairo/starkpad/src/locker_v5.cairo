//! StarkPadLockerV5: the fee locker for NEW STARKPad launches, with community-takeover powers.
//!
//! Everything locker v4 does, unchanged (register, the collect split, the 80% rule, the platform
//! cap): every launch's Ekubo position NFT lives here forever, and nothing can ever take the
//! position or its liquidity out. There is no withdraw, no liquidity decrease, no NFT transfer
//! and no upgrade function in this contract, for anyone, the owner included. The only calls it
//! ever makes to Ekubo are `owner_of` and `get_token_info` (reads, in register) and
//! `collect_fees` (in collect), which pays out fees and leaves liquidity untouched.
//!
//! What v5 adds is who EARNS a launch's fees (the lock's rights, never the liquidity):
//!
//!   * The creator share (the creator's part of the quote and token fees) goes to `creator`, as
//!     before; the creator can still hand it on (`set_creator`).
//!   * The creator's tax goes to `tax_receiver(id)`, which follows the creator unless set apart.
//!   * The platform owner may reassign either (`admin_set_creator`, `admin_set_tax_receiver`),
//!     e.g. after a community takeover, or switch either share to COMMUNITY mode
//!     (`admin_set_community`): its quote part is then deposited into the token's holder rewards
//!     (StarkPadToken.deposit_rewards), streaming to whoever holds the token from then on, pro rata
//!     (the token's accumulator; the pool, Positions, the router, aggregators, the vault, this
//!     locker and burned tokens never earn), and its token part is burned, like the holders'
//!     token-side share always is.
//!
//! Every change emits ReceiverChanged (share, old receiver + mode, new receiver + mode, by whom).
//! Ownership moves in two steps (transfer_ownership, then accept_ownership by the new owner); a
//! multisig owner is advisable.

use super::ekubo::{Bounds, PoolKey};
use super::locker::Position;

/// Who earns a launch's two shares now. A zero receiver with community = true means "the token's
/// holders" (the wallet is not paid).
#[derive(Copy, Drop, Serde, PartialEq)]
pub struct Receivers {
    pub creator: starknet::ContractAddress,
    pub creator_community: bool,
    /// The wallet paid the tax (the creator unless set apart).
    pub tax_receiver: starknet::ContractAddress,
    pub tax_community: bool,
}

#[starknet::interface]
pub trait IStarkPadLockerV5<TState> {
    // ── unchanged from v4 ──────────────────────────────────────────────────────────────────
    fn register(
        ref self: TState, id: u64, pool_key: PoolKey, bounds: Bounds, token: starknet::ContractAddress,
        holders_bps: u16, tax_bps: u16, burn_bps: u16,
    );
    /// Collects the position's fees and pays every share: (quote collected, token collected).
    fn collect(ref self: TState, id: u64) -> (u128, u128);
    fn position(self: @TState, id: u64) -> Position;
    fn position_of_token(self: @TState, token: starknet::ContractAddress) -> u64;
    fn is_registered(self: @TState, id: u64) -> bool;
    /// (recipient, bps of every collection)
    fn platform(self: @TState) -> (starknet::ContractAddress, u16);
    fn owner(self: @TState) -> starknet::ContractAddress;
    fn set_platform(ref self: TState, recipient: starknet::ContractAddress, bps: u16);
    /// The creator hands their own share on (refused while that share is in community mode).
    fn set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);

    // ── v5 ─────────────────────────────────────────────────────────────────────────────────
    /// The wallet the tax is paid to: the one set apart, else the creator.
    fn tax_receiver(self: @TState, id: u64) -> starknet::ContractAddress;
    /// Current receivers and modes of both shares.
    fn receivers(self: @TState, id: u64) -> Receivers;
    fn pending_owner(self: @TState) -> starknet::ContractAddress;
    /// Step 1 of 2: proposes a new owner (zero cancels a proposal).
    fn transfer_ownership(ref self: TState, new_owner: starknet::ContractAddress);
    /// Step 2 of 2: the proposed owner accepts.
    fn accept_ownership(ref self: TState);
    /// Owner: the creator share (and the lock's creator rights) to `new_creator`, wallet mode.
    fn admin_set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);
    /// Owner: the tax to `receiver`, wallet mode (zero = follow the creator again).
    fn admin_set_tax_receiver(ref self: TState, id: u64, receiver: starknet::ContractAddress);
    /// Owner: each share to the token's holders (true) or back to its wallet (false).
    fn admin_set_community(ref self: TState, id: u64, creator_share: bool, tax_share: bool);
}

#[starknet::contract]
pub mod StarkPadLockerV5 {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_interfaces::token::erc721::{IERC721Dispatcher, IERC721DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::{ContractAddress, get_caller_address, get_contract_address};
    use super::super::ekubo::{Bounds, IPositionsDispatcher, IPositionsDispatcherTrait, PoolKey};
    use super::super::token::{IStarkPadTokenDispatcher, IStarkPadTokenDispatcherTrait};
    use super::{Position, Receivers};

    pub const MAX_PLATFORM_BPS: u16 = 3000;
    /// The EVM launcher's caps: a utility token's tax (6%), the burned share of it (50%).
    pub const UTILITY_TAX_CAP: u16 = 600;
    pub const MAX_BURN_BPS: u16 = 5000;
    /// The pool fee must leave at least this base on top of the tax (0.3%, Ekubo's cheap tier).
    pub const MIN_BASE_FEE_BPS: u256 = 30;
    const Q128: u256 = 0x100000000000000000000000000000000;
    const DEAD: felt252 = 0xdead;
    /// ReceiverChanged.share
    pub const SHARE_CREATOR: felt252 = 'creator';
    pub const SHARE_TAX: felt252 = 'tax';

    #[storage]
    struct Storage {
        owner: ContractAddress,
        pending_owner: ContractAddress,
        platform_recipient: ContractAddress,
        platform_bps: u16,
        positions_contract: ContractAddress,
        positions_nft: ContractAddress,
        registered: Map<u64, bool>,
        position: Map<u64, Position>,
        by_token: Map<ContractAddress, u64>,
        /// Set apart from the creator by the owner (zero: follows the creator).
        tax_to: Map<u64, ContractAddress>,
        creator_community: Map<u64, bool>,
        tax_community: Map<u64, bool>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Registered: Registered,
        Collected: Collected,
        PlatformSet: PlatformSet,
        OwnershipTransferred: OwnershipTransferred,
        OwnershipProposed: OwnershipProposed,
        CreatorSet: CreatorSet,
        ReceiverChanged: ReceiverChanged,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Registered {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub creator: ContractAddress,
        pub quote: ContractAddress,
        pub holders_bps: u16,
        pub tax_bps: u16,
        pub burn_bps: u16,
    }

    /// v4's fields with v4's meaning (the computed split), then where the creator and tax shares
    /// went: the wallet paid, or zero when that share went to the holders (community mode).
    #[derive(Drop, starknet::Event)]
    pub struct Collected {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub quote_amount: u128,
        pub token_amount: u128,
        pub to_platform_quote: u256,
        pub to_holders_quote: u256,
        pub to_creator_quote: u256,
        pub to_platform_token: u256,
        pub burned_token: u256,
        pub to_creator_token: u256,
        pub tax_quote: u256,
        pub tax_token: u256,
        pub tax_burned: u256,
        pub creator_paid_to: ContractAddress,
        pub tax_paid_to: ContractAddress,
        /// Quote deposited into the token's holder rewards in total (holders' share + community).
        pub rewards_deposited: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformSet {
        pub recipient: ContractAddress,
        pub bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OwnershipTransferred {
        pub previous: ContractAddress,
        pub new_owner: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct OwnershipProposed {
        pub owner: ContractAddress,
        pub proposed: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CreatorSet {
        #[key]
        pub id: u64,
        pub creator: ContractAddress,
    }

    /// One share's receiver or mode changed (share: 'creator' | 'tax'; by: who changed it).
    #[derive(Drop, starknet::Event)]
    pub struct ReceiverChanged {
        #[key]
        pub id: u64,
        #[key]
        pub share: felt252,
        pub old_receiver: ContractAddress,
        pub old_community: bool,
        pub new_receiver: ContractAddress,
        pub new_community: bool,
        pub by: ContractAddress,
    }

    pub mod Errors {
        pub const NOT_OWNER: felt252 = 'Locker: not the owner';
        pub const NOT_PENDING: felt252 = 'Locker: not the pending owner';
        pub const NOT_CREATOR: felt252 = 'Locker: not the creator';
        pub const COMMUNITY: felt252 = 'Locker: share is community';
        pub const NOT_HELD: felt252 = 'Locker: position not held';
        pub const REGISTERED: felt252 = 'Locker: already registered';
        pub const UNKNOWN: felt252 = 'Locker: unknown position';
        pub const NO_LIQUIDITY: felt252 = 'Locker: no liquidity';
        pub const NOT_IN_POOL: felt252 = 'Locker: token not in pool';
        pub const BAD_TOKEN: felt252 = 'Locker: token not for locker';
        pub const BAD_BPS: felt252 = 'Locker: bps out of range';
        pub const ZERO: felt252 = 'Locker: zero address';
        pub const TRANSFER: felt252 = 'Locker: transfer failed';
        pub const TOKEN_TAKEN: felt252 = 'Locker: token has a position';
        pub const TOO_LITTLE: felt252 = 'Locker: under 80% of supply';
        pub const BAD_TAX: felt252 = 'Locker: tax over cap or fee';
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        platform_recipient: ContractAddress,
        platform_bps: u16,
        positions_contract: ContractAddress,
        positions_nft: ContractAddress,
    ) {
        assert(!owner.is_zero() && !platform_recipient.is_zero(), Errors::ZERO);
        assert(!positions_contract.is_zero() && !positions_nft.is_zero(), Errors::ZERO);
        assert(platform_bps <= MAX_PLATFORM_BPS, Errors::BAD_BPS);
        self.owner.write(owner);
        self.platform_recipient.write(platform_recipient);
        self.platform_bps.write(platform_bps);
        self.positions_contract.write(positions_contract);
        self.positions_nft.write(positions_nft);
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        fn _send(token: ContractAddress, to: ContractAddress, amount: u256) {
            if amount > 0 {
                assert(IERC20Dispatcher { contract_address: token }.transfer(to, amount), Errors::TRANSFER);
            }
        }
        fn _only_owner(self: @ContractState) {
            assert(get_caller_address() == self.owner.read(), Errors::NOT_OWNER);
        }
        fn _known(self: @ContractState, id: u64) -> Position {
            assert(self.registered.read(id), Errors::UNKNOWN);
            self.position.read(id)
        }
        fn _tax_wallet(self: @ContractState, id: u64, creator: ContractAddress) -> ContractAddress {
            let set = self.tax_to.read(id);
            if set.is_zero() {
                creator
            } else {
                set
            }
        }
        fn _receivers(self: @ContractState, id: u64) -> Receivers {
            let p = self._known(id);
            Receivers {
                creator: p.creator,
                creator_community: self.creator_community.read(id),
                tax_receiver: self._tax_wallet(id, p.creator),
                tax_community: self.tax_community.read(id),
            }
        }
        /// Emits ReceiverChanged for each share whose receiver or mode differs.
        fn _emit_changes(ref self: ContractState, id: u64, before: Receivers, after: Receivers) {
            let by = get_caller_address();
            if before.creator != after.creator || before.creator_community != after.creator_community {
                self
                    .emit(
                        ReceiverChanged {
                            id,
                            share: SHARE_CREATOR,
                            old_receiver: before.creator,
                            old_community: before.creator_community,
                            new_receiver: after.creator,
                            new_community: after.creator_community,
                            by,
                        },
                    );
            }
            if before.tax_receiver != after.tax_receiver || before.tax_community != after.tax_community {
                self
                    .emit(
                        ReceiverChanged {
                            id,
                            share: SHARE_TAX,
                            old_receiver: before.tax_receiver,
                            old_community: before.tax_community,
                            new_receiver: after.tax_receiver,
                            new_community: after.tax_community,
                            by,
                        },
                    );
            }
        }
        fn _write_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            let mut p = self.position.read(id);
            p.creator = new_creator;
            self.position.write(id, p);
            self.emit(CreatorSet { id, creator: new_creator });
        }
    }

    #[abi(embed_v0)]
    impl StarkPadLockerV5Impl of super::IStarkPadLockerV5<ContractState> {
        fn register(
            ref self: ContractState,
            id: u64,
            pool_key: PoolKey,
            bounds: Bounds,
            token: ContractAddress,
            holders_bps: u16,
            tax_bps: u16,
            burn_bps: u16,
        ) {
            assert(holders_bps <= 10000, Errors::BAD_BPS);
            assert(tax_bps <= UTILITY_TAX_CAP && burn_bps <= MAX_BURN_BPS, Errors::BAD_TAX);
            // The pool's fee carries the tax: it must be at least tax + a base fee.
            let fee_bps: u256 = pool_key.fee.into() * 10000 / Q128;
            assert(fee_bps + 1 >= tax_bps.into() + MIN_BASE_FEE_BPS, Errors::BAD_TAX);
            assert(!self.registered.read(id), Errors::REGISTERED);
            assert(self.by_token.read(token) == 0, Errors::TOKEN_TAKEN);
            let nft = IERC721Dispatcher { contract_address: self.positions_nft.read() };
            assert(nft.owner_of(id.into()) == get_contract_address(), Errors::NOT_HELD);
            // The key and bounds must be the position's own: it must hold liquidity under them.
            let info = IPositionsDispatcher { contract_address: self.positions_contract.read() }
                .get_token_info(id, pool_key, bounds);
            assert(info.liquidity > 0, Errors::NO_LIQUIDITY);
            let (quote, token_amount) = if pool_key.token0 == token {
                (pool_key.token1, info.amount0)
            } else {
                assert(pool_key.token1 == token, Errors::NOT_IN_POOL);
                (pool_key.token0, info.amount1)
            };
            // The launch's real liquidity: at least ~80% of the supply (StarkPad's own wallet
            // excepted, as in v4).
            let creator = get_caller_address();
            if creator != self.platform_recipient.read() {
                let supply = IERC20Dispatcher { contract_address: token }.total_supply();
                let held: u256 = token_amount.into();
                assert(held * 1000 >= supply * 799, Errors::TOO_LITTLE);
            }
            // Only a StarkPad token made for this locker, rewarding holders in this pool's quote.
            let t = IStarkPadTokenDispatcher { contract_address: token };
            assert(t.locker() == get_contract_address(), Errors::BAD_TOKEN);
            assert(t.reward_token() == quote, Errors::BAD_TOKEN);
            self.registered.write(id, true);
            self.by_token.write(token, id);
            self.position.write(id, Position { token, quote, pool_key, bounds, creator, holders_bps, tax_bps, burn_bps });
            self.emit(Registered { id, token, creator, quote, holders_bps, tax_bps, burn_bps });
        }

        fn collect(ref self: ContractState, id: u64) -> (u128, u128) {
            assert(self.registered.read(id), Errors::UNKNOWN);
            let p = self.position.read(id);
            let (f0, f1) = IPositionsDispatcher { contract_address: self.positions_contract.read() }
                .collect_fees(id, p.pool_key, p.bounds);
            let (quote_amt, token_amt) = if p.pool_key.token0 == p.token {
                (f1, f0)
            } else {
                (f0, f1)
            };
            let bps: u256 = self.platform_bps.read().into();
            let hbps: u256 = p.holders_bps.into();
            let platform = self.platform_recipient.read();
            let dead: ContractAddress = DEAD.try_into().unwrap();
            let creator_comm = self.creator_community.read(id);
            let tax_comm = self.tax_community.read(id);
            let tax_wallet = self._tax_wallet(id, p.creator);

            // The split: exactly v4's.
            let tax_q128: u256 = p.tax_bps.into() * Q128 / 10000;
            let fee_q128: u256 = p.pool_key.fee.into();
            let qt: u256 = if p.tax_bps == 0 { 0 } else { quote_amt.into() * tax_q128 / fee_q128 };
            let tt: u256 = if p.tax_bps == 0 { 0 } else { token_amt.into() * tax_q128 / fee_q128 };
            let tt_burn = tt * p.burn_bps.into() / 10000;
            let q: u256 = quote_amt.into() - qt;
            let q_platform = q * bps / 10000;
            let q_holders = (q - q_platform) * hbps / 10000;
            let q_creator = q - q_platform - q_holders;
            let t: u256 = token_amt.into() - tt;
            let t_platform = t * bps / 10000;
            let t_burn = (t - t_platform) * hbps / 10000;
            let t_creator = t - t_platform - t_burn;

            // Where the creator's and the tax's shares go: their wallets, or (community) the
            // quote part to the holders' rewards and the token part burned.
            let mut to_rewards = q_holders;
            let mut burn = tt_burn + t_burn;
            if tax_comm {
                to_rewards += qt;
                burn += tt - tt_burn;
            } else {
                InternalImpl::_send(p.quote, tax_wallet, qt);
                InternalImpl::_send(p.token, tax_wallet, tt - tt_burn);
            }
            if creator_comm {
                to_rewards += q_creator;
                burn += t_creator;
            } else {
                InternalImpl::_send(p.quote, p.creator, q_creator);
                InternalImpl::_send(p.token, p.creator, t_creator);
            }
            InternalImpl::_send(p.quote, platform, q_platform);
            InternalImpl::_send(p.token, platform, t_platform);
            InternalImpl::_send(p.token, dead, burn);
            if to_rewards > 0 {
                let quote = IERC20Dispatcher { contract_address: p.quote };
                assert(quote.approve(p.token, to_rewards), Errors::TRANSFER);
                IStarkPadTokenDispatcher { contract_address: p.token }.deposit_rewards(to_rewards);
            }

            self
                .emit(
                    Collected {
                        id,
                        token: p.token,
                        quote_amount: quote_amt,
                        token_amount: token_amt,
                        to_platform_quote: q_platform,
                        to_holders_quote: q_holders,
                        to_creator_quote: q_creator,
                        to_platform_token: t_platform,
                        burned_token: t_burn,
                        to_creator_token: t_creator,
                        tax_quote: qt,
                        tax_token: tt,
                        tax_burned: tt_burn,
                        creator_paid_to: if creator_comm { Zero::zero() } else { p.creator },
                        tax_paid_to: if tax_comm { Zero::zero() } else { tax_wallet },
                        rewards_deposited: to_rewards,
                    },
                );
            (quote_amt, token_amt)
        }

        fn position(self: @ContractState, id: u64) -> Position {
            self._known(id)
        }
        fn position_of_token(self: @ContractState, token: ContractAddress) -> u64 {
            self.by_token.read(token)
        }
        fn is_registered(self: @ContractState, id: u64) -> bool {
            self.registered.read(id)
        }
        fn platform(self: @ContractState) -> (ContractAddress, u16) {
            (self.platform_recipient.read(), self.platform_bps.read())
        }
        fn owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }

        fn set_platform(ref self: ContractState, recipient: ContractAddress, bps: u16) {
            self._only_owner();
            assert(!recipient.is_zero(), Errors::ZERO);
            assert(bps <= MAX_PLATFORM_BPS, Errors::BAD_BPS);
            self.platform_recipient.write(recipient);
            self.platform_bps.write(bps);
            self.emit(PlatformSet { recipient, bps });
        }

        fn set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            let p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            // A share the platform gave to the holders is theirs: only the platform moves it back.
            assert(!self.creator_community.read(id), Errors::COMMUNITY);
            assert(!new_creator.is_zero(), Errors::ZERO);
            let before = self._receivers(id);
            self._write_creator(id, new_creator);
            let after = self._receivers(id);
            self._emit_changes(id, before, after);
        }

        fn tax_receiver(self: @ContractState, id: u64) -> ContractAddress {
            let p = self._known(id);
            self._tax_wallet(id, p.creator)
        }
        fn receivers(self: @ContractState, id: u64) -> Receivers {
            self._receivers(id)
        }
        fn pending_owner(self: @ContractState) -> ContractAddress {
            self.pending_owner.read()
        }

        fn transfer_ownership(ref self: ContractState, new_owner: ContractAddress) {
            self._only_owner();
            self.pending_owner.write(new_owner);
            self.emit(OwnershipProposed { owner: self.owner.read(), proposed: new_owner });
        }

        fn accept_ownership(ref self: ContractState) {
            let caller = get_caller_address();
            let pending = self.pending_owner.read();
            assert(!pending.is_zero() && caller == pending, Errors::NOT_PENDING);
            let previous = self.owner.read();
            self.owner.write(pending);
            self.pending_owner.write(Zero::zero());
            self.emit(OwnershipTransferred { previous, new_owner: pending });
        }

        fn admin_set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            self._only_owner();
            self._known(id);
            assert(!new_creator.is_zero(), Errors::ZERO);
            let before = self._receivers(id);
            self._write_creator(id, new_creator);
            self.creator_community.write(id, false);
            let after = self._receivers(id);
            self._emit_changes(id, before, after);
        }

        fn admin_set_tax_receiver(ref self: ContractState, id: u64, receiver: ContractAddress) {
            self._only_owner();
            self._known(id);
            let before = self._receivers(id);
            self.tax_to.write(id, receiver);
            self.tax_community.write(id, false);
            let after = self._receivers(id);
            self._emit_changes(id, before, after);
        }

        fn admin_set_community(ref self: ContractState, id: u64, creator_share: bool, tax_share: bool) {
            self._only_owner();
            self._known(id);
            let before = self._receivers(id);
            self.creator_community.write(id, creator_share);
            self.tax_community.write(id, tax_share);
            let after = self._receivers(id);
            self._emit_changes(id, before, after);
        }
    }
}
