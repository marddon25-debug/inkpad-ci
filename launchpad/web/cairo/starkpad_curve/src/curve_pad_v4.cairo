// StarkPadCurveV4: curve pad v3 (curve_pad_v3.cairo: v2's per-launch platform fee + the platform's share of
// supply paid at create) plus a PREMIUM-EXEMPT LIST per launch for the anti-snipe launch premium (owner
// 2026-12-09: "protection in the first minute or whatever, up to 5 minutes, except whitelisted addresses").
// Everything else is v3's, line for line: same token class, curve, fees, options, takeover, community
// claims and graduation into a locked Ekubo pool.
//
//   THE PREMIUM (unchanged math, math::premium_bps): premium_bps = launch_fee_bps * left / window, 0 at and
//   after created_at + window, paid in the quote to the fee recipient on every buy in the window.
//
//   WINDOW CAP. A NEW launch's premium window is at most MAX_LAUNCH_FEE_WINDOW_V4 = 300 s (v1-v3 allowed
//   3600 s; launches on those pads keep theirs: they live on those contracts, which nothing here touches).
//   The premium rate cap stays MAX_LAUNCH_FEE_BPS = 30%.
//
//   PREMIUM-EXEMPT LIST (`create_with_exempt`): up to MAX_PREMIUM_EXEMPT = 50 addresses, fixed in the launch
//   transaction, with no setter and no owner power over it afterwards (the v7 token tax's whitelist model).
//   Refused: the zero address, the creator (its premium-free buys are the launch-second opening buys only),
//   duplicates, more than 50, and any list on a launch without a premium. Public: `is_premium_exempt`,
//   `premium_exempt_list`, `premium_exempt_count`; event PremiumExemptSet when a list is set. `create` (v3's
//   signature, unchanged) is a launch with an empty list.
//
//   WHO IS EXEMPT. The PAYER (the address the quote is pulled from, like the allowlist and the max buy), and
//   only when it is the transaction's own account (get_tx_info().account_contract_address): a listed
//   address that is a contract anyone can call (a router, a forwarder, a multicall) can never pass its
//   exemption on to its callers (audit V4-1). Consequences, disclosed: a listed wallet keeps the exemption
//   only when it signs and sends its own transaction (not through a paymaster's outside execution, not
//   through a router contract); the quote views assume exactly that. The exemption covers the premium
//   only: a listed payer still needs the allowlist in its window and still counts against the max buy.
//   A listed payer may buy for any recipient (bundles included), the same as buying and transferring.
//
//   TIERED MAX WALLET (owner 2026-12-11, docs/STARKPAD_TIERED_MAX_WALLET.md; `create_with_limits`): 1 to
//   MAX_WALLET_TIERS = 4 rows (from market cap in the quote, max per wallet in bps), fixed at create. The first row
//   starts at 0, thresholds strictly increase, each bps is MIN_WALLET_TIER_BPS (0.5%) to 10000 (10000 = no limit).
//   Checked on every curve buy (buy, buy_exact_in, every bundle entry): after the tokens land, the RECIPIENT's balance
//   must be at most the tier's share of supply ('MAX_WALLET_EXCEEDED'). Exempt recipients: the pad, the fee
//   recipient. The creator's opening buys and bundle wallets are checked like any buy. Sells, transfers and holders
//   already above the cap are never checked. Market cap = virtual_quote * TOTAL_SUPPLY / virtual_token (the curve's
//   own spot price). The tier in force is STORED and only moves up: a higher tier confirms once the market cap has
//   stayed at or above its threshold for TIER_HOLD_SECS (every price change is a pad trade, so the pad records when it
//   went above and clears that the moment a trade leaves it below; a one-transaction pump confirms nothing). The
//   launch's current creator may remove the rule (`open_max_wallet`), never tighten it; nobody else has any power over
//   it. After graduation no curve buy runs: the rule is over. `create` / `create_with_exempt` launch with no rule.
//   MAX PER BUY (owner 2026-12-11, same rows, same tier, same code path): each row may also carry `max_tx_bps`, the
//   most one buy may deliver to one recipient (0 = the row's max_bps; else MIN_WALLET_TIER_BPS..max_bps). Checked on
//   buys only, per buy call and per bundle entry ('MAX_TX_EXCEEDED'), same exemptions; sells are never limited (the
//   pad has no sell-side cap, so nothing can trap a holder). One wallet may still send several buys: max per buy
//   bounds a single fill, max wallet bounds the balance.

use starknet::ContractAddress;
use crate::curve_pad::{BundleBuy, CreateParams, Curve, Epoch, Launch, PadConfig, Receivers};
use crate::ekubo::PoolKey;
use crate::math::{BuyBreakdown, SellBreakdown};

pub use crate::curve_pad_v2::MAX_PROTOCOL_FEE_BPS;

#[starknet::interface]
pub trait IStarkPadCurveV4<TState> {
    // ---- launches
    // v3's create, unchanged: a launch with an empty premium-exempt list
    fn create(
        ref self: TState, params: CreateParams, allowlist: Span<ContractAddress>,
    ) -> ContractAddress;
    // v4: the same launch plus up to MAX_PREMIUM_EXEMPT payers that never pay the anti-snipe premium,
    // fixed now and forever (no setter)
    fn create_with_exempt(
        ref self: TState,
        params: CreateParams,
        allowlist: Span<ContractAddress>,
        premium_exempt: Span<ContractAddress>,
    ) -> ContractAddress;
    // pump.fun `buy`: exactly `amount` tokens (clamped to what is left), pay at most `max_quote_cost`
    fn buy(
        ref self: TState,
        token: ContractAddress,
        amount: u256,
        max_quote_cost: u256,
        recipient: ContractAddress,
    ) -> BuyBreakdown;
    // spend at most `quote_in`, receive at least `min_tokens_out`
    fn buy_exact_in(
        ref self: TState,
        token: ContractAddress,
        quote_in: u256,
        min_tokens_out: u256,
        recipient: ContractAddress,
    ) -> BuyBreakdown;
    fn sell(
        ref self: TState, token: ContractAddress, amount: u256, min_quote_output: u256,
    ) -> SellBreakdown;
    // Bundle buy: exactly as if the caller made one buy_exact_in per entry, in order (same curve
    // walk, same fees, the caller's premium, allowlist and cumulative max buy), but the caller pays
    // once and fees are paid once; each recipient gets its own tokens and its own Trade event.
    // Refuses to complete the curve (graduation is a normal buy). Returns the tokens bought in all.
    fn buy_exact_in_bundle(ref self: TState, token: ContractAddress, buys: Span<BundleBuy>) -> u256;
    // permissionless; only does anything for a complete, not-yet-migrated curve
    fn migrate(ref self: TState, token: ContractAddress);
    // permissionless; splits the locked LP's trading fees: creator share / platform
    fn collect_lp_fees(ref self: TState, token: ContractAddress) -> (u128, u128);
    // the creator hands their rights on (refused while the creator share is community)
    fn transfer_creator(ref self: TState, token: ContractAddress, new_creator: ContractAddress);
    // anyone may submit; pays `holder` their pro-rata share of `epoch`'s accrual not yet claimed
    fn claim(
        ref self: TState,
        token: ContractAddress,
        epoch: u32,
        holder: ContractAddress,
        weight: u128,
        proof: Span<felt252>,
    ) -> u256;
    // permissionless, ROLLOVER_DELAY after the next epoch began: what an older epoch's holders never
    // claimed (rounding dust, lost wallets) moves into the current epoch, so it stays with the
    // community instead of sitting in the pad forever
    fn roll_over(ref self: TState, token: ContractAddress, epoch: u32) -> u256;
    // ---- platform-owner powers (fee rights only; liquidity is never touched)
    fn admin_set_creator(ref self: TState, token: ContractAddress, new_creator: ContractAddress);
    // zero = follow the creator again
    fn admin_set_lock_beneficiary(
        ref self: TState, token: ContractAddress, beneficiary: ContractAddress,
    );
    // starts a new epoch when either share is true (root + total required); both false = community off
    fn admin_set_community(
        ref self: TState,
        token: ContractAddress,
        creator_share: bool,
        lp_share: bool,
        root: felt252,
        total_weight: u128,
        snapshot_ref: felt252,
    );
    // ---- views
    fn get_curve(self: @TState, token: ContractAddress) -> Curve;
    fn get_launch(self: @TState, token: ContractAddress) -> Launch;
    fn get_config(self: @TState) -> PadConfig;
    fn initial_virtual_quote(self: @TState, quote: ContractAddress) -> u256;
    fn virtual_quote_floor(self: @TState, quote: ContractAddress) -> u256;
    fn pool_key(self: @TState, token: ContractAddress) -> PoolKey;
    fn receivers(self: @TState, token: ContractAddress) -> Receivers;
    fn epoch(self: @TState, token: ContractAddress, epoch: u32) -> Epoch;
    fn claimed(self: @TState, token: ContractAddress, epoch: u32, holder: ContractAddress) -> u256;
    // what `claim` would pay now (proof not checked here)
    fn claimable(
        self: @TState, token: ContractAddress, epoch: u32, holder: ContractAddress, weight: u128,
    ) -> u256;
    fn leaf(
        self: @TState, token: ContractAddress, epoch: u32, holder: ContractAddress, weight: u128,
    ) -> felt252;
    fn is_allowlisted(self: @TState, token: ContractAddress, account: ContractAddress) -> bool;
    fn quote_buy(
        self: @TState, token: ContractAddress, amount: u256, buyer: ContractAddress,
    ) -> BuyBreakdown;
    fn quote_buy_exact_in(
        self: @TState, token: ContractAddress, quote_in: u256, buyer: ContractAddress,
    ) -> BuyBreakdown;
    fn quote_sell(self: @TState, token: ContractAddress, amount: u256) -> SellBreakdown;
    fn bought_in_window(
        self: @TState, token: ContractAddress, account: ContractAddress,
    ) -> u256;
    fn token_count(self: @TState) -> u64;
    fn token_at(self: @TState, index: u64) -> ContractAddress;
    // ---- admin config (future launches only)
    fn set_fee_recipient(ref self: TState, recipient: ContractAddress);
    fn set_fees(ref self: TState, protocol_fee_bps: u16, creator_fee_bps: u16, lp_creator_share_bps: u16);
    // `floor` is write-once per quote: the first call fixes it, later calls must repeat it
    fn set_quote(ref self: TState, quote: ContractAddress, initial_virtual_quote: u256, floor: u256);
    fn set_creation_paused(ref self: TState, paused: bool);
    // ---- v2: the platform fee per launch
    // owner: lowers one launch's protocol fee (LP fees accrued so far are settled at the old rate
    // first); refused unless strictly lower
    fn admin_lower_protocol_fee(ref self: TState, token: ContractAddress, new_bps: u16);
    // owner: the protocol fee range NEW launches may choose from (max <= 6%)
    fn set_protocol_fee_range(ref self: TState, min_bps: u16, max_bps: u16);
    fn protocol_fee_range(self: @TState) -> (u16, u16);
    // (pool fee fixed at launch, protocol fee now, protocol fee at launch)
    fn fee_terms(self: @TState, token: ContractAddress) -> (u128, u16, u16);
    // the graduated position in Ekubo Core: (liquidity, uncollected fees0, fees1)
    fn lp_position(self: @TState, token: ContractAddress) -> (u128, u128, u128);
    // ---- v3: the platform's 1% of supply, sent at create
    // (wallet it went to, amount); (zero, 0) for an unknown token
    fn platform_supply(self: @TState, token: ContractAddress) -> (ContractAddress, u256);
    // (share of supply in bps, tokens) a launch created now pays
    fn platform_supply_terms(self: @TState) -> (u16, u256);
    // owner: the share FUTURE launches pay, 0..1% (0.5% at deploy); existing launches keep their stamp
    fn set_platform_supply_bps(ref self: TState, bps: u16);
    // ---- v4: the premium-exempt list (fixed at create)
    fn is_premium_exempt(self: @TState, token: ContractAddress, account: ContractAddress) -> bool;
    fn premium_exempt_count(self: @TState, token: ContractAddress) -> u32;
    // the list in the order given at create
    fn premium_exempt_list(self: @TState, token: ContractAddress) -> Array<ContractAddress>;
    // the premium rate (bps) `buyer` pays on a buy now, if it signs its own transaction (0 when exempt,
    // in its opening second as the launcher, or outside the window)
    fn premium_now(self: @TState, token: ContractAddress, buyer: ContractAddress) -> u16;
    // (MAX_LAUNCH_FEE_BPS, MAX_LAUNCH_FEE_WINDOW_V4, MAX_PREMIUM_EXEMPT): the caps a new launch must fit
    fn premium_limits(self: @TState) -> (u16, u64, u32);
    // ---- tiered max wallet (fixed at create; the creator may only remove it)
    // `create_with_exempt` plus the max-wallet tiers (empty = no rule)
    fn create_with_limits(
        ref self: TState,
        params: CreateParams,
        allowlist: Span<ContractAddress>,
        premium_exempt: Span<ContractAddress>,
        max_wallet: Span<WalletTier>,
    ) -> ContractAddress;
    // the launch's current creator removes the rule for good (loosening only)
    fn open_max_wallet(ref self: TState, token: ContractAddress);
    fn max_wallet_tiers(self: @TState, token: ContractAddress) -> Array<WalletTier>;
    // the rule as it applies to a buy landing now (matured confirmations included)
    fn max_wallet_status(self: @TState, token: ContractAddress) -> MaxWalletStatus;
    // (MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, TIER_HOLD_SECS)
    fn max_wallet_limits(self: @TState) -> (u8, u16, u64);
}

