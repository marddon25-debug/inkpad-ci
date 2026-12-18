// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev The slice of a Uniswap-v2-style AMM this launch path touches, declared locally
/// rather than vendored. Uniswap v2 core is solc 0.5.16 and periphery is 0.6.6; this repo
/// pins `via_ir = true` on the default profile and those compilers have no production IR
/// pipeline, so their sources cannot join this compilation unit at all. An interface
/// imports nothing and compiles to nothing, which is the same escape hatch RewardsVault
/// uses for the v4 PoolManager.
///
/// EVERY address here is injected at runtime. PancakeSwap v2 (BSC), Uniswap v2 (Ethereum,
/// Base, Arbitrum, ...), SushiSwap and QuickSwap all ship this ABI at DIFFERENT addresses
/// and, critically, with DIFFERENT pair init-code hashes - which is exactly why nothing in
/// `src/v2` ever computes a pair address with the periphery's `pairFor` CREATE2 formula.
/// The factory is asked (`getPair` / `createPair`) and the answer is used.
interface IUniswapV2Factory {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
    function createPair(address tokenA, address tokenB) external returns (address pair);
    function feeTo() external view returns (address);
}

interface IUniswapV2Pair {
    function MINIMUM_LIQUIDITY() external pure returns (uint256);
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast);
    function totalSupply() external view returns (uint256);
    function balanceOf(address owner) external view returns (uint256);
    function transfer(address to, uint256 value) external returns (bool);
    function mint(address to) external returns (uint256 liquidity);
    function burn(address to) external returns (uint256 amount0, uint256 amount1);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
    function skim(address to) external;
    function sync() external;
}

/// @dev Only the entry points that a FEE-ON-TRANSFER token can legally be traded through.
/// The plain `swapExactTokensForTokens` is declared too, deliberately: `V2Launch.t.sol`
/// asserts that it REVERTS on a taxed sell, because that revert is the load-bearing proof
/// that the tax reached the pair's K check rather than being quietly absorbed.
interface IUniswapV2Router02 {
    function factory() external view returns (address);

    function swapExactTokensForTokensSupportingFeeOnTransferTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external;

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);

    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external
        view
        returns (uint256[] memory amounts);
}
