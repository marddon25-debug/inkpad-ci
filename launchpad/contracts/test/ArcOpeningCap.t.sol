// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// THE OPENING MARKET CAP, and the allowlist, against real Arc.
///
/// Measured on Arc mainnet before this change: a launch opened at a $2.23 fully-diluted cap
/// and ONE USDC bought 44.9% of the supply. That is the bug these tests exist to keep dead.
contract ArcOpeningCapTest is Test {
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000e18;

    Launchpad pad;
    LaunchRouter router;
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address mallory = address(0xBAD);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, address(0xFEE), 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code);
    }

    function _p() internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "Cap", "CAP", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
            0, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
        );
    }

    function _fund(address who, uint256 amt) internal {
        MockERC20(ARC_USDC).mint(who, amt);
        vm.prank(who);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);
        vm.prank(who);
        IERC20(ARC_USDC).approve(address(pad), type(uint256).max);
    }

    /// The regression, stated as the number a trader would notice.
    function test_oneDollarNoLongerBuysHalfTheSupply() public {
        if (!onArc) return;
        vm.prank(creator);
        address token = pad.launch(_p());
        _fund(alice, 1_000e6);
        vm.prank(alice);
        uint256 got = router.buy(token, 1e6, 0, alice, DL); // exactly 1 USDC
        uint256 pctOfSupplyBps = (got * 10000) / SUPPLY;
        console2.log("1 USDC bought, bps of supply:", pctOfSupplyBps);
        assertLt(pctOfSupplyBps, 100, "1 USDC must buy well under 1% of supply");
        assertGt(got, 0, "and must still buy something");
    }

    function test_defaultOpeningCapIsAboutFiveThousand() public {
        if (!onArc) return;
        vm.prank(creator);
        address token = pad.launch(_p());
        _fund(alice, 10_000e6);
        vm.prank(alice);
        uint256 got = router.buy(token, 100e6, 0, alice, DL);
        // price per token, in 6-dp USDC, implied by this fill
        uint256 fdv6 = (100e6 * SUPPLY) / got; // USDC (6dp) to buy the whole supply at this fill
        console2.log("implied FDV, 6dp USDC:", fdv6);
        assertGt(fdv6, 3_000e6, "opening cap far too low");
        assertLt(fdv6, 20_000e6, "opening cap far too high");
    }

    function test_creatorCanChooseTheOpeningCap() public {
        if (!onArc) return;
        _fund(creator, 1_000e6);
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(), 50_000, 0, 0, 0, DL);
        _fund(alice, 10_000e6);
        vm.prank(alice);
        uint256 got = router.buy(token, 100e6, 0, alice, DL);
        uint256 fdv6 = (100e6 * SUPPLY) / got;
        console2.log("chosen 50,000 -> implied FDV, 6dp USDC:", fdv6);
        assertGt(fdv6, 30_000e6, "chosen cap not honoured");
    }

    function test_openingCapIsBounded() public {
        if (!onArc) return;
        vm.startPrank(creator);
        vm.expectRevert(Launchpad.BadMcap.selector);
        pad.launchAt(_p(), 1, 0, 0, 0, DL); // below MIN_OPEN_MCAP - the old broken value
        vm.expectRevert(Launchpad.BadMcap.selector);
        pad.launchAt(_p(), 100_000_000, 0, 0, 0, DL);
        vm.stopPrank();
    }

    function test_allowlistGatesBuyingButNeverSelling() public {
        if (!onArc) return;
        _fund(creator, 10_000e6);
        vm.prank(creator);
        (address token, uint256 creatorGot) = pad.launchAt(_p(), 5_000, 600, 200e6, 1, DL);
        assertGt(creatorGot, 0, "creator's own opening buy must pass its own allowlist");

        // a stranger cannot buy inside the window
        // The buy REVERTS, but not with our selector: the pool pays the buyer by calling
        // `transfer` on the token, our `NotAllowlisted` unwinds inside that call, and Uniswap
        // v3 reports its own "TF" (transfer failed). That is the pool's surface, not ours, and
        // it is why the app must pre-check the allowlist and say something a person can act on
        // rather than letting "TF" reach them.
        _fund(mallory, 1_000e6);
        vm.prank(mallory);
        vm.expectRevert(bytes("TF"));
        router.buy(token, 10e6, 0, mallory, DL);

        // an allowlisted wallet can
        address[] memory who = new address[](1);
        who[0] = alice;
        vm.prank(creator);
        pad.setAllowlisted(token, who, true);
        _fund(alice, 1_000e6);
        vm.prank(alice);
        assertGt(router.buy(token, 10e6, 0, alice, DL), 0, "allowlisted buy must pass");

        // and SELLING is never gated - a window you cannot exit is a honeypot
        vm.startPrank(creator);
        IERC20(token).approve(address(router), type(uint256).max);
        assertGt(router.sell(token, creatorGot / 2, 0, creator, DL), 0, "selling must never be gated");
        vm.stopPrank();

        // after the window everyone can buy
        vm.warp(block.timestamp + 601);
        vm.prank(mallory);
        assertGt(router.buy(token, 10e6, 0, mallory, DL), 0, "window must expire");
    }

    function test_allowlistCannotBeExtendedOnlyEndedEarly() public {
        if (!onArc) return;
        _fund(creator, 10_000e6);
        vm.prank(creator);
        (address token,) = pad.launchAt(_p(), 5_000, 600, 0, 0, DL);
        uint64 armed = LaunchToken(token).allowlistUntil();

        vm.prank(creator);
        pad.endAllowlist(token);
        assertLt(LaunchToken(token).allowlistUntil(), armed, "ending must shorten the window");

        // no path re-opens it
        vm.prank(creator);
        vm.expectRevert(bytes("token: window over"));
        pad.endAllowlist(token);
    }

    function test_windowIsCapped() public {
        if (!onArc) return;
        vm.prank(creator);
        vm.expectRevert(Launchpad.BadWindow.selector);
        pad.launchAt(_p(), 5_000, 2 hours, 0, 0, DL);
    }
}
