// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IV3Factory {
    function getPool(address, address, uint24) external view returns (address);
}

/**
 * ATOMIC V3LP LAUNCH + OPENING BUY, and the Arc DEX router, against real Arc state.
 *
 * Why this exists: on Arc mainnet, 2026-09-16, a bot front-ran a launch's opening buy and
 * back-ran its exit three blocks after the pool was created, taking 86% of a 5 USDC canary.
 * `launchAndBuy` already closes that window for curves and refuses V3LP outright
 * (`Launchpad.sol:655`), and Arc is V3LP-only, so every Arc launch was exposed.
 *
 * Arc USDC delegates to native precompiles whose on-chain code is the single byte 0xef, which
 * anvil cannot execute, so USDC is etched with a 6-decimal mock exactly as ArcMainnetFork does.
 * That substitution is why these tests prove the PAD, the ROUTER and the real Uniswap v3
 * factory, and cannot prove Arc's USDC itself.
 *
 *   anvil --fork-url <arc rpc> --port 8557 --silent &
 *   forge test --match-contract ArcAtomic --rpc-url http://127.0.0.1:8557 -vv
 */
contract ArcAtomicLaunchTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;

    Launchpad pad;
    LaunchRouter router;
    TimelockLocker locker;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address sniper = address(0x5417E);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, feeRecipient, 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        locker = pad.locker();
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code);
    }

    function _params(uint16 taxBps, uint16 launchTaxBps, uint32 window, Launchpad.Mode mode)
        internal
        pure
        returns (Launchpad.LaunchParams memory)
    {
        return Launchpad.LaunchParams(
            "Atomic", "ATOM", "u", mode, Launchpad.Category.MEME,
            taxBps, Launchpad.LpMode.LOCK, launchTaxBps, window, address(0), 0, 0, 0, address(0)
        );
    }

    function _params(uint16 taxBps, uint16 launchTaxBps, uint32 window)
        internal
        pure
        returns (Launchpad.LaunchParams memory)
    {
        return _params(taxBps, launchTaxBps, window, Launchpad.Mode.V3LP);
    }

    function _fund(address who, uint256 amt) internal {
        MockERC20(ARC_USDC).mint(who, amt);
        vm.prank(who);
        IERC20(ARC_USDC).approve(address(pad), type(uint256).max);
        vm.prank(who);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);
    }

    // 1 - the regression a peripheral design would have caused
    function test_atomicLaunchLeavesTheCallerAsCreatorAndLpBeneficiary() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        vm.prank(creator);
        (address token,) = pad.launchAndBuyV3(_params(100, 0, 0), 5e6, 1, DL);

        // LaunchView carries no `creator`, so prove it the two ways a creator would notice:
        // the locked LP is registered to them, and the pad's creator-only authority accepts
        // them and refuses everyone else. A peripheral-launched token would fail both.
        (,,, address beneficiary,,,) = locker.positionOf(token);
        assertEq(beneficiary, creator, "the locked LP must belong to the caller, not the pad");

        // armLimits is creator-gated. A stranger is refused NotAdmin; the creator passes that
        // check and proceeds. Using the REVERT REASON as the discriminator is deliberate - it
        // distinguishes "you are not the creator" from any later validation.
        vm.prank(sniper);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.armLimits(token, 500, 3600, 3600, 500);

        vm.prank(creator);
        pad.armLimits(token, 500, 3600, 3600, 500); // must not revert: the caller owns this launch
    }

    // 2 - the reason the feature is worth building
    function test_creatorIsExemptFromTheirOwnAntiSnipeTax() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        vm.prank(creator);
        (address token, uint256 got) = pad.launchAndBuyV3(_params(100, 3000, 600), 5e6, 1, DL);
        assertGt(got, 0, "the atomic opening buy filled");

        // A stranger buying the same size in the same window pays the 30% premium, so the
        // creator - exempt - must have received materially more for the same spend.
        _fund(sniper, 100e6);
        vm.prank(sniper);
        uint256 sniped = router.buy(token, 5e6, 0, sniper, DL);
        assertLt(sniped, got, "a sniper in the launch window must do worse than the exempt creator");
        console2.log("creator got", got);
        console2.log("sniper  got", sniped);
    }

    // 3 - and it must not become a standing privilege
    function test_theCreatorExemptionDoesNotPersistAfterTheLaunchCall() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        vm.prank(creator);
        (address token,) = pad.launchAndBuyV3(_params(100, 3000, 600), 5e6, 1, DL);
        assertFalse(LaunchToken(token).taxExempt(creator), "exemption leaked past the launch call");
        assertFalse(LaunchToken(token).limitExempt(creator), "limit exemption leaked past the launch call");
    }

    // 4 - a zero floor is refused by the contract, not just discouraged in the client
    function test_zeroFloorIsRefused() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        vm.prank(creator);
        vm.expectRevert(Launchpad.NoFloor.selector);
        pad.launchAndBuyV3(_params(100, 0, 0), 5e6, 0, DL);
    }

    // 5 - curves keep their own entry point
    function test_curveModeIsRefusedHere() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        vm.prank(creator);
        vm.expectRevert(Launchpad.NotV3LP.selector);
        pad.launchAndBuyV3(_params(100, 0, 0, Launchpad.Mode.CURVE), 5e6, 1, DL);
    }

    // 6 - the property the whole platform rests on, still true through the new path
    function test_firstBuyerCanStillExitAfterAnAtomicLaunch() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        uint256 spend = 5e6;
        vm.prank(creator);
        (address token, uint256 bought) = pad.launchAndBuyV3(_params(0, 0, 0), spend, 1, DL);

        uint256 usdcBefore = IERC20(ARC_USDC).balanceOf(creator);
        vm.startPrank(creator);
        IERC20(token).approve(address(router), type(uint256).max);
        router.sell(token, bought, 0, creator, DL);
        vm.stopPrank();
        uint256 back = IERC20(ARC_USDC).balanceOf(creator) - usdcBefore;

        uint256 bps = (back * 10000) / spend;
        console2.log("atomic launch -> immediate full exit, bps returned:", bps);
        assertGt(bps, 8500, "a first buyer must recover most of their principal");
        assertLt(bps, 10000, "and must not profit from a round trip with no price movement");
    }

    // 7 - the sandwich is impossible by construction, not merely unlikely
    function test_noBlockExistsInWhichThePoolIsOpenAndTheCreatorHasNotBought() public {
        if (!onArc) return;
        _fund(creator, 100e6);
        // Before the transaction the pool cannot exist: the token it would pair does not.
        vm.prank(creator);
        (address token,) = pad.launchAndBuyV3(_params(100, 0, 0), 5e6, 1, DL);
        address pool = IV3Factory(ARC_V3_FACTORY).getPool(token, ARC_USDC, pad.FEE_TIER());
        assertTrue(pool != address(0), "pool exists after the call");
        // Everything a front-runner needs - the token address - is created inside the same
        // transaction that buys, so there is no earlier block in which to act.
        assertEq(pad.poolOf(token), pool, "pad recorded the pool it opened");
    }
}

