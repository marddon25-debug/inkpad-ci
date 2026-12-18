// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {LaunchToken} from "../../LaunchToken.sol";
import {LaunchTokenDeployer} from "../../lib/LaunchTokenDeployer.sol";
import {TimelockLocker} from "../../TimelockLocker.sol";
import {ArcAllocationVault} from "../ArcAllocationVault.sol";
import {ArcASLib} from "./ArcASLib.sol";
import {ArcPairLib} from "./ArcPairLib.sol";

import {ArcPoolKeyAS, IArcV4VenueAS, IArcFeeRouterAS, IArcASHookD} from "./ArcV4LauncherAS.sol";

/// @title ArcV4LauncherPair - ArcV4LauncherAS (src/arc/v2/ArcV4LauncherAS.sol) with a PER-LAUNCH QUOTE: a launch may pair
/// with USDC (exactly as AS) or with an owner-allow-listed UniPad "Uni stock" mirror (UniTSLA, ...). Everything else is
/// AS byte-for-byte in behaviour: the anti-snipe opening premium, allowlist window, min opening buy, fixed-at-launch
/// directional fees, 1% supply to the platform, 90-day LP lock (to the platform), split vault, allocations, bundle.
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
contract ArcV4LauncherPair is Ownable2Step, ReentrancyGuard, EIP712 {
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
    // allowlist window cap + entry cap live in ArcASLib (the linked allowlist helper).

    uint256 public constant MAX_ALLOCATIONS = 20;
    uint16 public constant HARD_ALLOC_CAP_BPS = 3_000;
    uint16 public constant DEFAULT_ALLOC_CAP_BPS = 2_000;
    uint64 public constant MAX_ALLOC_LOCK = 10 * 365 days;
    /// The most recipients a single `launchAndBundle` may disperse to (bounds the loop + per-call gas).
    uint256 public constant MAX_BUNDLE_RECIPIENTS = 50;
    address public constant INITIAL_ALLOC_SIGNER = 0x9563F5922Cc843f5a9fD898891ED39057289D7FE;
    bytes32 public constant ALLOCATION_TYPEHASH =
        keccak256("Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)");
    bytes32 public constant PERMIT_TYPEHASH = keccak256(
        "AllocationPermit(address creator,Allocation[] allocations,bytes32 salt,string name,string symbol,uint256 nonce,uint256 deadline)Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)"
    );

    IERC20 public immutable usdc;
    address public immutable feeRecipient;
    /// The flat USDC creation fee NEW launches pay. Owner-settable (dashboard); never charged retroactively.
    uint256 public creationFeeUsdc;
    TimelockLocker public immutable locker;
    ArcAllocationVault public immutable allocVault;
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
    address public allocSigner;
    uint16 public allocCapBps;
    mapping(uint256 => bool) public allocNonceUsed;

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
    error BadAllocation();
    error AllocationCap();
    error PermitExpired();
    error PermitUsed();
    error BadPermit();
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
    event AllocSignerSet(address indexed signer);
    event AllocCapSet(uint16 bps);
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
        EIP712("ArcV4LauncherPair", "1")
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
        allocVault = new ArcAllocationVault(address(this));
        allocSigner = INITIAL_ALLOC_SIGNER;
        allocCapBps = DEFAULT_ALLOC_CAP_BPS;
    }

    // ── the interface PadV4Venue reads from its `pad` ────────────────────────────────

    function base() external view returns (address) {
        return address(usdc);
    }

    /// The venue's price encoder: ArcPairLib.encodeSqrtPrice (moved out of the launcher for EIP-170; identical maths).
    function snapper() external pure returns (address) {
        return address(ArcPairLib);
    }

    /// `ArcDynFeeHookAS.lowerPlatformFees` and `LaunchToken.lowerPlatformFee` are callable by the launchpad's admin.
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

    function setAllocSigner(address signer) external onlyOwner {
        allocSigner = signer;
        emit AllocSignerSet(signer);
    }

    function setAllocCapBps(uint16 bps) external onlyOwner {
        if (bps > HARD_ALLOC_CAP_BPS) revert AllocationCap();
        allocCapBps = bps;
        emit AllocCapSet(bps);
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

    /// @notice End a token's allowlist window early (shortening-only; the token enforces one-way). Creator-only.
    function endAllowlist(address token) external {
        if (launches[token].creator != msg.sender) revert NotCreator();
        ArcASLib.endAllowlist(token);
    }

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
        return _launch(p, new Allocation[](0), initialBuyUsdc, minTokensOut, deadline, msg.sender, allowlist);
    }

    function launchWithAllocations(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address[] calldata allowlist
    ) external nonReentrant returns (address token, uint256 initialTokensOut) {
        if (allocs.length == 0) revert BadAllocation();
        (token, initialTokensOut) =
            _launchChecked(p, allocs, permit, initialBuyUsdc, minTokensOut, deadline, msg.sender, allowlist);
    }

    /// @notice Atomic launch + bundle. In ONE transaction: pull sum(usdcAmounts) + creationFee USDC from the creator,
    /// launch (A-1 gate, fees + opening schedule stamped immutable, 1% supply, split, owner-gated supply-aside), buy
    /// the WHOLE bundle at the opening price through the app fee router, then disperse the bought tokens pro-rata to
    /// `recipients`. The bundle buy is the launcher's seed and is EXEMPT from the opening premium (the premium window
    /// opens right after it). The disperse is an ERC-20 Transfer from the launcher, not a buy, so it is not premium- or
    /// allowlist-gated. See ArcV4LauncherDyn for the true one-sender semantics.
    function launchAndBundle(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 deadline
    ) external nonReentrant returns (address token, uint256 totalTokensOut) {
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
        (token, totalTokensOut) =
            _launchChecked(p, allocs, permit, sumUsdc, sumMin, deadline, address(this), new address[](0));

        ArcASLib.disperse(token, recipients, usdcAmounts, minTokensOut, sumUsdc, totalTokensOut);
        emit Bundled(token, n, sumUsdc, totalTokensOut);
    }

    function _launchChecked(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address buyTo,
        address[] memory allowlist
    ) private returns (address token, uint256 initialTokensOut) {
        Allocation[] memory a;
        if (allocs.length != 0) {
            bool ownerLaunch = msg.sender == owner();
            uint256 nonce;
            if (!ownerLaunch) {
                _usePermit(p, allocs, permit);
                nonce = permit.nonce;
            }
            uint16 total = _checkAllocations(allocs, ownerLaunch ? HARD_ALLOC_CAP_BPS : allocCapBps);
            a = _copy(allocs);
            (token, initialTokensOut) = _launch(p, a, initialBuyUsdc, minTokensOut, deadline, buyTo, allowlist);
            emit SupplyKeptAside(token, total, allocs.length, permit.salt, nonce, ownerLaunch);
        } else {
            (token, initialTokensOut) =
                _launch(p, new Allocation[](0), initialBuyUsdc, minTokensOut, deadline, buyTo, allowlist);
        }
    }

    function _copy(Allocation[] calldata allocs) private pure returns (Allocation[] memory a) {
        a = new Allocation[](allocs.length);
        for (uint256 i; i < allocs.length; ++i) {
            a[i] = allocs[i];
        }
    }

    function _launch(
        LaunchParams calldata p,
        Allocation[] memory allocs,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline,
        address buyTo,
        address[] memory allowlist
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
        if (uint256(p.holdersBps) + p.creatorBps + p.marketingBps != 10_000) revert BadSplit();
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

        token = LaunchTokenDeployer.deploy(
            p.name, p.symbol, TOTAL_SUPPLY, msg.sender, p.metadataURI, 0, 0, 0, msg.sender
        );
        LaunchToken t = LaunchToken(token);
        t.setPolicy(feeRecipient, 0, 0);
        t.setExempt(address(v), true);
        _wireSplit(t, p, v, address(q));
        // Stamp the per-side rates + opening schedule into the hook: fixed, platform-lowerable only.
        {
            (uint16 premBps, uint32 window) =
                ArcASLib.resolveOpening(p.openingPremiumBps, p.openingWindowSecs, defaultOpeningPremiumBps, defaultOpeningWindowSecs);
            IArcASHookD(hook).registerFees(token, pBuy, pSell, p.creatorBuyBps, p.creatorSellBps, premBps, window);
        }

        uint16 cut = platformSupplyBps;
        platformSupplyOf[token] = cut;
        if (cut != 0) {
            uint256 amount = (TOTAL_SUPPLY * cut) / 10_000;
            IERC20(token).safeTransfer(feeRecipient, amount);
            emit PlatformSupplyTaken(token, feeRecipient, amount, cut);
        }

        uint16 allocatedBps;
        if (allocs.length != 0) {
            uint256 aside = _keepAside(token, allocs);
            allocatedBps = uint16((aside * 10_000) / TOTAL_SUPPLY);
        }

        IERC20(token).safeTransfer(address(v), IERC20(token).balanceOf(address(this)));
        address marker = v.openDirect(token, address(q), mcapQ);
        if (marker != hook) revert BadConfig();
        // ALLOWLIST (optional): armed AFTER openDirect (the venue refuses to open a token whose allowlist is already
        // armed - NoAllowlistOnV4) but BEFORE setPair (the token requires pair == 0 to arm). The enforcement keys on
        // "from == pair", so the pair must be the PoolManager (see below).
        if (p.useAllowlist && p.allowlistWindowSecs != 0) {
            ArcASLib.armAllowlist(token, p.allowlistWindowSecs, buyTo, msg.sender, allowlist);
        }
        // THE TOKEN'S PAIR IS THE POOLMANAGER (the source of every v4 buy), so the token's allowlist / max-wallet
        // "from == pair" buy-detection fires on real v4 buys. With no allowlist and no max-wallet (both opt-in and off
        // by default) this is behaviourally identical to naming the hook; it only matters when a gate is armed.
        t.setPair(poolManager);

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

    function _wireSplit(LaunchToken t, LaunchParams calldata p, IArcV4VenueAS v, address q) private {
        (address vault, address m) = ArcASLib.wireSplit(
            ArcASLib.SplitWire({
                token: address(t),
                usdc: q, // the vault's dividend asset = the launch's quote
                hook: hook,
                poolManager: poolManager,
                venue: address(v),
                feeRouter: v.feeRouter(),
                locker: address(locker),
                allocVault: address(allocVault),
                feeRecipient: feeRecipient,
                splitVaultImpl: splitVaultImpl,
                creator: msg.sender,
                marketing: p.marketing,
                holdersBps: p.holdersBps,
                marketingBps: p.marketingBps
            })
        );
        vaultOf[address(t)] = vault;
        emit TaxSplitSet(address(t), vault, p.holdersBps, p.creatorBps, p.marketingBps, m);
    }

    // ── allocations (same rules as ArcV4LauncherDyn) ──────────────────────────────────

    function allocationsHash(Allocation[] calldata allocs) public pure returns (bytes32) {
        bytes32[] memory h = new bytes32[](allocs.length);
        for (uint256 i; i < allocs.length; ++i) {
            Allocation calldata a = allocs[i];
            h[i] = keccak256(abi.encode(ALLOCATION_TYPEHASH, a.recipient, a.bps, a.lock, a.cliff, a.duration));
        }
        return keccak256(abi.encodePacked(h));
    }

    function permitDigest(
        address creator,
        Allocation[] calldata allocs,
        bytes32 salt,
        string calldata name,
        string calldata symbol,
        uint256 nonce,
        uint256 deadline
    ) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(
                abi.encode(
                    PERMIT_TYPEHASH,
                    creator,
                    allocationsHash(allocs),
                    salt,
                    keccak256(bytes(name)),
                    keccak256(bytes(symbol)),
                    nonce,
                    deadline
                )
            )
        );
    }

    function _usePermit(LaunchParams calldata p, Allocation[] calldata allocs, AllocationPermit calldata permit)
        private
    {
        if (block.timestamp > permit.deadline) revert PermitExpired();
        if (allocNonceUsed[permit.nonce]) revert PermitUsed();
        bytes32 digest = permitDigest(msg.sender, allocs, permit.salt, p.name, p.symbol, permit.nonce, permit.deadline);
        (address signer, ECDSA.RecoverError err,) = ECDSA.tryRecover(digest, permit.signature);
        if (err != ECDSA.RecoverError.NoError || signer == address(0) || signer != allocSigner) revert BadPermit();
        allocNonceUsed[permit.nonce] = true;
    }

    function _checkAllocations(Allocation[] calldata allocs, uint16 cap) private view returns (uint16 total) {
        uint256 n = allocs.length;
        if (n > MAX_ALLOCATIONS) revert BadAllocation();
        uint256 sum;
        uint256 horizon = block.timestamp + MAX_ALLOC_LOCK;
        address fr = address(venue) == address(0) ? address(0) : venue.feeRouter();
        for (uint256 i; i < n; ++i) {
            Allocation calldata a = allocs[i];
            address r = a.recipient;
            if (
                r == address(0) || r == DEAD || r == address(this) || r == address(locker) || r == address(allocVault)
                    || r == address(venue) || r == hook || r == poolManager || r == feeRecipient || r == address(usdc)
                    || (fr != address(0) && r == fr) || a.bps == 0
            ) revert BadAllocation();
            for (uint256 j; j < i; ++j) {
                if (allocs[j].recipient == r) revert BadAllocation();
            }
            if (a.lock == uint8(ArcAllocationVault.Lock.NONE)) {
                if (a.cliff != 0 || a.duration != 0) revert BadAllocation();
            } else if (a.lock == uint8(ArcAllocationVault.Lock.CLIFF)) {
                if (a.cliff <= block.timestamp || a.cliff > horizon || a.duration != 0) revert BadAllocation();
            } else if (a.lock == uint8(ArcAllocationVault.Lock.LINEAR)) {
                if (a.duration == 0 || a.duration > MAX_ALLOC_LOCK || a.cliff > horizon) revert BadAllocation();
            } else {
                revert BadAllocation();
            }
            sum += a.bps;
        }
        if (sum > cap) revert AllocationCap();
        total = uint16(sum);
    }

    function _keepAside(address token, Allocation[] memory allocs) private returns (uint256 aside) {
        uint256 n = allocs.length;
        ArcAllocationVault.Grant[] memory grants = new ArcAllocationVault.Grant[](n);
        uint256 locked;
        for (uint256 i; i < n; ++i) {
            Allocation memory a = allocs[i];
            if (a.recipient == token) revert BadAllocation();
            uint256 amount = (TOTAL_SUPPLY * a.bps) / 10_000;
            aside += amount;
            ArcAllocationVault.Lock lk = ArcAllocationVault.Lock(a.lock);
            uint64 start = lk == ArcAllocationVault.Lock.NONE
                ? uint64(block.timestamp)
                : (lk == ArcAllocationVault.Lock.LINEAR && a.cliff < block.timestamp ? uint64(block.timestamp) : a.cliff);
            grants[i] = ArcAllocationVault.Grant({
                beneficiary: a.recipient,
                lock: lk,
                bps: a.bps,
                start: start,
                duration: a.duration,
                amount: uint128(amount),
                claimed: lk == ArcAllocationVault.Lock.NONE ? uint128(amount) : 0
            });
            if (lk == ArcAllocationVault.Lock.NONE) IERC20(token).safeTransfer(a.recipient, amount);
            else locked += amount;
        }
        if (locked != 0) IERC20(token).safeTransfer(address(allocVault), locked);
        allocVault.register(token, grants);
    }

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
