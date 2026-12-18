//! AUDIT FIXES (2026-12-07): the token takes NO creator-chosen wiring: core / positions / router and the
//! pass-through list (AVNU exchange, STARKPad vault) are read from the locker it names (`wiring()`), so a launch
//! (which checks the class and `locker()`) can't carry a fake pool (H-1) or private exemptions (H-2). Early caps are
//! hard-capped at 0.5% per wallet / 1% per launch (M-1). Both windows start when the locker calls `start()` in
//! `launch` (L-2). The creator receives freely in the early window only in the launch block (its dev buy, H-2).
//! A dust deposit no longer re-stretches the reward stream (L-1).
//!
//! ANTI-SNIPE BUY TAX (owner 2026-12-09): an optional tax on BUYS in the first minutes of public trading, burned, with
//! a tax-free whitelist. The creator sets it at deploy and nobody can change it after (no setter, no owner power):
//!   * `snipe_bps` (the starting rate, <= MAX_SNIPE_BPS = 9000 = 90%), `snipe_secs` (the window, <= MAX_SNIPE_SECS =
//!     300 s). Both 0 = off; one 0 and the other not is refused (a half-set tax is a form bug, not a launch).
//!   * `snipe_whitelist`: at most MAX_SNIPE_WHITELIST = 50 addresses that buy tax-free. No zero address, never the
//!     creator itself (its untaxed buy is the launch-block dev buy only, as H-2); duplicates are stored once. Only
//!     allowed when the tax is on. The list is public (`snipe_whitelist`). StarkPadBuybackLocker::launch re-checks the
//!     caps (like M-1).
//!   * The window opens when PUBLIC trading opens: at the end of the early-buy window when it is on, else at the
//!     locker's `start` (the launch). Rate = snipe_bps * (ends_at - now) / snipe_secs, linear to 0 (the curve pad's
//!     `premium_bps`), 0 at and after ends_at and before opens_at. `start` runs once: the window never re-arms.
//!   * A BUY is tokens arriving in an address that is not tax-free FROM the pool path (Ekubo core, positions, router,
//!     the AVNU exchange, the STARKPad vault: `wiring()` + `pass_through()`, called hops below). Tax-free recipients:
//!     the whitelist, the swap venues (core, router, AVNU: a route is taxed once, on its last hop into a wallet), the
//!     locker, the fee wallet (the locker's platform recipient, read once at `start`), 0xdead, this token, and the
//!     creator in its launch block only. Positions and the vault take tax-free only from core itself (an LP
//!     withdrawal / fee relay); a router or AVNU output delivered to them is a buy (else a swap could be parked in an
//!     LP position on another pool or a lock, untaxed, and taken out after the window). Sells (into a hop) and
//!     wallet-to-wallet transfers are never taxed. Addresses the token does not know (other DEX pools, other
//!     aggregators) count as wallets: what they receive from a hop pays the tax once and nothing they hand on pays
//!     again. Known limit: tokens that never leave Ekubo core (a custom core locker that swaps and keeps the output in
//!     core as a saved balance or another pool's liquidity, flash accounting) are not transfers and can't be taxed
//!     here; they pay only if taken out to a wallet inside the window.
//!   * Refunds are not buys: what a hop sends to a wallet is first matched against what that same wallet sent INTO
//!     the pool path earlier in the same transaction (an unfilled sell, a liquidity deposit's leftover); only the rest
//!     is taxed. The credit is per wallet and per transaction hash and is used up when matched, so a wallet can never
//!     receive untaxed more than it gave up in that transaction.
//!   * The tax is BURNED: the buyer receives gross, then `tax` moves from the buyer to 0xdead in the same transfer
//!     hook (a second internal transfer: rewards are settled before it like before any balance change, and 0xdead
//!     earns nothing). Nobody profits from it. net = gross * (10000 - rate) / 10000 rounded down, tax = gross - net
//!     (rounded up: splitting a buy into dust never pays less). Event SnipeTaxed (buyer, gross, tax, bps, refund).
//!   * Launch limits: max_tx (per wallet per block) counts the GROSS (what left the pool: a tax can't buy a bigger bite
//!     of the pool per block); max_wallet counts the NET balance (what the wallet holds after the burn). Early-window
//!     allowances are unchanged (the tax window opens after the early window, so early buys are never taxed). The
//!     launch checks now run after the balance update (same results; a self-transfer counts its unchanged balance).
//!   * Gas: after both windows a transfer reads one slot (`guard_until`) and returns, as before (it read
//!     protect_until). Routers and aggregators check slippage on the gross: the app must quote the buyer's net
//!     (`snipe_quote`, `snipe_rate_at`; lib mirror snipeTax.ts).
//!
//! StarkPadTokenV7: StarkPadToken (same holder rewards, same public anti-snipe window) plus an
//! optional EARLY BUY window for $STARKPAD holders, for launches on StarkPadBuybackLocker (v7).
//!
//! Early window: for `early_secs` (<= 600) right after the launch, BEFORE the public anti-snipe
//! window, a wallet may receive tokens (buy) only up to an allowance it registered with a permit
//! from STARKPad's early-buy signer (a secp256k1 / EVM key, verified with
//! verify_eth_signature). The permit covers chain id, this token, the buyer, the max amount and a
//! deadline; each wallet registers once. The server signs only for wallets holding >= 0.1% of
//! $STARKPAD supply both at the block before the launch (snapshot: moving $STARKPAD around after
//! the launch earns nothing) and at the latest block. On chain: a per-wallet cap
//! (`early_wallet_bps` of supply, also bounds every permit) and a per-launch cap on everything
//! bought early (`early_cap_bps`). Everything else a wallet would receive in the early window is
//! refused (the same exemptions as the public window: selling, pass-through hops, creator,
//! locker, fee wallet, burns). After the early window, the public window runs for
//! `protect_secs` with exactly today's rules, then the token is a plain ERC20 forever.
//!
//! What follows is StarkPadToken's own description:
//!
//! StarkPadToken: the token a StarkPad launch creates.
//!
//! A fixed-supply ERC20 (OpenZeppelin component) with no owner, no mint after construction and no
//! upgrade, plus two things a launch needs:
//!
//! * Launch protection (anti-snipe). For `protect_secs` after the launch, tokens arriving in an
//!   ordinary wallet are limited: at most `max_tx` per wallet per block (all of that block's buys
//!   together), and the wallet may not end up holding more than `max_wallet`. Not limited: what
//!   the creator sends (the launch's allocations), the locker, and tokens arriving at the pool
//!   (selling), the Ekubo router or an aggregator's exchange (pass-through hops: what they hand on
//!   to a wallet is checked), the creator, the locker, StarkPad's fee wallet, or burned. After the
//!   window the token is a plain ERC20 forever.
//!
//! * Holder rewards. Anyone may `deposit_rewards` in the token's reward asset (the launch's quote,
//!   e.g. STRK). A deposit is not paid at once: it streams to holders over REWARD_PERIOD, pro rata
//!   to what each holds while it streams, so buying just before a deposit and selling right after
//!   earns next to nothing. Holders `claim` whenever they like. The pool (Ekubo core), the
//!   position manager, the router, aggregator exchanges, the locker, burned tokens and the token
//!   itself hold tokens but earn nothing. Accounting is the standard reward-per-share accumulator,
//!   brought up to date and settled before every balance change.

