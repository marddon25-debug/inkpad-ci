// UniStockDesk: the Starknet RESERVE for mirrored stocks (Arc's Uni stocks carried to Starknet over our Hyperlane
// route, each one locked 1:1 on Arc). The desk holds an inventory of each stock + USDC and fills a trader in ONE
// transaction at an oracle price, so a buy or sell on STARKPad needs no pool, no route and no waiting:
//
//  - PRICE: the trader's call carries a price signed by `signer` (an Ethereum secp256k1 key, EIP-712 with a bytes32
//    verifyingContract like oracle_pool). The server signs the oracle price it already holds, so a quote is ready in
//    well under a second and the fill is exact.
//  - ANCHOR (the band): every stock keeps an on-chain anchor that trails the signed prices but may move at most
//    `max_drift_bps_day` per day (pro rata, capped at one day). A signed price outside `band_bps` of the anchor is
//    refused. A stolen signer key can therefore only walk the price slowly, while the rate limits cap what it can
//    take and the guardian can pause at once.
//  - RATE LIMITS: a USDC bucket per stock and side (capacity + refill per second) plus a per-trade cap. Unset = nothing
//    moves. Tightening is instant; loosening waits LOOSEN_DELAY (2 days), like Arc v3.
//  - FEES: `spread_bps` (capped at MAX_SPREAD_BPS) on each fill, paid in USDC to `fee_recipient`.
//  - REBALANCING: anyone may top the desk up (a plain transfer). Only the owner withdraws; the keeper may sweep to
//    `sink` only, and changing `sink` waits LOOSEN_DELAY, so a keeper key can't send the reserve anywhere else.
use starknet::ContractAddress;
use starknet::eth_address::EthAddress;

pub const BPS: u256 = 10_000;
pub const MAX_SPREAD_BPS: u16 = 500;
pub const MAX_BAND_BPS: u16 = 1_000;
pub const MAX_DRIFT_BPS_DAY: u16 = 3_000;
pub const MAX_PRICE_TTL: u64 = 120;
pub const LOOSEN_DELAY: u64 = 2 * 86_400;
pub const DAY: u64 = 86_400;
/// USDC (6 dp) to the 18-dp USD the price is quoted in
pub const USDC_TO_E18: u256 = 1_000_000_000_000;

/// keccak256("EIP712Domain(string name,string version,uint256 chainId,bytes32 verifyingContract)")
pub const DOMAIN_TYPEHASH: u256 = 0x0d2d136f80441cdf958f57bdca1d19e47a85799733f612193274411779d08200;
/// keccak256("UniStockDesk"), keccak256("1")
pub const NAME_HASH: u256 = 0xcdd704afd06aaad87211c0e8578e17d4c403bdfc03fbb41507b0b3b5ec6ebe40;
pub const VERSION_HASH: u256 = 0xc89efdaa54c0f20c7adf612882df0950f5a951637e0307cdcb4c672f298b8bc6;
/// keccak256("Price(bytes32 token,uint256 price,uint64 issuedAt,uint64 expiry)")
pub const PRICE_TYPEHASH: u256 = 0xc6338c038fd913c7b4542b3657f0a2674444acb8705cc70111bc08d7e2d8ebd1;

