//! StarkPadLocker: where every StarkPad launch's liquidity position lives, forever.
//!
//! A launch sends its Ekubo position NFT here and registers it in the same transaction. Nothing
//! can ever take the position (or its liquidity) out: there is no withdraw, transfer or upgrade
//! function. What the position earns, the pool's trading fee on every trade made anywhere, is
//! collected by `collect` (anyone may call it) and split at once:
//!
//!   quote-token fees (e.g. STRK):  platform_bps to StarkPad, then of the rest `holders_bps` to the
//!                                  token's holders (deposited as holder rewards) and the remainder
//!                                  to the creator;
//!   fees paid in the launched token: StarkPad and the creator in the same proportions, and the
//!                                  holders' share is burned (sent to 0xdead), which also benefits
//!                                  every holder.
//!
//! The owner may only change where StarkPad's share goes and lower or raise it within a hard cap
//! (MAX_PLATFORM_BPS). A creator may change where their own share goes.

use super::ekubo::{Bounds, PoolKey};

#[derive(Copy, Drop, Serde, starknet::Store)]
pub struct Position {
    pub token: starknet::ContractAddress,
    pub quote: starknet::ContractAddress,
    pub pool_key: PoolKey,
    pub bounds: Bounds,
    pub creator: starknet::ContractAddress,
    pub holders_bps: u16,
    /// The creator's tax, in bps of every trade, charged inside the pool fee (pool fee = base +
    /// tax): 0 for a plain meme. Capped like the EVM launcher (meme 2%, utility 6%).
    pub tax_bps: u16,
    /// Share of the tax's token-side part burned (0-50%, as on EVM).
    pub burn_bps: u16,
}

#[starknet::interface]
pub trait IStarkPadLocker<TState> {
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
    fn transfer_ownership(ref self: TState, new_owner: starknet::ContractAddress);
    fn set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);
}

#[starknet::contract]
pub mod StarkPadLocker {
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
    use super::Position;

    pub const MAX_PLATFORM_BPS: u16 = 3000;
    /// The EVM launcher's caps: a utility token's tax (6%), the burned share of it (50%).
    pub const UTILITY_TAX_CAP: u16 = 600;
    pub const MAX_BURN_BPS: u16 = 5000;
    /// The pool fee must leave at least this base on top of the tax (0.3%, Ekubo's cheap tier).
    pub const MIN_BASE_FEE_BPS: u256 = 30;
    const Q128: u256 = 0x100000000000000000000000000000000;
    const DEAD: felt252 = 0xdead;

    #[storage]
    struct Storage {
        owner: ContractAddress,
        platform_recipient: ContractAddress,
        platform_bps: u16,
        positions_contract: ContractAddress,
        positions_nft: ContractAddress,
        registered: Map<u64, bool>,
        position: Map<u64, Position>,
        by_token: Map<ContractAddress, u64>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        Registered: Registered,
        Collected: Collected,
        PlatformSet: PlatformSet,
        OwnershipTransferred: OwnershipTransferred,
        CreatorSet: CreatorSet,
    }

    #[derive(Drop, starknet::Event)]
    struct Registered {
        #[key]
        id: u64,
        #[key]
        token: ContractAddress,
        creator: ContractAddress,
        quote: ContractAddress,
        holders_bps: u16,
        tax_bps: u16,
        burn_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    struct Collected {
        #[key]
        id: u64,
        #[key]
        token: ContractAddress,
        quote_amount: u128,
        token_amount: u128,
        to_platform_quote: u256,
        to_holders_quote: u256,
        to_creator_quote: u256,
        to_platform_token: u256,
        burned_token: u256,
        to_creator_token: u256,
        tax_quote: u256,
        tax_token: u256,
        tax_burned: u256,
    }

