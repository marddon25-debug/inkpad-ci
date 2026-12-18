// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// EVERY SWAP DIRECTION through the DEPLOYED ArcSwapRouter (0xd3cC2Eb4…), against the real
/// Arc v3 factory.
///
/// The live POOLS cannot be used here: Arc USDC delegates to native precompiles anvil cannot
/// execute, so USDC must be etched with a mock - and an etch keeps the old storage, so a real
/// pool's USDC balance would read as zero. Pools are therefore created ON the fork, where the
/// mock is consistent end to end. What this proves is the ROUTER's behaviour against real
/// Uniswap code; what it cannot prove is Circle's USDC.
contract ArcSwapLiveTest is Test {
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    ArcSwapRouter constant DEX = ArcSwapRouter(0xd3cC2Eb49a5bD3498E16458662394268bd865411);
    uint256 constant DL = type(uint256).max;

    Launchpad pad;
    LaunchRouter router;
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042 && address(DEX).code.length > 0;
        if (!onArc) return;
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code);
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, address(0xFEE), 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    /// MEME caps tax at 2% and UTILITY at 6%, so a 5% token - which is what is live on Arc -
    /// must launch as UTILITY or the pad reverts TaxCap() before any swap is reached.
    function _launch(uint16 tax) internal returns (address token) {
        Launchpad.Category cat = tax > 200 ? Launchpad.Category.UTILITY : Launchpad.Category.MEME;
        MockERC20(ARC_USDC).mint(creator, 100_000e6);
        vm.startPrank(creator);
        IERC20(ARC_USDC).approve(address(pad), type(uint256).max);
        (token,) = pad.launchAt(
            Launchpad.LaunchParams("Sw", "SW", "u", Launchpad.Mode.V3LP, cat,
                tax, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)),
            5_000, 0, 2_000e6, 1, DL
        );
        vm.stopPrank();
    }

    function _swap(address who, address tin, address tout, uint256 amt, uint256 floor) internal returns (uint256) {
        vm.startPrank(who);
        IERC20(tin).approve(address(DEX), type(uint256).max);
        uint256 out = DEX.swap(tin, tout, 3000, amt, floor, who, DL);
        vm.stopPrank();
        return out;
    }

    /// The live router's immutables are what the app assumes.
    function test_liveRouterConfig() public {
        if (!onArc) return;
        assertEq(address(DEX.factory()), ARC_V3_FACTORY);
        assertEq(DEX.feeBps(), 50);
        assertEq(DEX.MAX_FEE_BPS(), 100);
    }

    /// BUY a taxed token. The floor must be built from the NET, which is what broke in prod.
    function test_buyTaxedToken_floorMustAccountForTheTax() public {
        if (!onArc) return;
        address token = _launch(500); // 5%
        MockERC20(ARC_USDC).mint(alice, 1_000e6);

        uint256 got = _swap(alice, ARC_USDC, token, 100e6, 1);
        assertGt(got, 0, "buy filled nothing");
        assertEq(IERC20(token).balanceOf(alice), got, "router's measured output is what landed");

        // A floor built from the POOL's output (ignoring the 5% tax) is unreachable - this is
        // exactly the production revert, reproduced.
        uint256 poolOut = (got * 10000) / 9500;
        MockERC20(ARC_USDC).mint(alice, 1_000e6);
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(DEX), type(uint256).max);
        vm.expectRevert(ArcSwapRouter.Slippage.selector);
        DEX.swap(ARC_USDC, token, 3000, 100e6, (poolOut * 9800) / 10000, alice, DL);
        vm.stopPrank();
        console2.log("buy net of 5% tax:", got);
    }

    /// SELL the same taxed token back.
    function test_sellTaxedToken() public {
        if (!onArc) return;
        address token = _launch(500);
        MockERC20(ARC_USDC).mint(alice, 1_000e6);
        uint256 bought = _swap(alice, ARC_USDC, token, 100e6, 1);

        uint256 before = IERC20(ARC_USDC).balanceOf(alice);
        uint256 back = _swap(alice, token, ARC_USDC, bought, 1);
        assertGt(back, 0, "SELL RETURNED NOTHING");
        assertEq(IERC20(ARC_USDC).balanceOf(alice) - before, back, "measured output is what landed");
        assertEq(IERC20(token).balanceOf(alice), 0, "whole position left the wallet");
        console2.log("sell returned (6dp):", back);
    }

    /// An UNTAXED token must round-trip near the pool fee, both ways.
    function test_untaxedTokenRoundTrip() public {
        if (!onArc) return;
        address token = _launch(0);
        MockERC20(ARC_USDC).mint(alice, 10_000e6);
        uint256 spend = 100e6;
        uint256 bought = _swap(alice, ARC_USDC, token, spend, 1);
        uint256 before = IERC20(ARC_USDC).balanceOf(alice);
        uint256 back = _swap(alice, token, ARC_USDC, bought, 1);
        uint256 bps = (back * 10000) / spend;
        console2.log("untaxed round trip bps:", bps);
        assertGt(bps, 8000, "untaxed round trip lost too much");
        assertLt(bps, 10000, "cannot profit with no price move");
        assertEq(IERC20(ARC_USDC).balanceOf(alice) - before, back);
    }

    function test_zeroFloorRefused() public {
        if (!onArc) return;
        address token = _launch(0);
        MockERC20(ARC_USDC).mint(alice, 100e6);
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(DEX), type(uint256).max);
        vm.expectRevert(ArcSwapRouter.NoFloor.selector);
        DEX.swap(ARC_USDC, token, 3000, 10e6, 0, alice, DL);
        vm.stopPrank();
    }

    function test_unknownPoolRefused() public {
        if (!onArc) return;
        vm.expectRevert(ArcSwapRouter.NoPool.selector);
        DEX.swap(ARC_USDC, address(0xBEEF), 3000, 1e6, 1, address(this), DL);
    }

    function test_sameTokenRefused() public {
        if (!onArc) return;
        vm.expectRevert(ArcSwapRouter.SameToken.selector);
        DEX.swap(ARC_USDC, ARC_USDC, 3000, 1e6, 1, address(this), DL);
    }

    function test_expiredDeadlineRefused() public {
        if (!onArc) return;
        address token = _launch(0);
        vm.expectRevert(ArcSwapRouter.Expired.selector);
        DEX.swap(ARC_USDC, token, 3000, 1e6, 1, address(this), block.timestamp - 1);
    }

    /// The router must never keep anything. It is stateless by design and has no sweep.
    function test_routerKeepsNothing() public {
        if (!onArc) return;
        address token = _launch(500);
        MockERC20(ARC_USDC).mint(alice, 1_000e6);
        uint256 got = _swap(alice, ARC_USDC, token, 100e6, 1);
        _swap(alice, token, ARC_USDC, got, 1);
        assertEq(IERC20(ARC_USDC).balanceOf(address(DEX)), 0, "router kept quote");
        assertEq(IERC20(token).balanceOf(address(DEX)), 0, "router kept tokens");
    }
}