/// A price for one stock: USD with 18 decimals per WHOLE token (1e18 = $1), valid in [issued_at, expiry].
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct SignedPrice {
    pub price: u256,
    pub issued_at: u64,
    pub expiry: u64,
    pub v: u32,
    pub r: u256,
    pub s: u256,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Stock {
    pub listed: bool,
    pub halted: bool,
    pub decimals: u8,
    pub spread_bps: u16,
    pub band_bps: u16,
    pub max_drift_bps_day: u16,
    pub anchor: u256,
    pub anchor_at: u64,
}

/// A USDC (6 dp) bucket: `level` refills by `per_sec` up to `cap`.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Bucket {
    pub cap: u128,
    pub per_sec: u128,
    pub level: u128,
    pub at: u64,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Limits {
    pub buy_cap: u128,
    pub buy_per_sec: u128,
    pub sell_cap: u128,
    pub sell_per_sec: u128,
    pub max_tx: u128,
}

#[starknet::interface]
pub trait IUniStockDesk<T> {
    // ── trading ──
    fn buy(ref self: T, token: ContractAddress, usdc_in: u256, min_out: u256, p: SignedPrice) -> u256;
    fn sell(ref self: T, token: ContractAddress, amount_in: u256, min_usdc: u256, p: SignedPrice) -> u256;
    // ── views ──
    fn quote_buy(self: @T, token: ContractAddress, usdc_in: u256, price: u256) -> (u256, u256);
    fn quote_sell(self: @T, token: ContractAddress, amount_in: u256, price: u256) -> (u256, u256);
    fn price_digest(self: @T, token: ContractAddress, price: u256, issued_at: u64, expiry: u64) -> u256;
    fn stock(self: @T, token: ContractAddress) -> Stock;
    fn limits(self: @T, token: ContractAddress) -> Limits;
    fn pending_limits(self: @T, token: ContractAddress) -> (Limits, u64);
    fn room(self: @T, token: ContractAddress) -> (u128, u128);
    fn stocks(self: @T) -> Array<ContractAddress>;
    fn usdc(self: @T) -> ContractAddress;
    fn signer(self: @T) -> EthAddress;
    fn guardian(self: @T) -> ContractAddress;
    fn keeper(self: @T) -> ContractAddress;
    fn fee_recipient(self: @T) -> ContractAddress;
    fn sink(self: @T) -> ContractAddress;
    fn pending_sink(self: @T) -> (ContractAddress, u64);
    fn paused(self: @T) -> bool;
    // ── owner / guardian / keeper ──
    fn list_stock(
        ref self: T, token: ContractAddress, decimals: u8, anchor: u256, spread_bps: u16, band_bps: u16,
        max_drift_bps_day: u16, limits: Limits,
    );
    fn set_spread(ref self: T, token: ContractAddress, spread_bps: u16);
    fn set_band(ref self: T, token: ContractAddress, band_bps: u16, max_drift_bps_day: u16);
    fn set_limits(ref self: T, token: ContractAddress, limits: Limits);
    fn apply_limits(ref self: T, token: ContractAddress);
    fn halt(ref self: T, token: ContractAddress);
    fn resume(ref self: T, token: ContractAddress);
    fn pause(ref self: T);
    fn unpause(ref self: T);
    fn set_signer(ref self: T, signer: EthAddress);
    fn set_guardian(ref self: T, guardian: ContractAddress);
    fn set_keeper(ref self: T, keeper: ContractAddress);
    fn set_fee_recipient(ref self: T, to: ContractAddress);
    fn propose_sink(ref self: T, sink: ContractAddress);
    fn apply_sink(ref self: T);
    fn sweep(ref self: T, token: ContractAddress, amount: u256);
    fn withdraw(ref self: T, token: ContractAddress, amount: u256, to: ContractAddress);
}

/// keccak as Ethereum computes it (Cairo's syscall returns the 32 bytes little-endian).
fn be(h: u256) -> u256 {
    u256 { low: core::integer::u128_byte_reverse(h.high), high: core::integer::u128_byte_reverse(h.low) }
}

/// The EIP-712 digest the price signer signs: domain (UniStockDesk, 1, chain id, desk), Price(token, price, issuedAt, expiry).
pub fn price_digest_for(chain_id: felt252, desk: ContractAddress, token: ContractAddress, price: u256, issued_at: u64, expiry: u64) -> u256 {
    let this: felt252 = desk.into();
    let tok: felt252 = token.into();
    let ds = be(
        core::keccak::keccak_u256s_be_inputs(array![DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, chain_id.into(), this.into()].span()),
    );
    let sh = be(core::keccak::keccak_u256s_be_inputs(array![PRICE_TYPEHASH, tok.into(), price, issued_at.into(), expiry.into()].span()));
    let mut ba: ByteArray = "";
    ba.append_byte(0x19);
    ba.append_byte(0x01);
    ba.append_word(ds.high.into(), 16);
    ba.append_word(ds.low.into(), 16);
    ba.append_word(sh.high.into(), 16);
    ba.append_word(sh.low.into(), 16);
    be(core::keccak::compute_keccak_byte_array(@ba))
}

fn pow10(n: u8) -> u256 {
    let mut r: u256 = 1;
    let mut i: u8 = 0;
    while i < n {
        r = r * 10;
        i += 1;
    }
    r
}

/// USDC in -> (tokens out, fee in USDC). Fee rounds up, tokens round down: every rounding favours the reserve.
pub fn buy_math(usdc_in: u256, price: u256, decimals: u8, spread_bps: u16) -> (u256, u256) {
    let fee = (usdc_in * spread_bps.into() + BPS - 1) / BPS;
    let net = usdc_in - fee;
    (net * USDC_TO_E18 * pow10(decimals) / price, fee)
}

/// Tokens in -> (USDC out, fee in USDC).
pub fn sell_math(amount_in: u256, price: u256, decimals: u8, spread_bps: u16) -> (u256, u256) {
    let gross = amount_in * price / pow10(decimals) / USDC_TO_E18;
    let fee = (gross * spread_bps.into() + BPS - 1) / BPS;
    (gross - fee, fee)
}

/// The anchor after trailing `price` for `elapsed` seconds: it moves toward the price by at most
/// anchor * max_drift_bps_day * min(elapsed, 1 day) / 1 day.
pub fn trail(anchor: u256, price: u256, elapsed: u64, max_drift_bps_day: u16) -> u256 {
    let e: u64 = if elapsed > DAY { DAY } else { elapsed };
    let room = anchor * max_drift_bps_day.into() * e.into() / BPS / DAY.into();
    if price > anchor {
        if price - anchor > room { anchor + room } else { price }
    } else {
        if anchor - price > room { anchor - room } else { price }
    }
}

/// Is `price` within `band_bps` of `anchor`?
pub fn in_band(anchor: u256, price: u256, band_bps: u16) -> bool {
    let d = if price > anchor { price - anchor } else { anchor - price };
    d * BPS <= anchor * band_bps.into()
}

fn refill(b: Bucket, now: u64) -> Bucket {
    let dt: u128 = (now - b.at).into();
    let grown = b.level + b.per_sec * dt;
    Bucket { cap: b.cap, per_sec: b.per_sec, level: if grown > b.cap { b.cap } else { grown }, at: now }
}

#[starknet::contract]
pub mod UniStockDesk {
    use core::num::traits::Zero;
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_security::reentrancyguard::ReentrancyGuardComponent;
    use starknet::eth_address::EthAddress;
    use starknet::eth_signature::is_eth_signature_valid;
    use starknet::secp256_trait::signature_from_vrs;
    use starknet::storage::{
        Map, MutableVecTrait, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess, Vec, VecTrait,
    };
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address, get_tx_info};
    use super::{
        Bucket, LOOSEN_DELAY, Limits, MAX_BAND_BPS, MAX_DRIFT_BPS_DAY, MAX_PRICE_TTL, MAX_SPREAD_BPS, SignedPrice, Stock,
        buy_math, in_band, price_digest_for, refill, sell_math, trail,
    };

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
        usdc: ContractAddress,
        signer: EthAddress,
        guardian: ContractAddress,
        keeper: ContractAddress,
        fee_recipient: ContractAddress,
        sink: ContractAddress,
        pending_sink: ContractAddress,
        pending_sink_eta: u64,
        paused: bool,
        stock: Map<ContractAddress, Stock>,
        limits: Map<ContractAddress, Limits>,
        pending: Map<ContractAddress, Limits>,
        pending_eta: Map<ContractAddress, u64>,
        buy_bucket: Map<ContractAddress, Bucket>,
        sell_bucket: Map<ContractAddress, Bucket>,
        list: Vec<ContractAddress>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        #[flat]
        ReentrancyEvent: ReentrancyGuardComponent::Event,
        Fill: Fill,
        Listed: Listed,
        LimitsSet: LimitsSet,
        LimitsQueued: LimitsQueued,
        Halted: Halted,
        PausedSet: PausedSet,
        RoleSet: RoleSet,
        SinkQueued: SinkQueued,
        Moved: Moved,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Fill {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub trader: ContractAddress,
        pub is_buy: bool,
        pub usdc: u256,
        pub tokens: u256,
        pub fee: u256,
        pub price: u256,
        pub anchor: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Listed {
        #[key]
        pub token: ContractAddress,
        pub decimals: u8,
        pub anchor: u256,
    }
    #[derive(Drop, starknet::Event)]
    pub struct LimitsSet {
        #[key]
        pub token: ContractAddress,
        pub limits: Limits,
    }
    #[derive(Drop, starknet::Event)]
    pub struct LimitsQueued {
        #[key]
        pub token: ContractAddress,
        pub limits: Limits,
        pub eta: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Halted {
        #[key]
        pub token: ContractAddress,
        pub halted: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct PausedSet {
        pub paused: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct RoleSet {
        pub role: felt252,
        pub who: felt252,
    }
    #[derive(Drop, starknet::Event)]
    pub struct SinkQueued {
        pub sink: ContractAddress,
        pub eta: u64,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Moved {
        #[key]
        pub token: ContractAddress,
        pub to: ContractAddress,
        pub amount: u256,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState, owner: ContractAddress, usdc: ContractAddress, signer: EthAddress, guardian: ContractAddress,
        keeper: ContractAddress, fee_recipient: ContractAddress, sink: ContractAddress,
    ) {
        assert(!usdc.is_zero() && !fee_recipient.is_zero() && !sink.is_zero(), 'zero address');
        let s: felt252 = signer.into();
        assert(s != 0, 'zero signer');
        self.ownable.initializer(owner);
        self.usdc.write(usdc);
        self.signer.write(signer);
        self.guardian.write(guardian);
        self.keeper.write(keeper);
        self.fee_recipient.write(fee_recipient);
        self.sink.write(sink);
    }

    fn loosens(cur: Limits, new: Limits) -> bool {
        new.buy_cap > cur.buy_cap || new.buy_per_sec > cur.buy_per_sec || new.sell_cap > cur.sell_cap
            || new.sell_per_sec > cur.sell_per_sec || new.max_tx > cur.max_tx
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn _guard(self: @ContractState) {
            let c = get_caller_address();
            assert(c == self.guardian.read() || c == self.ownable.owner(), 'not guardian');
        }

        /// The signed price, checked: signer, window, band against the trailed anchor. Returns (price, new anchor).
        fn _price(ref self: ContractState, token: ContractAddress, st: Stock, p: SignedPrice) -> (u256, u256) {
            let now = get_block_timestamp();
            assert(p.price > 0, 'BadPrice: zero');
            assert(now >= p.issued_at && now <= p.expiry, 'BadPrice: expired');
            assert(p.expiry - p.issued_at <= MAX_PRICE_TTL, 'BadPrice: ttl');
            let d = price_digest_for(get_tx_info().unbox().chain_id, get_contract_address(), token, p.price, p.issued_at, p.expiry);
            let v = if p.v >= 27 { p.v } else { p.v + 27 };
            assert(v == 27 || v == 28, 'BadPrice: signer');
            assert(is_eth_signature_valid(d, signature_from_vrs(v, p.r, p.s), self.signer.read()).is_ok(), 'BadPrice: signer');
            // a price signed before the anchor's last move can't drag it back
            let elapsed = if now > st.anchor_at { now - st.anchor_at } else { 0 };
            let anchor = trail(st.anchor, p.price, elapsed, st.max_drift_bps_day);
            assert(in_band(anchor, p.price, st.band_bps), 'BadPrice: band');
            (p.price, anchor)
        }

        fn _open(self: @ContractState, token: ContractAddress) -> Stock {
            assert(!self.paused.read(), 'Paused');
            let st = self.stock.read(token);
            assert(st.listed, 'not listed');
            assert(!st.halted, 'halted');
            st
        }

        fn _take(ref self: ContractState, token: ContractAddress, is_buy: bool, usdc: u256) {
            let lim = self.limits.read(token);
            assert(usdc <= lim.max_tx.into(), 'RateLimit: trade');
            let now = get_block_timestamp();
            let b = refill(if is_buy { self.buy_bucket.read(token) } else { self.sell_bucket.read(token) }, now);
            let amt: u128 = usdc.try_into().expect('RateLimit: trade');
            assert(amt <= b.level, 'RateLimit: window');
            let nb = Bucket { cap: b.cap, per_sec: b.per_sec, level: b.level - amt, at: now };
            if is_buy { self.buy_bucket.write(token, nb) } else { self.sell_bucket.write(token, nb) }
        }

        fn _set_limits(ref self: ContractState, token: ContractAddress, l: Limits) {
            let now = get_block_timestamp();
            self.limits.write(token, l);
            // keep what's left, capped to the new capacity
            let b = refill(self.buy_bucket.read(token), now);
            self.buy_bucket.write(token, Bucket { cap: l.buy_cap, per_sec: l.buy_per_sec, level: if b.level > l.buy_cap { l.buy_cap } else { b.level }, at: now });
            let s = refill(self.sell_bucket.read(token), now);
            self.sell_bucket.write(token, Bucket { cap: l.sell_cap, per_sec: l.sell_per_sec, level: if s.level > l.sell_cap { l.sell_cap } else { s.level }, at: now });
            self.pending_eta.write(token, 0);
            self.emit(LimitsSet { token, limits: l });
        }
    }

    #[abi(embed_v0)]
    impl DeskImpl of super::IUniStockDesk<ContractState> {
        fn buy(ref self: ContractState, token: ContractAddress, usdc_in: u256, min_out: u256, p: SignedPrice) -> u256 {
            self.reentrancy.start();
            let st = self._open(token);
            assert(usdc_in > 0, 'zero amount');
            let (price, anchor) = self._price(token, st, p);
            let (out, fee) = buy_math(usdc_in, price, st.decimals, st.spread_bps);
            assert(out > 0, 'zero out');
            assert(out >= min_out, 'Slippage');
            let me = get_contract_address();
            let t = IERC20Dispatcher { contract_address: token };
            assert(t.balance_of(me) >= out, 'Reserve: low');
            self._take(token, true, usdc_in);
            self.stock.write(token, Stock { anchor, anchor_at: get_block_timestamp(), ..st });
            let trader = get_caller_address();
            let u = IERC20Dispatcher { contract_address: self.usdc.read() };
            assert(u.transfer_from(trader, me, usdc_in), 'usdc in');
            if fee > 0 {
                assert(u.transfer(self.fee_recipient.read(), fee), 'fee');
            }
            assert(t.transfer(trader, out), 'token out');
            self.emit(Fill { token, trader, is_buy: true, usdc: usdc_in, tokens: out, fee, price, anchor });
            self.reentrancy.end();
            out
        }

        fn sell(ref self: ContractState, token: ContractAddress, amount_in: u256, min_usdc: u256, p: SignedPrice) -> u256 {
            self.reentrancy.start();
            let st = self._open(token);
            assert(amount_in > 0, 'zero amount');
            let (price, anchor) = self._price(token, st, p);
            let (out, fee) = sell_math(amount_in, price, st.decimals, st.spread_bps);
            assert(out > 0, 'zero out');
            assert(out >= min_usdc, 'Slippage');
            let me = get_contract_address();
            let u = IERC20Dispatcher { contract_address: self.usdc.read() };
            assert(u.balance_of(me) >= out + fee, 'Reserve: low');
            self._take(token, false, out + fee);
            self.stock.write(token, Stock { anchor, anchor_at: get_block_timestamp(), ..st });
            let trader = get_caller_address();
            assert(IERC20Dispatcher { contract_address: token }.transfer_from(trader, me, amount_in), 'token in');
            if fee > 0 {
                assert(u.transfer(self.fee_recipient.read(), fee), 'fee');
            }
            assert(u.transfer(trader, out), 'usdc out');
            self.emit(Fill { token, trader, is_buy: false, usdc: out, tokens: amount_in, fee, price, anchor });
            self.reentrancy.end();
            out
        }

        fn quote_buy(self: @ContractState, token: ContractAddress, usdc_in: u256, price: u256) -> (u256, u256) {
            let st = self.stock.read(token);
            assert(st.listed && price > 0, 'not listed');
            buy_math(usdc_in, price, st.decimals, st.spread_bps)
        }
        fn quote_sell(self: @ContractState, token: ContractAddress, amount_in: u256, price: u256) -> (u256, u256) {
            let st = self.stock.read(token);
            assert(st.listed && price > 0, 'not listed');
            sell_math(amount_in, price, st.decimals, st.spread_bps)
        }
        fn price_digest(self: @ContractState, token: ContractAddress, price: u256, issued_at: u64, expiry: u64) -> u256 {
            price_digest_for(get_tx_info().unbox().chain_id, get_contract_address(), token, price, issued_at, expiry)
        }
        fn stock(self: @ContractState, token: ContractAddress) -> Stock {
            self.stock.read(token)
        }
        fn limits(self: @ContractState, token: ContractAddress) -> Limits {
            self.limits.read(token)
        }
        fn pending_limits(self: @ContractState, token: ContractAddress) -> (Limits, u64) {
            (self.pending.read(token), self.pending_eta.read(token))
        }
        /// USDC that can trade right now: (buy room, sell room), each also capped by the per-trade limit.
        fn room(self: @ContractState, token: ContractAddress) -> (u128, u128) {
            let now = get_block_timestamp();
            let m = self.limits.read(token).max_tx;
            let b = refill(self.buy_bucket.read(token), now).level;
            let s = refill(self.sell_bucket.read(token), now).level;
            (if b > m { m } else { b }, if s > m { m } else { s })
        }
        fn stocks(self: @ContractState) -> Array<ContractAddress> {
            let mut out = array![];
            let n = self.list.len();
            let mut i = 0;
            while i < n {
                out.append(self.list.at(i).read());
                i += 1;
            }
            out
        }
        fn usdc(self: @ContractState) -> ContractAddress {
            self.usdc.read()
        }
        fn signer(self: @ContractState) -> EthAddress {
            self.signer.read()
        }
        fn guardian(self: @ContractState) -> ContractAddress {
            self.guardian.read()
        }
        fn keeper(self: @ContractState) -> ContractAddress {
            self.keeper.read()
        }
        fn fee_recipient(self: @ContractState) -> ContractAddress {
            self.fee_recipient.read()
        }
        fn sink(self: @ContractState) -> ContractAddress {
            self.sink.read()
        }
        fn pending_sink(self: @ContractState) -> (ContractAddress, u64) {
            (self.pending_sink.read(), self.pending_sink_eta.read())
        }
        fn paused(self: @ContractState) -> bool {
            self.paused.read()
        }

        fn list_stock(
            ref self: ContractState, token: ContractAddress, decimals: u8, anchor: u256, spread_bps: u16, band_bps: u16,
            max_drift_bps_day: u16, limits: Limits,
        ) {
            self.ownable.assert_only_owner();
            assert(!token.is_zero() && token != self.usdc.read(), 'bad token');
            let cur = self.stock.read(token);
            // once only: re-listing would skip the loosening delay
            assert(!cur.listed && cur.anchor == 0, 'already listed');
            assert(anchor > 0 && decimals <= 36, 'bad stock');
            assert(spread_bps <= MAX_SPREAD_BPS, 'spread too high');
            assert(band_bps > 0 && band_bps <= MAX_BAND_BPS, 'bad band');
            assert(max_drift_bps_day <= MAX_DRIFT_BPS_DAY, 'bad drift');
            self.stock.write(token, Stock { listed: true, halted: false, decimals, spread_bps, band_bps, max_drift_bps_day, anchor, anchor_at: get_block_timestamp() });
            self.list.push(token);
            self._set_limits(token, limits);
            // a new listing opens with full buckets (later changes keep what's left)
            let now = get_block_timestamp();
            self.buy_bucket.write(token, Bucket { cap: limits.buy_cap, per_sec: limits.buy_per_sec, level: limits.buy_cap, at: now });
            self.sell_bucket.write(token, Bucket { cap: limits.sell_cap, per_sec: limits.sell_per_sec, level: limits.sell_cap, at: now });
            self.emit(Listed { token, decimals, anchor });
        }
        fn set_spread(ref self: ContractState, token: ContractAddress, spread_bps: u16) {
            self.ownable.assert_only_owner();
            let st = self.stock.read(token);
            assert(st.listed, 'not listed');
            assert(spread_bps <= MAX_SPREAD_BPS, 'spread too high');
            self.stock.write(token, Stock { spread_bps, ..st });
        }
        fn set_band(ref self: ContractState, token: ContractAddress, band_bps: u16, max_drift_bps_day: u16) {
            self.ownable.assert_only_owner();
            let st = self.stock.read(token);
            assert(st.listed, 'not listed');
            // only narrower: a wider band or a faster drift is a new listing's decision
            assert(band_bps > 0 && band_bps <= st.band_bps, 'bad band');
            assert(max_drift_bps_day <= st.max_drift_bps_day, 'bad drift');
            self.stock.write(token, Stock { band_bps, max_drift_bps_day, ..st });
        }
        fn set_limits(ref self: ContractState, token: ContractAddress, limits: Limits) {
            self.ownable.assert_only_owner();
            assert(self.stock.read(token).listed, 'not listed');
            if loosens(self.limits.read(token), limits) {
                let eta = get_block_timestamp() + LOOSEN_DELAY;
                self.pending.write(token, limits);
                self.pending_eta.write(token, eta);
                self.emit(LimitsQueued { token, limits, eta });
            } else {
                self._set_limits(token, limits);
            }
        }
        fn apply_limits(ref self: ContractState, token: ContractAddress) {
            let eta = self.pending_eta.read(token);
            assert(eta != 0 && get_block_timestamp() >= eta, 'not yet');
            self._set_limits(token, self.pending.read(token));
        }
        fn halt(ref self: ContractState, token: ContractAddress) {
            self._guard();
            let st = self.stock.read(token);
            assert(st.listed, 'not listed');
            self.stock.write(token, Stock { halted: true, ..st });
            self.emit(Halted { token, halted: true });
        }
        fn resume(ref self: ContractState, token: ContractAddress) {
            self.ownable.assert_only_owner();
            let st = self.stock.read(token);
            assert(st.listed, 'not listed');
            self.stock.write(token, Stock { halted: false, ..st });
            self.emit(Halted { token, halted: false });
        }
        fn pause(ref self: ContractState) {
            self._guard();
            self.paused.write(true);
            self.emit(PausedSet { paused: true });
        }
        fn unpause(ref self: ContractState) {
            self.ownable.assert_only_owner();
            self.paused.write(false);
            self.emit(PausedSet { paused: false });
        }
        fn set_signer(ref self: ContractState, signer: EthAddress) {
            self.ownable.assert_only_owner();
            let s: felt252 = signer.into();
            assert(s != 0, 'zero signer');
            self.signer.write(signer);
            self.emit(RoleSet { role: 'signer', who: s });
        }
        fn set_guardian(ref self: ContractState, guardian: ContractAddress) {
            self.ownable.assert_only_owner();
            self.guardian.write(guardian);
            self.emit(RoleSet { role: 'guardian', who: guardian.into() });
        }
        fn set_keeper(ref self: ContractState, keeper: ContractAddress) {
            self.ownable.assert_only_owner();
            self.keeper.write(keeper);
            self.emit(RoleSet { role: 'keeper', who: keeper.into() });
        }
        fn set_fee_recipient(ref self: ContractState, to: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(!to.is_zero(), 'zero address');
            self.fee_recipient.write(to);
            self.emit(RoleSet { role: 'fee', who: to.into() });
        }
        fn propose_sink(ref self: ContractState, sink: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(!sink.is_zero(), 'zero address');
            let eta = get_block_timestamp() + LOOSEN_DELAY;
            self.pending_sink.write(sink);
            self.pending_sink_eta.write(eta);
            self.emit(SinkQueued { sink, eta });
        }
        fn apply_sink(ref self: ContractState) {
            let eta = self.pending_sink_eta.read();
            assert(eta != 0 && get_block_timestamp() >= eta, 'not yet');
            let s = self.pending_sink.read();
            self.sink.write(s);
            self.pending_sink_eta.write(0);
            self.emit(RoleSet { role: 'sink', who: s.into() });
        }
        fn sweep(ref self: ContractState, token: ContractAddress, amount: u256) {
            let c = get_caller_address();
            assert(c == self.keeper.read() || c == self.ownable.owner(), 'not keeper');
            let to = self.sink.read();
            assert(IERC20Dispatcher { contract_address: token }.transfer(to, amount), 'sweep');
            self.emit(Moved { token, to, amount });
        }
        fn withdraw(ref self: ContractState, token: ContractAddress, amount: u256, to: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(!to.is_zero(), 'zero address');
            assert(IERC20Dispatcher { contract_address: token }.transfer(to, amount), 'withdraw');
            self.emit(Moved { token, to, amount });
        }
    }
}