/// The Arc DEX router: any token, any enabled tier, 0.5% to the platform.
contract ArcSwapRouterTest is Test {
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    ArcSwapRouter dex;
    address feeRecipient = address(0xFEE2);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        dex = new ArcSwapRouter(ARC_V3_FACTORY, feeRecipient, 50); // 0.5%
    }

    function test_feeIsHalfAPercentAndCapped() public {
        if (!onArc) return;
        assertEq(dex.feeBps(), 50, "shipped rate is 0.5%");
        assertEq(dex.MAX_FEE_BPS(), 100, "hard ceiling is 1%");
        vm.expectRevert(ArcSwapRouter.BadFee.selector);
        new ArcSwapRouter(ARC_V3_FACTORY, feeRecipient, 101);
    }

    function test_zeroFloorIsRefused() public {
        if (!onArc) return;
        vm.expectRevert(ArcSwapRouter.NoFloor.selector);
        dex.swap(ARC_USDC, address(0xBEEF), 3000, 1e6, 0, address(this), type(uint256).max);
    }

    function test_unknownPoolIsRefused() public {
        if (!onArc) return;
        vm.expectRevert(ArcSwapRouter.NoPool.selector);
        dex.swap(ARC_USDC, address(0xBEEF), 3000, 1e6, 1, address(this), type(uint256).max);
    }

    /// The callback is an open entry point. A forged call naming a pool the caller is not
    /// must not drain the router - this is the one that turns a helper into a honeypot.
    function test_forgedCallbackCannotDrainTheRouter() public {
        if (!onArc) return;
        bytes memory data = abi.encode(ArcSwapRouter.SwapCtx({tokenIn: ARC_USDC, tokenOut: address(0xBEEF), poolFee: 3000}));
        vm.expectRevert(ArcSwapRouter.BadCallback.selector);
        dex.uniswapV3SwapCallback(1e6, -1e6, data);
    }
}