#[starknet::interface]
pub trait IStarkPadTokenV7<TState> {
    fn reward_token(self: @TState) -> starknet::ContractAddress;
    fn locker(self: @TState) -> starknet::ContractAddress;
    fn creator(self: @TState) -> starknet::ContractAddress;
    /// (launched_at, protect_until, max_wallet, max_tx), timestamps in seconds.
    fn protection(self: @TState) -> (u64, u64, u256, u256);
    fn is_excluded(self: @TState, account: starknet::ContractAddress) -> bool;
    fn eligible_supply(self: @TState) -> u256;
    fn claimable(self: @TState, account: starknet::ContractAddress) -> u256;
    /// (total deposited, total claimed, held back: streamed while nobody eligible held tokens)
    fn reward_totals(self: @TState) -> (u256, u256, u256);
    /// (reward per second, scaled by 2^128; when the current stream ends)
    fn reward_stream(self: @TState) -> (u256, u64);
    fn deposit_rewards(ref self: TState, amount: u256);
    fn claim(ref self: TState) -> u256;
    /// Pays `account`'s rewards to `account` (anyone may trigger it; the funds only go to them).
    fn claim_for(ref self: TState, account: starknet::ContractAddress) -> u256;
    /// (early_until, signer as an EVM address, per-launch cap, bought early so far, per-wallet cap)
    fn early(self: @TState) -> (u64, felt252, u256, u256, u256);
    /// What `account` may still receive in the early window.
    fn early_left(self: @TState, account: starknet::ContractAddress) -> u256;
    /// The hash the early-buy signer signs (secp256k1, raw hash, no prefix).
    fn early_message_hash(self: @TState, buyer: starknet::ContractAddress, max_amount: u256, deadline: u64) -> u256;
    /// The caller registers its early-buy permit (once). Put it in the same multicall as the buy.
    fn early_register(ref self: TState, max_amount: u256, deadline: u64, r: u256, s: u256, y_parity: bool);
    /// (core, positions, router) as read from the locker at construction.
    fn wiring(self: @TState) -> (starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress);
    /// The pass-through recipients (from the locker: AVNU exchange, STARKPad vault; zero entries skipped).
    fn pass_through(self: @TState) -> Array<starknet::ContractAddress>;
    fn is_exempt(self: @TState, account: starknet::ContractAddress) -> bool;
    /// (early_secs, signer, per-launch cap, per-wallet cap): the early window's settings, known before `start`.
    fn early_config(self: @TState) -> (u64, felt252, u256, u256);
    /// The locker (only, once, in `launch`): both windows start now.
    fn start(ref self: TState);
    /// The anti-snipe buy tax: (bps at the open, window secs, opens_at, ends_at). opens_at / ends_at are 0 until
    /// `start`; everything is 0 when the tax is off.
    fn snipe_tax(self: @TState) -> (u16, u64, u64, u64);
    /// The tax rate now (bps), 0 outside the window.
    fn snipe_rate_now(self: @TState) -> u16;
    /// The tax rate at `timestamp` (bps): quote a buy for the block it will land in.
    fn snipe_rate_at(self: @TState, timestamp: u64) -> u16;
    /// Whether a router / AVNU payout arriving at `account` now is tax-free by exemption (whitelist, the swap venues,
    /// locker, fee wallet, 0xdead, this token, the creator in its launch block). Positions / the vault: false (they
    /// take tax-free from core only). The rate itself may be 0 anyway: see `snipe_rate_now`.
    fn is_tax_free(self: @TState, account: starknet::ContractAddress) -> bool;
    /// The tax-free whitelist, fixed at deploy (duplicates stored once, in the order given).
    fn snipe_whitelist(self: @TState) -> Array<starknet::ContractAddress>;
    /// The fee wallet the tax exempts: the locker's platform recipient at `start` (0 before, or when the tax is off).
    fn snipe_fee_wallet(self: @TState) -> starknet::ContractAddress;
    /// What a buy of `gross` arriving at `account` from the pool path nets now: (net, tax burned, rate bps).
    fn snipe_quote(self: @TState, account: starknet::ContractAddress, gross: u256) -> (u256, u256, u16);
}

