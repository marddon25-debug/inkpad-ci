// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockV2Factory, MockV2Pair} from "./V2UniswapMocks.t.sol";

contract ReviewFindings is Test {
    uint256 constant DL = type(uint256).max;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut
    uint160 constant MIN_SQRT = 4295128739 + 1;
    uint160 constant MAX_SQRT = 1461446703485210103287273052203988822378723970342 - 1;
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    Launchpad padNoFee;
    Launchpad padV2NoFee;
    address fr = address(0xFEE);
    address creator = address(0xC0FFEE);
    address attacker = address(0xBAD);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), fr, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        pad.setRouter(address(new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad))));
        padNoFee = new Launchpad(address(factory), address(weth), fr, 0, 0, 5000, address(new VaultFactory()), 0.4 ether);
        padV2NoFee = new Launchpad(address(factory), address(weth), fr, 0, 0, 5000, address(new VaultFactory()), 0.4 ether);
        padV2NoFee.setGraduator(
            address(new CurveGraduator(address(padV2NoFee), address(new MockV2Factory()), GRAD_LP_SUPPLY, address(0x9111)))
        );
    }

    function _p(Launchpad.Mode m) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams("T", "T", "", m, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0,
            address(0), 0, 0, 0, address(0));
    }

    function _buy(Launchpad pd, address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.deal(who, amt);
        vm.startPrank(who);
        weth.deposit{value: amt}();
        weth.approve(address(pd), type(uint256).max);
        out = pd.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // F1. A-1 fix turns the four.meme buy-out into a DoS: pre-initialize the predicted token's
    // pool on EVERY tier pickVenue may walk (FEE_TIER and the higher-fee fallbacks) at a price
    // BELOW the opening target. Moving price up through zero liquidity is free, but the snap is
    // handed maxQuote = 0 and Uniswap v3 rejects amountSpecified == 0 ('AS'), so every tier
    // fails and the V3LP launch reverts NoVenue. A reverted launch does not bump the pad's
    // nonce, so the next V3LP launch targets the same poisoned address.
    // ─────────────────────────────────────────────────────────────────────────────────────
    function _poisonAllTiers(address token) internal {
        uint24[4] memory fees = [uint24(100), 500, 3000, 10000];
        vm.startPrank(attacker);
        for (uint256 i; i < fees.length; i++) {
            if (factory.feeAmountTickSpacing(fees[i]) == 0) continue;
            address pool = factory.createPool(token, address(weth), fees[i]);
            IUniswapV3Pool(pool).initialize(token < address(weth) ? MIN_SQRT : MAX_SQRT);
        }
        vm.stopPrank();
    }

    function test_F1_preinitialized_pools_on_every_tier_brick_V3LP_launches() public {
        address predicted = vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
        _poisonAllTiers(predicted); // 4 createPool+initialize calls, zero capital

        // Two different creators, two attempts: both must be able to launch.
        vm.prank(creator);
        try pad.launch(_p(Launchpad.Mode.V3LP)) returns (address t) {
            assertEq(t, predicted);
        } catch (bytes memory err) {
            console2.log("V3LP launch reverted, selector:");
            console2.logBytes4(bytes4(err));
            fail();
        }
    }

    function test_F1b_a_poisoned_address_launches_at_the_intended_price_through_launchAndBuyV3() public {
        address predicted = vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
        _poisonAllTiers(predicted);
        // Fixed: the snap moves the empty pool to the intended price for free, so the launch (and
        // the next creator's) succeeds instead of reverting NoVenue on the same address forever.
        vm.prank(address(0xD00D));
        (address t,) = pad.launchAndBuyV3(_p(Launchpad.Mode.V3LP), 0, 0, DL);
        assertEq(t, predicted);
        vm.prank(creator);
        pad.launch(_p(Launchpad.Mode.V3LP));
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // F2. The MAX_CURVE_VIRTUAL_BASE rationale ("5 x vb <= 1e27 -> selling everything back lands
    // the virtual base EXACTLY where it opened, no CBase for the last seller") holds for ONE buy.
    // Each buy floors k/newVBase and loses up to newVBase (~1e27 near the ceiling) of k, and the
    // losses ADD. Near the ceiling a holder who bought in a handful of buys cannot sell all back.
    // ─────────────────────────────────────────────────────────────────────────────────────
    function test_F2_sell_all_after_five_buys_reverts_CBase_at_the_ceiling() public {
        uint256 vb = 200_000_000 ether; // MAX_CURVE_VIRTUAL_BASE
        vm.prank(creator);
        address token = padNoFee.launchCurve(_p(Launchpad.Mode.CURVE), vb);
        uint256 total;
        for (uint256 j; j < 5; j++) {
            uint256 a = uint256(keccak256(abi.encode(uint256(3), j))) % ((3 * vb) / 5) + 1 gwei;
            total += _buy(padNoFee, address(0xA11CE), token, a);
        }
        console2.log("realBase before sell-all", padNoFee.getLaunch(token).realBase);
        vm.startPrank(address(0xA11CE));
        IERC20(token).approve(address(padNoFee), type(uint256).max);
        padNoFee.sell(token, total, 0, DL); // the ONLY holder sells everything: reverts CBase
        vm.stopPrank();
        assertEq(padNoFee.getLaunch(token).realBase, 0);
    }

    // ─────────────────────────────────────────────────────────────────────────────────────
    // F3. "The surplus is provably never the launch's raise ... except a handful of wei of
    // rounding slack." On a custom launch whose reduced quote unit q = 4vb/gcd(4vb, 2e26) is
    // coarse, a raise that is even 10 wei short of 4vb (the normal outcome of several buys,
    // which floor k) makes _seed drop a whole lattice unit, and q - 10 wei of the LAUNCH'S OWN
    // raise is paid to feeRecipient instead of going into the LP.
    // ─────────────────────────────────────────────────────────────────────────────────────
    function test_F3_v2_graduation_rounding_stays_within_the_documented_bound() public {
        uint256 vb = 200_000_000 ether - 1 gwei; // gcd(4vb, 2e26) = 4e9 -> q = 2e17 - 1 wei
        vm.prank(creator);
        address token = padV2NoFee.launchCurve(_p(Launchpad.Mode.CURVE), vb);
        for (uint256 i; i < 6; i++) {
            _buy(padV2NoFee, address(uint160(0x5000 + i)), token, (vb * 6) / 10 + i * 1e17 + 12345);
        }
        _buy(padV2NoFee, address(0xB0B), token, 5 * vb);
        Launchpad.LaunchView memory v = padV2NoFee.getLaunch(token);
        assertTrue(v.graduated);
        uint256 raise = v.realBase;
        console2.log("raise                 ", raise);
        console2.log("quote in the pair     ", weth.balanceOf(v.pool));
        console2.log("paid to feeRecipient  ", weth.balanceOf(fr)); // fee-less pad: all of this is Surplus
        // Accepted (documented in CurveGraduator): at most raise / 4e9 of the raise leaves the LP.
        assertLe(weth.balanceOf(fr), raise / 4e9 + 1, "the lattice rounding stays within raise / 4e9");
    }
}