    #[derive(Drop, starknet::Event)]
    struct PlatformSet {
        recipient: ContractAddress,
        bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    struct OwnershipTransferred {
        previous: ContractAddress,
        new_owner: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    struct CreatorSet {
        #[key]
        id: u64,
        creator: ContractAddress,
    }

    pub mod Errors {
        pub const NOT_OWNER: felt252 = 'Locker: not the owner';
        pub const NOT_CREATOR: felt252 = 'Locker: not the creator';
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
    }

    #[abi(embed_v0)]
    impl StarkPadLockerImpl of super::IStarkPadLocker<ContractState> {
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
            // The launch's real liquidity, not a token's worth: the position must hold at least
            // ~80% of the supply (a launch pools 80-99%, before any trade), so nobody can lock
            // dust here and keep the actual pool in a position they can withdraw.
            // (StarkPad's own wallet may keep more aside, e.g. a treasury in a multisig: the
            // platform's launches are its own and shown as such.)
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
            // The creator's tax is its share of the pool fee (tax / fee): to the creator, its
            // token side partly burned. What is left is the base fee, split as always.
            let tax_q128: u256 = p.tax_bps.into() * Q128 / 10000;
            let fee_q128: u256 = p.pool_key.fee.into();
            let qt: u256 = if p.tax_bps == 0 { 0 } else { quote_amt.into() * tax_q128 / fee_q128 };
            let tt: u256 = if p.tax_bps == 0 { 0 } else { token_amt.into() * tax_q128 / fee_q128 };
            let tt_burn = tt * p.burn_bps.into() / 10000;
            InternalImpl::_send(p.quote, p.creator, qt);
            InternalImpl::_send(p.token, DEAD.try_into().unwrap(), tt_burn);
            InternalImpl::_send(p.token, p.creator, tt - tt_burn);

            // Quote side: StarkPad, holders (as rewards), creator.
            let q: u256 = quote_amt.into() - qt;
            let q_platform = q * bps / 10000;
            let q_holders = (q - q_platform) * hbps / 10000;
            let q_creator = q - q_platform - q_holders;
            InternalImpl::_send(p.quote, platform, q_platform);
            InternalImpl::_send(p.quote, p.creator, q_creator);
            if q_holders > 0 {
                let quote = IERC20Dispatcher { contract_address: p.quote };
                assert(quote.approve(p.token, q_holders), Errors::TRANSFER);
                IStarkPadTokenDispatcher { contract_address: p.token }.deposit_rewards(q_holders);
            }

            // Token side: StarkPad, burned (the holders' share), creator.
            let t: u256 = token_amt.into() - tt;
            let t_platform = t * bps / 10000;
            let t_burn = (t - t_platform) * hbps / 10000;
            let t_creator = t - t_platform - t_burn;
            InternalImpl::_send(p.token, platform, t_platform);
            InternalImpl::_send(p.token, DEAD.try_into().unwrap(), t_burn);
            InternalImpl::_send(p.token, p.creator, t_creator);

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
                    },
                );
            (quote_amt, token_amt)
        }

        fn position(self: @ContractState, id: u64) -> Position {
            assert(self.registered.read(id), Errors::UNKNOWN);
            self.position.read(id)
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
            assert(get_caller_address() == self.owner.read(), Errors::NOT_OWNER);
            assert(!recipient.is_zero(), Errors::ZERO);
            assert(bps <= MAX_PLATFORM_BPS, Errors::BAD_BPS);
            self.platform_recipient.write(recipient);
            self.platform_bps.write(bps);
            self.emit(PlatformSet { recipient, bps });
        }

        fn transfer_ownership(ref self: ContractState, new_owner: ContractAddress) {
            let previous = self.owner.read();
            assert(get_caller_address() == previous, Errors::NOT_OWNER);
            assert(!new_owner.is_zero(), Errors::ZERO);
            self.owner.write(new_owner);
            self.emit(OwnershipTransferred { previous, new_owner });
        }

        fn set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            assert(self.registered.read(id), Errors::UNKNOWN);
            let mut p = self.position.read(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            assert(!new_creator.is_zero(), Errors::ZERO);
            p.creator = new_creator;
            self.position.write(id, p);
            self.emit(CreatorSet { id, creator: new_creator });
        }
    }
}
