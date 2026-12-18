// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId, PoolIdLibrary} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {BeforeSwapDelta, BeforeSwapDeltaLibrary} from "v4-core/src/types/BeforeSwapDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";

/// @title UniPoolHook - UniPad's own Uniswap v4 pools, with fees the platform and the pool owner set at any time.
/// @notice Every UniPool has three fees, each settable from zero:
///         - LP fee (pips, to the pool's liquidity providers, natively by the PoolManager), optionally rising with the
///           price move inside the block (volatility boost) so LPs earn more when it is wild and traders pay less
///           when it is calm;
///         - platform share and pool-owner share (bps of the swap's unspecified side), held here as PoolManager claims
///           and paid out by `claim` / `claimFor`.
///         The trader's protection against a fee change landing just before their swap is their own min-out (every
///         UniPad path sets one), so fees change instantly, by the pool owner (LP fee, owner share, volatility) or the
///         platform admin (everything). Hard caps: LP fee 10%, platform + owner 10%.
/// @dev    It also records each pool's BLOCK-OPEN price (the price before the block's first swap). UniBook anchors its
///         ladders there: a price that no swap inside the block can move.
contract UniPoolHook is IHooks, IUnlockCallback {
    using PoolIdLibrary for PoolKey;
    using StateLibrary for IPoolManager;

    uint256 internal constant BPS = 10_000;
    uint24 public constant MAX_LP_FEE_PIPS = 100_000; // 10%
    uint16 public constant MAX_SHARES_BPS = 1_000; // platform + owner, 10%
    uint24 internal constant DYNAMIC_FEE_FLAG = 0x800000;
    uint24 internal constant OVERRIDE_FEE_FLAG = 0x400000;
    /// beforeInitialize | beforeSwap | afterSwap | afterSwapReturnDelta
    uint160 public constant REQUIRED_FLAGS = uint160((1 << 13) | (1 << 7) | (1 << 6) | (1 << 2));

    IPoolManager public immutable poolManager;
    address public admin;
    address public pendingAdmin;
    address public platformRecipient;
    uint16 public defaultPlatformBps;

    struct PoolCfg {
        address owner;
        uint24 lpFeePips;
        uint16 platformBps;
        uint16 ownerBps;
        /// LP fee rises by `volBoostBps`/10000 of the in-block price move (bps), up to `volCapPips` extra
        uint16 volBoostBps;
        uint24 volCapPips;
        bool registered;
    }

    struct Anchor {
        uint64 blockNumber;
        uint160 openSqrtPriceX96;
    }

    mapping(PoolId => PoolCfg) public cfgOf;
    mapping(PoolId => Anchor) internal _anchor;
    /// fees owed per recipient per currency, backed 1:1 by this hook's PoolManager claims
    mapping(address => mapping(Currency => uint256)) public owed;

    event PoolCreated(PoolId indexed id, address indexed owner, Currency currency0, Currency currency1, int24 tickSpacing, uint24 lpFeePips, uint16 platformBps, uint16 ownerBps);
    event FeesSet(PoolId indexed id, uint24 lpFeePips, uint16 platformBps, uint16 ownerBps, uint16 volBoostBps, uint24 volCapPips);
    event OwnerSet(PoolId indexed id, address owner);
    event FeeTaken(PoolId indexed id, Currency currency, uint256 platform, uint256 owner);
    event Claimed(address indexed to, Currency currency, uint256 amount);
    event AdminSet(address admin);
    event PlatformSet(address recipient, uint16 defaultPlatformBps);

    error NotPoolManager();
    error NotAllowed();
    error FeeTooHigh();
    error NotRegistered();
    error HookNotEnabled();
    error Nothing();

    constructor(IPoolManager pm, address admin_, address platformRecipient_, uint16 defaultPlatformBps_) {
        if (defaultPlatformBps_ > MAX_SHARES_BPS || platformRecipient_ == address(0)) revert FeeTooHigh();
        if ((uint160(address(this)) & 0x3FFF) != REQUIRED_FLAGS) revert HookNotEnabled();
        poolManager = pm;
        admin = admin_;
        platformRecipient = platformRecipient_;
        defaultPlatformBps = defaultPlatformBps_;
        emit AdminSet(admin_);
        emit PlatformSet(platformRecipient_, defaultPlatformBps_);
    }

    modifier onlyPoolManager() {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        _;
    }

    // ═════════════════════════════════════ pools ═════════════════════════════════════

    /// Create a UniPool (permissionless). The caller sets the LP fee and the owner share and names the owner; the
    /// platform share starts at the admin's default. Liquidity is added through the canonical PositionManager.
    function createPool(Currency c0, Currency c1, int24 tickSpacing, uint160 sqrtPriceX96, uint24 lpFeePips, uint16 ownerBps, address owner)
        external
        returns (PoolKey memory key)
    {
        if (lpFeePips > MAX_LP_FEE_PIPS || uint256(ownerBps) + defaultPlatformBps > MAX_SHARES_BPS) revert FeeTooHigh();
        if (owner == address(0)) revert NotAllowed();
        key = PoolKey({currency0: c0, currency1: c1, fee: DYNAMIC_FEE_FLAG, tickSpacing: tickSpacing, hooks: IHooks(address(this))});
        PoolId id = key.toId();
        cfgOf[id] = PoolCfg({owner: owner, lpFeePips: lpFeePips, platformBps: defaultPlatformBps, ownerBps: ownerBps, volBoostBps: 0, volCapPips: 0, registered: true});
        poolManager.initialize(key, sqrtPriceX96);
        emit PoolCreated(id, owner, c0, c1, tickSpacing, lpFeePips, defaultPlatformBps, ownerBps);
    }

    function _canEdit(PoolCfg storage c) internal view {
        if (!c.registered) revert NotRegistered();
        if (msg.sender != c.owner && msg.sender != admin) revert NotAllowed();
    }

    /// LP fee, owner share and the volatility boost: the pool owner or the platform admin, any time.
    function setPoolFees(PoolId id, uint24 lpFeePips, uint16 ownerBps, uint16 volBoostBps, uint24 volCapPips) external {
        PoolCfg storage c = cfgOf[id];
        _canEdit(c);
        if (lpFeePips > MAX_LP_FEE_PIPS || uint256(lpFeePips) + volCapPips > MAX_LP_FEE_PIPS) revert FeeTooHigh();
        if (uint256(ownerBps) + c.platformBps > MAX_SHARES_BPS) revert FeeTooHigh();
        (c.lpFeePips, c.ownerBps, c.volBoostBps, c.volCapPips) = (lpFeePips, ownerBps, volBoostBps, volCapPips);
        emit FeesSet(id, lpFeePips, c.platformBps, ownerBps, volBoostBps, volCapPips);
    }

    /// The platform's share of one pool: the platform admin only, any time.
    function setPlatformBps(PoolId id, uint16 platformBps) external {
        if (msg.sender != admin) revert NotAllowed();
        PoolCfg storage c = cfgOf[id];
        if (!c.registered) revert NotRegistered();
        if (uint256(platformBps) + c.ownerBps > MAX_SHARES_BPS) revert FeeTooHigh();
        c.platformBps = platformBps;
        emit FeesSet(id, c.lpFeePips, platformBps, c.ownerBps, c.volBoostBps, c.volCapPips);
    }

    function setPoolOwner(PoolId id, address owner) external {
        PoolCfg storage c = cfgOf[id];
        _canEdit(c);
        if (owner == address(0)) revert NotAllowed();
        c.owner = owner;
        emit OwnerSet(id, owner);
    }

    function setPlatform(address recipient, uint16 defaultBps) external {
        if (msg.sender != admin) revert NotAllowed();
        if (recipient == address(0) || defaultBps > MAX_SHARES_BPS) revert FeeTooHigh();
        (platformRecipient, defaultPlatformBps) = (recipient, defaultBps);
        emit PlatformSet(recipient, defaultBps);
    }

    function transferAdmin(address to) external {
        if (msg.sender != admin) revert NotAllowed();
        pendingAdmin = to;
    }

    function acceptAdmin() external {
        if (msg.sender != pendingAdmin) revert NotAllowed();
        admin = msg.sender;
        pendingAdmin = address(0);
        emit AdminSet(msg.sender);
    }

    // ═════════════════════════════════════ views ═════════════════════════════════════

    /// (block-open, spot) sqrt prices. The open price is what the pool showed before this block's first swap; no
    /// swap in this block can change it. Before any swap this block, both are the spot.
    function anchorOf(PoolId id) external view returns (uint160 openSqrtPriceX96, uint160 spotSqrtPriceX96) {
        (spotSqrtPriceX96,,,) = poolManager.getSlot0(id);
        Anchor memory a = _anchor[id];
        openSqrtPriceX96 = a.blockNumber == block.number ? a.openSqrtPriceX96 : spotSqrtPriceX96;
    }

    /// The LP fee a swap pays right now (pips), volatility boost included.
    function currentLpFee(PoolId id) public view returns (uint24) {
        PoolCfg memory c = cfgOf[id];
        if (c.volBoostBps == 0) return c.lpFeePips;
        (uint160 spot,,,) = poolManager.getSlot0(id);
        Anchor memory a = _anchor[id];
        uint160 open = a.blockNumber == block.number ? a.openSqrtPriceX96 : spot;
        // the price moves by ~2x the sqrt move; in bps
        uint256 movedBps = open == 0 ? 0 : (spot > open ? uint256(spot - open) : uint256(open - spot)) * 2 * BPS / open;
        uint256 extra = (movedBps * c.volBoostBps / BPS) * 100; // bps -> pips
        if (extra > c.volCapPips) extra = c.volCapPips;
        return c.lpFeePips + uint24(extra);
    }

    // ═════════════════════════════════════ hook callbacks ═════════════════════════════════════

    function beforeInitialize(address sender, PoolKey calldata key, uint160) external view override onlyPoolManager returns (bytes4) {
        // only pools made by createPool (it registers the config first)
        if (sender != address(this) || !cfgOf[key.toId()].registered) revert NotAllowed();
        return IHooks.beforeInitialize.selector;
    }

    function beforeSwap(address, PoolKey calldata key, SwapParams calldata, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, BeforeSwapDelta, uint24)
    {
        PoolId id = key.toId();
        Anchor storage a = _anchor[id];
        if (a.blockNumber != block.number) {
            (uint160 spot,,,) = poolManager.getSlot0(id);
            (a.blockNumber, a.openSqrtPriceX96) = (uint64(block.number), spot);
        }
        return (IHooks.beforeSwap.selector, BeforeSwapDeltaLibrary.ZERO_DELTA, currentLpFee(id) | OVERRIDE_FEE_FLAG);
    }

    function afterSwap(address, PoolKey calldata key, SwapParams calldata params, BalanceDelta delta, bytes calldata)
        external
        override
        onlyPoolManager
        returns (bytes4, int128)
    {
        PoolId id = key.toId();
        PoolCfg storage c = cfgOf[id];
        uint256 shares = uint256(c.platformBps) + c.ownerBps;
        if (shares == 0) return (IHooks.afterSwap.selector, 0);
        // exact-input -> the unspecified side is the output; exact-output -> the input
        bool exactIn = params.amountSpecified < 0;
        (Currency cur, int128 amt) = exactIn
            ? (params.zeroForOne ? key.currency1 : key.currency0, params.zeroForOne ? delta.amount1() : delta.amount0())
            : (params.zeroForOne ? key.currency0 : key.currency1, params.zeroForOne ? delta.amount0() : delta.amount1());
        uint256 gross = uint256(int256(amt > 0 ? amt : -amt));
        uint256 toPlatform = gross * c.platformBps / BPS;
        uint256 toOwner = gross * c.ownerBps / BPS;
        uint256 total = toPlatform + toOwner;
        if (total == 0) return (IHooks.afterSwap.selector, 0);
        poolManager.mint(address(this), cur.toId(), total);
        if (toPlatform != 0) owed[platformRecipient][cur] += toPlatform;
        if (toOwner != 0) owed[c.owner][cur] += toOwner;
        emit FeeTaken(id, cur, toPlatform, toOwner);
        return (IHooks.afterSwap.selector, int128(int256(total)));
    }

    // ═════════════════════════════════════ fee payout ═════════════════════════════════════

    function claim(Currency currency) external returns (uint256) {
        return _claim(msg.sender, currency);
    }

    /// Pays a recipient what it is owed (permissionless: the money only ever goes to the recipient).
    function claimFor(address recipient, Currency currency) external returns (uint256) {
        return _claim(recipient, currency);
    }

    function _claim(address to, Currency currency) internal returns (uint256 amount) {
        amount = owed[to][currency];
        if (amount == 0) revert Nothing();
        owed[to][currency] = 0;
        poolManager.unlock(abi.encode(to, currency, amount));
        emit Claimed(to, currency, amount);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (address to, Currency c, uint256 amount) = abi.decode(data, (address, Currency, uint256));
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
    function beforeDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
    function afterDonate(address, PoolKey calldata, uint256, uint256, bytes calldata) external pure override returns (bytes4) { revert HookNotEnabled(); }
}
