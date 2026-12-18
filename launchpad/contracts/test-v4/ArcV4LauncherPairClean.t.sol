// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcV4LauncherPairClean} from "../src/arc/v2/ArcV4LauncherPairClean.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {ArcSplitVaultExpiry} from "../src/arc/v2/ArcSplitVaultExpiry.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// Same harness as test-v4/ArcV4LauncherAS.t.sol: no import of src/v4 or v4-core; the venue, hook and PoolManager are
// deployed from their artifacts and driven through ABI-identical interfaces.
//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcV4LauncherPairClean

interface IPMPC {
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IVenueTPC {
    function setHook(address h) external;
    function keyOf(address token) external view returns (ArcPoolKey memory);
    function setFeeRouter(address r) external;
    function unlockTimeOf(address token) external view returns (uint64);
    function unlockLiquidity(address token) external returns (uint256, uint256);
    function quoteOf(address token) external view returns (address);
}

interface IHookTPC {
    function accruedOf(address token, address cur) external view returns (uint128, uint128);
    function currentOpeningPremiumBps(address token) external view returns (uint256);
    function quoteOf(address token) external view returns (address);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
}

interface ILockerQuoteC {
    function launchpad() external view returns (address);
}

/// The immutable getters the CLEAN token (UniPadToken) exposes; it has NO owner / setters (what scanners flag).
interface ICleanTokenC {
    function treasury() external view returns (address);
    function creator() external view returns (address);
}

/// The MirrorOracle read surface (1e8 USD per whole token), settable by the test.
contract MockMirrorOracleC {
    struct P {
        uint256 price;
        uint256 updatedAt;
        bool fresh;
    }

    mapping(address => P) public p;

    function set(address token, uint256 price, uint256 updatedAt, bool fresh) external {
        p[token] = P(price, updatedAt, fresh);
    }

    function priceOf(address token) external view returns (uint256, uint256, bool) {
        P memory x = p[token];
        return (x.price, x.updatedAt, x.fresh);
    }
}

abstract contract PairCleanHarness is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044));
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant MKT = address(0x3A3A);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant TREASURY = address(0xFEE);
    uint256 internal constant SUPPLY = 1_000_000_000 ether;

    address internal pm;
    IERC20 internal usdc;
    IERC20 internal tsla;
    ArcV4LauncherPairClean internal launcher;
    IVenueTPC internal venue;
    IHookTPC internal hook;
    PadFeeRouter internal router;

    function _deployStack(address poolManager, address splitImpl) internal {
        pm = poolManager;
        usdc = IERC20(ARC_USDC);
        launcher = new ArcV4LauncherPairClean(ARC_USDC, TREASURY, 100, 0, splitImpl);
        venue = IVenueTPC(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), pm)));
        vm.etch(HOOK, deployCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS", abi.encode(pm, address(venue), TREASURY)).code);
        hook = IHookTPC(HOOK);
        venue.setHook(HOOK);
        router = new PadFeeRouter(TREASURY, 30);
        venue.setFeeRouter(address(router));
        launcher.wireVenue(address(venue));
    }

    // CLEAN launcher: holdersBps MUST be 0 (UniPadToken has no dividend callback). The split is all-creator here; the
    // creator tax itself is 0 in these params, so the split ratio changes no fee flow - it only satisfies the guard.
    function _params(address quote, uint256 mcapUsd) internal pure returns (ArcV4LauncherPairClean.LaunchParams memory) {
        return ArcV4LauncherPairClean.LaunchParams(
            "Pair", "PAIR", "ipfs://x", 0, 0, mcapUsd, 0, 10_000, 0, MKT, 0, 0, 0, false, 0, quote
        );
    }

    function _launchQ(address quote, uint256 mcapUsd, uint256 buy) internal returns (address token, uint256 out) {
        address[] memory none = new address[](0);
        vm.startPrank(CREATOR);
        bool usdcQuote = quote == address(0) || quote == ARC_USDC;
        if (!usdcQuote) IERC20(quote).approve(address(launcher), buy);
        usdc.approve(address(launcher), launcher.creationFeeUsdc() + (usdcQuote ? buy : 0));
        (token, out) = launcher.launch(_params(quote, mcapUsd), buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours, none);
        vm.stopPrank();
    }

    function _buy(address who, address token, uint256 amt) internal returns (uint256 out) {
        address q = venue.quoteOf(token);
        vm.startPrank(who);
        IERC20(q).approve(address(router), amt);
        out = router.v4Buy(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    function _sell(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(venue), amt);
        out = router.v4Sell(address(venue), token, amt, 1, who, type(uint256).max);
        vm.stopPrank();
    }

    /// The pool's opening fully diluted value in RAW QUOTE units, read from the PoolManager's slot0.
    function _poolCapQuote(address token) internal view returns (uint256) {
        ArcPoolKey memory k = venue.keyOf(token);
        bytes32 id = keccak256(abi.encode(k));
        uint160 sp = uint160(uint256(IPMPC(pm).extsload(keccak256(abi.encodePacked(id, bytes32(uint256(6)))))));
        if (k.currency0 == token) {
            // price = quote per token
            return Math.mulDiv(Math.mulDiv(sp, sp, 1 << 96), SUPPLY, 1 << 96);
        }
        // price = token per quote
        return Math.mulDiv(Math.mulDiv(SUPPLY, 1 << 96, sp), 1 << 96, sp);
    }
}

