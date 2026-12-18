// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcV4LauncherSplit} from "../src/arc/v2/ArcV4LauncherSplit.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {ArcAllocationVault} from "../src/arc/ArcAllocationVault.sol";
import {TickMath} from "../src/libraries/TickMath.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// No import of src/v4 or lib/v4-core (cancun units): the venue, hook and PoolManager are deployed from
// their artifacts and driven through ABI-identical interfaces, as test/PadV32V4Fork.t.sol does.
//
// Run (cancun EXECUTION for the PoolManager's transient storage):
//   FOUNDRY_PROFILE=execnew forge test --match-contract ArcV4LauncherSplitTest

struct SwapParamsBS {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct ModifyLiquidityParamsBS {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPMS {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(ArcPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function swap(ArcPoolKey memory key, SwapParamsBS memory params, bytes calldata hookData) external returns (int256);
    function modifyLiquidity(ArcPoolKey memory key, ModifyLiquidityParamsBS memory params, bytes calldata hookData)
        external
        returns (int256, int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IVenueTS {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function migrate(address token, uint160 gradSqrt) external returns (uint256, uint256);
    function setFeeRouter(address r) external;
    function feeRouter() external view returns (address);
    function unlockTimeOf(address token) external view returns (uint64);
    function unlockLiquidity(address token) external returns (uint256, uint256);
    function escrowedOf(address who, address currency) external view returns (uint256);
    function redeemUnlocked(address currency, address to) external returns (uint256);
    function sellFor(address token, address payer, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256);
    function feesOf(address token)
        external
        view
        returns (uint256, uint256, uint256, uint256, uint256, uint256, uint256, uint256);
}

interface IHookTS {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function redeemEscrow(address currency, address to) external returns (uint256);
    function escrowedOfAsset(address recipient, address asset) external view returns (uint256);
}

/// Any third-party router: unlock the PoolManager, swap exact-in, settle, take. Nothing of ours.
contract DirectSwapperS {
    IPMS internal immutable pm;

    constructor(IPMS pm_) {
        pm = pm_;
    }

    function swapExactIn(ArcPoolKey memory key, address tin, uint256 amountIn, address to) external returns (uint256 out) {
        IERC20(tin).transferFrom(msg.sender, address(this), amountIn);
        out = abi.decode(pm.unlock(abi.encode(key, tin, amountIn, to)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "pm");
        (ArcPoolKey memory key, address tin, uint256 amountIn, address to) =
            abi.decode(data, (ArcPoolKey, address, uint256, address));
        bool z = key.currency0 == tin;
        int256 d = pm.swap(
            key,
            SwapParamsBS(z, -int256(amountIn), z ? 4295128739 + 1 : 1461446703485210103287273052203988822378723970342 - 1),
            ""
        );
        int128 a0 = int128(d >> 128);
        int128 a1 = int128(d);
        (int128 dIn, int128 dOut) = z ? (a0, a1) : (a1, a0);
        uint256 paid = uint256(int256(-dIn));
        uint256 out = uint256(int256(dOut));
        pm.sync(tin);
        IERC20(tin).transfer(address(pm), paid);
        pm.settle();
        pm.take(z ? key.currency1 : key.currency0, to, out);
        return abi.encode(out);
    }
}

/// Tries to pull liquidity out of a launch's pool: it can only ever touch ITS OWN positions.
contract LpThiefS {
    IPMS internal immutable pm;

    constructor(IPMS pm_) {
        pm = pm_;
    }

    function steal(ArcPoolKey memory key, int24 lo, int24 hi, int256 liq) external {
        pm.unlock(abi.encode(key, lo, hi, liq));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (ArcPoolKey memory key, int24 lo, int24 hi, int256 liq) = abi.decode(data, (ArcPoolKey, int24, int24, int256));
        pm.modifyLiquidity(key, ModifyLiquidityParamsBS(lo, hi, -liq, bytes32(0)), "");
        return "";
    }
}

contract ArcV4LauncherSplitTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant MKT = address(0x3A3A);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant CAROL = address(0xCA201);
    address internal constant TREASURY = address(0xFEE);
    uint256 internal constant SUPPLY = 1_000_000_000 ether;
    uint256 internal constant T0 = 1_790_000_000;

    IPMS internal pm;
    IERC20 internal usdc;
    ArcV4LauncherSplit internal launcher;
    IVenueTS internal venue;
    IHookTS internal hook;
    PadFeeRouter internal router;
    DirectSwapperS internal direct;
    bool internal cancun;

    modifier needsCancun() {
        vm.skip(!cancun);
        _;
    }

    function setUp() public {
        vm.etch(address(0xC4C4), hex"600160005d00");
        (cancun,) = address(0xC4C4).call("");
        if (!cancun) return;
        vm.chainId(5042);
        vm.warp(T0);
        MockERC20 q = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(q).code);
        usdc = IERC20(ARC_USDC);
        pm = IPMS(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this))));
        launcher = new ArcV4LauncherSplit(ARC_USDC, TREASURY, 100, 0, address(new ArcSplitVault()));
        venue = IVenueTS(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        vm.etch(HOOK, deployCode("ArcFeeHook.sol:ArcFeeHook", abi.encode(address(pm), address(venue), TREASURY)).code);
        hook = IHookTS(HOOK);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
        direct = new DirectSwapperS(pm);
        address[5] memory w = [CREATOR, ALICE, BOB, CAROL, MKT];
        for (uint256 i; i < 5; ++i) {
            deal(ARC_USDC, w[i], 100_000e6, true);
        }
    }

