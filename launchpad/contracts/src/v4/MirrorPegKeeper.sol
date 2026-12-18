// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {RateLimit} from "../mirror/RateLimit.sol";

interface IMirrorOraclePrice {
    function priceOf(address token) external view returns (uint256 price, uint256 updatedAt, bool fresh);
}

interface IKeeperToken {
    function transfer(address to, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
    function decimals() external view returns (uint8);
}

/// @title MirrorPegKeeper
/// @notice Makes a Uni mirror's Uniswap v4 pool on Arc (Uni token / USDC, no hook) deep AND priced
///         like the real stock. It is the pool's market maker (owner-funded liquidity it holds) and
///         its arbitrageur: `rebalance` trades the pool back to the MirrorOracle price, using the
///         oracle price as the swap's price LIMIT. So it only ever buys below the oracle price and
///         sells above it (at worst the pool fee on the last slice), and it can never push the pool
///         past the oracle.
///
///         Anyone may call `rebalance` (a bot, a trader, the UniPad app after a big swap): the
///         keeper's own rules decide everything. Bounded so a bad oracle can't empty it:
///           - the oracle price must be fresh and unfrozen (MirrorOracle's own move bounds apply);
///           - it acts only past `triggerBps` (above the pool fee, so it never churns);
///           - each call trades at most `maxTradeUsdc`, and all calls together spend a USDC rate
///             limit (`flow`), loosened only after a 2-day public delay;
///           - the guardian can pause it at once.
///
///         Arc's Uni mirrors also redeem 1:1 for the real stock, so the pool, the desk and the
///         redemption path all hold the same price: three ways in and out, one value.
contract MirrorPegKeeper is IUnlockCallback {
    using StateLibrary for IPoolManager;
    using RateLimit for RateLimit.Bucket;

    IPoolManager public immutable poolManager;
    address public immutable usdc;
    IMirrorOraclePrice public immutable oracle;

    address public owner;
    address public pendingOwner;
    address public guardian;
    bool public paused;
    /// @notice Act only when the pool is this far off the oracle (bps of price).
    uint16 public triggerBps = 50;
    /// @notice Most USDC (6 dp) one rebalance trades.
    uint256 public maxTradeUsdc = 10_000e6;
    /// @notice All rebalances' USDC, together.
    RateLimit.Bucket public flow;

    struct Market {
        PoolKey key;
        bool tokenIs0;
        bool listed;
    }

    mapping(address => Market) internal _markets;
    address[] public tokens;

    event MarketSet(address indexed token, bytes32 poolId, uint24 fee, int24 tickSpacing);
    event Rebalanced(address indexed token, bool boughtToken, uint256 usdc, uint256 tokenAmount, uint160 sqrtBefore, uint160 sqrtAfter);
    event LiquidityChanged(address indexed token, int24 tickLower, int24 tickUpper, int256 liquidityDelta);
    event PausedSet(bool paused);
    event ParamsSet(uint16 triggerBps, uint256 maxTradeUsdc);
    event FlowLimitSet(uint128 capacity, uint96 ratePerSec, bool applied);
    event Withdrawn(address indexed token, address indexed to, uint256 amount);
    event OwnershipTransferred(address indexed from, address indexed to);

    error OnlyOwner();
    error OnlyGuardian();
    error NotPoolManager();
    error Paused();
    error NoMarket();
    error NoPrice();
    error BadPool();
    error InPeg();
    error TransferFailed();
    error BadParams();
    error OffPeg();

    constructor(address poolManager_, address usdc_, address oracle_, address owner_, address guardian_) {
        poolManager = IPoolManager(poolManager_);
        usdc = usdc_;
        oracle = IMirrorOraclePrice(oracle_);
        owner = owner_;
        guardian = guardian_;
        emit OwnershipTransferred(address(0), owner_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert OnlyOwner();
        _;
    }

    modifier onlyGuardian() {
        if (msg.sender != guardian && msg.sender != owner) revert OnlyGuardian();
        _;
    }

    // ------------------------------------------------------------------ reads

    function marketOf(address token) external view returns (PoolKey memory key, bool tokenIs0, bool listed) {
        Market memory m = _markets[token];
        return (m.key, m.tokenIs0, m.listed);
    }

    /// @notice The pool price the oracle implies (Uniswap sqrtPriceX96), and whether it's usable.
    function targetSqrtPrice(address token) public view returns (uint160 sqrtP, bool fresh) {
        Market storage m = _markets[token];
        if (!m.listed) revert NoMarket();
        (uint256 p,, bool f) = oracle.priceOf(token);
        if (p == 0) return (0, false);
        // raw USDC per raw token = p/1e8 * 1e6 / 10^dec = p / 10^(dec + 2)
        uint256 den = 10 ** (uint256(IKeeperToken(token).decimals()) + 2);
        // price = currency1 per currency0, in raw units, as Q192
        uint256 q192 = m.tokenIs0 ? FullMath.mulDiv(p, 1 << 192, den) : FullMath.mulDiv(den, 1 << 192, p);
        uint256 s = Math.sqrt(q192);
        if (s <= TickMath.MIN_SQRT_PRICE || s >= TickMath.MAX_SQRT_PRICE) return (0, false);
        return (uint160(s), f);
    }

    /// @notice Pool price vs oracle in bps of price (positive: the token trades ABOVE the oracle).
    function deviationBps(address token) public view returns (int256) {
        Market storage m = _markets[token];
        (uint160 target,) = targetSqrtPrice(token);
        if (target == 0) revert NoPrice();
        (uint160 cur,,,) = poolManager.getSlot0(m.key.toId());
        // (cur/target)^2 is the pool/oracle ratio of currency1-per-currency0, x 1e8
        uint256 r = FullMath.mulDiv(FullMath.mulDiv(cur, 1e8, target), cur, target);
        if (!m.tokenIs0) r = 1e16 / r; // the token is currency1: its price is the inverse
        return (int256(r) - 1e8) / 1e4;
    }

    // ------------------------------------------------------------------ the peg

    /// @notice Trade the pool back toward the oracle price, at most `maxTradeUsdc`. Permissionless.
    function rebalance(address token) external returns (uint256 usdcAmount, uint256 tokenAmount) {
        if (paused) revert Paused();
        Market storage m = _markets[token];
        if (!m.listed) revert NoMarket();
        (uint160 target, bool fresh) = targetSqrtPrice(token);
        if (!fresh || target == 0) revert NoPrice();
        (uint160 cur,,,) = poolManager.getSlot0(m.key.toId());
        if (cur == 0) revert BadPool();
        // sqrt moves half as far as price: compare against half the trigger
        uint256 d = cur > target ? cur - target : target - cur;
        if (d * 20_000 <= uint256(target) * triggerBps) revert InPeg();

        // pool price (currency1 per currency0) below target -> buy currency0 with currency1 (oneForZero)
        bool zeroForOne = cur > target;
        // Is the keeper buying the token? token0 bought when !zeroForOne; token1 bought when zeroForOne.
        bool buyToken = m.tokenIs0 ? !zeroForOne : zeroForOne;
        uint256 amountIn;
        if (buyToken) {
            amountIn = Math.min(maxTradeUsdc, IKeeperToken(usdc).balanceOf(address(this)));
        } else {
            uint256 bal = IKeeperToken(token).balanceOf(address(this));
            // cap the token leg at maxTradeUsdc worth, at the oracle price
            (uint256 p,,) = oracle.priceOf(token);
            uint256 capTokens = FullMath.mulDiv(maxTradeUsdc, 10 ** (uint256(IKeeperToken(token).decimals()) + 2), p);
            amountIn = Math.min(bal, capTokens);
        }
        if (amountIn == 0) revert BadParams();
        (uint256 paid, uint256 got) = abi.decode(poolManager.unlock(abi.encode(uint8(2), abi.encode(m.key, zeroForOne, amountIn, target))), (uint256, uint256));
        (usdcAmount, tokenAmount) = buyToken ? (paid, got) : (got, paid);
        flow.consume(usdcAmount);
        (uint160 after_,,,) = poolManager.getSlot0(m.key.toId());
        emit Rebalanced(token, buyToken, usdcAmount, tokenAmount, cur, after_);
    }

    // ------------------------------------------------------------------ liquidity (the keeper is the LP)

    /// @notice Add (or remove, with a negative delta) the keeper's liquidity in a mirror's pool. Fees
    ///         the position earns stay in it and come out with it. An ADD needs the pool on the oracle
    ///         price (within the trigger, fresh): liquidity placed into a pool someone pushed (or
    ///         opened) off the price would be sold to them at the wrong price. `rebalance` first.
    function modifyLiquidity(address token, int24 tickLower, int24 tickUpper, int256 liquidityDelta) external onlyOwner {
        Market storage m = _markets[token];
        if (!m.listed) revert NoMarket();
        if (liquidityDelta > 0) {
            (uint160 target, bool fresh) = targetSqrtPrice(token);
            if (!fresh || target == 0) revert NoPrice();
            (uint160 cur,,,) = poolManager.getSlot0(m.key.toId());
            uint256 d = cur > target ? cur - target : target - cur;
            if (cur == 0 || d * 20_000 > uint256(target) * triggerBps) revert OffPeg();
        }
        poolManager.unlock(abi.encode(uint8(1), abi.encode(m.key, tickLower, tickUpper, liquidityDelta)));
        emit LiquidityChanged(token, tickLower, tickUpper, liquidityDelta);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint8 op, bytes memory args) = abi.decode(data, (uint8, bytes));
        if (op == 1) {
            (PoolKey memory key, int24 lo, int24 hi, int256 liq) = abi.decode(args, (PoolKey, int24, int24, int256));
            // the caller delta already includes the fees the position accrued
            (BalanceDelta d,) = poolManager.modifyLiquidity(
                key, ModifyLiquidityParams({tickLower: lo, tickUpper: hi, liquidityDelta: liq, salt: 0}), ""
            );
            _clear(key.currency0, d.amount0());
            _clear(key.currency1, d.amount1());
            return "";
        }
        (PoolKey memory k, bool zeroForOne, uint256 amountIn, uint160 limit) = abi.decode(args, (PoolKey, bool, uint256, uint160));
        BalanceDelta sd = poolManager.swap(
            k, SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: limit}), ""
        );
        (int128 dIn, int128 dOut) = zeroForOne ? (sd.amount0(), sd.amount1()) : (sd.amount1(), sd.amount0());
        uint256 paid = uint256(int256(-dIn));
        uint256 out = uint256(int256(dOut));
        if (paid > 0) _settle(zeroForOne ? k.currency0 : k.currency1, paid);
        if (out > 0) poolManager.take(zeroForOne ? k.currency1 : k.currency0, address(this), out);
        return abi.encode(paid, out);
    }

    function _clear(Currency c, int128 delta) internal {
        if (delta < 0) _settle(c, uint256(int256(-delta)));
        else if (delta > 0) poolManager.take(c, address(this), uint256(int256(delta)));
    }

    function _settle(Currency c, uint256 amount) internal {
        poolManager.sync(c);
        _send(Currency.unwrap(c), address(poolManager), amount);
        poolManager.settle();
    }

    function _send(address t, address to, uint256 amount) internal {
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(IKeeperToken.transfer.selector, to, amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    // ------------------------------------------------------------------ admin

    /// @notice Register a mirror's pool: Uni token / USDC, no hook (a hook could tax or block the peg).
    function setMarket(address token, uint24 fee, int24 tickSpacing) external onlyOwner {
        if (token == address(0) || token == usdc) revert BadParams();
        bool tokenIs0 = token < usdc;
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(tokenIs0 ? token : usdc),
            currency1: Currency.wrap(tokenIs0 ? usdc : token),
            fee: fee,
            tickSpacing: tickSpacing,
            hooks: IHooks(address(0))
        });
        if (!_markets[token].listed) tokens.push(token);
        _markets[token] = Market(key, tokenIs0, true);
        emit MarketSet(token, PoolId.unwrap(key.toId()), fee, tickSpacing);
    }

    /// @notice Open a mirror's pool at the oracle price. Anyone can open a hook-free pool first, at
    ///         any price; then this is a no-op, `rebalance` moves the (empty) pool onto the oracle
    ///         for free, and only then does `modifyLiquidity` let liquidity in.
    function initializePool(address token) external onlyOwner returns (int24 tick) {
        (uint160 target, bool fresh) = targetSqrtPrice(token);
        if (!fresh || target == 0) revert NoPrice();
        PoolKey memory key = _markets[token].key;
        (uint160 cur, int24 t,,) = poolManager.getSlot0(key.toId());
        if (cur != 0) return t;
        return poolManager.initialize(key, target);
    }

    function setParams(uint16 triggerBps_, uint256 maxTradeUsdc_) external onlyOwner {
        if (triggerBps_ == 0 || triggerBps_ > 1000) revert BadParams();
        triggerBps = triggerBps_;
        maxTradeUsdc = maxTradeUsdc_;
        emit ParamsSet(triggerBps_, maxTradeUsdc_);
    }

    /// @notice USDC all rebalances may trade: `capacity` at once, refilling `ratePerSec`. Unset = none.
    function setFlowLimit(uint128 capacity, uint96 ratePerSec) external onlyOwner {
        bool applied = flow.configure(capacity, ratePerSec);
        emit FlowLimitSet(capacity, ratePerSec, applied);
    }

    function applyFlowLimit() external {
        (uint128 c, uint96 r) = flow.applyPending();
        emit FlowLimitSet(c, r, true);
    }

    function setPaused(bool p) external onlyGuardian {
        paused = p;
        emit PausedSet(p);
    }

    function setGuardian(address g) external onlyOwner {
        guardian = g;
    }

    function withdraw(address token, address to, uint256 amount) external onlyOwner {
        _send(token, to, amount);
        emit Withdrawn(token, to, amount);
    }

    function marketCount() external view returns (uint256) {
        return tokens.length;
    }

    function transferOwnership(address to) external onlyOwner {
        pendingOwner = to;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert OnlyOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }
}

