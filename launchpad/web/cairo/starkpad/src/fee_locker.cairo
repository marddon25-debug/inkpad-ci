//! StarkPadFeeLocker: the on-chain platform fee for NEW STARKPad launches, on every trade, on any
//! frontend, router or aggregator.
//!
//! ONE contract is three things for each launch pool it opens:
//!
//!   * the pool's Ekubo EXTENSION. Its only call points are `before_initialize_pool` and
//!     `before_update_position`, and Ekubo skips an extension's call points when the caller IS the
//!     extension. So this contract can open its pools and deposit into them, and everybody else is
//!     refused: nobody can pre-open (pre-price) a launch pool, nobody can add liquidity to one (a
//!     second position would share the pool fee, and with it the platform fee and the tax), and
//!     nobody can ever remove liquidity, this contract included (it has no code that does).
//!     Swaps are never touched: no swap call points, so AVNU, the Ekubo router and any other
//!     route trade the pool exactly like a plain Ekubo pool, at plain Ekubo gas.
//!   * the pool's only LIQUIDITY PROVIDER. `launch` deposits the launch supply straight into Ekubo
//!     Core as a position owned by this contract (no Positions NFT: nothing that could ever be
//!     transferred, and none of the 20% that Ekubo's Positions contract keeps of every fee
//!     collection). The liquidity is locked forever.
//!   * the FEE SPLITTER. The pool fee is set when the pool opens and is part of the pool key, so it
//!     can never change: fee = base (creator / holders) + creator tax + platform fee. Every swap on
//!     any route pays it; the launch position is the pool's only liquidity, so it earns all of it,
//!     and `collect` (anyone) pays out:
//!       platform  = fees * platform_fee / pool fee   -> exactly platform_fee of the volume
//!       tax       = fees * tax / pool fee            -> the creator's tax receiver
//!       the rest  = the base fee                     -> holders' rewards / the creator
//!     Fees are paid in the token that came in: quote on buys, the launched token on sells.
//!
//! THE PLATFORM FEE is a per-launch parameter (0 to 6%, inside the platform's allowed range),
//! fixed when the pool opens. The owner may LOWER a launch's platform fee (the freed part of the
//! fixed pool fee then goes to the creator side), NEVER raise it: there is no code path that
//! increases it, and the hard cap of 6% is a constant. The allowed range applies to future
//! launches only.
//!
//! Owner powers on top (as locker v5, never the liquidity): reassign who earns the creator share
//! and the tax, or send either to the token's holders (community mode); change the platform
//! recipient; lower a launch's platform fee. Ownership moves in two steps.

use super::ekubo::{Bounds, PoolKey, PoolPrice, i129};
use super::locker::Position;
use super::tax_pool::{CallPoints, Delta, UpdatePositionParameters};

