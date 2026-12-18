// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";
import {IUniswapV2Factory} from "../src/v2/interfaces/IUniswapV2.sol";

interface IWMON {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
}

/// @notice Proves script/MonadToUniswapV2.s.sol against real Monad Uniswap v2 on a fork:
/// rewires the curve onto Uniswap v2, stands up the dividend venue there, and sees a curve
/// graduate onto a real Uniswap v2 PAIR. No PancakeSwap anywhere.
contract MonadUniV2VenueTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant UNI_V2_FACTORY = 0x182a927119D56008d921126764bF884221b10f59;
    address constant UNI_V2_ROUTER = 0x4B2ab38DBF28D31D467aA8993f6c2585981D6804;
    address constant VAULT_FACTORY = 0x57eE13493991b1C83F89C84aB85A491ccCEDb451;
    address constant WMON = 0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A;
    address constant USDC = 0x754704Bc059F8C67012fEd69BC8A327a5aafb603;
    uint256 constant GRAD_LP_SUPPLY = 200_000_000 ether;

    Launchpad pad;
    address admin;
    address alice = address(0xA11CE);
    bool onMonad;

    function setUp() public {
        onMonad = block.chainid == 143;
        if (!onMonad) return;
        pad = Launchpad(PAD);
        admin = pad.admin();
    }

    function _wmonTo(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWMON(WMON).deposit{value: amt}();
    }

    function test_monad_curve_and_dividends_on_uniswap_v2() public {
        if (!onMonad) return;

        vm.startPrank(admin);
        CurveGraduator grad = new CurveGraduator(PAD, UNI_V2_FACTORY, GRAD_LP_SUPPLY, admin);
        pad.setGraduator(address(grad));
        V2Launcher launcher = new V2Launcher(UNI_V2_FACTORY, admin, 10, VAULT_FACTORY, admin);
        launcher.setQuote(USDC, true, 100e6, 0);
        V2DividendRouter router = new V2DividendRouter(address(launcher), UNI_V2_ROUTER);
        vm.stopPrank();

        assertEq(pad.graduator(), address(grad), "graduator rewired to Uniswap v2");
        assertEq(address(grad.factory()), UNI_V2_FACTORY, "graduator on Uniswap v2 factory");
        assertEq(address(launcher.factory()), UNI_V2_FACTORY, "launcher on Uniswap v2 factory");
        assertEq(address(router.launcher()), address(launcher), "dividend router wired to the launcher");

        // A curve now graduates onto a REAL Uniswap v2 pair.
        vm.prank(alice);
        address token = pad.launch(
            Launchpad.LaunchParams("MonadUni", "MUNI", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME, 100, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0))
        );
        assertTrue(pad.getLaunch(token).gradV2, "curve records the v2 venue");
        _wmonTo(alice, 12 ether);
        vm.startPrank(alice);
        IWMON(WMON).approve(PAD, type(uint256).max);
        pad.buy(token, 10 ether, 0, DL);
        vm.stopPrank();
        assertTrue(pad.getLaunch(token).graduated, "curve graduated");
        address pair = IUniswapV2Factory(UNI_V2_FACTORY).getPair(token, WMON);
        assertTrue(pair != address(0) && pair.code.length > 0, "graduated onto a real Uniswap v2 pair");
        console2.log("graduated Uniswap v2 pair", pair);
    }
}