/// The locker's platform recipient (StarkPadBuybackLocker::platform), read by `start` for the tax exemption.
#[starknet::interface]
pub trait IStarkPadV7Platform<TState> {
    /// (platform recipient, fee min bps, fee max bps)
    fn platform(self: @TState) -> (starknet::ContractAddress, u16, u16);
}

/// Anti-snipe buy tax hard caps: 90% at the open, a 5 minute window, 50 tax-free addresses.
pub const MAX_SNIPE_BPS: u16 = 9000;
pub const MAX_SNIPE_SECS: u64 = 300;
pub const MAX_SNIPE_WHITELIST: u32 = 50;
/// Hop kinds (the pool path): a swap venue (core, router, AVNU) hands on to the next hop tax-free; an LP / lock relay
/// (positions, vault) takes tax-free only from core.
pub const HOP_SWAP: u8 = 1;
pub const HOP_RELAY: u8 = 2;

/// The anti-snipe rate at `now` (bps): `snipe_bps` at `opens_at`, falling linearly to 0 at `opens_at + snipe_secs`
/// (the curve pad's premium_bps), 0 before `opens_at`, from the window's end on, and while not started (opens_at 0).
pub fn snipe_rate_bps(snipe_bps: u16, snipe_secs: u64, opens_at: u64, now: u64) -> u16 {
    if snipe_bps == 0 || snipe_secs == 0 || opens_at == 0 || now < opens_at {
        return 0;
    }
    let ends_at = opens_at + snipe_secs;
    if now >= ends_at {
        return 0;
    }
    let left: u256 = (ends_at - now).into();
    let bps: u256 = snipe_bps.into() * left / snipe_secs.into();
    bps.try_into().unwrap()
}

/// The tax on a buy of `gross` at `rate_bps`: gross - floor(gross * (10000 - rate) / 10000) (rounded up).
pub fn snipe_tax_of(gross: u256, rate_bps: u16) -> u256 {
    if rate_bps == 0 {
        return 0;
    }
    let keep: u256 = (10000_u16 - rate_bps).into();
    gross - gross * keep / 10000
}

/// What the token reads from its locker at construction (StarkPadBuybackLocker::wiring).
#[starknet::interface]
pub trait IStarkPadV7Wiring<TState> {
    /// (core, positions, router, avnu_exchange, vault)
    fn wiring(self: @TState) -> (
        starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress, starknet::ContractAddress,
        starknet::ContractAddress,
    );
}

pub const EARLY_TAG: felt252 = 'STARKPAD_EARLY_V1';
pub const MAX_EARLY_SECS: u64 = 600;
/// Hard caps (M-1): everything bought early <= 1% of supply, one wallet <= 0.5%.
pub const MAX_EARLY_CAP_BPS: u16 = 100;
pub const MAX_EARLY_WALLET_BPS: u16 = 50;

#[starknet::contract]
pub mod StarkPadTokenV7 {
    use core::num::traits::Zero;
    use openzeppelin_interfaces::token::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_token::erc20::{DefaultConfig, ERC20Component};
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use core::poseidon::poseidon_hash_span;
    use starknet::eth_signature::is_eth_signature_valid;
    use starknet::secp256_trait::Signature;
    use starknet::{
        ContractAddress, EthAddress, get_block_number, get_block_timestamp, get_caller_address,
        get_contract_address, get_tx_info,
    };
    use super::{
        EARLY_TAG, IStarkPadV7PlatformDispatcher, IStarkPadV7PlatformDispatcherTrait, IStarkPadV7WiringDispatcher,
        IStarkPadV7WiringDispatcherTrait, MAX_EARLY_CAP_BPS, MAX_EARLY_SECS, MAX_EARLY_WALLET_BPS, MAX_SNIPE_BPS,
        MAX_SNIPE_SECS, MAX_SNIPE_WHITELIST, HOP_SWAP, HOP_RELAY, snipe_rate_bps, snipe_tax_of,
    };

    component!(path: ERC20Component, storage: erc20, event: ERC20Event);

    #[abi(embed_v0)]
    impl ERC20MixinImpl = ERC20Component::ERC20MixinImpl<ContractState>;
    impl ERC20InternalImpl = ERC20Component::InternalImpl<ContractState>;

    /// Reward per share is kept scaled by 2^128.
    const MAG: u256 = 0x100000000000000000000000000000000;
    const MAX_PROTECT_SECS: u64 = 3600;
    /// How long one deposit streams to holders.
    pub const REWARD_PERIOD: u64 = 86400;
    const DEAD: felt252 = 0xdead;

