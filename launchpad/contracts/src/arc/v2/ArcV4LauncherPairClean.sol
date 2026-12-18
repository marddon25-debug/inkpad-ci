// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

import {TimelockLocker} from "../../TimelockLocker.sol";
import {ArcCleanLib} from "./ArcCleanLib.sol";
import {ArcPairLib} from "./ArcPairLib.sol";

import {ArcPoolKeyAS, IArcV4VenueAS, IArcFeeRouterAS, IArcASHookD} from "./ArcV4LauncherAS.sol";

/// @title ArcV4LauncherPairClean - the SCANNER-CLEAN pair launcher: ArcV4LauncherPair with the hook-less, immutable
/// UniPadToken in place of LaunchToken, so MetaMask / Blockaid stop flagging the launched token (no `_update` transfer
/// hook, no owner, no setters, no limits). The PER-LAUNCH QUOTE is unchanged: a launch may pair with USDC or with an
/// owner-allow-listed UniPad "Uni stock" mirror (UniTSLA, ...). The anti-snipe opening premium, min opening buy,
/// fixed-at-launch directional fees, 1% supply to the platform, 90-day LP lock (to the platform), the creator/marketing
/// split vault (CTO on the vault), allocations and the bundle are ALL kept.
///
/// ── WHAT IS DIFFERENT vs ArcV4LauncherPair (the AS->Clean transform, same as ArcV4LauncherAS -> ArcV4LauncherClean) ──
/// a. The launched token is UniPadToken (immutable ERC20Permit), minted whole to this launcher. The vault is cloned
///    FIRST (the token's `treasury()` is immutable), then the token, then the vault is initialized - via
///    ArcCleanLib.deployTokenAndVault. There are NO setPolicy / setExempt / setDistributor / setPair calls.
/// b. NO on-token allowlist: `LaunchParams.useAllowlist` / `allowlistWindowSecs` and the `allowlist` arg are accepted
///    for a DROP-IN ABI (identical struct + signatures + events as ArcV4LauncherPair) but IGNORED. The only anti-snipe
///    is the hook's decaying opening premium.
/// c. NO holder dividends (UniPadToken has no setBalance callback): the launch REVERTS unless `holdersBps == 0`
///    (the split is creator/marketing only). The ABI is otherwise identical so the pair launch client is unchanged.
///
/// ── WHAT IS NEW vs ArcV4LauncherAS ─────────────────────────────────────────────────────────
/// 1. `LaunchParams.quote` (APPENDED; 0 = USDC). A non-USDC quote must be ENABLED in `quoteFeedOf` (owner-set, each
///    with its MirrorOracle feed + max price age). Disabling a quote stops NEW launches only; live pools keep trading.
/// 2. THE OPENING MARKET CAP IS ALWAYS USD (6 dp, the same 1k..10M bounds). For a stock quote it is converted at launch
///    into raw quote units with the oracle price; a stale / frozen / unset / future-dated price REVERTS (`StaleOracle`).
///    The converted amount is recorded in `Launch.openMarketCapQuote` (APPENDED; `quote` keeps word 4 for the locker).
/// 3. The CREATION FEE stays USDC (pulled straight to the fee recipient). The opening buy / bundle amounts
///    (`initialBuyUsdc`, `usdcAmounts`, `minOpeningBuyUsdc`) are RAW QUOTE UNITS of the launch's quote (names kept
///    from AS for a minimal diff; for a USDC launch they are USDC exactly as before).
/// 4. The split vault's dividend asset is the launch's quote (sell-side fees are paid in it).
contract ArcV4LauncherPairClean is Ownable2Step, ReentrancyGuard {
    using SafeERC20 for IERC20;

    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        uint16 creatorBuyBps; // creator tax charged by the hook on BUYS (platform + this <= 10%/side)
        uint16 creatorSellBps; // creator tax charged by the hook on SELLS (platform + this <= 10%/side)
        uint256 openMarketCapUsdc; // fully diluted opening value, raw 6-dp USDC (0 = DEFAULT_OPEN_MCAP_USDC)
        uint16 holdersBps; // of the creator tax -> holder dividends
        uint16 creatorBps; // of the creator tax -> the creator
        uint16 marketingBps; // of the creator tax -> `marketing`
        address marketing; // required when marketingBps != 0 (0 = the creator)
        // anti-snipe (all optional; 0 = use the owner default / off):
        uint16 openingPremiumBps; // override the opening premium for THIS launch (0 = owner default); <= 50%
        uint32 openingWindowSecs; // override the opening window for THIS launch (0 = owner default); [30s, 3d]
        uint256 minOpeningBuyUsdc; // creator-opt-in hard floor on initialBuyUsdc (0 = off, no revert)
        bool useAllowlist; // opt in to the allowlist window (default false)
        uint64 allowlistWindowSecs; // allowlist duration when useAllowlist (clamped to MAX_ALLOWLIST_WINDOW)
        address quote; // the pool's quote: 0 / USDC, or an ENABLED Uni stock mirror (see quoteFeedOf)
    }

    /// An allow-listed non-USDC quote and its USD price feed. `maxAge` is this launcher's own staleness bound, on top
    /// of the oracle's `fresh` (heartbeat + frozen) flag.
    struct QuoteFeed {
        address oracle;
        uint32 maxAge;
        uint8 decimals;
        bool enabled;
    }

    struct Allocation {
        address recipient;
        uint16 bps;
        uint8 lock;
        uint64 cliff;
        uint64 duration;
    }

    struct AllocationPermit {
        bytes32 salt;
        uint256 nonce;
        uint256 deadline;
        bytes signature;
    }

    /// Static struct: TimelockLocker reads word 4 of `getLaunch` as the quote. The anti-snipe fields are APPENDED so
    /// `quote` keeps its position.
    struct Launch {
        address creator;
        address pool; // the venue marker (the hook), as the launch record (the token's `pair` is the PoolManager)
        bytes32 poolId; // Uniswap v4 PoolId
        address quote;
        uint64 createdAt;
        uint16 platformBuyBps; // as stamped at launch
        uint16 platformSellBps;
        uint16 creatorBuyBps;
        uint16 creatorSellBps;
        uint16 allocatedBps;
        uint256 openMarketCapUsdc; // USD, 6 dp (as requested; the default applied)
        uint256 initialBuyUsdc; // raw QUOTE units
        uint256 openMarketCapQuote; // the cap in raw quote units the pool opened at (== openMarketCapUsdc for USDC)
    }
    // The per-token opening schedule (premium, window, launchTime, end) lives on the hook and is read via
    // ArcDynFeeHookAS.openingScheduleOf / currentOpeningPremiumBps / currentBuyFeeBps (the web's disclosure source).

    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    address public constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// The 10%/side hard cap: platform fee + creator tax, per side, never exceeds this. Matches the hook.
    uint16 public constant MAX_FEE_BPS_SIDE = 1_000;
    uint16 public constant DEFAULT_PLATFORM_FEE_BPS = 100;
    uint256 public constant MIN_OPEN_MCAP_USDC = 1_000e6;
    uint256 public constant MAX_OPEN_MCAP_USDC = 10_000_000e6;
    uint256 public constant DEFAULT_OPEN_MCAP_USDC = 5_000e6;

    /// Anti-snipe caps (mirror the hook; re-checked here at launch). Defaults applied in the constructor.
    uint16 public constant MAX_OPENING_PREMIUM_BPS = 5_000; // 50%
    uint32 public constant MIN_OPENING_WINDOW = 30;
    uint32 public constant MAX_OPENING_WINDOW = 3 days;
    uint16 public constant DEFAULT_OPENING_PREMIUM_BPS = 3_000; // 30% at block 0
    uint32 public constant DEFAULT_OPENING_WINDOW = 300; // 5 minutes
    // No allowlist on the clean token: useAllowlist / allowlistWindowSecs in LaunchParams are kept for ABI parity and ignored.

    /// The most recipients a single `launchAndBundle` may disperse to (bounds the loop + per-call gas).
    uint256 public constant MAX_BUNDLE_RECIPIENTS = 50;
    // SUPPLY-ASIDE (allocations) is NOT supported on the clean pair launcher: UniPadToken is immutable and stock pairs
    // never use it. launchWithAllocations / launchAndBundle keep their ABI but revert on a non-empty allocs array.

    IERC20 public immutable usdc;
    address public immutable feeRecipient;
    /// The flat USDC creation fee NEW launches pay. Owner-settable (dashboard); never charged retroactively.
    uint256 public creationFeeUsdc;
    TimelockLocker public immutable locker;
    address public immutable splitVaultImpl;
    mapping(address => address) public vaultOf;

    IArcV4VenueAS public venue;
    address public hook;
    address public poolManager;
    /// The PLATFORM fee NEW launches are stamped with, per side (each 0..1000 bps, platform+creator <= 1000/side at
    /// launch). Owner-settable for FUTURE launches only; a live token's platform fee can only be LOWERED, on the hook.
    uint16 public defaultPlatformBuyBps;
    uint16 public defaultPlatformSellBps;
    /// The ANTI-SNIPE opening schedule NEW launches default to (a creator may override within caps). Owner-settable for
    /// future launches only; a live token's schedule is immutable.
    uint16 public defaultOpeningPremiumBps;
    uint32 public defaultOpeningWindowSecs;
    /// A RECOMMENDED opening buy the web surfaces (NOT enforced). Owner-settable, informational.
    /// The platform's cut of every launch's supply, default and HARD CAP 1%; owner-settable (lower-only) for future launches.
    uint16 public platformSupplyBps;
    uint16 public constant MAX_PLATFORM_SUPPLY_BPS = 100;
    mapping(address => uint16) public platformSupplyOf;

    mapping(address => Launch) internal launches;
    /// quote token => its feed. USDC is always allowed and never listed here.
    mapping(address => QuoteFeed) public quoteFeedOf;
    /// The loosest `maxAge` the owner may set for a feed.
    uint32 public constant MAX_ORACLE_AGE = 1 days;
    uint32 public constant MIN_ORACLE_AGE = 60;
    address[] public allTokens;

    error WrongChain();
    error BadConfig();
    error BadFee();
    error BadMcap();
    error VenueNotReady();
    error VenueAlreadySet();
    error Slippage();
    error Expired();
    error QuoteTransferMismatch();
    error BadAllocation(); // supply-aside is unsupported here; a non-empty allocs array reverts with this
    error BadSplit();
    error BadBundle();
    error BadOpening();
    error MinOpeningBuy();
    error NotCreator();
    error QuoteNotAllowed();
    error StaleOracle();

    event VenueWired(address indexed venue, address indexed hook, address indexed poolManager);
    event DefaultPlatformFeeSet(uint16 buyBps, uint16 sellBps);
    event DefaultOpeningScheduleSet(uint16 premiumBps, uint32 windowSecs);
    event CreationFeeUsdcSet(uint256 oldAmount, uint256 newAmount);
    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);
    event QuoteSet(address indexed quote, address indexed oracle, uint32 maxAge, bool enabled);
    /// The numeric launch config (poolId, mcap, fees, allocatedBps, initialBuyUsdc, the opening schedule) is read via
    /// `getLaunch(token)` and the hook's `openingScheduleOf`; the event carries only the off-chain metadata + result.
    event ArcLaunched(
        address indexed token,
        address indexed creator,
        bytes32 indexed poolId,
        uint256 initialTokensOut,
        string name,
        string symbol,
        string metadataURI
    );
    event TaxSplitSet(
        address indexed token,
        address indexed vault,
        uint16 holdersBps,
        uint16 creatorBps,
        uint16 marketingBps,
        address marketing
    );
    event SupplyKeptAside(
        address indexed token, uint16 totalBps, uint256 count, bytes32 salt, uint256 permitNonce, bool ownerLaunch
    );
    event Bundled(address indexed token, uint256 recipients, uint256 totalUsdc, uint256 totalTokensOut);

    constructor(
        address usdc_,
        address feeRecipient_,
        uint16 platformFeeBps_,
        uint256 creationFeeUsdc_,
        address splitVaultImpl_
    )
        Ownable(msg.sender)
    {
        if (block.chainid != 5042 && block.chainid != 5_042_002) revert WrongChain();
        if (usdc_ != ARC_USDC || usdc_.code.length == 0 || feeRecipient_ == address(0)) revert BadConfig();
        if (IERC20Metadata(usdc_).decimals() != 6) revert BadConfig();
        if (platformFeeBps_ > MAX_FEE_BPS_SIDE) revert BadConfig();
        if (splitVaultImpl_.code.length == 0) revert BadConfig();
        splitVaultImpl = splitVaultImpl_;
        usdc = IERC20(usdc_);
        feeRecipient = feeRecipient_;
        creationFeeUsdc = creationFeeUsdc_;
        defaultPlatformBuyBps = platformFeeBps_;
        defaultPlatformSellBps = platformFeeBps_;
        defaultOpeningPremiumBps = DEFAULT_OPENING_PREMIUM_BPS; // anti-snipe ON by default
        defaultOpeningWindowSecs = DEFAULT_OPENING_WINDOW;
        platformSupplyBps = MAX_PLATFORM_SUPPLY_BPS;
        locker = new TimelockLocker(address(this), feeRecipient_, 0, msg.sender);
    }

    // ── the interface PadV4Venue reads from its `pad` ────────────────────────────────

    function base() external view returns (address) {
        return address(usdc);
    }

    /// The venue's price encoder: ArcPairLib.encodeSqrtPrice (moved out of the launcher for EIP-170; identical maths).
    function snapper() external pure returns (address) {
        return address(ArcPairLib);
    }

    /// `ArcDynFeeHookAS.lowerPlatformFees` is callable by the launchpad's admin (the clean token has no fee setter).
    function admin() external view returns (address) {
        return owner();
    }

    // ── owner wiring and settings ─────────────────────────────────────────────────────

    function wireVenue(address venue_) external onlyOwner {
        if (address(venue) != address(0)) revert VenueAlreadySet();
        if (allTokens.length != 0 || venue_.code.length == 0) revert BadConfig();
        IArcV4VenueAS v = IArcV4VenueAS(venue_);
        address h = v.hook();
        address pm = v.poolManager();
        if (
            v.pad() != address(this) || v.quote() != address(usdc) || h == address(0) || pm.code.length == 0
                || IArcASHookD(h).venue() != venue_ || IArcASHookD(h).platform() != feeRecipient
                || IArcASHookD(h).poolManager() != pm || !IArcASHookD(h).flagsOk()
                || IArcASHookD(h).MAX_TOTAL_FEE_BPS_SIDE() != MAX_FEE_BPS_SIDE
                || IArcASHookD(h).MAX_OPENING_PREMIUM_BPS() != MAX_OPENING_PREMIUM_BPS
                || IArcASHookD(h).MIN_OPENING_WINDOW() != MIN_OPENING_WINDOW
                || IArcASHookD(h).MAX_OPENING_WINDOW() != MAX_OPENING_WINDOW
        ) revert BadConfig();
        venue = v;
        hook = h;
        poolManager = pm;
        emit VenueWired(venue_, h, pm);
    }

    /// @notice DASHBOARD: the platform fee NEW launches are stamped with, per side (each 0..1000 bps). Affects only
    /// future launches; never changes a live token's fee.
    function setDefaultPlatformFee(uint16 buyBps, uint16 sellBps) external onlyOwner {
        if (buyBps > MAX_FEE_BPS_SIDE || sellBps > MAX_FEE_BPS_SIDE) revert BadFee();
        defaultPlatformBuyBps = buyBps;
        defaultPlatformSellBps = sellBps;
        emit DefaultPlatformFeeSet(buyBps, sellBps);
    }

    /// @notice DASHBOARD: the DEFAULT anti-snipe opening schedule for NEW launches (a creator may still override within
    /// caps). `premiumBps == 0` or `windowSecs == 0` turns the default OFF (new launches then have no premium unless
    /// the creator sets one). Affects only future launches.
    function setDefaultOpeningSchedule(uint16 premiumBps, uint32 windowSecs) external onlyOwner {
        if (premiumBps != 0 && windowSecs != 0) {
            if (premiumBps > MAX_OPENING_PREMIUM_BPS) revert BadOpening();
            if (windowSecs < MIN_OPENING_WINDOW || windowSecs > MAX_OPENING_WINDOW) revert BadOpening();
        } else {
            premiumBps = 0;
            windowSecs = 0;
        }
        defaultOpeningPremiumBps = premiumBps;
        defaultOpeningWindowSecs = windowSecs;
        emit DefaultOpeningScheduleSet(premiumBps, windowSecs);
    }

    /// @notice DASHBOARD: the flat USDC creation fee NEW launches pay. Affects only future launches.
    function setCreationFeeUsdc(uint256 amount) external onlyOwner {
        emit CreationFeeUsdcSet(creationFeeUsdc, amount);
        creationFeeUsdc = amount;
    }

    /// @notice Owner: the platform's supply cut for FUTURE launches, at most 1%.
    function setPlatformSupplyBps(uint16 bps) external onlyOwner {
        if (bps > MAX_PLATFORM_SUPPLY_BPS) revert BadConfig();
        emit PlatformSupplyBpsSet(platformSupplyBps, bps);
        platformSupplyBps = bps;
    }

    /// @notice Owner (the production multisig): allow / re-tune / disable a NON-USDC quote for NEW launches. Enabling
    /// needs a contract quote with <= 18 decimals and an oracle that prices it fresh RIGHT NOW within `maxAge`;
    /// disabling (`enabled == false`) always works and never touches a live pool.
    function setQuote(address quote, address oracle, uint32 maxAge, bool enabled) external onlyOwner {
        if (quote == address(usdc) || quote == address(0)) revert BadConfig();
        QuoteFeed storage f = quoteFeedOf[quote];
        if (enabled) {
            if (quote.code.length == 0 || oracle.code.length == 0) revert BadConfig();
            if (maxAge < MIN_ORACLE_AGE || maxAge > MAX_ORACLE_AGE) revert BadConfig();
            uint8 dec = IERC20Metadata(quote).decimals();
            if (dec > 18) revert BadConfig();
            f.oracle = oracle;
            f.maxAge = maxAge;
            f.decimals = dec;
            f.enabled = true;
            openQuoteAmount(quote, MIN_OPEN_MCAP_USDC); // the feed must price it now (reverts StaleOracle)
        } else {
            f.enabled = false;
        }
        emit QuoteSet(quote, f.oracle, f.maxAge, enabled);
    }

    /// @notice A USD amount (6 dp) in raw units of `quote` at the live oracle price. USDC is 1:1. Reverts
    /// `QuoteNotAllowed` for a quote that is not enabled and `StaleOracle` for a stale / frozen / unset / future price.
    function openQuoteAmount(address quote, uint256 usd6) public view returns (uint256 amount) {
        if (quote == address(usdc)) return usd6;
        QuoteFeed memory f = quoteFeedOf[quote];
        if (!f.enabled) revert QuoteNotAllowed();
        amount = ArcPairLib.quoteAmount(f.oracle, f.maxAge, f.decimals, quote, usd6);
    }

    // No endAllowlist on the clean launcher: UniPadToken has no allowlist (removed with the on-token setters).

    // ── TRANSPARENT COMMUNITY TAKEOVER (CTO) lives on the launch's ArcSplitVault ─────────
    // The creator-tax recipient IS the split vault's `creator` (fees flow hook -> vault -> vault.creator/marketing),
    // so the handoff is implemented there: ArcSplitVault.reassignCreator (voluntary, the current creator) and
    // armTakeover / cancelTakeover / executeTakeover (the disclosed, creator-armed, delayed governance path that
    // anyone finalizes). Each emits the public CreatorReassigned record. The launcher keeps NO takeover state and has
    // no unilateral power; read the live creator-tax owner from `ArcSplitVault(vaultOf[token]).creator()`. This also
    // keeps the launcher under EIP-170 (the vault clone has the room; the launcher does not).

    // ── launching ─────────────────────────────────────────────────────────────────────

    function launch(
        LaunchParams calldata p,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address[] calldata allowlist
    ) external nonReentrant returns (address token, uint256 initialTokensOut) {
        allowlist; // accepted for ABI parity, ignored - the clean token has no allowlist
        return _launch(p, initialBuyUsdc, minTokensOut, deadline, msg.sender);
    }

    /// @notice ABI-compatible with the pair launcher, but SUPPLY-ASIDE IS NOT SUPPORTED here: `allocs` MUST be empty
    /// (UniPadToken is immutable and stock pairs never keep supply aside). A non-empty `allocs` reverts BadAllocation.
    function launchWithAllocations(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address[] calldata allowlist
    ) external nonReentrant returns (address token, uint256 initialTokensOut) {
        if (allocs.length != 0) revert BadAllocation();
        permit;
        allowlist;
        return _launch(p, initialBuyUsdc, minTokensOut, deadline, msg.sender);
    }

    /// @notice Atomic launch + bundle. In ONE transaction: pull sum(usdcAmounts) + creationFee from the creator, launch
    /// (fees + opening schedule stamped immutable, 1% supply, split), buy the WHOLE bundle at the opening price through
    /// the app fee router, then disperse the bought tokens pro-rata to `recipients`. The bundle buy is the launcher's
    /// seed and is EXEMPT from the opening premium. Supply-aside is not supported: `allocs` MUST be empty.
    function launchAndBundle(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 deadline
    ) external nonReentrant returns (address token, uint256 totalTokensOut) {
        if (allocs.length != 0) revert BadAllocation();
        permit;
        uint256 n = recipients.length;
        if (n == 0 || n > MAX_BUNDLE_RECIPIENTS || usdcAmounts.length != n || minTokensOut.length != n) {
            revert BadBundle();
        }
        uint256 sumUsdc;
        for (uint256 i; i < n; ++i) {
            if (recipients[i] == address(0) || recipients[i] == address(this) || usdcAmounts[i] == 0) revert BadBundle();
            sumUsdc += usdcAmounts[i];
        }
        if (sumUsdc == 0) revert BadBundle();

        uint256 sumMin;
        for (uint256 i; i < n; ++i) {
            sumMin += minTokensOut[i];
        }
        (token, totalTokensOut) = _launch(p, sumUsdc, sumMin, deadline, address(this));

        ArcCleanLib.disperse(token, recipients, usdcAmounts, minTokensOut, sumUsdc, totalTokensOut);
        emit Bundled(token, n, sumUsdc, totalTokensOut);
    }

    function _launch(
        LaunchParams calldata p,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address buyTo
    ) private returns (address token, uint256 initialTokensOut) {
        if (block.timestamp > deadline) revert Expired();
        IArcV4VenueAS v = venue;
        if (address(v) == address(0)) revert VenueNotReady();
        if (bytes(p.name).length == 0 || bytes(p.symbol).length == 0) revert BadConfig();
        uint16 pBuy = defaultPlatformBuyBps;
        uint16 pSell = defaultPlatformSellBps;
        if (uint256(pBuy) + p.creatorBuyBps > MAX_FEE_BPS_SIDE) revert BadFee();
        if (uint256(pSell) + p.creatorSellBps > MAX_FEE_BPS_SIDE) revert BadFee();
        uint256 mcap = p.openMarketCapUsdc == 0 ? DEFAULT_OPEN_MCAP_USDC : p.openMarketCapUsdc;
        if (mcap < MIN_OPEN_MCAP_USDC || mcap > MAX_OPEN_MCAP_USDC) revert BadMcap();
        // CLEAN TOKEN: NO holder dividends (UniPadToken has no setBalance callback). The split is creator/marketing only.
        if (p.holdersBps != 0) revert BadSplit();
        if (uint256(p.creatorBps) + p.marketingBps != 10_000) revert BadSplit();
        if (p.marketingBps != 0 && p.marketing == address(0)) revert BadSplit();
        // MIN OPENING BUY (creator opt-in; default off -> no revert). Raw quote units.
        if (p.minOpeningBuyUsdc != 0 && initialBuyUsdc < p.minOpeningBuyUsdc) revert MinOpeningBuy();
        IERC20 q = p.quote == address(0) ? usdc : IERC20(p.quote);
        // The USD cap in raw quote units at the live oracle price (allow-list + staleness enforced here).
        uint256 mcapQ = openQuoteAmount(address(q), mcap);

        // The creation fee is always USDC, straight to the fee recipient.
        if (creationFeeUsdc != 0) usdc.safeTransferFrom(msg.sender, feeRecipient, creationFeeUsdc);
        uint256 quoteBefore = q.balanceOf(address(this));
        if (initialBuyUsdc != 0) {
            q.safeTransferFrom(msg.sender, address(this), initialBuyUsdc);
            if (q.balanceOf(address(this)) != quoteBefore + initialBuyUsdc) revert QuoteTransferMismatch();
        }

        // CLEAN WIRING: clone the vault FIRST, deploy the immutable UniPadToken (treasury = vault), init the vault.
        // The whole supply is minted to this launcher. No setPolicy / setExempt / setDistributor / setPair calls.
        // The vault's dividend asset is the launch's quote `q` (sell-side fees are paid in it).
        {
            address vault;
            address m;
            (token, vault, m) = ArcCleanLib.deployTokenAndVault(
                ArcCleanLib.TokenWire({
                    name: p.name,
                    symbol: p.symbol,
                    metadataURI: p.metadataURI,
                    usdc: address(q),
                    hook: hook,
                    poolManager: poolManager,
                    venue: address(v),
                    feeRouter: v.feeRouter(),
                    locker: address(locker),
                    allocVault: address(0), // no allocation vault on the clean pair launcher (supply-aside removed)
                    feeRecipient: feeRecipient,
                    splitVaultImpl: splitVaultImpl,
                    creator: msg.sender,
                    marketing: p.marketing,
                    marketingBps: p.marketingBps,
                    platformShareBps: locker.platformShareBps(),
                    totalSupply: TOTAL_SUPPLY
                })
            );
            vaultOf[token] = vault;
            emit TaxSplitSet(token, vault, 0, p.creatorBps, p.marketingBps, m);
        }
        // Stamp the per-side rates + opening schedule into the hook: fixed, platform-lowerable only.
        {
            (uint16 premBps, uint32 window) =
                ArcCleanLib.resolveOpening(p.openingPremiumBps, p.openingWindowSecs, defaultOpeningPremiumBps, defaultOpeningWindowSecs);
            IArcASHookD(hook).registerFees(token, pBuy, pSell, p.creatorBuyBps, p.creatorSellBps, premBps, window);
        }

        uint16 cut = platformSupplyBps;
        platformSupplyOf[token] = cut;
        if (cut != 0) {
            uint256 amount = (TOTAL_SUPPLY * cut) / 10_000;
            IERC20(token).safeTransfer(feeRecipient, amount);
            emit PlatformSupplyTaken(token, feeRecipient, amount, cut);
        }

        // No supply-aside on the clean pair launcher: allocatedBps is always 0 (the field is kept for getLaunch parity).
        uint16 allocatedBps;

        IERC20(token).safeTransfer(address(v), IERC20(token).balanceOf(address(this)));
        address marker = v.openDirect(token, address(q), mcapQ);
        if (marker != hook) revert BadConfig();
        // NO allowlist, NO setPair: the clean token (UniPadToken) has neither (no on-token gate state, no setters). The
        // `allowlist` arg and p.useAllowlist / p.allowlistWindowSecs are accepted for ABI parity and IGNORED. The only
        // anti-snipe is the hook's decaying opening premium, armed below.

        launches[token] = Launch({
            creator: msg.sender,
            pool: marker,
            poolId: keccak256(abi.encode(v.keyOf(token))),
            quote: address(q),
            createdAt: uint64(block.timestamp),
            platformBuyBps: pBuy,
            platformSellBps: pSell,
            creatorBuyBps: p.creatorBuyBps,
            creatorSellBps: p.creatorSellBps,
            allocatedBps: allocatedBps,
            openMarketCapUsdc: mcap,
            initialBuyUsdc: initialBuyUsdc,
            openMarketCapQuote: mcapQ
        });
        allTokens.push(token);

        if (initialBuyUsdc != 0) {
            // THE SEED BUY, BEFORE the opening window is armed -> the creator's recommended opening buy pays no premium.
            address fr = v.feeRouter();
            if (fr != address(0)) {
                q.forceApprove(fr, initialBuyUsdc);
                initialTokensOut =
                    IArcFeeRouterAS(fr).v4Buy(address(v), token, initialBuyUsdc, minTokensOut, buyTo, deadline);
                q.forceApprove(fr, 0);
            } else {
                q.forceApprove(address(v), initialBuyUsdc);
                initialTokensOut = v.buy(token, initialBuyUsdc, minTokensOut, buyTo, deadline);
                q.forceApprove(address(v), 0);
            }
            uint256 refund = q.balanceOf(address(this)) - quoteBefore;
            if (refund != 0) q.safeTransfer(msg.sender, refund);
        } else if (minTokensOut != 0) {
            revert Slippage();
        }
        // ARM THE OPENING WINDOW: every buy AFTER this call pays the decaying premium. The seed above is exempt.
        IArcASHookD(hook).armOpening(token);
        if (q.balanceOf(address(this)) != quoteBefore) revert QuoteTransferMismatch();
        if (buyTo != address(this) && IERC20(token).balanceOf(address(this)) != 0) revert BadConfig();

        emit ArcLaunched(token, msg.sender, launches[token].poolId, initialTokensOut, p.name, p.symbol, p.metadataURI);
    }

    // _wireSplit removed: ArcCleanLib.deployTokenAndVault does the clone-vault-first + UniPadToken + init-vault wiring
    // inline (the clean token is immutable, so the vault must exist before the token for its treasury()).

    // ── views ───────────────────────────────────────────────────────────────────────

    function getLaunch(address token) external view returns (Launch memory) {
        return launches[token];
    }

    function quoteOf(address token) external view returns (address) {
        return launches[token].quote;
    }

    function poolOf(address token) external view returns (address) {
        return launches[token].pool;
    }

    function tokenCount() external view returns (uint256) {
        return allTokens.length;
    }

    function renounceOwnership() public view override onlyOwner {
        revert BadConfig();
    }
}
