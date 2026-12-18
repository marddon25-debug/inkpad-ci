// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IUniswapV3Factory, IUniswapV3Pool, IUniswapV3SwapCallback} from "./interfaces/IUniswapV3.sol";

/**
 * @title MiniQuoterV2
 * @notice A Uniswap QuoterV2-compatible `quoteExactInputSingle` for chains that never got the
 *         official v3-periphery deployment.
 *
 * WHY THIS EXISTS. Robinhood Chain has a real Uniswap v3 factory and real pools - WETH/NVDA
 * alone exists on all four fee tiers - but no QuoterV2. The canonical periphery addresses hold
 * unrelated 2,109-byte contracts that do not answer `quoteExactInputSingle`. Without a quoter
 * the app cannot price a swap, cannot measure pairing-asset depth, and cannot enforce the 5%
 * impact cap, so the chain can launch tokens and then not trade them.
 *
 * HOW IT WORKS, and why it is `view` even though it calls a state-changing function. It asks
 * the pool to perform the swap for real, and the callback reverts before paying. The revert
 * carries the amounts, which this contract catches and decodes. Nothing settles, so the whole
 * thing is safe to run as an `eth_call`. This is Uniswap's own trick; the difference here is
 * that the interface is kept byte-compatible with QuoterV2 so `lib/client/arcSwap.ts` needs no
 * per-chain branch.
 *
 * NOT `view` IN THE ABI, DELIBERATELY. `pool.swap` is non-payable, so Solidity will not let
 * this be marked `view`. QuoterV2 has the same property and every caller reaches it through
 * `eth_call` anyway. The client's ABI declares it `view` so wagmi will batch it through
 * Multicall3, which is correct at the RPC level and is what the Arc path already does.
 */
contract MiniQuoterV2 is IUniswapV3SwapCallback {
    IUniswapV3Factory public immutable factory;

    /// Uniswap's own bounds, one tick inside the extremes so the swap is never limited by them.
    uint160 internal constant MIN_SQRT_RATIO_PLUS_ONE = 4295128740;
    uint160 internal constant MAX_SQRT_RATIO_MINUS_ONE =
        1461446703485210103287273052203988822378723970341;

    error NoPool();
    error SameToken();
    error Zero();
    error UnexpectedCallback();

    struct QuoteParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    constructor(address factory_) {
        if (factory_ == address(0)) revert Zero();
        factory = IUniswapV3Factory(factory_);
    }

    /**
     * @notice Same shape QuoterV2 returns, so callers cannot tell the difference.
     * @dev `initializedTicksCrossed` is returned as 0. It is not a number this contract can
     *      produce without walking the tick bitmap, and no caller in this repo reads it.
     *      Returning a plausible-looking guess would be worse than returning a documented zero.
     */
    function quoteExactInputSingle(QuoteParams memory params)
        public
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)
    {
        if (params.tokenIn == params.tokenOut) revert SameToken();
        if (params.amountIn == 0) revert Zero();
        address pool = factory.getPool(params.tokenIn, params.tokenOut, params.fee);
        if (pool == address(0)) revert NoPool();

        bool zeroForOne = params.tokenIn < params.tokenOut;
        uint160 limit = params.sqrtPriceLimitX96 == 0
            ? (zeroForOne ? MIN_SQRT_RATIO_PLUS_ONE : MAX_SQRT_RATIO_MINUS_ONE)
            : params.sqrtPriceLimitX96;

        uint256 gasBefore = gasleft();
        try IUniswapV3Pool(pool).swap(
            address(this), zeroForOne, int256(params.amountIn), limit, abi.encode(pool)
        ) {
            // A pool that settles instead of reverting is not one of ours. Never return a
            // number from it: the callback below always reverts, so reaching here means the
            // callback was not the one that ran.
            revert UnexpectedCallback();
        } catch (bytes memory reason) {
            gasEstimate = gasBefore - gasleft();
            (amountOut, sqrtPriceX96After) = _decode(reason);
        }
    }

    /// @dev Reverts with the swap's result. The pool calls this before any transfer, so the
    ///      revert unwinds the whole swap and nothing moves.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external view override {
        _quoteCallback(amount0Delta, amount1Delta, data);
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
    function pancakeV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external view {
        _quoteCallback(amount0Delta, amount1Delta, data);
    }

    function _quoteCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) private view {
        // Only the pool we asked may call this. Without the check anyone could hand this
        // contract fabricated deltas and have it report a price that no pool would give.
        address expected = abi.decode(data, (address));
        if (msg.sender != expected) revert UnexpectedCallback();

        // The NEGATIVE delta is what the pool pays out - and it is possible for NEITHER to be
        // negative, when the pool gives out nothing. The first version of this line read
        // `amount0Delta < 0 ? uint256(-amount0Delta) : uint256(-amount1Delta)`, which in that
        // case negates a POSITIVE int256 and casts it, underflowing to ~1.16e77. The
        // differential test against Uniswap's own QuoterV2 caught it returning 2**256 where
        // the real quoter returned 0 - a client would have read that as an infinitely good
        // price. Check both, and let zero be zero.
        uint256 out;
        if (amount0Delta < 0) {
            out = uint256(-amount0Delta);
        } else if (amount1Delta < 0) {
            out = uint256(-amount1Delta);
        }
        (uint160 sqrtAfter,,,,,,) = IUniswapV3Pool(msg.sender).slot0();
        bytes memory payload = abi.encode(out, sqrtAfter);
        assembly {
            revert(add(payload, 0x20), mload(payload))
        }
    }

    function _decode(bytes memory reason) private pure returns (uint256 out, uint160 sqrtAfter) {
        // 64 bytes = our own payload. Anything else is a genuine pool revert (no liquidity,
        // bad tier, locked) and must propagate rather than be reported as a quote of zero -
        // a silent zero is indistinguishable from "this trade returns nothing".
        if (reason.length != 64) {
            assembly {
                revert(add(reason, 0x20), mload(reason))
            }
        }
        (out, sqrtAfter) = abi.decode(reason, (uint256, uint160));
    }
}