    #[storage]
    struct Storage {
        #[substorage(v0)]
        erc20: ERC20Component::Storage,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        core: ContractAddress,
        positions: ContractAddress,
        router: ContractAddress,
        avnu: ContractAddress,
        vault: ContractAddress,
        /// 0 until the locker calls `start` (L-2).
        launched_at: u64,
        early_secs: u64,
        protect_secs: u64,
        protect_until: u64,
        max_wallet: u256,
        max_tx: u256,
        /// Not limited as a recipient during the window (pass-through exchanges, the fee wallet).
        exempt_to: Map<ContractAddress, bool>,
        /// Per-wallet buys in the current block, for the cumulative max_tx.
        buy_block: Map<ContractAddress, u64>,
        bought_in_block: Map<ContractAddress, u256>,
        excluded: Map<ContractAddress, bool>,
        eligible_supply: u256,
        per_share: u256,
        paid_per_share: Map<ContractAddress, u256>,
        pending: Map<ContractAddress, u256>,
        reward_rate: u256, // per second, scaled by MAG
        period_finish: u64,
        last_update: u64,
        deposited: u256,
        claimed: u256,
        unshared: u256,
        early_until: u64,
        early_signer: felt252,
        early_cap: u256,
        early_used: u256,
        early_wallet_max: u256,
        early_allow: Map<ContractAddress, u256>,
        early_registered: Map<ContractAddress, bool>,
        /// Anti-snipe buy tax: fixed at deploy; its window is set once, by `start`.
        snipe_bps: u16,
        snipe_secs: u64,
        snipe_opens: u64,
        snipe_ends: u64,
        /// The later of protect_until and snipe_ends: one read tells a transfer the token is a plain ERC20 now.
        guard_until: u64,
        /// The pool path: core, positions, router, the AVNU exchange, the vault (nonzero ones).
        hop: Map<ContractAddress, u8>,
        snipe_free: Map<ContractAddress, bool>,
        snipe_list: Map<u32, ContractAddress>,
        snipe_list_len: u32,
        snipe_fee_wallet: ContractAddress,
        /// Refund credit: what a wallet sent into the pool path in the transaction `credit_tx` (and is not used yet).
        credit_tx: Map<ContractAddress, felt252>,
        credit: Map<ContractAddress, u256>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    enum Event {
        #[flat]
        ERC20Event: ERC20Component::Event,
        RewardsDeposited: RewardsDeposited,
        RewardsClaimed: RewardsClaimed,
        EarlyRegistered: EarlyRegistered,
        SnipeTaxed: SnipeTaxed,
        SnipeTaxScheduled: SnipeTaxScheduled,
    }

    /// A buy inside the anti-snipe window: `buyer` received `gross` from the pool path and `tax` of it was burned at
    /// `bps`; `refund` of the gross matched what the buyer sent into the pool path earlier in the same transaction
    /// (untaxed). net = gross - tax.
    #[derive(Drop, starknet::Event)]
    struct SnipeTaxed {
        #[key]
        buyer: ContractAddress,
        gross: u256,
        tax: u256,
        bps: u16,
        refund: u256,
    }