/// One max-wallet row: from `from_mcap` (market cap in the quote's base units) up, a wallet may hold at most
/// `max_bps` of supply (10000 = no limit) and one buy may deliver at most `max_tx_bps` (0 = the same as `max_bps`).
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct WalletTier {
    pub from_mcap: u256,
    pub max_bps: u16,
    pub max_tx_bps: u16,
}

/// `max_wallet_status`: `tiers` 0 = no rule. `max_tokens` 0 = no limit now (no rule, removed, the open tier, or the
/// curve complete). `pending_tier` 0 = none: else a higher tier whose hold is running, confirming at `pending_at` if
/// the market cap stays at or above its threshold (`pending_max_tokens` = its cap, 0 = no limit).
#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct MaxWalletStatus {
    pub tiers: u8,
    pub tier: u8,
    pub max_bps: u16,
    pub max_tokens: u256,
    pub mcap: u256,
    pub pending_tier: u8,
    pub pending_at: u64,
    pub pending_max_tokens: u256,
    pub removed: bool,
    /// max per buy in force (bps, 10000 = none) and its tokens (0 = none); the pending tier's per-buy cap
    pub max_tx_bps: u16,
    pub max_tx_tokens: u256,
    pub pending_max_tx_tokens: u256,
}

pub const MAX_WALLET_TIERS: u8 = 4;
/// 0.5% of supply: the tightest tier a launch may set.
pub const MIN_WALLET_TIER_BPS: u16 = 50;
/// How long the market cap must stay at or above a threshold before its tier is in force.
pub const TIER_HOLD_SECS: u64 = 120;

/// The curve's market cap in the quote: spot price (virtual quote / virtual token) times the whole supply.
pub fn curve_mcap(virtual_quote: u256, virtual_token: u256) -> u256 {
    virtual_quote * crate::math::TOTAL_SUPPLY / virtual_token
}



// v3's supply split, reused as is (each launch is stamped with the share it was created with)
pub use crate::curve_pad_v3::{
    DEFAULT_PLATFORM_SUPPLY_BPS, MAX_PLATFORM_SUPPLY_BPS, MIGRATION_TOKEN_RESERVE, PLATFORM_SUPPLY,
    PLATFORM_SUPPLY_BPS, REAL_TOKEN_RESERVES, VIRTUAL_TOKEN_RESERVES, supply_split,
};

/// v4: a new launch's anti-snipe premium falls to 0 within at most 5 minutes (v1-v3: 3600 s).
pub const MAX_LAUNCH_FEE_WINDOW_V4: u64 = 300;
/// v4: at most 50 premium-exempt payers per launch, fixed at create (the v7 token tax's cap).
pub const MAX_PREMIUM_EXEMPT: u32 = 50;

#[starknet::contract]
pub mod StarkPadCurveV4 {
    use core::num::traits::Zero;
    use core::poseidon::poseidon_hash_span;
    use openzeppelin_access::ownable::OwnableComponent;
    use openzeppelin_interfaces::erc20::{IERC20Dispatcher, IERC20DispatcherTrait};
    use openzeppelin_security::reentrancyguard::ReentrancyGuardComponent;
    use starknet::storage::{
        Map, StorageMapReadAccess, StorageMapWriteAccess, StoragePointerReadAccess,
        StoragePointerWriteAccess,
    };
    use starknet::syscalls::deploy_syscall;
    use starknet::{
        ClassHash, ContractAddress, SyscallResultTrait, get_block_timestamp, get_caller_address,
        get_contract_address, get_tx_info,
    };
    use crate::ekubo::{
        Bounds, CallPoints, Delta, IEkuboCoreDispatcher, IEkuboCoreDispatcherTrait, IExtension, ILocker,
        MAX_SQRT_RATIO, MIN_SQRT_RATIO, PoolKey, SwapParameters, UpdatePositionParameters,
        full_range_bounds, i129,
    };
    use crate::math;
    use crate::math::{BuyBreakdown, SellBreakdown};
    use crate::token::{IStarkPadCurveTokenDispatcher, IStarkPadCurveTokenDispatcherTrait};
    use crate::curve_pad::{
        BundleBuy, CreateParams, Curve, Epoch, Launch, MAX_ALLOWLIST, MAX_ALLOWLIST_WINDOW, MAX_BUNDLE,
        MAX_CREATOR_FEE_BPS, MAX_INITIAL_VIRTUAL_QUOTE, MAX_LAUNCH_FEE_BPS, MAX_MAX_BUY_WINDOW,
        MAX_PROOF_LEN, MIN_MAX_BUY_BPS, PadConfig, ROLLOVER_DELAY, Receivers,
        SHARE_CREATOR, SHARE_LP, community_leaf, merkle_root_of,
    };
    use crate::curve_pad_v2::{
        GetPositionWithFeesResult, IEkuboCoreV2Dispatcher, IEkuboCoreV2DispatcherTrait, MAX_PROTOCOL_FEE_BPS,
        PositionKey, full_range_liquidity,
    };
    use super::{
        DEFAULT_PLATFORM_SUPPLY_BPS, MAX_LAUNCH_FEE_WINDOW_V4, MAX_PLATFORM_SUPPLY_BPS, MAX_PREMIUM_EXEMPT,
        MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, MaxWalletStatus, TIER_HOLD_SECS, WalletTier, curve_mcap,
        supply_split,
    };

    const Q128_V2: u256 = 0x100000000000000000000000000000000;
    const ACT_SNAP: felt252 = 0;
    const ACT_DEPOSIT: felt252 = 1;
    const ACT_COLLECT: felt252 = 2;

