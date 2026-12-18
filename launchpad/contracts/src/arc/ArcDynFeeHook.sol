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

/// The two reads this hook makes of a launch's token. Both are unchanged from ArcFeeHook:
///   * `treasury()`        -> where the creator's cut of a swap is paid (the launch's ArcSplitVault).
///   * `platformShareBps()`-> the platform's share of the CREATOR cut (the pad locker's owner-set value, cap 50%).
/// The FEE RATES themselves live on THIS hook, per token, per side, FIXED at launch (below).
interface IDynFeeToken {
    function treasury() external view returns (address);
    function platformShareBps() external view returns (uint16);
}

/// The venue (PadV4Venue) exposes its `pad()` = the launcher; the launcher exposes `admin()` = the platform owner.
interface IDynVenue {
    function pad() external view returns (address);
}

interface IDynLauncher {
    function admin() external view returns (address);
}

/// @title ArcDynFeeHook - ArcFeeHook (src/arc/ArcFeeHook.sol, the tax-split release's hook) made DIRECTIONAL:
/// separate, asymmetric BUY and SELL fees, FIXED at launch. Everything else - the A-1 venue-only pre-init gate, the
/// blocklist-proof escrow payout (F-1 / C-3), the accrual bookkeeping, the ERC-6909 escrow + redeem, the disabled
/// IHooks surface - is ArcFeeHook byte-for-byte.
///
/// ── WHAT CHANGED vs ArcFeeHook ─────────────────────────────────────────────────────────
/// 1. SEPARATE BUY / SELL FEES. ArcFeeHook charged one symmetric rate (token.platformFeeBps + token.baseTaxBps) on
///    every swap. This hook reads the fee for the SWAP DIRECTION (buy = the trader receives the launch token; sell =
///    the trader gives it up) and charges that side's platform fee + creator tax independently. Both directions still
///    pay platform fee + creator tax, and the creator tax is still paid to `treasury()` (the ArcSplitVault), which
///    splits it holders / creator / marketing; the platform's `platformShareBps` slice of the creator cut is moved to
///    the platform exactly as before.
/// 2. FIXED AT LAUNCH, THE KEY SAFETY INVARIANT. The launcher stamps a token's rates ONCE with `registerFees`. There
///    is NO path that RAISES a live token's fee - not for the creator (no creator-fee setter exists at all) and not
///    for the platform. The platform fee can only be LOWERED, as a goodwill cut (`lowerPlatformFees`, admin-gated,
///    strictly downward). A trader therefore can never be charged more than the rate shown when they bought: there is
///    no honeypot/rug vector in which fees are raised after the fact.
/// 3. THE 10% / SIDE HARD CAP. Total fee per side (platform + creator) is capped at `MAX_TOTAL_FEE_BPS_SIDE` = 1000
///    bps = 10%. The cap is enforced at launch in `registerFees` (revert over the cap) AND clamped at charge time in
///    `afterSwap` (defensive: if a side ever exceeded 1000 it is scaled down, never reverted, so a swap can never
///    brick). Because the only post-launch move is LOWERING the platform fee, the per-side total can only ever
///    decrease, so the launch-time cap holds for the life of the token.
///
/// ── SAFETY (see ops/arc-dyn-2026-10-22/INTERNAL_AUDIT.md) ────────────────────────────────
/// * No reentrancy: the only post-launch write (`lowerPlatformFees`) is its own transaction; `afterSwap` makes no
///   call that can re-enter it, and it makes no call into the pool. `afterSwap` reads `feeConfigOf` fresh every swap.
/// * A fee is never raised: a seller always keeps >= 90% of the unspecified amount (10% cap) and receives > 0; a
///   blocklisted recipient is escrowed, never a revert.
/// * The split still pays correctly: the vault splits whatever creator cut arrives, proportionally.
contract ArcDynFeeHook is IHooks {
    uint256 internal constant BPS = 10_000;

    /// THE CAP: total (platform + creator) fee per side is at most 10%.
    uint16 public constant MAX_TOTAL_FEE_BPS_SIDE = 1_000; // 10%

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

    /// Per-token, per-side fee rates, FIXED at launch. The platform side can only ever be LOWERED; the creator side
    /// is immutable. `set` guards one-time registration.
    struct FeeConfig {
        uint16 platformBuyBps;
        uint16 platformSellBps;
        uint16 creatorBuyBps;
        uint16 creatorSellBps;
        bool set;
    }
    /// token => its fee config.
    mapping(address => FeeConfig) public feeConfigOf;

    event FeeTaken(PoolId indexed id, address indexed token, Currency currency, uint256 toPlatform, uint256 toCreator);
    event FeeEscrowed(Currency currency, address indexed to, uint256 amount);
    event EscrowRedeemed(Currency currency, address indexed to, uint256 amount);
    event FeeConfigRegistered(
        address indexed token,
        uint16 platformBuyBps,
        uint16 platformSellBps,
        uint16 creatorBuyBps,
        uint16 creatorSellBps
    );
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

    // ── the fee config: fixed at launch, platform lowerable only ─────────────────────────

    /// @notice Stamp a launch's rates. Launcher-only (the venue's `pad()`), once per token. The 10%/side cap is
    /// enforced here. After this call the rates can never be RAISED by anyone.
    function registerFees(
        address token,
        uint16 platformBuyBps,
        uint16 platformSellBps,
        uint16 creatorBuyBps,
        uint16 creatorSellBps
    ) external {
        if (msg.sender != IDynVenue(venue).pad()) revert NotLauncher();
        FeeConfig storage f = feeConfigOf[token];
        if (f.set) revert AlreadyRegistered();
        if (uint256(platformBuyBps) + creatorBuyBps > MAX_TOTAL_FEE_BPS_SIDE) revert FeeCap();
        if (uint256(platformSellBps) + creatorSellBps > MAX_TOTAL_FEE_BPS_SIDE) revert FeeCap();
        f.platformBuyBps = platformBuyBps;
        f.platformSellBps = platformSellBps;
        f.creatorBuyBps = creatorBuyBps;
        f.creatorSellBps = creatorSellBps;
        f.set = true;
        emit FeeConfigRegistered(token, platformBuyBps, platformSellBps, creatorBuyBps, creatorSellBps);
    }

    /// @notice The platform owner (the launcher's `admin()`) LOWERS a live token's platform fee, per side - a goodwill
    /// cut, never a raise. Both sides must be <= their current value and at least one strictly lower; the creator tax
    /// is untouched. This is the ONLY post-launch write to a token's fee, and it can only reduce it.
    function lowerPlatformFees(address token, uint16 buyBps, uint16 sellBps) external {
        FeeConfig storage f = feeConfigOf[token];
        if (!f.set) revert NotRegistered();
        if (msg.sender != IDynLauncher(IDynVenue(venue).pad()).admin()) revert NotAdmin();
        uint16 oldBuy = f.platformBuyBps;
        uint16 oldSell = f.platformSellBps;
        if (buyBps > oldBuy || sellBps > oldSell) revert NotLower();
        if (buyBps == oldBuy && sellBps == oldSell) revert NotLower();
        f.platformBuyBps = buyBps;
        f.platformSellBps = sellBps;
        emit PlatformFeesLowered(token, oldBuy, oldSell, buyBps, sellBps);
    }

    // ── fee views for the app ───────────────────────────────────────────────────────────

    /// @notice The live BUY fee of `token`'s pool, in bps of the swap's unspecified amount.
    function buyFeeBps(address token) public view returns (uint256 platformBps, uint256 creatorBps) {
        FeeConfig storage f = feeConfigOf[token];
        (platformBps, creatorBps) = _capped(f.platformBuyBps, f.creatorBuyBps);
    }

    /// @notice The live SELL fee of `token`'s pool, in bps of the swap's unspecified amount.
    function sellFeeBps(address token) public view returns (uint256 platformBps, uint256 creatorBps) {
        FeeConfig storage f = feeConfigOf[token];
        (platformBps, creatorBps) = _capped(f.platformSellBps, f.creatorSellBps);
    }

    /// @notice The total (platform + creator) live buy and sell fee of `token`, in bps.
    function totalFeeBps(address token) external view returns (uint256 buyBps, uint256 sellBps) {
        (uint256 pb, uint256 cb) = buyFeeBps(token);
        (uint256 ps, uint256 cs) = sellFeeBps(token);
        return (pb + cb, ps + cs);
    }

    /// The exact bps a swap pays, with the 10%/side hard cap clamped in (never above MAX_TOTAL_FEE_BPS_SIDE).
    function _capped(uint256 pBps, uint256 cBps) internal pure returns (uint256, uint256) {
        uint256 total = pBps + cBps;
        if (total > MAX_TOTAL_FEE_BPS_SIDE) {
            // Scale both down proportionally so the combined rate is exactly the cap. Unreachable while
            // registerFees holds, kept so a swap can never pay or brick over the cap through any path.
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
        address tr = IDynFeeToken(token).treasury();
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
        (uint256 pBps, uint256 cBps) = isBuy
            ? _capped(f.platformBuyBps, f.creatorBuyBps)
            : _capped(f.platformSellBps, f.creatorSellBps);

        uint256 toPlatform = (gross * pBps) / BPS;
        uint256 toCreator = (gross * cBps) / BPS;
        uint256 total = toPlatform + toCreator;
        if (total == 0) return (IHooks.afterSwap.selector, 0);
        if (toCreator != 0) {
            // the platform's share of the creator's cut (owner decision 2026-10-17, locker setting, cap 50%)
            uint256 share = (toCreator * IDynFeeToken(token).platformShareBps()) / BPS;
            toCreator -= share;
            toPlatform += share;
        }

        bool isToken = Currency.unwrap(unspecified) == token;
        bool inKind = !isToken && unspecified.balanceOf(address(poolManager)) >= total;
        if (toPlatform > 0) _payOut(unspecified, platform, toPlatform, inKind);
        if (toCreator > 0) _payOut(unspecified, IDynFeeToken(token).treasury(), toCreator, inKind);
        Accrued storage acc = accruedOf[token][Currency.unwrap(unspecified)];
        acc.platform += uint128(toPlatform);
        acc.creator += uint128(toCreator);
        emit FeeTaken(id, token, unspecified, toPlatform, toCreator);
        // The swapper bears `total` (less out on exact-input, more in on exact-output); the pool's own balances
        // are exact. `total` is at most 10% of the unspecified amount, so an exact-input sell always nets > 0.
        return (IHooks.afterSwap.selector, int128(int256(total)));
    }

    function _payOut(Currency c, address to, uint256 amount, bool inKind) private {
        // In kind when the recipient can receive it; otherwise (a Circle-blocklisted recipient, or any other
        // transfer failure) escrowed below, never a reverted swap.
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
