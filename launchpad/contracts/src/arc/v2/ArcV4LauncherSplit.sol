// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

import {LaunchToken} from "../../LaunchToken.sol";
import {LaunchTokenDeployer} from "../../lib/LaunchTokenDeployer.sol";
import {TimelockLocker} from "../../TimelockLocker.sol";
import {TickMath} from "../../libraries/TickMath.sol";
import {ArcAllocationVault} from "../ArcAllocationVault.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ArcSplitVault} from "./ArcSplitVault.sol";

/// ABI-identical to v4-core's PoolKey (Currency and IHooks are addresses). This file must not import
/// src/v4 or v4-core: those compile at cancun, and pulling them into this berlin unit would make
/// Foundry build a second copy of LaunchToken / LaunchTokenDeployer (see test/PadV32V4Fork.t.sol).
struct ArcPoolKeyS {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

/// pad v3.2's Uniswap v4 venue (src/v4/PadV4Venue.sol), shared with the pad: this launcher is its `pad`.
interface IArcV4VenueS {
    function pad() external view returns (address);
    function quote() external view returns (address);
    function poolManager() external view returns (address);
    function hook() external view returns (address);
    function keyOf(address token) external view returns (ArcPoolKeyS memory);
    function openDirect(address token, address quoteAsset, uint256 quoteAmt) external returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function feeRouter() external view returns (address);
}

/// The app-fee router (src/PadFeeRouter.sol): the opening buy pays the same app fee as any app trade.
interface IArcFeeRouterS {
    function v4Buy(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
}

/// The fee hook: src/arc/ArcFeeHook.sol = pad v3.2's PadFeeHook plus a payout that escrows instead of
/// reverting when a recipient cannot receive (Circle-blocklisted USDC recipient; internal audit A-1/C-3).
interface IArcV4HookS {
    function venue() external view returns (address);
    function platform() external view returns (address);
    function poolManager() external view returns (address);
    function flagsOk() external view returns (bool);
}

/// @title ArcV4LauncherSplit - ArcV4Launcher (src/arc/ArcV4Launcher.sol, the deployed release, unchanged) plus a
/// CREATOR-SET SPLIT of the creator tax, enforced on-chain.
///
/// ── THE SPLIT (the only change) ──────────────────────────────────────────────────────
/// At launch the creator sets holders % / creator % / marketing % (summing to 100%) and a marketing wallet. Each
/// launch gets its own `ArcSplitVault` (EIP-1167 clone of `splitVaultImpl`), wired with `LaunchToken.setDistributor`
/// exactly as the old pad wired its RewardsVault: the vault becomes the token's `treasury()` (so ArcFeeHook pays the
/// creator's cut of every swap to it), it is tax- and wallet-cap-exempt, and the token reports every balance to it.
/// Holders are paid balance-weighted, claimable dividends (USDC and launch-token cuts); the pool's PoolManager, the
/// venue, hook, locker, allocation vault, fee router, platform, this launcher and 0xdead are excluded. A blocklisted
/// creator / marketing wallet has its share escrowed in the vault, never a revert. Like the old pad's RewardsVault,
/// the CREATOR may later change the split (`ArcSplitVault.setSplit` / `setMarketing`); the platform's receiver
/// power (`TimelockLocker.setTaxReceiver`) moves the creator's slice through `vaultOf(token).setPayee`.
///
/// Everything below is ArcV4Launcher's text, unchanged in substance.
///
/// ── WHAT IT IS ───────────────────────────────────────────────────────────────────────
/// A fixed 1B-supply `LaunchToken` opened single-sided in a Uniswap v4 pool against Arc USDC (6 dp)
/// at a chosen fully diluted value, with an optional opening buy in the same transaction. The pool
/// and its liquidity belong to pad v3.2's `PadV4Venue`; every swap passes `ArcFeeHook`.
///
/// ── THE PLATFORM RULES ─────────────────────────────────────────────────────────────
/// * 1% OF SUPPLY TO THE PLATFORM. Every launch sends `platformSupplyBps` (default and hard cap 1%, owner can
///   only set it lower, for future launches; stamped as `platformSupplyOf(token)`) of TOTAL supply to
///   `feeRecipient` in the launch tx, before allocations and the pool (event `PlatformSupplyTaken`).
/// * LP LOCKED 90 DAYS, THEN THE PLATFORM'S (owner decision 2026-10-17, disclosed before signing). The
///   whole pooled supply is seeded by the venue, which owns the position. Its only removal path is
///   `PadV4Venue.unlockLiquidity`: after `unlockTimeOf(token)` (90 days after the pool opened), callable
///   only by the platform (`feeRecipient`) or `admin()`, it removes the whole position once and pays it to
///   `feeRecipient` (event `LiquidityUnlocked`). This launcher never holds LP and cannot reach the reserves.
/// * ON-CHAIN PLATFORM FEE ON EVERY TRADE, ANY ROUTE. The hook charges `token.platformFeeBps()` (to
///   the platform) + `token.baseTaxBps()` (to the creator's current treasury) on every swap of the
///   pool: our app, Uniswap's Universal Router, any aggregator. Per launch, stamped at birth from
///   `platformFeeBps` (default 1%, owner-settable 0..6% for FUTURE launches); on a live token it can
///   only be LOWERED (`LaunchToken.lowerPlatformFee`, by `admin()` = this launcher's owner), and the
///   token itself caps it at 6%. A share of the CREATOR's fee goes to the platform too
///   (`TimelockLocker.platformShareBps`, owner-set, cap 50%, live launches included).
/// * APP FEE, ATOMIC. The app trades through `PadFeeRouter` (the venue's one-shot `feeRouter`), which
///   takes its owner-set fee (default 0.3%, cap 1%) in USDC inside the same transaction; the opening buy
///   here goes through it too. Trading the venue or the pool directly pays the on-chain fees only.
/// * NO PRE-INIT ATTACK. The hook lets only the venue initialize a pool on it, so nobody can create
///   the launch's pool first at a hostile price (audit A-1 class).
/// * PLATFORM-OWNER RECEIVER POWERS. `locker` is a TimelockLocker used as the receiver-powers hub
///   (it holds no LP here): `setTaxReceiver` / `setCommunity` redirect the creator's fee share, which
///   the hook pays to the token's current `treasury()`. `getLaunch` keeps the quote in word 4 and
///   `vaultOf` answers 0, as on the pad.
/// * NO ANTI-SNIPE / ALLOWLIST on this venue (the venue refuses them: a static fee is what
///   aggregators can quote). The launch tax is always the steady creator tax.
///
/// ── SUPPLY KEPT ASIDE ──────────────────────────────────────────────────────────────
/// As in ArcV3Launcher: up to MAX_ALLOCATIONS wallets, at most `allocCapBps` (default 20%, owner
/// settable, hard cap 30%; the owner's own launches up to the hard cap without a permit). Unlocked,
/// cliff or linear vesting; locked shares in `allocVault`, beneficiary-only claims. A non-owner launch
/// with allocations needs an EIP-712 `AllocationPermit` from `allocSigner`. The opening price is set
/// on TOTAL_SUPPLY, so allocations only make the pool thinner, never cheaper.
contract ArcV4LauncherSplit is Ownable2Step, ReentrancyGuard, EIP712 {
    using SafeERC20 for IERC20;

    struct LaunchParams {
        string name;
        string symbol;
        string metadataURI;
        uint16 taxBps; // creator's steady tax, charged by the hook on every swap (max MAX_TAX_BPS)
        uint256 openMarketCapUsdc; // fully diluted opening value, raw 6-dp USDC (0 = DEFAULT_OPEN_MCAP_USDC)
        uint16 holdersBps; // of the creator tax -> holder dividends
        uint16 creatorBps; // of the creator tax -> the creator
        uint16 marketingBps; // of the creator tax -> `marketing`
        address marketing; // required when marketingBps != 0 (0 = the creator)
    }

    /// lock: 0 NONE, 1 CLIFF, 2 LINEAR (ArcAllocationVault.Lock). `cliff` is a unix time.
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

    /// Static struct: TimelockLocker reads word 4 of `getLaunch` as the quote.
    struct Launch {
        address creator;
        address pool; // the venue marker (the hook), as the token's `pair`
        bytes32 poolId; // Uniswap v4 PoolId
        address quote;
        uint64 createdAt;
        uint16 platformFeeBps; // as stamped at launch (the token's current value may only be lower)
        uint16 taxBps;
        uint16 allocatedBps;
        uint256 openMarketCapUsdc;
        uint256 initialBuyUsdc;
    }

    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    address public constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 public constant MAX_TAX_BPS = 200;
    uint16 public constant MAX_PLATFORM_FEE_BPS = 600;
    uint16 public constant DEFAULT_PLATFORM_FEE_BPS = 100;
    uint256 public constant MIN_OPEN_MCAP_USDC = 1_000e6;
    uint256 public constant MAX_OPEN_MCAP_USDC = 10_000_000e6;
    uint256 public constant DEFAULT_OPEN_MCAP_USDC = 5_000e6;

    uint256 public constant MAX_ALLOCATIONS = 20;
    uint16 public constant HARD_ALLOC_CAP_BPS = 3_000;
    uint16 public constant DEFAULT_ALLOC_CAP_BPS = 2_000;
    uint64 public constant MAX_ALLOC_LOCK = 10 * 365 days;
    address public constant INITIAL_ALLOC_SIGNER = 0x9563F5922Cc843f5a9fD898891ED39057289D7FE;
    bytes32 public constant ALLOCATION_TYPEHASH =
        keccak256("Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)");
    bytes32 public constant PERMIT_TYPEHASH = keccak256(
        "AllocationPermit(address creator,Allocation[] allocations,bytes32 salt,string name,string symbol,uint256 nonce,uint256 deadline)Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)"
    );

    IERC20 public immutable usdc;
    address public immutable feeRecipient;
    uint256 public immutable creationFeeUsdc;
    TimelockLocker public immutable locker;
    ArcAllocationVault public immutable allocVault;
    /// The ArcSplitVault implementation every launch clones.
    address public immutable splitVaultImpl;
    /// token => its ArcSplitVault (the token's distributor and treasury).
    mapping(address => address) public vaultOf;

    IArcV4VenueS public venue;
    address public hook;
    address public poolManager;
    /// Platform fee stamped into each NEW launch's token (0..6%). Never read at trade time.
    uint16 public platformFeeBps;
    /// The platform's cut of every launch's supply (owner rule 2026-10-17: "platform has to cut 1% supply on each of
    /// the launches"): sent to `feeRecipient` in the launch tx, out of TOTAL supply before the pool and allocations.
    /// Owner-settable for FUTURE launches, default and HARD CAP 1% (lower-only in effect); stamped per launch.
    uint16 public platformSupplyBps;
    uint16 public constant MAX_PLATFORM_SUPPLY_BPS = 100;
    mapping(address => uint16) public platformSupplyOf; // token => the cut it was launched with
    address public allocSigner;
    uint16 public allocCapBps;
    mapping(uint256 => bool) public allocNonceUsed;

    mapping(address => Launch) internal launches;
    address[] public allTokens;

    error WrongChain();
    error BadConfig();
    error BadTax();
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

    event VenueWired(address indexed venue, address indexed hook, address indexed poolManager);
    event PlatformFeeSet(uint16 bps);
    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);
    event AllocSignerSet(address indexed signer);
    event AllocCapSet(uint16 bps);
    event ArcLaunched(
        address indexed token,
        address indexed creator,
        bytes32 indexed poolId,
        uint256 openMarketCapUsdc,
        uint256 initialBuyUsdc,
        uint256 initialTokensOut,
        uint16 platformFeeBps,
        uint16 taxBps,
        uint16 allocatedBps,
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

    constructor(
        address usdc_,
        address feeRecipient_,
        uint16 platformFeeBps_,
        uint256 creationFeeUsdc_,
        address splitVaultImpl_
    )
        Ownable(msg.sender)
        EIP712("ArcV4LauncherSplit", "1")
    {
        if (block.chainid != 5042 && block.chainid != 5_042_002) revert WrongChain();
        if (usdc_ != ARC_USDC || usdc_.code.length == 0 || feeRecipient_ == address(0)) revert BadConfig();
        if (IERC20Metadata(usdc_).decimals() != 6) revert BadConfig();
        if (platformFeeBps_ > MAX_PLATFORM_FEE_BPS) revert BadConfig();
        if (splitVaultImpl_.code.length == 0) revert BadConfig();
        splitVaultImpl = splitVaultImpl_;
        usdc = IERC20(usdc_);
        feeRecipient = feeRecipient_;
        creationFeeUsdc = creationFeeUsdc_;
        platformFeeBps = platformFeeBps_;
        platformSupplyBps = MAX_PLATFORM_SUPPLY_BPS;
        // Receiver-powers hub only: it never registers a position here (the venue owns the LP).
        locker = new TimelockLocker(address(this), feeRecipient_, 0, msg.sender);
        allocVault = new ArcAllocationVault(address(this));
        allocSigner = INITIAL_ALLOC_SIGNER;
        allocCapBps = DEFAULT_ALLOC_CAP_BPS;
    }

    // ── the interface PadV4Venue reads from its `pad` ────────────────────────────────

    /// The venue's quote for direct launches.
    function base() external view returns (address) {
        return address(usdc);
    }

    /// The venue's sqrt-price encoder (`encodeSqrtPrice`) is this contract.
    function snapper() external view returns (address) {
        return address(this);
    }

    /// sqrt(reserve1 / reserve0) in Q64.96 (PoolSnapper's semantics).
    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) public pure returns (uint160) {
        if (reserve0 == 0 || reserve1 == 0) revert BadMcap();
        uint256 sqrtX96;
        if (reserve0 <= (type(uint256).max >> 64) && reserve1 <= (reserve0 << 64)) {
            sqrtX96 = Math.sqrt(Math.mulDiv(reserve1, 1 << 192, reserve0));
        } else {
            sqrtX96 = (Math.sqrt(reserve1) * (1 << 96)) / Math.sqrt(reserve0);
        }
        if (sqrtX96 > type(uint160).max) revert BadMcap();
        // Token = currency1 (price = tokens per USDC): the venue opens at `_alignUp(floorTick(target))`,
        // which lands one tick ABOVE the requested cap when floorTick is already on the 60-tick grid
        // (internal audit B-3, <= 0.01%). Rounding the target up to the next tick boundary makes the
        // opening price always at or below the requested fully diluted value, as documented.
        if (reserve1 == TOTAL_SUPPLY && reserve0 != TOTAL_SUPPLY) {
            int24 t = TickMath.getTickAtSqrtRatio(uint160(sqrtX96));
            if (TickMath.getSqrtRatioAtTick(t) != sqrtX96) return TickMath.getSqrtRatioAtTick(t + 1);
        }
        return uint160(sqrtX96);
    }

