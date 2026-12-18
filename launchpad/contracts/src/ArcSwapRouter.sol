// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";
import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./interfaces/IUniswapV3.sol";

/// @title ArcSwapRouter - a general Uniswap-v3 swap router for Arc with a platform fee.
///
/// `LaunchRouter` trades only tokens this platform launched: it authenticates a pool by asking
/// the pad `poolOf(token)`. A DEX has no such anchor - any Arc token, any enabled fee tier - so
/// the pool is authenticated against the FACTORY instead. That difference is the whole reason
/// this is a separate contract rather than a flag on LaunchRouter.
///
/// The fee is taken off the INPUT, before the swap. Owner-settable (`setFeeBps`, event `FeeBpsSet`), deployed at
/// 50 bps, hard-capped at MAX_FEE_BPS in the constructor and in the setter; a recipient that cannot receive
/// is escrowed (`claimEscrow`), never a reverted swap.
contract ArcSwapRouter is IUniswapV3SwapCallback, ReentrancyGuard, Ownable2Step {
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
    /// Hard ceiling. 0.5% is the shipped rate; anything near 1% stops being a fee.
    uint16 public constant MAX_FEE_BPS = 100;

    uint160 internal constant MIN_SQRT_RATIO = 4295128739;
    uint160 internal constant MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342;

    /// Carried through the pool's callback. `tokenIn`/`tokenOut`/`poolFee` are what the
    /// callback re-derives the pool from - they are the authentication, not a convenience.
    struct SwapCtx {
        address tokenIn;
        address tokenOut;
        uint24 poolFee;
    }

    event Swapped(
        address indexed user,
        address indexed tokenIn,
        address indexed tokenOut,
        uint256 amountIn,
        uint256 amountOut,
        uint256 platformFee,
        uint24 poolFee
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

    constructor(address factory_, address feeRecipient_, uint16 feeBps_) Ownable(msg.sender) {
        if (factory_ == address(0) || feeRecipient_ == address(0)) revert Zero();
        if (feeBps_ > MAX_FEE_BPS) revert BadFee();
        factory = IUniswapV3Factory(factory_);
        feeRecipient = feeRecipient_;
        feeBps = feeBps_;
    }

    /// @notice Swap `amountIn` of `tokenIn` for at least `minAmountOut` of `tokenOut` through
    ///         the `poolFee` tier, delivering to `to`.
    /// @dev `minAmountOut` of 0 is REFUSED, not merely discouraged. A zero floor is "fill me at
    ///      any price"; on a public mempool that is an invitation, and it is precisely how the
    ///      Arc canary lost 86% of its principal to a sandwich on 2026-09-16. The client already
    ///      derives a real floor - this makes the contract agree rather than trust.
    function swap(
        address tokenIn,
        address tokenOut,
        uint24 poolFee,
        uint256 amountIn,
        uint256 minAmountOut,
        address to,
        uint256 deadline
    ) external nonReentrant returns (uint256 amountOut) {
        if (block.timestamp > deadline) revert Expired();
        if (tokenIn == tokenOut) revert SameToken();
        if (tokenIn == address(0) || tokenOut == address(0) || to == address(0)) revert Zero();
        if (amountIn == 0) revert Zero();
        if (amountIn > uint256(type(int256).max)) revert Zero();
        if (minAmountOut == 0) revert NoFloor();

        address pool = factory.getPool(tokenIn, tokenOut, poolFee);
        if (pool == address(0)) revert NoPool();

        // Fee off the top of the INPUT. Taken before the swap so the pool prices exactly what
        // it will receive, and so the fee never depends on the trade's outcome.
        IERC20(tokenIn).safeTransferFrom(msg.sender, address(this), amountIn);
        uint256 platformFee = (amountIn * feeBps) / 10000;
        if (platformFee > 0) _payFee(tokenIn, platformFee);
        uint256 swapIn = amountIn - platformFee;

        // MEASURED, not reported. A token with a transfer tax - which this platform's own
        // tokens have - delivers less than the pool's delta says it sent, and checking the
        // pool's number would enforce a floor the recipient never actually received.
        uint256 before = IERC20(tokenOut).balanceOf(to);

        bool zeroForOne = IUniswapV3Pool(pool).token0() == tokenIn;
        (int256 a0, int256 a1) = IUniswapV3Pool(pool).swap(
            to,
            zeroForOne,
            int256(swapIn),
            zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
            abi.encode(SwapCtx({tokenIn: tokenIn, tokenOut: tokenOut, poolFee: poolFee}))
        );

        // A pool may fill only PART of an exact-input swap (it runs out of liquidity inside the
        // price limit). This router is stateless and has no sweep, so the unspent remainder
        // would sit here forever - the caller paid for it and nobody can retrieve it. Refuse
        // the trade instead. Inherited verbatim in spirit from LaunchRouter._exactInput.
        if (uint256(zeroForOne ? a0 : a1) != swapIn) revert PartialFill();

        amountOut = IERC20(tokenOut).balanceOf(to) - before;
        if (amountOut < minAmountOut) revert Slippage();

        emit Swapped(msg.sender, tokenIn, tokenOut, amountIn, amountOut, platformFee, poolFee);
    }

    /// @dev Open entry point: `data` is attacker-chosen on a forged call, so it may only say
    ///      WHICH pool to authenticate against. The pool is re-derived from the factory rather
    ///      than from a CREATE2 init-code-hash computation: forked Uniswap deployments change
    ///      that hash, and a wrong hash either rejects every real pool or - far worse - accepts
    ///      an address an attacker can deploy to. `getPool` is authoritative on any deployment.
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
