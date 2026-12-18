// UniOracleExtension v3: a multi-chain token's Starknet market, moving exactly as its home pool on Arc does. Same rules
// and push format as the EVM UniOracleHook v3 (launchpad/contracts/src/crosschain/UniOracleHook.sol), so one keeper
// drives both. Two ways in, ONE inventory, one fill sequence, the same caps, staleness and pause:
//
// B, the exact path (`trade`, `quote`): every UniPad trade and the keeper. The keeper pushes Arc's pool state
//   (sqrtPrice, tick, active liquidity), its shape (`push_layout`: tick-bitmap words + each initialized tick's
//   liquidityNet), its fee hook's bps (`push_fees`) and STRK's price in Arc's quote units (`rate`). A trade is converted
//   to Arc's quote at `rate` (rounding against the trader), run through Uniswap v4's own swap loop (src/v4math.cairo:
//   v4-core's MIT SwapMath / SqrtPriceMath / TickMath / TickBitmap, differential-tested against v4's Solidity) on that
//   state with LP fee 0, then charged ArcDynFeeHook's fee (platform + creator bps, each floored, on the unspecified
//   side). Output and new price are what the same swap does on Arc, to the wei of Arc's units.
//
// A, the aggregator path: the Ekubo pool (copy/STRK, this contract as extension) that Ekubo's router and AVNU can reach.
//   Its one position is Arc's live state converted to STRK (price at `rate`, liquidity L·sqrt(k)) and scaled by (1 - f_A)
//   where f_A is the pool fee: inside Arc's current liquidity range Ekubo's fee-off-input curve then tracks Arc's
//   price path exactly. A is NOT exact (Ekubo's math is not v4's) and is never better than B: every A fill is checked
//   against B's output for the same input (refused 'Spread' if better), the pool fee must be >= Arc's side fee + the
//   configured spread, a fill that leaves Arc's range or the position's range is refused ('TooLarge: edge'), and after
//   any B fill A waits for the next push to be re-synced.
//
// This chain's own fee (one model with the Robinhood hook): the creator picks an EXTRA on top of Arc's fee per side
// and a creator/platform split at launch. Arc's fee always applies (the floor); the extra is capped at trade time to
// 10% minus Arc's side, so Arc's side + the extra never pass 10% even if Arc's fee later rises. The extra is always
// taken in STRK (off a buy's input before Arc's swap, off a sell's output; exact-out grosses up), rounded against the
// trader, and paid out at fill time on both paths (A pays it from the STRK held here; A's pool fee, which must cover
// Arc's side + the extra + spread, accrues to this contract). Settable until the first fill, then the owner can only
// lower it. Arc's fee is unchanged by it.
//
// Every fill (A or B) records its Arc swap (`home_swap`: zeroForOne, signed amountSpecified) for the keeper to replay
// 1:1 on Arc; a push names the last fill already in Arc's state (`mirrored`) and the later ones are replayed here on
// top of it in full (else the push reverts). Refused, never partial: paused, stale, 32 fills ahead of Arc ('lag'), past
// the pushed words ('depth'), fill / window caps, dust under min_fill_quote, the trader's own limit, no inventory.
// Inventory: anyone deposits; keeper or owner withdraws, always to `treasury`. No LPs: nobody else opens a pool with
// this extension or adds liquidity to it.
use starknet::ContractAddress;
use super::ekubo::{Bounds, PoolKey, i129};

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Limits {
    pub min_fill_quote: u128, // the smallest fill, in STRK (so the lag slots can't be filled with dust)
    pub max_fill_tokens: u128,
    pub max_fill_quote: u128,
    pub window_tokens_out: u128,
    pub window_quote_out: u128,
    pub window: u32, // seconds
    pub max_age: u32, // seconds a pushed state stays usable
    pub a_spread_bps: u16, // path A's pool fee must exceed Arc's side fee by at least this
    pub reach_ticks: u32, // path A's position range either side of the price (Ekubo ticks)
}

/// Arc's pool as pushed, with every fill up to `mirrored` already in it.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Home {
    pub sqrt_price_x96: u256,
    pub tick: i32,
    pub liquidity: u128,
    pub mirrored: u64,
    pub pushed_at: u64,
    pub epoch: u64,
}

/// What trades here price against: Arc + the fills since `mirrored`.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Live {
    pub sqrt_price_x96: u256,
    pub tick: i32,
    pub liquidity: u128,
}

/// Arc's pool shape for one layout epoch.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Layout {
    pub tick_spacing: i32,
    pub token_is0: bool, // the token is currency0 of ARC's pool
    pub word_low: i16,
    pub word_high: i16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct Fees {
    pub platform_buy_bps: u16,
    pub creator_buy_bps: u16,
    pub platform_sell_bps: u16,
    pub creator_sell_bps: u16,
}

/// A fill's swap on Arc: what the keeper replays there and a push replays here. amount_specified < 0: exact in.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct HomeSwap {
    pub zero_for_one: bool,
    pub amount_specified: i128,
}