    /// `LaunchToken.lowerPlatformFee` is callable by the launchpad's `admin()`: the platform owner.
    function admin() external view returns (address) {
        return owner();
    }

    // ── owner wiring and settings ─────────────────────────────────────────────────────

    /// @notice One-shot: bind pad v3.2's venue (deployed with this launcher as its `pad`) and its hook.
    function wireVenue(address venue_) external onlyOwner {
        if (address(venue) != address(0)) revert VenueAlreadySet();
        if (allTokens.length != 0 || venue_.code.length == 0) revert BadConfig();
        IArcV4VenueS v = IArcV4VenueS(venue_);
        address h = v.hook();
        address pm = v.poolManager();
        if (
            v.pad() != address(this) || v.quote() != address(usdc) || h == address(0) || pm.code.length == 0
                || IArcV4HookS(h).venue() != venue_ || IArcV4HookS(h).platform() != feeRecipient
                || IArcV4HookS(h).poolManager() != pm || !IArcV4HookS(h).flagsOk()
        ) revert BadConfig();
        venue = v;
        hook = h;
        poolManager = pm;
        emit VenueWired(venue_, h, pm);
    }

    /// @notice Owner: the platform's supply cut for FUTURE launches, at most 1%.
    function setPlatformSupplyBps(uint16 bps) external onlyOwner {
        if (bps > MAX_PLATFORM_SUPPLY_BPS) revert BadConfig();
        emit PlatformSupplyBpsSet(platformSupplyBps, bps);
        platformSupplyBps = bps;
    }