    /// Emitted by `start` when the tax is on: the window, fixed from here.
    #[derive(Drop, starknet::Event)]
    struct SnipeTaxScheduled {
        bps: u16,
        secs: u64,
        opens_at: u64,
        ends_at: u64,
        fee_wallet: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    struct EarlyRegistered {
        #[key]
        buyer: ContractAddress,
        max_amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    struct RewardsDeposited {
        #[key]
        from: ContractAddress,
        amount: u256,
        period_finish: u64,
    }

    #[derive(Drop, starknet::Event)]
    struct RewardsClaimed {
        #[key]
        account: ContractAddress,
        amount: u256,
    }

    pub mod Errors {
        pub const MAX_TX: felt252 = 'StarkPad: max buy at launch';
        pub const MAX_WALLET: felt252 = 'StarkPad: max wallet at launch';
        pub const BAD_PROTECTION: felt252 = 'StarkPad: bad protection';
        pub const ZERO: felt252 = 'StarkPad: zero address';
        pub const REWARD_TRANSFER: felt252 = 'StarkPad: reward transfer';
        pub const BAD_EARLY: felt252 = 'StarkPad: bad early window';
        pub const EARLY_ONLY: felt252 = 'StarkPad: early buyers only';
        pub const EARLY_CAP: felt252 = 'StarkPad: early cap reached';
        pub const EARLY_CLOSED: felt252 = 'StarkPad: early window closed';
        pub const EARLY_EXPIRED: felt252 = 'StarkPad: permit expired';
        pub const EARLY_USED: felt252 = 'StarkPad: permit already used';
        pub const EARLY_SIG: felt252 = 'StarkPad: bad early permit';
        pub const EARLY_WALLET: felt252 = 'StarkPad: over early wallet cap';
        pub const NOT_LOCKER: felt252 = 'StarkPad: only the locker';
        pub const STARTED: felt252 = 'StarkPad: already started';
        pub const BAD_SNIPE: felt252 = 'StarkPad: bad snipe tax';
        pub const BAD_SNIPE_LIST: felt252 = 'StarkPad: bad snipe whitelist';
    }

    /// `max_wallet_bps` / `max_tx_bps`: of the supply, 1-10000 (ignored when `protect_secs` is 0).
    /// No core / positions / router / exemption arguments: they come from `locker.wiring()` (H-1, H-2).
    /// `snipe_bps` / `snipe_secs` / `snipe_whitelist`: the anti-snipe buy tax (both 0 and an empty list = off).
    #[constructor]
    fn constructor(
        ref self: ContractState,
        name: ByteArray,
        symbol: ByteArray,
        supply: u256,
        creator: ContractAddress,
        reward_token: ContractAddress,
        locker: ContractAddress,
        protect_secs: u64,
        max_wallet_bps: u16,
        max_tx_bps: u16,
        early_secs: u64,
        early_signer: felt252,
        early_cap_bps: u16,
        early_wallet_bps: u16,
        snipe_bps: u16,
        snipe_secs: u64,
        snipe_whitelist: Span<ContractAddress>,
    ) {
        assert(!creator.is_zero() && !reward_token.is_zero() && !locker.is_zero(), Errors::ZERO);
        let (core, positions, router, avnu, vault) = IStarkPadV7WiringDispatcher { contract_address: locker }.wiring();
        assert(!core.is_zero() && !positions.is_zero() && !router.is_zero(), Errors::ZERO);
        assert(protect_secs <= MAX_PROTECT_SECS, Errors::BAD_PROTECTION);
        if protect_secs > 0 {
            assert(max_wallet_bps >= 1 && max_wallet_bps <= 10000, Errors::BAD_PROTECTION);
            assert(max_tx_bps >= 1 && max_tx_bps <= max_wallet_bps, Errors::BAD_PROTECTION);
        }
        self.erc20.initializer(name, symbol);
        self.creator.write(creator);
        self.reward_token.write(reward_token);
        self.locker.write(locker);
        self.core.write(core);
        self.positions.write(positions);
        self.router.write(router);
        self.avnu.write(avnu);
        self.vault.write(vault);
        assert(early_secs <= MAX_EARLY_SECS, Errors::BAD_EARLY);
        if early_secs > 0 {
            let signer: Option<EthAddress> = early_signer.try_into();
            assert(early_signer != 0 && signer.is_some(), Errors::BAD_EARLY);
            assert(early_cap_bps >= 1 && early_cap_bps <= MAX_EARLY_CAP_BPS, Errors::BAD_EARLY);
            assert(early_wallet_bps >= 1 && early_wallet_bps <= early_cap_bps, Errors::BAD_EARLY);
            assert(early_wallet_bps <= MAX_EARLY_WALLET_BPS, Errors::BAD_EARLY);
            self.early_signer.write(early_signer);
            self.early_cap.write(supply * early_cap_bps.into() / 10000);
            self.early_wallet_max.write(supply * early_wallet_bps.into() / 10000);
        }
        // Windows start at `start` (the locker's launch), not here (L-2).
        self.early_secs.write(early_secs);
        self.protect_secs.write(protect_secs);
        self.last_update.write(get_block_timestamp());
        self.max_wallet.write(supply * max_wallet_bps.into() / 10000);
        self.max_tx.write(supply * max_tx_bps.into() / 10000);
        // Holding but never earning: the pool, the position manager, the router, the locker,
        // burned tokens, this contract, and the locker's pass-through hops (AVNU exchange, vault).
        self.excluded.write(core, true);
        self.excluded.write(positions, true);
        self.excluded.write(router, true);
        self.excluded.write(locker, true);
        self.excluded.write(DEAD.try_into().unwrap(), true);
        self.excluded.write(get_contract_address(), true);
        for a in array![avnu, vault] {
            if !a.is_zero() {
                self.excluded.write(a, true);
                self.exempt_to.write(a, true);
            }
        }
        // The pool path (where a buy comes from): the swap venues hand on to each other tax-free; positions and the
        // vault relay what core pays them (LP withdrawals, fees) and nothing else tax-free.
        for a in array![positions, vault] {
            if !a.is_zero() {
                self.hop.write(a, HOP_RELAY);
            }
        }
        for a in array![core, router, avnu] {
            if !a.is_zero() {
                self.hop.write(a, HOP_SWAP);
            }
        }
        // The anti-snipe buy tax: caps, both-or-neither, the whitelist only with a tax.
        assert(snipe_bps <= MAX_SNIPE_BPS && snipe_secs <= MAX_SNIPE_SECS, Errors::BAD_SNIPE);
        assert((snipe_bps == 0) == (snipe_secs == 0), Errors::BAD_SNIPE);
        assert(snipe_whitelist.len() <= MAX_SNIPE_WHITELIST, Errors::BAD_SNIPE_LIST);
        assert(snipe_bps > 0 || snipe_whitelist.len() == 0, Errors::BAD_SNIPE_LIST);
        self.snipe_bps.write(snipe_bps);
        self.snipe_secs.write(snipe_secs);
        let mut n: u32 = 0;
        for a in snipe_whitelist {
            let a = *a;
            assert(!a.is_zero() && a != creator, Errors::BAD_SNIPE_LIST);
            if !self.snipe_free.read(a) {
                self.snipe_free.write(a, true);
                self.snipe_list.write(n, a);
                n += 1;
            }
        }
        self.snipe_list_len.write(n);
        // The whole supply to the creator (counted as eligible in the transfer hook).
        self.erc20.mint(creator, supply);
    }

    impl ERC20HooksImpl of ERC20Component::ERC20HooksTrait<ContractState> {
        fn before_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            // The stream up to now (on the old eligible supply), then rewards earned on the old
            // balances.
            c._update();
            if !from.is_zero() {
                c._settle(from);
            }
            if !recipient.is_zero() {
                c._settle(recipient);
            }
        }

        fn after_update(
            ref self: ERC20Component::ComponentState<ContractState>,
            from: ContractAddress,
            recipient: ContractAddress,
            amount: u256,
        ) {
            let mut c = self.get_contract_mut();
            let from_counts = !from.is_zero() && !c.excluded.read(from);
            let to_counts = !recipient.is_zero() && !c.excluded.read(recipient);
            if from_counts && !to_counts {
                c.eligible_supply.write(c.eligible_supply.read() - amount);
            } else if to_counts && !from_counts {
                c.eligible_supply.write(c.eligible_supply.read() + amount);
            }
            // The launch windows (anti-snipe tax, early window, max buy / max wallet), on the updated balances.
            c._guard(from, recipient, amount);
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        /// (per_share, unshared) as of now, without writing.
        fn _accrued(self: @ContractState) -> (u256, u256) {
            let finish = self.period_finish.read();
            let last = self.last_update.read();
            let now = get_block_timestamp();
            let end = if now < finish {
                now
            } else {
                finish
            };
            let per_share = self.per_share.read();
            let unshared = self.unshared.read();
            if end <= last {
                return (per_share, unshared);
            }
            let streamed = (end - last).into() * self.reward_rate.read();
            let eligible = self.eligible_supply.read();
            if eligible == 0 {
                (per_share, unshared + streamed / MAG)
            } else {
                (per_share + streamed / eligible, unshared)
            }
        }

        fn _update(ref self: ContractState) {
            let (per_share, unshared) = self._accrued();
            self.per_share.write(per_share);
            self.unshared.write(unshared);
            let now = get_block_timestamp();
            if now > self.last_update.read() {
                self.last_update.write(now);
            }
        }

        fn _earned(self: @ContractState, account: ContractAddress, per_share: u256) -> u256 {
            if self.excluded.read(account) {
                return 0;
            }
            let delta = per_share - self.paid_per_share.read(account);
            if delta == 0 {
                return 0;
            }
            delta * self.erc20.ERC20_balances.read(account) / MAG
        }

        fn _settle(ref self: ContractState, account: ContractAddress) {
            let per_share = self.per_share.read();
            let owed = self._earned(account, per_share);
            if owed > 0 {
                self.pending.write(account, self.pending.read(account) + owed);
            }
            self.paid_per_share.write(account, per_share);
        }

        /// Runs after every balance update. After both windows: one read, then a plain ERC20.
        fn _guard(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256) {
            let now = get_block_timestamp();
            if now >= self.guard_until.read() {
                return;
            }
            if from.is_zero() {
                return;
            }
            // The tax first (it burns from the buyer), then the limits on what the buyer ends up holding.
            self._snipe(from, to, amount, now);
            self._check_protection(from, to, amount, now);
        }

        /// The anti-snipe buy tax: a hop paying an address that is not tax-free burns `tax` of it from that address.
        /// What a wallet sends into the pool path is remembered for this transaction (refund credit).
        fn _snipe(ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256, now: u64) {
            let rate = snipe_rate_bps(self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), now);
            if rate == 0 || amount == 0 {
                return;
            }
            if self.hop.read(from) != 0 {
                if self._tax_free(to, now) {
                    return;
                }
                if self.hop.read(to) == HOP_RELAY && from == self.core.read() {
                    return; // core paying positions / the vault: an LP withdrawal or fee relay, taxed when handed on
                }
                let refund = self._take_credit(to, amount);
                let tax = snipe_tax_of(amount - refund, rate);
                if tax > 0 {
                    // Through the hooks like any transfer: rewards settled first, 0xdead earns nothing, never taxed.
                    self.erc20._transfer(to, DEAD.try_into().unwrap(), tax);
                }
                self.emit(SnipeTaxed { buyer: to, gross: amount, tax, bps: rate, refund });
            } else if self.hop.read(to) != 0 {
                // A sell, a deposit, anything into the pool path: a refund later in this tx is not a buy.
                let tx = get_tx_info().unbox().transaction_hash;
                if self.credit_tx.read(from) == tx {
                    self.credit.write(from, self.credit.read(from) + amount);
                } else {
                    self.credit_tx.write(from, tx);
                    self.credit.write(from, amount);
                }
            }
        }

        /// The part of `amount` matched by `account`'s credit from this transaction (used up).
        fn _take_credit(ref self: ContractState, account: ContractAddress, amount: u256) -> u256 {
            let tx = get_tx_info().unbox().transaction_hash;
            if self.credit_tx.read(account) != tx {
                return 0;
            }
            let have = self.credit.read(account);
            if have == 0 {
                return 0;
            }
            let used = if have < amount {
                have
            } else {
                amount
            };
            self.credit.write(account, have - used);
            used
        }

        /// Whether a router / AVNU payout landing at `account` now is free (see `_snipe` for core paying a relay).
        fn _tax_free(self: @ContractState, account: ContractAddress, now: u64) -> bool {
            if self.hop.read(account) == HOP_SWAP || self.snipe_free.read(account) {
                return true;
            }
            if account == self.locker.read() || account == DEAD.try_into().unwrap() || account == get_contract_address() {
                return true;
            }
            let fee = self.snipe_fee_wallet.read();
            if !fee.is_zero() && account == fee {
                return true;
            }
            // The creator: its dev buy in the launch block only (as H-2).
            account == self.creator.read() && now == self.launched_at.read()
        }

        /// Called after the balance update (`to`'s balance already holds what it received, net of any tax).
        fn _check_protection(
            ref self: ContractState, from: ContractAddress, to: ContractAddress, amount: u256, now: u64,
        ) {
            if now >= self.protect_until.read() {
                return;
            }
            // Not limited: minting, the creator's own launch transfers, the locker.
            if from.is_zero() || from == self.creator.read() || from == self.locker.read() {
                return;
            }
            let early = now < self.early_until.read();
            // Not limited: selling into the pool, pass-through hops (the router, the locker's AVNU
            // exchange / vault: what leaves them for a wallet is checked), the locker, burning.
            if to == self.core.read() || to == self.router.read() || self.exempt_to.read(to)
                || to == self.locker.read() || to == DEAD.try_into().unwrap() || to == get_contract_address() {
                return;
            }
            // The creator: not limited in the public window (as before); in the early window only in
            // the launch block (its dev buy), never later (H-2).
            if to == self.creator.read() && (!early || now == self.launched_at.read()) {
                return;
            }
            // The early window: only registered early buyers, up to their allowance and the cap.
            if early {
                let left = self.early_allow.read(to);
                assert(left > 0, Errors::EARLY_ONLY);
                assert(amount <= left, Errors::EARLY_WALLET);
                let used = self.early_used.read() + amount;
                assert(used <= self.early_cap.read(), Errors::EARLY_CAP);
                self.early_allow.write(to, left - amount);
                self.early_used.write(used);
                return;
            }
            // Everything a wallet receives in one block counts together toward max_tx: the GROSS (what left the
            // pool path, the burned anti-snipe tax included).
            let block = get_block_number();
            let so_far = if self.buy_block.read(to) == block {
                self.bought_in_block.read(to)
            } else {
                0
            };
            let total = so_far + amount;
            assert(total <= self.max_tx.read(), Errors::MAX_TX);
            self.buy_block.write(to, block);
            self.bought_in_block.write(to, total);
            // max_wallet: what the wallet holds now (after the update and any burn: the NET).
            let after = self.erc20.ERC20_balances.read(to);
            assert(after <= self.max_wallet.read(), Errors::MAX_WALLET);
        }

        fn _pay(ref self: ContractState, account: ContractAddress) -> u256 {
            self._update();
            self._settle(account);
            let amount = self.pending.read(account);
            if amount == 0 {
                return 0;
            }
            self.pending.write(account, 0);
            self.claimed.write(self.claimed.read() + amount);
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }
                .transfer(account, amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.emit(RewardsClaimed { account, amount });
            amount
        }
    }

