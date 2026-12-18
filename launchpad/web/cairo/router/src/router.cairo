//! StarkPad Router: one swap, split across any number of paths over Ekubo, Nostra, JediSwap v1,
//! 10KSwap and AVNU, settled with EXACT payment and ONE floor over the total.
//!
//! Safety model (no owner, no upgrade, no storage but two immutable addresses and a reentrancy
//! flag):
//!   - Funds are pulled ONLY from the caller, exactly `amount_in` (transferFrom(caller, …)). No
//!     argument can name a payer — the class of bug that drained Ekubo's EVM router in May 2026.
//!   - Every path's amount is explicit and they add up to `amount_in`; each later hop spends exactly
//!     what the hop before it produced. Ekubo hops must fill completely (no silent partial fills).
//!   - The result is measured, not trusted: the router snapshots its balance of every token the
//!     route touches, and at the end every balance must be at or above its snapshot (a route can
//!     never spend tokens that were not its own). The growth of `token_out` is the output: it must
//!     reach `min_amount_out` or the whole transaction reverts, then goes to `recipient`. Growth of
//!     any other token (unspent input, intermediate dust) is refunded to the caller.
//!   - Token calls use balanceOf/transferFrom, the entrypoints Ekubo Core and AVNU require too (a
//!     Cairo-0 token without snake_case names trades here as it does there).
//!   - Allowances never outlive the call: Core's `pay` pulls exactly the allowance granted for the
//!     net debt, AVNU pulls exactly the leg's amount.
//!
//! Ekubo hops run inside ONE Core lock with flash accounting: consecutive Ekubo hops net out (no
//! token moves between them), an Ekubo output feeding a pair is withdrawn straight into that pair,
//! and every token is settled once at the end. Consecutive pair hops chain the same way: a pair's
//! output is sent directly into the next pair.

use starknet::ContractAddress;

pub const VENUE_EKUBO: u8 = 0;
pub const VENUE_NOSTRA: u8 = 1;
pub const VENUE_JEDI_V1: u8 = 2;
pub const VENUE_TENK: u8 = 3;
pub const VENUE_AVNU: u8 = 4;

/// Hops per path; a longer path is never better on Starknet's liquidity and only costs gas.
pub const MAX_HOPS: u32 = 4;
/// Paths per swap.
pub const MAX_PATHS: u32 = 16;
/// A Uniswap-V2 pair's fee may be stated up to 10% (JediSwap v1 and 10KSwap charge 0.3% = 30).
pub const MAX_PAIR_FEE_BPS: u256 = 1000;

/// One hop. `params` by venue:
///   Ekubo:      [token0, token1, fee, tick_spacing, extension, sqrt_limit.low, sqrt_limit.high, skip_ahead]
///   Nostra:     []                 (the pair's own out_given_in prices it)
///   JediSwap/10K: [fee_bps]        (Uniswap V2 math on the pair's reserves)
///   AVNU:       Array<Route> serialized (length first), passed to multi_route_swap as is
/// `pool` is the pair for Nostra/JediSwap/10K, ignored for Ekubo (the key is in params) and AVNU.
#[derive(Copy, Drop, Serde, Debug)]
pub struct Hop {
    pub venue: u8,
    pub pool: ContractAddress,
    pub token_out: ContractAddress,
    pub params: Span<felt252>,
}

#[derive(Copy, Drop, Serde, Debug)]
pub struct Path {
    pub amount_in: u128,
    pub hops: Span<Hop>,
}

#[starknet::interface]
pub trait IStarkPadRouter<T> {
    /// Swap exactly `amount_in` of `token_in` (pulled from the caller) along `paths`; at least
    /// `min_amount_out` of `token_out` goes to `recipient`, or the transaction reverts. Returns the
    /// amount sent.
    fn swap(
        ref self: T,
        token_in: ContractAddress,
        amount_in: u256,
        token_out: ContractAddress,
        min_amount_out: u256,
        recipient: ContractAddress,
        deadline: u64,
        paths: Span<Path>,
    ) -> u256;
    fn core(self: @T) -> ContractAddress;
    fn avnu(self: @T) -> ContractAddress;
}

