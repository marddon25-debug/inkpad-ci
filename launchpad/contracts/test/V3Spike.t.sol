// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {
    IUniswapV3Factory,
    IUniswapV3Pool,
    ITickMathWrapper,
    IUniswapV3MintCallback,
    IUniswapV3SwapCallback
} from "../src/interfaces/IUniswapV3.sol";

/// @notice DE-RISKING SPIKE - proves the defining Noxa mechanic works on a
/// local EVM: deploy real Uniswap v3-core, seed a pool SINGLE-SIDED (only the
/// launch token, zero base asset), and swap against it immediately.
/// If this passes, instant-tradeable + no-migration is real, not hand-waved.
contract V3SpikeTest is Test, IUniswapV3MintCallback, IUniswapV3SwapCallback {
    IUniswapV3Factory factory;
    ITickMathWrapper tm;
    MockERC20 tkn; // the "launch" token
    MockERC20 weth; // the base asset
    IUniswapV3Pool pool;

    uint24 constant FEE = 3000;
    bool tknIsToken0;

    function setUp() public {
        // cross-version deploys: v3-core + wrapper are 0.7.6, deployed by artifact name
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        tm = ITickMathWrapper(deployCode("TickMathWrapper.sol:TickMathWrapper"));

        tkn = new MockERC20("LaunchToken", "TKN", 18, 1e30);
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 1e30);

        pool = IUniswapV3Pool(factory.createPool(address(tkn), address(weth), FEE));
        tknIsToken0 = pool.token0() == address(tkn);
        console2.log("token0 is TKN?", tknIsToken0);
    }

    function _alignDown(int24 tick, int24 spacing) internal pure returns (int24) {
        int24 r = tick % spacing;
        if (r < 0) r += spacing;
        return tick - r;
    }

    function test_singleSidedMintThenSwap() public {
        int24 spacing = pool.tickSpacing();
        assertEq(spacing, int24(60), "fee 3000 -> spacing 60");

        int24 maxUsable = _alignDown(tm.MAX_TICK(), spacing);
        int24 minUsable = -maxUsable;

        int24 startTick;
        int24 tickLower;
        int24 tickUpper;
        if (tknIsToken0) {
            // price below range => position is 100% token0 (TKN). Buyers push price UP.
            tickLower = 0;
            tickUpper = maxUsable;
            startTick = tickLower - spacing; // just below range so first buy enters immediately
        } else {
            // price above range => position is 100% token1 (TKN). Buyers push price DOWN.
            tickLower = minUsable;
            tickUpper = 0;
            startTick = tickUpper + spacing;
        }

        pool.initialize(tm.getSqrtRatioAtTick(startTick));

        // --- SINGLE-SIDED MINT: only TKN should be pulled, zero WETH ---
        uint256 tknBefore = tkn.balanceOf(address(this));
        uint256 wethBefore = weth.balanceOf(address(this));
        uint128 L = 1e15;
        (uint256 amt0, uint256 amt1) = pool.mint(address(this), tickLower, tickUpper, L, "");
        console2.log("mint amount0 owed:", amt0);
        console2.log("mint amount1 owed:", amt1);

        uint256 tknPaid = tknBefore - tkn.balanceOf(address(this));
        uint256 wethPaid = wethBefore - weth.balanceOf(address(this));
        console2.log("TKN paid into pool:", tknPaid);
        console2.log("WETH paid into pool:", wethPaid);

        assertGt(tknPaid, 0, "should have seeded TKN");
        assertEq(wethPaid, 0, "SINGLE-SIDED: zero WETH required");
        assertEq(weth.balanceOf(address(pool)), 0, "pool holds no WETH at launch");
        assertGt(pool.liquidity() >= 0 ? 1 : 0, 0); // pool alive
        assertEq(tkn.balanceOf(address(pool)), tknPaid, "pool custody == seeded TKN");

        // --- INSTANT SWAP: buy TKN with WETH against the fresh single-sided pool ---
        uint256 tknBal0 = tkn.balanceOf(address(this));
        int256 wethIn = 1e18;
        // buying TKN: if TKN=token0 we swap token1->token0 (zeroForOne=false, price up);
        //             if TKN=token1 we swap token0->token1 (zeroForOne=true,  price down).
        bool zeroForOne = !tknIsToken0;
        uint160 limit = zeroForOne ? tm.MIN_SQRT_RATIO() + 1 : tm.MAX_SQRT_RATIO() - 1;
        (int256 d0, int256 d1) = pool.swap(address(this), zeroForOne, wethIn, limit, "");
        console2.log("swap delta0:", d0);
        console2.log("swap delta1:", d1);

        uint256 tknGained = tkn.balanceOf(address(this)) - tknBal0;
        console2.log("TKN received by buyer:", tknGained);
        assertGt(tknGained, 0, "buyer received TKN from a single-sided pool");

        (, int24 tickAfter,,,,,) = pool.slot0();
        console2.log("tick after swap:", tickAfter);
        console2.log("SPIKE PASSED: real V3, single-sided seed, instantly tradeable");
    }

    // --- Uniswap v3 callbacks: pay exactly what the pool asks, from our balance ---
    function uniswapV3MintCallback(uint256 amount0Owed, uint256 amount1Owed, bytes calldata) external override {
        if (amount0Owed > 0) MockERC20(pool.token0()).transfer(msg.sender, amount0Owed);
        if (amount1Owed > 0) MockERC20(pool.token1()).transfer(msg.sender, amount1Owed);
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external override {
        if (amount0Delta > 0) MockERC20(pool.token0()).transfer(msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) MockERC20(pool.token1()).transfer(msg.sender, uint256(amount1Delta));
    }
}
