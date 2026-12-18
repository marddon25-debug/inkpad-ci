// UniOraclePool on Starknet: one price for a multi-chain token, on every chain. The Cairo port of
// launchpad/contracts/src/crosschain/UniOraclePool.sol; the rules are the same, read that file's header for the why.
//
// A multi-chain UniPad token has ONE market, its home pool. Here, fills happen instantly at the home price against
// inventory held by this contract (the token's Starknet copy + STRK), and UniPad's keeper replays each fill on the home
// pool within seconds.
//  - The taker brings a quote signed by `signer` (an Ethereum secp256k1 key, the same one that signs for every chain):
//    the home pool's reserves in STRK units, the last fill here the home pool already includes (`mirrored`), a fee, a
//    side, a size cap, a lifetime, a nonce. Fills made here since `mirrored` are applied on top of the signed reserves,
//    so a trade here moves the price here at once (x*y=k, fee off the input on buys, off the output on sells). A quote is
//    good for one fill, by its taker, before it expires.
//  - The inventory belongs to the LPs (pro-rata shares, counted net of the keeper's obligations). Each fill creates an
//    obligation for the keeper, who mirrored it on home; `settle(up_to)` moves the net of fills up to `up_to`, and
//    obligations unsettled OBLIGATION_TTL after the last fill lapse (the LPs keep what the pool holds).
//  - Limits per fill, per window (leaky buckets on both outflows) and on the fill's impact on the home reserves. The
//    guardian can only pause; the owner pauses/unpauses, rotates signer/keeper/guardian and sets limits, and can never
//    move inventory or obligations.
//
// Differences from the EVM contract, all forced by Starknet:
//  - STRK is an ERC20, not a native coin: buys, deposits and the keeper's settlement pull it with transfer_from.
//  - Addresses are felts: the EIP-712 types use `bytes32 taker` and `bytes32 verifyingContract`, the chain id is
//    Starknet's (SN_MAIN). The keeper signs exactly these types (see STARKNET_QUOTE_TYPES in the keeper).
//  - Signed integers are i128 (Cairo has no i256): every amount is checked to fit below 2^127 before it is counted.
use starknet::ContractAddress;
use starknet::eth_address::EthAddress;

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Quote {
    pub taker: ContractAddress,
    pub token_reserve: u256, // home pool's token reserve (token units)
    pub quote_reserve: u256, // home pool's quote reserve, in STRK (wei)
    pub mirrored: u64, // fills here up to this index are already in the home reserves
    pub issued_at: u64,
    pub expiry: u64,
    pub fee_bps: u16, // home fee + spread, charged on this fill
    pub side: u8, // 1 = buy, 2 = sell
    pub max_in: u256, // the most this fill may put in (STRK for a buy, tokens for a sell)
    pub nonce: u256,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct EthSig {
    pub r: u256,
    pub s: u256,
    pub v: u32, // 27/28 (or 0/1)
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Limits {
    pub max_fill_tokens: u128, // tokens out (buy) or in (sell) per fill
    pub max_fill_quote: u128, // STRK in (buy) or out (sell) per fill
    pub window_tokens_out: u128, // tokens paid out per window
    pub window_quote_out: u128, // STRK paid out per window
    pub window: u32, // seconds
    pub max_ttl: u32, // longest quote lifetime accepted, seconds
    pub max_impact_bps: u16, // a fill's price impact on the home reserves, at most
    pub min_fee_bps: u16, // a quote's fee, at least
    pub lp_fee_bps: u16, // the part of the fee the LPs keep
}

#[starknet::interface]
pub trait IUniOraclePool<T> {
    // trading
    fn buy(ref self: T, quote: Quote, sig: EthSig, amount_in: u256, min_out: u256, to: ContractAddress) -> u256;
    fn sell(ref self: T, quote: Quote, sig: EthSig, amount_in: u256, min_out: u256, to: ContractAddress) -> u256;
    fn reserves_for(self: @T, token_reserve: u256, quote_reserve: u256, mirrored: u64) -> (u256, u256);
    fn quote_digest(self: @T, quote: Quote) -> u256;
    fn domain_separator(self: @T) -> u256;
    // the keeper
    fn owed_tokens(self: @T) -> i128;
    fn owed_quote(self: @T) -> i128;
    fn settle(ref self: T, up_to: u64);
    fn lapse_obligations(ref self: T);
    // liquidity
    fn lp_assets(self: @T) -> (u256, u256);
    fn keeper_reserve(self: @T) -> (u256, u256);
    fn deposit(ref self: T, tokens: u256, quote: u256, min_shares: u256) -> u256;
    fn withdraw(ref self: T, shares: u256, min_tokens: u256, min_quote: u256) -> (u256, u256);
    // owner / guardian
    fn set_paused(ref self: T, paused: bool);
    fn pause(ref self: T);
    fn set_guardian(ref self: T, guardian: ContractAddress);
    fn set_signer(ref self: T, signer: EthAddress);
    fn set_keeper(ref self: T, keeper: ContractAddress);
    fn set_limits(ref self: T, limits: Limits);
    // views
    fn token(self: @T) -> ContractAddress;
    fn strk(self: @T) -> ContractAddress;
    fn signer(self: @T) -> EthAddress;
    fn keeper(self: @T) -> ContractAddress;
    fn guardian(self: @T) -> ContractAddress;
    fn paused(self: @T) -> bool;
    fn limits(self: @T) -> Limits;
    fn fills(self: @T) -> u64;
    fn last_fill_at(self: @T) -> u64;
    fn settled_up_to(self: @T) -> u64;
    fn cum_tokens_out(self: @T, i: u64) -> i128;
    fn cum_quote_in(self: @T, i: u64) -> i128;
    fn cum_owed_tokens(self: @T, i: u64) -> i128;
    fn cum_owed_quote(self: @T, i: u64) -> i128;
    fn used(self: @T, digest: u256) -> bool;
    fn total_shares(self: @T) -> u256;
    fn shares_of(self: @T, lp: ContractAddress) -> u256;
}

/// keccak256("EIP712Domain(string name,string version,uint256 chainId,bytes32 verifyingContract)")
pub const DOMAIN_TYPEHASH: u256 = 0x0d2d136f80441cdf958f57bdca1d19e47a85799733f612193274411779d08200;
/// keccak256("UniOraclePool"), keccak256("1")
pub const NAME_HASH: u256 = 0x3880b7c867ea9777daea80f5d4f5bb0fe828f84c3a0ab03a9f8a119b32582eee;
pub const VERSION_HASH: u256 = 0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6;
/// keccak256("Quote(bytes32 taker,uint256 tokenReserve,uint256 quoteReserve,uint64 mirrored,uint64 issuedAt,
///   uint64 expiry,uint16 feeBps,uint8 side,uint256 maxIn,uint256 nonce)")
pub const QUOTE_TYPEHASH: u256 = 0xf695c4e96fe8129fc4126b6af4d4deb54ae075e00a4f66dcc2133cc9b4c16ff8;
pub const OBLIGATION_TTL: u64 = 6 * 3600;
pub const DEAD_SHARES: u256 = 1_000_000;
pub const DEAD: felt252 = 0xdead;
const BPS: u256 = 10_000;
const I128_MAX: u256 = 0x7fffffffffffffffffffffffffffffff;

/// keccak as Ethereum computes it (Cairo's syscall returns the 32 bytes little-endian).
fn be(h: u256) -> u256 {
    u256 { low: core::integer::u128_byte_reverse(h.high), high: core::integer::u128_byte_reverse(h.low) }
}

/// The EIP-712 digest for (chain id, pool, quote): exactly what the keeper signs.
pub fn digest_for(chain_id: felt252, pool: ContractAddress, q: Quote) -> u256 {
    let this: felt252 = pool.into();
    let ds = be(
        core::keccak::keccak_u256s_be_inputs(array![DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, chain_id.into(), this.into()].span()),
    );
    let taker: felt252 = q.taker.into();
    let sh = be(
        core::keccak::keccak_u256s_be_inputs(
            array![
                QUOTE_TYPEHASH, taker.into(), q.token_reserve, q.quote_reserve, q.mirrored.into(), q.issued_at.into(),
                q.expiry.into(), q.fee_bps.into(), q.side.into(), q.max_in, q.nonce,
            ]
                .span(),
        ),
    );
    let mut ba: ByteArray = "";
    ba.append_byte(0x19);
    ba.append_byte(0x01);
    ba.append_word(ds.high.into(), 16);
    ba.append_word(ds.low.into(), 16);
    ba.append_word(sh.high.into(), 16);
    ba.append_word(sh.low.into(), 16);
    be(core::keccak::compute_keccak_byte_array(@ba))
}

/// An amount as a signed counter; every amount counted fits below 2^127.
fn i(x: u256) -> i128 {
    assert(x <= I128_MAX, 'amount too large');
    let l: u128 = x.low;
    l.try_into().unwrap()
}

fn u(x: i128) -> u256 {
    assert(x >= 0, 'negative');
    let l: u128 = x.try_into().unwrap();
    l.into()
}

#[starknet::contract]
pub mod UniOraclePool {
    use core::num::traits::Zero;
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_security::reentrancyguard::ReentrancyGuardComponent;
    use starknet::eth_address::EthAddress;
    use starknet::eth_signature::is_eth_signature_valid;
    use starknet::secp256_trait::signature_from_vrs;
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address, get_tx_info};
    use super::{BPS, DEAD, DEAD_SHARES, EthSig, Limits, OBLIGATION_TTL, Quote, digest_for, i, u};

    component!(path: OwnableComponent, storage: ownable, event: OwnableEvent);
    component!(path: ReentrancyGuardComponent, storage: reentrancy, event: ReentrancyEvent);

    #[abi(embed_v0)]
    impl OwnableTwoStepMixinImpl = OwnableComponent::OwnableTwoStepMixinImpl<ContractState>;
    impl OwnableInternalImpl = OwnableComponent::InternalImpl<ContractState>;
    impl ReentrancyInternalImpl = ReentrancyGuardComponent::InternalImpl<ContractState>;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        #[substorage(v0)]
        reentrancy: ReentrancyGuardComponent::Storage,
        token: ContractAddress,
        strk: ContractAddress,
        signer: EthAddress,
        keeper: ContractAddress,
        guardian: ContractAddress,
        paused: bool,
        limits: Limits,
        fills: u64,
        last_fill_at: u64,
        cum_tokens_out: Map<u64, i128>, // after fill i: tokens out of the curve so far (sells negative)
        cum_quote_in: Map<u64, i128>, // after fill i: STRK into the curve so far (sells negative)
        cum_owed_tokens: Map<u64, i128>, // after fill i: tokens the keeper owes the pool (< 0: the pool owes)
        cum_owed_quote: Map<u64, i128>, // after fill i: STRK the pool owes the keeper (< 0: the keeper owes)
        settled_up_to: u64,
        used: Map<u256, bool>,
        window_at: u64,
        window_tokens: u128,
        window_quote: u128,
        total_shares: u256,
        shares_of: Map<ContractAddress, u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        #[flat]
        ReentrancyEvent: ReentrancyGuardComponent::Event,
        Fill: Fill,
        Settled: Settled,
        ObligationsLapsed: ObligationsLapsed,
        Deposit: Deposit,
        Withdraw: Withdraw,
        SignerSet: SignerSet,
        KeeperSet: KeeperSet,
        PausedSet: PausedSet,
        GuardianSet: GuardianSet,
        LimitsSet: LimitsSet,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Fill {
        #[key]
        pub id: u64,
        #[key]
        pub taker: ContractAddress,
        pub is_buy: bool,
        pub amount_in: u256,
        pub amount_out: u256,
        pub fee: u256,
        pub mirrored: u64,
        pub to: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Settled {
        pub up_to: u64,
        pub tokens: i128,
        pub quote: i128,
    }
    #[derive(Drop, starknet::Event)]
    pub struct ObligationsLapsed {
        pub tokens: i128,
        pub quote: i128,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Deposit {
        #[key]
        pub lp: ContractAddress,
        pub tokens: u256,
        pub quote: u256,
        pub shares: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Withdraw {
        #[key]
        pub lp: ContractAddress,
        pub tokens: u256,
        pub quote: u256,
        pub shares: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct SignerSet {
        pub signer: EthAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct KeeperSet {
        pub keeper: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct PausedSet {
        pub paused: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct GuardianSet {
        pub guardian: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct LimitsSet {
        pub limits: Limits,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        token: ContractAddress,
        strk: ContractAddress,
        owner: ContractAddress,
        signer: EthAddress,
        keeper: ContractAddress,
        limits: Limits,
    ) {
        assert(!token.is_zero() && !strk.is_zero() && !keeper.is_zero(), 'BadAmount');
        // one balance would count as both assets: an LP could withdraw ~2x its share from the others
        assert(token != strk, 'BadAmount');
        let s: felt252 = signer.into();
        assert(s != 0, 'BadAmount');
        self.ownable.initializer(owner);
        self.token.write(token);
        self.strk.write(strk);
        self.signer.write(signer);
        self.keeper.write(keeper);
        self._set_limits(limits);
        self.emit(SignerSet { signer });
        self.emit(KeeperSet { keeper });
    }

    #[abi(embed_v0)]
    impl PoolImpl of super::IUniOraclePool<ContractState> {
        // ───────────────────────────── trading ─────────────────────────────

        /// Buy tokens with STRK at the home price. `amount_in` STRK is pulled from the caller (approve first).
        fn buy(ref self: ContractState, quote: Quote, sig: EthSig, amount_in: u256, min_out: u256, to: ContractAddress) -> u256 {
            self.reentrancy.start();
            assert(quote.side == 1 && amount_in <= quote.max_in, 'BadQuote: side');
            let (t, q) = self._accept(quote, sig);
            let limits = self.limits.read();
            let me = get_contract_address();
            let strk = IERC20Dispatcher { contract_address: self.strk.read() };
            let token = IERC20Dispatcher { contract_address: self.token.read() };
            let before = strk.balance_of(me);
            assert(strk.transfer_from(get_caller_address(), me, amount_in), 'BadAmount');
            let paid = strk.balance_of(me) - before;
            assert(paid > 0, 'BadAmount');
            let fee = (paid * quote.fee_bps.into()) / BPS;
            let in_net = paid - fee;
            let out = (t * in_net) / (q + in_net);
            assert(out > 0 && out >= min_out, 'Slippage');
            assert(out <= limits.max_fill_tokens.into() && paid <= limits.max_fill_quote.into(), 'TooLarge: fill');
            assert(out * BPS <= t * limits.max_impact_bps.into(), 'TooLarge: impact');
            assert(out <= token.balance_of(me), 'NoInventory');
            self._window(out, 0);
            let lp_fee = (paid * limits.lp_fee_bps.into()) / BPS;
            self._record(i(out), i(in_net), i(out), i(paid - lp_fee));
            assert(token.transfer(to, out), 'BadAmount');
            self.emit(Fill { id: self.fills.read(), taker: get_caller_address(), is_buy: true, amount_in: paid, amount_out: out, fee, mirrored: quote.mirrored, to });
            self.reentrancy.end();
            out
        }

        /// Sell tokens for STRK at the home price. `amount_in` tokens are pulled from the caller (approve first).
        fn sell(ref self: ContractState, quote: Quote, sig: EthSig, amount_in: u256, min_out: u256, to: ContractAddress) -> u256 {
            self.reentrancy.start();
            assert(quote.side == 2 && amount_in <= quote.max_in, 'BadQuote: side');
            let (t, q) = self._accept(quote, sig);
            let limits = self.limits.read();
            let me = get_contract_address();
            let strk = IERC20Dispatcher { contract_address: self.strk.read() };
            let token = IERC20Dispatcher { contract_address: self.token.read() };
            let before = token.balance_of(me);
            assert(token.transfer_from(get_caller_address(), me, amount_in), 'BadAmount');
            let got = token.balance_of(me) - before;
            assert(got > 0, 'BadAmount');
            let gross = (q * got) / (t + got);
            let fee = (gross * quote.fee_bps.into()) / BPS;
            let out = gross - fee;
            assert(out > 0 && out >= min_out, 'Slippage');
            assert(got <= limits.max_fill_tokens.into() && out <= limits.max_fill_quote.into(), 'TooLarge: fill');
            assert(got * BPS <= t * limits.max_impact_bps.into(), 'TooLarge: impact');
            assert(out <= strk.balance_of(me), 'NoInventory');
            self._window(0, out);
            let lp_fee = (gross * limits.lp_fee_bps.into()) / BPS;
            self._record(-i(got), -i(gross), -i(got), -i(out + lp_fee));
            assert(!to.is_zero(), 'BadAmount');
            assert(strk.transfer(to, out), 'BadAmount');
            self.emit(Fill { id: self.fills.read(), taker: get_caller_address(), is_buy: false, amount_in: got, amount_out: out, fee, mirrored: quote.mirrored, to });
            self.reentrancy.end();
            out
        }

        /// The reserves a quote prices against right now: the signed home reserves plus every fill here the home
        /// pool does not include yet.
        fn reserves_for(self: @ContractState, token_reserve: u256, quote_reserve: u256, mirrored: u64) -> (u256, u256) {
            let n = self.fills.read();
            assert(mirrored <= n, 'BadQuote: mirrored');
            let t = i(token_reserve) - (self.cum_tokens_out.read(n) - self.cum_tokens_out.read(mirrored));
            let q = i(quote_reserve) + (self.cum_quote_in.read(n) - self.cum_quote_in.read(mirrored));
            assert(t > 0 && q > 0, 'BadQuote: reserves');
            (u(t), u(q))
        }

        fn quote_digest(self: @ContractState, quote: Quote) -> u256 {
            digest_for(get_tx_info().unbox().chain_id, get_contract_address(), quote)
        }

        fn domain_separator(self: @ContractState) -> u256 {
            let this: felt252 = get_contract_address().into();
            let chain: felt252 = get_tx_info().unbox().chain_id;
            super::be(
                core::keccak::keccak_u256s_be_inputs(
                    array![super::DOMAIN_TYPEHASH, super::NAME_HASH, super::VERSION_HASH, chain.into(), this.into()].span(),
                ),
            )
        }

        // ───────────────────────────── the keeper's settlement ─────────────────────────────

        fn owed_tokens(self: @ContractState) -> i128 {
            self.cum_owed_tokens.read(self.fills.read()) - self.cum_owed_tokens.read(self.settled_up_to.read())
        }

        fn owed_quote(self: @ContractState) -> i128 {
            self.cum_owed_quote.read(self.fills.read()) - self.cum_owed_quote.read(self.settled_up_to.read())
        }

        /// Move exactly the net obligations of fills settled_up_to+1 .. up_to (the ones the keeper mirrored on home).
        /// Whatever the keeper owes (tokens or STRK) is pulled from it: approve first.
        fn settle(ref self: ContractState, up_to: u64) {
            self.reentrancy.start();
            let keeper = get_caller_address();
            assert(keeper == self.keeper.read(), 'NotKeeper');
            let a = self.settled_up_to.read();
            assert(up_to > a && up_to <= self.fills.read(), 'BadAmount');
            let t = self.cum_owed_tokens.read(up_to) - self.cum_owed_tokens.read(a);
            let q = self.cum_owed_quote.read(up_to) - self.cum_owed_quote.read(a);
            self.settled_up_to.write(up_to);
            let me = get_contract_address();
            let token = IERC20Dispatcher { contract_address: self.token.read() };
            let strk = IERC20Dispatcher { contract_address: self.strk.read() };
            if t > 0 {
                assert(token.transfer_from(keeper, me, u(t)), 'BadAmount');
            } else if t < 0 {
                assert(token.transfer(keeper, u(-t)), 'BadAmount');
            }
            if q < 0 {
                assert(strk.transfer_from(keeper, me, u(-q)), 'BadAmount');
            } else if q > 0 {
                assert(strk.transfer(keeper, u(q)), 'BadAmount');
            }
            self.emit(Settled { up_to, tokens: t, quote: q });
            self.reentrancy.end();
        }

        /// Obligations left unsettled OBLIGATION_TTL after the last fill lapse: the LPs keep what the pool holds.
        fn lapse_obligations(ref self: ContractState) {
            let n = self.fills.read();
            if self.settled_up_to.read() == n {
                return;
            }
            assert(get_block_timestamp() >= self.last_fill_at.read() + OBLIGATION_TTL, 'Unsettled');
            self.emit(ObligationsLapsed { tokens: self.owed_tokens(), quote: self.owed_quote() });
            self.settled_up_to.write(n);
        }

        // ───────────────────────────── liquidity ─────────────────────────────

        /// The LPs' assets: what the pool holds, net of what it owes the keeper, plus what the keeper owes it.
        fn lp_assets(self: @ContractState) -> (u256, u256) {
            let me = get_contract_address();
            let bt = IERC20Dispatcher { contract_address: self.token.read() }.balance_of(me);
            let bq = IERC20Dispatcher { contract_address: self.strk.read() }.balance_of(me);
            let t = i(bt) + self.owed_tokens();
            let q = i(bq) - self.owed_quote();
            (if t > 0 { u(t) } else { 0 }, if q > 0 { u(q) } else { 0 })
        }

        /// What the pool must keep for the keeper: the worst case over every unsettled prefix (settle pays a prefix).
        /// Bounded to 64 unsettled fills; past that, withdrawals wait for the next settle.
        fn keeper_reserve(self: @ContractState) -> (u256, u256) {
            let a = self.settled_up_to.read();
            let n = self.fills.read();
            assert(n - a <= 64, 'Unsettled');
            let t0 = self.cum_owed_tokens.read(a);
            let q0 = self.cum_owed_quote.read(a);
            let mut max_t: i128 = 0;
            let mut max_q: i128 = 0;
            let mut k = a + 1;
            while k <= n {
                let t = t0 - self.cum_owed_tokens.read(k);
                let q = self.cum_owed_quote.read(k) - q0;
                if t > max_t {
                    max_t = t;
                }
                if q > max_q {
                    max_q = q;
                }
                k += 1;
            }
            (u(max_t), u(max_q))
        }

        /// Add inventory: `tokens` and `quote` STRK, both pulled from the caller (approve both first). The first
        /// deposit sets the ratio and locks DEAD_SHARES; a later one gets shares for the smaller side and the excess of
        /// the other comes back. `min_shares` guards against the balances moving first.
        fn deposit(ref self: ContractState, tokens: u256, quote: u256, min_shares: u256) -> u256 {
            self.reentrancy.start();
            let (t_assets, q_assets) = self.lp_assets();
            let me = get_contract_address();
            let lp = get_caller_address();
            let token = IERC20Dispatcher { contract_address: self.token.read() };
            let strk = IERC20Dispatcher { contract_address: self.strk.read() };
            let bt = token.balance_of(me);
            let bq = strk.balance_of(me);
            if tokens > 0 {
                assert(token.transfer_from(lp, me, tokens), 'BadAmount');
            }
            if quote > 0 {
                assert(strk.transfer_from(lp, me, quote), 'BadAmount');
            }
            let got_t = token.balance_of(me) - bt;
            let got_q = strk.balance_of(me) - bq;
            assert(got_t > 0 && got_q > 0, 'BadAmount'); // inventory is always two-sided
            let total = self.total_shares.read();
            let mut shares = 0;
            let mut use_t = got_t;
            let mut use_q = got_q;
            if total == 0 {
                shares = got_t + got_q;
                assert(shares > DEAD_SHARES * 1000, 'BadAmount');
                self.total_shares.write(DEAD_SHARES);
                self.shares_of.write(DEAD.try_into().unwrap(), DEAD_SHARES);
                shares -= DEAD_SHARES;
            } else {
                assert(t_assets > 0 && q_assets > 0, 'BadAmount');
                let by_t = (got_t * total) / t_assets;
                let by_q = (got_q * total) / q_assets;
                shares = if by_t < by_q { by_t } else { by_q };
                use_t = ceil_div(shares * t_assets, total);
                use_q = ceil_div(shares * q_assets, total);
                if use_t > got_t {
                    use_t = got_t;
                }
                if use_q > got_q {
                    use_q = got_q;
                }
            }
            assert(shares > 0 && shares >= min_shares, 'BadAmount');
            self.total_shares.write(self.total_shares.read() + shares);
            self.shares_of.write(lp, self.shares_of.read(lp) + shares);
            if got_t > use_t {
                assert(token.transfer(lp, got_t - use_t), 'BadAmount');
            }
            if got_q > use_q {
                assert(strk.transfer(lp, got_q - use_q), 'BadAmount');
            }
            self.emit(Deposit { lp, tokens: use_t, quote: use_q, shares });
            self.reentrancy.end();
            shares
        }

        /// Take out a pro-rata share of the LPs' assets, any time (paused or not), capped at what the pool holds beyond
        /// the keeper's reserve; `min_tokens` / `min_quote` make a capped payout revert instead.
        fn withdraw(ref self: ContractState, shares: u256, min_tokens: u256, min_quote: u256) -> (u256, u256) {
            self.reentrancy.start();
            let lp = get_caller_address();
            let mine = self.shares_of.read(lp);
            assert(shares > 0 && shares <= mine, 'BadAmount');
            let total = self.total_shares.read();
            let (t_assets, q_assets) = self.lp_assets();
            let mut tokens = (t_assets * shares) / total;
            let mut quote = (q_assets * shares) / total;
            let (rt, rq) = self.keeper_reserve();
            let me = get_contract_address();
            let token = IERC20Dispatcher { contract_address: self.token.read() };
            let strk = IERC20Dispatcher { contract_address: self.strk.read() };
            let bt = token.balance_of(me);
            let bq = strk.balance_of(me);
            let t_free = if bt > rt { bt - rt } else { 0 };
            let q_free = if bq > rq { bq - rq } else { 0 };
            if tokens > t_free {
                tokens = t_free;
            }
            if quote > q_free {
                quote = q_free;
            }
            assert(tokens >= min_tokens && quote >= min_quote, 'Slippage');
            self.shares_of.write(lp, mine - shares);
            self.total_shares.write(total - shares);
            if tokens > 0 {
                assert(token.transfer(lp, tokens), 'BadAmount');
            }
            if quote > 0 {
                assert(strk.transfer(lp, quote), 'BadAmount');
            }
            self.emit(Withdraw { lp, tokens, quote, shares });
            self.reentrancy.end();
            (tokens, quote)
        }

        // ───────────────────────────── owner / guardian ─────────────────────────────

        fn set_paused(ref self: ContractState, paused: bool) {
            self.ownable.assert_only_owner();
            self.paused.write(paused);
            self.emit(PausedSet { paused });
        }

        /// The guardian (or the owner) stops trading at once. Only the owner can resume.
        fn pause(ref self: ContractState) {
            let c = get_caller_address();
            assert(c == self.guardian.read() || c == self.ownable.owner(), 'NotGuardian');
            self.paused.write(true);
            self.emit(PausedSet { paused: true });
        }

        fn set_guardian(ref self: ContractState, guardian: ContractAddress) {
            self.ownable.assert_only_owner();
            self.guardian.write(guardian);
            self.emit(GuardianSet { guardian });
        }

        fn set_signer(ref self: ContractState, signer: EthAddress) {
            self.ownable.assert_only_owner();
            let s: felt252 = signer.into();
            assert(s != 0, 'BadAmount');
            self.signer.write(signer);
            self.emit(SignerSet { signer });
        }

        fn set_keeper(ref self: ContractState, keeper: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(!keeper.is_zero(), 'BadAmount');
            self.keeper.write(keeper);
            self.emit(KeeperSet { keeper });
        }

        fn set_limits(ref self: ContractState, limits: Limits) {
            self.ownable.assert_only_owner();
            self._set_limits(limits);
        }

        // ───────────────────────────── views ─────────────────────────────

        fn token(self: @ContractState) -> ContractAddress { self.token.read() }
        fn strk(self: @ContractState) -> ContractAddress { self.strk.read() }
        fn signer(self: @ContractState) -> EthAddress { self.signer.read() }
        fn keeper(self: @ContractState) -> ContractAddress { self.keeper.read() }
        fn guardian(self: @ContractState) -> ContractAddress { self.guardian.read() }
        fn paused(self: @ContractState) -> bool { self.paused.read() }
        fn limits(self: @ContractState) -> Limits { self.limits.read() }
        fn fills(self: @ContractState) -> u64 { self.fills.read() }
        fn last_fill_at(self: @ContractState) -> u64 { self.last_fill_at.read() }
        fn settled_up_to(self: @ContractState) -> u64 { self.settled_up_to.read() }
        fn cum_tokens_out(self: @ContractState, i: u64) -> i128 { self.cum_tokens_out.read(i) }
        fn cum_quote_in(self: @ContractState, i: u64) -> i128 { self.cum_quote_in.read(i) }
        fn cum_owed_tokens(self: @ContractState, i: u64) -> i128 { self.cum_owed_tokens.read(i) }
        fn cum_owed_quote(self: @ContractState, i: u64) -> i128 { self.cum_owed_quote.read(i) }
        fn used(self: @ContractState, digest: u256) -> bool { self.used.read(digest) }
        fn total_shares(self: @ContractState) -> u256 { self.total_shares.read() }
        fn shares_of(self: @ContractState, lp: ContractAddress) -> u256 { self.shares_of.read(lp) }
    }

    fn ceil_div(a: u256, b: u256) -> u256 {
        if a == 0 { 0 } else { (a - 1) / b + 1 }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn _accept(ref self: ContractState, q: Quote, sig: EthSig) -> (u256, u256) {
            assert(!self.paused.read(), 'Paused');
            assert(q.taker == get_caller_address(), 'BadQuote: taker');
            let now = get_block_timestamp();
            assert(now >= q.issued_at && now <= q.expiry, 'BadQuote: expired');
            let limits = self.limits.read();
            assert(q.expiry - q.issued_at <= limits.max_ttl.into(), 'BadQuote: ttl');
            assert(q.fee_bps >= limits.min_fee_bps && q.fee_bps.into() < BPS, 'BadQuote: fee');
            let d = digest_for(get_tx_info().unbox().chain_id, get_contract_address(), q);
            assert(!self.used.read(d), 'BadQuote: used');
            let v = if sig.v >= 27 { sig.v } else { sig.v + 27 };
            assert(v == 27 || v == 28, 'BadQuote: signer');
            assert(is_eth_signature_valid(d, signature_from_vrs(v, sig.r, sig.s), self.signer.read()).is_ok(), 'BadQuote: signer');
            self.used.write(d, true);
            self.reserves_for(q.token_reserve, q.quote_reserve, q.mirrored)
        }

        fn _record(ref self: ContractState, tokens_out: i128, quote_in: i128, owed_t: i128, owed_q: i128) {
            let id = self.fills.read() + 1;
            self.cum_tokens_out.write(id, self.cum_tokens_out.read(id - 1) + tokens_out);
            self.cum_quote_in.write(id, self.cum_quote_in.read(id - 1) + quote_in);
            self.cum_owed_tokens.write(id, self.cum_owed_tokens.read(id - 1) + owed_t);
            self.cum_owed_quote.write(id, self.cum_owed_quote.read(id - 1) + owed_q);
            self.fills.write(id);
            self.last_fill_at.write(get_block_timestamp());
        }

        /// Outflow limits as leaky buckets (drain linearly over `window`): no reset edge to double up on.
        fn _window(ref self: ContractState, tokens_out: u256, quote_out: u256) {
            let limits = self.limits.read();
            let w: u256 = limits.window.into();
            let now = get_block_timestamp();
            let el: u256 = (now - self.window_at.read()).into();
            let keep = if el >= w { 0 } else { w - el };
            let t = (self.window_tokens.read().into() * keep) / w + tokens_out;
            let q = (self.window_quote.read().into() * keep) / w + quote_out;
            assert(t <= limits.window_tokens_out.into() && q <= limits.window_quote_out.into(), 'TooLarge: window');
            self.window_at.write(now);
            self.window_tokens.write(t.try_into().unwrap());
            self.window_quote.write(q.try_into().unwrap());
        }

        fn _set_limits(ref self: ContractState, l: Limits) {
            assert(
                l.window != 0 && l.max_ttl != 0 && l.max_ttl <= 60 && l.max_impact_bps != 0 && l.max_impact_bps <= 2_000
                    && l.lp_fee_bps <= l.min_fee_bps && l.min_fee_bps.into() < BPS,
                'BadAmount',
            );
            self.limits.write(l);
            self.emit(LimitsSet { limits: l });
        }
    }
}