contract ArcV4LauncherPairCleanTest is PairCleanHarness {
    uint256 internal constant T0 = 1_790_000_000;
    uint256 internal constant TSLA_PRICE = 400e8; // $400.00
    MockMirrorOracleC internal oracle;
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
        MockERC20 u = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(u).code);
        tsla = IERC20(address(new MockERC20("UniTSLA", "UniTSLA", 18, 0)));
        address p = deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this)));
        _deployStack(p, address(new ArcSplitVaultExpiry()));
        oracle = new MockMirrorOracleC();
        oracle.set(address(tsla), TSLA_PRICE, T0 - 60, true);
        launcher.setQuote(address(tsla), address(oracle), 3600, true);
        address[4] memory w = [CREATOR, ALICE, BOB, address(this)];
        for (uint256 i; i < w.length; ++i) {
            deal(ARC_USDC, w[i], 1_000_000e6, true);
            deal(address(tsla), w[i], 10_000 ether, true);
        }
    }

    // 1. A UniTSLA-paired launch opens at the creator's USD cap converted at the oracle price.
    function test_pair_opensAtUsdCap() public needsCancun {
        (address token,) = _launchQ(address(tsla), 5_000e6, 0);
        ArcV4LauncherPairClean.Launch memory L = launcher.getLaunch(token);
        assertEq(L.quote, address(tsla), "launch quote is UniTSLA");
        assertEq(L.openMarketCapUsdc, 5_000e6, "USD cap recorded");
        assertEq(L.openMarketCapQuote, 12.5 ether, "$5,000 / $400 = 12.5 UniTSLA");
        assertEq(launcher.quoteOf(token), address(tsla));
        assertEq(venue.quoteOf(token), address(tsla));
        assertEq(hook.quoteOf(token), address(tsla));
        uint256 capQ = _poolCapQuote(token);
        // the venue opens on the tick grid at or just under the requested cap (<= one 0.6% step)
        assertLe(capQ, 12.5 ether + 1e12, "never above the requested cap");
        assertGe(capQ, (12.5 ether * 9_930) / 10_000, "within one tick step under it");
        uint256 capUsd6 = (capQ * TSLA_PRICE) / 1e20; // raw 18dp * 1e8 USD -> 6dp USD
        assertApproxEqRel(capUsd6, 5_000e6, 0.007e18, "opening value ~ $5,000");
    }

    // 2. Buy / sell round trip in UniTSLA after the anti-snipe window: only base fees lost.
    function test_pair_buySellRoundTrip() public needsCancun {
        (address token,) = _launchQ(address(tsla), 5_000e6, 0);
        vm.warp(T0 + 301);
        uint256 before = tsla.balanceOf(ALICE);
        uint256 got = _buy(ALICE, token, 1 ether);
        assertGt(got, 0);
        uint256 back = _sell(ALICE, token, got);
        assertEq(before - tsla.balanceOf(ALICE), 1 ether - back);
        assertGt(back, 0.95 ether, "round trip after the window costs only base fees");
        assertLt(back, 1 ether, "fees were charged");
    }

    // 3. Fees reach the fee wallet: USDC creation fee, 1% supply, platform fee in UniTSLA on sells (in kind) and the
    //    token-side platform fee on buys (accrued on the hook).
    function test_pair_feesToFeeWallet() public needsCancun {
        launcher.setCreationFeeUsdc(7e6);
        uint256 u0 = usdc.balanceOf(TREASURY);
        (address token, uint256 seed) = _launchQ(address(tsla), 5_000e6, 2 ether);
        assertEq(usdc.balanceOf(TREASURY) - u0, 7e6, "creation fee is USDC");
        assertEq(IERC20(token).balanceOf(TREASURY), SUPPLY / 100, "1% supply to the platform");
        assertGt(seed, 0, "the seed buy was paid in UniTSLA");
        (uint128 platTok,) = hook.accruedOf(token, token);
        assertGt(platTok, 0, "buy-side platform fee accrued in the token");
        vm.warp(T0 + 301);
        uint256 t0 = tsla.balanceOf(TREASURY);
        uint256 got = _buy(ALICE, token, 1 ether);
        _sell(ALICE, token, got);
        assertGt(tsla.balanceOf(TREASURY), t0, "sell-side platform fee + app fee paid in UniTSLA");
        (, uint128 creQ) = hook.accruedOf(token, address(tsla));
        creQ; // creator tax is 0 in these params
    }

    // 4. LP locked 90 days, then released to the platform only.
    function test_pair_lpLocked90Days() public needsCancun {
        (address token,) = _launchQ(address(tsla), 5_000e6, 1 ether);
        assertEq(venue.unlockTimeOf(token), T0 + 90 days);
        vm.prank(TREASURY);
        vm.expectRevert(abi.encodeWithSignature("StillLocked()"));
        venue.unlockLiquidity(token);
        vm.warp(T0 + 90 days);
        vm.prank(ALICE);
        vm.expectRevert(abi.encodeWithSignature("NotPlatform()"));
        venue.unlockLiquidity(token);
        uint256 t0 = tsla.balanceOf(TREASURY);
        vm.prank(TREASURY);
        venue.unlockLiquidity(token);
        assertGt(tsla.balanceOf(TREASURY), t0, "the seed's UniTSLA released to the platform");
    }

    // 5. A quote that is not enabled is refused; disabling stops new launches only.
    function test_pair_nonAllowlistedQuoteRefused() public needsCancun {
        MockERC20 other = new MockERC20("UniFAKE", "UniFAKE", 18, 0);
        address[] memory none = new address[](0);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.QuoteNotAllowed.selector);
        launcher.launch(_params(address(other), 5_000e6), 0, 0, block.timestamp + 1 hours, none);

        (address live,) = _launchQ(address(tsla), 5_000e6, 0);
        launcher.setQuote(address(tsla), address(0), 0, false);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.QuoteNotAllowed.selector);
        launcher.launch(_params(address(tsla), 5_000e6), 0, 0, block.timestamp + 1 hours, none);
        vm.warp(T0 + 301);
        assertGt(_buy(ALICE, live, 0.1 ether), 0, "a live pool keeps trading after its quote is disabled");

        // owner-only, USDC can't be listed, a feed must price the quote fresh to be enabled
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setQuote(address(tsla), address(oracle), 3600, true);
        vm.expectRevert(ArcV4LauncherPairClean.BadConfig.selector);
        launcher.setQuote(ARC_USDC, address(oracle), 3600, true);
        vm.expectRevert(ArcV4LauncherPairClean.StaleOracle.selector);
        launcher.setQuote(address(other), address(oracle), 3600, true); // no price for it
        vm.expectRevert(ArcV4LauncherPairClean.BadConfig.selector);
        launcher.setQuote(address(tsla), address(oracle), 2 days, true); // max age over the cap
    }

    // 6. A stale, frozen, future-dated or zero oracle price refuses the launch.
    function test_pair_staleOracleRefused() public needsCancun {
        address[] memory none = new address[](0);
        ArcV4LauncherPairClean.LaunchParams memory p = _params(address(tsla), 5_000e6);
        vm.warp(T0 - 60 + 3601); // past the launcher's 3600 s max age
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.StaleOracle.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1 hours, none);

        oracle.set(address(tsla), TSLA_PRICE, block.timestamp, false); // oracle says not fresh (frozen / heartbeat)
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.StaleOracle.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1 hours, none);

        oracle.set(address(tsla), TSLA_PRICE, block.timestamp + 10, true); // from the future
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.StaleOracle.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1 hours, none);

        oracle.set(address(tsla), TSLA_PRICE, block.timestamp, true); // fresh again -> launches
        (address token,) = _launchQ(address(tsla), 5_000e6, 0);
        assertTrue(token != address(0));
    }

    // 7. Anti-snipe still bites on a UniTSLA pair: a block-0 round trip loses far more than a post-window one.
    function test_pair_antiSnipeStillWorks() public needsCancun {
        (address a,) = _launchQ(address(tsla), 5_000e6, 0);
        assertEq(hook.currentOpeningPremiumBps(a), 3_000);
        uint256 sGot = _buy(ALICE, a, 1 ether);
        uint256 sBack = _sell(ALICE, a, sGot);
        (address b,) = _launchQ(address(tsla), 5_000e6, 0);
        vm.warp(T0 + 301);
        assertEq(hook.currentOpeningPremiumBps(b), 0);
        uint256 bGot = _buy(BOB, b, 1 ether);
        uint256 bBack = _sell(BOB, b, bGot);
        assertLt(sBack, 1 ether);
        assertGt(1 ether - sBack, (1 ether - bBack) * 3, "the opening premium makes the snipe unprofitable");
    }

    // 8. The seed buy is exempt; the seed refunds unused quote; the launcher keeps nothing.
    function test_pair_seedExempt_noDust() public needsCancun {
        uint256 c0 = tsla.balanceOf(CREATOR);
        (address token, uint256 out) = _launchQ(address(tsla), 5_000e6, 3 ether);
        assertEq(IERC20(token).balanceOf(CREATOR), out);
        assertEq(c0 - tsla.balanceOf(CREATOR), 3 ether, "exactly the seed was spent");
        assertEq(tsla.balanceOf(address(launcher)), 0);
        assertEq(IERC20(token).balanceOf(address(launcher)), 0);
        assertEq(hook.currentOpeningPremiumBps(token), 3_000, "window armed after the seed");
    }

    // 9. USDC launches are unchanged (quote 0 == USDC, cap 1:1).
    function test_pair_usdcStillWorks() public needsCancun {
        (address token, uint256 out) = _launchQ(address(0), 5_000e6, 100e6);
        ArcV4LauncherPairClean.Launch memory L = launcher.getLaunch(token);
        assertEq(L.quote, ARC_USDC);
        assertEq(L.openMarketCapQuote, 5_000e6);
        assertGt(out, 0);
        assertGt(_poolCapQuote(token), 5_000e6, "the 100 USDC seed lifted the price above the opening cap");
        (address flat,) = _launchQ(ARC_USDC, 5_000e6, 0); // explicit USDC, no seed: opens at the cap
        assertApproxEqRel(_poolCapQuote(flat), 5_000e6, 0.007e18);
    }

    // 10. The Launch struct keeps `quote` at word 4 (TimelockLocker reads it there).
    function test_pair_quoteAtWord4() public needsCancun {
        (address token,) = _launchQ(address(tsla), 5_000e6, 0);
        (bool ok, bytes memory ret) = address(launcher).staticcall(abi.encodeWithSignature("getLaunch(address)", token));
        assertTrue(ok);
        address q;
        assembly {
            q := mload(add(ret, 128)) // word 4 (index 3) of the static tuple
        }
        assertEq(q, address(tsla));
        assertEq(ILockerQuoteC(address(launcher.locker())).launchpad(), address(launcher));
    }

    // 11. Atomic launch + bundle paid in UniTSLA.
    function test_pair_bundleInQuote() public needsCancun {
        address[] memory r = new address[](2);
        r[0] = ALICE;
        r[1] = BOB;
        uint256[] memory amts = new uint256[](2);
        amts[0] = 1 ether;
        amts[1] = 3 ether;
        uint256[] memory mins = new uint256[](2);
        ArcV4LauncherPairClean.Allocation[] memory none;
        ArcV4LauncherPairClean.AllocationPermit memory permit;
        vm.startPrank(CREATOR);
        tsla.approve(address(launcher), 4 ether);
        (address token, uint256 total) =
            launcher.launchAndBundle(_params(address(tsla), 5_000e6), none, permit, r, amts, mins, block.timestamp + 1 hours);
        vm.stopPrank();
        assertGt(total, 0);
        assertApproxEqRel(IERC20(token).balanceOf(BOB), IERC20(token).balanceOf(ALICE) * 3, 1e15);
        assertEq(tsla.balanceOf(address(launcher)), 0);
    }

    // 12. The conversion view the web quotes from.
    function test_pair_openQuoteAmount() public needsCancun {
        assertEq(launcher.openQuoteAmount(ARC_USDC, 1_000e6), 1_000e6);
        assertEq(launcher.openQuoteAmount(address(tsla), 1_000e6), 2.5 ether);
        oracle.set(address(tsla), 333.33e8, block.timestamp, true);
        assertEq(launcher.openQuoteAmount(address(tsla), 1_000e6), Math.mulDiv(1_000e6 * 100, 1e18, 333.33e8));
    }

    // 13. CLEAN: holder dividends are unsupported - a launch with holdersBps != 0 reverts BadSplit.
    function test_clean_holdersBpsMustBeZero() public needsCancun {
        address[] memory none = new address[](0);
        ArcV4LauncherPairClean.LaunchParams memory p = _params(address(tsla), 5_000e6);
        p.holdersBps = 100;
        p.creatorBps = 9_900;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.BadSplit.selector);
        launcher.launch(p, 0, 0, block.timestamp + 1 hours, none);
    }

    // 14. CLEAN: the launched token is the scanner-plain UniPadToken - immutable getters, and NONE of the LaunchToken
    //     setters / owner (the code shapes MetaMask/Blockaid flag) exist on it.
    function test_clean_tokenIsScannerPlain() public needsCancun {
        (address token,) = _launchQ(address(tsla), 5_000e6, 0);
        assertEq(ICleanTokenC(token).treasury(), launcher.vaultOf(token), "treasury() is the split vault");
        assertEq(ICleanTokenC(token).creator(), CREATOR, "creator() stamped immutable");
        (bool a,) = token.call(abi.encodeWithSignature("setPair(address)", address(1)));
        (bool b,) = token.call(abi.encodeWithSignature("setPolicy(address,uint16,uint16)", address(1), uint16(0), uint16(0)));
        (bool c,) = token.call(abi.encodeWithSignature("setExempt(address,bool)", address(1), true));
        (bool d,) = token.call(abi.encodeWithSignature("owner()"));
        assertTrue(!a && !b && !c && !d, "no LaunchToken setters or owner on the clean token");
    }

    // 15. CLEAN: supply-aside is unsupported - launchWithAllocations with a non-empty allocs array reverts BadAllocation,
    //     while an EMPTY allocs array launches normally (drop-in ABI for the pair launch client).
    function test_clean_noSupplyAside() public needsCancun {
        ArcV4LauncherPairClean.LaunchParams memory p = _params(address(tsla), 5_000e6);
        ArcV4LauncherPairClean.Allocation[] memory one = new ArcV4LauncherPairClean.Allocation[](1);
        one[0] = ArcV4LauncherPairClean.Allocation(ALICE, 500, 0, 0, 0);
        ArcV4LauncherPairClean.AllocationPermit memory permit;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4LauncherPairClean.BadAllocation.selector);
        launcher.launchWithAllocations(p, one, permit, 0, 0, block.timestamp + 1 hours, new address[](0));

        ArcV4LauncherPairClean.Allocation[] memory none;
        vm.prank(CREATOR);
        (address token,) = launcher.launchWithAllocations(p, none, permit, 0, 0, block.timestamp + 1 hours, new address[](0));
        assertTrue(token != address(0), "empty allocs launches normally");
    }
}

