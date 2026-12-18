// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {SwapParams} from "v4-core/src/types/PoolOperation.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {MirrorPegKeeper} from "../src/v4/MirrorPegKeeper.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";
import {RateLimit} from "../src/mirror/RateLimit.sol";

function one(address a) pure returns (address[] memory r) {
    r = new address[](1);
    r[0] = a;
}

contract Tok is ERC20 {
    uint8 immutable d;

    constructor(string memory s, uint8 d_) ERC20(s, s) {
        d = d_;
    }

    function decimals() public view override returns (uint8) {
        return d;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

/// The Uni mirror pool on a REAL Uniswap v4 PoolManager: opened at the oracle price, knocked off it
/// by a trader both ways, and pulled back by the keeper at prices no worse than the oracle's.
contract MirrorPegKeeperTest is Test {
    PoolManager pm;
    PoolSwapTest router;
    Tok usdc;
    Tok uni; // a Uni mirror (8 dp, like UniTSLA)
    MirrorOracle oracle;
    MirrorPegKeeper keeper;
    address owner = makeAddr("owner");
    address trader = makeAddr("trader");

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
        oracle.deployFeed(address(uni), "UniTSLA / USD");
        vm.stopPrank();
        _price(400e8);
        vm.startPrank(owner);
        keeper.setMarket(address(uni), 3000, 60); // 0.30%
        keeper.setFlowLimit(1_000_000e6, 100e6);
        keeper.initializePool(address(uni));
        vm.stopPrank();
        usdc.mint(address(keeper), 5_000_000e6);
        uni.mint(address(keeper), 10_000e8);
        // the keeper's liquidity around the oracle price (roughly $200 - $800)
        (uint160 s,) = keeper.targetSqrtPrice(address(uni));
        int24 t = TickMath.getTickAtSqrtPrice(s);
        vm.prank(owner);
        keeper.modifyLiquidity(address(uni), ((t - 7000) / 60) * 60, ((t + 7000) / 60) * 60, 1e12);
        usdc.mint(trader, 1_000_000e6);
        uni.mint(trader, 1_000e8);
        vm.startPrank(trader);
        usdc.approve(address(router), type(uint256).max);
        uni.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _price(uint128 p) internal {
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(uni), p, uint64(vm.getBlockTimestamp()));
        (uint256 cur,,) = oracle.priceOf(address(uni));
        vm.prank(owner); // reporter and guardian here
        if (cur == 0) oracle.confirmPrice(t[0], p, ts[0]); // a feed's first price comes from the guardian
        else oracle.push(t, ps, ts);
    }

    function _key() internal view returns (PoolKey memory k) {
        (k,,) = keeper.marketOf(address(uni));
    }

    /// The trader sells (`sellUni`) or buys the mirror with `amountIn` of the input.
    function _trade(bool sellUni, uint256 amountIn) internal {
        (, bool uniIs0,) = keeper.marketOf(address(uni));
        bool zeroForOne = sellUni == uniIs0;
        PoolKey memory k = _key();
        vm.prank(trader);
        router.swap(
            k,
            SwapParams({zeroForOne: zeroForOne, amountSpecified: -int256(amountIn), sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// Rebalance (capped at $10k a call) until the pool is back on the oracle; totals both legs.
    function _repeg() internal returns (uint256 usdcTotal, uint256 tokenTotal) {
        for (uint256 i; i < 30; i++) {
            int256 d = keeper.deviationBps(address(uni));
            if ((d < 0 ? -d : d) <= 1) break;
            (uint256 u, uint256 t) = keeper.rebalance(address(uni));
            usdcTotal += u;
            tokenTotal += t;
        }
    }

    function test_pool_opens_at_the_oracle_price() public view {
        assertEq(keeper.deviationBps(address(uni)), 0);
    }

    function test_dump_is_bought_back_below_the_oracle() public {
        _trade(true, 50e8); // dump 50 UniTSLA
        int256 dev = keeper.deviationBps(address(uni));
        assertLt(dev, -100, "pool knocked below the oracle");
        (uint256 usdcPaid, uint256 got) = _repeg();
        assertGt(got, 0);
        // bought at an average no worse than the oracle's $400 (plus at most the 0.30% fee)
        assertLe(usdcPaid * 1e8 / got, 400e6 * 10_030 / 10_000);
        int256 after_ = keeper.deviationBps(address(uni));
        assertLe(after_ < 0 ? -after_ : after_, 1, "back on the oracle");
        vm.expectRevert(MirrorPegKeeper.InPeg.selector);
        keeper.rebalance(address(uni));
    }

    function test_pump_is_sold_into_above_the_oracle() public {
        _trade(false, 40_000e6); // buy $40k of UniTSLA
        assertGt(keeper.deviationBps(address(uni)), 100);
        (uint256 usdcGot, uint256 sold) = _repeg();
        assertGe(usdcGot * 1e8 / sold, 400e6 * 9_970 / 10_000, "sold no cheaper than the oracle less the fee");
        int256 after_ = keeper.deviationBps(address(uni));
        assertLe(after_ < 0 ? -after_ : after_, 1);
    }

    function test_the_oracle_moves_and_the_pool_follows() public {
        vm.warp(vm.getBlockTimestamp() + 60);
        _price(420e8); // +5%: the real stock rallied
        assertLt(keeper.deviationBps(address(uni)), -400);
        // $10k per call: it takes a few calls (anyone's) to walk the pool up
        for (uint256 i; i < 20 && keeper.deviationBps(address(uni)) < -1; i++) {
            keeper.rebalance(address(uni));
        }
        int256 after_ = keeper.deviationBps(address(uni));
        assertLe(after_ < 0 ? -after_ : after_, 1);
    }

    function test_bounded_stale_paused_and_rate_limited() public {
        _trade(true, 50e8);
        // stale oracle: no trade
        vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
        vm.expectRevert(MirrorPegKeeper.NoPrice.selector);
        keeper.rebalance(address(uni));
        _price(400e8);
        // paused by the guardian
        vm.prank(owner);
        keeper.setPaused(true);
        vm.expectRevert(MirrorPegKeeper.Paused.selector);
        keeper.rebalance(address(uni));
        vm.prank(owner);
        keeper.setPaused(false);
        // per-call cap: a $100 cap moves the pool only part way
        vm.prank(owner);
        keeper.setParams(50, 100e6);
        (uint256 paid,) = keeper.rebalance(address(uni));
        assertLe(paid, 100e6);
        assertLt(keeper.deviationBps(address(uni)), -50, "still off: capped");
        // the flow limit binds across calls
        vm.prank(owner);
        keeper.setFlowLimit(50e6, 0);
        vm.expectRevert();
        keeper.rebalance(address(uni));
        // only the owner manages it
        vm.prank(trader);
        vm.expectRevert(MirrorPegKeeper.OnlyOwner.selector);
        keeper.withdraw(address(usdc), trader, 1);
        vm.prank(trader);
        vm.expectRevert(MirrorPegKeeper.OnlyGuardian.selector);
        keeper.setPaused(true);
    }

    function test_owner_can_pull_liquidity_back_out() public {
        (uint160 s,) = keeper.targetSqrtPrice(address(uni));
        int24 t = TickMath.getTickAtSqrtPrice(s);
        uint256 u0 = usdc.balanceOf(address(keeper));
        vm.prank(owner);
        keeper.modifyLiquidity(address(uni), ((t - 7000) / 60) * 60, ((t + 7000) / 60) * 60, -1e12);
        assertGt(usdc.balanceOf(address(keeper)), u0);
    }
}