#[starknet::contract]
pub mod StarkPadRouter {
    use core::dict::{Felt252Dict, Felt252DictTrait};
    use core::num::traits::Zero;
    use starknet::storage::{StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::syscalls::call_contract_syscall;
    use starknet::{
        ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address, get_contract_address,
    };
    use crate::ekubo::{IEkuboCoreDispatcher, IEkuboCoreDispatcherTrait, ILocker, PoolKey, SwapParameters, i129};
    use crate::interfaces::{
        IERC20Dispatcher, IERC20DispatcherTrait, IJediPairDispatcher, IJediPairDispatcherTrait,
        INostraPairDispatcher, INostraPairDispatcherTrait, ITenKPairDispatcher, ITenKPairDispatcherTrait,
    };
    use super::{
        Hop, IStarkPadRouter, MAX_HOPS, MAX_PAIR_FEE_BPS, MAX_PATHS, Path, VENUE_AVNU, VENUE_EKUBO, VENUE_JEDI_V1,
        VENUE_NOSTRA, VENUE_TENK,
    };

    /// Where a path's current amount is.
    const AT_ROUTER: u8 = 0;
    /// Owed to the router by Ekubo Core (inside the lock).
    const IN_CORE: u8 = 1;
    /// Already inside the next hop's pair.
    const AT_PAIR: u8 = 2;

    #[storage]
    struct Storage {
        core: ContractAddress,
        avnu: ContractAddress,
        entered: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        Swapped: Swapped,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Swapped {
        #[key]
        pub caller: ContractAddress,
        #[key]
        pub recipient: ContractAddress,
        pub token_in: ContractAddress,
        pub amount_in: u256,
        pub token_out: ContractAddress,
        pub amount_out: u256,
        pub paths: u32,
    }

    /// Net Ekubo deltas inside the lock, per token: positive = the router owes Core. Stored as a
    /// felt (negative values wrap mod P) and decoded once, at settlement.
    #[derive(Destruct)]
    struct Ledger {
        deltas: Felt252Dict<felt252>,
        tokens: Array<ContractAddress>,
    }

    #[constructor]
    fn constructor(ref self: ContractState, core: ContractAddress, avnu: ContractAddress) {
        assert(core.is_non_zero(), 'NO_CORE');
        self.core.write(core);
        // AVNU may be zero on a network without it: AVNU hops are then refused.
        self.avnu.write(avnu);
    }

    #[abi(embed_v0)]
    impl RouterImpl of IStarkPadRouter<ContractState> {
        fn swap(
            ref self: ContractState,
            token_in: ContractAddress,
            amount_in: u256,
            token_out: ContractAddress,
            min_amount_out: u256,
            recipient: ContractAddress,
            deadline: u64,
            paths: Span<Path>,
        ) -> u256 {
            assert(!self.entered.read(), 'REENTRANT');
            self.entered.write(true);
            assert(get_block_timestamp() <= deadline, 'EXPIRED');
            assert(token_in != token_out, 'SAME_TOKEN');
            assert(recipient.is_non_zero(), 'NO_RECIPIENT');
            assert(recipient != get_contract_address(), 'RECIPIENT_IS_ROUTER');
            assert(amount_in.high == 0 && amount_in.low > 0, 'BAD_AMOUNT');

            let (touched, uses_core) = self.validate(token_in, amount_in.low, token_out, paths);

            let this = get_contract_address();
            let caller = get_caller_address();
            let mut before: Array<u256> = array![];
            for token in touched.span() {
                before.append(IERC20Dispatcher { contract_address: *token }.balanceOf(this));
            }

            // Exact payment, from the caller only.
            assert(
                IERC20Dispatcher { contract_address: token_in }.transferFrom(caller, this, amount_in),
                'PULL_FAILED',
            );

            if uses_core {
                let mut data: Array<felt252> = array![];
                token_in.serialize(ref data);
                paths.serialize(ref data);
                IEkuboCoreDispatcher { contract_address: self.core.read() }.lock(data.span());
            } else {
                let mut ledger = Ledger { deltas: Default::default(), tokens: array![] };
                self.execute(token_in, paths, ref ledger);
            }

            // Measure: every touched balance at or above its snapshot; token_out's growth is the output.
            let mut amount_out: u256 = 0;
            let mut i: u32 = 0;
            let n = touched.len();
            while i < n {
                let token = *touched.at(i);
                let now = IERC20Dispatcher { contract_address: token }.balanceOf(this);
                let was = *before.at(i);
                assert(now >= was, 'BALANCE_DROPPED');
                let grown = now - was;
                if token == token_out {
                    amount_out = grown;
                } else if grown > 0 {
                    assert(IERC20Dispatcher { contract_address: token }.transfer(caller, grown), 'REFUND_FAILED');
                }
                i += 1;
            }
            assert(amount_out >= min_amount_out, 'MIN_OUT');
            assert(amount_out > 0, 'ZERO_OUT');
            assert(IERC20Dispatcher { contract_address: token_out }.transfer(recipient, amount_out), 'PAYOUT_FAILED');

            self
                .emit(
                    Swapped { caller, recipient, token_in, amount_in, token_out, amount_out, paths: paths.len() },
                );
            self.entered.write(false);
            amount_out
        }

        fn core(self: @ContractState) -> ContractAddress {
            self.core.read()
        }

        fn avnu(self: @ContractState) -> ContractAddress {
            self.avnu.read()
        }
    }

    #[abi(embed_v0)]
    impl LockerImpl of ILocker<ContractState> {
        /// Ekubo Core's callback. Only Core can call it, and Core only calls back the contract that
        /// called `lock` — which is this router, from inside `swap` (hence `entered`).
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = self.core.read();
            assert(get_caller_address() == core, 'NOT_CORE');
            assert(self.entered.read(), 'NOT_IN_SWAP');
            let mut data = data;
            let token_in: ContractAddress = Serde::deserialize(ref data).expect('BAD_LOCK_DATA');
            let paths: Span<Path> = Serde::deserialize(ref data).expect('BAD_LOCK_DATA');

            let mut ledger = Ledger { deltas: Default::default(), tokens: array![] };
            self.execute(token_in, paths, ref ledger);

            // Settle every token Core saw, once: pay the net debt (exact allowance), take the net credit.
            let core_d = IEkuboCoreDispatcher { contract_address: core };
            let this = get_contract_address();
            for token in ledger.tokens.span() {
                let token = *token;
                let net = ledger.deltas.get(token.into());
                if net != 0 {
                    let owed: u256 = net.into();
                    if owed.high == 0 {
                        assert(IERC20Dispatcher { contract_address: token }.approve(core, owed), 'APPROVE_FAILED');
                        core_d.pay(token);
                    } else {
                        let credit: u256 = (0 - net).into();
                        assert(credit.high == 0, 'DELTA_RANGE');
                        core_d.withdraw(token, this, credit.low);
                    }
                }
            }
            array![].span()
        }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        /// Shape checks; returns every token the route touches (input, intermediates, output) and
        /// whether any hop is on Ekubo.
        fn validate(
            self: @ContractState, token_in: ContractAddress, amount_in: u128, token_out: ContractAddress,
            paths: Span<Path>,
        ) -> (Array<ContractAddress>, bool) {
            assert(paths.len() > 0 && paths.len() <= MAX_PATHS, 'BAD_PATH_COUNT');
            let mut touched: Array<ContractAddress> = array![token_in, token_out];
            let mut uses_core = false;
            let mut total: u128 = 0;
            for path in paths {
                let path = *path;
                assert(path.amount_in > 0, 'EMPTY_PATH_AMOUNT');
                total += path.amount_in;
                assert(path.hops.len() > 0 && path.hops.len() <= MAX_HOPS, 'BAD_HOP_COUNT');
                let mut token = token_in;
                for hop in path.hops {
                    let hop = *hop;
                    assert(hop.venue <= VENUE_AVNU, 'BAD_VENUE');
                    assert(hop.token_out != token && hop.token_out.is_non_zero(), 'BAD_HOP_TOKEN');
                    if hop.venue == VENUE_EKUBO {
                        uses_core = true;
                    } else if hop.venue == VENUE_AVNU {
                        assert(self.avnu.read().is_non_zero(), 'NO_AVNU');
                    } else {
                        assert(hop.pool.is_non_zero(), 'NO_PAIR');
                    }
                    if !contains(touched.span(), hop.token_out) {
                        touched.append(hop.token_out);
                    }
                    token = hop.token_out;
                }
                assert(token == token_out, 'PATH_END');
            }
            assert(total == amount_in, 'PATHS_SUM');
            (touched, uses_core)
        }

        fn execute(ref self: ContractState, token_in: ContractAddress, paths: Span<Path>, ref ledger: Ledger) {
            let core = self.core.read();
            for path in paths {
                let hops = *path.hops;
                let mut token = token_in;
                let mut amount: u128 = *path.amount_in;
                let mut at: u8 = AT_ROUTER;
                let mut j: u32 = 0;
                let n = hops.len();
                while j < n {
                    let hop = *hops.at(j);
                    // A pair's output goes straight into the next pair when the next hop is one.
                    let next_pair: ContractAddress = if j + 1 < n && is_pair(*hops.at(j + 1).venue) {
                        *hops.at(j + 1).pool
                    } else {
                        Zero::zero()
                    };
                    if hop.venue == VENUE_EKUBO {
                        amount = ekubo_hop(core, hop, token, amount, ref ledger);
                        at = IN_CORE;
                    } else if hop.venue == VENUE_AVNU {
                        if at == IN_CORE {
                            withdraw_to(core, token, get_contract_address(), amount, ref ledger);
                        }
                        amount = self.avnu_hop(hop, token, amount);
                        at = AT_ROUTER;
                    } else {
                        if at == AT_ROUTER {
                            assert(
                                IERC20Dispatcher { contract_address: token }.transfer(hop.pool, amount.into()),
                                'PAIR_TRANSFER_FAILED',
                            );
                        } else if at == IN_CORE {
                            withdraw_to(core, token, hop.pool, amount, ref ledger);
                        } // AT_PAIR: the previous pair already paid this one.
                        let to = if next_pair.is_non_zero() {
                            next_pair
                        } else {
                            get_contract_address()
                        };
                        amount = pair_hop(hop, token, amount, to);
                        at = if next_pair.is_non_zero() {
                            AT_PAIR
                        } else {
                            AT_ROUTER
                        };
                    }
                    token = hop.token_out;
                    j += 1;
                }
                // The last hop's output is either at the router or credited in Core (settled after).
                assert(at != AT_PAIR, 'PATH_ENDS_IN_PAIR');
            }
        }

        /// AVNU's multi_route_swap with the router as caller AND beneficiary (AVNU requires
        /// beneficiary == caller), no floor of its own (the router's floor covers the total),
        /// no integrator fee. The output is the router's measured balance growth.
        fn avnu_hop(ref self: ContractState, hop: Hop, token: ContractAddress, amount: u128) -> u128 {
            let avnu = self.avnu.read();
            let this = get_contract_address();
            let out_token = IERC20Dispatcher { contract_address: hop.token_out };
            let was = out_token.balanceOf(this);
            assert(IERC20Dispatcher { contract_address: token }.approve(avnu, amount.into()), 'APPROVE_FAILED');
            let mut calldata: Array<felt252> = array![];
            token.serialize(ref calldata);
            let amount_u256: u256 = amount.into();
            amount_u256.serialize(ref calldata);
            hop.token_out.serialize(ref calldata);
            let zero: u256 = 0;
            zero.serialize(ref calldata); // buy_token_amount (informational)
            zero.serialize(ref calldata); // buy_token_min_amount: the router's floor applies
            this.serialize(ref calldata); // beneficiary
            0_u128.serialize(ref calldata); // integrator_fee_amount_bps
            let no_recipient: ContractAddress = Zero::zero();
            no_recipient.serialize(ref calldata);
            for felt in hop.params {
                calldata.append(*felt);
            }
            call_contract_syscall(avnu, selector!("multi_route_swap"), calldata.span()).unwrap_syscall();
            let now = out_token.balanceOf(this);
            assert(now > was, 'AVNU_NO_OUTPUT');
            let got = now - was;
            assert(got.high == 0, 'AMOUNT_RANGE');
            got.low
        }
    }

    fn contains(tokens: Span<ContractAddress>, token: ContractAddress) -> bool {
        let mut found = false;
        for t in tokens {
            if *t == token {
                found = true;
                break;
            }
        }
        found
    }

    fn is_pair(venue: u8) -> bool {
        venue == VENUE_NOSTRA || venue == VENUE_JEDI_V1 || venue == VENUE_TENK
    }

    fn note(ref ledger: Ledger, token: ContractAddress, delta: felt252) {
        let key: felt252 = token.into();
        let cur = ledger.deltas.get(key);
        if !contains(ledger.tokens.span(), token) {
            ledger.tokens.append(token);
        }
        ledger.deltas.insert(key, cur + delta);
    }

    /// Take `amount` of `token` out of Core into `to` (it was credited to the router by a swap).
    fn withdraw_to(core: ContractAddress, token: ContractAddress, to: ContractAddress, amount: u128, ref ledger: Ledger) {
        IEkuboCoreDispatcher { contract_address: core }.withdraw(token, to, amount);
        note(ref ledger, token, amount.into());
    }

    /// Exact-input swap of `amount` through one Ekubo pool; must consume all of it.
    fn ekubo_hop(core: ContractAddress, hop: Hop, token: ContractAddress, amount: u128, ref ledger: Ledger) -> u128 {
        let mut params = hop.params;
        let key: PoolKey = Serde::deserialize(ref params).expect('BAD_EKUBO_PARAMS');
        let limit: u256 = Serde::deserialize(ref params).expect('BAD_EKUBO_PARAMS');
        let skip_ahead: u128 = Serde::deserialize(ref params).expect('BAD_EKUBO_PARAMS');
        assert(params.len() == 0, 'BAD_EKUBO_PARAMS');
        let is_token1 = if token == key.token1 {
            assert(hop.token_out == key.token0, 'EKUBO_WRONG_POOL');
            true
        } else {
            assert(token == key.token0 && hop.token_out == key.token1, 'EKUBO_WRONG_POOL');
            false
        };
        let delta = IEkuboCoreDispatcher { contract_address: core }
            .swap(
                key,
                SwapParameters {
                    amount: i129 { mag: amount, sign: false }, is_token1, sqrt_ratio_limit: limit, skip_ahead,
                },
            );
        let (spent, received) = if is_token1 {
            (delta.amount1, delta.amount0)
        } else {
            (delta.amount0, delta.amount1)
        };
        assert(!spent.sign && spent.mag == amount, 'EKUBO_PARTIAL_FILL');
        assert(received.sign && received.mag > 0, 'EKUBO_NO_OUTPUT');
        note(ref ledger, token, amount.into());
        note(ref ledger, hop.token_out, 0 - received.mag.into());
        received.mag
    }

    /// One Uniswap-V2-shaped pair: the input is already in the pair; the output (priced from the
    /// pair's own state) is sent to `to`. An overstated output fails the pair's own K check.
    fn pair_hop(hop: Hop, token: ContractAddress, amount: u128, to: ContractAddress) -> u128 {
        let amount_in: u256 = amount.into();
        let (out, first_in) = if hop.venue == VENUE_NOSTRA {
            assert(hop.params.len() == 0, 'BAD_PAIR_PARAMS');
            let pair = INostraPairDispatcher { contract_address: hop.pool };
            let (t0, t1) = (pair.token_0(), pair.token_1());
            assert((t0 == token && t1 == hop.token_out) || (t1 == token && t0 == hop.token_out), 'PAIR_WRONG_TOKENS');
            let first_in = t0 == token;
            (pair.out_given_in(amount_in, first_in), first_in)
        } else {
            assert(hop.params.len() == 1, 'BAD_PAIR_PARAMS');
            let fee_bps: u256 = (*hop.params.at(0)).into();
            assert(fee_bps <= MAX_PAIR_FEE_BPS, 'BAD_PAIR_FEE');
            let (token0, token1, r0, r1) = if hop.venue == VENUE_JEDI_V1 {
                let pair = IJediPairDispatcher { contract_address: hop.pool };
                let (r0, r1, _) = pair.get_reserves();
                (pair.token0(), pair.token1(), r0, r1)
            } else {
                let pair = ITenKPairDispatcher { contract_address: hop.pool };
                let (r0, r1, _) = pair.getReserves();
                (pair.token0(), pair.token1(), r0.into(), r1.into())
            };
            assert(
                (token0 == token && token1 == hop.token_out) || (token1 == token && token0 == hop.token_out),
                'PAIR_WRONG_TOKENS',
            );
            let first_in = token0 == token;
            let (r_in, r_out) = if first_in {
                (r0, r1)
            } else {
                (r1, r0)
            };
            (v2_out(amount_in, r_in, r_out, fee_bps), first_in)
        };
        assert(out > 0, 'PAIR_NO_OUTPUT');
        assert(out.high == 0, 'AMOUNT_RANGE');
        let (out0, out1): (u256, u256) = if first_in {
            (0, out)
        } else {
            (out, 0)
        };
        if hop.venue == VENUE_NOSTRA {
            INostraPairDispatcher { contract_address: hop.pool }.swap(out0, out1, to, array![]);
        } else if hop.venue == VENUE_JEDI_V1 {
            IJediPairDispatcher { contract_address: hop.pool }.swap(out0, out1, to, array![]);
        } else {
            ITenKPairDispatcher { contract_address: hop.pool }.swap(out0, out1, to);
        }
        out.low
    }

    /// Uniswap V2 exact-input output: in·(1−fee)·R_out / (R_in + in·(1−fee)).
    pub fn v2_out(amount_in: u256, reserve_in: u256, reserve_out: u256, fee_bps: u256) -> u256 {
        let in_after_fee = amount_in * (10000 - fee_bps);
        (in_after_fee * reserve_out) / (reserve_in * 10000 + in_after_fee)
    }
}