    fn q128_of(bps: u16) -> u256 {
        bps.into() * Q128_V2 / 10000
    }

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
        core: ContractAddress,
        positions: ContractAddress,
        token_class_hash: ClassHash,
        pool_fee: u128,
        pool_tick_spacing: u128,
        fee_recipient: ContractAddress,
        protocol_fee_bps: u16,
        creator_fee_bps: u16,
        lp_creator_share_bps: u16,
        creation_paused: bool,
        initial_virtual_quote: Map<ContractAddress, u256>,
        // write-once per quote: no launch can ever open below it
        virtual_quote_floor: Map<ContractAddress, u256>,
        curves: Map<ContractAddress, Curve>,
        launches: Map<ContractAddress, Launch>,
        bought_in_window: Map<(ContractAddress, ContractAddress), u256>,
        allowlisted: Map<(ContractAddress, ContractAddress), bool>,
        token_count: u64,
        token_at: Map<u64, ContractAddress>,
        // set only while `migrate` runs; Ekubo's lock callback is refused otherwise
        migrating: bool,
        // ---- receivers (fee rights)
        lock_to: Map<ContractAddress, ContractAddress>,
        creator_community: Map<ContractAddress, bool>,
        lp_community: Map<ContractAddress, bool>,
        community_epoch: Map<ContractAddress, u32>,
        epochs: Map<(ContractAddress, u32), Epoch>,
        claimed: Map<(ContractAddress, u32, ContractAddress), u256>,
        // ---- v2
        protocol_fee_min: u16,
        protocol_fee_max: u16,
        // per launch: the pool fee (fixed at create), the protocol fee it launched with
        launch_pool_fee: Map<ContractAddress, u128>,
        launch_protocol_fee: Map<ContractAddress, u16>,
        // set only while the pad deposits / collects inside Ekubo's lock
        in_lock: bool,
        // ---- v3: where each launch's share of supply went (the fee recipient at create)
        platform_supply_to: Map<ContractAddress, ContractAddress>,
        // the rate FUTURE launches are stamped with (bps of supply), and each launch's own stamp
        platform_supply_bps: u16,
        launch_supply_bps: Map<ContractAddress, u16>,
        // ---- v4: each launch's premium-exempt payers, written once in `create_with_exempt`
        premium_exempt: Map<(ContractAddress, ContractAddress), bool>,
        premium_exempt_count: Map<ContractAddress, u32>,
        premium_exempt_at: Map<(ContractAddress, u32), ContractAddress>,
        // ---- tiered max wallet, per launch: rows (count 0 = no rule), the confirmed tier (only moves up), when the
        // market cap went (and stayed) at or above each higher row's threshold (0 = below), removed by the creator
        mw_count: Map<ContractAddress, u8>,
        mw_from: Map<(ContractAddress, u8), u256>,
        mw_bps: Map<(ContractAddress, u8), u16>,
        mw_tx_bps: Map<(ContractAddress, u8), u16>,
        mw_tier: Map<ContractAddress, u8>,
        mw_since: Map<(ContractAddress, u8), u64>,
        mw_open: Map<ContractAddress, bool>,
    }

    #[event]
    #[derive(Drop, starknet::Event)]
    pub enum Event {
        #[flat]
        OwnableEvent: OwnableComponent::Event,
        #[flat]
        ReentrancyEvent: ReentrancyGuardComponent::Event,
        Created: Created,
        Trade: Trade,
        Complete: Complete,
        Migrated: Migrated,
        LpFeesCollected: LpFeesCollected,
        CreatorTransferred: CreatorTransferred,
        ReceiverChanged: ReceiverChanged,
        CommunitySet: CommunitySet,
        CommunityAccrued: CommunityAccrued,
        Claimed: Claimed,
        RolledOver: RolledOver,
        FeeRecipientSet: FeeRecipientSet,
        FeesSet: FeesSet,
        QuoteSet: QuoteSet,
        CreationPausedSet: CreationPausedSet,
        ProtocolFeeLowered: ProtocolFeeLowered,
        ProtocolFeeRangeSet: ProtocolFeeRangeSet,
        PlatformSupplySent: PlatformSupplySent,
        PlatformSupplyBpsSet: PlatformSupplyBpsSet,
        GraduationSurplus: GraduationSurplus,
        PremiumExemptSet: PremiumExemptSet,
        MaxWalletSet: MaxWalletSet,
        MaxWalletTier: MaxWalletTier,
        MaxWalletOpened: MaxWalletOpened,
    }

    // a launch's max-wallet rows, set in its create (never changes; `tier` = the tier at the opening price)
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletSet {
        #[key]
        pub token: ContractAddress,
        pub tiers: Span<WalletTier>,
        pub tier: u8,
    }

    // a higher tier is in force from now on (the market cap held its threshold for TIER_HOLD_SECS)
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletTier {
        #[key]
        pub token: ContractAddress,
        pub tier: u8,
        pub max_bps: u16,
        pub max_tx_bps: u16,
        pub since: u64,
    }

    // the creator removed the rule
    #[derive(Drop, starknet::Event)]
    pub struct MaxWalletOpened {
        #[key]
        pub token: ContractAddress,
        pub by: ContractAddress,
    }

    // v4: a launch's premium-exempt list, set in its create (once; never changes afterwards)
    #[derive(Drop, starknet::Event)]
    pub struct PremiumExemptSet {
        #[key]
        pub token: ContractAddress,
        pub count: u32,
        pub accounts: Span<ContractAddress>,
    }

    #[derive(Drop, starknet::Event)]
    pub struct PlatformSupplyBpsSet {
        pub bps: u16,
    }

    // quote the pool could not take without opening above the curve's last price (only after capped
    // sells grew k): paid to the fee recipient
    #[derive(Drop, starknet::Event)]
    pub struct GraduationSurplus {
        #[key]
        pub token: ContractAddress,
        pub recipient: ContractAddress,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct ProtocolFeeLowered {
        #[key]
        pub token: ContractAddress,
        pub from_bps: u16,
        pub to_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct ProtocolFeeRangeSet {
        pub min_bps: u16,
        pub max_bps: u16,
    }

    // v3: the platform's 1% of a launch's supply, sent in `create`
    #[derive(Drop, starknet::Event)]
    pub struct PlatformSupplySent {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub recipient: ContractAddress,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Created {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub creator: ContractAddress,
        pub quote: ContractAddress,
        pub name: ByteArray,
        pub symbol: ByteArray,
        pub metadata_uri: ByteArray,
        pub virtual_quote_reserves: u256,
        pub virtual_token_reserves: u256,
        pub real_token_reserves: u256,
        pub token_total_supply: u256,
        pub protocol_fee_bps: u16,
        pub creator_fee_bps: u16,
        pub lp_creator_share_bps: u16,
        pub launch_fee_bps: u16,
        pub launch_fee_window: u64,
        pub max_buy_tokens: u256,
        pub max_buy_window: u64,
        pub allowlist_window: u64,
        pub allowlist_count: u32,
        pub timestamp: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Trade {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub user: ContractAddress,
        pub recipient: ContractAddress,
        pub is_buy: bool,
        // buys: total paid; sells: net received
        pub quote_amount: u256,
        pub token_amount: u256,
        // buys: curve cost; sells: gross out of the curve
        pub curve_quote: u256,
        pub protocol_fee: u256,
        pub creator_fee: u256,
        pub premium_fee: u256,
        pub virtual_quote_reserves: u256,
        pub virtual_token_reserves: u256,
        pub real_quote_reserves: u256,
        pub real_token_reserves: u256,
        pub timestamp: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Complete {
        #[key]
        pub token: ContractAddress,
        pub user: ContractAddress,
        pub timestamp: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Migrated {
        #[key]
        pub token: ContractAddress,
        pub pool_key: PoolKey,
        pub position_id: u64,
        pub liquidity: u128,
        pub sqrt_ratio: u256,
        pub quote_deposited: u256,
        pub token_deposited: u256,
        pub token_dust_burned: u256,
        pub quote_dust: u256,
        pub timestamp: u64,
    }

    #[derive(Drop, starknet::Event)]
    pub struct LpFeesCollected {
        #[key]
        pub token: ContractAddress,
        pub token_fees: u256,
        pub quote_fees: u256,
        pub creator_token: u256,
        pub creator_quote: u256,
        // v2: the platform's part (its protocol fee of the pool's volume) and the rate applied
        pub platform_token: u256,
        pub platform_quote: u256,
        pub protocol_fee_bps: u16,
        // the wallet paid the creator's part, or zero when it went to the community (quote part
        // accrued to the epoch, token part burned)
        pub creator_paid_to: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CreatorTransferred {
        #[key]
        pub token: ContractAddress,
        pub from: ContractAddress,
        pub to: ContractAddress,
    }

    // One share's receiver or mode changed (share: 'creator' | 'lp'; by: who changed it).
    #[derive(Drop, starknet::Event)]
    pub struct ReceiverChanged {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub share: felt252,
        pub old_receiver: ContractAddress,
        pub old_community: bool,
        pub new_receiver: ContractAddress,
        pub new_community: bool,
        pub epoch: u32,
        pub by: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CommunitySet {
        #[key]
        pub token: ContractAddress,
        pub epoch: u32,
        pub root: felt252,
        pub total_weight: u128,
        pub snapshot_ref: felt252,
        pub creator_share: bool,
        pub lp_share: bool,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CommunityAccrued {
        #[key]
        pub token: ContractAddress,
        pub epoch: u32,
        pub share: felt252,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct Claimed {
        #[key]
        pub token: ContractAddress,
        #[key]
        pub holder: ContractAddress,
        pub epoch: u32,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct RolledOver {
        #[key]
        pub token: ContractAddress,
        pub from_epoch: u32,
        pub to_epoch: u32,
        pub amount: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeeRecipientSet {
        pub recipient: ContractAddress,
    }

    #[derive(Drop, starknet::Event)]
    pub struct FeesSet {
        pub protocol_fee_bps: u16,
        pub creator_fee_bps: u16,
        pub lp_creator_share_bps: u16,
    }

    #[derive(Drop, starknet::Event)]
    pub struct QuoteSet {
        #[key]
        pub quote: ContractAddress,
        pub initial_virtual_quote: u256,
        pub floor: u256,
    }

    #[derive(Drop, starknet::Event)]
    pub struct CreationPausedSet {
        pub paused: bool,
    }

    #[constructor]
    fn constructor(
        ref self: ContractState,
        owner: ContractAddress,
        fee_recipient: ContractAddress,
        ekubo_core: ContractAddress,
        ekubo_positions: ContractAddress,
        token_class_hash: ClassHash,
        pool_fee: u128,
        pool_tick_spacing: u128,
        quote: ContractAddress,
        initial_virtual_quote: u256,
        virtual_quote_floor: u256,
        protocol_fee_bps: u16,
        creator_fee_bps: u16,
        lp_creator_share_bps: u16,
        protocol_fee_min: u16,
        protocol_fee_max: u16,
    ) {
        assert(ekubo_core.is_non_zero() && ekubo_positions.is_non_zero(), 'ZERO_EKUBO');
        // v2: `pool_fee` is the LP BASE fee; each launch's pool fee adds its protocol fee
        assert(pool_fee.into() < Q128_V2 / 2, 'POOL_FEE');
        self._set_protocol_fee_range(protocol_fee_min, protocol_fee_max);
        assert(pool_tick_spacing > 0 && pool_tick_spacing <= 354892, 'TICK_SPACING');
        self.ownable.initializer(owner);
        self.core.write(ekubo_core);
        self.positions.write(ekubo_positions);
        self.token_class_hash.write(token_class_hash);
        self.pool_fee.write(pool_fee);
        self.pool_tick_spacing.write(pool_tick_spacing);
        self._set_fee_recipient(fee_recipient);
        self._set_fees(protocol_fee_bps, creator_fee_bps, lp_creator_share_bps);
        self._set_quote(quote, initial_virtual_quote, virtual_quote_floor);
        self.platform_supply_bps.write(DEFAULT_PLATFORM_SUPPLY_BPS);
        // Register as an Ekubo extension: before_initialize_pool (refuses every pool opening not
        // made by this contract) and before_update_position (refuses every liquidity change not
        // made by this contract). Ekubo never calls an extension for its own actions.
        IEkuboCoreDispatcher { contract_address: ekubo_core }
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

    #[abi(embed_v0)]
    impl PadImpl of super::IStarkPadCurveV4<ContractState> {
        fn create(
            ref self: ContractState, params: CreateParams, allowlist: Span<ContractAddress>,
        ) -> ContractAddress {
            self.reentrancy.start();
            let token = self._create(params, allowlist, array![].span(), array![].span());
            self.reentrancy.end();
            token
        }

        fn create_with_exempt(
            ref self: ContractState,
            params: CreateParams,
            allowlist: Span<ContractAddress>,
            premium_exempt: Span<ContractAddress>,
        ) -> ContractAddress {
            self.reentrancy.start();
            let token = self._create(params, allowlist, premium_exempt, array![].span());
            self.reentrancy.end();
            token
        }

        fn create_with_limits(
            ref self: ContractState,
            params: CreateParams,
            allowlist: Span<ContractAddress>,
            premium_exempt: Span<ContractAddress>,
            max_wallet: Span<WalletTier>,
        ) -> ContractAddress {
            self.reentrancy.start();
            let token = self._create(params, allowlist, premium_exempt, max_wallet);
            self.reentrancy.end();
            token
        }

        fn buy(
            ref self: ContractState,
            token: ContractAddress,
            amount: u256,
            max_quote_cost: u256,
            recipient: ContractAddress,
        ) -> BuyBreakdown {
            self.reentrancy.start();
            let (launch, curve) = self._live(token);
            let caller = get_caller_address();
            let premium = self._premium_bps(token, @launch, caller, self._direct(caller));
            let b = math::buy_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_token_reserves,
                amount,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
                premium,
            );
            assert(b.total <= max_quote_cost, 'TOO_MUCH_QUOTE_REQUIRED');
            self._settle_buy(token, launch, curve, b, caller, recipient);
            self.reentrancy.end();
            b
        }

        fn buy_exact_in(
            ref self: ContractState,
            token: ContractAddress,
            quote_in: u256,
            min_tokens_out: u256,
            recipient: ContractAddress,
        ) -> BuyBreakdown {
            self.reentrancy.start();
            let (launch, curve) = self._live(token);
            let caller = get_caller_address();
            let premium = self._premium_bps(token, @launch, caller, self._direct(caller));
            let b = math::buy_exact_in_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_token_reserves,
                quote_in,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
                premium,
            );
            assert(b.tokens >= min_tokens_out, 'TOO_LITTLE_TOKENS_RECEIVED');
            assert(b.total <= quote_in, 'EXACT_IN_OVERSPEND');
            self._settle_buy(token, launch, curve, b, caller, recipient);
            self.reentrancy.end();
            b
        }

        fn buy_exact_in_bundle(
            ref self: ContractState, token: ContractAddress, buys: Span<BundleBuy>,
        ) -> u256 {
            self.reentrancy.start();
            assert(buys.len() > 0 && buys.len() <= MAX_BUNDLE, 'BUNDLE_LEN');
            let (launch, mut curve) = self._live(token);
            let caller = get_caller_address();
            let now = get_block_timestamp();
            let opening = self._is_opening(@launch, caller);
            let premium = self._premium_bps(token, @launch, caller, self._direct(caller));
            let mw_caps = self._mw_begin(token, now);
            if launch.allowlist_window != 0
                && now < launch.created_at + launch.allowlist_window
                && !opening {
                assert(self.allowlisted.read((token, caller)), 'NOT_ALLOWLISTED');
            }
            let capped = launch.max_buy_tokens != 0
                && now < launch.created_at + launch.max_buy_window
                && !opening;
            let mut bought = if capped {
                self.bought_in_window.read((token, caller))
            } else {
                0
            };
            let t = IERC20Dispatcher { contract_address: token };
            let mut pay: u256 = 0;
            let mut platform_fee: u256 = 0;
            let mut creator_fee: u256 = 0;
            let mut tokens_all: u256 = 0;
            for b in buys {
                let b = *b;
                assert(b.recipient.is_non_zero(), 'ZERO_RECIPIENT');
                let br = math::buy_exact_in_breakdown(
                    curve.virtual_quote_reserves,
                    curve.virtual_token_reserves,
                    curve.real_token_reserves,
                    b.quote_in,
                    launch.protocol_fee_bps,
                    launch.creator_fee_bps,
                    premium,
                );
                assert(br.tokens > 0, 'ZERO_TOKENS');
                assert(br.tokens >= b.min_tokens_out, 'TOO_LITTLE_TOKENS_RECEIVED');
                assert(br.total <= b.quote_in, 'EXACT_IN_OVERSPEND');
                if capped {
                    bought += br.tokens;
                    assert(bought <= launch.max_buy_tokens, 'MAX_BUY_EXCEEDED');
                }
                curve.virtual_quote_reserves += br.curve_cost;
                curve.virtual_token_reserves -= br.tokens;
                curve.real_quote_reserves += br.curve_cost;
                curve.real_token_reserves -= br.tokens;
                // graduation happens in a normal buy, never inside a bundle
                assert(curve.real_token_reserves != 0, 'BUNDLE_COMPLETES_CURVE');
                pay += br.total;
                platform_fee += br.protocol_fee + br.premium_fee;
                creator_fee += br.creator_fee;
                tokens_all += br.tokens;
                assert(t.transfer(b.recipient, br.tokens), 'TOKEN_TRANSFER_FAILED');
                self._mw_check(token, b.recipient, mw_caps, br.tokens);
                self
                    .emit(
                        Trade {
                            token,
                            user: caller,
                            recipient: b.recipient,
                            is_buy: true,
                            quote_amount: br.total,
                            token_amount: br.tokens,
                            curve_quote: br.curve_cost,
                            protocol_fee: br.protocol_fee,
                            creator_fee: br.creator_fee,
                            premium_fee: br.premium_fee,
                            virtual_quote_reserves: curve.virtual_quote_reserves,
                            virtual_token_reserves: curve.virtual_token_reserves,
                            real_quote_reserves: curve.real_quote_reserves,
                            real_token_reserves: curve.real_token_reserves,
                            timestamp: now,
                        },
                    );
            }
            if capped {
                self.bought_in_window.write((token, caller), bought);
            }
            self.curves.write(token, curve);
            self._mw_track(token, @curve, now);
            let q = IERC20Dispatcher { contract_address: launch.quote };
            assert(q.transfer_from(caller, get_contract_address(), pay), 'QUOTE_TRANSFER_FAILED');
            self._pay(q, self.fee_recipient.read(), platform_fee);
            self._creator_fee_out(token, q, launch.creator, creator_fee);
            self.reentrancy.end();
            tokens_all
        }

        fn sell(
            ref self: ContractState, token: ContractAddress, amount: u256, min_quote_output: u256,
        ) -> SellBreakdown {
            self.reentrancy.start();
            let (launch, mut curve) = self._live(token);
            assert(amount > 0, 'ZERO_AMOUNT');
            // a tier whose hold has run confirms before this sell can move the price below it
            self._mw_begin(token, get_block_timestamp());
            // tokens can only have come off this curve, or be the platform's cut (counted as sold at
            // create, with no quote behind it: the payout is capped at the real reserve, math::sell_breakdown)
            let (cut, _, real_token0, _) = supply_split(self.launch_supply_bps.read(token));
            assert(
                curve.real_token_reserves + amount <= real_token0 + cut,
                'SELL_EXCEEDS_SOLD',
            );
            let s = math::sell_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_quote_reserves,
                amount,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
            );
            assert(s.net > 0, 'ZERO_OUT');
            assert(s.net >= min_quote_output, 'TOO_LITTLE_QUOTE_RECEIVED');
            let caller = get_caller_address();
            let this = get_contract_address();
            assert(
                IERC20Dispatcher { contract_address: token }.transfer_from(caller, this, amount),
                'TOKEN_TRANSFER_FAILED',
            );
            curve.virtual_quote_reserves -= s.gross;
            curve.virtual_token_reserves += amount;
            curve.real_quote_reserves -= s.gross;
            curve.real_token_reserves += amount;
            self.curves.write(token, curve);
            self._mw_track(token, @curve, get_block_timestamp());
            let q = IERC20Dispatcher { contract_address: launch.quote };
            self._pay(q, self.fee_recipient.read(), s.protocol_fee);
            self._creator_fee_out(token, q, launch.creator, s.creator_fee);
            self._pay(q, caller, s.net);
            self
                .emit(
                    Trade {
                        token,
                        user: caller,
                        recipient: caller,
                        is_buy: false,
                        quote_amount: s.net,
                        token_amount: amount,
                        curve_quote: s.gross,
                        protocol_fee: s.protocol_fee,
                        creator_fee: s.creator_fee,
                        premium_fee: 0,
                        virtual_quote_reserves: curve.virtual_quote_reserves,
                        virtual_token_reserves: curve.virtual_token_reserves,
                        real_quote_reserves: curve.real_quote_reserves,
                        real_token_reserves: curve.real_token_reserves,
                        timestamp: get_block_timestamp(),
                    },
                );
            self.reentrancy.end();
            s
        }

        fn migrate(ref self: ContractState, token: ContractAddress) {
            self.reentrancy.start();
            self._migrate(token);
            self.reentrancy.end();
        }

        fn collect_lp_fees(ref self: ContractState, token: ContractAddress) -> (u128, u128) {
            self.reentrancy.start();
            assert(self.launches.read(token).exists, 'UNKNOWN_TOKEN');
            assert(self.curves.read(token).migrated, 'NOT_MIGRATED');
            let r = self._settle_lp(token);
            self.reentrancy.end();
            r
        }

        fn transfer_creator(
            ref self: ContractState, token: ContractAddress, new_creator: ContractAddress,
        ) {
            self.reentrancy.start();
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            assert(get_caller_address() == launch.creator, 'NOT_CREATOR');
            // a share the platform gave to the holders is theirs: only the platform moves it back
            assert(!self.creator_community.read(token), 'SHARE_IS_COMMUNITY');
            assert(new_creator.is_non_zero(), 'ZERO_ADDRESS');
            self._settle_if_migrated(token);
            let before = self._receivers(token);
            self._write_creator(token, new_creator);
            let after = self._receivers(token);
            self._emit_changes(token, before, after);
            self.reentrancy.end();
        }

        fn claim(
            ref self: ContractState,
            token: ContractAddress,
            epoch: u32,
            holder: ContractAddress,
            weight: u128,
            proof: Span<felt252>,
        ) -> u256 {
            self.reentrancy.start();
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            assert(holder.is_non_zero(), 'ZERO_ADDRESS');
            assert(proof.len() <= MAX_PROOF_LEN, 'PROOF_LEN');
            let mut e = self.epochs.read((token, epoch));
            assert(e.root != 0, 'NO_EPOCH');
            assert(weight != 0, 'ZERO_WEIGHT');
            let leaf = community_leaf(token, epoch, holder, weight);
            assert(merkle_root_of(leaf, proof) == e.root, 'BAD_PROOF');
            let owed = self._entitled(@e, weight);
            let done = self.claimed.read((token, epoch, holder));
            assert(owed > done, 'NOTHING_TO_CLAIM');
            let amount = owed - done;
            self.claimed.write((token, epoch, holder), owed);
            e.claimed += amount;
            assert(e.claimed <= e.accrued, 'OVERCLAIM');
            self.epochs.write((token, epoch), e);
            self._pay(IERC20Dispatcher { contract_address: launch.quote }, holder, amount);
            self.emit(Claimed { token, holder, epoch, amount });
            self.reentrancy.end();
            amount
        }

        fn roll_over(ref self: ContractState, token: ContractAddress, epoch: u32) -> u256 {
            self.reentrancy.start();
            let current = self.community_epoch.read(token);
            assert(epoch != 0 && epoch < current, 'NOT_AN_OLD_EPOCH');
            let next = self.epochs.read((token, epoch + 1));
            assert(get_block_timestamp() >= next.started_at + ROLLOVER_DELAY, 'TOO_EARLY');
            let mut old = self.epochs.read((token, epoch));
            let amount = old.accrued - old.claimed;
            if amount != 0 {
                // the old epoch is closed: its accrual is what was claimed of it
                old.accrued = old.claimed;
                self.epochs.write((token, epoch), old);
                let mut cur = self.epochs.read((token, current));
                cur.accrued += amount;
                self.epochs.write((token, current), cur);
                self.emit(RolledOver { token, from_epoch: epoch, to_epoch: current, amount });
            }
            self.reentrancy.end();
            amount
        }

        fn admin_set_creator(
            ref self: ContractState, token: ContractAddress, new_creator: ContractAddress,
        ) {
            self.ownable.assert_only_owner();
            self.reentrancy.start();
            assert(self.launches.read(token).exists, 'UNKNOWN_TOKEN');
            assert(new_creator.is_non_zero(), 'ZERO_ADDRESS');
            self._settle_if_migrated(token);
            let before = self._receivers(token);
            self._write_creator(token, new_creator);
            self.creator_community.write(token, false);
            let after = self._receivers(token);
            self._emit_changes(token, before, after);
            self.reentrancy.end();
        }

        fn admin_set_lock_beneficiary(
            ref self: ContractState, token: ContractAddress, beneficiary: ContractAddress,
        ) {
            self.ownable.assert_only_owner();
            self.reentrancy.start();
            assert(self.launches.read(token).exists, 'UNKNOWN_TOKEN');
            self._settle_if_migrated(token);
            let before = self._receivers(token);
            self.lock_to.write(token, beneficiary);
            self.lp_community.write(token, false);
            let after = self._receivers(token);
            self._emit_changes(token, before, after);
            self.reentrancy.end();
        }

        fn admin_set_community(
            ref self: ContractState,
            token: ContractAddress,
            creator_share: bool,
            lp_share: bool,
            root: felt252,
            total_weight: u128,
            snapshot_ref: felt252,
        ) {
            self.ownable.assert_only_owner();
            self.reentrancy.start();
            assert(self.launches.read(token).exists, 'UNKNOWN_TOKEN');
            self._settle_if_migrated(token);
            let before = self._receivers(token);
            if creator_share || lp_share {
                assert(root != 0 && total_weight != 0, 'BAD_SNAPSHOT');
                let epoch = self.community_epoch.read(token) + 1;
                self.community_epoch.write(token, epoch);
                self
                    .epochs
                    .write(
                        (token, epoch),
                        Epoch {
                            root,
                            total_weight,
                            accrued: 0,
                            claimed: 0,
                            snapshot_ref,
                            started_at: get_block_timestamp(),
                        },
                    );
                self
                    .emit(
                        CommunitySet {
                            token, epoch, root, total_weight, snapshot_ref, creator_share, lp_share,
                        },
                    );
            } else {
                assert(root == 0 && total_weight == 0, 'BAD_SNAPSHOT');
            }
            self.creator_community.write(token, creator_share);
            self.lp_community.write(token, lp_share);
            let after = self._receivers(token);
            self._emit_changes(token, before, after);
            self.reentrancy.end();
        }

        fn get_curve(self: @ContractState, token: ContractAddress) -> Curve {
            self.curves.read(token)
        }

        fn get_launch(self: @ContractState, token: ContractAddress) -> Launch {
            self.launches.read(token)
        }

        fn get_config(self: @ContractState) -> PadConfig {
            let (_, v_token0, real_token0, pool0) = supply_split(self.platform_supply_bps.read());
            PadConfig {
                ekubo_core: self.core.read(),
                ekubo_positions: self.positions.read(),
                token_class_hash: self.token_class_hash.read(),
                pool_fee: self.pool_fee.read(),
                pool_tick_spacing: self.pool_tick_spacing.read(),
                fee_recipient: self.fee_recipient.read(),
                protocol_fee_bps: self.protocol_fee_bps.read(),
                creator_fee_bps: self.creator_fee_bps.read(),
                lp_creator_share_bps: self.lp_creator_share_bps.read(),
                creation_paused: self.creation_paused.read(),
                total_supply: math::TOTAL_SUPPLY,
                initial_virtual_token_reserves: v_token0,
                initial_real_token_reserves: real_token0,
                migration_token_reserve: pool0,
                token_decimals: math::TOKEN_DECIMALS,
            }
        }

        fn initial_virtual_quote(self: @ContractState, quote: ContractAddress) -> u256 {
            self.initial_virtual_quote.read(quote)
        }

        fn virtual_quote_floor(self: @ContractState, quote: ContractAddress) -> u256 {
            self.virtual_quote_floor.read(quote)
        }

        fn pool_key(self: @ContractState, token: ContractAddress) -> PoolKey {
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            self._pool_key(token, launch.quote)
        }

        fn receivers(self: @ContractState, token: ContractAddress) -> Receivers {
            assert(self.launches.read(token).exists, 'UNKNOWN_TOKEN');
            self._receivers(token)
        }

        fn epoch(self: @ContractState, token: ContractAddress, epoch: u32) -> Epoch {
            self.epochs.read((token, epoch))
        }

        fn claimed(
            self: @ContractState, token: ContractAddress, epoch: u32, holder: ContractAddress,
        ) -> u256 {
            self.claimed.read((token, epoch, holder))
        }

        fn claimable(
            self: @ContractState,
            token: ContractAddress,
            epoch: u32,
            holder: ContractAddress,
            weight: u128,
        ) -> u256 {
            let e = self.epochs.read((token, epoch));
            if e.root == 0 || weight == 0 || weight > e.total_weight {
                return 0;
            }
            let owed = self._entitled(@e, weight);
            let done = self.claimed.read((token, epoch, holder));
            // never more than the epoch has left (a rolled-over epoch has nothing left)
            let left = e.accrued - e.claimed;
            if owed > done {
                let due = owed - done;
                if due < left {
                    due
                } else {
                    left
                }
            } else {
                0
            }
        }

        fn leaf(
            self: @ContractState,
            token: ContractAddress,
            epoch: u32,
            holder: ContractAddress,
            weight: u128,
        ) -> felt252 {
            community_leaf(token, epoch, holder, weight)
        }

        fn is_allowlisted(
            self: @ContractState, token: ContractAddress, account: ContractAddress,
        ) -> bool {
            self.allowlisted.read((token, account))
        }

        fn quote_buy(
            self: @ContractState, token: ContractAddress, amount: u256, buyer: ContractAddress,
        ) -> BuyBreakdown {
            let (launch, curve) = self._live(token);
            math::buy_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_token_reserves,
                amount,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
                self._premium_bps(token, @launch, buyer, true),
            )
        }

        fn quote_buy_exact_in(
            self: @ContractState, token: ContractAddress, quote_in: u256, buyer: ContractAddress,
        ) -> BuyBreakdown {
            let (launch, curve) = self._live(token);
            math::buy_exact_in_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_token_reserves,
                quote_in,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
                self._premium_bps(token, @launch, buyer, true),
            )
        }

        fn quote_sell(self: @ContractState, token: ContractAddress, amount: u256) -> SellBreakdown {
            let (launch, curve) = self._live(token);
            math::sell_breakdown(
                curve.virtual_quote_reserves,
                curve.virtual_token_reserves,
                curve.real_quote_reserves,
                amount,
                launch.protocol_fee_bps,
                launch.creator_fee_bps,
            )
        }

        fn bought_in_window(
            self: @ContractState, token: ContractAddress, account: ContractAddress,
        ) -> u256 {
            self.bought_in_window.read((token, account))
        }

        fn token_count(self: @ContractState) -> u64 {
            self.token_count.read()
        }

        fn token_at(self: @ContractState, index: u64) -> ContractAddress {
            self.token_at.read(index)
        }

        fn set_fee_recipient(ref self: ContractState, recipient: ContractAddress) {
            self.ownable.assert_only_owner();
            self._set_fee_recipient(recipient);
        }

        fn set_fees(
            ref self: ContractState,
            protocol_fee_bps: u16,
            creator_fee_bps: u16,
            lp_creator_share_bps: u16,
        ) {
            self.ownable.assert_only_owner();
            self._set_fees(protocol_fee_bps, creator_fee_bps, lp_creator_share_bps);
        }

        fn set_quote(
            ref self: ContractState, quote: ContractAddress, initial_virtual_quote: u256, floor: u256,
        ) {
            self.ownable.assert_only_owner();
            self._set_quote(quote, initial_virtual_quote, floor);
        }

        fn set_creation_paused(ref self: ContractState, paused: bool) {
            self.ownable.assert_only_owner();
            self.creation_paused.write(paused);
            self.emit(CreationPausedSet { paused });
        }

        fn admin_lower_protocol_fee(ref self: ContractState, token: ContractAddress, new_bps: u16) {
            self.reentrancy.start();
            self.ownable.assert_only_owner();
            let mut launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            let from_bps = launch.protocol_fee_bps;
            assert(new_bps < from_bps, 'FEE_ONLY_DOWN');
            // what the pool earned at the old rate is paid at the old rate
            self._settle_if_migrated(token);
            launch = self.launches.read(token);
            launch.protocol_fee_bps = new_bps;
            self.launches.write(token, launch);
            self.emit(ProtocolFeeLowered { token, from_bps, to_bps: new_bps });
            self.reentrancy.end();
        }

        fn set_protocol_fee_range(ref self: ContractState, min_bps: u16, max_bps: u16) {
            self.ownable.assert_only_owner();
            self._set_protocol_fee_range(min_bps, max_bps);
        }

        fn protocol_fee_range(self: @ContractState) -> (u16, u16) {
            (self.protocol_fee_min.read(), self.protocol_fee_max.read())
        }

        fn fee_terms(self: @ContractState, token: ContractAddress) -> (u128, u16, u16) {
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            (self.launch_pool_fee.read(token), launch.protocol_fee_bps, self.launch_protocol_fee.read(token))
        }

        fn lp_position(self: @ContractState, token: ContractAddress) -> (u128, u128, u128) {
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            if launch.lp_position_id == 0 {
                return (0, 0, 0);
            }
            let key = self._pool_key(token, launch.quote);
            let r: GetPositionWithFeesResult = IEkuboCoreV2Dispatcher { contract_address: self.core.read() }
                .get_position_with_fees(
                    key,
                    PositionKey {
                        salt: launch.lp_position_id.into(),
                        owner: get_contract_address(),
                        bounds: full_range_bounds(key.tick_spacing),
                    },
                );
            (r.position.liquidity, r.fees0, r.fees1)
        }

        fn platform_supply(self: @ContractState, token: ContractAddress) -> (ContractAddress, u256) {
            if !self.launches.read(token).exists {
                return (Zero::zero(), 0);
            }
            let (cut, _, _, _) = supply_split(self.launch_supply_bps.read(token));
            (self.platform_supply_to.read(token), cut)
        }

        fn platform_supply_terms(self: @ContractState) -> (u16, u256) {
            let bps = self.platform_supply_bps.read();
            let (cut, _, _, _) = supply_split(bps);
            (bps, cut)
        }

        fn set_platform_supply_bps(ref self: ContractState, bps: u16) {
            self.ownable.assert_only_owner();
            assert(bps <= MAX_PLATFORM_SUPPLY_BPS, 'SUPPLY_BPS');
            self.platform_supply_bps.write(bps);
            self.emit(PlatformSupplyBpsSet { bps });
        }

        fn is_premium_exempt(
            self: @ContractState, token: ContractAddress, account: ContractAddress,
        ) -> bool {
            self.premium_exempt.read((token, account))
        }

        fn premium_exempt_count(self: @ContractState, token: ContractAddress) -> u32 {
            self.premium_exempt_count.read(token)
        }

        fn premium_exempt_list(self: @ContractState, token: ContractAddress) -> Array<ContractAddress> {
            let n = self.premium_exempt_count.read(token);
            let mut out: Array<ContractAddress> = array![];
            let mut i: u32 = 0;
            while i < n {
                out.append(self.premium_exempt_at.read((token, i)));
                i += 1;
            }
            out
        }

        fn premium_now(self: @ContractState, token: ContractAddress, buyer: ContractAddress) -> u16 {
            let (launch, _) = self._live(token);
            self._premium_bps(token, @launch, buyer, true)
        }

        fn premium_limits(self: @ContractState) -> (u16, u64, u32) {
            (MAX_LAUNCH_FEE_BPS, MAX_LAUNCH_FEE_WINDOW_V4, MAX_PREMIUM_EXEMPT)
        }

        fn open_max_wallet(ref self: ContractState, token: ContractAddress) {
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            let by = get_caller_address();
            assert(by == launch.creator, 'ONLY_CREATOR');
            assert(self.mw_count.read(token) != 0 && !self.mw_open.read(token), 'NO_MAX_WALLET');
            self.mw_open.write(token, true);
            self.emit(MaxWalletOpened { token, by });
        }

        fn max_wallet_tiers(self: @ContractState, token: ContractAddress) -> Array<WalletTier> {
            let n = self.mw_count.read(token);
            let mut out: Array<WalletTier> = array![];
            let mut k: u8 = 0;
            while k < n {
                out
                    .append(
                        WalletTier {
                            from_mcap: self.mw_from.read((token, k)),
                            max_bps: self.mw_bps.read((token, k)),
                            max_tx_bps: self.mw_tx_bps.read((token, k)),
                        },
                    );
                k += 1;
            }
            out
        }

        fn max_wallet_status(self: @ContractState, token: ContractAddress) -> MaxWalletStatus {
            let n = self.mw_count.read(token);
            let curve = self.curves.read(token);
            let mcap = if curve.virtual_token_reserves == 0 {
                0
            } else {
                curve_mcap(curve.virtual_quote_reserves, curve.virtual_token_reserves)
            };
            let removed = self.mw_open.read(token);
            let mut st = MaxWalletStatus {
                tiers: n, tier: 0, max_bps: 10000, max_tokens: 0, mcap, pending_tier: 0, pending_at: 0,
                pending_max_tokens: 0, removed, max_tx_bps: 10000, max_tx_tokens: 0, pending_max_tx_tokens: 0,
            };
            if n == 0 {
                return st;
            }
            let now = get_block_timestamp();
            let tier = self._mw_matured(token, n, now);
            st.tier = tier;
            if removed || curve.complete {
                return st;
            }
            st.max_bps = self.mw_bps.read((token, tier));
            st.max_tokens = self._mw_cap_of(token, tier);
            st.max_tx_bps = self._mw_tx_bps_of(token, tier);
            st.max_tx_tokens = self._mw_tx_cap_of(token, tier);
            // the highest tier whose hold is running (the market cap is at or above it now)
            let mut k = n - 1;
            while k > tier {
                let since = self.mw_since.read((token, k));
                if since != 0 {
                    st.pending_tier = k;
                    st.pending_at = since + TIER_HOLD_SECS;
                    st.pending_max_tokens = self._mw_cap_of(token, k);
                    st.pending_max_tx_tokens = self._mw_tx_cap_of(token, k);
                    break;
                }
                k -= 1;
            }
            st
        }

        fn max_wallet_limits(self: @ContractState) -> (u8, u16, u64) {
            (MAX_WALLET_TIERS, MIN_WALLET_TIER_BPS, TIER_HOLD_SECS)
        }
    }

    // ---- Ekubo extension: refuse every pool initialisation that is not ours
    #[abi(embed_v0)]
    impl ExtensionImpl of IExtension<ContractState> {
        fn before_initialize_pool(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129,
        ) {
            // Ekubo never calls this when the caller is the pad itself, so reaching here means
            // somebody else tried to open (or pre-open) a pad pool.
            assert(caller == get_contract_address(), 'PAD_POOL_ONLY');
        }
        fn after_initialize_pool(
            ref self: ContractState, caller: ContractAddress, pool_key: PoolKey, initial_tick: i129,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
        fn before_swap(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            params: SwapParameters,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
        fn after_swap(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            params: SwapParameters,
            delta: Delta,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
        fn before_update_position(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            params: UpdatePositionParameters,
        ) {
            // Ekubo never calls this for the pad's own deposit, so reaching here means somebody
            // else is adding or removing liquidity in a pad pool: refused, always. (Zero-liquidity
            // updates move nothing: Positions refreshes an extension pool's price with one.)
            if params.liquidity_delta.mag != 0 {
                core::panic_with_felt252('PAD_LP_LOCKED');
            }
        }
        fn after_update_position(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            params: UpdatePositionParameters,
            delta: Delta,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
        fn before_collect_fees(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            salt: felt252,
            bounds: Bounds,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
        fn after_collect_fees(
            ref self: ContractState,
            caller: ContractAddress,
            pool_key: PoolKey,
            salt: felt252,
            bounds: Bounds,
            delta: Delta,
        ) {
            // not registered: Ekubo never calls it. A no-op (not a panic), so a future Core
            // that did would not brick swaps or positions in pad pools.
        }
    }

    // ---- Ekubo lock callback: used only to move an EMPTY pool's price to the exact target
    #[abi(embed_v0)]
    impl LockerImpl of ILocker<ContractState> {
        fn locked(ref self: ContractState, id: u32, data: Span<felt252>) -> Span<felt252> {
            let core = IEkuboCoreDispatcher { contract_address: self.core.read() };
            assert(get_caller_address() == core.contract_address, 'NOT_CORE');
            let mut d = data;
            let action: felt252 = Serde::deserialize(ref d).unwrap();
            if action == ACT_DEPOSIT || action == ACT_COLLECT {
                assert(self.in_lock.read(), 'NOT_LOCKING');
                return self._locked_v2(action, d);
            }
            assert(action == ACT_SNAP, 'BAD_ACTION');
            assert(self.migrating.read(), 'NOT_MIGRATING');
            let key: PoolKey = Serde::deserialize(ref d).unwrap();
            let target: u256 = Serde::deserialize(ref d).unwrap();
            assert(core.get_pool_liquidity(key) == 0, 'POOL_HAS_LIQUIDITY');
            let price = core.get_pool_price(key).sqrt_ratio;
            if price != target {
                // exact-input of 1 unit toward the target: through zero liquidity nothing is
                // consumed, the price simply lands on the limit.
                let delta = core
                    .swap(
                        key,
                        SwapParameters {
                            amount: i129 { mag: 1, sign: false },
                            is_token1: target > price,
                            sqrt_ratio_limit: target,
                            skip_ahead: 0,
                        },
                    );
                assert(delta.amount0.mag == 0 && delta.amount1.mag == 0, 'SNAP_NOT_FREE');
            }
            array![].span()
        }
    }

    #[generate_trait]
    impl InternalImpl of InternalTrait {
        // v3's create plus the v4 rules: the premium window cap and the premium-exempt list.
        fn _create(
            ref self: ContractState,
            params: CreateParams,
            allowlist: Span<ContractAddress>,
            premium_exempt: Span<ContractAddress>,
            max_wallet: Span<WalletTier>,
        ) -> ContractAddress {
            assert(!self.creation_paused.read(), 'CREATION_PAUSED');
            let CreateParams {
                name,
                symbol,
                metadata_uri,
                quote,
                salt,
                virtual_quote,
                launch_fee_bps,
                launch_fee_window,
                max_buy_bps,
                max_buy_window,
                allowlist_window,
                expected_protocol_fee_bps,
                expected_creator_fee_bps,
                expected_lp_creator_share_bps,
            } = params;
            // a quote is enabled while its default is set; the floor is fixed forever
            assert(self.initial_virtual_quote.read(quote) != 0, 'QUOTE_NOT_ALLOWED');
            let floor = self.virtual_quote_floor.read(quote);
            assert(floor != 0 && virtual_quote >= floor, 'VIRTUAL_QUOTE_BELOW_FLOOR');
            assert(virtual_quote <= MAX_INITIAL_VIRTUAL_QUOTE, 'VIRTUAL_QUOTE_RANGE');
            // v2: the creator CHOOSES the protocol fee inside the owner's range (never above 6%);
            // the rest of the terms must be the ones the creator reviewed.
            assert(
                expected_protocol_fee_bps >= self.protocol_fee_min.read()
                    && expected_protocol_fee_bps <= self.protocol_fee_max.read()
                    && expected_protocol_fee_bps <= MAX_PROTOCOL_FEE_BPS,
                'PROTOCOL_FEE_RANGE',
            );
            assert(
                self.creator_fee_bps.read() == expected_creator_fee_bps
                    && self.lp_creator_share_bps.read() == expected_lp_creator_share_bps,
                'TERMS_CHANGED',
            );
            assert(name.len() > 0 && name.len() <= 64, 'NAME_LEN');
            assert(symbol.len() > 0 && symbol.len() <= 16, 'SYMBOL_LEN');
            assert(metadata_uri.len() <= 512, 'URI_LEN');
            assert(launch_fee_bps <= MAX_LAUNCH_FEE_BPS, 'LAUNCH_FEE_BPS');
            // v4: the premium is gone within 5 minutes (v1-v3 allowed an hour)
            assert(launch_fee_window <= MAX_LAUNCH_FEE_WINDOW_V4, 'LAUNCH_FEE_WINDOW');
            assert((launch_fee_bps == 0) == (launch_fee_window == 0), 'LAUNCH_FEE_PAIR');
            assert(max_buy_window <= MAX_MAX_BUY_WINDOW, 'MAX_BUY_WINDOW');
            assert((max_buy_bps == 0) == (max_buy_window == 0), 'MAX_BUY_PAIR');
            assert(max_buy_bps == 0 || max_buy_bps >= MIN_MAX_BUY_BPS, 'MAX_BUY_BPS');
            assert(max_buy_bps <= 10000, 'MAX_BUY_BPS');
            assert(allowlist_window <= MAX_ALLOWLIST_WINDOW, 'ALLOWLIST_WINDOW');
            assert((allowlist_window == 0) == (allowlist.len() == 0), 'ALLOWLIST_PAIR');
            assert(allowlist.len() <= MAX_ALLOWLIST, 'ALLOWLIST_LEN');
            // v4: the premium-exempt list only exists next to a premium, and is short
            assert(premium_exempt.len() <= MAX_PREMIUM_EXEMPT, 'EXEMPT_LEN');
            assert(launch_fee_bps != 0 || premium_exempt.len() == 0, 'EXEMPT_WITHOUT_PREMIUM');
            // tiered max wallet: <= 4 rows, the first from 0, thresholds strictly up, each 0.5%..100%
            assert(max_wallet.len() <= MAX_WALLET_TIERS.into(), 'MAX_WALLET_TIERS');
            let mut prev: u256 = 0;
            let mut i: u32 = 0;
            for row in max_wallet {
                let row = *row;
                assert(row.max_bps >= MIN_WALLET_TIER_BPS && row.max_bps <= 10000, 'MAX_WALLET_BPS');
                // max per buy: 0 = the row's max wallet; else 0.5%..the row's max wallet (never looser)
                assert(
                    row.max_tx_bps == 0 || (row.max_tx_bps >= MIN_WALLET_TIER_BPS && row.max_tx_bps <= row.max_bps),
                    'MAX_TX_BPS',
                );
                if i == 0 {
                    assert(row.from_mcap == 0, 'MAX_WALLET_FROM');
                } else {
                    assert(row.from_mcap > prev, 'MAX_WALLET_FROM');
                }
                prev = row.from_mcap;
                i += 1;
            }

            let creator = get_caller_address();
            let this = get_contract_address();
            let mut calldata: Array<felt252> = array![];
            name.serialize(ref calldata);
            symbol.serialize(ref calldata);
            metadata_uri.serialize(ref calldata);
            math::TOTAL_SUPPLY.serialize(ref calldata);
            this.serialize(ref calldata);
            creator.serialize(ref calldata);
            // the creator is in the salt, so nobody else can take a creator's planned address
            let deploy_salt = poseidon_hash_span(array![creator.into(), salt].span());
            let (token, _) = deploy_syscall(
                self.token_class_hash.read(), deploy_salt, calldata.span(), false,
            )
                .unwrap_syscall();
            assert(token != quote, 'TOKEN_IS_QUOTE');
            // v3: the platform's share of the supply (0.5% by default), PAID now, on every launch. The
            // curve counts it as already sold: the rest is the curve's allocation plus the pool's.
            let bps = self.platform_supply_bps.read();
            let (cut, v_token0, real_token0, _) = supply_split(bps);
            let platform = self.fee_recipient.read();
            if cut != 0 {
                assert(
                    IERC20Dispatcher { contract_address: token }.transfer(platform, cut),
                    'PLATFORM_SUPPLY',
                );
            }
            self.platform_supply_to.write(token, platform);
            self.launch_supply_bps.write(token, bps);
            self.emit(PlatformSupplySent { token, recipient: platform, amount: cut });

            // v4: the premium-exempt payers, written once (a fresh token address has no entries; no setter
            // exists). The creator is refused: its premium-free buys are the opening ones in the launch second.
            let mut n_exempt: u32 = 0;
            for a in premium_exempt {
                let a = *a;
                assert(a.is_non_zero(), 'EXEMPT_ZERO');
                assert(a != creator, 'EXEMPT_CREATOR');
                assert(!self.premium_exempt.read((token, a)), 'EXEMPT_DUPLICATE');
                self.premium_exempt.write((token, a), true);
                self.premium_exempt_at.write((token, n_exempt), a);
                n_exempt += 1;
            }
            self.premium_exempt_count.write(token, n_exempt);

            let mut count: u32 = 0;
            for a in allowlist {
                assert((*a).is_non_zero(), 'ZERO_ADDRESS');
                if !self.allowlisted.read((token, *a)) {
                    self.allowlisted.write((token, *a), true);
                    count += 1;
                }
            }

            let now = get_block_timestamp();
            let max_buy_tokens: u256 = math::TOTAL_SUPPLY * max_buy_bps.into() / math::BPS;
            let launch = Launch {
                exists: true,
                creator,
                quote,
                created_at: now,
                protocol_fee_bps: expected_protocol_fee_bps,
                creator_fee_bps: expected_creator_fee_bps,
                lp_creator_share_bps: expected_lp_creator_share_bps,
                initial_virtual_quote: virtual_quote,
                launch_fee_bps,
                launch_fee_window,
                max_buy_tokens,
                max_buy_window,
                allowlist_window,
                allowlist_count: count,
                lp_position_id: 0,
                launcher: creator,
            };
            let curve = Curve {
                virtual_token_reserves: v_token0,
                virtual_quote_reserves: virtual_quote,
                real_token_reserves: real_token0,
                real_quote_reserves: 0,
                token_total_supply: math::TOTAL_SUPPLY,
                complete: false,
                migrated: false,
            };
            self.launches.write(token, launch);
            self.curves.write(token, curve);
            // the graduation pool's fee, fixed now: LP base + this launch's protocol fee
            let pool_fee: u256 = self.pool_fee.read().into() + q128_of(expected_protocol_fee_bps);
            self.launch_pool_fee.write(token, pool_fee.try_into().unwrap());
            self.launch_protocol_fee.write(token, expected_protocol_fee_bps);
            let n = self.token_count.read();
            self.token_at.write(n, token);
            self.token_count.write(n + 1);
            self
                .emit(
                    Created {
                        token,
                        creator,
                        quote,
                        name,
                        symbol,
                        metadata_uri,
                        virtual_quote_reserves: virtual_quote,
                        virtual_token_reserves: v_token0,
                        real_token_reserves: real_token0,
                        token_total_supply: math::TOTAL_SUPPLY,
                        protocol_fee_bps: launch.protocol_fee_bps,
                        creator_fee_bps: launch.creator_fee_bps,
                        lp_creator_share_bps: launch.lp_creator_share_bps,
                        launch_fee_bps,
                        launch_fee_window,
                        max_buy_tokens,
                        max_buy_window,
                        allowlist_window,
                        allowlist_count: count,
                        timestamp: now,
                    },
                );
            if n_exempt != 0 {
                self.emit(PremiumExemptSet { token, count: n_exempt, accounts: premium_exempt });
            }
            if max_wallet.len() != 0 {
                // the opening price is the creator's choice, not a trade: the launch starts in the tier it sits in
                let mcap0 = curve_mcap(virtual_quote, v_token0);
                let mut k: u8 = 0;
                let mut tier: u8 = 0;
                for row in max_wallet {
                    self.mw_from.write((token, k), *row.from_mcap);
                    self.mw_bps.write((token, k), *row.max_bps);
                    self.mw_tx_bps.write((token, k), *row.max_tx_bps);
                    if *row.from_mcap <= mcap0 {
                        tier = k;
                    }
                    k += 1;
                }
                self.mw_count.write(token, k);
                self.mw_tier.write(token, tier);
                self.emit(MaxWalletSet { token, tiers: max_wallet, tier });
            }
            token
        }

        // ---- tiered max wallet

        // The confirmed tier as of `now`: the stored one, or a higher one whose hold has run (no writes).
        fn _mw_matured(self: @ContractState, token: ContractAddress, n: u8, now: u64) -> u8 {
            let tier = self.mw_tier.read(token);
            let mut k = n - 1;
            while k > tier {
                let since = self.mw_since.read((token, k));
                if since != 0 && now >= since + TIER_HOLD_SECS {
                    return k;
                }
                k -= 1;
            }
            tier
        }

        // The cap (tokens) of `tier`, 0 = no limit.
        fn _mw_cap_of(self: @ContractState, token: ContractAddress, tier: u8) -> u256 {
            let bps = self.mw_bps.read((token, tier));
            if bps >= 10000 {
                return 0;
            }
            math::TOTAL_SUPPLY * bps.into() / math::BPS
        }

        // The max per buy of `tier` in bps (0 stored = the tier's max wallet; 10000 = none).
        fn _mw_tx_bps_of(self: @ContractState, token: ContractAddress, tier: u8) -> u16 {
            let tx = self.mw_tx_bps.read((token, tier));
            if tx == 0 {
                self.mw_bps.read((token, tier))
            } else {
                tx
            }
        }

        // The max per buy (tokens) of `tier`, 0 = no limit.
        fn _mw_tx_cap_of(self: @ContractState, token: ContractAddress, tier: u8) -> u256 {
            let bps = self._mw_tx_bps_of(token, tier);
            if bps >= 10000 {
                return 0;
            }
            math::TOTAL_SUPPLY * bps.into() / math::BPS
        }

        // At the start of every trade: confirms a matured tier (writes, once), returns the caps in force
        // (max wallet, max per buy; 0 = none).
        fn _mw_begin(ref self: ContractState, token: ContractAddress, now: u64) -> (u256, u256) {
            let n = self.mw_count.read(token);
            if n == 0 || self.mw_open.read(token) {
                return (0, 0);
            }
            let tier = self._mw_matured(token, n, now);
            if tier != self.mw_tier.read(token) {
                self.mw_tier.write(token, tier);
                let max_bps = self.mw_bps.read((token, tier));
                let max_tx_bps = self._mw_tx_bps_of(token, tier);
                let since = self.mw_since.read((token, tier));
                self.emit(MaxWalletTier { token, tier, max_bps, max_tx_bps, since });
            }
            (self._mw_cap_of(token, tier), self._mw_tx_cap_of(token, tier))
        }

        // After a buy's tokens landed: this buy's tokens must fit the max per buy and the recipient's balance the max
        // wallet (0 = none). Pad / fee recipient exempt.
        fn _mw_check(
            self: @ContractState, token: ContractAddress, recipient: ContractAddress, caps: (u256, u256), bought: u256,
        ) {
            let (cap, tx_cap) = caps;
            if (cap == 0 && tx_cap == 0)
                || recipient == get_contract_address()
                || recipient == self.fee_recipient.read() {
                return;
            }
            // the wallet cap first: a buy over both reports the balance rule (the one a buyer can act on by holding less)
            if cap != 0 {
                let held = IERC20Dispatcher { contract_address: token }.balance_of(recipient);
                assert(held <= cap, 'MAX_WALLET_EXCEEDED');
            }
            if tx_cap != 0 {
                assert(bought <= tx_cap, 'MAX_TX_EXCEEDED');
            }
        }

        // After every trade: for each tier above the confirmed one, when the market cap went at or above its threshold
        // (kept while it stays there), or 0 when it is below. Every price change is a trade, so this is continuous.
        fn _mw_track(ref self: ContractState, token: ContractAddress, curve: @Curve, now: u64) {
            let n = self.mw_count.read(token);
            if n == 0 || self.mw_open.read(token) {
                return;
            }
            let mcap = curve_mcap(*curve.virtual_quote_reserves, *curve.virtual_token_reserves);
            let mut k = self.mw_tier.read(token) + 1;
            while k < n {
                let since = self.mw_since.read((token, k));
                if mcap >= self.mw_from.read((token, k)) {
                    if since == 0 {
                        self.mw_since.write((token, k), now);
                    }
                } else if since != 0 {
                    self.mw_since.write((token, k), 0);
                }
                k += 1;
            }
        }

        // Collects the locked LP's fees and pays them to the receivers AS THEY ARE NOW. Every change
        // of receiver settles first, so fees always go to whoever held the rights while they accrued.
        fn _settle_lp(ref self: ContractState, token: ContractAddress) -> (u128, u128) {
            let launch = self.launches.read(token);
            let key = self._pool_key(token, launch.quote);
            // collect inside Ekubo's lock, straight from Core (no Positions fee)
            let mut data: Array<felt252> = array![];
            ACT_COLLECT.serialize(ref data);
            key.serialize(ref data);
            launch.lp_position_id.serialize(ref data);
            self.in_lock.write(true);
            let mut out = IEkuboCoreDispatcher { contract_address: self.core.read() }.lock(data.span());
            self.in_lock.write(false);
            let f0: u128 = Serde::deserialize(ref out).unwrap();
            let f1: u128 = Serde::deserialize(ref out).unwrap();
            let (token_fees, quote_fees): (u256, u256) = if key.token0 == token {
                (f0.into(), f1.into())
            } else {
                (f1.into(), f0.into())
            };
            // the platform: exactly its protocol fee's share of the pool fee; the base is the
            // creator side's (lp_creator_share_bps is always 10000 in v2)
            let pq = q128_of(launch.protocol_fee_bps);
            let fee: u256 = key.fee.into();
            let platform_token = token_fees * pq / fee;
            let platform_quote = quote_fees * pq / fee;
            let creator_token = token_fees - platform_token;
            let creator_quote = quote_fees - platform_quote;
            let recipient = self.fee_recipient.read();
            let t = IERC20Dispatcher { contract_address: token };
            let q = IERC20Dispatcher { contract_address: launch.quote };
            self._pay(t, recipient, platform_token);
            self._pay(q, recipient, platform_quote);
            let paid_to = if self.lp_community.read(token) {
                // community: the quote part accrues to the epoch's holders, the token part is burned
                self._accrue(token, SHARE_LP, creator_quote);
                if creator_token != 0 {
                    IStarkPadCurveTokenDispatcher { contract_address: token }.burn(creator_token);
                }
                Zero::zero()
            } else {
                let to = self._lock_wallet(token, launch.creator);
                self._pay(t, to, creator_token);
                self._pay(q, to, creator_quote);
                to
            };
            self
                .emit(
                    LpFeesCollected {
                        token,
                        token_fees,
                        quote_fees,
                        creator_token,
                        creator_quote,
                        platform_token,
                        platform_quote,
                        protocol_fee_bps: launch.protocol_fee_bps,
                        creator_paid_to: paid_to,
                    },
                );
            (f0, f1)
        }

        // Inside Ekubo's lock: deposit the migration (full range, the pad's own position) or
        // collect its fees. Returns what the caller needs.
        fn _locked_v2(ref self: ContractState, action: felt252, data: Span<felt252>) -> Span<felt252> {
            let core = IEkuboCoreV2Dispatcher { contract_address: self.core.read() };
            let mut d = data;
            let key: PoolKey = Serde::deserialize(ref d).unwrap();
            let salt: u64 = Serde::deserialize(ref d).unwrap();
            let bounds = full_range_bounds(key.tick_spacing);
            let this = get_contract_address();
            let mut out: Array<felt252> = array![];
            if action == ACT_DEPOSIT {
                let amount0: u256 = Serde::deserialize(ref d).unwrap();
                let amount1: u256 = Serde::deserialize(ref d).unwrap();
                let price = core.get_pool_price(key).sqrt_ratio;
                let liquidity = full_range_liquidity(amount0, amount1, price);
                assert(liquidity > 0, 'NO_LIQUIDITY');
                let delta = core
                    .update_position(
                        key,
                        UpdatePositionParameters {
                            salt: salt.into(), bounds, liquidity_delta: i129 { mag: liquidity, sign: false },
                        },
                    );
                assert(!delta.amount0.sign && !delta.amount1.sign, 'BAD_DELTA');
                let paid0: u256 = delta.amount0.mag.into();
                let paid1: u256 = delta.amount1.mag.into();
                assert(paid0 <= amount0 && paid1 <= amount1, 'BAD_DELTA');
                if paid0 != 0 {
                    assert(IERC20Dispatcher { contract_address: key.token0 }.approve(core.contract_address, paid0), 'APPROVE_FAILED');
                    core.pay(key.token0);
                }
                if paid1 != 0 {
                    assert(IERC20Dispatcher { contract_address: key.token1 }.approve(core.contract_address, paid1), 'APPROVE_FAILED');
                    core.pay(key.token1);
                }
                liquidity.serialize(ref out);
                paid0.serialize(ref out);
                paid1.serialize(ref out);
            } else {
                let delta = core.collect_fees(key, salt.into(), bounds);
                assert(
                    (delta.amount0.mag == 0 || delta.amount0.sign) && (delta.amount1.mag == 0 || delta.amount1.sign),
                    'BAD_DELTA',
                );
                if delta.amount0.mag != 0 {
                    core.withdraw(key.token0, this, delta.amount0.mag);
                }
                if delta.amount1.mag != 0 {
                    core.withdraw(key.token1, this, delta.amount1.mag);
                }
                delta.amount0.mag.serialize(ref out);
                delta.amount1.mag.serialize(ref out);
            }
            out.span()
        }

        fn _settle_if_migrated(ref self: ContractState, token: ContractAddress) {
            if self.curves.read(token).migrated {
                self._settle_lp(token);
            }
        }

        fn _live(self: @ContractState, token: ContractAddress) -> (Launch, Curve) {
            let launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            let curve = self.curves.read(token);
            assert(!curve.complete, 'BONDING_CURVE_COMPLETE');
            (launch, curve)
        }

        // The launcher's own buys in the launch second (the dev buy / bundle) are exempt from the
        // anti-snipe premium, the max-buy window and the allowlist. Bound to the address that
        // called `create`, NOT to `creator` (which can be reassigned).
        fn _is_opening(self: @ContractState, launch: @Launch, caller: ContractAddress) -> bool {
            caller == *launch.launcher && get_block_timestamp() == *launch.created_at
        }

        // v4: `token`'s premium-exempt payers pay none, but only when the payer is the account that sent
        // the transaction (`direct`). Audit V4-1: without it, a listed contract anyone can call (a router, a
        // forwarder, a multicall) passed its exemption on to every caller: snipers bought premium-free by
        // routing through it. The quote views pass `direct = true` (they assume the buyer signs its own tx).
        fn _premium_bps(
            self: @ContractState,
            token: ContractAddress,
            launch: @Launch,
            caller: ContractAddress,
            direct: bool,
        ) -> u16 {
            if self._is_opening(launch, caller) {
                return 0;
            }
            if direct && self.premium_exempt.read((token, caller)) {
                return 0;
            }
            math::premium_bps(
                *launch.launch_fee_bps,
                *launch.launch_fee_window,
                *launch.created_at,
                get_block_timestamp(),
            )
        }

        // the payer is the transaction's own account (no contract in between)
        fn _direct(self: @ContractState, caller: ContractAddress) -> bool {
            get_tx_info().unbox().account_contract_address == caller
        }

        fn _settle_buy(
            ref self: ContractState,
            token: ContractAddress,
            launch: Launch,
            mut curve: Curve,
            b: BuyBreakdown,
            caller: ContractAddress,
            recipient: ContractAddress,
        ) {
            assert(b.tokens > 0, 'ZERO_TOKENS');
            assert(recipient.is_non_zero(), 'ZERO_RECIPIENT');
            let now = get_block_timestamp();
            let opening = self._is_opening(@launch, caller);
            let mw_caps = self._mw_begin(token, now);
            if launch.allowlist_window != 0
                && now < launch.created_at + launch.allowlist_window
                && !opening {
                // the PAYER must be listed (buying for a listed recipient does not help)
                assert(self.allowlisted.read((token, caller)), 'NOT_ALLOWLISTED');
            }
            if launch.max_buy_tokens != 0
                && now < launch.created_at + launch.max_buy_window
                && !opening {
                // Cumulative per PAYING account during the window (a count on the recipient would
                // let anyone lock a victim out by buying FOR it).
                let c = self.bought_in_window.read((token, caller)) + b.tokens;
                assert(c <= launch.max_buy_tokens, 'MAX_BUY_EXCEEDED');
                self.bought_in_window.write((token, caller), c);
            }
            let q = IERC20Dispatcher { contract_address: launch.quote };
            let this = get_contract_address();
            assert(q.transfer_from(caller, this, b.total), 'QUOTE_TRANSFER_FAILED');
            curve.virtual_quote_reserves += b.curve_cost;
            curve.virtual_token_reserves -= b.tokens;
            curve.real_quote_reserves += b.curve_cost;
            curve.real_token_reserves -= b.tokens;
            let completes = curve.real_token_reserves == 0;
            if completes {
                curve.complete = true;
            }
            self.curves.write(token, curve);
            self._pay(q, self.fee_recipient.read(), b.protocol_fee + b.premium_fee);
            self._creator_fee_out(token, q, launch.creator, b.creator_fee);
            assert(
                IERC20Dispatcher { contract_address: token }.transfer(recipient, b.tokens),
                'TOKEN_TRANSFER_FAILED',
            );
            self._mw_check(token, recipient, mw_caps, b.tokens);
            if !completes {
                self._mw_track(token, @curve, now);
            }
            self
                .emit(
                    Trade {
                        token,
                        user: caller,
                        recipient,
                        is_buy: true,
                        quote_amount: b.total,
                        token_amount: b.tokens,
                        curve_quote: b.curve_cost,
                        protocol_fee: b.protocol_fee,
                        creator_fee: b.creator_fee,
                        premium_fee: b.premium_fee,
                        virtual_quote_reserves: curve.virtual_quote_reserves,
                        virtual_token_reserves: curve.virtual_token_reserves,
                        real_quote_reserves: curve.real_quote_reserves,
                        real_token_reserves: curve.real_token_reserves,
                        timestamp: now,
                    },
                );
            if completes {
                self.emit(Complete { token, user: caller, timestamp: now });
                // migrate in the same transaction: a completed curve never waits for migration
                self._migrate(token);
            }
        }

        fn _pay(ref self: ContractState, t: IERC20Dispatcher, to: ContractAddress, amount: u256) {
            if amount != 0 {
                assert(t.transfer(to, amount), 'TRANSFER_FAILED');
            }
        }

        // The curve creator fee: to the creator wallet, or accrued to the community epoch.
        fn _creator_fee_out(
            ref self: ContractState,
            token: ContractAddress,
            q: IERC20Dispatcher,
            creator: ContractAddress,
            amount: u256,
        ) {
            if self.creator_community.read(token) {
                self._accrue(token, SHARE_CREATOR, amount);
            } else {
                self._pay(q, creator, amount);
            }
        }

        // Quote kept by the pad for the current epoch's holders (claimable pro rata).
        fn _accrue(ref self: ContractState, token: ContractAddress, share: felt252, amount: u256) {
            if amount == 0 {
                return;
            }
            let epoch = self.community_epoch.read(token);
            let mut e = self.epochs.read((token, epoch));
            assert(e.root != 0, 'NO_EPOCH');
            e.accrued += amount;
            self.epochs.write((token, epoch), e);
            self.emit(CommunityAccrued { token, epoch, share, amount });
        }

        fn _entitled(self: @ContractState, e: @Epoch, weight: u128) -> u256 {
            let w: u256 = weight.into();
            let total: u256 = (*e.total_weight).into();
            // a weight above the committed total can never be in a valid tree; refuse anyway
            assert(w <= total, 'WEIGHT_ABOVE_TOTAL');
            *e.accrued * w / total
        }

        fn _lock_wallet(
            self: @ContractState, token: ContractAddress, creator: ContractAddress,
        ) -> ContractAddress {
            let set = self.lock_to.read(token);
            if set.is_zero() {
                creator
            } else {
                set
            }
        }

        fn _receivers(self: @ContractState, token: ContractAddress) -> Receivers {
            let launch = self.launches.read(token);
            Receivers {
                creator: launch.creator,
                creator_community: self.creator_community.read(token),
                lock_beneficiary: self._lock_wallet(token, launch.creator),
                lock_pinned: self.lock_to.read(token).is_non_zero(),
                lp_community: self.lp_community.read(token),
                epoch: self.community_epoch.read(token),
            }
        }

        // Emits ReceiverChanged for each share whose receiver or mode differs.
        fn _emit_changes(
            ref self: ContractState, token: ContractAddress, before: Receivers, after: Receivers,
        ) {
            let by = get_caller_address();
            if before.creator != after.creator
                || before.creator_community != after.creator_community
                || (after.creator_community && before.epoch != after.epoch) {
                self
                    .emit(
                        ReceiverChanged {
                            token,
                            share: SHARE_CREATOR,
                            old_receiver: before.creator,
                            old_community: before.creator_community,
                            new_receiver: after.creator,
                            new_community: after.creator_community,
                            epoch: after.epoch,
                            by,
                        },
                    );
            }
            if before.lock_beneficiary != after.lock_beneficiary
                || before.lock_pinned != after.lock_pinned
                || before.lp_community != after.lp_community
                || (after.lp_community && before.epoch != after.epoch) {
                self
                    .emit(
                        ReceiverChanged {
                            token,
                            share: SHARE_LP,
                            old_receiver: before.lock_beneficiary,
                            old_community: before.lp_community,
                            new_receiver: after.lock_beneficiary,
                            new_community: after.lp_community,
                            epoch: after.epoch,
                            by,
                        },
                    );
            }
        }

        fn _write_creator(ref self: ContractState, token: ContractAddress, new_creator: ContractAddress) {
            let mut launch = self.launches.read(token);
            let from = launch.creator;
            launch.creator = new_creator;
            self.launches.write(token, launch);
            self.emit(CreatorTransferred { token, from, to: new_creator });
        }

        fn _pool_key(self: @ContractState, token: ContractAddress, quote: ContractAddress) -> PoolKey {
            let (token0, token1) = if token < quote {
                (token, quote)
            } else {
                (quote, token)
            };
            PoolKey {
                token0,
                token1,
                fee: self.launch_pool_fee.read(token),
                tick_spacing: self.pool_tick_spacing.read(),
                extension: get_contract_address(),
            }
        }

        fn _migrate(ref self: ContractState, token: ContractAddress) {
            let mut launch = self.launches.read(token);
            assert(launch.exists, 'UNKNOWN_TOKEN');
            let mut curve = self.curves.read(token);
            assert(curve.complete, 'NOT_COMPLETE');
            assert(!curve.migrated, 'ALREADY_MIGRATED');

            let (_, _, _, token_amount) = supply_split(self.launch_supply_bps.read(token));
            // The pool opens at quote / tokens. After capped sells k has grown, and all of the real quote
            // could price the pool ABOVE the curve's last price (v_quote / v_token): never more quote than
            // that price allows; the rest is surplus, paid to the fee recipient below.
            let at_last_price = token_amount * curve.virtual_quote_reserves / curve.virtual_token_reserves;
            let surplus = if curve.real_quote_reserves > at_last_price {
                curve.real_quote_reserves - at_last_price
            } else {
                0
            };
            let quote_amount = curve.real_quote_reserves - surplus;
            curve.migrated = true;
            curve.real_quote_reserves = 0;
            self.curves.write(token, curve);

            let key = self._pool_key(token, launch.quote);
            // pump.fun prices the AMM pool by what migrates into it: quote / tokens
            let target = if key.token0 == token {
                math::sqrt_ratio_x128(quote_amount, token_amount)
            } else {
                math::sqrt_ratio_x128(token_amount, quote_amount)
            };
            assert(target >= MIN_SQRT_RATIO && target <= MAX_SQRT_RATIO, 'PRICE_OUT_OF_RANGE');

            let core = IEkuboCoreDispatcher { contract_address: self.core.read() };
            // `maybe_` so that even a pool that somehow exists does not brick migration: an
            // EMPTY pool is re-priced for free below; a pool with liquidity is refused.
            let _ = core.maybe_initialize_pool(key, math::tick_estimate(target));
            assert(core.get_pool_liquidity(key) == 0, 'POOL_HAS_LIQUIDITY');
            self.migrating.write(true);
            let mut data: Array<felt252> = array![];
            ACT_SNAP.serialize(ref data);
            key.serialize(ref data);
            target.serialize(ref data);
            core.lock(data.span());
            self.migrating.write(false);
            assert(core.get_pool_price(key).sqrt_ratio == target, 'PRICE_NOT_SET');

            let t = IERC20Dispatcher { contract_address: token };
            let q = IERC20Dispatcher { contract_address: launch.quote };
            // Deposit straight into Core as the pad's own full-range position (salt = the launch's
            // index + 1): no Positions NFT, no Positions fee on collection, and no stray balance
            // anywhere can enter the deposit (the pad pays exactly what Core asks for).
            let id: u64 = 1;
            let (amount0, amount1) = if key.token0 == token {
                (token_amount, quote_amount)
            } else {
                (quote_amount, token_amount)
            };
            let mut dep: Array<felt252> = array![];
            ACT_DEPOSIT.serialize(ref dep);
            key.serialize(ref dep);
            id.serialize(ref dep);
            amount0.serialize(ref dep);
            amount1.serialize(ref dep);
            self.in_lock.write(true);
            let mut out = core.lock(dep.span());
            self.in_lock.write(false);
            let liquidity: u128 = Serde::deserialize(ref out).unwrap();
            let paid0: u256 = Serde::deserialize(ref out).unwrap();
            let paid1: u256 = Serde::deserialize(ref out).unwrap();
            assert(liquidity > 0, 'NO_LIQUIDITY');
            let (token_paid, quote_paid) = if key.token0 == token {
                (paid0, paid1)
            } else {
                (paid1, paid0)
            };
            let token_back = token_amount - token_paid;
            let quote_back = quote_amount - quote_paid;
            // rounding dust: tokens are burned, quote goes to the fee recipient
            if token_back != 0 {
                IStarkPadCurveTokenDispatcher { contract_address: token }.burn(token_back);
            }
            self._pay(q, self.fee_recipient.read(), quote_back);
            if surplus != 0 {
                let to = self.fee_recipient.read();
                self._pay(q, to, surplus);
                self.emit(GraduationSurplus { token, recipient: to, amount: surplus });
            }
            let _ = t;
            launch.lp_position_id = id;
            self.launches.write(token, launch);
            self
                .emit(
                    Migrated {
                        token,
                        pool_key: key,
                        position_id: id,
                        liquidity,
                        sqrt_ratio: target,
                        quote_deposited: quote_amount,
                        token_deposited: token_amount,
                        token_dust_burned: token_back,
                        quote_dust: quote_back,
                        timestamp: get_block_timestamp(),
                    },
                );
        }

        fn _set_fee_recipient(ref self: ContractState, recipient: ContractAddress) {
            assert(recipient.is_non_zero(), 'ZERO_ADDRESS');
            self.fee_recipient.write(recipient);
            self.emit(FeeRecipientSet { recipient });
        }

        fn _set_fees(
            ref self: ContractState,
            protocol_fee_bps: u16,
            creator_fee_bps: u16,
            lp_creator_share_bps: u16,
        ) {
            // protocol_fee_bps: the default the create page offers (each launch picks its own
            // inside the range); v2's LP base always goes to the creator side
            assert(protocol_fee_bps <= MAX_PROTOCOL_FEE_BPS, 'PROTOCOL_FEE_BPS');
            assert(creator_fee_bps <= MAX_CREATOR_FEE_BPS, 'CREATOR_FEE_BPS');
            assert(lp_creator_share_bps == 10000, 'LP_SHARE_BPS');
            self.protocol_fee_bps.write(protocol_fee_bps);
            self.creator_fee_bps.write(creator_fee_bps);
            self.lp_creator_share_bps.write(lp_creator_share_bps);
            self.emit(FeesSet { protocol_fee_bps, creator_fee_bps, lp_creator_share_bps });
        }

        fn _set_protocol_fee_range(ref self: ContractState, min_bps: u16, max_bps: u16) {
            assert(min_bps <= max_bps && max_bps <= MAX_PROTOCOL_FEE_BPS, 'PROTOCOL_FEE_RANGE');
            self.protocol_fee_min.write(min_bps);
            self.protocol_fee_max.write(max_bps);
            self.emit(ProtocolFeeRangeSet { min_bps, max_bps });
        }

        fn _set_quote(
            ref self: ContractState, quote: ContractAddress, initial_virtual_quote: u256, floor: u256,
        ) {
            assert(quote.is_non_zero(), 'ZERO_ADDRESS');
            // the floor is write-once: once a quote has one, it can never be changed
            let current = self.virtual_quote_floor.read(quote);
            if current == 0 {
                assert(floor != 0 && floor <= MAX_INITIAL_VIRTUAL_QUOTE, 'FLOOR_RANGE');
                self.virtual_quote_floor.write(quote, floor);
            } else {
                assert(floor == current, 'FLOOR_IMMUTABLE');
            }
            // 0 disables the quote for new launches; otherwise the default sits on/above the floor
            assert(
                initial_virtual_quote == 0
                    || (initial_virtual_quote >= floor
                        && initial_virtual_quote <= MAX_INITIAL_VIRTUAL_QUOTE),
                'VIRTUAL_QUOTE_RANGE',
            );
            self.initial_virtual_quote.write(quote, initial_virtual_quote);
            self.emit(QuoteSet { quote, initial_virtual_quote, floor });
        }
    }
}