/// The creator's fee on THIS chain, ON TOP of Arc's (chosen at launch; capped so Arc's side + it <= 10%). Taken in STRK
/// and paid out at fill time: `creator_share_bps` of it to the creator, the rest to the platform.
#[derive(Copy, Drop, Serde, PartialEq, Debug, starknet::Store)]
pub struct ExtraFees {
    pub buy_bps: u16,
    pub sell_bps: u16,
    pub creator_share_bps: u16,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct Trade {
    pub amount_in: u256, // here: STRK on buys, tokens on sells
    pub amount_out: u256,
    pub home_fee: u256, // Arc's fee, in Arc units of the unspecified side
    pub home_zero_for_one: bool,
    pub home_amount_specified: i128,
    pub home_other: u256, // Arc's other side for the trader, fee included: net out (exact in) or total in (exact out)
    pub next: Live,
    pub extra_fee: u256, // this chain's extra fee, in STRK
}

#[starknet::interface]
pub trait IUniOracleExtension<T> {
    // push (pusher only)
    fn push_layout(
        ref self: T, tick_spacing: i32, token_is0: bool, word_low: i16, word_high: i16, words: Span<i16>, bits: Span<u256>,
        ticks: Span<i32>, nets: Span<i128>,
    );
    fn push_fees(ref self: T, platform_buy_bps: u16, creator_buy_bps: u16, platform_sell_bps: u16, creator_sell_bps: u16);
    fn push_price(ref self: T, sqrt_price_x96: u256, tick: i32, liquidity: u128, mirrored: u64, rate: u256, sync_a: bool);
    // path B
    fn trade(ref self: T, is_buy: bool, exact_in: bool, amount: u256, limit: u256, recipient: ContractAddress) -> (u256, u256);
    fn quote(self: @T, is_buy: bool, exact_in: bool, amount: u256) -> Trade;
    // this chain's extra fee (creator-chosen at launch)
    fn set_extra_fees(ref self: T, buy_bps: u16, sell_bps: u16, creator_share_bps: u16, platform: ContractAddress, creator: ContractAddress);
    fn lower_extra_fees(ref self: T, buy_bps: u16, sell_bps: u16);
    fn set_fee_creator(ref self: T, creator: ContractAddress);
    fn set_fee_platform(ref self: T, platform: ContractAddress);
    fn extra_fees(self: @T) -> (ExtraFees, ContractAddress, ContractAddress); // (fees, platform, creator)
    // path A's pool
    fn open(ref self: T, fee_bps: u16, tick_spacing: u128, initial_tick: i129) -> PoolKey;
    // inventory + roles
    fn deposit(ref self: T, currency: ContractAddress, amount: u256);
    fn withdraw(ref self: T, currency: ContractAddress, amount: u256);
    fn pause(ref self: T);
    fn set_paused(ref self: T, paused: bool);
    fn set_roles(ref self: T, pusher: ContractAddress, keeper: ContractAddress, guardian: ContractAddress, treasury: ContractAddress);
    fn set_limits(ref self: T, limits: Limits);
    // views
    fn home(self: @T) -> Home;
    fn live(self: @T) -> Live;
    fn fees(self: @T) -> Fees;
    fn rate(self: @T) -> u256;
    fn epoch(self: @T) -> u64;
    fn layout_of(self: @T, epoch: u64) -> Layout;
    fn fills(self: @T) -> u64;
    fn home_swap(self: @T, id: u64) -> HomeSwap;
    fn a_synced(self: @T) -> bool;
    fn a_target(self: @T) -> (u256, u128);
    fn inventory(self: @T) -> (u256, u256);
    fn pool_key(self: @T) -> PoolKey;
    fn position(self: @T) -> (Bounds, u128);
    fn token(self: @T) -> ContractAddress;
    fn strk(self: @T) -> ContractAddress;
    fn core(self: @T) -> ContractAddress;
    fn roles(self: @T) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress);
    fn paused(self: @T) -> bool;
    fn limits(self: @T) -> Limits;
}

#[starknet::contract]
pub mod UniOracleExtension {
    use core::num::traits::{Sqrt, Zero};
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use starknet::storage::{Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess, StoragePointerWriteAccess};
    use starknet::{ContractAddress, get_block_timestamp, get_caller_address, get_contract_address};
    use super::super::ekubo::{
        Bounds, CallPoints, Delta, ICoreDispatcher, ICoreDispatcherTrait, PoolKey, SwapParameters, UpdatePositionParameters,
        i129, tick_i,
    };
    use super::super::v4math as M;
    use super::{ExtraFees, Fees, Home, HomeSwap, Layout, Limits, Live, Trade};

    component!(path: OwnableComponent, storage: ownable, event: OwnableEvent);

    #[abi(embed_v0)]
    impl OwnableTwoStepMixinImpl = OwnableComponent::OwnableTwoStepMixinImpl<ContractState>;
    impl OwnableInternalImpl = OwnableComponent::InternalImpl<ContractState>;

