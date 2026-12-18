// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {PoolSnapper} from "../src/PoolSnapper.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Pair} from "./V2UniswapMocks.t.sol";

/// @title CustomCurve
/// @notice `launchCurve` / `launchCurveAndBuy`: a CURVE launch at a creator-chosen starting
/// virtual base, floored per chain by `MIN_CURVE_VIRTUAL_BASE` and capped by
/// `MAX_CURVE_VIRTUAL_BASE`, graduating at 4x that base.
///
/// The claim under test is that a custom curve is the DEFAULT curve at another scale and
/// nothing else: the same opening shape (price = virtualBase / 1e9 tokens), the same
/// coincidence of "target reached" and "supply sold out", the same graduation price relative
/// to the curve, on both venues - and that the default `launch` did not move by a wei.
contract CustomCurveTest is Test {
    uint256 constant DL = type(uint256).max;
    uint256 constant FLOOR = 0.4 ether; // ~$1,000 of WETH at $2,500
    uint256 constant CURVE_VIRTUAL_TOKEN = 1_000_000_000 ether;
    uint256 constant CURVE_SUPPLY = 800_000_000 ether;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut
    bytes32 constant CURVE_CONFIGURED = keccak256("CurveConfigured(address,uint256,uint256)");

    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad; // 1% curve fee, the shape most tests in this repo use
    Launchpad padNoFee; // 0% curve fee: isolates the curve arithmetic from the fee
    LaunchRouter router;

    // the v2 venue (BNB-Chain shape), for the per-launch graduation lattice
    MockV2Factory v2factory;
    Launchpad padV2;
    CurveGraduator grad;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address sniper = address(0x5419E);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), FLOOR);
        padNoFee =
            new Launchpad(address(factory), address(weth), feeRecipient, 0, 0, 5000, address(new VaultFactory()), FLOOR);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));

        v2factory = new MockV2Factory();
        padV2 =
            new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), FLOOR);
        grad = new CurveGraduator(address(padV2), address(v2factory), GRAD_LP_SUPPLY, address(0x9111));
        padV2.setGraduator(address(grad));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //                                helpers
    // ─────────────────────────────────────────────────────────────────────────

    function _p(Launchpad.Mode mode, uint16 taxBps, uint16 launchTaxBps, uint32 launchTaxDuration)
        internal
        pure
        returns (Launchpad.LaunchParams memory)
    {
        return Launchpad.LaunchParams(
            "Custom",
            "CSTM",
            "ipfs://custom",
            mode,
            Launchpad.Category.MEME,
            taxBps,
            Launchpad.LpMode.LOCK,
            launchTaxBps,
            launchTaxDuration,
            address(0),
            0,
            0,
            0,
            address(0)
        );
    }

    function _curveP() internal pure returns (Launchpad.LaunchParams memory) {
        return _p(Launchpad.Mode.CURVE, 0, 0, 0);
    }

    function _custom(Launchpad pd, uint256 vb) internal returns (address token) {
        vm.prank(creator);
        token = pd.launchCurve(_curveP(), vb);
    }

    function _default(Launchpad pd) internal returns (address token) {
        vm.prank(creator);
        token = pd.launch(_curveP());
    }

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _buy(Launchpad pd, address who, address token, uint256 amt) internal returns (uint256 out) {
        _fundWeth(who, amt);
        vm.startPrank(who);
        weth.approve(address(pd), type(uint256).max);
        out = pd.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    function _sell(Launchpad pd, address who, address token, uint256 amt) internal returns (uint256 back) {
        vm.startPrank(who);
        IERC20(token).approve(address(pd), type(uint256).max);
        back = pd.sell(token, amt, 0, DL);
        vm.stopPrank();
    }

    /// The graduation price a launch at `target` must open at, encoded exactly the way the pad
    /// encodes it (same encoder, same token ordering).
    function _gradSqrt(Launchpad pd, address token, uint256 target) internal view returns (uint160) {
        PoolSnapper s = pd.snapper();
        return token < address(weth) ? s.encodeSqrtPrice(target, GRAD_LP_SUPPLY) : s.encodeSqrtPrice(GRAD_LP_SUPPLY, target);
    }

    function _slot0(address pool) internal view returns (uint160 p) {
        (p,,,,,,) = IUniswapV3Pool(pool).slot0();
    }

    function _vbases() internal pure returns (uint256[] memory v) {
        v = new uint256[](7);
        v[0] = FLOOR; // the floor itself
        v[1] = 1 ether;
        v[2] = 1.35 ether; // ~$1,000 of BNB: reduces to an awkward (27 : 1e9) v2 lattice
        v[3] = 2 ether; // the default's own scale, through the custom entry point
        v[4] = 40_000 ether; // ~$1,000 of MON
        v[5] = 123_456.789 ether; // an arbitrary gwei-multiple
        v[6] = 200_000_000 ether; // MAX_CURVE_VIRTUAL_BASE
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  1. THE BOUNDS
    // ─────────────────────────────────────────────────────────────────────────

    function test_the_floor_and_ceiling_are_published() public view {
        assertEq(pad.MIN_CURVE_VIRTUAL_BASE(), FLOOR, "floor is the constructor's");
        assertEq(pad.MAX_CURVE_VIRTUAL_BASE(), 200_000_000 ether, "ceiling is 2e26 wei");
        assertEq(pad.GRAD_BASE_TARGET(), 8 ether, "the default target did not move");
    }

    function test_the_floor_itself_is_accepted_and_recorded() public {
        vm.recordLogs();
        address token = _custom(pad, FLOOR);
        Vm.Log[] memory logs = vm.getRecordedLogs();

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertEq(uint8(v.mode), uint8(Launchpad.Mode.CURVE), "a curve launch");
        assertEq(v.virtualBase, FLOOR, "opens at the chosen virtual base");
        assertEq(v.virtualToken, CURVE_VIRTUAL_TOKEN, "virtual token reserve is the usual 1e9");
        assertEq(v.realBase, 0, "nothing raised yet");
        (uint256 vb, uint256 target) = pad.curveOf(token);
        assertEq(vb, FLOOR, "curveOf: opening virtual base");
        assertEq(target, 4 * FLOOR, "curveOf: graduation target is 4x");

        bool seen;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(pad) && logs[i].topics[0] == CURVE_CONFIGURED) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), token, "event names the token");
                (uint256 evb, uint256 et) = abi.decode(logs[i].data, (uint256, uint256));
                assertEq(evb, FLOOR, "event carries the virtual base");
                assertEq(et, 4 * FLOOR, "event carries the target");
                seen = true;
            }
        }
        assertTrue(seen, "CurveConfigured emitted");
    }

    function test_one_wei_below_the_floor_reverts() public {
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurve(_curveP(), FLOOR - 1);
        // ...and one whole gwei below, so the refusal is the floor and not the granularity
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurve(_curveP(), FLOOR - 1 gwei);
        address[] memory r = new address[](1);
        r[0] = alice;
        uint256[] memory a = new uint256[](1);
        a[0] = 0.1 ether;
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurveAndBuy(_curveP(), FLOOR - 1 gwei, r, a, DL);
        vm.stopPrank();
    }

    function test_above_the_ceiling_reverts_and_the_ceiling_is_accepted() public {
        uint256 max = pad.MAX_CURVE_VIRTUAL_BASE();
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurve(_curveP(), max + 1 gwei);
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurve(_curveP(), type(uint256).max);
        address token = pad.launchCurve(_curveP(), max);
        vm.stopPrank();
        (uint256 vb, uint256 target) = pad.curveOf(token);
        assertEq(vb, max);
        assertEq(target, 4 * max);
    }

    function test_a_virtual_base_that_is_not_whole_gwei_reverts() public {
        vm.prank(creator);
        vm.expectRevert(Launchpad.BadVBase.selector);
        pad.launchCurve(_curveP(), FLOOR + 1);
    }

    function test_the_custom_entry_points_are_curve_only() public {
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.launchCurve(_p(Launchpad.Mode.V3LP, 0, 0, 0), FLOOR);
        address[] memory r = new address[](1);
        r[0] = alice;
        uint256[] memory a = new uint256[](1);
        a[0] = 0.1 ether;
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.launchCurveAndBuy(_p(Launchpad.Mode.V3LP, 0, 0, 0), FLOOR, r, a, DL);
        vm.stopPrank();
    }

    function test_the_constructor_refuses_an_unusable_floor() public {
        address vf = address(new VaultFactory());
        uint256 max = pad.MAX_CURVE_VIRTUAL_BASE();
        uint256[4] memory bad = [uint256(0), 1 gwei - 1, 1 gwei + 1, max + 1 gwei];
        for (uint256 i; i < bad.length; i++) {
            vm.expectRevert(Launchpad.Cfg.selector);
            new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, vf, bad[i]);
        }
        // both ends of the range are fine
        assertEq(new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, vf, 1 gwei).MIN_CURVE_VIRTUAL_BASE(), 1 gwei);
        assertEq(new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, vf, max).MIN_CURVE_VIRTUAL_BASE(), max);
    }

    /// The pending value is consumed by the launch that set it: the next DEFAULT launch is the
    /// 2-ether curve again, and a V3LP launch never reports a curve at all.
    function test_a_custom_launch_does_not_leak_into_the_next_one() public {
        address custom = _custom(pad, 40_000 ether);
        address dflt = _default(pad);
        vm.prank(creator);
        address v3 = pad.launch(_p(Launchpad.Mode.V3LP, 0, 0, 0));

        (uint256 vbC, uint256 tC) = pad.curveOf(custom);
        (uint256 vbD, uint256 tD) = pad.curveOf(dflt);
        (uint256 vbV, uint256 tV) = pad.curveOf(v3);
        assertEq(vbC, 40_000 ether);
        assertEq(tC, 160_000 ether);
        assertEq(vbD, 2 ether, "default launch back on the default curve");
        assertEq(tD, 8 ether, "default launch keeps the 8-ether target");
        assertEq(vbV, 0, "V3LP has no curve");
        assertEq(tV, 0);
        assertEq(pad.getLaunch(dflt).virtualBase, 2 ether);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  2. THE SHAPE: OPENING PRICE, GRADUATION AT EXACTLY 4x, GRADUATION PRICE
    // ─────────────────────────────────────────────────────────────────────────

    /// Opening price = virtualBase / virtualToken: a tiny buy at the very bottom of the curve
    /// pays that price to within the curve's own slippage over the buy.
    function test_opening_price_is_virtualBase_over_virtualToken() public {
        uint256[] memory vbs = _vbases();
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            address token = _custom(padNoFee, vb);
            Launchpad.LaunchView memory v = padNoFee.getLaunch(token);
            // spot, cross-multiplied: price = vBase / vToken = vb / 1e27
            assertEq(v.virtualBase * CURVE_VIRTUAL_TOKEN, vb * v.virtualToken, "spot = vb / 1e9 tokens");

            uint256 spend = vb / 1e6; // a millionth of the virtual base: ~1 ppm of slippage
            uint256 out = _buy(padNoFee, alice, token, spend);
            uint256 atSpot = (spend * CURVE_VIRTUAL_TOKEN) / vb; // tokens at the opening price
            assertLe(out, atSpot + 1, "never better than the opening price");
            assertApproxEqRel(out, atSpot, 2e12, "the first buy fills at the opening price (2 ppm)");
        }
    }

    /// The trigger is realBase >= 4 x virtualBase, and the curve's own shape makes the target
    /// and the sell-out land on the same wei - for every scale, as for the default.
    function test_graduation_happens_exactly_at_4x_the_virtual_base() public {
        uint256[] memory vbs = _vbases();
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            address token = _custom(padNoFee, vb);

            _buy(padNoFee, alice, token, 4 * vb - 1 gwei);
            Launchpad.LaunchView memory v = padNoFee.getLaunch(token);
            assertFalse(v.graduated, "a gwei short of 4x: still on the curve");
            assertEq(v.realBase, 4 * vb - 1 gwei, "raised exactly what was paid in");

            _buy(padNoFee, bob, token, 1 gwei);
            v = padNoFee.getLaunch(token);
            assertTrue(v.graduated, "the gwei that reaches 4x graduates");
            assertEq(v.realBase, 4 * vb, "graduated at EXACTLY 4x the virtual base");
            // same point on the same shape as the default: the curve stops at 5x : 1/5
            assertEq(v.virtualBase, 5 * vb, "final virtual base is 5x, as 10 is to 2");
            assertEq(v.virtualToken, 200_000_000 ether, "final virtual token is TOTAL - CURVE (the curve is untouched by the 1% cut)");
        }
    }

    /// The graduated pool opens at gradTarget : GRAD_LP_SUPPLY, priced at launch - exactly the
    /// default's rule, which puts it at 4/5 of the curve's final spot (gradTarget / 5vb) for
    /// every scale. Compared side by side with a default launch graduated on the same pad.
    function test_the_graduated_pool_opens_where_a_default_launch_does_relative_to_its_curve() public {
        address dflt = _default(padNoFee);
        _buy(padNoFee, alice, dflt, 20 ether);
        Launchpad.LaunchView memory d = padNoFee.getLaunch(dflt);
        assertTrue(d.graduated);
        assertEq(_slot0(d.pool), _gradSqrt(padNoFee, dflt, 8 ether), "default pool at 8 : 1.9e26");

        uint256[] memory vbs = _vbases();
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            address token = _custom(padNoFee, vb);
            _buy(padNoFee, alice, token, 5 * vb); // overshoots: refunded past the sell-out
            Launchpad.LaunchView memory v = padNoFee.getLaunch(token);
            assertTrue(v.graduated, "graduated");
            assertEq(v.realBase, 4 * vb, "the overshoot was refunded, not raised");
            assertEq(_slot0(v.pool), _gradSqrt(padNoFee, token, 4 * vb), "pool opens at 4vb : 1.9e26, exactly");

            // pool price / final curve spot is the SAME fraction as the default's (8/10 = 4/5)
            assertEq(4 * vb * d.virtualBase, 8 ether * v.virtualBase, "same graduation price relative to the curve");

            // the locked LP really holds the raise and the reserved supply at that price
            (uint128 liq,,,,) = IUniswapV3Pool(v.pool).positions(
                keccak256(abi.encodePacked(address(padNoFee.locker()), v.tickLower, v.tickUpper))
            );
            assertGt(liq, 0, "LP minted and locked");
            assertGe(weth.balanceOf(v.pool), 4 * vb - 2, "the whole raise reached the pool");
            // all but the single-sided sink's mint dust (a few thousand token-wei, as on default)
            assertApproxEqAbs(IERC20(token).balanceOf(v.pool), GRAD_LP_SUPPLY, 1e6, "the LP supply reached the pool");
        }
        assertLe(weth.balanceOf(address(padNoFee)), 2 * (vbs.length + 1), "the pad kept only mint dust");
    }

    /// A pool nudged off price while the curve fills is snapped back onto THIS launch's price,
    /// not the default's - gradSqrt was recorded per launch.
    function test_a_nudged_graduation_pool_is_snapped_back_to_the_custom_price() public {
        address token = _custom(pad, 40_000 ether);
        address pool = pad.getLaunch(token).pool;
        uint160 target = _gradSqrt(pad, token, 160_000 ether);
        assertEq(_slot0(pool), target, "claimed at launch at 4vb : 2e26");
        _nudge(pool, target / 2);
        assertTrue(_slot0(pool) != target, "the griefer moved it");

        _buy(pad, alice, token, 250_000 ether);
        assertTrue(pad.getLaunch(token).graduated);
        assertEq(_slot0(pad.getLaunch(token).pool), target, "minted at the custom graduation price");
    }

    /// The graduated custom token trades on the real pool through the router.
    function test_a_graduated_custom_token_trades_on_v3() public {
        address token = _custom(pad, FLOOR);
        _buy(pad, alice, token, 2 ether);
        assertTrue(pad.getLaunch(token).graduated);
        _fundWeth(bob, 0.1 ether);
        vm.startPrank(bob);
        weth.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 0.1 ether, 0, bob, DL);
        vm.stopPrank();
        assertGt(got, 0, "router buy after graduation");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  3. ROUND TRIPS LEAVE ONLY ROUNDING DUST
    // ─────────────────────────────────────────────────────────────────────────

    /// Buy, then sell everything back: the curve's real base returns to zero and the virtual
    /// base to exactly where it opened. This is the property MAX_CURVE_VIRTUAL_BASE is sized
    /// for (5 x vb <= 1e27), so it is asserted at the ceiling too.
    function test_buy_then_sell_all_leaves_no_real_base_in_the_curve() public {
        uint256[] memory vbs = _vbases();
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            for (uint256 j; j < 2; j++) {
                Launchpad pd = j == 0 ? padNoFee : pad;
                address token = _custom(pd, vb);
                uint256 spend = 3 * vb + 7 gwei; // deep into the curve, short of graduation
                uint256 got = _buy(pd, alice, token, spend);
                uint256 back = _sell(pd, alice, token, got);
                Launchpad.LaunchView memory v = pd.getLaunch(token);
                assertEq(v.realBase, 0, "no real base left in the curve");
                assertEq(v.virtualBase, vb, "virtual base back where it opened");
                assertEq(v.virtualToken, CURVE_VIRTUAL_TOKEN, "virtual token back where it opened");
                assertLe(back, spend, "never paid out more than was put in");
                if (j == 0) assertGe(back, spend - 1, "fee-less: everything back but a wei");
            }
        }
        // and the pads' base is exactly the sum of live realBase: zero
        assertEq(weth.balanceOf(address(padNoFee)), 0, "no stranded base on the fee-less pad");
        assertEq(weth.balanceOf(address(pad)), 0, "no stranded base on the fee pad");
    }

    /// Two buyers, both exit in order: the rounding dust stays with the curve, never short.
    function test_two_buyers_both_fully_exit_a_custom_curve() public {
        uint256[3] memory vbs = [FLOOR, uint256(40_000 ether), uint256(200_000_000 ether)];
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            address token = _custom(padNoFee, vb);
            uint256 a = _buy(padNoFee, alice, token, vb);
            uint256 b = _buy(padNoFee, bob, token, vb);
            _sell(padNoFee, alice, token, a);
            _sell(padNoFee, bob, token, b); // the later seller is not stranded
            uint256 left = padNoFee.getLaunch(token).realBase;
            assertLe(left, 10, "only rounding dust of real base remains");
            assertEq(padNoFee.getLaunch(token).virtualToken, CURVE_VIRTUAL_TOKEN, "all tokens returned");
            console2.log("dust left after two full exits (wei):", left);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  4. THE DEFAULT LAUNCH DID NOT MOVE
    // ─────────────────────────────────────────────────────────────────────────

    /// The numbers the default curve has always produced: 2 ether / 1e9 opening reserves,
    /// 331,103,678.93 tokens for the first 1 ether at a 1% fee and 166,383,758.26 for the
    /// second, an 8-ether target and the 8 : 2e26 graduation price. No CurveConfigured.
    function test_the_default_launch_is_unchanged() public {
        vm.recordLogs();
        address token = _default(pad);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; i++) {
            assertTrue(logs[i].topics.length == 0 || logs[i].topics[0] != CURVE_CONFIGURED, "default emits no CurveConfigured");
        }
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertEq(v.virtualBase, 2 ether);
        assertEq(v.virtualToken, CURVE_VIRTUAL_TOKEN);
        (uint256 vb, uint256 target) = pad.curveOf(token);
        assertEq(vb, 2 ether);
        assertEq(target, 8 ether);
        assertEq(_slot0(v.pool), _gradSqrt(pad, token, pad.GRAD_BASE_TARGET()), "claimed at 8 : 2e26");

        assertEq(_buy(pad, alice, token, 1 ether), 331103678929765886287625419, "first 1 ether, as ever");
        assertEq(_buy(pad, alice, token, 1 ether), 166383758256163761953580612, "second 1 ether, as ever");

        _buy(pad, bob, token, 10 ether);
        v = pad.getLaunch(token);
        assertTrue(v.graduated);
        assertEq(v.realBase, 8 ether, "graduated at the 8-ether target");
        assertEq(_slot0(v.pool), _gradSqrt(pad, token, 8 ether), "and minted at 8 : 2e26");
    }

    /// `launchCurve(p, 2 ether)` IS the default curve: same reserves, same fills to the wei,
    /// same graduation. The only difference is the event.
    function test_a_custom_launch_at_2_ether_is_identical_to_the_default() public {
        address d = _default(padNoFee);
        address c = _custom(padNoFee, 2 ether);
        uint256[4] memory buys = [uint256(0.3 ether), 1 ether, 2.5 ether, 0.01 ether];
        for (uint256 i; i < buys.length; i++) {
            assertEq(_buy(padNoFee, alice, d, buys[i]), _buy(padNoFee, alice, c, buys[i]), "identical fills");
        }
        assertEq(_sell(padNoFee, alice, d, 1e24), _sell(padNoFee, alice, c, 1e24), "identical sells");
        _buy(padNoFee, bob, d, 10 ether);
        _buy(padNoFee, bob, c, 10 ether);
        Launchpad.LaunchView memory vd = padNoFee.getLaunch(d);
        Launchpad.LaunchView memory vc = padNoFee.getLaunch(c);
        assertTrue(vd.graduated && vc.graduated);
        assertEq(vd.realBase, vc.realBase);
        assertEq(vd.virtualBase, vc.virtualBase);
        assertEq(vd.virtualToken, vc.virtualToken);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  5. ANTI-SNIPE, MAX-BUY, LIMITS AND ALLOWLIST ON A CUSTOM LAUNCH
    // ─────────────────────────────────────────────────────────────────────────

    /// The launch tax: a stranger in the window pays the premium to the platform; the
    /// creator's own opening bundle (`launchCurveAndBuy`) pays the base tax only - the same
    /// split `launchAndBuy` makes - and the premium decays away with the window.
    function test_the_anti_snipe_launch_tax_applies_to_a_custom_curve() public {
        address bundled = makeAddr("bundled");
        address[] memory r = new address[](1);
        r[0] = bundled;
        uint256[] memory a = new uint256[](1);
        a[0] = 1_000 ether;
        _fundWeth(creator, 2_000 ether);
        vm.startPrank(creator);
        weth.approve(address(pad), type(uint256).max);
        address token = pad.launchCurveAndBuy(_p(Launchpad.Mode.CURVE, 200, 2000, 600), 40_000 ether, r, a, DL);
        vm.stopPrank();

        assertGt(IERC20(token).balanceOf(bundled), 0, "bundle leg bought");
        // The anti-snipe premium is taken IN QUOTE now, never in the token. The opening bundle is exempt.
        assertEq(IERC20(token).balanceOf(feeRecipient), 0, "opening bundle paid no snipe premium in the token");
        assertGt(IERC20(token).balanceOf(creator), 0, "base creator tax still collected");

        uint256 platWeth0 = weth.balanceOf(feeRecipient);
        uint256 platTok0 = IERC20(token).balanceOf(feeRecipient);
        _buy(pad, sniper, token, 1_000 ether);
        uint256 platWethFromSniper = weth.balanceOf(feeRecipient) - platWeth0; // fee + premium, in quote
        assertEq(IERC20(token).balanceOf(feeRecipient) - platTok0, 0, "the premium is in quote, not the token");

        vm.warp(block.timestamp + 601);
        uint256 platWeth1 = weth.balanceOf(feeRecipient);
        _buy(pad, alice, token, 1_000 ether);
        uint256 platWethFromAlice = weth.balanceOf(feeRecipient) - platWeth1; // fee only - the window is over
        assertGt(platWethFromAlice, 0, "the trade fee is still charged after the window");
        assertGt(platWethFromSniper, platWethFromAlice, "a stranger in the window paid the premium IN QUOTE; gone after");
    }

    /// The max-buy cap is in TOKENS, so it means the same share of supply at any scale: on a
    /// 40,000-ether curve a 1% cap is ~400 ether of buying, not ~0.02.
    function test_max_buy_is_enforced_on_a_custom_curve() public {
        address token = _custom(pad, 40_000 ether);
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, 100); // 1% of supply per tx for an hour

        _fundWeth(sniper, 1_000 ether);
        vm.startPrank(sniper);
        weth.approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        pad.buy(token, 1_000 ether, 0, DL); // ~2.4% of supply
        uint256 small = pad.buy(token, 300 ether, 0, DL); // ~0.74%
        vm.stopPrank();
        assertLe(small, pad.TOTAL_SUPPLY() / 100, "under the cap goes through");

        uint256 creatorGot = _buy(pad, creator, token, 1_000 ether);
        assertGt(creatorGot, pad.TOTAL_SUPPLY() / 100, "the creator is exempt, as on a default curve");

        vm.warp(block.timestamp + 1 hours);
        assertGt(_buy(pad, sniper, token, 1_000 ether), pad.TOTAL_SUPPLY() / 100, "cap lifts after its window");
    }

    /// `armLimits` / `armMaxBuy` keep their "before anyone has traded" fence on a custom curve.
    function test_the_limit_fences_hold_on_a_custom_curve() public {
        address token = _custom(pad, FLOOR);
        _buy(pad, alice, token, 0.01 ether);
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.LimitsLate.selector);
        pad.armLimits(token, 100, 1 hours, 1 hours, 100);
        vm.expectRevert(Launchpad.MbCfg.selector);
        pad.armMaxBuy(token, 1 hours, 100);
        vm.stopPrank();
    }

    /// The allowlist is a V3LP-venue feature (`launchAt`): it gates transfers OUT OF THE PAIR,
    /// and a curve has no pair until graduation. A custom curve behaves exactly as a default
    /// one: nothing is armed, and the creator cannot arm one after the fact.
    function test_the_allowlist_cannot_be_armed_on_a_custom_curve_as_on_a_default_one() public {
        address custom = _custom(pad, FLOOR);
        address dflt = _default(pad);
        address[] memory who = new address[](1);
        who[0] = alice;
        assertEq(LaunchToken(custom).allowlistUntil(), 0, "no window on a custom curve");
        assertEq(LaunchToken(dflt).allowlistUntil(), 0, "no window on a default curve");
        vm.startPrank(creator);
        vm.expectRevert(bytes("token: window over"));
        pad.setAllowlisted(custom, who, true);
        vm.expectRevert(bytes("token: window over"));
        pad.setAllowlisted(dflt, who, true);
        vm.stopPrank();
        // and nobody is gated: a stranger buys
        assertGt(_buy(pad, sniper, custom, 0.01 ether), 0);
    }

    /// The opening bundle at custom scale: walks the price, and a leg that fills the curve
    /// graduates it and the rest are skipped, unpulled.
    function test_launchCurveAndBuy_bundles_and_graduates_mid_bundle() public {
        uint256 vb = 40_000 ether;
        address[] memory r = new address[](3);
        r[0] = makeAddr("b1");
        r[1] = makeAddr("b2");
        r[2] = makeAddr("b3");
        uint256[] memory a = new uint256[](3);
        a[0] = 10_000 ether;
        a[1] = 10_000 ether;
        a[2] = 4 * vb; // fills the curve
        _fundWeth(creator, 200_000 ether + 4 * vb);
        vm.startPrank(creator);
        weth.approve(address(pad), type(uint256).max);
        address token = pad.launchCurveAndBuy(_curveP(), vb, r, a, DL);
        vm.stopPrank();
        assertLt(IERC20(token).balanceOf(r[1]), IERC20(token).balanceOf(r[0]), "price walked");
        assertTrue(pad.getLaunch(token).graduated, "graduated on the third leg");
        assertEq(pad.getLaunch(token).realBase, 4 * vb, "at exactly 4x");

        // a fourth leg after a graduating one is skipped and its base never pulled
        address[] memory r2 = new address[](2);
        r2[0] = makeAddr("c1");
        r2[1] = makeAddr("c2");
        uint256[] memory a2 = new uint256[](2);
        a2[0] = 5 * vb;
        a2[1] = 1_000 ether;
        _fundWeth(creator, 5 * vb + 1_000 ether);
        uint256 before = weth.balanceOf(creator);
        vm.startPrank(creator);
        address token2 = pad.launchCurveAndBuy(_curveP(), vb, r2, a2, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(token2).graduated);
        assertEq(IERC20(token2).balanceOf(r2[1]), 0, "leg after graduation skipped");
        assertLt(before - weth.balanceOf(creator), 5 * vb, "overshoot refunded, skipped leg unpulled");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  6. THE V2 VENUE GRADUATES ON EACH LAUNCH'S OWN LATTICE
    // ─────────────────────────────────────────────────────────────────────────

    function _assertOnRatio(address token, address pair, uint256 target) internal view {
        (uint112 r0, uint112 r1,) = MockV2Pair(pair).getReserves();
        assertEq(padV2.snapper().encodeSqrtPrice(r1, r0), _gradSqrt(padV2, token, target), "pair on the custom price");
        (uint256 rQ, uint256 rT) =
            MockV2Pair(pair).token0() == token ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
        assertEq(rQ * GRAD_LP_SUPPLY, rT * target, "reserves exactly on 4vb : 2e26");
    }

    function test_custom_curves_graduate_into_v2_at_their_own_ratio() public {
        uint256[] memory vbs = _vbases();
        for (uint256 i; i < vbs.length; i++) {
            uint256 vb = vbs[i];
            address token = _custom(padV2, vb);
            address pair = padV2.getLaunch(token).pool;
            assertTrue(padV2.getLaunch(token).gradV2, "pinned to the v2 venue");
            _buy(padV2, alice, token, 5 * vb);
            assertTrue(padV2.getLaunch(token).graduated, "migrated, not deferred");
            _assertOnRatio(token, pair, 4 * vb);
            assertEq(weth.balanceOf(pair), 4 * vb, "the whole raise is the quote leg");
        }
        // a default launch on the same graduator still lands on the default lattice
        address d = _default(padV2);
        _buy(padV2, alice, d, 10 ether);
        _assertOnRatio(d, padV2.getLaunch(d).pool, 8 ether);
        assertEq(grad.gradTokenSupply(), GRAD_LP_SUPPLY);
    }

    /// The v2 snap (`rebalance`) works on the launch's own lattice: a funded hostile first
    /// mint far off price is arbitraged onto 4vb : 2e26 and the launch graduates through it.
    function test_a_hostile_v2_incumbent_is_arbitraged_onto_the_custom_ratio() public {
        uint256 vb = 1.35 ether; // the awkward (27 : 1e9) lattice
        address token = _custom(padV2, vb);
        address pair = padV2.getLaunch(token).pool;

        address griefer = makeAddr("griefer");
        _buy(padV2, griefer, token, 0.01 ether);
        _fundWeth(griefer, 1 ether);
        vm.startPrank(griefer);
        weth.transfer(pair, 1 ether);
        IERC20(token).transfer(pair, 1 ether); // 1 base : 1 token, ~37,000,000x the graduation price
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();

        _buy(padV2, alice, token, 6 ether);
        assertTrue(padV2.getLaunch(token).graduated, "graduated THROUGH the incumbent");
        _assertOnRatio(token, pair, 4 * vb);
        uint256 shareBps = (MockV2Pair(pair).balanceOf(griefer) * 10000) / MockV2Pair(pair).totalSupply();
        assertEq(shareBps, 0, "the hostile mint ends under a basis point of the pool");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  7. FUZZ: ANY ALLOWED SCALE BUYS TO GRADUATION
    // ─────────────────────────────────────────────────────────────────────────

    /// Any whole-gwei virtual base in [floor, max], bought up in a handful of random-sized
    /// steps and then filled: no step reverts, the pad's base always equals the curve's
    /// realBase, the launch graduates at 4x and the pool is minted exactly on its price.
    function testFuzz_any_allowed_scale_buys_to_graduation(uint256 vbSeed, uint256[4] memory steps) public {
        uint256 vb = bound(vbSeed, FLOOR / 1 gwei, pad.MAX_CURVE_VIRTUAL_BASE() / 1 gwei) * 1 gwei;
        address token = _custom(pad, vb);
        for (uint256 i; i < steps.length; i++) {
            uint256 amt = bound(steps[i], 1 gwei, vb / 2); // 4 steps of <= vb/2 cannot fill 4vb
            _buy(pad, alice, token, amt);
            Launchpad.LaunchView memory mid = pad.getLaunch(token);
            assertFalse(mid.graduated, "still on the curve");
            assertEq(weth.balanceOf(address(pad)), mid.realBase, "the pad holds exactly the curve's raise");
        }
        _buy(pad, bob, token, 5 * vb); // fills: the overshoot is refunded
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated, "graduated");
        // At 4x, to within the curve's own rounding. Each buy floors `k / newVBase` (buyer's
        // favour, < one token-wei, worth < 5vb/2e26 <= 5 base-wei at the sell-out price), so
        // after several buys the SUPPLY sells out a few wei before realBase reaches 4vb and
        // graduates on that leg of the trigger. The default curve does the same against 8 ether.
        assertLe(v.realBase, 4 * vb, "never above 4x");
        assertGe(v.realBase + 6 * (steps.length + 1), 4 * vb, "within rounding dust of 4x");
        assertEq(v.virtualToken, 200_000_000 ether, "sold out exactly (TOTAL - CURVE; the curve is untouched by the 1% cut)");
        assertEq(_slot0(v.pool), _gradSqrt(pad, token, 4 * vb), "pool minted on the custom price");
        assertLe(weth.balanceOf(address(pad)), 2, "only mint dust stays on the pad");
    }

    /// The same on the v2 venue, where the lattice is the launch's own reduced ratio.
    function testFuzz_any_allowed_scale_graduates_into_v2(uint256 vbSeed, uint256 step) public {
        uint256 vb = bound(vbSeed, FLOOR / 1 gwei, padV2.MAX_CURVE_VIRTUAL_BASE() / 1 gwei) * 1 gwei;
        address token = _custom(padV2, vb);
        _buy(padV2, alice, token, bound(step, 1 gwei, 3 * vb));
        _buy(padV2, bob, token, 5 * vb);
        assertTrue(padV2.getLaunch(token).graduated, "migrated, not deferred");
        _assertOnRatio(token, padV2.getLaunch(token).pool, 4 * vb);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  griefer plumbing (an unfunded v3 pool's price is free to push)
    // ─────────────────────────────────────────────────────────────────────────

    function _nudge(address pool, uint160 target) internal {
        (uint160 cur,,,,,,) = IUniswapV3Pool(pool).slot0();
        IUniswapV3Pool(pool).swap(address(this), cur > target, int256(1), target, "");
    }

    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        if (amount0Delta > 0) IERC20(IUniswapV3Pool(msg.sender).token0()).transfer(msg.sender, uint256(amount0Delta));
        if (amount1Delta > 0) IERC20(IUniswapV3Pool(msg.sender).token1()).transfer(msg.sender, uint256(amount1Delta));
    }
}