    #[abi(embed_v0)]
    impl StarkPadTokenImpl of super::IStarkPadTokenV7<ContractState> {
        fn reward_token(self: @ContractState) -> ContractAddress {
            self.reward_token.read()
        }
        fn locker(self: @ContractState) -> ContractAddress {
            self.locker.read()
        }
        fn creator(self: @ContractState) -> ContractAddress {
            self.creator.read()
        }
        fn protection(self: @ContractState) -> (u64, u64, u256, u256) {
            (
                self.launched_at.read(),
                self.protect_until.read(),
                self.max_wallet.read(),
                self.max_tx.read(),
            )
        }
        fn is_excluded(self: @ContractState, account: ContractAddress) -> bool {
            self.excluded.read(account)
        }
        fn eligible_supply(self: @ContractState) -> u256 {
            self.eligible_supply.read()
        }
        fn claimable(self: @ContractState, account: ContractAddress) -> u256 {
            let (per_share, _) = self._accrued();
            self.pending.read(account) + self._earned(account, per_share)
        }
        fn reward_totals(self: @ContractState) -> (u256, u256, u256) {
            let (_, unshared) = self._accrued();
            (self.deposited.read(), self.claimed.read(), unshared)
        }
        fn reward_stream(self: @ContractState) -> (u256, u64) {
            (self.reward_rate.read(), self.period_finish.read())
        }

