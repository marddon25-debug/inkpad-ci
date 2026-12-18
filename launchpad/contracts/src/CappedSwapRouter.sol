// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./interfaces/IUniswapV3.sol";

/// @title CappedSwapRouter - a v3 router that refuses any trade moving the price more than 5%.
///
/// WHY A CAP AT ALL. A slippage FLOOR (`minAmountOut`) protects the caller from a worse fill
/// than they agreed to. It does not protect the POOL, and on a thin mirror market those are
/// different problems: a trader who sets 40% tolerance is free to walk the book, and on the
/// measured NVDAB/USDT pool the curve goes from 4.4% at $1.5M to 20% at $2M because the pool
/// simply runs out. The cliff is the hazard, and a floor does not see it.
///
/// WHY IT IS COMPUTED, NOT CONFIGURED. A static notional cap ("max $25k per trade") is wrong
/// the moment an LP withdraws, and wrong in the safe direction only by luck. This measures
/// the pool's own price before and after and rejects on the realised impact, so the cap
/// tracks liquidity automatically and cannot go stale.
contract CappedSwapRouter is IUniswapV3SwapCallback, ReentrancyGuard, Ownable2Step {
    using SafeERC20 for IERC20;

    IUniswapV3Factory public immutable factory;
    address public immutable feeRecipient;
    /// @notice The platform fee off the input, in bps. OWNER-SETTABLE since 2026-10-17 (owner decision: "keep
    /// swap fees 0.5% but it needs to be flexible"): deployed at 50, `setFeeBps` moves it, HARD CAP MAX_FEE_BPS.
    uint16 public feeBps;
    /// Platform fees whose transfer failed (a quote that blocklists the recipient): never a reverted swap.
    mapping(address => uint256) public escrowedFee; // asset => amount owed to feeRecipient
    event FeeBpsSet(uint16 oldBps, uint16 newBps);
    event FeeEscrowed(address indexed asset, uint256 amount);

    /// The ceiling this router exists to enforce. Immutable: a raisable cap is not a cap.
    uint16 public constant MAX_IMPACT_BPS = 500; // 5%
    uint16 public constant MAX_FEE_BPS = 100;

    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;
    uint256 internal constant Q96 = 0x1000000000000000000000000;

    struct SwapCtx { address tokenIn; address tokenOut; uint24 poolFee; }

    event Swapped(
        address indexed user, address indexed tokenIn, address indexed tokenOut,
        uint256 amountIn, uint256 amountOut, uint256 impactBps, uint24 poolFee
    );

    error Zero();
    error BadFee();
    error SameToken();
    error NoPool();
    error NoFloor();
    error Slippage();
    error Expired();
    error PartialFill();
    error BadCallback();
    /// The trade would move the pool more than MAX_IMPACT_BPS. Split it or wait for depth.
    error ImpactTooHigh(uint256 impactBps, uint256 maxBps);

    constructor(address factory_, address feeRecipient_, uint16 feeBps_) Ownable(msg.sender) {
        if (factory_ == address(0) || feeRecipient_ == address(0)) revert Zero();
        if (feeBps_ > MAX_FEE_BPS) revert BadFee();
        factory = IUniswapV3Factory(factory_);
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
    }

    /// @notice The largest `tokenIn` amount that still lands inside MAX_IMPACT_BPS, right now.
    /// @dev Read-only and binary-searched against the pool's own quoter-free math is not
    /// possible on chain, so this brackets by SIMULATION on the caller's side instead: the
    /// UI calls `swap` with a candidate size through eth_call and halves on ImpactTooHigh.
    /// Exposed as a view so a front end can show the cap without guessing our formula.
    function spotPrice(address tokenIn, address tokenOut, uint24 poolFee)
        public
        view
        returns (uint256 priceX96, address pool)
    {
        pool = factory.getPool(tokenIn, tokenOut, poolFee);
        if (pool == address(0)) revert NoPool();
        (uint160 sqrtP,,,,,,) = IUniswapV3Pool(pool).slot0();
        // (sqrtP/2^96)^2 in Q96. Split the square so a 160-bit sqrt cannot overflow 256.
        uint256 p = Math.mulDiv(uint256(sqrtP), uint256(sqrtP), Q96);
        priceX96 = IUniswapV3Pool(pool).token0() == tokenIn ? p : Math.mulDiv(Q96, Q96, p);
    }

    function swap(
        address tokenIn,
        address tokenOut,
        uint24 poolFee,
        uint256 amountIn,
        uint256 minAmountOut,
        address to,
        uint256 deadline
    ) external nonReentrant returns (uint256 amountOut, uint256 impactBps) {
        if (block.timestamp > deadline) revert Expired();
        if (tokenIn == tokenOut) revert SameToken();
        if (tokenIn == address(0) || tokenOut == address(0) || to == address(0)) revert Zero();
        if (amountIn == 0 || amountIn > uint256(type(int256).max)) revert Zero();
        if (minAmountOut == 0) revert NoFloor();

        (uint256 priceX96, address pool) = spotPrice(tokenIn, tokenOut, poolFee);

        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 platformFee = (amountIn * feeBps) / 10000;
        if (platformFee > 0) _payFee(tokenIn, platformFee);
        uint256 swapIn = amountIn - platformFee;

        uint256 before = IERC20(tokenOut).balanceOf(to);
        bool zeroForOne = IUniswapV3Pool(pool).token0() == tokenIn;
        (int256 a0, int256 a1) = IUniswapV3Pool(pool).swap(
            to, zeroForOne, int256(swapIn),
            zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
            abi.encode(SwapCtx({tokenIn: tokenIn, tokenOut: tokenOut, poolFee: poolFee}))
        );
        if (uint256(zeroForOne ? a0 : a1) != swapIn) revert PartialFill();
        amountOut = IERC20(tokenOut).balanceOf(to) - before;
        if (amountOut < minAmountOut) revert Slippage();

        // WHAT THE POOL WOULD HAVE PAID AT THE PRE-TRADE PRICE, for the amount that actually
        // reached it. The platform fee is excluded on purpose: it is our charge, not the
        // pool moving, and folding it in would make a 0.5% fee look like 0.5% of impact.
        uint256 ideal = Math.mulDiv(swapIn, priceX96, Q96);
        // Measured against what LANDED, so a fee-on-transfer token's tax counts as impact the
        // trader actually felt. A cap that ignored it would pass a trade that cost them 12%.
        impactBps = ideal <= amountOut ? 0 : ((ideal - amountOut) * 10000) / ideal;
        if (impactBps > MAX_IMPACT_BPS) revert ImpactTooHigh(impactBps, MAX_IMPACT_BPS);

        emit Swapped(msg.sender, tokenIn, tokenOut, amountIn, amountOut, impactBps, poolFee);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external override {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    /// PANCAKESWAP v3 CALLS A DIFFERENT CALLBACK, AND THAT IS THE WHOLE POINT OF THIS.
    ///
    /// Uniswap v3 pools call `uniswapV3SwapCallback`; PancakeSwap v3 pools call
    /// `pancakeV3SwapCallback`. Same arguments, same semantics, different selector. A
    /// contract that implements only the Uniswap name deploys perfectly onto BSC and then
    /// reverts on every swap, because the pool calls a function that is not there. Nothing
    /// about the deployment looks wrong; it just never works.
    ///
    /// BSC's factory is PancakeSwap v3 (it answers `lmPoolDeployer()`, which Uniswap's does
    /// not). Arc, Robinhood and Monad are Uniswap v3. Implementing both names is what makes
    /// one set of contracts multichain instead of one-family-only.
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external {
        _swapCallback(amount0Delta, amount1Delta, data);
    }

    function _swapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) private {
        SwapCtx memory ctx = abi.decode(data, (SwapCtx));
        address pool = factory.getPool(ctx.tokenIn, ctx.tokenOut, ctx.poolFee);
        if (pool == address(0) || msg.sender != pool) revert BadCallback();
        uint256 owed = amount0Delta > 0 ? uint256(amount0Delta) : uint256(amount1Delta);
        IERC20(ctx.tokenIn).safeTransfer(msg.sender, owed);
    }

    /// @notice Owner: set the swap fee, at most MAX_FEE_BPS (1%).
    function setFeeBps(uint16 bps) external onlyOwner {
        if (bps > MAX_FEE_BPS) revert BadFee();
        emit FeeBpsSet(feeBps, bps);
        feeBps = bps;
    }

    /// @notice Uniform owner-page read: what is escrowed here for `recipient` in `asset` (only `feeRecipient` is
    /// ever owed anything here).
    function escrowedOf(address recipient, address asset) external view returns (uint256) {
        return recipient == feeRecipient ? escrowedFee[asset] : 0;
    }

    /// @notice Pay out escrowed platform fees in `asset` to `feeRecipient` (anyone may call).
    function claimEscrow(address asset) external nonReentrant {
        uint256 a = escrowedFee[asset];
        if (a == 0) revert Zero();
        escrowedFee[asset] = 0;
        IERC20(asset).safeTransfer(feeRecipient, a);
    }

    function _payFee(address asset, uint256 amount) private {
        (bool ok, bytes memory r) = asset.call(abi.encodeWithSelector(IERC20.transfer.selector, feeRecipient, amount));
        if (ok && (r.length == 0 || (r.length >= 32 && abi.decode(r, (bool))))) return;
        escrowedFee[asset] += amount;
        emit FeeEscrowed(asset, amount);
    }
}