    function _p(uint16 h, uint16 c, uint16 m) internal pure returns (ArcV4LauncherSplit.LaunchParams memory) {
        return ArcV4LauncherSplit.LaunchParams("Split", "SPLT", "ipfs://x", 200, 5_000e6, h, c, m, MKT);
    }

    function _launch(uint16 h, uint16 c, uint16 m, uint256 buy) internal returns (address token, ArcSplitVault v) {
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy);
        (token,) = launcher.launch(_p(h, c, m), buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
        v = ArcSplitVault(launcher.vaultOf(token));
    }

    function _buy(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        usdc.approve(address(router), amt);
        out = router.v4Buy(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    function _sell(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(venue), amt);
        out = router.v4Sell(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    // ── wiring + exclusions ───────────────────────────────────────────────────────────

    function test_wiring_vaultIsDistributorAndTreasury_exemptFromCaps() public needsCancun {
        (address token, ArcSplitVault v) = _launch(5_000, 3_000, 2_000, 100e6);
        LaunchToken t = LaunchToken(token);
        assertEq(t.distributor(), address(v));
        assertEq(t.treasury(), address(v));
        assertTrue(t.limitExempt(address(v)), "wallet caps never block vault accrual");
        assertTrue(t.taxExempt(address(v)));
        assertEq(v.holdersBps(), 5_000);
        assertEq(v.marketingBps(), 2_000);
        assertEq(v.creatorBps(), 3_000);
        assertEq(v.marketing(), MKT);
        assertEq(v.creator(), CREATOR);
        vm.expectRevert(ArcSplitVault.AlreadyInitialized.selector);
        v.initialize(token, ARC_USDC, HOOK, ALICE, ALICE, 0, 0, new address[](0));
    }

    function test_exclusions_poolVenueHookLockerVaultDead() public needsCancun {
        (address token, ArcSplitVault v) = _launch(5_000, 3_000, 2_000, 100e6);
        _buy(ALICE, token, 1_000e6);
        uint256 b = IERC20(token).balanceOf(BOB);
        vm.prank(ALICE);
        IERC20(token).transfer(DEAD, 1 ether);
        address[10] memory ex = [
            address(pm), address(venue), HOOK, address(launcher.locker()), address(launcher.allocVault()), DEAD,
            TREASURY, address(router), address(launcher), address(v)
        ];
        for (uint256 i; i < ex.length; ++i) {
            assertTrue(v.excluded(ex[i]), "excluded");
            assertEq(v.sharesOf(ex[i]), 0, "no shares");
        }
        assertGt(IERC20(token).balanceOf(address(pm)), SUPPLY / 2, "the pool holds the supply");
        assertEq(v.sharesOf(CREATOR), 0, "creator bucket excluded (as RewardsVault)");
        assertEq(v.totalShares(), IERC20(token).balanceOf(ALICE) + b, "shares = eligible balances only");
        assertEq(v.sharesOf(ALICE), IERC20(token).balanceOf(ALICE));
    }

    // ── split math + dividends ─────────────────────────────────────────────────────────

    function test_splitMath_usdcSide_holdersCreatorMarketing() public needsCancun {
        (address token, ArcSplitVault v) = _launch(5_000, 3_000, 2_000, 0);
        uint256 a = _buy(ALICE, token, 4_000e6);
        uint256 b = _buy(BOB, token, 2_000e6);
        v.distribute(); // token-side cuts of the buys
        uint256 c0 = usdc.balanceOf(CREATOR);
        uint256 m0 = usdc.balanceOf(MKT);
        uint256 vBefore = usdc.balanceOf(address(v));
        _sell(ALICE, token, a / 4);
        uint256 cut = usdc.balanceOf(address(v)) - vBefore; // creator cut paid in kind (USDC) to the vault
        assertGt(cut, 0);
        v.distribute();
        assertEq(usdc.balanceOf(MKT) - m0, (cut * 2_000) / 10_000, "marketing 20%");
        uint256 hol = (cut * 5_000) / 10_000;
        assertEq(usdc.balanceOf(CREATOR) - c0, cut - (cut * 2_000) / 10_000 - hol, "creator 30% (+ rounding)");
        assertEq(v.reserved(0), hol, "holders 50% reserved");
        // balance-weighted: shares at the time of the round
        uint256 sa = v.sharesOf(ALICE);
        uint256 sb = v.sharesOf(BOB);
        (uint256 qa,) = v.claimableOf(ALICE);
        (uint256 qb,) = v.claimableOf(BOB);
        assertApproxEqAbs(qa, (hol * sa) / (sa + sb), 1);
        assertApproxEqAbs(qb, (hol * sb) / (sa + sb), 1);
        uint256 a0 = usdc.balanceOf(ALICE);
        vm.prank(ALICE);
        v.claim();
        assertEq(usdc.balanceOf(ALICE) - a0, qa);
        vm.prank(CAROL);
        v.claimFor(BOB); // lands on BOB
        assertLe(v.reserved(0), 2, "only rounding dust left");
        assertGt(IERC20(token).balanceOf(BOB), b, "claimFor also paid bob his token-side dividends");
    }

    function test_dividends_tokenSide_fromBuys_andLateBuyerGetsNothingOld() public needsCancun {
        (address token, ArcSplitVault v) = _launch(10_000, 0, 0, 0);
        _buy(ALICE, token, 5_000e6); // Alice alone holds: her buy's own cut accrues after her balance lands
        v.distribute();
        (, uint256 ta) = v.claimableOf(ALICE);
        assertGt(ta, 0, "token-side dividend");
        _buy(BOB, token, 5_000e6);
        uint256 rBefore = v.reserved(1);
        v.distribute();
        uint256 round2 = v.reserved(1) - rBefore;
        (, uint256 tb) = v.claimableOf(BOB);
        (, uint256 ta2) = v.claimableOf(ALICE);
        uint256 sa = v.sharesOf(ALICE);
        uint256 sb = v.sharesOf(BOB);
        assertApproxEqAbs(tb, (round2 * sb) / (sa + sb), 2, "bob shares only round 2");
        assertApproxEqAbs(ta2 - ta, (round2 * sa) / (sa + sb), 2);
        uint256 a0 = IERC20(token).balanceOf(ALICE);
        vm.prank(ALICE);
        v.claim();
        assertEq(IERC20(token).balanceOf(ALICE) - a0, ta2);
        assertEq(v.sharesOf(ALICE), IERC20(token).balanceOf(ALICE), "claimed tokens count as shares");
        (, uint256 after_) = v.claimableOf(ALICE);
        assertEq(after_, 0, "no double claim");
    }

    function test_noEligibleHolders_holdersSliceGoesToCreator() public needsCancun {
        (address token, ArcSplitVault v) = _launch(5_000, 5_000, 0, 0);
        _buy(ALICE, token, 1e6); // tiny: below MIN_ACCRUE_SHARES
        assertLt(v.totalShares(), v.MIN_ACCRUE_SHARES());
        uint256 c0 = IERC20(token).balanceOf(CREATOR);
        v.distribute();
        assertEq(v.reserved(1), 0);
        assertGt(IERC20(token).balanceOf(CREATOR), c0);
    }

    // ── blocklisted creator / marketing: escrow, never revert ───────────────────────────

    function test_blocklistedCreatorAndMarketing_escrowNeverRevert() public needsCancun {
        (address token, ArcSplitVault v) = _launch(4_000, 3_000, 3_000, 0);
        uint256 a = _buy(ALICE, token, 3_000e6);
        v.distribute();
        vm.mockCallRevert(ARC_USDC, abi.encodeWithSelector(IERC20.transfer.selector, CREATOR), "Blocked");
        vm.mockCallRevert(ARC_USDC, abi.encodeWithSelector(IERC20.transfer.selector, MKT), "Blocked");
        uint256 vb = usdc.balanceOf(address(v));
        _sell(ALICE, token, a / 2); // the trade itself never reverts
        uint256 cut = usdc.balanceOf(address(v)) - vb;
        v.distribute(); // nor the split
        uint256 mk = (cut * 3_000) / 10_000;
        uint256 hol = (cut * 4_000) / 10_000;
        assertEq(v.owedOf(MKT, 0), mk, "marketing escrowed");
        assertEq(v.owedOf(CREATOR, 0), cut - mk - hol, "creator escrowed");
        uint256 a0 = usdc.balanceOf(ALICE);
        vm.prank(ALICE);
        v.claim(); // holders unaffected
        assertGt(usdc.balanceOf(ALICE), a0);
        vm.expectRevert();
        v.redeemOwed(CREATOR, 0);
        vm.clearMockedCalls();
        uint256 c0 = usdc.balanceOf(CREATOR);
        v.redeemOwed(CREATOR, 0);
        v.redeemOwed(MKT, 0);
        assertEq(usdc.balanceOf(CREATOR) - c0, cut - mk - hol);
        assertEq(v.owedTotal(0), 0);
    }

    // ── launch validation, creator powers (mirror RewardsVault), receiver power ───────────

    function test_splitMustSumTo100_andMarketingWalletRules() public needsCancun {
        vm.startPrank(CREATOR);
        vm.expectRevert(ArcV4LauncherSplit.BadSplit.selector);
        launcher.launch(_p(5_000, 3_000, 1_000), 0, 0, block.timestamp + 1);
        ArcV4LauncherSplit.LaunchParams memory p = _p(5_000, 3_000, 2_000);
        p.marketing = address(0);
        vm.expectRevert(ArcV4LauncherSplit.BadSplit.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1);
        p.marketing = address(pm);
        vm.expectRevert(ArcV4LauncherSplit.BadSplit.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1);
        p.marketing = DEAD;
        vm.expectRevert(ArcV4LauncherSplit.BadSplit.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1);
        vm.stopPrank();
    }

    function test_creatorMayChangeSplit_asOldPad_othersMayNot() public needsCancun {
        (, ArcSplitVault v) = _launch(5_000, 3_000, 2_000, 0);
        vm.prank(ALICE);
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.setSplit(10_000, 0);
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.setSplit(10_000, 0); // not even the platform owner
        vm.expectRevert(ArcSplitVault.Auth.selector);
        v.setExcluded(ALICE, true);
        vm.prank(CREATOR);
        v.setSplit(7_000, 1_000);
        assertEq(v.creatorBps(), 2_000);
        vm.prank(CREATOR);
        vm.expectRevert(ArcSplitVault.BadSplit.selector);
        v.setSplit(9_000, 2_000);
    }

    function test_receiverPower_movesTheCreatorSliceOnly() public needsCancun {
        (address token, ArcSplitVault v) = _launch(5_000, 3_000, 2_000, 0);
        launcher.locker().setTaxReceiver(token, CAROL);
        assertEq(v.payee(), CAROL);
        assertEq(LaunchToken(token).treasury(), address(v), "the vault stays the treasury");
        uint256 a = _buy(ALICE, token, 2_000e6);
        v.distribute();
        uint256 c0 = usdc.balanceOf(CAROL);
        _sell(ALICE, token, a / 2);
        v.distribute();
        assertGt(usdc.balanceOf(CAROL), c0, "creator slice to the payee");
        assertGt(v.reserved(0), 0, "holders slice untouched");
    }

    // ── everything else as deployed ────────────────────────────────────────────────────

    function test_platformRulesUnchanged_onePercent_lock_fees_A1() public needsCancun {
        uint256 tr0 = usdc.balanceOf(TREASURY);
        (address token,) = _launch(5_000, 3_000, 2_000, 1_000e6);
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% of supply to the platform");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "LP locked 90 days");
        vm.expectRevert();
        venue.unlockLiquidity(token);
        assertEq(usdc.balanceOf(TREASURY) - tr0, 3e6, "0.3% app fee on the opening buy, atomic");
        assertGt(_escrowed(TREASURY, token), 0, "1% platform fee on the swap");
        assertEq(LaunchToken(token).platformFeeBps(), 100);
        // A-1: nobody but the venue initializes a pool on the hook
        MockERC20 x = new MockERC20("X", "X", 18, 0);
        (address c0, address c1) = address(x) < ARC_USDC ? (address(x), ARC_USDC) : (ARC_USDC, address(x));
        vm.expectRevert();
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, HOOK), 1 << 96);
        vm.warp(T0 + 90 days);
        vm.prank(TREASURY);
        venue.unlockLiquidity(token);
    }

    function testFuzz_splitConserves(uint16 h, uint16 m, uint64 amt) public needsCancun {
        h = uint16(bound(h, 0, 10_000));
        m = uint16(bound(m, 0, 10_000 - h));
        amt = uint64(bound(amt, 1, 1e15));
        (address token, ArcSplitVault v) = _launch(h, 10_000 - h - m, m, 0);
        _buy(ALICE, token, 2_000e6);
        v.distribute();
        uint256 c0 = usdc.balanceOf(CREATOR);
        uint256 m0 = usdc.balanceOf(MKT);
        deal(ARC_USDC, address(v), usdc.balanceOf(address(v)) + amt, true);
        v.distribute();
        uint256 toM = usdc.balanceOf(MKT) - m0;
        uint256 toC = usdc.balanceOf(CREATOR) - c0;
        assertEq(toM, (uint256(amt) * m) / 10_000);
        assertEq(v.reserved(0), (uint256(amt) * h) / 10_000);
        assertEq(toM + toC + v.reserved(0), amt, "nothing lost or created");
        (uint256 qa,) = v.claimableOf(ALICE);
        assertLe(qa, v.reserved(0));
        assertApproxEqAbs(qa, v.reserved(0), 1, "sole holder gets the whole holders slice");
    }

    function _escrowed(address who, address cur) internal view returns (uint256) {
        return hook.escrowedOf(who, uint256(uint160(cur)));
    }
}