    const SALT: felt252 = 0;
    const ACT_RECENTER: felt252 = 'recenter';
    const ACT_PULL: felt252 = 'pull';
    const BPS: u256 = 10_000;
    const RATE_ONE: u256 = 1_000_000_000_000_000_000_000_000_000_000_000_000; // 1e36
    const MAX_PENDING: u64 = 32;
    // steps (bitmap words / initialized ticks crossed) one fill may take: a push replays up to MAX_PENDING fills and
    // must fit Starknet's per-transaction step limit (a review measured ~0.75M sierra gas per step)
    const MAX_STEPS: u32 = 16;
    const MAX_FEE_BPS_SIDE: u16 = 1_000; // Arc's fee hook caps each side at 10%
    const MIN_A_SPREAD_BPS: u16 = 5;
    const SYNC_TOL: u256 = 1_000_000; // path A's pool price must equal Arc-equivalent to 1 ppm after its own fills
    const MAX_TICK_E: i128 = 88722883; // Ekubo's tick bounds
    const TWO_32: u256 = 0x100000000;
    const TWO_64: u256 = 0x10000000000000000;
    const TWO_96: u256 = 0x1000000000000000000000000;
    const TWO_128: u256 = 0x100000000000000000000000000000000;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        ownable: OwnableComponent::Storage,
        core: ContractAddress,
        token: ContractAddress,
        strk: ContractAddress,
        pusher: ContractAddress,
        keeper: ContractAddress,
        guardian: ContractAddress,
        treasury: ContractAddress,
        paused: bool,
        limits: Limits,
        // Arc's pool, replicated
        home: Home,
        live: Live,
        fees: Fees,
        extra: ExtraFees,
        fee_platform: ContractAddress,
        fee_creator: ContractAddress,
        rate: u256,
        sqrt_k: u256, // sqrt(1e36 / rate) * 2^64: STRK-per-Arc-quote-unit conversion for path A
        epoch: u64,
        layout: Map<u64, Layout>,
        bitmap: Map<(u64, felt252), u256>,
        net: Map<(u64, felt252), i128>,
        // fills
        fills: u64,
        home_swap: Map<u64, HomeSwap>,
        window_at: u64,
        window_tokens: u128,
        window_quote: u128,
        // path A
        pool_key: PoolKey,
        pool_fee_bps: u16,
        opened: bool,
        a_synced: bool,
        pos_bounds: Bounds,
        pos_liquidity: u128,
        in_lock: bool,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        Fill: Fill,
        LayoutPushed: LayoutPushed,
        PricePushed: PricePushed,
        FeesPushed: FeesPushed,
        Inventory: Inventory,
        RolesSet: RolesSet,
        PausedSet: PausedSet,
        LimitsSet: LimitsSet,
        Opened: Opened,
        ExtraFeesSet: ExtraFeesSet,
    }

    /// One fill, for the keeper to replay on Arc: ids from 1, no gaps, either path (`path`: 0 = B exact, 1 = A Ekubo).
    /// home_amount_other: Arc's other side for the trader, fee included (the keeper's replay limit).
    #[derive(Drop, starknet::Event)]
    pub struct Fill {
        #[key]
        pub id: u64,
        #[key]
        pub taker: ContractAddress,
        pub is_buy: bool,
        pub amount_in: u256,
        pub amount_out: u256,
        pub home_fee: u256,
        pub mirrored: u64,
        pub home_zero_for_one: bool,
        pub home_amount_specified: i128,
        pub home_amount_other: u256,
        pub path: u8,
        pub extra_fee: u256, // this chain's extra fee (STRK), paid out at fill time
    }
    #[derive(Drop, starknet::Event)]
    pub struct LayoutPushed {
        pub epoch: u64,
        pub tick_spacing: i32,
        pub token_is0: bool,
        pub word_low: i16,
        pub word_high: i16,
        pub ticks: u32,
    }
    #[derive(Drop, starknet::Event)]
    pub struct PricePushed {
        pub sqrt_price_x96: u256,
        pub tick: i32,
        pub liquidity: u128,
        pub mirrored: u64,
        pub rate: u256,
        pub epoch: u64,
        pub a_synced: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct FeesPushed {
        pub platform_buy_bps: u16,
        pub creator_buy_bps: u16,
        pub platform_sell_bps: u16,
        pub creator_sell_bps: u16,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Inventory {
        #[key]
        pub currency: ContractAddress,
        pub amount: u256,
        pub deposit: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct RolesSet {
        pub pusher: ContractAddress,
        pub keeper: ContractAddress,
        pub guardian: ContractAddress,
        pub treasury: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct PausedSet {
        pub paused: bool,
    }
    #[derive(Drop, starknet::Event)]
    pub struct LimitsSet {
        pub limits: Limits,
    }
    #[derive(Drop, starknet::Event)]
    pub struct ExtraFeesSet {
        pub extra: ExtraFees,
        pub platform: ContractAddress,
        pub creator: ContractAddress,
    }
    #[derive(Drop, starknet::Event)]
    pub struct Opened {
        pub pool_key: PoolKey,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        core: ContractAddress,
        token: ContractAddress,
        strk: ContractAddress,
        owner: ContractAddress,
        pusher: ContractAddress,
        keeper: ContractAddress,
        guardian: ContractAddress,
        treasury: ContractAddress,
        limits: Limits,
        extra: ExtraFees,
        fee_platform: ContractAddress,
        fee_creator: ContractAddress,
    ) {
        assert(!core.is_zero() && !token.is_zero() && !strk.is_zero(), 'BadAmount');
        assert(token != strk, 'BadAmount');
        self.ownable.initializer(owner);
        self.core.write(core);
        self.token.write(token);
        self.strk.write(strk);
        self._set_roles(pusher, keeper, guardian, treasury);
        self._set_limits(limits);
        self._set_extra_fees(extra, fee_platform, fee_creator);
        ICoreDispatcher { contract_address: core }
            .set_call_points(
                CallPoints {
                    before_initialize_pool: true,
                    after_initialize_pool: false,
                    before_swap: true,
                    after_swap: true,
                    before_update_position: true,
                    after_update_position: false,
                    before_collect_fees: false,
                    after_collect_fees: false,
                },
            );
    }

    #[abi(embed_v0)]
    impl ExtImpl of super::IUniOracleExtension<ContractState> {
        // ───────────────────────────── the push ─────────────────────────────

        /// Arc's pool shape: tick spacing, which side the token is, its tick-bitmap words over [word_low, word_high]
        /// (`words[i]` holds `bits[i]`; unlisted words in range are empty) and each initialized tick's liquidityNet.
        /// Starts a new epoch; takes effect with the next `push_price`.
        fn push_layout(
            ref self: ContractState,
            tick_spacing: i32,
            token_is0: bool,
            word_low: i16,
            word_high: i16,
            words: Span<i16>,
            bits: Span<u256>,
            ticks: Span<i32>,
            nets: Span<i128>,
        ) {
            assert(get_caller_address() == self.pusher.read(), 'NotAllowed');
            assert(tick_spacing > 0 && word_low <= word_high && words.len() == bits.len() && ticks.len() == nets.len(), 'BadAmount');
            let e = self.epoch.read() + 1;
            self.epoch.write(e);
            let mut i = 0;
            while i < words.len() {
                let w = *words.at(i);
                assert(w >= word_low && w <= word_high, 'BadAmount');
                self.bitmap.write((e, w.into()), *bits.at(i));
                i += 1;
            };
            let mut j = 0;
            while j < ticks.len() {
                let t = *ticks.at(j);
                assert(t % tick_spacing == 0, 'BadAmount');
                let (w, b) = M::position(M::compress(t, tick_spacing));
                // only initialized ticks carry a net
                assert(self.bitmap.read((e, w.into())) & M::pow2(b) != 0, 'BadAmount');
                self.net.write((e, t.into()), *nets.at(j));
                j += 1;
            };
            self.layout.write(e, Layout { tick_spacing, token_is0, word_low, word_high });
            self.emit(LayoutPushed { epoch: e, tick_spacing, token_is0, word_low, word_high, ticks: ticks.len() });
        }

        /// Arc's fee hook config (per-side platform + creator bps).
        fn push_fees(ref self: ContractState, platform_buy_bps: u16, creator_buy_bps: u16, platform_sell_bps: u16, creator_sell_bps: u16) {
            assert(get_caller_address() == self.pusher.read(), 'NotAllowed');
            assert(
                platform_buy_bps + creator_buy_bps <= MAX_FEE_BPS_SIDE && platform_sell_bps + creator_sell_bps <= MAX_FEE_BPS_SIDE,
                'BadAmount',
            );
            self.fees.write(Fees { platform_buy_bps, creator_buy_bps, platform_sell_bps, creator_sell_bps });
            self.emit(FeesPushed { platform_buy_bps, creator_buy_bps, platform_sell_bps, creator_sell_bps });
        }

        /// Arc's pool state with every fill up to `mirrored` in it, and `rate` (raw Arc quote per 1e18 fri of STRK,
        /// scaled 1e18). The fills after `mirrored` are replayed on it in full. `sync_a`: rebuild path A's Ekubo
        /// position at the new state (false leaves A paused until a push that syncs it, e.g. if inventory is short).
        fn push_price(ref self: ContractState, sqrt_price_x96: u256, tick: i32, liquidity: u128, mirrored: u64, rate: u256, sync_a: bool) {
            assert(get_caller_address() == self.pusher.read(), 'NotAllowed');
            let fills = self.fills.read();
            let epoch = self.epoch.read();
            assert(mirrored <= fills && mirrored >= self.home.read().mirrored && rate > 0 && epoch > 0, 'BadAmount');
            assert(sqrt_price_x96 >= M::MIN_SQRT_PRICE && sqrt_price_x96 < M::MAX_SQRT_PRICE, 'BadAmount');
            self.home.write(Home { sqrt_price_x96, tick, liquidity, mirrored, pushed_at: get_block_timestamp(), epoch });
            self.rate.write(rate);
            self.sqrt_k.write(((RATE_ONE * TWO_128) / rate).sqrt().into());
            let mut s = Live { sqrt_price_x96, tick, liquidity };
            let mut id = mirrored + 1;
            // one step budget for the whole replay, not MAX_STEPS per fill: a fill that took <= MAX_STEPS on the old
            // state may need more on Arc's newer one (moved price, changed liquidity); a per-fill cap here would revert
            // the push until that fill is mirrored (review finding). Same worst case: MAX_PENDING * MAX_STEPS steps.
            let mut budget: u32 = MAX_PENDING.try_into().unwrap() * MAX_STEPS;
            while id <= fills {
                let h = self.home_swap.read(id);
                let (exact_in, amount) = split(h.amount_specified);
                // in full or the push is refused: a short replay would leave this state behind where Arc lands
                let (n, _, _, used) = self._simulate_steps(s, h.zero_for_one, exact_in, amount, true, budget);
                budget -= used;
                s = n;
                id += 1;
            };
            self.live.write(s);
            let mut synced = false;
            if sync_a && self.opened.read() {
                let (target, lpos) = self._a_target(s);
                if lpos > 0 {
                    self._lock(ACT_RECENTER, target, lpos);
                    synced = true;
                }
            }
            self.a_synced.write(synced);
            self.emit(PricePushed { sqrt_price_x96, tick, liquidity, mirrored, rate, epoch, a_synced: synced });
        }

        // ───────────────────────────── path B: exact ─────────────────────────────

        /// Trade at exactly Arc's swap: `limit` = min out (exact in) or max in (exact out). The caller pays by
        /// allowance (approve this contract first); `recipient` gets the output. Returns (amount in, amount out).
        fn trade(ref self: ContractState, is_buy: bool, exact_in: bool, amount: u256, limit: u256, recipient: ContractAddress) -> (u256, u256) {
            self._gate();
            let t = self._trade(is_buy, exact_in, amount, true);
            if exact_in {
                assert(t.amount_out >= limit, 'PriceLimit');
            } else {
                assert(t.amount_in <= limit, 'PriceLimit');
            }
            self._checks(is_buy, t.amount_in, t.amount_out);
            let (tin, tout) = if is_buy { (self.strk.read(), self.token.read()) } else { (self.token.read(), self.strk.read()) };
            let me = get_contract_address();
            let taker = get_caller_address();
            assert(IERC20Dispatcher { contract_address: tin }.transfer_from(taker, me, t.amount_in), 'BadAmount');
            // one inventory: if the idle side is short, path A's position comes back first (A then waits for a push)
            let out = IERC20Dispatcher { contract_address: tout };
            // the extra leaves in STRK: on a sell (STRK out) count it in what must be on hand
            let need = if is_buy { t.amount_out } else { t.amount_out + t.extra_fee };
            if out.balance_of(me) < need && self.pos_liquidity.read() > 0 {
                self._lock(ACT_PULL, 0, 0);
            }
            assert(out.balance_of(me) >= need, 'NoInventory');
            assert(out.transfer(recipient, t.amount_out), 'NoInventory');
            self._pay_extra(t.extra_fee);
            self.live.write(t.next);
            self.a_synced.write(false); // A's pool no longer matches: re-synced by the next push
            self._record(taker, is_buy, t, 0);
            (t.amount_in, t.amount_out)
        }

        /// What `trade` gives now (refuses while paused or stale: never a quote the market wouldn't fill).
        fn quote(self: @ContractState, is_buy: bool, exact_in: bool, amount: u256) -> Trade {
            self._gate();
            self._trade(is_buy, exact_in, amount, true)
        }

        /// The launch's choice, settable by the owner until the first fill.
        fn set_extra_fees(
            ref self: ContractState, buy_bps: u16, sell_bps: u16, creator_share_bps: u16, platform: ContractAddress, creator: ContractAddress,
        ) {
            self.ownable.assert_only_owner();
            assert(self.fills.read() == 0, 'NotAllowed');
            self._set_extra_fees(ExtraFees { buy_bps, sell_bps, creator_share_bps }, platform, creator);
        }

        /// After the first fill the owner can only LOWER it (never raise what the creator chose at launch).
        fn lower_extra_fees(ref self: ContractState, buy_bps: u16, sell_bps: u16) {
            self.ownable.assert_only_owner();
            let mut x = self.extra.read();
            assert(buy_bps <= x.buy_bps && sell_bps <= x.sell_bps, 'BadAmount');
            x.buy_bps = buy_bps;
            x.sell_bps = sell_bps;
            self.extra.write(x);
            self.emit(ExtraFeesSet { extra: x, platform: self.fee_platform.read(), creator: self.fee_creator.read() });
        }

        /// The creator moves their share's recipient.
        fn set_fee_creator(ref self: ContractState, creator: ContractAddress) {
            assert(get_caller_address() == self.fee_creator.read(), 'NotAllowed');
            assert(!creator.is_zero(), 'BadAmount');
            self.fee_creator.write(creator);
            self.emit(ExtraFeesSet { extra: self.extra.read(), platform: self.fee_platform.read(), creator });
        }

        fn set_fee_platform(ref self: ContractState, platform: ContractAddress) {
            self.ownable.assert_only_owner();
            assert(!platform.is_zero(), 'BadAmount');
            self.fee_platform.write(platform);
            self.emit(ExtraFeesSet { extra: self.extra.read(), platform, creator: self.fee_creator.read() });
        }

        fn extra_fees(self: @ContractState) -> (ExtraFees, ContractAddress, ContractAddress) {
            (self.extra.read(), self.fee_platform.read(), self.fee_creator.read())
        }

        // ───────────────────────────── path A: the Ekubo pool ─────────────────────────────

        /// The owner opens the token's one Ekubo pool (copy/STRK, this extension). `fee_bps` = path A's fee: it must
        /// cover Arc's side fees + the spread (checked on every A swap).
        fn open(ref self: ContractState, fee_bps: u16, tick_spacing: u128, initial_tick: i129) -> PoolKey {
            self.ownable.assert_only_owner();
            assert(!self.opened.read(), 'Opened');
            assert(fee_bps < 10_000, 'BadAmount');
            let (t, s) = (self.token.read(), self.strk.read());
            let tf: felt252 = t.into();
            let sf: felt252 = s.into();
            let tu: u256 = tf.into();
            let su: u256 = sf.into();
            let (token0, token1) = if tu < su { (t, s) } else { (s, t) };
            let fb: u256 = fee_bps.into();
            let fee: u128 = ((fb * TWO_128) / BPS).try_into().unwrap();
            let key = PoolKey { token0, token1, fee, tick_spacing, extension: get_contract_address() };
            self.pool_key.write(key);
            self.pool_fee_bps.write(fee_bps);
            self.opened.write(true);
            ICoreDispatcher { contract_address: self.core.read() }.initialize_pool(key, initial_tick);
            self.emit(Opened { pool_key: key });
            key
        }

        // ───────────────────────────── inventory (the keeper treasury's) ─────────────────────────────

        fn deposit(ref self: ContractState, currency: ContractAddress, amount: u256) {
            assert(currency == self.token.read() || currency == self.strk.read(), 'BadAmount');
            assert(
                IERC20Dispatcher { contract_address: currency }.transfer_from(get_caller_address(), get_contract_address(), amount),
                'BadAmount',
            );
            self.emit(Inventory { currency, amount, deposit: true });
        }

        /// Out to the treasury only (keeper or owner). Idle first; if short, A's position comes back (A waits for a push).
        fn withdraw(ref self: ContractState, currency: ContractAddress, amount: u256) {
            let c = get_caller_address();
            assert(c == self.keeper.read() || c == self.ownable.owner(), 'NotAllowed');
            let t = IERC20Dispatcher { contract_address: currency };
            if t.balance_of(get_contract_address()) < amount && self.pos_liquidity.read() > 0 {
                self._lock(ACT_PULL, 0, 0);
                self.a_synced.write(false);
            }
            assert(t.transfer(self.treasury.read(), amount), 'NoInventory');
            self.emit(Inventory { currency, amount, deposit: false });
        }

        fn pause(ref self: ContractState) {
            let c = get_caller_address();
            assert(c == self.guardian.read() || c == self.ownable.owner(), 'NotAllowed');
            self.paused.write(true);
            self.emit(PausedSet { paused: true });
        }

        fn set_paused(ref self: ContractState, paused: bool) {
            self.ownable.assert_only_owner();
            self.paused.write(paused);
            self.emit(PausedSet { paused });
        }

        fn set_roles(
            ref self: ContractState, pusher: ContractAddress, keeper: ContractAddress, guardian: ContractAddress, treasury: ContractAddress,
        ) {
            self.ownable.assert_only_owner();
            self._set_roles(pusher, keeper, guardian, treasury);
        }

        fn set_limits(ref self: ContractState, limits: Limits) {
            self.ownable.assert_only_owner();
            self._set_limits(limits);
        }

        fn home(self: @ContractState) -> Home { self.home.read() }
        fn live(self: @ContractState) -> Live { self.live.read() }
        fn fees(self: @ContractState) -> Fees { self.fees.read() }
        fn rate(self: @ContractState) -> u256 { self.rate.read() }
        fn epoch(self: @ContractState) -> u64 { self.epoch.read() }
        fn layout_of(self: @ContractState, epoch: u64) -> Layout { self.layout.read(epoch) }
        fn fills(self: @ContractState) -> u64 { self.fills.read() }
        fn home_swap(self: @ContractState, id: u64) -> HomeSwap { self.home_swap.read(id) }
        fn a_synced(self: @ContractState) -> bool { self.a_synced.read() }
        /// Path A's Ekubo price and position liquidity for the current live state.
        fn a_target(self: @ContractState) -> (u256, u128) { self._a_target(self.live.read()) }
        fn inventory(self: @ContractState) -> (u256, u256) {
            let me = get_contract_address();
            (
                IERC20Dispatcher { contract_address: self.token.read() }.balance_of(me),
                IERC20Dispatcher { contract_address: self.strk.read() }.balance_of(me),
            )
        }
        fn pool_key(self: @ContractState) -> PoolKey { self.pool_key.read() }
        fn position(self: @ContractState) -> (Bounds, u128) { (self.pos_bounds.read(), self.pos_liquidity.read()) }
        fn token(self: @ContractState) -> ContractAddress { self.token.read() }
        fn strk(self: @ContractState) -> ContractAddress { self.strk.read() }
        fn core(self: @ContractState) -> ContractAddress { self.core.read() }
        fn roles(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress, ContractAddress) {
            (self.pusher.read(), self.keeper.read(), self.guardian.read(), self.treasury.read())
        }
        fn paused(self: @ContractState) -> bool { self.paused.read() }
        fn limits(self: @ContractState) -> Limits { self.limits.read() }
    }

    /// Ekubo Core's call points for path A. Core skips them when this contract itself holds the lock.
    #[abi(embed_v0)]
    impl ExtensionImpl of super::super::ekubo::IExtension<ContractState> {
        fn before_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            self._only_core();
            assert(caller == get_contract_address(), 'OnlyExtension');
        }
        fn after_initialize_pool(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129) {
            assert(false, 'NotUsed');
        }

        fn before_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters) {
            self._only_core();
            assert(pool_key == self.pool_key.read(), 'WrongPool');
            self._gate();
            assert(self.a_synced.read(), 'StalePrice'); // a B fill or a withdraw since the last syncing push
            let f = self.fees.read();
            let (eb, es) = self._extra_bps();
            let buy = f.platform_buy_bps + f.creator_buy_bps + eb;
            let sell = f.platform_sell_bps + f.creator_sell_bps + es;
            let side = if buy > sell { buy } else { sell };
            assert(self.pool_fee_bps.read() >= side + self.limits.read().a_spread_bps, 'Spread');
        }

        fn after_swap(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: SwapParameters, delta: Delta) {
            self._only_core();
            let core = ICoreDispatcher { contract_address: self.core.read() };
            // never past the position's range (beyond it the pool is empty: the price would run to Ekubo's bound)
            let price = core.get_pool_price(pool_key);
            let t = tick_i(price.tick);
            let b = self.pos_bounds.read();
            assert(t >= tick_i(b.lower) - 1 && t <= tick_i(b.upper), 'TooLarge: edge');
            let token_is0_e = pool_key.token0 == self.token.read();
            let (dt, dq) = if token_is0_e { (delta.amount0, delta.amount1) } else { (delta.amount1, delta.amount0) };
            if dt.mag == 0 && dq.mag == 0 {
                return;
            }
            // exactly one side in and the other out, both non-zero
            assert(dt.mag > 0 && dq.mag > 0 && dt.sign != dq.sign, 'BadAmount');
            let is_buy = dt.sign; // copy tokens out of the pool, STRK in
            let (amount_in, amount_out): (u256, u256) = if is_buy { (dq.mag.into(), dt.mag.into()) } else { (dt.mag.into(), dq.mag.into()) };
            // A may never beat B: B's output for this input, this chain's extra included
            let with_extra = self._trade(is_buy, true, amount_in, true);
            assert(amount_out <= with_extra.amount_out, 'Spread');
            // Arc's swap for the WHOLE input (what the keeper replays, and where A's pool moved: its fee, not an extra
            // off the input, is what A charges)
            let b = self._trade(is_buy, true, amount_in, false);
            // A's pool must still sit on Arc's path (it leaves it only by crossing a liquidity change)
            let (target, _) = self._a_target(b.next);
            let diff = if price.sqrt_ratio > target { price.sqrt_ratio - target } else { target - price.sqrt_ratio };
            assert(diff * SYNC_TOL <= target, 'TooLarge: edge');
            self._checks(is_buy, amount_in, amount_out);
            self.live.write(b.next);
            // the record is Arc's swap of the whole input (what the keeper replays); this chain's extra is paid at fill
            // time like B's (creator share included), from the STRK held here: A's pool fee, which covers it (the
            // pool fee is at least Arc side + extra + spread), accrues to this contract's position
            self._pay_extra(with_extra.extra_fee);
            let rec = Trade { amount_in, amount_out, extra_fee: 0, ..b };
            self._record(caller, is_buy, rec, 1);
        }

        fn before_update_position(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters) {
            self._only_core();
            assert(false, 'OnlyExtension');
        }
        fn after_update_position(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, params: UpdatePositionParameters, delta: Delta) {
            assert(false, 'NotUsed');
        }
        fn before_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds) {
            assert(false, 'NotUsed');
        }
        fn after_collect_fees(ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, salt: felt252, bounds: Bounds, delta: Delta) {
            assert(false, 'NotUsed');
        }
    }

    /// Core calls back here while this contract holds the lock (path A's position).
    #[abi(embed_v0)]
    impl LockerImpl of super::super::ekubo::ILocker<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            self._only_core();
            assert(self.in_lock.read(), 'NotLocked');
            let mut d = data;
            let action: felt252 = Serde::deserialize(ref d).unwrap();
            let target: u256 = Serde::deserialize(ref d).unwrap();
            let liquidity: u128 = Serde::deserialize(ref d).unwrap();
            let core = ICoreDispatcher { contract_address: self.core.read() };
            let key = self.pool_key.read();
            let mut owe0: u256 = 0;
            let mut get0: u256 = 0;
            let mut owe1: u256 = 0;
            let mut get1: u256 = 0;
            // 1. the position out (fees first: Core won't burn a position with fees owed)
            let cur = self.pos_liquidity.read();
            if cur > 0 {
                let b = self.pos_bounds.read();
                let f = core.collect_fees(key, SALT, b);
                add(ref owe0, ref get0, f.amount0);
                add(ref owe1, ref get1, f.amount1);
                let r = core
                    .update_position(key, UpdatePositionParameters { salt: SALT, bounds: b, liquidity_delta: i129 { mag: cur, sign: true } });
                add(ref owe0, ref get0, r.amount0);
                add(ref owe1, ref get1, r.amount1);
                self.pos_liquidity.write(0);
            }
            if action == ACT_RECENTER {
                // 2. move the empty pool to the target price (no liquidity: nothing trades)
                let now = core.get_pool_price(key).sqrt_ratio;
                if now != target {
                    let up = target > now;
                    let s = core
                        .swap(key, SwapParameters { amount: i129 { mag: 1, sign: false }, is_token1: up, sqrt_ratio_limit: target, skip_ahead: 0 });
                    add(ref owe0, ref get0, s.amount0);
                    add(ref owe1, ref get1, s.amount1);
                }
                let price = core.get_pool_price(key);
                assert(price.sqrt_ratio == target, 'BadPrice');
                // 3. the position again over reach_ticks either side, on the tick grid
                let t = tick_i(price.tick);
                let reach: i128 = self.limits.read().reach_ticks.into();
                let s: i128 = key.tick_spacing.try_into().unwrap();
                let edge = (MAX_TICK_E / s) * s;
                let lo = max_i(floor_to(t - reach, s), -edge);
                let hi = min_i(floor_to(t + reach, s) + s, edge);
                let bounds = Bounds { lower: to_i129(lo), upper: to_i129(hi) };
                let a = core
                    .update_position(key, UpdatePositionParameters { salt: SALT, bounds, liquidity_delta: i129 { mag: liquidity, sign: false } });
                add(ref owe0, ref get0, a.amount0);
                add(ref owe1, ref get1, a.amount1);
                self.pos_bounds.write(bounds);
                self.pos_liquidity.write(liquidity);
            }
            self._settle(core, key.token0, owe0, get0);
            self._settle(core, key.token1, owe1, get1);
            array![].span()
        }
    }

    fn add(ref owe: u256, ref get: u256, d: i129) {
        if d.sign {
            get += d.mag.into();
        } else {
            owe += d.mag.into();
        }
    }
    fn floor_to(t: i128, s: i128) -> i128 {
        let q = t / s;
        if t < 0 && q * s != t { (q - 1) * s } else { q * s }
    }
    fn max_i(a: i128, b: i128) -> i128 { if a > b { a } else { b } }
    fn min_i(a: i128, b: i128) -> i128 { if a < b { a } else { b } }
    fn to_i129(t: i128) -> i129 {
        if t < 0 { i129 { mag: (-t).try_into().unwrap(), sign: true } } else { i129 { mag: t.try_into().unwrap(), sign: false } }
    }
    /// (exact_in, magnitude) of a v4 amountSpecified (negative = exact in).
    fn split(a: i128) -> (bool, u256) {
        if a < 0 {
            let m: u128 = (-a).try_into().unwrap();
            (true, m.into())
        } else {
            let m: u128 = a.try_into().unwrap();
            (false, m.into())
        }
    }
    fn signed(exact_in: bool, m: u256) -> i128 {
        let v: u128 = m.try_into().expect('TooLarge: fill');
        let v: i128 = v.try_into().expect('TooLarge: fill');
        if exact_in { -v } else { v }
    }

    #[generate_trait]
    impl Internal of InternalTrait {
        fn _only_core(self: @ContractState) {
            assert(get_caller_address() == self.core.read(), 'NotCore');
        }

        /// paused / never pushed / stale / too far ahead of Arc
        fn _gate(self: @ContractState) {
            assert(!self.paused.read(), 'Paused');
            let h = self.home.read();
            assert(h.pushed_at > 0, 'NoPrice');
            let age: u64 = self.limits.read().max_age.into();
            assert(get_block_timestamp() <= h.pushed_at + age, 'StalePrice');
            assert(self.fills.read() - h.mirrored < MAX_PENDING, 'TooLarge: lag');
        }

        /// v4 Pool.swap's loop with LP fee 0 and the routers' limit (MIN+1 / MAX-1) on Arc's pushed state (the EVM
        /// hook's `_simulate` / `_step`), at most MAX_STEPS steps. `full`: revert unless the whole amount fills inside
        /// the pushed words within those steps (a bigger trade goes on Arc).
        /// Returns (new state, amount left, the unspecified side's magnitude: out for exact in, in for exact out).
        fn _simulate(self: @ContractState, start: Live, zero_for_one: bool, exact_in: bool, amount: u256, full: bool) -> (Live, u256, u256) {
            let (s, remaining, calculated, _) = self._simulate_steps(start, zero_for_one, exact_in, amount, full, MAX_STEPS);
            (s, remaining, calculated)
        }

        /// `_simulate` with an explicit step budget; also returns the steps used.
        fn _simulate_steps(
            self: @ContractState, start: Live, zero_for_one: bool, exact_in: bool, amount: u256, full: bool, max_steps: u32,
        ) -> (Live, u256, u256, u32) {
            let h = self.home.read();
            let c = self.layout.read(h.epoch);
            let limit = if zero_for_one { M::MIN_SQRT_PRICE + 1 } else { M::MAX_SQRT_PRICE - 1 };
            let mut s = start;
            let mut remaining = amount;
            let mut calculated: u256 = 0;
            let mut steps: u32 = 0;
            while remaining != 0 && s.sqrt_price_x96 != limit && steps < max_steps {
                steps += 1;
                // the word the lookup reads must be one Arc pushed
                let w = M::word_for(s.tick, c.tick_spacing, zero_for_one);
                if w < c.word_low || w > c.word_high {
                    break;
                }
                let begin = s.sqrt_price_x96;
                let word = self.bitmap.read((h.epoch, w.into()));
                let (mut tick_next, initialized) = M::next_in_word(word, s.tick, c.tick_spacing, zero_for_one);
                if tick_next <= M::MIN_TICK {
                    tick_next = M::MIN_TICK;
                }
                if tick_next >= M::MAX_TICK {
                    tick_next = M::MAX_TICK;
                }
                let sqrt_next = M::get_sqrt_price_at_tick(tick_next);
                let (np, ain, aout, fee) = M::compute_swap_step(
                    s.sqrt_price_x96, M::get_sqrt_price_target(zero_for_one, sqrt_next, limit), s.liquidity, remaining, exact_in, 0,
                );
                s.sqrt_price_x96 = np;
                if exact_in {
                    remaining -= ain + fee;
                    calculated += aout;
                } else {
                    remaining -= aout;
                    calculated += ain + fee;
                }
                if np == sqrt_next {
                    if initialized {
                        let mut net = self.net.read((h.epoch, tick_next.into()));
                        if zero_for_one {
                            net = -net;
                        }
                        s.liquidity = M::add_delta(s.liquidity, net);
                    }
                    s.tick = if zero_for_one { tick_next - 1 } else { tick_next };
                } else if np != begin {
                    s.tick = M::get_tick_at_sqrt_price(np);
                }
            };
            if full {
                assert(remaining == 0, 'TooLarge: depth');
            }
            (s, remaining, calculated, steps)
        }

        /// This chain's extra bps per side, capped at trade time to 10% minus Arc's pushed side fee, so Arc's side + the
        /// extra never pass 10% even if Arc's fee rises after launch (Arc's fee itself always applies: the floor).
        fn _extra_bps(self: @ContractState) -> (u16, u16) {
            let f = self.fees.read();
            let x = self.extra.read();
            let room = |arc: u16, want: u16| -> u16 {
                if arc >= MAX_FEE_BPS_SIDE {
                    0
                } else if want > MAX_FEE_BPS_SIDE - arc {
                    MAX_FEE_BPS_SIDE - arc
                } else {
                    want
                }
            };
            (room(f.platform_buy_bps + f.creator_buy_bps, x.buy_bps), room(f.platform_sell_bps + f.creator_sell_bps, x.sell_bps))
        }

        fn _set_extra_fees(ref self: ContractState, extra: ExtraFees, platform: ContractAddress, creator: ContractAddress) {
            assert(extra.buy_bps <= MAX_FEE_BPS_SIDE && extra.sell_bps <= MAX_FEE_BPS_SIDE && extra.creator_share_bps <= 10_000, 'BadAmount');
            assert(!platform.is_zero() && !creator.is_zero(), 'BadAmount');
            self.extra.write(extra);
            self.fee_platform.write(platform);
            self.fee_creator.write(creator);
            self.emit(ExtraFeesSet { extra, platform, creator });
        }

        /// Pay this chain's extra fee (STRK) out at fill time: the creator's share, the rest to the platform.
        fn _pay_extra(ref self: ContractState, amount: u256) {
            if amount == 0 {
                return;
            }
            let share: u256 = self.extra.read().creator_share_bps.into();
            let to_creator = (amount * share) / BPS;
            let t = IERC20Dispatcher { contract_address: self.strk.read() };
            if to_creator > 0 {
                assert(t.transfer(self.fee_creator.read(), to_creator), 'NoInventory');
            }
            if amount - to_creator > 0 {
                assert(t.transfer(self.fee_platform.read(), amount - to_creator), 'NoInventory');
            }
        }

        /// Arc's fee hook on `gross` (the unspecified side): platform and creator parts, each floored.
        fn _home_fee(self: @ContractState, gross: u256, is_buy: bool) -> u256 {
            let f = self.fees.read();
            let (p, k): (u256, u256) = if is_buy {
                (f.platform_buy_bps.into(), f.creator_buy_bps.into())
            } else {
                (f.platform_sell_bps.into(), f.creator_sell_bps.into())
            };
            (gross * p) / BPS + (gross * k) / BPS
        }

        /// The fill a trade gets: Arc's swap for it (in Arc's quote at `rate`) plus Arc's fee. The STRK conversion
        /// rounds against the trader (as the EVM hook's `_trade`).
        /// `with_extra`: charge this chain's extra (B's fills); path A records Arc's swap without it.
        fn _trade(self: @ContractState, is_buy: bool, exact_in: bool, spec: u256, with_extra: bool) -> Trade {
            let r = self.rate.read();
            let token_is0 = self.layout.read(self.home.read().epoch).token_is0;
            let zfo = if is_buy { !token_is0 } else { token_is0 };
            let live = self.live.read();
            let mut t = Trade {
                amount_in: 0, amount_out: 0, home_fee: 0, home_zero_for_one: zfo, home_amount_specified: 0, home_other: 0, next: live,
                extra_fee: 0,
            };
            let (eb, es) = if with_extra { self._extra_bps() } else { (0, 0) };
            let x: u256 = if is_buy { eb.into() } else { es.into() };
            if is_buy && exact_in {
                // the extra, off the STRK input before Arc's swap (rounded up: against the trader)
                let e = M::mul_div_rounding_up(spec, x, BPS);
                let q = M::mul_div(spec - e, r, RATE_ONE);
                assert(q > 0, 'BadAmount');
                t.home_amount_specified = signed(true, q);
                let (n, _, gross) = self._simulate(live, zfo, true, q, true);
                t.next = n;
                t.home_fee = self._home_fee(gross, true);
                t.home_other = gross - t.home_fee;
                t.amount_in = spec;
                t.amount_out = t.home_other;
                t.extra_fee = e;
            } else if is_buy {
                t.home_amount_specified = signed(false, spec);
                let (n, _, in0) = self._simulate(live, zfo, false, spec, true);
                t.next = n;
                t.home_fee = self._home_fee(in0, true);
                t.home_other = in0 + t.home_fee;
                // the extra, grossed onto the STRK input: base / (1 - x), rounded up
                let base = M::mul_div_rounding_up(t.home_other, RATE_ONE, r);
                t.amount_in = M::mul_div_rounding_up(base, BPS, BPS - x);
                t.amount_out = spec;
                t.extra_fee = t.amount_in - base;
            } else if exact_in {
                t.home_amount_specified = signed(true, spec);
                let (n, _, gross) = self._simulate(live, zfo, true, spec, true);
                t.next = n;
                t.home_fee = self._home_fee(gross, false);
                t.home_other = gross - t.home_fee;
                // the extra, off the STRK output (rounded up: against the trader)
                let base = M::mul_div(t.home_other, RATE_ONE, r);
                let e = M::mul_div_rounding_up(base, x, BPS);
                assert(base > e, 'BadAmount');
                t.amount_in = spec;
                t.amount_out = base - e;
                t.extra_fee = e;
            } else {
                // the extra, grossed onto the STRK Arc's swap must produce: spec / (1 - x), rounded up
                let gross_out = M::mul_div_rounding_up(spec, BPS, BPS - x);
                let q = M::mul_div_rounding_up(gross_out, r, RATE_ONE);
                t.home_amount_specified = signed(false, q);
                let (n, _, in0) = self._simulate(live, zfo, false, q, true);
                t.next = n;
                t.home_fee = self._home_fee(in0, false);
                t.home_other = in0 + t.home_fee;
                t.amount_in = t.home_other;
                t.amount_out = spec;
                t.extra_fee = gross_out - spec;
            }
            assert(t.amount_in > 0 && t.amount_out > 0, 'BadAmount');
            t
        }

        /// Path A's Ekubo sqrt ratio (2^128 scale, token1 per token0 of the Ekubo pool) and position liquidity for an
        /// Arc state: price converted at `rate`, liquidity L * sqrt(k), scaled by (1 - pool fee).
        fn _a_target(self: @ContractState, s: Live) -> (u256, u128) {
            let token_is0 = self.layout.read(self.home.read().epoch).token_is0;
            // sqrt(Arc quote units per token) * 2^96
            let qpt = if token_is0 { s.sqrt_price_x96 } else { M::mul_div(TWO_96, TWO_96, s.sqrt_price_x96) };
            let sk = self.sqrt_k.read();
            // sqrt(STRK fri per token) * 2^128 = qpt * 2^32 * sk / 2^64
            let spt = M::mul_div(qpt, sk, TWO_32);
            let key = self.pool_key.read();
            let target = if key.token0 == self.token.read() { spt } else { M::mul_div(TWO_128, TWO_128, spt) };
            let le = M::mul_div(s.liquidity.into(), sk, TWO_64);
            let fee: u256 = key.fee.into();
            let lpos: u128 = M::mul_div(le, TWO_128 - fee, TWO_128).try_into().expect('TooLarge: depth');
            (target, lpos)
        }

        fn _checks(ref self: ContractState, is_buy: bool, amount_in: u256, amount_out: u256) {
            let l = self.limits.read();
            let (tokens, quote) = if is_buy { (amount_out, amount_in) } else { (amount_in, amount_out) };
            assert(tokens <= l.max_fill_tokens.into() && quote <= l.max_fill_quote.into(), 'TooLarge: fill');
            assert(quote >= l.min_fill_quote.into(), 'BadAmount');
            // leaky buckets on what leaves: a burst is at most the cap
            let w: u256 = l.window.into();
            let now = get_block_timestamp();
            let el: u256 = (now - self.window_at.read()).into();
            let keep = if el >= w { 0 } else { w - el };
            let t = (self.window_tokens.read().into() * keep) / w + if is_buy { amount_out } else { 0 };
            let q = (self.window_quote.read().into() * keep) / w + if is_buy { 0 } else { amount_out };
            assert(t <= l.window_tokens_out.into() && q <= l.window_quote_out.into(), 'TooLarge: window');
            self.window_at.write(now);
            self.window_tokens.write(t.try_into().unwrap());
            self.window_quote.write(q.try_into().unwrap());
        }

        fn _record(ref self: ContractState, taker: ContractAddress, is_buy: bool, t: Trade, path: u8) {
            let id = self.fills.read() + 1;
            self.fills.write(id);
            self.home_swap.write(id, HomeSwap { zero_for_one: t.home_zero_for_one, amount_specified: t.home_amount_specified });
            self
                .emit(
                    Fill {
                        id,
                        taker,
                        is_buy,
                        amount_in: t.amount_in,
                        amount_out: t.amount_out,
                        home_fee: t.home_fee,
                        mirrored: self.home.read().mirrored,
                        home_zero_for_one: t.home_zero_for_one,
                        home_amount_specified: t.home_amount_specified,
                        home_amount_other: t.home_other,
                        path,
                        extra_fee: t.extra_fee,
                    },
                );
        }

        fn _lock(ref self: ContractState, action: felt252, target: u256, liquidity: u128) {
            let mut data = array![action];
            target.serialize(ref data);
            liquidity.serialize(ref data);
            self.in_lock.write(true);
            ICoreDispatcher { contract_address: self.core.read() }.lock(data.span());
            self.in_lock.write(false);
        }

        fn _settle(ref self: ContractState, core: ICoreDispatcher, token: ContractAddress, owe: u256, get: u256) {
            let me = get_contract_address();
            if get > owe {
                core.withdraw(token, me, (get - owe).try_into().unwrap());
            } else if owe > get {
                let need = owe - get;
                let t = IERC20Dispatcher { contract_address: token };
                assert(t.balance_of(me) >= need, 'NoInventory');
                t.approve(core.contract_address, need);
                core.pay(token);
            }
        }

        fn _set_roles(
            ref self: ContractState, pusher: ContractAddress, keeper: ContractAddress, guardian: ContractAddress, treasury: ContractAddress,
        ) {
            assert(!pusher.is_zero() && !keeper.is_zero() && !treasury.is_zero() && pusher != keeper, 'BadAmount');
            self.pusher.write(pusher);
            self.keeper.write(keeper);
            self.guardian.write(guardian);
            self.treasury.write(treasury);
            self.emit(RolesSet { pusher, keeper, guardian, treasury });
        }

        fn _set_limits(ref self: ContractState, l: Limits) {
            assert(
                l.window != 0 && l.max_age != 0 && l.max_age <= 600 && l.a_spread_bps >= MIN_A_SPREAD_BPS && l.a_spread_bps <= 1_000
                    && l.reach_ticks != 0 && l.reach_ticks <= 2_000_000,
                'BadAmount',
            );
            self.limits.write(l);
            self.emit(LimitsSet { limits: l });
        }
    }
}
