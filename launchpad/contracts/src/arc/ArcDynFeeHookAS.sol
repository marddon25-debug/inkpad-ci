// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";

/// The two reads this hook makes of a launch's token (unchanged from ArcDynFeeHook):
///   * `treasury()`        -> where the creator's cut of a swap is paid (the launch's ArcSplitVault).
///   * `platformShareBps()`-> the platform's share of the CREATOR cut (the pad locker's owner-set value, cap 50%).
interface IDynFeeTokenAS {
    function treasury() external view returns (address);
    function platformShareBps() external view returns (uint16);
}

/// The venue (PadV4Venue) exposes its `pad()` = the launcher; the launcher exposes `admin()` = the platform owner.
interface IDynVenueAS {
    function pad() external view returns (address);
}

interface IDynLauncherAS {
    function admin() external view returns (address);
}

/// @title ArcDynFeeHookAS - ArcDynFeeHook (src/arc/ArcDynFeeHook.sol, the directional fixed-at-launch fee hook) with a
/// DECAYING ANTI-SNIPE OPENING FEE added on the BUY side. Everything else is ArcDynFeeHook byte-for-byte: the A-1
/// venue-only pre-init gate, the blocklist-proof escrow payout (F-1 / C-3), the accrual bookkeeping, the ERC-6909
/// escrow + redeem, the directional buy/sell fees FIXED at launch with a 10%/side cap and a lower-only platform fee.
///
/// ── THE ANTI-SNIPE PROBLEM ───────────────────────────────────────────────────────────────
/// The directional hook deploys tokens as plain ERC-20s (zero token-level tax; all fees live here, fixed buy/sell).
/// With no large opening buy a token opens at its fair price and the first block-0 buyer can snipe it and dump on the
/// buyers who follow. The A-1 pre-init gate stops a pre-initialisation steal but NOT a plain opening-price snipe.
///
/// ── THE FIX: A DECAYING OPENING PREMIUM (buy-side only, to the PLATFORM) ───────────────────
/// A launch stamps, once and immutably, an opening schedule: a starting EXTRA buy fee `openingPremiumBps`, decaying
/// LINEARLY to exactly 0 over `openingWindow` seconds from the moment trading opens (`armOpening`, called by the
/// launcher right AFTER its own seed buy so the creator's recommended opening buy is NOT taxed by the premium). While
/// the window is open every OTHER buy pays the normal buy fee PLUS the decayed premium; the premium goes ENTIRELY to
/// the platform (never the creator - so it is not a creator-rug incentive). After the window the premium is exactly 0
/// and normal trading resumes. A block-0 buy pays the full `openingPremiumBps` on top of the base buy fee, which makes
/// an open-and-dump unprofitable; a buyer a few minutes in pays only the base fee.
///
/// ── WHY THIS IS NOT A RAISABLE / HONEYPOT FEE ──────────────────────────────────────────────
/// The schedule is stamped at launch (`registerFees`) and armed once (`armOpening`); there is NO path that raises it
/// afterwards. The premium only ever DECREASES with time and reaches 0. The combined buy fee is hard-capped at
/// `MAX_OPENING_TOTAL_BPS` (60%) so a buy in the window can never be bricked - a buy at the maximum opening fee still
/// delivers > 0 tokens (>= 40% of the unspecified amount). Sells are NEVER touched by the premium, so a holder can
/// always exit; the window is an anti-snipe toll, not a honeypot.
///
/// ── DISCLOSURE (the premium is PUBLIC, unlike the hidden platform fee) ─────────────────────
/// `currentOpeningPremiumBps`, `openingScheduleOf`, `currentBuyFeeBps` are cheap views the web reads to show
/// "anti-snipe: X% now, decaying to base over N min" on the token page. See the getters below.
contract ArcDynFeeHookAS is IHooks {
    uint256 internal constant BPS = 10_000;

    /// THE CAP: total (platform + creator) BASE fee per side is at most 10% (as ArcDynFeeHook).
    uint16 public constant MAX_TOTAL_FEE_BPS_SIDE = 1_000; // 10%
    /// The largest opening premium a launch may stamp (50%). The launcher clamps to this too.
    uint16 public constant MAX_OPENING_PREMIUM_BPS = 5_000; // 50%
    /// THE OPENING-WINDOW CAP on the COMBINED buy fee (base buy fee + decayed premium). A buy in the window can never
    /// pay more than 60% of the unspecified amount, so it always delivers >= 40% - a buy is never bricked.
    uint16 public constant MAX_OPENING_TOTAL_BPS = 6_000; // 60%
    /// The window must be at least this long when a premium is set (a too-short window is no protection) and at most
    /// this long (the premium cannot linger). The launcher clamps to this range.
    uint32 public constant MIN_OPENING_WINDOW = 30; // 30s
    uint32 public constant MAX_OPENING_WINDOW = 3 days;

    IPoolManager public immutable poolManager;
    address public immutable venue;
    address public immutable platform;

    /// BEFORE_INITIALIZE (1<<13) | AFTER_SWAP (1<<6) | AFTER_SWAP_RETURNS_DELTA (1<<2)
    uint160 public constant REQUIRED_FLAGS = uint160((1 << 13) | (1 << 6) | (1 << 2));

    /// The launch token of each pool this hook serves (registered by the venue before initialize).
    mapping(PoolId => address) public tokenOf;
    /// recipient => ERC-6909 currency id => amount held here on its behalf.
    mapping(address => mapping(uint256 => uint256)) public escrowedOf;

    struct Accrued {
        uint128 platform;
        uint128 creator;
    }
    /// token => fee currency (the token itself, or its quote) => cumulative fees.
    mapping(address => mapping(address => Accrued)) public accruedOf;
    /// token => its pool's other currency (the quote).
    mapping(address => address) public quoteOf;
    uint256 private _unlocking;

    /// Per-token, per-side fee rates FIXED at launch, PLUS the decaying opening-premium schedule. The platform side
    /// can only ever be LOWERED; the creator side and the whole opening schedule are immutable once armed. One slot.
    struct FeeConfig {
        uint16 platformBuyBps;
        uint16 platformSellBps;
        uint16 creatorBuyBps;
        uint16 creatorSellBps;
        bool set;
        // anti-snipe opening premium (buy-side, to the platform), decaying linearly to 0 over the window:
        uint16 openingPremiumBps; // the EXTRA buy fee at the instant trading opens (<= MAX_OPENING_PREMIUM_BPS)
        uint32 openingWindow; // seconds over which the premium decays to 0 (0 = no anti-snipe)
        uint64 launchTime; // when trading opened (set once by armOpening, AFTER the seed buy); 0 = not armed yet
    }
    /// token => its fee config.
    mapping(address => FeeConfig) public feeConfigOf;

    event FeeTaken(PoolId indexed id, address indexed token, Currency currency, uint256 toPlatform, uint256 toCreator);
    event OpeningPremiumTaken(PoolId indexed id, address indexed token, Currency currency, uint256 premiumBps, uint256 amount);
    event FeeEscrowed(Currency currency, address indexed to, uint256 amount);
    event EscrowRedeemed(Currency currency, address indexed to, uint256 amount);
    event FeeConfigRegistered(
        address indexed token,
        uint16 platformBuyBps,
        uint16 platformSellBps,
        uint16 creatorBuyBps,
        uint16 creatorSellBps,
        uint16 openingPremiumBps,
        uint32 openingWindow
    );
    event OpeningArmed(address indexed token, uint64 launchTime, uint16 openingPremiumBps, uint32 openingWindow, uint64 endTime);
    event PlatformFeesLowered(
        address indexed token,
        uint16 oldBuyBps,
        uint16 oldSellBps,
        uint16 newBuyBps,
        uint16 newSellBps
    );

    error NotPoolManager();
    error NotVenue();
    error AlreadyRegistered();
    error HookNotEnabled();
    error NothingEscrowed();
    error NotUnlocking();
    error NativeNotSupported();
    error NotLauncher();
    error NotRegistered();
    error NotAdmin();
    error FeeCap();
    error NotLower();
    error BadOpening();
    error AlreadyArmed();

    constructor(IPoolManager pm_, address venue_, address platform_) {
        poolManager = pm_;
        venue = venue_;
        platform = platform_;
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    /// Self-check: a deployment whose address does not carry REQUIRED_FLAGS is unusable.
    function flagsOk() external view returns (bool) {
        return (uint160(address(this)) & uint160((1 << 14) - 1)) == REQUIRED_FLAGS;
    }

    /// @notice Bind `key`'s pool to `token`. Venue-only, once per pool, ERC-20 currencies only.
    function register(PoolKey calldata key, address token) external {
        if (msg.sender != venue) revert NotVenue();
        if (Currency.unwrap(key.currency0) == address(0)) revert NativeNotSupported();
        PoolId id = key.toId();
        if (tokenOf[id] != address(0)) revert AlreadyRegistered();
        tokenOf[id] = token;
        address c0 = Currency.unwrap(key.currency0);
        quoteOf[token] = c0 == token ? Currency.unwrap(key.currency1) : c0;
    }

    // ── the fee config: fixed at launch, platform lowerable only, opening schedule immutable ─

    /// @notice Stamp a launch's rates + opening-premium schedule. Launcher-only (the venue's `pad()`), once per token.
    /// The 10%/side base cap and the opening-premium / window caps are enforced here. After this call nothing can be
    /// RAISED. `openingPremiumBps == 0` or `openingWindow == 0` disables the anti-snipe for this launch.
    function registerFees(
        address token,
        uint16 platformBuyBps,
        uint16 platformSellBps,
        uint16 creatorBuyBps,
        uint16 creatorSellBps,
        uint16 openingPremiumBps,
        uint32 openingWindow
    ) external {
        if (msg.sender != IDynVenueAS(venue).pad()) revert NotLauncher();
        FeeConfig storage f = feeConfigOf[token];
        if (f.set) revert AlreadyRegistered();
        if (uint256(platformBuyBps) + creatorBuyBps > MAX_TOTAL_FEE_BPS_SIDE) revert FeeCap();
        if (uint256(platformSellBps) + creatorSellBps > MAX_TOTAL_FEE_BPS_SIDE) revert FeeCap();
        // Normalise the opening schedule: a premium needs a window and a window needs a premium, within caps.
        if (openingPremiumBps == 0 || openingWindow == 0) {
            openingPremiumBps = 0;
            openingWindow = 0;
        } else {
            if (openingPremiumBps > MAX_OPENING_PREMIUM_BPS) revert BadOpening();
            if (openingWindow < MIN_OPENING_WINDOW || openingWindow > MAX_OPENING_WINDOW) revert BadOpening();
        }
        f.platformBuyBps = platformBuyBps;
        f.platformSellBps = platformSellBps;
        f.creatorBuyBps = creatorBuyBps;
        f.creatorSellBps = creatorSellBps;
        f.openingPremiumBps = openingPremiumBps;
        f.openingWindow = openingWindow;
        f.set = true;
        emit FeeConfigRegistered(
            token, platformBuyBps, platformSellBps, creatorBuyBps, creatorSellBps, openingPremiumBps, openingWindow
        );
    }

    /// @notice Open the anti-snipe window: stamp `launchTime = block.timestamp` ONCE. Launcher-only, called in the
    /// launch transaction AFTER the creator's seed buy (so the seed is not charged the premium). Every buy AFTER this
    /// call, for `openingWindow` seconds, pays the decaying premium. Idempotent-guarded: a second call reverts.
    function armOpening(address token) external {
        if (msg.sender != IDynVenueAS(venue).pad()) revert NotLauncher();
        FeeConfig storage f = feeConfigOf[token];
        if (!f.set) revert NotRegistered();
        if (f.launchTime != 0) revert AlreadyArmed();
        f.launchTime = uint64(block.timestamp);
        emit OpeningArmed(
            token, f.launchTime, f.openingPremiumBps, f.openingWindow, f.launchTime + f.openingWindow
        );
    }

    /// @notice The platform owner (the launcher's `admin()`) LOWERS a live token's platform fee, per side - a goodwill
    /// cut, never a raise. Both sides must be <= their current value and at least one strictly lower; the creator tax
    /// and the opening schedule are untouched. The ONLY post-launch write to a token's fee, and it can only reduce it.
    function lowerPlatformFees(address token, uint16 buyBps, uint16 sellBps) external {
        FeeConfig storage f = feeConfigOf[token];
        if (!f.set) revert NotRegistered();
        if (msg.sender != IDynLauncherAS(IDynVenueAS(venue).pad()).admin()) revert NotAdmin();
        uint16 oldBuy = f.platformBuyBps;
        uint16 oldSell = f.platformSellBps;
        if (buyBps > oldBuy || sellBps > oldSell) revert NotLower();
        if (buyBps == oldBuy && sellBps == oldSell) revert NotLower();
        f.platformBuyBps = buyBps;
        f.platformSellBps = sellBps;
        emit PlatformFeesLowered(token, oldBuy, oldSell, buyBps, sellBps);
    }

    // ── fee views for the app ───────────────────────────────────────────────────────────

    /// @notice The live BASE BUY fee of `token`'s pool, in bps (EXCLUDING the opening premium).
    function buyFeeBps(address token) public view returns (uint256 platformBps, uint256 creatorBps) {
        FeeConfig storage f = feeConfigOf[token];
        (platformBps, creatorBps) = _capped(f.platformBuyBps, f.creatorBuyBps);
    }

    /// @notice The live SELL fee of `token`'s pool, in bps. Sells are never touched by the opening premium.
    function sellFeeBps(address token) public view returns (uint256 platformBps, uint256 creatorBps) {
        FeeConfig storage f = feeConfigOf[token];
        (platformBps, creatorBps) = _capped(f.platformSellBps, f.creatorSellBps);
    }

    /// @notice The total (platform + creator) live BASE buy and sell fee of `token`, in bps (no opening premium).
    function totalFeeBps(address token) external view returns (uint256 buyBps, uint256 sellBps) {
        (uint256 pb, uint256 cb) = buyFeeBps(token);
        (uint256 ps, uint256 cs) = sellFeeBps(token);
        return (pb + cb, ps + cs);
    }

    /// @notice DISCLOSURE: the decayed opening premium of `token` RIGHT NOW (given block.timestamp), in bps of a buy's
    /// unspecified amount. 0 before arming, 0 after the window, `openingPremiumBps` at the instant trading opened.
    function currentOpeningPremiumBps(address token) public view returns (uint256) {
        return _premiumNow(feeConfigOf[token]);
    }

    /// @notice DISCLOSURE: the full opening schedule stamped at launch, for "anti-snipe: X% now -> base over N min".
    /// `premiumNowBps` is the live decayed premium; `endTime` is when it hits 0 (0 while unarmed). `active` is true
    /// only while the window is open.
    function openingScheduleOf(address token)
        external
        view
        returns (
            uint16 startPremiumBps,
            uint32 window,
            uint64 launchTime,
            uint64 endTime,
            uint256 premiumNowBps,
            bool active
        )
    {
        FeeConfig storage f = feeConfigOf[token];
        startPremiumBps = f.openingPremiumBps;
        window = f.openingWindow;
        launchTime = f.launchTime;
        endTime = launchTime == 0 ? 0 : launchTime + f.openingWindow;
        premiumNowBps = _premiumNow(f);
        active = premiumNowBps != 0;
    }

    /// @notice DISCLOSURE: the resulting CURRENT total buy fee of `token` right now, split into its parts, with the
    /// 60% opening-window cap applied exactly as `afterSwap` applies it. The web shows `totalBps / 100` as the live
    /// buy fee. `sellFeeBps` is the sell side (premium-free).
    function currentBuyFeeBps(address token)
        public
        view
        returns (uint256 platformBps, uint256 creatorBps, uint256 premiumBps, uint256 totalBps)
    {
        FeeConfig storage f = feeConfigOf[token];
        (platformBps, creatorBps, premiumBps) = _buyFeeParts(f);
        totalBps = platformBps + creatorBps + premiumBps;
    }

    /// The base buy fee (<=10%) + the decayed, total-capped premium. Shared by `afterSwap` and `currentBuyFeeBps` so
    /// the disclosed fee and the charged fee can never disagree.
    function _buyFeeParts(FeeConfig storage f)
        internal
        view
        returns (uint256 pBps, uint256 cBps, uint256 premBps)
    {
        (pBps, cBps) = _capped(f.platformBuyBps, f.creatorBuyBps);
        premBps = _premiumNow(f);
        uint256 baseTotal = pBps + cBps; // <= 1000
        if (baseTotal + premBps > MAX_OPENING_TOTAL_BPS) premBps = MAX_OPENING_TOTAL_BPS - baseTotal;
    }

    /// The decayed opening premium for `f` at the current time: linear from `openingPremiumBps` at `launchTime` to 0
    /// at `launchTime + openingWindow`, and exactly 0 outside the window or before arming.
    function _premiumNow(FeeConfig storage f) internal view returns (uint256) {
        uint64 lt = f.launchTime;
        uint32 w = f.openingWindow;
        uint256 start = f.openingPremiumBps;
        if (lt == 0 || w == 0 || start == 0) return 0;
        uint256 end = uint256(lt) + w;
        if (block.timestamp >= end) return 0;
        // block.timestamp < end and >= lt (armed in the past), so (end - block.timestamp) in (0, w].
        return (start * (end - block.timestamp)) / w;
    }

    /// The exact bps a BASE swap pays, with the 10%/side hard cap clamped in (never above MAX_TOTAL_FEE_BPS_SIDE).
    function _capped(uint256 pBps, uint256 cBps) internal pure returns (uint256, uint256) {
        uint256 total = pBps + cBps;
        if (total > MAX_TOTAL_FEE_BPS_SIDE) {
            pBps = (pBps * MAX_TOTAL_FEE_BPS_SIDE) / total;
            cBps = MAX_TOTAL_FEE_BPS_SIDE - pBps;
        }
        return (pBps, cBps);
    }

    /// @notice What `recipient` can redeem here in `asset` (`redeemEscrow`): fees it could not receive in kind.
    function escrowedOfAsset(address recipient, address asset) external view returns (uint256) {
        return escrowedOf[recipient][uint256(uint160(asset))];
    }

    /// @notice One launch's cumulative fees + what is still unredeemed here for the platform and current creator receiver.
    function feesOf(address token)
        external
        view
        returns (
            uint256 platformInToken,
            uint256 creatorInToken,
            uint256 platformInQuote,
            uint256 creatorInQuote,
            uint256 pendingPlatformToken,
            uint256 pendingCreatorToken,
            uint256 pendingPlatformQuote,
            uint256 pendingCreatorQuote
        )
    {
        address q = quoteOf[token];
        Accrued memory t = accruedOf[token][token];
        Accrued memory u = accruedOf[token][q];
        address tr = IDynFeeTokenAS(token).treasury();
        return (
            t.platform,
            t.creator,
            u.platform,
            u.creator,
            escrowedOf[platform][uint256(uint160(token))],
            escrowedOf[tr][uint256(uint160(token))],
            escrowedOf[platform][uint256(uint160(q))],
            escrowedOf[tr][uint256(uint160(q))]
        );
    }

    // ── hook callbacks ────────────────────────────────────────────────────────────────

    function beforeInitialize(address sender, PoolKey calldata key, uint160)
        external
        view
        override
        onlyPoolManager
        returns (bytes4)
    {
        if (sender != venue || tokenOf[key.toId()] == address(0)) revert NotVenue();
        return IHooks.beforeInitialize.selector;
    }

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        PoolId id = key.toId();
        address token = tokenOf[id];
        // exact-input -> unspecified is the OUTPUT side; exact-output -> the INPUT side.
        bool exactInput = params.amountSpecified < 0;
        (Currency unspecified, int128 amt) = exactInput
            ? (params.zeroForOne ? key.currency1 : key.currency0, params.zeroForOne ? delta.amount1() : delta.amount0())
            : (params.zeroForOne ? key.currency0 : key.currency1, params.zeroForOne ? delta.amount0() : delta.amount1());
        uint256 gross = uint256(int256(amt > 0 ? amt : -amt));
        if (gross == 0) return (IHooks.afterSwap.selector, 0);

        // DIRECTION: a buy is a swap whose OUTPUT is the launch token (the trader ends up with more of it).
        bool isBuy = (Currency.unwrap(key.currency1) == token) == params.zeroForOne;
        FeeConfig storage f = feeConfigOf[token];

        uint256 toPlatform;
        uint256 toCreator;
        uint256 premiumBps;
        if (isBuy) {
            uint256 pBps;
            uint256 cBps;
            (pBps, cBps, premiumBps) = _buyFeeParts(f);
            toPlatform = (gross * pBps) / BPS;
            toCreator = (gross * cBps) / BPS;
            if (premiumBps != 0) toPlatform += (gross * premiumBps) / BPS; // the anti-snipe premium -> platform only
        } else {
            (uint256 pBps, uint256 cBps) = _capped(f.platformSellBps, f.creatorSellBps);
            toPlatform = (gross * pBps) / BPS;
            toCreator = (gross * cBps) / BPS;
        }
        uint256 total = toPlatform + toCreator;
        if (total == 0) return (IHooks.afterSwap.selector, 0);
        if (toCreator != 0) {
            // the platform's share of the creator's cut (owner decision 2026-10-17, locker setting, cap 50%)
            uint256 share = (toCreator * IDynFeeTokenAS(token).platformShareBps()) / BPS;
            toCreator -= share;
            toPlatform += share;
        }

        bool isToken = Currency.unwrap(unspecified) == token;
        bool inKind = !isToken && unspecified.balanceOf(address(poolManager)) >= total;
        if (toPlatform > 0) _payOut(unspecified, platform, toPlatform, inKind);
        if (toCreator > 0) _payOut(unspecified, IDynFeeTokenAS(token).treasury(), toCreator, inKind);
        Accrued storage acc = accruedOf[token][Currency.unwrap(unspecified)];
        acc.platform += uint128(toPlatform);
        acc.creator += uint128(toCreator);
        emit FeeTaken(id, token, unspecified, toPlatform, toCreator);
        if (premiumBps != 0) emit OpeningPremiumTaken(id, token, unspecified, premiumBps, (gross * premiumBps) / BPS);
        // The swapper bears `total` (less out on exact-input, more in on exact-output); the pool's own balances are
        // exact. `total` is at most 60% of the unspecified amount in the opening window (10% after), so an exact-input
        // buy or sell always nets > 0.
        return (IHooks.afterSwap.selector, int128(int256(total)));
    }

    function _payOut(Currency c, address to, uint256 amount, bool inKind) private {
        if (inKind) {
            try poolManager.take(c, to, amount) {
                return;
            } catch {}
        }
        poolManager.mint(address(this), c.toId(), amount);
        escrowedOf[to][c.toId()] += amount;
        emit FeeEscrowed(c, to, amount);
    }

    /// @notice Pay out everything held here for `to` in `currency`, as the real ERC-20. Permissionless.
    function redeemEscrow(Currency currency, address to) external returns (uint256 amount) {
        uint256 cid = currency.toId();
        amount = escrowedOf[to][cid];
        if (amount == 0) revert NothingEscrowed();
        escrowedOf[to][cid] = 0;
        _unlocking = 1;
        poolManager.unlock(abi.encode(Currency.unwrap(currency), to, amount));
        _unlocking = 0;
        emit EscrowRedeemed(currency, to, amount);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        if (_unlocking == 0) revert NotUnlocking();
        (address currency, address to, uint256 amount) = abi.decode(data, (address, address, uint256));
        Currency c = Currency.wrap(currency);
        poolManager.burn(address(this), c.toId(), amount);
        poolManager.take(c, to, amount);
        return "";
    }

    // ── IHooks surface we deliberately do NOT use (the address carries none of these bits) ──
    function afterInitialize(address, PoolKey calldata, uint160, int24) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function beforeAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterAddLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterRemoveLiquidity(address, PoolKey calldata, ModifyLiquidityParams calldata, BalanceDelta, BalanceDelta, bytes calldata) external pure override returns (bytes4, BalanceDelta) { revert HookNotEnabled(); }
    function beforeSwap(address, PoolKey calldata, SwapParams calldata, bytes calldata) external pure override returns (bytes4, BeforeSwapDelta, uint24) { revert HookNotEnabled(); }
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
}