        fn deposit_rewards(ref self: ContractState, amount: u256) {
            if amount == 0 {
                return;
            }
            let from = get_caller_address();
            let ok = IERC20Dispatcher { contract_address: self.reward_token.read() }
                .transfer_from(from, get_contract_address(), amount);
            assert(ok, Errors::REWARD_TRANSFER);
            self.deposited.write(self.deposited.read() + amount);
            self._update();
            // A new stream over REWARD_PERIOD: this deposit, what is left of the running one, and
            // anything held back while nobody eligible held tokens.
            let now = get_block_timestamp();
            let finish = self.period_finish.read();
            let leftover = if now < finish {
                (finish - now).into() * self.reward_rate.read()
            } else {
                0
            };
            let old = leftover + self.unshared.read() * MAG;
            let total = amount * MAG + old;
            self.unshared.write(0);
            // L-1: the finish moves out only in proportion to the new money: a dust deposit keeps
            // the running stream's finish (and rate), a deposit as big as the rest moves it half way.
            let stretch: u64 = (REWARD_PERIOD.into() * amount * MAG / total).try_into().unwrap();
            let mut new_finish = now + stretch;
            if new_finish < finish {
                new_finish = finish;
            }
            if new_finish <= now {
                new_finish = now + 1;
            }
            self.reward_rate.write(total / (new_finish - now).into());
            self.period_finish.write(new_finish);
            self.last_update.write(now);
            self.emit(RewardsDeposited { from, amount, period_finish: new_finish });
        }

        fn claim(ref self: ContractState) -> u256 {
            self._pay(get_caller_address())
        }

        fn claim_for(ref self: ContractState, account: ContractAddress) -> u256 {
            self._pay(account)
        }