    /// @notice The platform fee FUTURE launches are stamped with (0..6%). Live tokens keep theirs
    /// (only `LaunchToken.lowerPlatformFee` can move one, and only down).
    function setPlatformFeeBps(uint16 bps) external onlyOwner {
        if (bps > MAX_PLATFORM_FEE_BPS) revert BadConfig();
        platformFeeBps = bps;
        emit PlatformFeeSet(bps);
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

    // ── launching ─────────────────────────────────────────────────────────────────────

    /// @notice Launch, and optionally buy `initialBuyUsdc` of it in the same transaction (approve
    /// `initialBuyUsdc + creationFeeUsdc` USDC to this launcher first).
    function launch(LaunchParams calldata p, uint256 initialBuyUsdc, uint256 minTokensOut, uint256 deadline)
        external
        nonReentrant
        returns (address token, uint256 initialTokensOut)
    {
        return _launch(p, new Allocation[](0), initialBuyUsdc, minTokensOut, deadline);
    }

    /// @notice `launch`, keeping `allocs` of the supply out of the pool.
    function launchWithAllocations(
        LaunchParams calldata p,
        Allocation[] calldata allocs,
        AllocationPermit calldata permit,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline
    ) external nonReentrant returns (address token, uint256 initialTokensOut) {
        if (allocs.length == 0) revert BadAllocation();
        bool ownerLaunch = msg.sender == owner();
        uint256 nonce;
        if (!ownerLaunch) {
            _usePermit(p, allocs, permit);
            nonce = permit.nonce;
        }
        uint16 total = _checkAllocations(allocs, ownerLaunch ? HARD_ALLOC_CAP_BPS : allocCapBps);
        (token, initialTokensOut) = _launch(p, allocs, initialBuyUsdc, minTokensOut, deadline);
        emit SupplyKeptAside(token, total, allocs.length, permit.salt, nonce, ownerLaunch);
    }

    function _launch(
        LaunchParams calldata p,
        Allocation[] memory allocs,
        uint256 initialBuyUsdc,
        uint256 minTokensOut,
        uint256 deadline
    ) private returns (address token, uint256 initialTokensOut) {
        if (block.timestamp > deadline) revert Expired();
        IArcV4VenueS v = venue;
        if (address(v) == address(0)) revert VenueNotReady();
        if (bytes(p.name).length == 0 || bytes(p.symbol).length == 0) revert BadConfig();
        if (p.taxBps > MAX_TAX_BPS) revert BadTax();
        uint256 mcap = p.openMarketCapUsdc == 0 ? DEFAULT_OPEN_MCAP_USDC : p.openMarketCapUsdc;
        if (mcap < MIN_OPEN_MCAP_USDC || mcap > MAX_OPEN_MCAP_USDC) revert BadMcap();
        if (uint256(p.holdersBps) + p.creatorBps + p.marketingBps != 10_000) revert BadSplit();
        if (p.marketingBps != 0 && p.marketing == address(0)) revert BadSplit();

        uint256 quoteBefore = usdc.balanceOf(address(this));
        uint256 totalQuote = initialBuyUsdc + creationFeeUsdc;
        if (totalQuote != 0) {
            usdc.safeTransferFrom(msg.sender, address(this), totalQuote);
            if (usdc.balanceOf(address(this)) != quoteBefore + totalQuote) revert QuoteTransferMismatch();
        }
        if (creationFeeUsdc != 0) usdc.safeTransfer(feeRecipient, creationFeeUsdc);

        // Steady tax only: the venue refuses an anti-snipe premium (a static fee is quotable).
        token = LaunchTokenDeployer.deploy(
            p.name, p.symbol, TOTAL_SUPPLY, msg.sender, p.metadataURI, p.taxBps, 0, 0, msg.sender
        );
        LaunchToken t = LaunchToken(token);
        uint16 fee = platformFeeBps;
        t.setPolicy(feeRecipient, fee, 0);
        t.setExempt(address(v), true);
        _wireSplit(t, p, v);

        // The platform's supply cut, first: out of TOTAL supply, before allocations and the pool. A plain transfer,
        // no exemption of any kind (Arc's v4 venue has no anti-snipe, max-buy or transfer tax to be exempt from).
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

        // Everything left goes to the venue, which seeds it single-sided at `mcap` over TOTAL_SUPPLY
        // and locks the position for 90 days (then releasable to the platform only).
        IERC20(token).safeTransfer(address(v), IERC20(token).balanceOf(address(this)));
        address marker = v.openDirect(token, address(usdc), mcap);
        if (marker != hook) revert BadConfig();
        t.setPair(marker);

        launches[token] = Launch({
            creator: msg.sender,
            pool: marker,
            poolId: keccak256(abi.encode(v.keyOf(token))),
            quote: address(usdc),
            createdAt: uint64(block.timestamp),
            platformFeeBps: fee,
            taxBps: p.taxBps,
            allocatedBps: allocatedBps,
            openMarketCapUsdc: mcap,
            initialBuyUsdc: initialBuyUsdc
        });
        allTokens.push(token);

        if (initialBuyUsdc != 0) {
            // Through the app-fee router when the venue has one (it takes the app fee and buys on the
            // venue for the creator), else straight on the venue.
            address fr = v.feeRouter();
            if (fr != address(0)) {
                usdc.forceApprove(fr, initialBuyUsdc);
                initialTokensOut =
                    IArcFeeRouterS(fr).v4Buy(address(v), token, initialBuyUsdc, minTokensOut, msg.sender, deadline);
                usdc.forceApprove(fr, 0);
            } else {
                usdc.forceApprove(address(v), initialBuyUsdc);
                initialTokensOut = v.buy(token, initialBuyUsdc, minTokensOut, msg.sender, deadline);
                usdc.forceApprove(address(v), 0);
            }
            // The venue (or the fee router) refunds input the pool could not absorb to us: pass it on.
            uint256 refund = usdc.balanceOf(address(this)) - quoteBefore;
            if (refund != 0) usdc.safeTransfer(msg.sender, refund);
        } else if (minTokensOut != 0) {
            revert Slippage();
        }
        if (usdc.balanceOf(address(this)) != quoteBefore) revert QuoteTransferMismatch();
        if (IERC20(token).balanceOf(address(this)) != 0) revert BadConfig();

        emit ArcLaunched(
            token, msg.sender, launches[token].poolId, mcap, initialBuyUsdc, initialTokensOut, fee, p.taxBps,
            allocatedBps, p.name, p.symbol, p.metadataURI
        );
    }

    /// The launch's ArcSplitVault: cloned, excluded set, then wired as the token's distributor BEFORE any token
    /// moves (so every later balance is tracked). The marketing wallet must be an ordinary address.
    function _wireSplit(LaunchToken t, LaunchParams calldata p, IArcV4VenueS v) private {
        address fr = v.feeRouter();
        address m = p.marketing == address(0) ? msg.sender : p.marketing;
        if (
            m == address(t) || m == DEAD || m == address(this) || m == address(locker) || m == address(allocVault)
                || m == address(v) || m == hook || m == poolManager || m == address(usdc) || (fr != address(0) && m == fr)
        ) revert BadSplit();
        address[] memory ex = new address[](8);
        ex[0] = address(v);
        ex[1] = hook;
        ex[2] = poolManager;
        ex[3] = address(locker);
        ex[4] = address(allocVault);
        ex[5] = feeRecipient;
        ex[6] = fr;
        ex[7] = address(t);
        address vault = Clones.clone(splitVaultImpl);
        ArcSplitVault(vault).initialize(
            address(t), address(usdc), hook, msg.sender, m, p.holdersBps, p.marketingBps, ex
        );
        t.setDistributor(vault);
        vaultOf[address(t)] = vault;
        emit TaxSplitSet(address(t), vault, p.holdersBps, p.creatorBps, p.marketingBps, m);
    }

    // ── allocations (same rules as ArcV3Launcher) ─────────────────────────────────────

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
            // An allocation must be an ordinary holder: nothing exempt, nothing that is plumbing.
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

    // ── views ─────────────────────────────────────────────────────────────────────────

    function getLaunch(address token) external view returns (Launch memory) {
        return launches[token];
    }

    function quoteOf(address token) external view returns (address) {
        return launches[token].creator == address(0) ? address(0) : address(usdc);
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
