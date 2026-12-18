// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @title LaunchBundlerFixes
/// @notice Regression tests for the two LaunchBundler curve-path bugs found while porting pad v3.1
/// to Tron (2026-10-15):
///   1. `pad.buy` returns the GROSS curve output; the pad keeps the creator tax out of what it
///      sends, so forwarding the return value overdrew the bundler: every bundle on a taxed curve
///      launch reverted.
///   2. A leg that fills the curve is clamped (the pad refunds the unspent base to the bundler)
///      and graduates the token; every later leg then reverted `NotCurve`, and the refund was
///      never forwarded.
/// Both run locally (no fork): v3-core factory + WETH9 + a fresh pad at the shipping 0.1% fee.
contract LaunchBundlerFixesTest is Test {
    uint256 constant DL = type(uint256).max;
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchBundler bundler;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);

    event LegSkipped(address indexed token, uint256 indexed leg, address recipient, uint256 amount);

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 10, 0, 5000, address(new VaultFactory()), 0.4 ether);
        LaunchRouter router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        bundler = new LaunchBundler(address(pad));
    }

    function _curve(uint16 taxBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "Taxed", "TAX", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, taxBps,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function _legs(uint256 a, uint256 b, uint256 c) internal pure returns (address[] memory r, uint256[] memory m) {
        r = new address[](3);
        m = new uint256[](3);
        r[0] = address(0xB1); m[0] = a;
        r[1] = address(0xB2); m[1] = b;
        r[2] = address(0xB3); m[2] = c;
    }

    function _assertEmpty(address token) internal view {
        assertEq(IERC20(token).balanceOf(address(bundler)), 0, "bundler kept tokens");
        assertEq(weth.balanceOf(address(bundler)), 0, "bundler kept base");
        assertEq(address(bundler).balance, 0, "bundler kept native");
        assertEq(weth.allowance(address(bundler), address(pad)), 0, "standing allowance");
    }

    /// The root cause of bug 1, stated on the pad itself: on a taxed launch `buy` returns more
    /// than the buyer receives. (It is the bundler that must not trust the return value.)
    function test_pad_buy_returns_gross_on_a_taxed_curve() public {
        address token = _curve(100); // 1% creator tax
        address buyer = address(0xB0B);
        vm.deal(buyer, 1 ether);
        vm.startPrank(buyer);
        weth.deposit{value: 1 ether}();
        weth.approve(address(pad), 1 ether);
        uint256 ret = pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        uint256 got = IERC20(token).balanceOf(buyer);
        assertGt(ret, got, "the return value is gross of the creator tax");
        assertEq(ret - got, (ret * 100) / 10000, "the difference is exactly the tax");
    }

    /// Bug 1: a bundle on a taxed curve launch delivers each leg's NET tokens and does not revert.
    function test_bundle_on_a_taxed_curve_forwards_what_it_received() public {
        address token = _curve(100);
        (address[] memory r, uint256[] memory m) = _legs(0.5 ether, 0.3 ether, 0.2 ether);
        uint256 maxFee = (1 ether * 100) / 10000;
        vm.deal(creator, 1 ether + maxFee);
        vm.prank(creator);
        bundler.bundleBuyCurve{value: 1 ether + maxFee}(token, r, m, 100, DL);
        uint256 sum;
        for (uint256 i; i < 3; i++) {
            uint256 b = IERC20(token).balanceOf(r[i]);
            assertGt(b, 0, "every leg got tokens");
            sum += b;
        }
        // the creator holds its 1% tax on every leg (no vault configured), the legs hold the rest
        assertGt(IERC20(token).balanceOf(creator), 0, "creator tax was paid");
        assertEq(creator.balance, 0, "nothing to refund: every leg spent in full");
        assertEq(weth.balanceOf(feeRecipient) >= maxFee, true, "the bundle fee arrived");
        _assertEmpty(token);
    }

    /// Bug 2: legs that would buy a graduated curve are skipped and refunded, the leg that filled
    /// it gets its clamp refund back, and the fee is charged only on what was spent.
    function test_bundle_that_fills_the_curve_refunds_the_rest() public {
        address token = _curve(100);
        // the default curve graduates at 8 ether of real base: leg 0 (5) + leg 1 (6, clamped) fill
        // it, leg 2 (4) must be skipped
        (address[] memory r, uint256[] memory m) = _legs(5 ether, 6 ether, 4 ether);
        uint256 total = 15 ether;
        uint16 feeBps = 100;
        uint256 maxFee = (total * feeBps) / 10000;
        uint256 extra = 0.5 ether; // overpayment, returned too
        vm.deal(creator, total + maxFee + extra);
        uint256 fr0 = weth.balanceOf(feeRecipient);

        vm.recordLogs();
        vm.expectEmit(true, true, false, true, address(bundler));
        emit LegSkipped(token, 2, r[2], 4 ether);
        vm.prank(creator);
        bundler.bundleBuyCurve{value: total + maxFee + extra}(token, r, m, feeBps, DL);

        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated, "the bundle graduated the curve");
        assertGt(IERC20(token).balanceOf(r[0]), 0);
        assertGt(IERC20(token).balanceOf(r[1]), 0, "the filling leg got its (clamped) tokens");
        assertEq(IERC20(token).balanceOf(r[2]), 0, "the skipped leg bought nothing");

        // Bundled(token, creator, wallets, spent, fee): the fee is exactly feeBps of what was SPENT,
        // and spent + fee is exactly what left the creator for good.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        uint256 spent;
        uint256 fee;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == address(bundler) && logs[i].topics[0] == keccak256("Bundled(address,address,uint256,uint256,uint256)")) {
                (, spent, fee) = abi.decode(logs[i].data, (uint256, uint256, uint256));
            }
        }
        uint256 refunded = creator.balance;
        assertEq(spent + fee, total + maxFee + extra - refunded, "refund = everything not spent and not fee");
        assertEq(fee, (spent * feeBps) / 10000, "fee on the spent base only");
        assertGt(refunded, extra + 4 ether, "skipped leg + overpayment + clamp change came back in native");
        // the curve holds exactly its target, and took it net of its 0.1% trade fee
        assertEq(v.realBase, 8 ether, "graduated at the default target");
        assertLt(spent, 15 ether - 4 ether, "leg 1 was clamped");
        assertEq(weth.balanceOf(feeRecipient) - fr0 >= fee, true);
        _assertEmpty(token);
    }

    /// A bundle sent for an ALREADY graduated curve costs nothing but gas: every leg is skipped
    /// and refunded, nothing reverts, no fee is taken.
    function test_bundle_after_graduation_skips_every_leg() public {
        address token = _curve(0);
        (address[] memory r, uint256[] memory m) = _legs(9 ether, 1 ether, 1 ether);
        vm.deal(address(this), 20 ether);
        bundler.bundleBuyCurve{value: 11.11 ether}(token, r, m, 100, DL); // graduates on leg 0
        assertTrue(pad.getLaunch(token).graduated);

        uint256 fr0 = weth.balanceOf(feeRecipient);
        address late = address(0x1A7E);
        vm.deal(late, 2.02 ether);
        (r, m) = _legs(1 ether, 0.5 ether, 0.5 ether);
        vm.prank(late);
        bundler.bundleBuyCurve{value: 2.02 ether}(token, r, m, 100, DL);
        assertEq(late.balance, 2.02 ether, "everything came back");
        assertEq(weth.balanceOf(feeRecipient), fr0, "no fee on a bundle that bought nothing");
        _assertEmpty(token);
    }

    /// The bundler only accepts native from the wrapped native (its own unwraps).
    function test_bundler_refuses_stray_native() public {
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(bundler).call{value: 1}("");
        assertFalse(ok, "a stray native transfer is refused");
    }

    receive() external payable {}
}