pub const MAX_PLATFORM_FEE_BPS: u16 = 600;

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct PositionKey {
    pub salt: felt252,
    pub owner: starknet::ContractAddress,
    pub bounds: Bounds,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct FeesPerLiquidity {
    pub value0: felt252,
    pub value1: felt252,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct CorePosition {
    pub liquidity: u128,
    pub fees_per_liquidity_inside_last: FeesPerLiquidity,
}

#[derive(Copy, Drop, Serde, PartialEq)]
pub struct GetPositionWithFeesResult {
    pub position: CorePosition,
    pub fees0: u128,
    pub fees1: u128,
    pub fees_per_liquidity_inside_current: FeesPerLiquidity,
}

/// The slice of Ekubo Core this contract uses (laid out as Core's mainnet ABI).
#[starknet::interface]
pub trait IEkuboCoreFull<TState> {
    fn get_pool_price(self: @TState, pool_key: PoolKey) -> PoolPrice;
    fn get_pool_liquidity(self: @TState, pool_key: PoolKey) -> u128;
    fn get_position_with_fees(self: @TState, pool_key: PoolKey, position_key: PositionKey) -> GetPositionWithFeesResult;
    fn initialize_pool(ref self: TState, pool_key: PoolKey, initial_tick: i129) -> u256;
    fn lock(ref self: TState, data: Span<felt252>) -> Span<felt252>;
    fn update_position(ref self: TState, pool_key: PoolKey, params: UpdatePositionParameters) -> Delta;
    fn collect_fees(ref self: TState, pool_key: PoolKey, salt: felt252, bounds: Bounds) -> Delta;
    fn pay(ref self: TState, token_address: starknet::ContractAddress);
    fn withdraw(ref self: TState, token_address: starknet::ContractAddress, recipient: starknet::ContractAddress, amount: u128);
    fn set_call_points(ref self: TState, call_points: CallPoints);
}

#[starknet::interface]
pub trait ICoreLocker<TState> {
    fn locked(ref self: TState, id: u32, data: Span<felt252>) -> Span<felt252>;
}

/// What a launch asks for. `fee` is the whole pool fee (0.128 fixed point, as Ekubo): it must
/// carry the platform fee + the tax + at least MIN_BASE_FEE_BPS. The range is single-sided at the
/// opening price: [initial_tick, top] when the token is token0, [bottom, initial_tick] otherwise.
#[derive(Copy, Drop, Serde, PartialEq)]
pub struct LaunchParams {
    pub token: starknet::ContractAddress,
    pub quote: starknet::ContractAddress,
    pub fee: u128,
    pub tick_spacing: u128,
    pub initial_tick: i129,
    pub holders_bps: u16,
    pub tax_bps: u16,
    pub burn_bps: u16,
    pub platform_fee_bps: u16,
}

/// A launch's fee terms: the pool fee (fixed forever), the platform fee now and at launch.
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct FeeTerms {
    pub pool_fee: u128,
    pub platform_fee_bps: u16,
    pub launch_platform_fee_bps: u16,
    pub tax_bps: u16,
    pub burn_bps: u16,
    pub holders_bps: u16,
}

/// Who earns a launch's creator share and tax now (as locker v5).
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Receivers {
    pub creator: starknet::ContractAddress,
    pub creator_community: bool,
    pub tax_receiver: starknet::ContractAddress,
    pub tax_community: bool,
}

#[starknet::interface]
pub trait IStarkPadFeeLocker<TState> {
    /// The creator's launch: opens the pool (this contract as its extension) at `initial_tick`,
    /// deposits this contract's whole balance of the new token as the pool's only, locked
    /// position. Returns (id, liquidity).
    fn launch(ref self: TState, params: LaunchParams) -> (u64, u128);
    /// Collects the position's fees and pays every share: (quote collected, token collected).
    fn collect(ref self: TState, id: u64) -> (u128, u128);
    fn position(self: @TState, id: u64) -> Position;
    fn position_of_token(self: @TState, token: starknet::ContractAddress) -> u64;
    fn is_registered(self: @TState, id: u64) -> bool;
    fn terms(self: @TState, id: u64) -> FeeTerms;
    /// The position's liquidity and uncollected fees (fees0, fees1) in Ekubo Core now.
    fn position_state(self: @TState, id: u64) -> (u128, u128, u128);
    /// (platform recipient, min platform fee bps, max platform fee bps) for new launches.
    fn platform(self: @TState) -> (starknet::ContractAddress, u16, u16);
    /// (Ekubo core, StarkPadToken class hash)
    fn config(self: @TState) -> (starknet::ContractAddress, starknet::ClassHash);
    fn launch_count(self: @TState) -> u64;
    fn owner(self: @TState) -> starknet::ContractAddress;
    fn pending_owner(self: @TState) -> starknet::ContractAddress;
    fn tax_receiver(self: @TState, id: u64) -> starknet::ContractAddress;
    fn receivers(self: @TState, id: u64) -> Receivers;

    /// The creator hands their own share on (refused while that share is in community mode).
    fn set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);
    /// Owner: where platform fees go (every launch). Never the rate.
    fn set_platform_recipient(ref self: TState, recipient: starknet::ContractAddress);
    /// Owner: the platform fee range NEW launches may choose from (max <= 6%).
    fn set_fee_range(ref self: TState, min_bps: u16, max_bps: u16);
    /// Owner: lowers one launch's platform fee (fees accrued so far are paid at the old rate
    /// first). Refused unless strictly lower.
    fn lower_platform_fee(ref self: TState, id: u64, new_bps: u16);
    fn transfer_ownership(ref self: TState, new_owner: starknet::ContractAddress);
    fn accept_ownership(ref self: TState);
    fn admin_set_creator(ref self: TState, id: u64, new_creator: starknet::ContractAddress);
    fn admin_set_tax_receiver(ref self: TState, id: u64, receiver: starknet::ContractAddress);
    fn admin_set_community(ref self: TState, id: u64, creator_share: bool, tax_share: bool);
}

use core::integer::u512;
use core::num::traits::WideMul;

/// floor(a * b / 2^128), refusing anything that does not fit 256 bits.
pub fn mul_shr128(a: u256, b: u256) -> u256 {
    let w: u512 = WideMul::wide_mul(a, b);
    assert(w.limb3 == 0, 'FeeLocker: overflow');
    u256 { low: w.limb1, high: w.limb2 }
}

/// The liquidity a single-sided deposit of `amount` buys at the current price `sqrt_ratio` (X128),
/// rounded so the deposit never needs more than `amount`:
///   token0 above the price: amount0 = L * 2^128 * (su - sp) / (sp * su) < L * 2^128 / sp
///   token1 below the price: amount1 = L * (sp - sl) / 2^128          < L * sp / 2^128
pub fn single_sided_liquidity(amount: u256, sqrt_ratio: u256, is_token0: bool) -> u128 {
    let l: u256 = if is_token0 {
        mul_shr128(amount, sqrt_ratio)
    } else {
        assert(amount.high == 0, 'FeeLocker: amount too large');
        u256 { low: 0, high: amount.low } / sqrt_ratio
    };
    assert(l.high == 0, 'FeeLocker: liquidity too large');
    l.low
}

#[starknet::contract]
pub mod StarkPadFeeLocker {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess,
    };
    use starknet::syscalls::get_class_hash_at_syscall;
    use starknet::{ClassHash, ContractAddress, SyscallResultTrait, get_caller_address, get_contract_address};
    use super::super::ekubo::{Bounds, PoolKey, i129};
    use super::super::tax_pool::{CallPoints, Delta, IExtension, SwapParameters, UpdatePositionParameters};
    use super::super::token::{IStarkPadTokenDispatcher, IStarkPadTokenDispatcherTrait};
    use super::{
        FeeTerms, IEkuboCoreFullDispatcher, IEkuboCoreFullDispatcherTrait, LaunchParams, MAX_PLATFORM_FEE_BPS, Position,
        PositionKey, Receivers, single_sided_liquidity,
    };

    /// A utility token's tax cap (6%), the burned share of it (50%): as locker v4/v5.
    pub const UTILITY_TAX_CAP: u16 = 600;
    pub const MAX_BURN_BPS: u16 = 5000;
    /// The pool fee must leave at least this base on top of the platform fee and the tax.
    pub const MIN_BASE_FEE_BPS: u256 = 30;
    pub const MAX_TICK_SPACING: u128 = 354892;
    pub const MAX_TICK: u128 = 88722883;
    const Q128: u256 = 0x100000000000000000000000000000000;
    const DEAD: felt252 = 0xdead;
    const ACT_DEPOSIT: felt252 = 1;
    const ACT_COLLECT: felt252 = 2;
    pub const SHARE_CREATOR: felt252 = 'creator';
    pub const SHARE_TAX: felt252 = 'tax';

    #[storage]
    struct Storage {
        owner: ContractAddress,
        pending_owner: ContractAddress,
        platform_recipient: ContractAddress,
        fee_min_bps: u16,
        fee_max_bps: u16,
        core: ContractAddress,
        token_class: ClassHash,
        count: u64,
        registered: Map<u64, bool>,
        position: Map<u64, Position>,
        by_token: Map<ContractAddress, u64>,
        platform_fee: Map<u64, u16>,
        launch_platform_fee: Map<u64, u16>,
        tax_to: Map<u64, ContractAddress>,
        creator_community: Map<u64, bool>,
        tax_community: Map<u64, bool>,
        /// Set only while `launch` / `collect` hold Ekubo's lock.
        in_lock: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Launched: Launched,
        Collected: Collected,
        PlatformFeeLowered: PlatformFeeLowered,
        FeeRangeSet: FeeRangeSet,
        PlatformRecipientSet: PlatformRecipientSet,
        OwnershipTransferred: OwnershipTransferred,
        OwnershipProposed: OwnershipProposed,
        CreatorSet: CreatorSet,
        ReceiverChanged: ReceiverChanged,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Launched {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub creator: ContractAddress,
        pub quote: ContractAddress,
        pub pool_fee: u128,
        pub tick_spacing: u128,
        pub bounds: Bounds,
        pub holders_bps: u16,
        pub tax_bps: u16,
        pub burn_bps: u16,
        pub platform_fee_bps: u16,
        pub liquidity: u128,
        pub token_deposited: u256,
        pub dust_burned: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Collected {
        #[key]
        pub id: u64,
        #[key]
        pub token: ContractAddress,
        pub quote_amount: u128,
        pub token_amount: u128,
        pub platform_fee_bps: u16,
        pub to_platform_quote: u256,
        pub to_platform_token: u256,
        pub to_holders_quote: u256,
        pub to_creator_quote: u256,
        pub burned_token: u256,
        pub to_creator_token: u256,
        pub tax_quote: u256,
        pub tax_token: u256,
        pub tax_burned: u256,
        pub creator_paid_to: ContractAddress,
        pub tax_paid_to: ContractAddress,
        pub rewards_deposited: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformFeeLowered {
        #[key]
        pub id: u64,
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeeRangeSet {
        pub min_bps: u16,
        pub max_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformRecipientSet {
        pub recipient: ContractAddress,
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
        pub const NOT_OWNER: felt252 = 'FeeLocker: not the owner';
        pub const NOT_PENDING: felt252 = 'FeeLocker: not pending owner';
        pub const NOT_CREATOR: felt252 = 'FeeLocker: not the creator';
        pub const COMMUNITY: felt252 = 'FeeLocker: share is community';
        pub const UNKNOWN: felt252 = 'FeeLocker: unknown launch';
        pub const NO_LIQUIDITY: felt252 = 'FeeLocker: no liquidity';
        pub const BAD_TOKEN: felt252 = 'FeeLocker: not a STARKPad token';
        pub const BAD_BPS: felt252 = 'FeeLocker: bps out of range';
        pub const BAD_FEE: felt252 = 'FeeLocker: fee out of range';
        pub const BAD_POOL: felt252 = 'FeeLocker: bad pool params';
        pub const ZERO: felt252 = 'FeeLocker: zero address';
        pub const TRANSFER: felt252 = 'FeeLocker: transfer failed';
        pub const TOKEN_TAKEN: felt252 = 'FeeLocker: token launched';
        pub const TOO_LITTLE: felt252 = 'FeeLocker: under 80% of supply';
        pub const BAD_TAX: felt252 = 'FeeLocker: tax over cap or fee';
        pub const NOT_LOWER: felt252 = 'FeeLocker: fee can only go down';
        pub const NOT_CORE: felt252 = 'FeeLocker: only Ekubo core';
        pub const OPEN_REFUSED: felt252 = 'FeeLocker: pools open by launch';
        pub const LOCKED: felt252 = 'FeeLocker: liquidity is locked';
        pub const BAD_DELTA: felt252 = 'FeeLocker: unexpected delta';
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        platform_recipient: ContractAddress,
        fee_min_bps: u16,
        fee_max_bps: u16,
        core: ContractAddress,
        token_class: ClassHash,
    ) {
        assert(!owner.is_zero() && !platform_recipient.is_zero() && !core.is_zero(), Errors::ZERO);
        assert(!token_class.is_zero(), Errors::ZERO);
        assert(fee_min_bps <= fee_max_bps && fee_max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
        self.owner.write(owner);
        self.platform_recipient.write(platform_recipient);
        self.fee_min_bps.write(fee_min_bps);
        self.fee_max_bps.write(fee_max_bps);
        self.core.write(core);
        self.token_class.write(token_class);
        // The two checks only; swaps and fee collection never call this contract.
        IEkuboCoreFullDispatcher { contract_address: core }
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

    fn q128_of(bps: u16) -> u256 {
        bps.into() * Q128 / 10000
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
        fn _core(self: @ContractState) -> IEkuboCoreFullDispatcher {
            IEkuboCoreFullDispatcher { contract_address: self.core.read() }
        }
        fn _lock(ref self: ContractState, action: felt252, id: u64) -> Span<felt252> {
            self.in_lock.write(true);
            let r = self._core().lock(array![action, id.into()].span());
            self.in_lock.write(false);
            r
        }
        fn _is_launch_token(self: @ContractState, token: ContractAddress) -> bool {
            let class = get_class_hash_at_syscall(token).unwrap_syscall();
            class == self.token_class.read()
                && IStarkPadTokenDispatcher { contract_address: token }.locker() == get_contract_address()
        }

        /// Collects and pays every share of launch `id` at its current platform fee.
        fn _collect(ref self: ContractState, id: u64) -> (u128, u128) {
            let p = self._known(id);
            let mut out = self._lock(ACT_COLLECT, id);
            let f0: u128 = Serde::deserialize(ref out).unwrap();
            let f1: u128 = Serde::deserialize(ref out).unwrap();
            let (quote_amt, token_amt) = if p.pool_key.token0 == p.token {
                (f1, f0)
            } else {
                (f0, f1)
            };
            let plat_bps = self.platform_fee.read(id);
            let fee: u256 = p.pool_key.fee.into();
            let pq = q128_of(plat_bps);
            let xq = q128_of(p.tax_bps);
            let hbps: u256 = p.holders_bps.into();
            let qa: u256 = quote_amt.into();
            let ta: u256 = token_amt.into();
            // platform and tax: their exact shares of the pool fee; the base is the rest.
            let q_platform = qa * pq / fee;
            let t_platform = ta * pq / fee;
            let qt = qa * xq / fee;
            let tt = ta * xq / fee;
            let tt_burn = tt * p.burn_bps.into() / 10000;
            let qb = qa - q_platform - qt;
            let q_holders = qb * hbps / 10000;
            let q_creator = qb - q_holders;
            let tb = ta - t_platform - tt;
            let t_burn = tb * hbps / 10000;
            let t_creator = tb - t_burn;

            let platform = self.platform_recipient.read();
            let dead: ContractAddress = DEAD.try_into().unwrap();
            let creator_comm = self.creator_community.read(id);
            let tax_comm = self.tax_community.read(id);
            let tax_wallet = self._tax_wallet(id, p.creator);
            let mut to_rewards = q_holders;
            let mut burn = tt_burn + t_burn;
            if tax_comm {
                to_rewards += qt;
                burn += tt - tt_burn;
            } else {
                Self::_send(p.quote, tax_wallet, qt);
                Self::_send(p.token, tax_wallet, tt - tt_burn);
            }
            if creator_comm {
                to_rewards += q_creator;
                burn += t_creator;
            } else {
                Self::_send(p.quote, p.creator, q_creator);
                Self::_send(p.token, p.creator, t_creator);
            }
            Self::_send(p.quote, platform, q_platform);
            Self::_send(p.token, platform, t_platform);
            Self::_send(p.token, dead, burn);
            if to_rewards > 0 {
                assert(IERC20Dispatcher { contract_address: p.quote }.approve(p.token, to_rewards), Errors::TRANSFER);
                IStarkPadTokenDispatcher { contract_address: p.token }.deposit_rewards(to_rewards);
            }
            self
                .emit(
                    Collected {
                        id,
                        token: p.token,
                        quote_amount: quote_amt,
                        token_amount: token_amt,
                        platform_fee_bps: plat_bps,
                        to_platform_quote: q_platform,
                        to_platform_token: t_platform,
                        to_holders_quote: q_holders,
                        to_creator_quote: q_creator,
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
    }

    #[abi(embed_v0)]
    impl FeeLockerImpl of super::IStarkPadFeeLocker<ContractState> {
        fn launch(ref self: ContractState, params: LaunchParams) -> (u64, u128) {
            let LaunchParams {
                token, quote, fee, tick_spacing, initial_tick, holders_bps, tax_bps, burn_bps, platform_fee_bps,
            } = params;
            let this = get_contract_address();
            // Only a StarkPadToken made for this contract, rewarding holders in the pool's quote,
            // launched by its creator, once.
            assert(token != quote && !quote.is_zero(), Errors::BAD_POOL);
            assert(self._is_launch_token(token), Errors::BAD_TOKEN);
            let t = IStarkPadTokenDispatcher { contract_address: token };
            assert(t.reward_token() == quote, Errors::BAD_TOKEN);
            let creator = get_caller_address();
            assert(creator == t.creator(), Errors::NOT_CREATOR);
            assert(self.by_token.read(token) == 0, Errors::TOKEN_TAKEN);
            // Terms: the platform fee inside the allowed range (never above 6%), the tax within
            // its caps, and a pool fee that carries both plus a base.
            assert(platform_fee_bps >= self.fee_min_bps.read() && platform_fee_bps <= self.fee_max_bps.read(), Errors::BAD_FEE);
            assert(platform_fee_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            assert(holders_bps <= 10000, Errors::BAD_BPS);
            assert(tax_bps <= UTILITY_TAX_CAP && burn_bps <= MAX_BURN_BPS, Errors::BAD_TAX);
            let need = q128_of(platform_fee_bps) + q128_of(tax_bps) + MIN_BASE_FEE_BPS * Q128 / 10000;
            assert(fee.into() >= need && fee.into() < Q128, Errors::BAD_TAX);
            assert(tick_spacing > 0 && tick_spacing <= MAX_TICK_SPACING, Errors::BAD_POOL);
            // The single-sided range starts exactly at the opening price, on the tick grid.
            assert(initial_tick.mag % tick_spacing == 0, Errors::BAD_POOL);
            let top = MAX_TICK / tick_spacing * tick_spacing;
            assert(initial_tick.mag < top, Errors::BAD_POOL);
            let is_token0 = token < quote;
            let (token0, token1) = if is_token0 {
                (token, quote)
            } else {
                (quote, token)
            };
            let bounds = if is_token0 {
                Bounds { lower: initial_tick, upper: i129 { mag: top, sign: false } }
            } else {
                Bounds { lower: i129 { mag: top, sign: true }, upper: initial_tick }
            };
            let pool_key = PoolKey { token0, token1, fee, tick_spacing, extension: this };
            let id = self.count.read() + 1;
            self.count.write(id);
            self.registered.write(id, true);
            self.by_token.write(token, id);
            self.position.write(id, Position { token, quote, pool_key, bounds, creator, holders_bps, tax_bps, burn_bps });
            self.platform_fee.write(id, platform_fee_bps);
            self.launch_platform_fee.write(id, platform_fee_bps);

            // Open the pool (nobody else can: before_initialize_pool refuses everyone but this
            // contract, whose own calls Ekubo never routes to it) and deposit.
            let tk = IERC20Dispatcher { contract_address: token };
            let held = tk.balance_of(this);
            self._core().initialize_pool(pool_key, initial_tick);
            let mut out = self._lock(ACT_DEPOSIT, id);
            let liquidity: u128 = Serde::deserialize(ref out).unwrap();
            let paid: u256 = Serde::deserialize(ref out).unwrap();
            assert(liquidity > 0, Errors::NO_LIQUIDITY);
            // The launch's real liquidity: at least ~80% of the supply (STARKPad's own wallet
            // excepted, as in v4/v5).
            if creator != self.platform_recipient.read() {
                assert(paid * 1000 >= tk.total_supply() * 799, Errors::TOO_LITTLE);
            }
            // Rounding dust the deposit did not need (a few units): burned.
            let dust = held - paid;
            let dead: ContractAddress = DEAD.try_into().unwrap();
            InternalImpl::_send(token, dead, dust);
            self
                .emit(
                    Launched {
                        id,
                        token,
                        creator,
                        quote,
                        pool_fee: fee,
                        tick_spacing,
                        bounds,
                        holders_bps,
                        tax_bps,
                        burn_bps,
                        platform_fee_bps,
                        liquidity,
                        token_deposited: paid,
                        dust_burned: dust,
                    },
                );
            (id, liquidity)
        }

        fn collect(ref self: ContractState, id: u64) -> (u128, u128) {
            self._collect(id)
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
        fn terms(self: @ContractState, id: u64) -> FeeTerms {
            let p = self._known(id);
            FeeTerms {
                pool_fee: p.pool_key.fee,
                platform_fee_bps: self.platform_fee.read(id),
                launch_platform_fee_bps: self.launch_platform_fee.read(id),
                tax_bps: p.tax_bps,
                burn_bps: p.burn_bps,
                holders_bps: p.holders_bps,
            }
        }
        fn position_state(self: @ContractState, id: u64) -> (u128, u128, u128) {
            let p = self._known(id);
            let r = self
                ._core()
                .get_position_with_fees(p.pool_key, PositionKey { salt: id.into(), owner: get_contract_address(), bounds: p.bounds });
            (r.position.liquidity, r.fees0, r.fees1)
        }
        fn platform(self: @ContractState) -> (ContractAddress, u16, u16) {
            (self.platform_recipient.read(), self.fee_min_bps.read(), self.fee_max_bps.read())
        }
        fn config(self: @ContractState) -> (ContractAddress, ClassHash) {
            (self.core.read(), self.token_class.read())
        }
        fn launch_count(self: @ContractState) -> u64 {
            self.count.read()
        }
        fn owner(self: @ContractState) -> ContractAddress {
            self.owner.read()
        }
        fn pending_owner(self: @ContractState) -> ContractAddress {
            self.pending_owner.read()
        }
        fn tax_receiver(self: @ContractState, id: u64) -> ContractAddress {
            let p = self._known(id);
            self._tax_wallet(id, p.creator)
        }
        fn receivers(self: @ContractState, id: u64) -> Receivers {
            self._receivers(id)
        }

        fn set_creator(ref self: ContractState, id: u64, new_creator: ContractAddress) {
            let p = self._known(id);
            assert(get_caller_address() == p.creator, Errors::NOT_CREATOR);
            assert(!self.creator_community.read(id), Errors::COMMUNITY);
            assert(!new_creator.is_zero(), Errors::ZERO);
            let before = self._receivers(id);
            self._write_creator(id, new_creator);
            let after = self._receivers(id);
            self._emit_changes(id, before, after);
        }

        fn set_platform_recipient(ref self: ContractState, recipient: ContractAddress) {
            self._only_owner();
            assert(!recipient.is_zero(), Errors::ZERO);
            self.platform_recipient.write(recipient);
            self.emit(PlatformRecipientSet { recipient });
        }

        fn set_fee_range(ref self: ContractState, min_bps: u16, max_bps: u16) {
            self._only_owner();
            assert(min_bps <= max_bps && max_bps <= MAX_PLATFORM_FEE_BPS, Errors::BAD_FEE);
            self.fee_min_bps.write(min_bps);
            self.fee_max_bps.write(max_bps);
            self.emit(FeeRangeSet { min_bps, max_bps });
        }

        fn lower_platform_fee(ref self: ContractState, id: u64, new_bps: u16) {
            self._only_owner();
            self._known(id);
            let cur = self.platform_fee.read(id);
            assert(new_bps < cur, Errors::NOT_LOWER);
            // What accrued at the old rate is paid at the old rate.
            self._collect(id);
            self.platform_fee.write(id, new_bps);
            self.emit(PlatformFeeLowered { id, from_bps: cur, to_bps: new_bps });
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

    /// Ekubo Core calls back here while this contract holds the lock: deposit the launch supply,
    /// or collect a position's fees. Nothing else.
    #[abi(embed_v0)]
    impl CoreLockerImpl of super::ICoreLocker<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = self._core();
            assert(get_caller_address() == core.contract_address, Errors::NOT_CORE);
            assert(self.in_lock.read(), Errors::NOT_CORE);
            let action = *data.at(0);
            let lid: u64 = (*data.at(1)).try_into().unwrap();
            let p = self.position.read(lid);
            let this = get_contract_address();
            let mut out: Array<felt252> = array![];
            if action == ACT_DEPOSIT {
                let is_token0 = p.pool_key.token0 == p.token;
                let amount = IERC20Dispatcher { contract_address: p.token }.balance_of(this);
                let price = core.get_pool_price(p.pool_key).sqrt_ratio;
                let liquidity = single_sided_liquidity(amount, price, is_token0);
                assert(liquidity > 0, Errors::NO_LIQUIDITY);
                let d = core
                    .update_position(
                        p.pool_key,
                        UpdatePositionParameters {
                            salt: lid.into(), bounds: p.bounds, liquidity_delta: i129 { mag: liquidity, sign: false },
                        },
                    );
                // Single-sided: only the token is owed, never the quote.
                let (owed, other) = if is_token0 {
                    (d.amount0, d.amount1)
                } else {
                    (d.amount1, d.amount0)
                };
                assert(!owed.sign && other.mag == 0, Errors::BAD_DELTA);
                let paid: u256 = owed.mag.into();
                assert(paid <= amount, Errors::BAD_DELTA);
                if paid > 0 {
                    assert(IERC20Dispatcher { contract_address: p.token }.approve(core.contract_address, paid), Errors::TRANSFER);
                    core.pay(p.token);
                }
                liquidity.serialize(ref out);
                paid.serialize(ref out);
            } else {
                assert(action == ACT_COLLECT, Errors::BAD_DELTA);
                let d = core.collect_fees(p.pool_key, lid.into(), p.bounds);
                assert((d.amount0.mag == 0 || d.amount0.sign) && (d.amount1.mag == 0 || d.amount1.sign), Errors::BAD_DELTA);
                if d.amount0.mag > 0 {
                    core.withdraw(p.pool_key.token0, this, d.amount0.mag);
                }
                if d.amount1.mag > 0 {
                    core.withdraw(p.pool_key.token1, this, d.amount1.mag);
                }
                d.amount0.mag.serialize(ref out);
                d.amount1.mag.serialize(ref out);
            }
            out.span()
        }
    }

    /// The extension: refuses every pool opening and every liquidity change that is not this
    /// contract's own (Ekubo never calls an extension for the extension's own actions).
    #[abi(embed_v0)]
    impl ExtensionImpl of IExtension<ContractState> {
        fn before_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            core::panic_with_felt252(Errors::OPEN_REFUSED);
        }
        fn before_update_position(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters) {
            // Zero-liquidity updates (Positions refreshes an extension pool's price with one) move
            // nothing.
            if params.liquidity_delta.mag == 0 {
                return;
            }
            core::panic_with_felt252(Errors::LOCKED);
        }
        // Not registered with core: never called. No-ops, so a future Core that did call them
        // would not brick swaps or fee collection.
        fn after_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {}
        fn before_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters) {}
        fn after_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta) {}
        fn after_update_position(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta,
        ) {}
        fn before_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds) {}
        fn after_collect_fees(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta,
        ) {}
    }
}
