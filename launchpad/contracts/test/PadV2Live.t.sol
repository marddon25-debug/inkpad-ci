// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// The atomic path against the pad that is ACTUALLY DEPLOYED on Arc, not a fresh one built
/// inside the test. ArcAtomicLaunch proves the design; this proves the bytecode strangers
/// will trade against. USDC is etched with a 6-dp mock because Arc's real USDC delegates to
/// native precompiles (0xef) that anvil cannot execute - so this proves the pad, the router
/// and the real v3 factory, and cannot prove Arc's USDC.
contract PadV2LiveTest is Test {
    Launchpad constant PAD = Launchpad(0x059A7842fa9a7167b9a4488be93DCf563c7aa897);
    LaunchRouter constant ROUTER = LaunchRouter(0x4888f5D9546C886d534327D0ac5d25Adc9A0FB46);
    TimelockLocker constant LOCKER = TimelockLocker(0xBAc9DfdC00DF1Ba545ade50A1169aAB288297323);
    address constant USDC = 0x3600000000000000000000000000000000000000;
    uint256 constant DL = type(uint256).max;
    address creator = address(0xC12A7);
    address sniper = address(0x5417E2);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042 && address(PAD).code.length > 0;
        if (!onArc) return;
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(USDC, address(impl).code);
    }

    function _p(uint16 tax, uint16 lt, uint32 w) internal pure returns (Launchpad.LaunchParams memory) {
        return Launchpad.LaunchParams(
            "Pad Atomic", "ATOMIC", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
            tax, Launchpad.LpMode.LOCK, lt, w, address(0), 0, 0, 0, address(0)
        );
    }

    function test_liveV2_atomicLaunchAndBuy_thenFullExit() public {
        if (!onArc) { console2.log("skipped: not forked onto Arc with pad v2"); return; }
        assertEq(address(PAD.base()), USDC);
        assertEq(address(PAD.router()), address(ROUTER));
        assertFalse(PAD.BASE_IS_18());
        assertEq(PAD.tradeFeeBps(), 10, "pad v2 platform fee stays 0.1%");

        uint256 spend = 5e6;
        MockERC20(USDC).mint(creator, 100e6);
        vm.startPrank(creator);
        IERC20(USDC).approve(address(PAD), type(uint256).max);
        (address token, uint256 bought) = PAD.launchAndBuyV3(_p(0, 0, 0), spend, 1, DL);
        vm.stopPrank();
        assertGt(bought, 0, "atomic opening buy filled nothing on the LIVE pad");
        assertEq(IERC20(token).balanceOf(creator), bought);

        // creator-of-record survives the atomic path
        (,,, address beneficiary,,,) = LOCKER.positionOf(token);
        assertEq(beneficiary, creator, "locked LP must belong to the caller");

        uint256 usdcBefore = IERC20(USDC).balanceOf(creator);
        vm.startPrank(creator);
        IERC20(token).approve(address(ROUTER), type(uint256).max);
        ROUTER.sell(token, bought, 0, creator, DL);
        vm.stopPrank();
        uint256 back = IERC20(USDC).balanceOf(creator) - usdcBefore;

        uint256 bps = (back * 10000) / spend;
        console2.log("LIVE pad v2 atomic - spend (6dp)   ", spend);
        console2.log("LIVE pad v2 atomic - returned (6dp)", back);
        console2.log("LIVE pad v2 atomic - bps           ", bps);
        assertGt(bps, 8500, "first buyer must recover most of principal on the live pad v2");
        assertLt(bps, 10000, "and must not profit with no price movement");
    }

    function test_liveV2_creatorExemptFromOwnAntiSnipeTax() public {
        if (!onArc) return;
        MockERC20(USDC).mint(creator, 100e6);
        vm.startPrank(creator);
        IERC20(USDC).approve(address(PAD), type(uint256).max);
        (address token, uint256 got) = PAD.launchAndBuyV3(_p(100, 3000, 600), 5e6, 1, DL);
        vm.stopPrank();

        MockERC20(USDC).mint(sniper, 100e6);
        vm.startPrank(sniper);
        IERC20(USDC).approve(address(ROUTER), type(uint256).max);
        uint256 sniped = ROUTER.buy(token, 5e6, 0, sniper, DL);
        vm.stopPrank();

        console2.log("LIVE pad v2 - creator got", got);
        console2.log("LIVE pad v2 - sniper  got", sniped);
        assertLt(sniped, got, "a sniper in the launch window must do worse than the exempt creator");
        assertFalse(LaunchToken(token).taxExempt(creator), "exemption must not persist");
    }

    function test_liveV2_zeroFloorRefused() public {
        if (!onArc) return;
        MockERC20(USDC).mint(creator, 100e6);
        vm.startPrank(creator);
        IERC20(USDC).approve(address(PAD), type(uint256).max);
        vm.expectRevert(Launchpad.NoFloor.selector);
        PAD.launchAndBuyV3(_p(0, 0, 0), 5e6, 0, DL);
        vm.stopPrank();
    }
}
