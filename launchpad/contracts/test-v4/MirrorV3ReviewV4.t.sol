// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {FullMath} from "v4-core/src/libraries/FullMath.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MirrorPegKeeper} from "../src/v4/MirrorPegKeeper.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {Tok, one} from "./MirrorPegKeeper.t.sol";

/// Regression (2026-10-27 v3 review, was a failing PoC): liquidity added while the pool sits off-peg
/// (pre-initialized by anyone at a bad price, or pushed there in a front-run) would be sold to an
/// attacker far from the oracle. Now an add needs the pool on the oracle; `rebalance` puts an empty,
/// squatted pool back on it for free first.
contract MirrorV3ReviewV4Test is Test {
    PoolManager pm;
    PoolSwapTest router;
    Tok usdc;
    Tok uni;
    MirrorOracle oracle;
    MirrorPegKeeper keeper;
    address owner = makeAddr("owner");
    address attacker = makeAddr("attacker");

    function setUp() public {
        vm.warp(1_800_000_000);
        pm = new PoolManager(address(this));
        router = new PoolSwapTest(IPoolManager(address(pm)));
        usdc = new Tok("USDC", 6);
        uni = new Tok("UniTSLA", 8);
        oracle = new MirrorOracle(owner, owner, owner);
        keeper = new MirrorPegKeeper(address(pm), address(usdc), address(oracle), owner, owner);
        vm.startPrank(owner);
        oracle.configure(one(address(uni)), 1 hours);
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(uni), 400e8, uint64(vm.getBlockTimestamp()));
        oracle.confirmPrice(t[0], ps[0], ts[0]);
        keeper.setMarket(address(uni), 3000, 60);
        keeper.setFlowLimit(1_000_000e6, 100e6);
        vm.stopPrank();
        usdc.mint(address(keeper), 5_000_000e6);
        uni.mint(address(keeper), 10_000e8);
        uni.mint(attacker, 10_000e8);
        vm.startPrank(attacker);
        usdc.approve(address(router), type(uint256).max);
        uni.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    /// sqrtPriceX96 for a USD price (1e8) of the token, in this pool's orientation
    function _sqrtFor(uint256 p, bool tokenIs0) internal pure returns (uint160) {
        uint256 den = 10 ** 10; // 8 dp + 2
        uint256 q = tokenIs0 ? FullMath.mulDiv(p, 1 << 192, den) : FullMath.mulDiv(den, 1 << 192, p);
        return uint160(Math.sqrt(q));
    }

    function test_regression_keeper_adds_liquidity_into_an_off_peg_pool() public {
        (PoolKey memory k, bool tokenIs0,) = keeper.marketOf(address(uni));
        // 1. anyone opens the hookless pool first, at 10x the oracle ($4,000)
        vm.prank(attacker);
        pm.initialize(k, _sqrtFor(4000e8, tokenIs0));
        // the owner's initializePool is now a no-op on a squatted pool ...
        vm.prank(owner);
        keeper.initializePool(address(uni));
        // 2. ... and an add into the off-peg pool is refused
        (uint160 s,) = keeper.targetSqrtPrice(address(uni));
        int24 t = TickMath.getTickAtSqrtPrice(s);
        vm.prank(owner);
        vm.expectRevert(MirrorPegKeeper.OffPeg.selector);
        keeper.modifyLiquidity(address(uni), ((t - 7000) / 60) * 60, ((t + 7000) / 60) * 60, 1e12);
        // anyone re-pegs the empty pool (no liquidity: the price moves for nothing), then the add lands
        uint256 u0 = usdc.balanceOf(address(keeper));
        uint256 n0 = uni.balanceOf(address(keeper));
        keeper.rebalance(address(uni));
        assertEq(usdc.balanceOf(address(keeper)), u0, "re-pegging an empty pool costs nothing");
        assertEq(uni.balanceOf(address(keeper)), n0);
        vm.prank(owner);
        keeper.modifyLiquidity(address(uni), ((t - 7000) / 60) * 60, ((t + 7000) / 60) * 60, 1e12);
        // 3. the attacker sells UniTSLA into the now-pegged pool: it only gets pool prices at or below the oracle
        uint256 aU0 = usdc.balanceOf(attacker);
        uint256 aN0 = uni.balanceOf(attacker);
        bool zeroForOne = tokenIs0; // selling the token
        vm.prank(attacker);
        router.swap(
            k,
            SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(1_000e8), sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
        uint256 gotUsdc = usdc.balanceOf(attacker) - aU0;
        uint256 soldUni = aN0 - uni.balanceOf(attacker);
        // value at the $400 oracle
        uint256 fairUsdc = soldUni * 400e8 / 1e10;
        emit log_named_uint("attacker sold UniTSLA (1e8)", soldUni);
        emit log_named_uint("attacker got USDC", gotUsdc);
        emit log_named_uint("worth at oracle USDC", fairUsdc);
        // 4. pull the keeper's position: it lost value measured at the oracle
        vm.prank(owner);
        keeper.modifyLiquidity(address(uni), ((t - 7000) / 60) * 60, ((t + 7000) / 60) * 60, -1e12);
        int256 keeperPnl = (int256(usdc.balanceOf(address(keeper))) - int256(u0))
            + (int256(uni.balanceOf(address(keeper))) - int256(n0)) * 400e8 / 1e10;
        emit log_named_int("keeper PnL at oracle (USDC 6dp)", keeperPnl);
        assertLe(gotUsdc, fairUsdc * 10_030 / 10_000, "attacker sold to the keeper's liquidity far above the oracle");
    }

    /// Sanity (passes): the buy-below / sell-above claim holds in BOTH currency orderings and for 6/8/18 dp.
    function test_check_orientations_and_decimals() public {
        uint8[3] memory decs = [uint8(6), 8, 18];
        for (uint256 o; o < 2; o++) {
            for (uint256 j; j < 3; j++) _orient(o == 0, decs[j]);
        }
    }

    function _orient(bool wantTokenIs0, uint8 dec) internal {
        Tok u = new Tok("USDC", 6);
        Tok x = new Tok("X", dec);
        while ((address(x) < address(u)) != wantTokenIs0) x = new Tok("X", dec);
        MirrorOracle o = new MirrorOracle(owner, owner, owner);
        MirrorPegKeeper kp = new MirrorPegKeeper(address(pm), address(u), address(o), owner, owner);
        vm.startPrank(owner);
        o.configure(one(address(x)), 1 hours);
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(x), 400e8, uint64(vm.getBlockTimestamp()));
        o.confirmPrice(t[0], ps[0], ts[0]);
        kp.setMarket(address(x), 3000, 60);
        kp.setFlowLimit(type(uint128).max, 1e12);
        kp.initializePool(address(x));
        vm.stopPrank();
        u.mint(address(kp), 5_000_000e6);
        x.mint(address(kp), 10_000 * 10 ** dec);
        (uint160 s,) = kp.targetSqrtPrice(address(x));
        int24 tk = TickMath.getTickAtSqrtPrice(s);
        vm.prank(owner);
        kp.modifyLiquidity(address(x), ((tk - 7000) / 60) * 60, ((tk + 7000) / 60) * 60, int256(10 ** (uint256(dec) / 2 + 8)));
        // dump 50 X, then repeg: average buy no worse than oracle + fee
        x.mint(attacker, 50 * 10 ** dec);
        (PoolKey memory k,,) = kp.marketOf(address(x));
        vm.startPrank(attacker);
        x.approve(address(router), type(uint256).max);
        router.swap(k, SwapParams({zeroForOne: wantTokenIs0, amountSpecified: -int256(50 * 10 ** dec), sqrtPriceLimitX96: wantTokenIs0 ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1}), PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}), "");
        vm.stopPrank();
        assertLt(kp.deviationBps(address(x)), -50);
        uint256 paid;
        uint256 got;
        for (uint256 i; i < 40; i++) {
            int256 d = kp.deviationBps(address(x));
            if ((d < 0 ? -d : d) <= 1) break;
            (uint256 a, uint256 b) = kp.rebalance(address(x));
            paid += a;
            got += b;
        }
        assertGt(got, 0);
        // USDC per whole token, 6dp
        assertLe(paid * 10 ** dec / got, 400e6 * 10_030 / 10_000);
    }
}