/// Arc MAINNET fork: the real PoolManager, the real UniTSLA (a MirrorToken whose transfers ask its hub) and the real
/// MirrorOracle. Skipped when no Arc RPC answers. ARC_RPC overrides the endpoint.
///   FOUNDRY_PROFILE=v4 forge test --match-contract ArcV4LauncherPairCleanFork
contract ArcV4LauncherPairCleanForkTest is PairCleanHarness {
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant UNI_TSLA = 0x19927097ae160a8689604d847f8316fA5778Cd5D;
    address internal constant MIRROR_ORACLE = 0x210c4c14a01EEa909e000AB1990473663Cac3d45;
    bool internal live;

    function setUp() public {
        string memory url = vm.envOr("ARC_RPC", string("https://rpc.mainnet.arc.io"));
        try vm.createSelectFork(url) {
            live = block.chainid == 5042;
        } catch {
            live = false;
        }
        if (!live) return;
        tsla = IERC20(UNI_TSLA);
        _deployStack(POOL_MANAGER, address(new ArcSplitVaultExpiry()));
        launcher.setQuote(UNI_TSLA, MIRROR_ORACLE, 1 days, true);
        deal(UNI_TSLA, CREATOR, 100 ether, true);
        deal(UNI_TSLA, ALICE, 100 ether, true);
    }

    function test_fork_uniTslaLaunchRoundTrip() public {
        vm.skip(!live);
        (uint256 price,, bool fresh) = MockMirrorOracleC(MIRROR_ORACLE).priceOf(UNI_TSLA);
        assertTrue(fresh, "live UniTSLA feed is fresh");
        uint256 g0 = gasleft();
        (address token, uint256 seed) = _launchQ(UNI_TSLA, 5_000e6, 1 ether);
        uint256 launchGas = g0 - gasleft();
        emit log_named_uint("launch gas (UniTSLA, 1 UniTSLA seed)", launchGas);
        assertGt(seed, 0);
        ArcV4LauncherPairClean.Launch memory L = launcher.getLaunch(token);
        assertEq(L.openMarketCapQuote, Math.mulDiv(5_000e6 * 100, 1e18, price));
        uint256 capUsd6 = (_poolCapQuote(token) * price) / 1e20;
        // the seed buy moved the price up, so compare the recorded open cap instead of slot0
        assertGt(capUsd6, 5_000e6 * 99 / 100);
        assertEq(venue.unlockTimeOf(token), block.timestamp + 90 days);
        vm.warp(block.timestamp + 301);
        uint256 got = _buy(ALICE, token, 0.5 ether);
        uint256 back = _sell(ALICE, token, got);
        assertGt(back, 0.45 ether, "round trip on the real UniTSLA");
    }
}
