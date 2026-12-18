// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Minimal 0.8-compatible interfaces for the pieces of Uniswap v3-core we call.
/// (v3-core itself is pragma =0.7.6, so we cannot import its interfaces here.)

interface IUniswapV3Factory {
    function createPool(address tokenA, address tokenB, uint24 fee) external returns (address pool);
    function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool);
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
    function owner() external view returns (address);
}

interface IUniswapV3Pool {
    function initialize(uint160 sqrtPriceX96) external;

    function mint(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount,
        bytes calldata data
    ) external returns (uint256 amount0, uint256 amount1);

    function collect(
        address recipient,
        int24 tickLower,
        int24 tickUpper,
        uint128 amount0Requested,
        uint128 amount1Requested
    ) external returns (uint128 amount0, uint128 amount1);

    function burn(int24 tickLower, int24 tickUpper, uint128 amount)
        external
        returns (uint256 amount0, uint256 amount1);

    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);

    // `feeProtocol` is declared uint32, not Uniswap's uint8, ON PURPOSE. Uniswap v3 packs it as
    // uint8 and PancakeSwap v3 packs it as uint32 (two 16-bit halves) in the SAME slot0 word;
    // decoding a Pancake pool's value (e.g. 209718400) as uint8 reverts on the dirty high bits,
    // which bricked every slot0 read on Pancake. uint32 fits both - Uniswap's value is <= 255 -
    // and the offset of `unlocked` is unchanged since either type is one word. No code here reads
    // feeProtocol; it is decoded only to reach the fields around it.
    function slot0()
        external
        view
        returns (
            uint160 sqrtPriceX96,
            int24 tick,
            uint16 observationIndex,
            uint16 observationCardinality,
            uint16 observationCardinalityNext,
            uint32 feeProtocol,
            bool unlocked
        );

    function liquidity() external view returns (uint128);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function tickSpacing() external view returns (int24);

    function positions(bytes32 key)
        external
        view
        returns (
            uint128 liquidity,
            uint256 feeGrowthInside0LastX128,
            uint256 feeGrowthInside1LastX128,
            uint128 tokensOwed0,
            uint128 tokensOwed1
        );
}

/// The mint/swap callbacks a caller of pool.mint / pool.swap must implement.
interface IUniswapV3MintCallback {
    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata data) external;
}

interface IUniswapV3SwapCallback {
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata data) external;
}

interface ITickMathWrapper {
    function MIN_TICK() external view returns (int24);
    function MAX_TICK() external view returns (int24);
    function MIN_SQRT_RATIO() external view returns (uint160);
    function MAX_SQRT_RATIO() external view returns (uint160);
    function getSqrtRatioAtTick(int24 tick) external view returns (uint160);
    function getTickAtSqrtRatio(uint160 sqrtPriceX96) external view returns (int24);
}
