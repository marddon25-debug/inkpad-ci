// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {BlocklistToken} from "./BlocklistedFeeRecipients.t.sol";

/// PadFeeRouter's v3 path (a live pad's LaunchRouter): the app fee is exact on both legs, min-out is on the NET,
/// the router pulls exactly `amountIn`, holds nothing afterwards, and a blocklisted fee wallet is escrowed.
contract PadFeeRouterV3PathTest is Test {
    Launchpad pad;
    LaunchRouter router;
    PadFeeRouter fr;
    BlocklistToken usd;
    address feeRecipient = address(0xFEE);
    address appFeeTo = address(0xA99);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    uint256 constant DL = type(uint256).max;

    function setUp() public {
        IUniswapV3Factory factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        WETH9 weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        usd = new BlocklistToken();
        address[] memory q = new address[](1);
        q[0] = address(usd);
        uint256[] memory u = new uint256[](1);
        u[0] = 1e6;
        pad.setQuotes(q, true, u);
        fr = new PadFeeRouter(appFeeTo, 30);
    }

    function _launch() internal returns (address token) {
        Launchpad.LaunchParams memory p;
        p.name = "Route";
        p.symbol = "RTE";
        p.mode = Launchpad.Mode.V3LP;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = 300;
        p.lpMode = Launchpad.LpMode.LOCK;
        p.quote = address(usd);
        vm.prank(creator);
        (token,) = pad.launchAt(p, 5000, 0, 0, 0, DL);
    }

    function test_v3Buy_v3Sell_appFeeExact_netMinOut_noCustody() public {
        address token = _launch();
        usd.mint(alice, 1_000e6);
        vm.startPrank(alice);
        usd.approve(address(fr), type(uint256).max);
        uint256 a0 = usd.balanceOf(alice);
        uint256 out = fr.v3Buy(address(router), token, 1_000e6, 1, alice, DL);
        assertEq(a0 - usd.balanceOf(alice), 1_000e6, "pulled exactly amountIn");
        assertEq(usd.balanceOf(appFeeTo), 3e6, "30 bps off the input");
        assertEq(IERC20(token).balanceOf(alice), out);
        assertGt(out, 0);

        IERC20(token).approve(address(fr), type(uint256).max);
        uint256 sellIn = out / 2;
        uint256 snap = vm.snapshotState();
        IERC20(token).approve(address(router), sellIn);
        uint256 gross = router.sell(token, sellIn, 0, alice, DL); // the LaunchRouter alone
        vm.revertToState(snap);
        uint256 fee = (gross * 30) / 10_000;
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        fr.v3Sell(address(router), token, sellIn, gross - fee + 1, alice, DL);
        uint256 u0 = usd.balanceOf(alice);
        uint256 net = fr.v3Sell(address(router), token, sellIn, gross - fee, alice, DL);
        vm.stopPrank();
        assertEq(net, gross - fee);
        assertEq(usd.balanceOf(alice) - u0, net);
        assertEq(usd.balanceOf(appFeeTo), 3e6 + fee, "30 bps off the proceeds");
        assertEq(usd.balanceOf(address(fr)), 0, "router holds no USDC");
        assertEq(IERC20(token).balanceOf(address(fr)), 0, "router holds no tokens");
        assertEq(fr.appFeesTaken(address(usd)), 3e6 + fee);
    }

    function test_v3_blocklistedAppFeeWallet_escrows_tradeLands() public {
        address token = _launch();
        usd.setBlocked(appFeeTo, true);
        usd.mint(alice, 1_000e6);
        vm.startPrank(alice);
        usd.approve(address(fr), type(uint256).max);
        uint256 out = fr.v3Buy(address(router), token, 1_000e6, 1, alice, DL);
        IERC20(token).approve(address(fr), type(uint256).max);
        uint256 net = fr.v3Sell(address(router), token, out, 1, alice, DL);
        vm.stopPrank();
        assertGt(net, 0);
        uint256 esc = fr.escrowedFee(address(usd));
        assertEq(usd.balanceOf(address(fr)), esc, "only the escrow stays in the router");
        assertEq(fr.escrowedOf(appFeeTo, address(usd)), esc);
        usd.setBlocked(appFeeTo, false);
        fr.claimEscrow(address(usd));
        assertEq(usd.balanceOf(appFeeTo), esc);
    }
}