        fn early(self: @ContractState) -> (u64, felt252, u256, u256, u256) {
            (
                self.early_until.read(),
                self.early_signer.read(),
                self.early_cap.read(),
                self.early_used.read(),
                self.early_wallet_max.read(),
            )
        }
        fn early_left(self: @ContractState, account: ContractAddress) -> u256 {
            if get_block_timestamp() >= self.early_until.read() {
                return 0;
            }
            self.early_allow.read(account)
        }
        fn early_message_hash(self: @ContractState, buyer: ContractAddress, max_amount: u256, deadline: u64) -> u256 {
            let chain = get_tx_info().unbox().chain_id;
            let h = poseidon_hash_span(
                array![EARLY_TAG, chain, get_contract_address().into(), buyer.into(), max_amount.low.into(), max_amount.high.into(), deadline.into()]
                    .span(),
            );
            h.into()
        }
        fn wiring(self: @ContractState) -> (ContractAddress, ContractAddress, ContractAddress) {
            (self.core.read(), self.positions.read(), self.router.read())
        }
        fn pass_through(self: @ContractState) -> Array<ContractAddress> {
            let mut out: Array<ContractAddress> = array![];
            for a in array![self.avnu.read(), self.vault.read()] {
                if !a.is_zero() {
                    out.append(a);
                }
            }
            out
        }
        fn is_exempt(self: @ContractState, account: ContractAddress) -> bool {
            self.exempt_to.read(account)
        }
        fn early_config(self: @ContractState) -> (u64, felt252, u256, u256) {
            (self.early_secs.read(), self.early_signer.read(), self.early_cap.read(), self.early_wallet_max.read())
        }
        fn start(ref self: ContractState) {
            assert(get_caller_address() == self.locker.read(), Errors::NOT_LOCKER);
            assert(self.launched_at.read() == 0, Errors::STARTED);
            let now = get_block_timestamp();
            let early_secs = self.early_secs.read();
            self.launched_at.write(now);
            if early_secs > 0 {
                self.early_until.write(now + early_secs);
            }
            // The public window starts when the early window ends and runs exactly as before.
            let opens = now + early_secs;
            let protect_until = opens + self.protect_secs.read();
            self.protect_until.write(protect_until);
            // The anti-snipe tax opens with public trading too, once (`start` can't run again).
            let mut guard = protect_until;
            let bps = self.snipe_bps.read();
            if bps > 0 {
                let secs = self.snipe_secs.read();
                let ends = opens + secs;
                self.snipe_opens.write(opens);
                self.snipe_ends.write(ends);
                if ends > guard {
                    guard = ends;
                }
                let (fee_wallet, _, _) = IStarkPadV7PlatformDispatcher { contract_address: self.locker.read() }.platform();
                self.snipe_fee_wallet.write(fee_wallet);
                self.emit(SnipeTaxScheduled { bps, secs, opens_at: opens, ends_at: ends, fee_wallet });
            }
            self.guard_until.write(guard);
        }
        fn snipe_tax(self: @ContractState) -> (u16, u64, u64, u64) {
            (self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), self.snipe_ends.read())
        }
        fn snipe_rate_now(self: @ContractState) -> u16 {
            self.snipe_rate_at(get_block_timestamp())
        }
        fn snipe_rate_at(self: @ContractState, timestamp: u64) -> u16 {
            snipe_rate_bps(self.snipe_bps.read(), self.snipe_secs.read(), self.snipe_opens.read(), timestamp)
        }
        fn is_tax_free(self: @ContractState, account: ContractAddress) -> bool {
            self._tax_free(account, get_block_timestamp())
        }
        fn snipe_whitelist(self: @ContractState) -> Array<ContractAddress> {
            let mut out: Array<ContractAddress> = array![];
            let n = self.snipe_list_len.read();
            let mut i: u32 = 0;
            while i < n {
                out.append(self.snipe_list.read(i));
                i += 1;
            }
            out
        }
        fn snipe_fee_wallet(self: @ContractState) -> ContractAddress {
            self.snipe_fee_wallet.read()
        }
        fn snipe_quote(self: @ContractState, account: ContractAddress, gross: u256) -> (u256, u256, u16) {
            let now = get_block_timestamp();
            let rate = if self._tax_free(account, now) {
                0
            } else {
                self.snipe_rate_at(now)
            };
            let tax = snipe_tax_of(gross, rate);
            (gross - tax, tax, rate)
        }
        fn early_register(ref self: ContractState, max_amount: u256, deadline: u64, r: u256, s: u256, y_parity: bool) {
            let now = get_block_timestamp();
            assert(now < self.early_until.read(), Errors::EARLY_CLOSED);
            assert(now <= deadline, Errors::EARLY_EXPIRED);
            let buyer = get_caller_address();
            assert(!self.early_registered.read(buyer), Errors::EARLY_USED);
            assert(max_amount > 0 && max_amount <= self.early_wallet_max.read(), Errors::EARLY_WALLET);
            let hash = self.early_message_hash(buyer, max_amount, deadline);
            let signer: EthAddress = self.early_signer.read().try_into().unwrap();
            assert(is_eth_signature_valid(hash, Signature { r, s, y_parity }, signer).is_ok(), Errors::EARLY_SIG);
            self.early_registered.write(buyer, true);
            self.early_allow.write(buyer, max_amount);
            self.emit(EarlyRegistered { buyer, max_amount });
        }
    }
}
