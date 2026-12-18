// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {LiquidityAmounts} from "v4-periphery/src/libraries/LiquidityAmounts.sol";
import {PadFeeHook} from "./PadFeeHook.sol";

interface IVenueHookFees {
    function feesOf(address token)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256);
}

interface IVenuePad {
    function admin() external view returns (address);
    function base() external view returns (address);
    function snapper() external view returns (address);
    function feeRecipient() external view returns (address);
}

interface IVenueEncoder {
    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) external pure returns (uint160);
}

interface IVenueToken {
    function transfer(address to, uint256 v) external returns (bool);
    function transferFrom(address from, address to, uint256 v) external returns (bool);
    function balanceOf(address a) external view returns (uint256);
    function launchTaxBps() external view returns (uint16);
    function baseTaxBps() external view returns (uint16);
    function allowlistUntil() external view returns (uint64);
}

/// @title PadV4Venue - pad v3.2's Uniswap v4 venue: where curves GRADUATE and where DIRECT launches
/// open, on chains with Uniswap v4. Every pool it opens carries `PadFeeHook`, so the launch's platform
/// fee (and creator tax) is charged by the pool itself on every route.
///
/// Wired into the Launchpad TWICE, through interfaces the pad already speaks, so the pad needed no new
/// venue code: as its GRADUATOR (`claimPair` / `graduate` - the CurveGraduator interface) and as its
/// ROUTER (`buy` / `quoteFor` - the LaunchRouter interface, used by the pad's atomic opening buy and by
/// the LaunchBundler), plus `openDirect`, which the v3.2 pad calls instead of opening a v3 pool.
///
/// LIQUIDITY IS LOCKED FOR 90 DAYS, THEN RELEASED TO THE PLATFORM (owner decision 2026-10-17). Every
/// position is owned by THIS contract. The only code path that removes liquidity is `unlockLiquidity`,
/// which needs the lock to have expired (`unlockTimeOf`, 90 days after the pool opened), can only be
/// called by the platform (the pad's fee recipient) or the pad admin, removes the WHOLE position once,
/// and pays it to the fee recipient (a leg the recipient cannot receive is escrowed here, `redeemUnlocked`).
/// No owner, no upgrade: after the one-shot `setHook` / `setFeeRouter` (the fee router only before the first
/// pool), nothing about it can be changed by anyone.
///
/// THE TOKEN IS A PLAIN ERC-20 HERE. The pad marks the launch's venue as the HOOK's address (it is
/// returned as the "pair"), an address that never sends or receives the token, so the token's own
/// transfer levy never fires on this venue; the hook is the only thing that charges.
contract PadV4Venue is IUnlockCallback {
    int24 public constant TICK_SPACING = 60;
    uint24 public constant LP_FEE = 0; // the hook's fee is the whole fee; no LP fee on top
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;

    address public immutable pad;
    IPoolManager public immutable poolManager;
    address public immutable quote; // the pad's base: what curves graduate against
    address public immutable deployer;
    IVenueEncoder internal immutable encoder;
    PadFeeHook public hook;

    mapping(address => PoolKey) internal _keys;
    mapping(address => address) public quoteOf; // token => its pool's quote asset (0 = not ours)

    /// The venue's locked position per launch (one pool per token, salt 0).
    struct Position {
        int24 tickLower;
        int24 tickUpper;
        uint128 liquidity;
        uint64 unlockTime; // 90 days after the pool opened
        bool released;
    }
    mapping(address => Position) public positionOf;
    uint64 public constant LOCK_DURATION = 90 days;
    /// The PadFeeRouter allowed to sell on a holder's behalf (`sellFor`), one-shot.
    address public feeRouter;

    uint256 private _locked;
    /// True once any pool is registered: the fee router can only be wired before the first launch.
    bool public opened;
    /// Unlocked liquidity a recipient could not receive in kind (a USDC-blocklisted fee recipient): held here as
    /// PoolManager ERC-6909 claims, recipient => currency => amount, redeemable to that recipient only.
    mapping(address => mapping(address => uint256)) public escrowedOf;

    event Opened(address indexed token, bytes32 indexed poolId, uint160 sqrtPriceX96, uint128 liquidity);
    event Graduated(address indexed token, bytes32 indexed poolId, uint256 quoteUsed, uint256 tokenUsed, uint128 liquidity);
    event Swapped(address indexed token, address indexed to, bool isBuy, uint256 amountIn, uint256 amountOut);
    event LiquidityLocked(address indexed token, uint128 liquidity, uint64 unlockTime);
    event LiquidityUnlocked(address indexed token, address indexed to, uint256 amount0, uint256 amount1);
    event FeeRouterSet(address feeRouter);
    event UnlockEscrowed(address indexed currency, address indexed to, uint256 amount);
    event UnlockRedeemed(address indexed currency, address indexed to, uint256 amount);

    error NotPad();
    error NotSelf();
    error NotPoolManager();
    error HookSet();
    error BadHook();
    error Expired();
    error Slippage();
    error Locked();
    error NotOurs();
    error NoAntiSnipeOnV4();
    error NoAllowlistOnV4();
    error TransferFailed();
    error StillLocked();
    error NotPlatform();
    error NotFeeRouter();

    constructor(address pad_, IPoolManager pm_) {
        pad = pad_;
        poolManager = pm_;
        quote = IVenuePad(pad_).base();
        encoder = IVenueEncoder(IVenuePad(pad_).snapper());
        deployer = msg.sender;
    }

    /// @notice One-shot: bind the hook (mined to carry PadFeeHook.REQUIRED_FLAGS, built for this venue).
    function setHook(PadFeeHook h) external {
        if (msg.sender != deployer || address(hook) != address(0)) revert HookSet();
        if (h.venue() != address(this) || address(h.poolManager()) != address(poolManager) || !h.flagsOk()) revert BadHook();
        if (h.platform() != IVenuePad(pad).feeRecipient()) revert BadHook();
        hook = h;
    }

    /// @notice One-shot: the PadFeeRouter that may sell for a holder (`sellFor`) without taking custody.
    function setFeeRouter(address r) external {
        // Before the first pool only: once launches exist (and holders approve this venue), no key can wire a
        // new seller-on-behalf (internal review F2).
        if (msg.sender != deployer || feeRouter != address(0) || r == address(0) || opened) revert HookSet();
        feeRouter = r;
        emit FeeRouterSet(r);
    }

    /// @notice One launch's trading fees, read from the hook (cumulative taken + still unredeemed). The pool's own
    /// LP fee tier is 0, so the venue's position accrues NO LP fees: every trading fee is the hook's.
    function feesOf(address token)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256)
    {
        return IVenueHookFees(address(hook)).feesOf(token);
    }

    /// @notice When `token`'s locked liquidity becomes releasable to the platform (0 = no position).
    function unlockTimeOf(address token) external view returns (uint64) {
        return positionOf[token].unlockTime;
    }

    /// @notice After the 90-day lock: remove the WHOLE position and pay both legs to the platform (the
    /// pad's fee recipient). Platform or pad admin only; once.
    function unlockLiquidity(address token) external lock returns (uint256 a0, uint256 a1) {
        Position storage p = positionOf[token];
        if (p.liquidity == 0 || p.released) revert NotOurs();
        if (block.timestamp < p.unlockTime) revert StillLocked();
        address to = IVenuePad(pad).feeRecipient();
        if (msg.sender != to && msg.sender != IVenuePad(pad).admin()) revert NotPlatform();
        p.released = true;
        bytes memory r = poolManager.unlock(abi.encode(uint8(3), abi.encode(_keys[token], p.tickLower, p.tickUpper, p.liquidity, to)));
        (a0, a1) = abi.decode(r, (uint256, uint256));
        emit LiquidityUnlocked(token, to, a0, a1);
    }

    modifier onlyPad() {
        if (msg.sender != pad) revert NotPad();
        _;
    }

    modifier lock() {
        if (_locked != 0) revert Locked();
        _locked = 1;
        _;
        _locked = 0;
    }

    // ═════════════════════════════ views ═════════════════════════════

    function keyOf(address token) public view returns (PoolKey memory) {
        if (quoteOf[token] == address(0)) revert NotOurs();
        return _keys[token];
    }

    /// LaunchRouter interface: the asset a buy of `token` is paid in.
    function quoteFor(address token) external view returns (address) {
        return quoteOf[token];
    }

    /// CurveGraduator interface: v4 is initialized at the exact price, so every ratio agrees.
    function agreesWithRatio(uint256, uint256) external pure returns (bool) {
        return true;
    }

    // ═════════════════════════ graduation (the pad's graduator) ═════════════════════════

    /// Register the launch's pool at launch time and name the venue marker (the hook). Nobody can
    /// open this pool before graduation: the hook lets only this contract initialize it.
    function claimPair(address token) external onlyPad returns (address) {
        _register(token, quote);
        return address(hook);
    }

    /// Both legs are already here (the pad pushed them). Open the pool at the curve's graduation price
    /// and lock all of it full-range for 90 days (then the platform's). On ANY failure both legs go back to the pad untouched
    /// and the pad defers graduation, exactly like CurveGraduator.
    function graduate(address token, address, uint160 gradSqrt, address, uint64)
        external
        onlyPad
        returns (bool ok, uint256 quoteUsed, uint256 tokenUsed)
    {
        try this.migrate(token, gradSqrt) returns (uint256 q, uint256 t) {
            return (true, q, t);
        } catch {
            uint256 bt = IVenueToken(token).balanceOf(address(this));
            if (bt > 0) _send(token, pad, bt);
            uint256 bq = IVenueToken(quote).balanceOf(address(this));
            if (bq > 0) _send(quote, pad, bq);
        }
    }

    function migrate(address token, uint160 gradSqrt) external returns (uint256 quoteUsed, uint256 tokenUsed) {
        if (msg.sender != address(this)) revert NotSelf();
        PoolKey memory key = keyOf(token);
        poolManager.initialize(key, gradSqrt);
        uint256 bt = IVenueToken(token).balanceOf(address(this));
        uint256 bq = IVenueToken(quote).balanceOf(address(this));
        bool t0 = Currency.unwrap(key.currency0) == token;
        int24 lo = TickMath.minUsableTick(TICK_SPACING);
        int24 hi = TickMath.maxUsableTick(TICK_SPACING);
        uint128 liq = LiquidityAmounts.getLiquidityForAmounts(
            gradSqrt, TickMath.getSqrtPriceAtTick(lo), TickMath.getSqrtPriceAtTick(hi), t0 ? bt : bq, t0 ? bq : bt
        );
        (uint256 a0, uint256 a1) = _addLiquidity(key, lo, hi, liq);
        _recordLock(token, lo, hi, liq);
        (tokenUsed, quoteUsed) = t0 ? (a0, a1) : (a1, a0);
        // dust the exact price could not fit: tokens burned, quote to the platform (as CurveGraduator)
        uint256 lt = IVenueToken(token).balanceOf(address(this));
        if (lt > 0) _send(token, DEAD, lt);
        uint256 lq = IVenueToken(quote).balanceOf(address(this));
        if (lq > 0) _send(quote, IVenuePad(pad).feeRecipient(), lq);
        emit Graduated(token, _id(key), quoteUsed, tokenUsed, liq);
    }

    // ═════════════════════════ direct launch (the pad's V3LP mode, on v4) ═════════════════════════

    /// The pad pushed the whole supply here; open `token`/`quoteAsset` at a fully diluted value of
    /// `quoteAmt` (raw quote units for TOTAL_SUPPLY) and lock it all single-sided for 90 days. The opening
    /// price lands on the tick-spacing grid at or just under the requested cap (<= one 0.6% step).
    /// Refuses the token-side mechanics a static hook cannot honour (anti-snipe decay, allowlist).
    function openDirect(address token, address quoteAsset, uint256 quoteAmt) external onlyPad returns (address) {
        // TOLERANT guard: a token that DECLARES these levers (LaunchToken) must have them off; a scanner-plain token
        // that DOESN'T declare them at all (UniPadToken has no launchTaxBps / baseTaxBps / allowlistUntil, so wallet
        // scanners can't flag a whitelist/tax) makes the staticcall revert - caught here as "no such lever, nothing to
        // refuse". A revert INSIDE the try body (the lever is armed) propagates and still refuses the open.
        try IVenueToken(token).launchTaxBps() returns (uint16 lt) {
            if (lt > IVenueToken(token).baseTaxBps()) revert NoAntiSnipeOnV4();
        } catch {}
        try IVenueToken(token).allowlistUntil() returns (uint64 au) {
            if (au != 0) revert NoAllowlistOnV4();
        } catch {}
        _register(token, quoteAsset);
        PoolKey memory key = _keys[token];
        bool t0 = Currency.unwrap(key.currency0) == token;
        uint160 target = t0 ? encoder.encodeSqrtPrice(quoteAmt, TOTAL_SUPPLY) : encoder.encodeSqrtPrice(TOTAL_SUPPLY, quoteAmt);
        int24 tick = TickMath.getTickAtSqrtPrice(target);
        int24 lo;
        int24 hi;
        if (t0) {
            // token is currency0: price = quote per token; token-only liquidity sits ABOVE the price
            lo = _alignDown(tick);
            hi = TickMath.maxUsableTick(TICK_SPACING);
        } else {
            // token is currency1: price = tokens per quote; token-only liquidity sits BELOW the price
            lo = TickMath.minUsableTick(TICK_SPACING);
            hi = _alignUp(tick);
        }
        uint160 sp = TickMath.getSqrtPriceAtTick(t0 ? lo : hi);
        poolManager.initialize(key, sp);
        uint256 bt = IVenueToken(token).balanceOf(address(this));
        uint128 liq = t0
            ? LiquidityAmounts.getLiquidityForAmount0(sp, TickMath.getSqrtPriceAtTick(hi), bt)
            : LiquidityAmounts.getLiquidityForAmount1(TickMath.getSqrtPriceAtTick(lo), sp, bt);
        _addLiquidity(key, lo, hi, liq);
        _recordLock(token, lo, hi, liq);
        uint256 left = IVenueToken(token).balanceOf(address(this));
        if (left > 0) _send(token, DEAD, left); // rounding dust, burned
        emit Opened(token, _id(key), sp, liq);
        return address(hook);
    }

    // ═════════════════════════ trading (the pad's / bundler's router, and our app's) ═════════════════════════

    /// Exact-input buy: pull `amountIn` of the pool's quote from the caller, send the bought tokens
    /// (net of the hook's fee) to `to`. Any input the pool could not absorb is refunded.
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        lock
        returns (uint256 out)
    {
        address q = quoteOf[token];
        if (q == address(0)) revert NotOurs();
        out = _swapExactIn(token, q, token, msg.sender, amountIn, minOut, to, deadline);
    }

    /// Exact-input sell: pull `amountIn` tokens from the caller, send the quote (net of the fee) to `to`.
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        lock
        returns (uint256 out)
    {
        address q = quoteOf[token];
        if (q == address(0)) revert NotOurs();
        out = _swapExactIn(token, token, q, msg.sender, amountIn, minOut, to, deadline);
    }

    /// The PadFeeRouter's sell: pulls `amountIn` from `payer` (who approved THIS venue) so the fee router never
    /// takes custody of the token. Only the one-shot `feeRouter`, which passes its own caller as `payer`.
    function sellFor(address token, address payer, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        lock
        returns (uint256 out)
    {
        if (msg.sender != feeRouter) revert NotFeeRouter();
        address q = quoteOf[token];
        if (q == address(0)) revert NotOurs();
        out = _swapExactIn(token, token, q, payer, amountIn, minOut, to, deadline);
    }

    function _swapExactIn(
        address token,
        address tin,
        address tout,
        address payer,
        uint256 amountIn,
        uint256 minOut,
        address to,
        uint256 deadline
    ) internal returns (uint256 out) {
        if (block.timestamp > deadline) revert Expired();
        (bool ok, bytes memory rr) =
            tin.call(abi.encodeWithSelector(IVenueToken.transferFrom.selector, payer, address(this), amountIn));
        if (!ok || (rr.length != 0 && !abi.decode(rr, (bool)))) revert TransferFailed();
        PoolKey memory key = _keys[token];
        bool zeroForOne = Currency.unwrap(key.currency0) == tin;
        bytes memory r = poolManager.unlock(abi.encode(uint8(2), abi.encode(key, zeroForOne, amountIn, tin, tout, to)));
        uint256 paid;
        (paid, out) = abi.decode(r, (uint256, uint256));
        if (out < minOut) revert Slippage();
        if (paid < amountIn) _send(tin, payer, amountIn - paid);
        emit Swapped(token, to, tout == token, paid, out);
    }

    // ═════════════════════════ PoolManager plumbing ═════════════════════════

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        if (msg.sender != address(poolManager)) revert NotPoolManager();
        (uint8 op, bytes memory args) = abi.decode(data, (uint8, bytes));
        if (op == 1) {
            (PoolKey memory key, int24 lo, int24 hi, uint128 liq) = abi.decode(args, (PoolKey, int24, int24, uint128));
            (BalanceDelta d,) = poolManager.modifyLiquidity(
                key, ModifyLiquidityParams({tickLower: lo, tickUpper: hi, liquidityDelta: int256(uint256(liq)), salt: 0}), ""
            );
            uint256 a0 = d.amount0() < 0 ? uint256(int256(-d.amount0())) : 0;
            uint256 a1 = d.amount1() < 0 ? uint256(int256(-d.amount1())) : 0;
            if (a0 > 0) _settle(key.currency0, a0);
            if (a1 > 0) _settle(key.currency1, a1);
            return abi.encode(a0, a1);
        }
        if (op == 3) {
            (PoolKey memory key3, int24 lo3, int24 hi3, uint128 liq3, address to3) =
                abi.decode(args, (PoolKey, int24, int24, uint128, address));
            (BalanceDelta d3,) = poolManager.modifyLiquidity(
                key3, ModifyLiquidityParams({tickLower: lo3, tickUpper: hi3, liquidityDelta: -int256(uint256(liq3)), salt: 0}), ""
            );
            uint256 b0 = d3.amount0() > 0 ? uint256(int256(d3.amount0())) : 0;
            uint256 b1 = d3.amount1() > 0 ? uint256(int256(d3.amount1())) : 0;
            if (b0 > 0) _takeOrEscrow(key3.currency0, to3, b0);
            if (b1 > 0) _takeOrEscrow(key3.currency1, to3, b1);
            return abi.encode(b0, b1);
        }
        if (op == 4) {
            (address c4, address to4, uint256 amt4) = abi.decode(args, (address, address, uint256));
            poolManager.burn(address(this), uint256(uint160(c4)), amt4);
            poolManager.take(Currency.wrap(c4), to4, amt4);
            return "";
        }
        (PoolKey memory k, bool zeroForOne, uint256 amountIn, address tin, address tout, address to) =
            abi.decode(args, (PoolKey, bool, uint256, address, address, address));
        BalanceDelta sd = poolManager.swap(
            k,
            SwapParams({
                zeroForOne: zeroForOne,
                amountSpecified: -int256(amountIn),
                sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
            }),
            ""
        );
        (int128 dIn, int128 dOut) = zeroForOne ? (sd.amount0(), sd.amount1()) : (sd.amount1(), sd.amount0());
        uint256 paid = uint256(int256(-dIn));
        uint256 out = uint256(int256(dOut));
        _settle(Currency.wrap(tin), paid);
        if (out > 0) poolManager.take(Currency.wrap(tout), to, out);
        return abi.encode(paid, out);
    }

    function _recordLock(address token, int24 lo, int24 hi, uint128 liq) internal {
        uint64 u = uint64(block.timestamp) + LOCK_DURATION;
        positionOf[token] = Position(lo, hi, liq, u, false);
        emit LiquidityLocked(token, liq, u);
    }

    /// Pay an unlocked leg in kind; if the recipient cannot receive it (blocklist), keep it as an ERC-6909 claim
    /// redeemable to that same recipient later - never a reverted unlock (internal review F3).
    function _takeOrEscrow(Currency c, address to, uint256 amount) internal {
        try poolManager.take(c, to, amount) {
            return;
        } catch {}
        poolManager.mint(address(this), uint256(uint160(Currency.unwrap(c))), amount);
        escrowedOf[to][Currency.unwrap(c)] += amount;
        emit UnlockEscrowed(Currency.unwrap(c), to, amount);
    }

    /// @notice Pay `to` the unlocked liquidity escrowed for it in `currency` (anyone may call; pays `to` only).
    function redeemUnlocked(address currency, address to) external lock returns (uint256 amount) {
        amount = escrowedOf[to][currency];
        if (amount == 0) revert NotOurs();
        escrowedOf[to][currency] = 0;
        poolManager.unlock(abi.encode(uint8(4), abi.encode(currency, to, amount)));
        emit UnlockRedeemed(currency, to, amount);
    }

    function _register(address token, address q) internal {
        opened = true;
        (address c0, address c1) = token < q ? (token, q) : (q, token);
        PoolKey memory key = PoolKey({
            currency0: Currency.wrap(c0),
            currency1: Currency.wrap(c1),
            fee: LP_FEE,
            tickSpacing: TICK_SPACING,
            hooks: IHooks(address(hook))
        });
        _keys[token] = key;
        quoteOf[token] = q;
        hook.register(key, token);
    }

    function _addLiquidity(PoolKey memory key, int24 lo, int24 hi, uint128 liq) internal returns (uint256 a0, uint256 a1) {
        bytes memory r = poolManager.unlock(abi.encode(uint8(1), abi.encode(key, lo, hi, liq)));
        (a0, a1) = abi.decode(r, (uint256, uint256));
    }

    function _settle(Currency c, uint256 amount) internal {
        poolManager.sync(c);
        _send(Currency.unwrap(c), address(poolManager), amount);
        poolManager.settle();
    }

    function _send(address t, address to, uint256 amount) internal {
        (bool ok, bytes memory r) = t.call(abi.encodeWithSelector(IVenueToken.transfer.selector, to, amount));
        if (!ok || (r.length != 0 && !abi.decode(r, (bool)))) revert TransferFailed();
    }

    function _id(PoolKey memory key) internal pure returns (bytes32) {
        return keccak256(abi.encode(key));
    }

    function _alignDown(int24 t) internal pure returns (int24) {
        int24 r = t % TICK_SPACING;
        return r < 0 ? t - r - TICK_SPACING : t - r;
    }

    function _alignUp(int24 t) internal pure returns (int24) {
        int24 d = _alignDown(t);
        return d == t ? t : d + TICK_SPACING;
    }
}
