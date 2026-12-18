// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";

/// @notice LOCAL MOCK-QUOTE evidence only. Uses real V3 core and unmodified launch contracts,
/// but the Arc USDC address has an ordinary 6-decimal MockERC20 and time advances by vm.warp.
/// It is NOT real-node proof of a matured 90-day lock or Arc's native USDC integration.
contract ArcV3LifecycleAdversarialTest is Test {
    address private constant USDC = 0x3600000000000000000000000000000000000000;
    address private constant CREATOR = address(0xC0FFEE);
    address private constant TRADER = address(0xA11CE);
    address private constant BENEFICIARY = address(0xB0B);
    address private constant PLATFORM = address(0xFEE);
    address private constant STRANGER = address(0xBAD);
    address private constant NEXT_OWNER = address(0xACE);

    IERC20 private quote;
    IUniswapV3Factory private factory;
    ArcV3Launcher private launcher;
    LaunchRouter private router;
    TimelockLocker private locker;

    struct PositionState {
        uint128 liquidity;
        uint128 owed0;
        uint128 owed1;
        uint256 poolQuote;
        uint256 poolTokens;
        uint256 beneficiaryQuote;
        uint256 beneficiaryTokens;
        uint256 platformQuote;
        uint256 platformTokens;
    }

    function setUp() public {
        vm.chainId(5042);
        vm.warp(1_800_000_000);
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        MockERC20 implementation = new MockERC20("Local mock USD Coin", "USDC", 6, 0);
        vm.etch(USDC, address(implementation).code);
        quote = IERC20(USDC);
        launcher = new ArcV3Launcher(address(factory), USDC, PLATFORM, 100, 100, 0, 5_000);
        router = new LaunchRouter(address(factory), USDC, 10_000, address(launcher));
        launcher.wireRouter(address(router));
        locker = launcher.locker();
        deal(USDC, CREATOR, 10_000e6, true);
        deal(USDC, TRADER, 10_000e6, true);
    }

    function _launch(uint256 opening) private returns (LaunchToken token, IUniswapV3Pool pool) {
        ArcV3Launcher.LaunchParams memory p = ArcV3Launcher.LaunchParams({
            name: "Local V3 lifecycle adversarial",
            symbol: "LOCAL",
            metadataURI: "",
            taxBps: 200,
            launchTaxBps: 3_000,
            launchTaxDuration: 1 hours,
            lpMode: ArcV3Launcher.LpMode.LOCK,
            lockDuration: 90 days,
            startMarketCapUsdc: 3_000e6,
            endMarketCapUsdc: 69_000e6
        });
        vm.startPrank(CREATOR);
        quote.approve(address(launcher), opening);
        (address t, address pAddr,) = launcher.launch(p, opening, 0, block.timestamp + 1 hours);
        vm.stopPrank();
        token = LaunchToken(t);
        pool = IUniswapV3Pool(pAddr);
    }

    function _buy(LaunchToken token, uint256 amount) private returns (uint256 received) {
        vm.startPrank(TRADER);
        quote.approve(address(router), amount);
        received = router.buy(address(token), amount, 1, TRADER, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _sell(LaunchToken token, uint256 amount) private returns (uint256 received) {
        vm.startPrank(TRADER);
        token.approve(address(router), amount);
        received = router.sell(address(token), amount, 1, TRADER, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _activePosition() private returns (LaunchToken token, IUniswapV3Pool pool) {
        (token, pool) = _launch(40e6);
        uint256 received = _buy(token, 10e6);
        _sell(token, received / 2); // fee growth in both currencies, without clearing the sales axis
        vm.prank(CREATOR);
        locker.transferBeneficiary(address(token), BENEFICIARY);
    }

    function _key(LaunchToken token) private view returns (bytes32) {
        ArcV3Launcher.Launch memory info = launcher.getLaunch(address(token));
        return keccak256(abi.encodePacked(address(locker), info.tickLower, info.tickUpper));
    }

    function _state(LaunchToken token, IUniswapV3Pool pool) private view returns (PositionState memory s) {
        (s.liquidity,,, s.owed0, s.owed1) = pool.positions(_key(token));
        s.poolQuote = quote.balanceOf(address(pool));
        s.poolTokens = token.balanceOf(address(pool));
        s.beneficiaryQuote = quote.balanceOf(BENEFICIARY);
        s.beneficiaryTokens = token.balanceOf(BENEFICIARY);
        s.platformQuote = quote.balanceOf(PLATFORM);
        s.platformTokens = token.balanceOf(PLATFORM);
    }

    function _mature(LaunchToken token) private {
        (,, uint64 until,,,) = locker.lockInfo(address(token));
        vm.warp(until); // local-only time advancement, never an RPC block override
    }

    function _map(IUniswapV3Pool pool, LaunchToken token, uint256 a0, uint256 a1)
        private
        view
        returns (uint256 tokens, uint256 usdc)
    {
        return pool.token0() == address(token) ? (a0, a1) : (a1, a0);
    }

    function test_matureOwnerUnlockAtomicallySeparatesUncollectedFeesFromFullPrincipal() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        _mature(token);
        assertGt(token.currentTaxBps(), token.baseTaxBps(), "sales floor retains premium after time expires");
        uint256 checkpoint = vm.snapshotState();
        (uint256 f0, uint256 f1) = locker.collectFees(address(token));
        assertGt(f0, 0);
        assertGt(f1, 0);
        assertTrue(vm.revertToState(checkpoint));
        PositionState memory before = _state(token, pool);
        uint256 oldCreatorTokens = token.balanceOf(CREATOR);
        uint256 oldCreatorQuote = quote.balanceOf(CREATOR);
        (uint256 p0, uint256 p1) = locker.unlock(address(token)); // owner != beneficiary
        (uint256 feeTokens, uint256 feeQuote) = _map(pool, token, f0, f1);
        (uint256 principalTokens, uint256 principalQuote) = _map(pool, token, p0, p1);
        assertGt(principalTokens, 0);
        assertGt(principalQuote, 0);
        assertEq(token.balanceOf(BENEFICIARY) - before.beneficiaryTokens, principalTokens + feeTokens / 2);
        assertEq(quote.balanceOf(BENEFICIARY) - before.beneficiaryQuote, principalQuote + feeQuote / 2);
        assertEq(token.balanceOf(PLATFORM) - before.platformTokens, feeTokens - feeTokens / 2);
        assertEq(quote.balanceOf(PLATFORM) - before.platformQuote, feeQuote - feeQuote / 2);
        assertEq(before.poolTokens - token.balanceOf(address(pool)), principalTokens + feeTokens);
        assertEq(before.poolQuote - quote.balanceOf(address(pool)), principalQuote + feeQuote);
        assertEq(token.balanceOf(CREATOR), oldCreatorTokens, "LP proceeds are not old-creator buy tax");
        assertEq(quote.balanceOf(CREATOR), oldCreatorQuote);
        assertEq(token.balanceOf(address(this)), 0, "owner cannot take the principal");
        assertEq(quote.balanceOf(address(this)), 0);
        assertEq(token.balanceOf(address(locker)), 0);
        assertEq(quote.balanceOf(address(locker)), 0);
        (uint128 liq,,, uint128 owed0, uint128 owed1) = pool.positions(_key(token));
        assertEq(liq, 0);
        assertEq(owed0, 0);
        assertEq(owed1, 0);
        assertFalse(token.taxExempt(BENEFICIARY));
    }

    function test_maturityBoundaryAllowsBeneficiaryButNeverStrangerOrRedirectingOwner() public {
        (LaunchToken token,) = _activePosition();
        (,, uint64 until,,,) = locker.lockInfo(address(token));
        vm.warp(until - 1);
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(address(token));
        vm.warp(until);
        (,,,,, bool unlockable) = locker.lockInfo(address(token));
        assertTrue(unlockable);
        vm.prank(STRANGER);
        vm.expectRevert(bytes("locker: not authorized"));
        locker.unlock(address(token));
        vm.expectRevert(bytes("locker: to is not the beneficiary"));
        locker.unlock(address(token), address(this));
        vm.prank(BENEFICIARY);
        locker.unlock(address(token));
        (,,,, bool withdrawn, bool stillUnlockable) = locker.lockInfo(address(token));
        assertTrue(withdrawn);
        assertFalse(stillUnlockable);
    }

    function test_transferredBeneficiaryExclusivelyControlsPrincipalAndFutureLpFeesNotTokenTreasury() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        vm.expectRevert(bytes("locker: not beneficiary"));
        locker.transferBeneficiary(address(token), address(this));
        vm.prank(CREATOR);
        vm.expectRevert(bytes("locker: not beneficiary"));
        locker.transferBeneficiary(address(token), CREATOR);
        vm.prank(STRANGER);
        vm.expectRevert(bytes("locker: not beneficiary"));
        locker.transferBeneficiary(address(token), STRANGER);
        uint256 creatorBefore = token.balanceOf(CREATOR);
        _buy(token, 5e6);
        assertGt(token.balanceOf(CREATOR), creatorBefore, "trading base-tax treasury remains the original creator");
        assertEq(token.treasury(), CREATOR);
        assertEq(token.balanceOf(BENEFICIARY), 0);
        uint256 outsiderBefore = quote.balanceOf(STRANGER);
        vm.prank(STRANGER);
        locker.collectFees(address(token)); // anyone can trigger only the predetermined payout
        assertGt(token.balanceOf(BENEFICIARY), 0);
        assertGt(quote.balanceOf(BENEFICIARY), 0);
        assertEq(quote.balanceOf(STRANGER), outsiderBefore);
        assertGt(_state(token, pool).liquidity, 0);
        _mature(token);
        vm.prank(CREATOR);
        vm.expectRevert(bytes("locker: not authorized"));
        locker.unlock(address(token));
        vm.prank(BENEFICIARY);
        locker.unlock(address(token));
    }

    /// Renamed and re-aimed: the beneficiary MAY now extend (monotonic, cannot release early),
    /// but still cannot SHORTEN, and extending never buys an early withdrawal. The guard this
    /// test exists for - that no caller can weaken a live lock - is unchanged and asserted
    /// below for both parties.
    function test_ownerAndBeneficiaryMayOnlyExtendNeverShortenOrReleaseEarly() public {
        (LaunchToken token,) = _activePosition();
        (,, uint64 original,,,) = locker.lockInfo(address(token));

        // The beneficiary may extend...
        vm.prank(BENEFICIARY);
        locker.extendLock(address(token), original + 1 days);
        (,, uint64 afterBenef,,,) = locker.lockInfo(address(token));
        assertEq(afterBenef, original + 1 days, "beneficiary extension applied");

        // ...but NOT shorten, and neither may the owner.
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: not later"));
        locker.extendLock(address(token), original);
        vm.expectRevert(bytes("locker: not later"));
        locker.extendLock(address(token), original - 1);

        // Owner extends further still.
        locker.extendLock(address(token), original + 2 days);

        // A stranger has no say.
        vm.prank(address(0xBAD));
        vm.expectRevert(bytes("locker: not owner or beneficiary"));
        locker.extendLock(address(token), original + 3 days);

        // The extensions HELD: the original unlock moment releases nothing.
        vm.warp(original + 1 days);
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: still locked"));
        locker.unlock(address(token));

        vm.warp(original + 2 days);
        vm.prank(BENEFICIARY);
        locker.unlock(address(token));
    }

    function test_twoStepOwnerTransferDoesNotTransferBeneficiaryRights() public {
        (LaunchToken token,) = _activePosition();
        (,, uint64 until,,,) = locker.lockInfo(address(token));
        locker.transferOwnership(NEXT_OWNER);
        // A PENDING owner is not an owner. The revert text changed when extendLock stopped
        // being `onlyOwner` (the beneficiary may extend now), but the rule under test is the
        // same one: proposing ownership grants nothing until it is accepted.
        vm.prank(NEXT_OWNER);
        vm.expectRevert(bytes("locker: not owner or beneficiary"));
        locker.extendLock(address(token), until + 1);
        vm.prank(STRANGER);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, STRANGER));
        locker.acceptOwnership();
        vm.prank(NEXT_OWNER);
        locker.acceptOwnership();
        // And the OLD owner loses the power the moment the new one accepts.
        vm.expectRevert(bytes("locker: not owner or beneficiary"));
        locker.extendLock(address(token), until + 1);
        vm.prank(NEXT_OWNER);
        locker.extendLock(address(token), until + 1);
        vm.prank(NEXT_OWNER);
        vm.expectRevert(bytes("locker: not beneficiary"));
        locker.transferBeneficiary(address(token), NEXT_OWNER);
        (address pool, address beneficiary,,,,) = locker.lockInfo(address(token));
        assertTrue(pool != address(0));
        assertEq(beneficiary, BENEFICIARY);
    }

    function test_repeatedPermissionlessClaimsDoNotDoublePayOrConsumePrincipal() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        uint128 beforeLiq = _state(token, pool).liquidity;
        vm.prank(STRANGER);
        (uint256 first0, uint256 first1) = locker.collectFees(address(token));
        assertGt(first0, 0);
        assertGt(first1, 0);
        PositionState memory settled = _state(token, pool);
        vm.prank(STRANGER);
        (uint256 again0, uint256 again1) = locker.collectFees(address(token));
        assertEq(again0, 0);
        assertEq(again1, 0);
        assertEq(abi.encode(_state(token, pool)), abi.encode(settled));
        _buy(token, 5e6);
        (uint256 next0, uint256 next1) = locker.collectFees(address(token));
        (uint256 newFeeTokens, uint256 newFeeQuote) = _map(pool, token, next0, next1);
        assertEq(newFeeTokens, 0, "new buy charges LP fees only in quote");
        assertGt(newFeeQuote, 0);
        assertEq(_state(token, pool).liquidity, beforeLiq);
        assertEq(quote.balanceOf(address(locker)), 0);
        assertEq(token.balanceOf(address(locker)), 0);
    }

    function test_maturePrincipalPayoutFailureRollsBackFeePayoutsBurnAndWithdrawnFlagThenRetries() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        _mature(token);
        uint256 checkpoint = vm.snapshotState();
        vm.prank(BENEFICIARY);
        (uint256 expected0, uint256 expected1) = locker.unlock(address(token));
        (, uint256 principalQuote) = _map(pool, token, expected0, expected1);
        assertGt(principalQuote, 0);
        assertTrue(vm.revertToState(checkpoint));
        PositionState memory before = _state(token, pool);
        // Local injected transfer failure models a refused principal payout AFTER fees.
        vm.mockCallRevert(
            USDC,
            abi.encodeCall(IERC20.transfer, (BENEFICIARY, principalQuote)),
            abi.encodeWithSignature("Error(string)", "blocked principal")
        );
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("blocked principal"));
        locker.unlock(address(token));
        assertEq(abi.encode(_state(token, pool)), abi.encode(before), "both fee payouts and pool mutation roll back");
        (,,,, bool withdrawn, bool unlockable) = locker.lockInfo(address(token));
        assertFalse(withdrawn);
        assertTrue(unlockable);
        assertEq(quote.balanceOf(address(locker)), 0);
        assertEq(token.balanceOf(address(locker)), 0);
        vm.clearMockedCalls();
        vm.prank(BENEFICIARY);
        (uint256 actual0, uint256 actual1) = locker.unlock(address(token));
        assertEq(actual0, expected0);
        assertEq(actual1, expected1);
        vm.expectRevert(bytes("locker: unknown"));
        locker.collectFees(address(token));
        vm.expectRevert(bytes("locker: unknown"));
        locker.unlock(address(token));
        vm.expectRevert(bytes("locker: unknown"));
        locker.extendLock(address(token), uint64(block.timestamp + 1));
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: unknown"));
        locker.transferBeneficiary(address(token), CREATOR);
    }

    /// pad v3.2 (2026-10-16, Arc audit F-1 class): a REFUSED platform-fee payout no longer rolls the
    /// collection back - that left the fees stuck in the pool for as long as the recipient stayed blocked.
    /// The refused cut is ESCROWED in the locker for its recipient (claimEscrow), the rest is paid, and the
    /// position's liquidity is untouched either way.
    function test_refusedPlatformFeePayoutRollsBackPermissionlessCollect() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        PositionState memory before = _state(token, pool);
        vm.mockCallRevert(
            USDC,
            abi.encodePacked(IERC20.transfer.selector, abi.encode(PLATFORM)),
            abi.encodeWithSignature("Error(string)", "blocked fee")
        );
        vm.prank(STRANGER);
        (uint256 f0, uint256 f1) = locker.collectFees(address(token));
        assertGt(f0 + f1, 0);
        assertGt(locker.escrowedOf(PLATFORM, USDC), 0, "the refused platform cut was not escrowed");
        assertEq(_state(token, pool).liquidity, before.liquidity);
        vm.clearMockedCalls();
        uint256 owed = locker.escrowedOf(PLATFORM, USDC);
        uint256 b0 = IERC20(USDC).balanceOf(PLATFORM);
        locker.claimEscrow(USDC, PLATFORM);
        assertEq(IERC20(USDC).balanceOf(PLATFORM) - b0, owed);
    }

    function test_timeAxisKeepsPremiumAfterVolumeClearsAndDropsAtExactStepBoundaries() public {
        (LaunchToken token,) = _launch(0);
        _buy(token, 100e6);
        assertGe(token.boughtVolume(), token.launchTaxVolume());
        assertEq(token.launchTaxCount(), 0);
        uint256 launched = token.launchTime();
        for (uint256 step = 0; step < 6; step++) {
            vm.warp(launched + step * 600);
            assertEq(token.currentTaxBps(), 3_000 - step * 500);
            vm.warp(launched + (step + 1) * 600 - 1);
            assertEq(token.currentTaxBps(), 3_000 - step * 500);
        }
        vm.warp(launched + 3_600);
        assertEq(token.currentTaxBps(), 200);
        vm.warp(launched + 365 days);
        assertEq(token.currentTaxBps(), 200);
    }

    function test_volumeAxisSurvivesTimeExpiryAndSellsCannotReduceOrClearIt() public {
        (LaunchToken token,) = _launch(0);
        uint256 received = _buy(token, 10e6);
        uint256 volume = token.boughtVolume();
        uint256 window = token.launchTaxVolume();
        assertLt(volume, window);
        vm.warp(uint256(token.launchTime()) + 1 hours);
        uint256 expected = 200 + (2_800 * ((window - volume) * 1e18 / window)) / 1e18;
        assertGt(expected, 200);
        assertEq(token.currentTaxBps(), expected);
        _sell(token, received / 2);
        assertEq(token.boughtVolume(), volume, "sales axis counts only pool buys, not sells");
        assertEq(token.currentTaxBps(), expected);
        _buy(token, 100e6);
        assertGe(token.boughtVolume(), window);
        assertEq(token.currentTaxBps(), 200, "both axes cleared without changing policy");
    }

    function testFuzz_clearedVolumeTimeScheduleNeverIncreasesAndRemainsWithinPublishedBounds(
        uint32 elapsedA,
        uint32 elapsedB
    ) public {
        (LaunchToken token,) = _launch(0);
        _buy(token, 100e6);
        uint256 a = bound(elapsedA, 0, 2 hours);
        uint256 b = bound(elapsedB, a, 2 hours);
        vm.warp(uint256(token.launchTime()) + a);
        uint16 taxA = token.currentTaxBps();
        vm.warp(uint256(token.launchTime()) + b);
        uint16 taxB = token.currentTaxBps();
        assertLe(taxB, taxA);
        assertGe(taxB, 200);
        assertLe(taxA, 3_000);
    }

    /// @notice Regression for reproduced self-beneficiary stranding: the creator could
    /// assign the locker, losing the authority to restore it; unlock then paid the locker.
    function test_selfBeneficiaryRejectedWithoutChangingPermissionsFundsOrPrincipal() public {
        (LaunchToken token, IUniswapV3Pool pool) = _activePosition();
        PositionState memory before = _state(token, pool);
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: self beneficiary"));
        locker.transferBeneficiary(address(token), address(locker));
        vm.prank(BENEFICIARY);
        vm.expectRevert(bytes("locker: zero"));
        locker.transferBeneficiary(address(token), address(0));
        assertEq(abi.encode(_state(token, pool)), abi.encode(before));
        (, address beneficiary,,,,) = locker.lockInfo(address(token));
        assertEq(beneficiary, BENEFICIARY);
        // Other nonzero, non-self transfers remain the beneficiary's choice.
        vm.prank(BENEFICIARY);
        locker.transferBeneficiary(address(token), CREATOR);
        vm.prank(CREATOR);
        locker.transferBeneficiary(address(token), BENEFICIARY);
        _mature(token);
        locker.unlock(address(token));
        assertGt(token.balanceOf(BENEFICIARY), before.beneficiaryTokens);
        assertGt(quote.balanceOf(BENEFICIARY), before.beneficiaryQuote);
        assertEq(token.balanceOf(address(locker)), 0);
        assertEq(quote.balanceOf(address(locker)), 0);
    }
}
