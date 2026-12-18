// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWETH9f {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice The app's atomic fee router (owner decision 2026-10-17 #6) on the paths that had no unit test:
/// the pad's bonding CURVE (v3.2 pad: buy + sell, under the anti-snipe launch tax and the max-buy) and a
/// live pad's v3 `LaunchRouter` (buy + sell, under the allowlist). For each: the app fee is EXACTLY 30 bps of
/// the input (buy) or of the proceeds (sell), min-out binds on the NET amount, the router pulls exactly
/// `amountIn`, and nothing is left in the router. (The v4 venue paths are rehearsed on forks by SmokePad
/// `feerouter` and covered on a Base fork by PadV32V4Fork; the v2 pair paths belong to their own suite.)
contract PadFeeRouterPathsTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant V2_FACTORY = 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f;
    uint256 constant DL = type(uint256).max;

    Launchpad pad; // v3.2: curve only, graduates into the v2 pair
    Launchpad pad31; // v3.1 shape: V3LP + the v3 LaunchRouter
    LaunchRouter lr;
    PadFeeRouter fr;
    address padFee = address(0xFEE);
    address app = address(0xA99); // the fee router's recipient, kept apart so its take is measured exactly
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);

    function setUp() public {
        vm.etch(WETH, vm.parseBytes(vm.readFile("test/fixtures/univ2/weth9.runtime.hex")));
        vm.store(WETH, bytes32(uint256(2)), bytes32(uint256(18)));
        vm.etch(V2_FACTORY, vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.runtime.hex")));
        address v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        pad = new Launchpad(v3, WETH, padFee, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        pad.setGraduator(address(new CurveGraduator(address(pad), V2_FACTORY, 190_000_000 ether, address(0x9111))));
        pad.setV3lpOff();
        pad31 = new Launchpad(v3, WETH, padFee, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        lr = new LaunchRouter(v3, WETH, pad31.FEE_TIER(), address(pad31));
        pad31.setRouter(address(lr));
        fr = new PadFeeRouter(app, 30);
    }

    function _p(Launchpad.Mode mode, uint16 tax, uint16 launchTax, uint32 dur) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "R";
        p.symbol = "R";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = tax;
        p.launchTaxBps = launchTax;
        p.launchTaxDuration = dur;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    function _weth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.startPrank(who);
        IWETH9f(WETH).deposit{value: amt}();
        IWETH9f(WETH).approve(address(fr), type(uint256).max);
        vm.stopPrank();
    }

    function _w(address who) internal view returns (uint256) {
        return IWETH9f(WETH).balanceOf(who);
    }

    function _empty(address token) internal view {
        assertEq(_w(address(fr)), 0, "router kept base");
        assertEq(IERC20(token).balanceOf(address(fr)), 0, "router kept tokens");
        assertEq(fr.escrowedFee(WETH), 0);
    }

    // ═════════════════════════════ the curve ═════════════════════════════

    /// Buy and sell through the router on a curve under a 30% anti-snipe launch tax (+2% base tax).
    function test_curve_buy_sell_under_anti_snipe() public {
        vm.prank(creator);
        address token = pad.launch(_p(Launchpad.Mode.CURVE, 200, 3000, 600));
        uint256 amt = 0.5 ether;
        _weth(alice, amt);

        // the net quote: what a direct pad buy of (amt - 30 bps app fee) delivers. The anti-snipe
        // premium is QUOTE-side now, so it is already inside `gross`; the only token-side cut left is
        // the base 2% creator tax, and the min-out must bind on that NET.
        uint256 snap = vm.snapshotState();
        // a hypothetical direct buy of the net amount BY the router (the pad's buyer either way)
        deal(WETH, address(fr), amt - (amt * 30) / 10000);
        vm.startPrank(address(fr));
        IWETH9f(WETH).approve(address(pad), type(uint256).max);
        uint256 gross = pad.buy(token, amt - (amt * 30) / 10000, 0, DL);
        vm.stopPrank();
        uint256 expectNet = gross - (gross * 200) / 10000;
        vm.revertToState(snap);

        vm.prank(alice);
        vm.expectRevert(Launchpad.Slippage.selector); // min-out binds on the NET (after the base 2% tax)
        fr.curveBuy(address(pad), token, amt, expectNet + 1, alice, DL);
        uint256 a0 = _w(app);
        vm.prank(alice);
        uint256 out = fr.curveBuy(address(pad), token, amt, expectNet, alice, DL);
        assertEq(out, expectNet, "net tokens");
        assertEq(IERC20(token).balanceOf(alice), out);
        assertEq(_w(app) - a0, (amt * 30) / 10000, "app fee exactly 30 bps of the input");
        assertEq(_w(alice), 0, "pulled exactly amountIn");
        _empty(token);

        // sell half back under the same tax
        uint256 sellAmt = out / 2;
        vm.startPrank(alice);
        IERC20(token).approve(address(fr), type(uint256).max);
        snap = vm.snapshotState();
        uint256 a1 = _w(app);
        uint256 net = fr.curveSell(address(pad), token, sellAmt, 0, alice, DL);
        uint256 appFee = _w(app) - a1;
        vm.revertToState(snap);
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        fr.curveSell(address(pad), token, sellAmt, net + 1, alice, DL);
        uint256 t0 = IERC20(token).balanceOf(alice);
        uint256 got = fr.curveSell(address(pad), token, sellAmt, net, alice, DL);
        vm.stopPrank();
        assertEq(got, net);
        assertEq(t0 - IERC20(token).balanceOf(alice), sellAmt, "pulled exactly amountIn of the token");
        assertEq(_w(alice), net, "the net proceeds");
        assertEq(appFee, ((net + appFee) * 30) / 10000, "app fee exactly 30 bps of the proceeds");
        _empty(token);
    }

    /// The max-buy binds per trade through the router as it does direct; within it the router works.
    function test_curve_buy_under_max_buy() public {
        vm.prank(creator);
        address token = pad.launch(_p(Launchpad.Mode.CURVE, 0, 0, 0));
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, 50); // 0.5% of supply per trade
        _weth(alice, 1 ether);
        vm.prank(alice);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        fr.curveBuy(address(pad), token, 0.5 ether, 0, alice, DL);
        vm.prank(alice);
        uint256 out = fr.curveBuy(address(pad), token, 0.01 ether, 1, alice, DL);
        assertLe(out, 5_000_000 ether);
        assertEq(_w(alice), 1 ether - 0.01 ether, "pulled exactly amountIn");
        assertEq(_w(app), (0.01 ether * 30) / 10000);
        _empty(token);
    }

    /// A buy that over-fills the curve: the pad clamps and refunds; the router passes the refund back.
    function test_curve_overfill_refund_through_router() public {
        vm.prank(creator);
        address token = pad.launch(_p(Launchpad.Mode.CURVE, 0, 0, 0));
        _weth(alice, 20 ether);
        vm.prank(alice);
        fr.curveBuy(address(pad), token, 20 ether, 1, alice, DL);
        assertTrue(pad.getLaunch(token).graduated);
        assertEq(_w(app), (20 ether * 30) / 10000, "app fee on the full input");
        assertGt(_w(alice), 0, "the clamp refund came back");
        assertEq(IERC20(token).balanceOf(alice), 800_000_000 ether, "the whole curve");
        _empty(token);
    }

    // ═════════════════════════════ a live pad's v3 LaunchRouter ═════════════════════════════

    function test_v3_buy_sell_and_allowlist() public {
        vm.prank(creator);
        (address token,) = pad31.launchAt(_p(Launchpad.Mode.V3LP, 200, 0, 0), 5000, 600, 0, 0, DL);
        address[] memory who = new address[](1);
        who[0] = alice;
        vm.prank(creator);
        pad31.setAllowlisted(token, who, true);
        uint256 amt = 0.2 ether;
        _weth(alice, amt);
        _weth(bob, amt);
        // the allowlist binds the RECIPIENT through the router: bob is not on it
        vm.prank(bob);
        vm.expectRevert(bytes("TF")); // the token's NotAllowlisted, as the v3 pool's TransferHelper reports it
        fr.v3Buy(address(lr), token, amt, 0, bob, DL);

        uint256 snap = vm.snapshotState();
        vm.prank(alice);
        uint256 expectOut = fr.v3Buy(address(lr), token, amt, 0, alice, DL);
        vm.revertToState(snap);
        vm.prank(alice);
        vm.expectRevert(bytes("slippage")); // LaunchRouter checks the NET tokens on `to`
        fr.v3Buy(address(lr), token, amt, expectOut + 1, alice, DL);
        vm.prank(alice);
        uint256 out = fr.v3Buy(address(lr), token, amt, expectOut, alice, DL);
        assertEq(out, expectOut);
        assertEq(IERC20(token).balanceOf(alice), out);
        assertEq(_w(app), (amt * 30) / 10000, "app fee exactly 30 bps");
        assertEq(_w(alice), 0, "pulled exactly amountIn");
        _empty(token);

        // sell (selling is never allowlist-gated)
        vm.startPrank(alice);
        IERC20(token).approve(address(fr), type(uint256).max);
        snap = vm.snapshotState();
        uint256 a1 = _w(app);
        uint256 net = fr.v3Sell(address(lr), token, out, 0, alice, DL);
        uint256 appFee = _w(app) - a1;
        vm.revertToState(snap);
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        fr.v3Sell(address(lr), token, out, net + 1, alice, DL);
        uint256 got = fr.v3Sell(address(lr), token, out, net, alice, DL);
        vm.stopPrank();
        assertEq(got, net);
        assertEq(IERC20(token).balanceOf(alice), 0, "pulled exactly amountIn");
        assertEq(_w(alice), net);
        assertEq(appFee, ((net + appFee) * 30) / 10000, "app fee exactly 30 bps of the proceeds");
        _empty(token);
    }

    /// The app fee is owner-settable to at most 1%, and the router applies the live value.
    function test_app_fee_cap_and_setter() public {
        vm.expectRevert(PadFeeRouter.BadFee.selector);
        fr.setAppFeeBps(101);
        fr.setAppFeeBps(100);
        vm.prank(creator);
        address token = pad.launch(_p(Launchpad.Mode.CURVE, 0, 0, 0));
        _weth(alice, 1 ether);
        vm.prank(alice);
        fr.curveBuy(address(pad), token, 1 ether, 1, alice, DL);
        assertEq(_w(app), 0.01 ether);
        vm.prank(alice);
        vm.expectRevert();
        fr.setAppFeeBps(0);
    }
}
