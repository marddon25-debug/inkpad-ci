// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {ArcV4Launcher, ArcPoolKey} from "../src/arc/ArcV4Launcher.sol";
import {ArcAllocationVault} from "../src/arc/ArcAllocationVault.sol";
import {TickMath} from "../src/libraries/TickMath.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// No import of src/v4 or lib/v4-core (cancun units): the venue, hook and PoolManager are deployed from
// their artifacts and driven through ABI-identical interfaces, as test/PadV32V4Fork.t.sol does.
//
// Run (cancun EXECUTION for the PoolManager's transient storage):
//   FOUNDRY_PROFILE=execnew forge test --match-contract ArcV4LauncherTest

struct SwapParamsB {
    bool zeroForOne;
    int256 amountSpecified;
    uint160 sqrtPriceLimitX96;
}

struct ModifyLiquidityParamsB {
    int24 tickLower;
    int24 tickUpper;
    int256 liquidityDelta;
    bytes32 salt;
}

interface IPM {
    function unlock(bytes calldata data) external returns (bytes memory);
    function initialize(ArcPoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
    function swap(ArcPoolKey memory key, SwapParamsB memory params, bytes calldata hookData) external returns (int256);
    function modifyLiquidity(ArcPoolKey memory key, ModifyLiquidityParamsB memory params, bytes calldata hookData)
        external
        returns (int256, int256);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
    function extsload(bytes32 slot) external view returns (bytes32);
}

interface IVenueT {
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

interface IHookT {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function redeemEscrow(address currency, address to) external returns (uint256);
    function escrowedOfAsset(address recipient, address asset) external view returns (uint256);
}

/// Any third-party router: unlock the PoolManager, swap exact-in, settle, take. Nothing of ours.
contract DirectSwapper {
    IPM internal immutable pm;

    constructor(IPM pm_) {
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
            SwapParamsB(z, -int256(amountIn), z ? 4295128739 + 1 : 1461446703485210103287273052203988822378723970342 - 1),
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
contract LpThief {
    IPM internal immutable pm;

    constructor(IPM pm_) {
        pm = pm_;
    }

    function steal(ArcPoolKey memory key, int24 lo, int24 hi, int256 liq) external {
        pm.unlock(abi.encode(key, lo, hi, liq));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (ArcPoolKey memory key, int24 lo, int24 hi, int256 liq) = abi.decode(data, (ArcPoolKey, int24, int24, int256));
        pm.modifyLiquidity(key, ModifyLiquidityParamsB(lo, hi, -liq, bytes32(0)), "");
        return "";
    }
}

contract ArcV4LauncherTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant HOOK = address(uint160(0x00000000000000000000000000000000a5c02044)); // flags 0x2044
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant ALICE = address(0xA11CE);
    address internal constant BOB = address(0xB0B);
    address internal constant TREASURY = address(0xFEE);
    address internal constant TEAM = address(0x7EA1);
    address internal constant VAULTED = address(0xC1FF);
    address internal constant VESTED = address(0x7E57);
    uint256 internal constant SUPPLY = 1_000_000_000 ether;
    uint256 internal constant T0 = 1_790_000_000;
    uint256 internal constant SIGNER_PK = 0xA11C5167; // throwaway

    IPM internal pm;
    IERC20 internal usdc;
    ArcV4Launcher internal launcher;
    IVenueT internal venue;
    IHookT internal hook;
    ArcAllocationVault internal vault;
    DirectSwapper internal direct;

    bool internal cancun;

    /// The PoolManager needs a cancun EVM (TSTORE). Under the default (berlin) profile these tests
    /// SKIP rather than fail; run them with FOUNDRY_PROFILE=execnew.
    modifier needsCancun() {
        vm.skip(!cancun);
        _;
    }

    function setUp() public {
        vm.etch(address(0xC4C4), hex"600160005d00"); // PUSH1 1 PUSH1 0 TSTORE STOP
        (cancun,) = address(0xC4C4).call("");
        if (!cancun) return;
        vm.chainId(5042);
        vm.warp(T0);
        MockERC20 q = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(q).code);
        usdc = IERC20(ARC_USDC);
        pm = IPM(deployCode("out-v4/PoolManager.sol/PoolManager.json", abi.encode(address(this))));
        _deploy(100);
        direct = new DirectSwapper(pm);
        for (uint256 i; i < 4; ++i) {
            address w = [CREATOR, ALICE, BOB, TEAM][i];
            deal(ARC_USDC, w, 100_000e6, true);
        }
    }

    function _deploy(uint16 fee) internal {
        launcher = new ArcV4Launcher(ARC_USDC, TREASURY, fee, 0);
        venue = IVenueT(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), address(pm))));
        address impl = deployCode("ArcFeeHook.sol:ArcFeeHook", abi.encode(address(pm), address(venue), TREASURY));
        vm.etch(HOOK, impl.code);
        hook = IHookT(HOOK);
        assertTrue(hook.flagsOk(), "hook flags");
        venue.setHook(HOOK);
        launcher.wireVenue(address(venue));
        launcher.setAllocSigner(vm.addr(SIGNER_PK));
        vault = launcher.allocVault();
    }

    function _p() internal pure returns (ArcV4Launcher.LaunchParams memory) {
        return ArcV4Launcher.LaunchParams("Arc V4", "ARCV4", "ipfs://x", 100, 5_000e6);
    }

    function _launch(uint256 buy) internal returns (address token, uint256 out) {
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy);
        (token, out) = launcher.launch(_p(), buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _three() internal pure returns (ArcV4Launcher.Allocation[] memory a) {
        a = new ArcV4Launcher.Allocation[](3);
        a[0] = ArcV4Launcher.Allocation(TEAM, 500, 0, 0, 0);
        a[1] = ArcV4Launcher.Allocation(VAULTED, 700, 1, uint64(T0 + 180 days), 0);
        a[2] = ArcV4Launcher.Allocation(VESTED, 800, 2, uint64(T0 + 30 days), 365 days);
    }

    function _permit(address creator, ArcV4Launcher.Allocation[] memory a, uint256 nonce)
        internal
        view
        returns (ArcV4Launcher.AllocationPermit memory)
    {
        ArcV4Launcher.LaunchParams memory p = _p();
        uint256 dl = T0 + 10 minutes;
        bytes32 d = launcher.permitDigest(creator, a, bytes32("salt"), p.name, p.symbol, nonce, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, d);
        return ArcV4Launcher.AllocationPermit(bytes32("salt"), nonce, dl, abi.encodePacked(r, s, v));
    }

    function _launchAlloc(uint256 buy) internal returns (address token, uint256 out) {
        ArcV4Launcher.Allocation[] memory a = _three();
        ArcV4Launcher.AllocationPermit memory permit = _permit(CREATOR, a, 1);
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy);
        (token, out) = launcher.launchWithAllocations(_p(), a, permit, buy, buy == 0 ? 0 : 1, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    // ── v4 state reads (StateLibrary layout: pools at slot 6, liquidity +3, positions +6) ──

    function _poolSlot(address token) internal view returns (bytes32) {
        return keccak256(abi.encodePacked(keccak256(abi.encode(venue.keyOf(token))), bytes32(uint256(6))));
    }

    function _sqrtPrice(address token) internal view returns (uint160) {
        return uint160(uint256(pm.extsload(_poolSlot(token))));
    }

    function _activeLiquidity(address token) internal view returns (uint128) {
        return uint128(uint256(pm.extsload(bytes32(uint256(_poolSlot(token)) + 3))));
    }

    function _range(address token) internal view returns (int24 lo, int24 hi) {
        // The venue seeded at the grid tick its opening price sits on, to the end of the range.
        ArcPoolKey memory k = venue.keyOf(token);
        bool t0 = k.currency0 == token;
        uint160 open = t0
            ? launcher.encodeSqrtPrice(launcher.getLaunch(token).openMarketCapUsdc, SUPPLY)
            : launcher.encodeSqrtPrice(SUPPLY, launcher.getLaunch(token).openMarketCapUsdc);
        int24 tick = TickMath.getTickAtSqrtRatio(open);
        if (t0) {
            int24 r = tick % 60;
            lo = r < 0 ? tick - r - 60 : tick - r;
            hi = 887220;
        } else {
            lo = -887220;
            int24 r = tick % 60;
            int24 d = r < 0 ? tick - r - 60 : tick - r;
            hi = d == tick ? tick : d + 60;
        }
    }

    function _positionLiquidity(address token, address owner_) internal view returns (uint128) {
        (int24 lo, int24 hi) = _range(token);
        bytes32 key = keccak256(abi.encodePacked(owner_, lo, hi, bytes32(0)));
        bytes32 slot = keccak256(abi.encode(key, bytes32(uint256(_poolSlot(token)) + 6)));
        return uint128(uint256(pm.extsload(slot)));
    }

    function _esc(address who, address cur) internal view returns (uint256) {
        return hook.escrowedOf(who, uint256(uint160(cur)));
    }

    // ── LP locked 90 days, then the platform's (owner decision 2026-10-17) ───────────────

    function test_lp90DayLock_thenOnlyThePlatformUnlocks() public needsCancun {
        (address token,) = _launchAlloc(40e6);
        uint128 pos = _positionLiquidity(token, address(venue));
        assertGt(pos, 0, "the venue owns the whole seeded position");
        assertEq(_positionLiquidity(token, address(launcher)), 0, "the launcher owns no LP");
        assertEq(venue.unlockTimeOf(token), T0 + 90 days, "unlockTime view: 90 days after the pool opened");

        // The launcher's locker never held this LP.
        TimelockLocker lock = launcher.locker();
        (,,, bool exists,,) = lock.lockInfo(token);
        assertFalse(exists);

        // Nobody can remove the venue's position from outside: a v4 position belongs to its owner.
        (int24 lo, int24 hi) = _range(token);
        LpThief thief = new LpThief(pm);
        ArcPoolKey memory k = venue.keyOf(token);
        vm.expectRevert();
        thief.steal(k, lo, hi, int256(uint256(pos)));
        vm.expectRevert();
        venue.migrate(token, 1 << 96);

        // Before expiry: refused for everyone, the platform included.
        vm.warp(T0 + 90 days - 1);
        vm.prank(TREASURY);
        vm.expectRevert(bytes4(keccak256("StillLocked()")));
        venue.unlockLiquidity(token);
        vm.expectRevert(bytes4(keccak256("StillLocked()")));
        venue.unlockLiquidity(token); // the admin (this test = launcher owner)

        // After expiry: the creator and strangers are refused; the platform releases the whole position to itself.
        vm.warp(T0 + 90 days);
        vm.prank(CREATOR);
        vm.expectRevert(bytes4(keccak256("NotPlatform()")));
        venue.unlockLiquidity(token);
        vm.prank(ALICE);
        vm.expectRevert(bytes4(keccak256("NotPlatform()")));
        venue.unlockLiquidity(token);
        uint256 t0b = IERC20(token).balanceOf(TREASURY);
        uint256 u0b = usdc.balanceOf(TREASURY);
        vm.prank(TREASURY);
        (uint256 a0, uint256 a1) = venue.unlockLiquidity(token);
        assertGt(a0 + a1, 0);
        assertGt(IERC20(token).balanceOf(TREASURY), t0b, "the tokens go to the platform");
        assertGt(usdc.balanceOf(TREASURY), u0b, "the opening buy's USDC goes to the platform");
        assertEq(_positionLiquidity(token, address(venue)), 0, "the whole position removed");
        vm.prank(TREASURY);
        vm.expectRevert();
        venue.unlockLiquidity(token); // once
    }

    function test_lpUnlock_adminMayTrigger_paysThePlatformNotTheCaller() public needsCancun {
        (address token,) = _launch(0);
        vm.warp(T0 + 91 days);
        uint256 mine = IERC20(token).balanceOf(address(this));
        venue.unlockLiquidity(token); // the launcher owner = admin()
        assertEq(IERC20(token).balanceOf(address(this)), mine, "the admin receives nothing");
        assertGt(IERC20(token).balanceOf(TREASURY), 0, "the fee recipient does");
    }

    function test_launcherHasNoLiquidityFunctions() public needsCancun {
        // The selectors a liquidity path would need are simply not on this contract.
        bytes4[7] memory sels = [
            bytes4(keccak256("unlock(address)")),
            bytes4(keccak256("unlockLiquidity(address)")),
            bytes4(keccak256("removeLiquidity(address)")),
            bytes4(keccak256("withdrawLp(address)")),
            bytes4(keccak256("collectFees(address)")),
            bytes4(keccak256("unlockCallback(bytes)")),
            bytes4(keccak256("migrate(address,uint160)"))
        ];
        for (uint256 i; i < sels.length; ++i) {
            (bool ok,) = address(launcher).staticcall(abi.encodeWithSelector(sels[i], address(1)));
            assertFalse(ok, "unexpected liquidity entry point");
        }
    }

    function test_nobodyCanPreInitializeALaunchPool() public needsCancun {
        // The launch token address is predictable; its pool is not pre-creatable on our hook.
        address next = vm.computeCreateAddress(address(launcher), vm.getNonce(address(launcher)) + 0);
        (address c0, address c1) = next < ARC_USDC ? (next, ARC_USDC) : (ARC_USDC, next);
        vm.expectRevert();
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, HOOK), 1 << 96);
    }

    // ── on-chain platform fee: every route, buy and sell ──────────────────────────────

    function _feeRoutes(uint16 rate) internal {
        if (rate != 100) _deploy(rate);
        (address token,) = _launch(0);
        LaunchToken t = LaunchToken(token);
        assertEq(t.platformFeeBps(), rate);
        ArcPoolKey memory k = venue.keyOf(token);

        // (a) our app: venue.buy - fee taken in the token (escrowed, redeemable), exact rate of gross
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 1_000e6);
        uint256 got = venue.buy(token, 1_000e6, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        uint256 escP = _esc(TREASURY, token);
        uint256 escC = _esc(CREATOR, token);
        uint256 gross = got + escP + escC;
        assertEq(escP, (gross * rate) / 10_000, "platform cut on an app buy");
        assertEq(escC, (gross * 100) / 10_000, "creator cut on an app buy");

        // (b) any other router straight through the PoolManager: same fee
        vm.startPrank(BOB);
        usdc.approve(address(direct), 1_000e6);
        uint256 got2 = direct.swapExactIn(k, ARC_USDC, 1_000e6, BOB);
        vm.stopPrank();
        uint256 escP2 = _esc(TREASURY, token) - escP;
        assertEq(escP2, ((got2 + escP2 + (_esc(CREATOR, token) - escC)) * rate) / 10_000, "platform cut on a direct buy");

        // sells, both routes: fee in USDC, paid in kind to the platform
        uint256 p0 = usdc.balanceOf(TREASURY);
        uint256 c0 = usdc.balanceOf(CREATOR);
        vm.startPrank(ALICE);
        t.approve(address(venue), got / 2);
        uint256 outA = venue.sell(token, got / 2, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        uint256 pA = usdc.balanceOf(TREASURY) - p0 + _esc(TREASURY, ARC_USDC);
        uint256 cA = usdc.balanceOf(CREATOR) - c0 + _esc(CREATOR, ARC_USDC);
        assertEq(pA, ((outA + pA + cA) * rate) / 10_000, "platform cut on an app sell");
        uint256 p1 = usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC);
        vm.startPrank(BOB);
        t.approve(address(direct), got2 / 2);
        uint256 outB = direct.swapExactIn(k, token, got2 / 2, BOB);
        vm.stopPrank();
        uint256 pB = usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC) - p1;
        assertApproxEqAbs(pB, ((outB + pB) * rate) / (10_000 - 100), 2, "platform cut on a direct sell");

        // escrowed token cuts redeem to their owners only
        if (escP != 0) {
            hook.redeemEscrow(token, TREASURY);
            assertEq(t.balanceOf(TREASURY), SUPPLY / 100 + escP + escP2, "the 1% supply cut + the redeemed fees");
        }
        // wallet-to-wallet transfers pay nothing: the token is a plain ERC-20 off the pool
        vm.prank(ALICE);
        t.transfer(BOB, 1 ether);
    }

    function test_platformFee_defaultOnePercent_allRoutes() public needsCancun {
        assertEq(launcher.platformFeeBps(), 100);
        _feeRoutes(100);
    }

    function test_platformFee_sixPercent_allRoutes() public needsCancun {
        _feeRoutes(600);
    }

    function test_platformFee_zero_allRoutes() public needsCancun {
        _feeRoutes(0);
    }

    function test_platformFee_capAndLowerOnly() public needsCancun {
        vm.expectRevert(ArcV4Launcher.BadConfig.selector);
        launcher.setPlatformFeeBps(601);
        vm.expectRevert(ArcV4Launcher.BadConfig.selector);
        new ArcV4Launcher(ARC_USDC, TREASURY, 601, 0);
        (address token,) = _launch(0);
        LaunchToken t = LaunchToken(token);
        // the stamp is per launch: changing the default never touches a live token
        launcher.setPlatformFeeBps(600);
        assertEq(t.platformFeeBps(), 100);
        (address token2,) = _launch(0);
        assertEq(LaunchToken(token2).platformFeeBps(), 600);
        // the owner (admin) may lower a live token's fee, never raise it; nobody else can touch it
        vm.expectRevert();
        t.lowerPlatformFee(150);
        vm.prank(ALICE);
        vm.expectRevert();
        t.lowerPlatformFee(50);
        uint128 liq = _activeLiquidity(token);
        t.lowerPlatformFee(50);
        assertEq(t.platformFeeBps(), 50);
        vm.expectRevert();
        t.lowerPlatformFee(50);
        assertEq(_activeLiquidity(token), liq, "lowering the fee moves no liquidity");
        assertEq(launcher.admin(), address(this));
    }

    // ── takeover powers ───────────────────────────────────────────────────────────────

    function test_takeoverPowers_redirectTheCreatorShare() public needsCancun {
        (address token,) = _launchAlloc(40e6);
        TimelockLocker lock = launcher.locker();
        uint128 pos = _positionLiquidity(token, address(venue));
        lock.setCreatorReceiver(token, ALICE);
        lock.setTaxReceiver(token, BOB);
        assertEq(LaunchToken(token).treasury(), BOB);
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 100e6);
        venue.buy(token, 100e6, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        assertGt(_esc(BOB, token), 0, "the hook pays the creator share to the new receiver");
        lock.setCommunityImpl(address(new CommunityPool()));
        (address community,) = lock.setCommunity(token, keccak256("root"), 1e18, "ipfs://snap");
        assertEq(LaunchToken(token).treasury(), community);
        assertEq(address(CommunityPool(community).quote()), ARC_USDC, "quote from getLaunch word 4");
        assertEq(_positionLiquidity(token, address(venue)), pos, "powers never move LP");
        assertEq(IERC20(token).balanceOf(address(vault)), (SUPPLY * 1_500) / 10_000, "nor allocations");
    }

    // ── platform share of the creator fee (TimelockLocker.platformShareBps, cap 50%) ─────

    function _buyEsc(address token, uint256 amt) internal returns (uint256 plat, uint256 creator) {
        address tr = LaunchToken(token).treasury();
        uint256 p0 = _esc(TREASURY, token);
        uint256 c0 = _esc(tr, token);
        vm.startPrank(ALICE);
        usdc.approve(address(venue), amt);
        venue.buy(token, amt, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        plat = _esc(TREASURY, token) - p0;
        creator = _esc(tr, token) - c0;
    }

    function test_platformShare_appliesToLiveLaunches_capFiftyPercent() public needsCancun {
        (address token,) = _launch(0); // 1% platform, 1% creator tax: the creator leg is half of the fees
        TimelockLocker lock = launcher.locker();
        (uint256 p0, uint256 c0) = _buyEsc(token, 1_000e6);
        assertApproxEqRel(c0 * 2, p0 + c0, 1e15, "share 0: the creator gets half of the fees");

        vm.prank(ALICE);
        vm.expectRevert();
        lock.setPlatformShareBps(2500);
        vm.expectRevert();
        lock.setPlatformShareBps(5001);

        lock.setPlatformShareBps(2500); // set AFTER the launch: applies to it
        (uint256 p1, uint256 c1) = _buyEsc(token, 1_000e6);
        assertApproxEqRel(c1 * 8, (p1 + c1) * 3, 1e15, "25%: the creator keeps 3/4 of its half");

        lock.setPlatformShareBps(5000);
        (uint256 p2, uint256 c2) = _buyEsc(token, 1_000e6);
        assertApproxEqRel(c2 * 4, p2 + c2, 1e15, "50%: the creator keeps half of its half");
        assertEq(LaunchToken(token).platformShareBps(), 5000);

        // owner-page getters: cumulative fees per side (all three buys paid in the token here) + unredeemed escrow
        (uint256 pT, uint256 cT,,, uint256 pendPT, uint256 pendCT,,) = venue.feesOf(token);
        assertEq(pT, p0 + p1 + p2, "cumulative platform fees in the token");
        assertEq(cT, c0 + c1 + c2, "cumulative creator fees in the token");
        assertEq(pendPT, _esc(TREASURY, token), "unredeemed platform escrow");
        assertEq(pendCT, _esc(LaunchToken(token).treasury(), token), "unredeemed creator escrow");
        assertEq(hook.escrowedOfAsset(TREASURY, token), pendPT);
    }

    // ── the atomic app fee: PadFeeRouter (default 30 bps, cap 100, F-1 escrow) ──────────

    function _router(uint16 bps) internal returns (PadFeeRouter r) {
        r = new PadFeeRouter(TREASURY, bps);
        venue.setFeeRouter(address(r));
    }

    function test_feeRouter_oneShot_capAndOwner() public needsCancun {
        PadFeeRouter r = _router(30);
        assertEq(r.appFeeBps(), 30);
        vm.expectRevert();
        venue.setFeeRouter(address(0xBEEF)); // one-shot
        vm.expectRevert(PadFeeRouter.BadFee.selector);
        r.setAppFeeBps(101);
        vm.expectRevert(PadFeeRouter.BadFee.selector);
        new PadFeeRouter(TREASURY, 101);
        vm.prank(ALICE);
        vm.expectRevert();
        r.setAppFeeBps(0);
        r.setAppFeeBps(100);
        assertEq(r.appFeeBps(), 100);
        // only the fee router may sell for someone else
        vm.prank(ALICE);
        vm.expectRevert(bytes4(keccak256("NotFeeRouter()")));
        venue.sellFor(address(1), BOB, 1, 0, ALICE, type(uint256).max);
    }

    function _appFeeRoundTrip(uint16 bps) internal {
        PadFeeRouter r = _router(bps);
        (address token,) = _launch(0);
        uint256 amt = 1_000e6;
        uint256 tr0 = usdc.balanceOf(TREASURY);
        uint256 a0 = usdc.balanceOf(ALICE);
        vm.startPrank(ALICE);
        usdc.approve(address(r), type(uint256).max); // a generous approval: the router still pulls exactly amt
        uint256 out = r.v4Buy(address(venue), token, amt, 1, ALICE, type(uint256).max);
        vm.stopPrank();
        assertEq(a0 - usdc.balanceOf(ALICE), amt, "pulled exactly amountIn");
        assertEq(usdc.balanceOf(TREASURY) - tr0, (amt * bps) / 10_000, "app fee off the input, same tx");
        assertEq(usdc.balanceOf(address(r)), 0, "no USDC left after the buy");
        assertEq(IERC20(token).balanceOf(ALICE), out);

        // sell: tokens approved to the VENUE (the router never holds them), net min-out
        uint256 sellAmt = out / 2;
        vm.startPrank(ALICE);
        IERC20(token).approve(address(venue), sellAmt);
        uint256 snap = vm.snapshotState();
        uint256 trS = usdc.balanceOf(TREASURY);
        uint256 gross = venue.sell(token, sellAmt, 0, ALICE, type(uint256).max); // what the venue alone pays
        uint256 hookPlat = usdc.balanceOf(TREASURY) - trS; // the hook's on-chain platform fee (not the app's)
        vm.revertToState(snap);
        uint256 fee = (gross * bps) / 10_000;
        if (bps > 0) {
            vm.expectRevert(PadFeeRouter.Slippage.selector);
            r.v4Sell(address(venue), token, sellAmt, gross - fee + 1, ALICE, type(uint256).max);
        }
        uint256 tr1 = usdc.balanceOf(TREASURY);
        uint256 u1 = usdc.balanceOf(ALICE);
        uint256 net = r.v4Sell(address(venue), token, sellAmt, gross - fee, ALICE, type(uint256).max);
        vm.stopPrank();
        assertEq(net, gross - fee, "net = gross minus the app fee");
        assertEq(usdc.balanceOf(ALICE) - u1, net);
        assertEq(usdc.balanceOf(TREASURY) - tr1, hookPlat + fee, "on-chain platform fee + app fee");
        assertEq(IERC20(token).balanceOf(address(r)), 0, "no token custody");
        assertEq(usdc.balanceOf(address(r)), 0, "nothing left in the router");
        assertEq(r.appFeesTaken(ARC_USDC), (amt * bps) / 10_000 + fee, "cumulative app fees");
        assertEq(r.escrowedOf(TREASURY, ARC_USDC), 0);
    }

    function test_appFee_zero() public needsCancun {
        _appFeeRoundTrip(0);
    }

    function test_appFee_default30() public needsCancun {
        _appFeeRoundTrip(30);
    }

    function test_appFee_cap100() public needsCancun {
        _appFeeRoundTrip(100);
    }

    function test_appFee_openingBuyPaysIt() public needsCancun {
        _router(30);
        uint256 tr0 = usdc.balanceOf(TREASURY);
        (address token, uint256 out) = _launch(200e6);
        assertEq(usdc.balanceOf(TREASURY) - tr0, (200e6 * 30) / 10_000, "the opening buy pays the app fee");
        assertEq(IERC20(token).balanceOf(CREATOR), out);
        assertEq(usdc.balanceOf(address(launcher)), 0);
    }

    function test_appFee_blocklistedRecipient_escrowsNeverReverts() public needsCancun {
        PadFeeRouter r = _router(30);
        (address token,) = _launch(0);
        vm.mockCallRevert(ARC_USDC, abi.encodeWithSelector(IERC20.transfer.selector, TREASURY), "Blocked address");
        vm.startPrank(ALICE);
        usdc.approve(address(r), 1_000e6);
        uint256 out = r.v4Buy(address(venue), token, 1_000e6, 1, ALICE, type(uint256).max);
        IERC20(token).approve(address(venue), out);
        uint256 net = r.v4Sell(address(venue), token, out, 1, ALICE, type(uint256).max);
        vm.stopPrank();
        assertGt(net, 0, "the trade went through");
        uint256 esc = r.escrowedFee(ARC_USDC);
        assertEq(r.escrowedOf(TREASURY, ARC_USDC), esc);
        assertEq(r.escrowedOf(ALICE, ARC_USDC), 0);
        assertEq(esc, 3e6 + (net * 30) / 9_970, "both legs' app fee escrowed");
        vm.expectRevert();
        r.claimEscrow(ARC_USDC); // still blocked
        vm.clearMockedCalls();
        uint256 tr0 = usdc.balanceOf(TREASURY);
        r.claimEscrow(ARC_USDC);
        assertEq(usdc.balanceOf(TREASURY) - tr0, esc);
        assertEq(r.escrowedFee(ARC_USDC), 0);
    }

    function test_allocations_refuseTheFeeRouter() public needsCancun {
        PadFeeRouter r = _router(30);
        ArcV4Launcher.Allocation[] memory a = new ArcV4Launcher.Allocation[](1);
        a[0] = ArcV4Launcher.Allocation(address(r), 500, 0, 0, 0);
        ArcV4Launcher.AllocationPermit memory permit = _permit(CREATOR, a, 1);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.BadAllocation.selector);
        launcher.launchWithAllocations(_p(), a, permit, 0, 0, block.timestamp + 1 hours);
    }

    // ── the platform's 1% of supply (owner rule 2026-10-17) ─────────────────────────────

    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);

    function test_platformSupply_exactlyOnePercent_everyLaunch() public needsCancun {
        assertEq(launcher.platformSupplyBps(), 100, "default 1%");
        // plain, with an opening buy (the cut is taken before the pool: the buy cannot touch it)
        vm.recordLogs();
        (address a,) = _launch(200e6);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == address(launcher) && logs[i].topics[0] == PlatformSupplyTaken.selector) {
                assertEq(address(uint160(uint256(logs[i].topics[1]))), a);
                assertEq(address(uint160(uint256(logs[i].topics[2]))), TREASURY);
                (uint256 amt, uint16 bps) = abi.decode(logs[i].data, (uint256, uint16));
                assertEq(amt, SUPPLY / 100);
                assertEq(bps, 100);
                seen = true;
            }
        }
        assertTrue(seen, "PlatformSupplyTaken emitted");
        assertEq(IERC20(a).balanceOf(TREASURY), SUPPLY / 100, "exactly 1% of total supply");
        assertEq(launcher.platformSupplyOf(a), 100);
        // with allocations (20% of TOTAL supply aside, caps unchanged): still exactly 1%, pool gets 79%
        (address b,) = _launchAlloc(0);
        assertEq(IERC20(b).balanceOf(TREASURY), SUPPLY / 100);
        assertEq(IERC20(b).balanceOf(TEAM) + IERC20(b).balanceOf(address(vault)), (SUPPLY * 2_000) / 10_000);
        assertEq(IERC20(b).balanceOf(address(pm)) + IERC20(b).balanceOf(DEAD), (SUPPLY * 7_900) / 10_000);
        // the owner's own launch at the 30% hard cap + 1%
        ArcV4Launcher.Allocation[] memory big = new ArcV4Launcher.Allocation[](1);
        big[0] = ArcV4Launcher.Allocation(TEAM, 3_000, 0, 0, 0);
        ArcV4Launcher.AllocationPermit memory none;
        (address c,) = launcher.launchWithAllocations(_p(), big, none, 0, 0, block.timestamp + 1 hours);
        assertEq(IERC20(c).balanceOf(TREASURY), SUPPLY / 100);
        assertEq(IERC20(c).balanceOf(TEAM), (SUPPLY * 3_000) / 10_000);
    }

    function test_platformSupply_ownerOnly_capOnePercent_futureLaunchesOnly() public needsCancun {
        (address a,) = _launch(0);
        vm.prank(ALICE);
        vm.expectRevert();
        launcher.setPlatformSupplyBps(50);
        vm.expectRevert(ArcV4Launcher.BadConfig.selector);
        launcher.setPlatformSupplyBps(101);
        launcher.setPlatformSupplyBps(50);
        assertEq(launcher.platformSupplyOf(a), 100, "a live launch keeps its stamp");
        (address b,) = _launch(0);
        assertEq(IERC20(b).balanceOf(TREASURY), SUPPLY / 200, "0.5% after lowering");
        assertEq(launcher.platformSupplyOf(b), 50);
        launcher.setPlatformSupplyBps(0);
        (address c,) = _launch(0);
        assertEq(IERC20(c).balanceOf(TREASURY), 0);
        launcher.setPlatformSupplyBps(100); // back up to (never above) the 1% cap
        (address d,) = _launch(0);
        assertEq(IERC20(d).balanceOf(TREASURY), SUPPLY / 100);
    }

    // ── internal review fixes (2026-10-17) ───────────────────────────────────────────

    /// F1: `venue` is caller-chosen; the router pays out only what it MEASURABLY received, never a reported amount.
    function test_review_F1_fakeVenueCannotDrainEscrowedFees() public needsCancun {
        PadFeeRouter r = _router(30);
        (address token,) = _launch(0);
        vm.mockCallRevert(ARC_USDC, abi.encodeWithSelector(IERC20.transfer.selector, TREASURY), "Blocked address");
        vm.startPrank(ALICE);
        usdc.approve(address(r), 10_000e6);
        r.v4Buy(address(venue), token, 10_000e6, 1, ALICE, type(uint256).max); // 30 USDC escrowed
        vm.stopPrank();
        uint256 esc = r.escrowedFee(ARC_USDC);
        assertEq(usdc.balanceOf(address(r)), esc);
        LyingVenue liar = new LyingVenue(ARC_USDC, esc);
        vm.prank(BOB);
        vm.expectRevert(PadFeeRouter.Slippage.selector);
        r.v4Sell(address(liar), token, 1, 1, BOB, type(uint256).max);
        uint256 b0 = usdc.balanceOf(BOB);
        vm.prank(BOB);
        r.v4Sell(address(liar), token, 1, 0, BOB, type(uint256).max);
        assertEq(usdc.balanceOf(BOB), b0, "nothing paid out of escrow");
        assertEq(usdc.balanceOf(address(r)), esc, "escrow intact");
        assertEq(r.escrowedFee(ARC_USDC), esc);
    }

    /// F2: the fee router (which may sell for holders who approved the venue) can only be wired before any pool.
    function test_review_F2_feeRouterCannotBeWiredAfterTheFirstLaunch() public needsCancun {
        _launch(0);
        vm.expectRevert(bytes4(keccak256("HookSet()")));
        venue.setFeeRouter(address(0xBEEF));
    }

    /// F3: a fee recipient USDC cannot pay never blocks the unlock: the leg is escrowed, redeemable to it later.
    function test_review_F3_blocklistedRecipient_unlockEscrowsThenRedeems() public needsCancun {
        (address token,) = _launch(500e6); // the opening buy puts USDC in the position
        vm.warp(T0 + 90 days);
        vm.mockCallRevert(ARC_USDC, abi.encodeWithSelector(IERC20.transfer.selector, TREASURY), "Blocked address");
        uint256 t0b = IERC20(token).balanceOf(TREASURY);
        vm.prank(TREASURY);
        (uint256 a0, uint256 a1) = venue.unlockLiquidity(token);
        ArcPoolKey memory k = venue.keyOf(token);
        uint256 usdcLeg = k.currency0 == ARC_USDC ? a0 : a1;
        assertGt(usdcLeg, 0);
        assertEq(venue.escrowedOf(TREASURY, ARC_USDC), usdcLeg, "the USDC leg escrowed");
        assertGt(IERC20(token).balanceOf(TREASURY), t0b, "the token leg paid in kind");
        assertEq(_positionLiquidity(token, address(venue)), 0);
        vm.expectRevert();
        venue.redeemUnlocked(ARC_USDC, TREASURY); // still blocked
        vm.clearMockedCalls();
        uint256 u0 = usdc.balanceOf(TREASURY);
        vm.prank(ALICE); // anyone may trigger; it pays the recipient only
        venue.redeemUnlocked(ARC_USDC, TREASURY);
        assertEq(usdc.balanceOf(TREASURY) - u0, usdcLeg);
        assertEq(venue.escrowedOf(TREASURY, ARC_USDC), 0);
        vm.expectRevert();
        venue.redeemUnlocked(ARC_USDC, TREASURY);
    }

    // ── allocations on the v4 launcher ────────────────────────────────────────────────

    function test_allocations_conserveSupply_samePrice_claims() public needsCancun {
        (address plain,) = _launch(0);
        (address token,) = _launchAlloc(0);
        IERC20 t = IERC20(token);
        assertEq(t.balanceOf(TEAM), (SUPPLY * 500) / 10_000);
        assertEq(t.balanceOf(address(vault)), (SUPPLY * 1_500) / 10_000);
        assertEq(t.balanceOf(address(launcher)), 0);
        assertEq(t.balanceOf(TREASURY), SUPPLY / 100, "the platform's 1% of supply");
        assertEq(
            t.balanceOf(address(pm)) + t.balanceOf(DEAD) + t.balanceOf(TEAM) + t.balanceOf(address(vault))
                + t.balanceOf(TREASURY),
            SUPPLY
        );
        assertEq(launcher.getLaunch(token).allocatedBps, 2_000);
        // same opening price per token (token order may differ between the two addresses)
        bool a0 = venue.keyOf(token).currency0 == token;
        bool b0 = venue.keyOf(plain).currency0 == plain;
        if (a0 == b0) {
            assertEq(_sqrtPrice(token), _sqrtPrice(plain), "opening price unchanged by allocations");
        } else {
            // mirrored order: sqrtA * sqrtB == 2^192 up to grid rounding (one 60-tick step, < 0.31%)
            uint256 prod = (uint256(_sqrtPrice(token)) * uint256(_sqrtPrice(plain))) >> 96;
            assertApproxEqRel(prod, 1 << 96, 0.0031e18, "opening price unchanged by allocations");
        }
        // claims over time, beneficiary only
        vm.prank(VAULTED);
        vm.expectRevert(ArcAllocationVault.NothingToClaim.selector);
        vault.claim(token, 1);
        vm.warp(T0 + 180 days);
        vm.prank(ALICE);
        vm.expectRevert(ArcAllocationVault.NotBeneficiary.selector);
        vault.claim(token, 1);
        vm.prank(VAULTED);
        assertEq(vault.claim(token, 1), (SUPPLY * 700) / 10_000);
        vm.warp(T0 + 400 days);
        vm.prank(VESTED);
        assertEq(vault.claim(token, 2), (SUPPLY * 800) / 10_000);
        assertEq(t.balanceOf(address(vault)), 0);
    }

    function test_allocations_permitAndCaps() public needsCancun {
        ArcV4Launcher.Allocation[] memory a = _three();
        ArcV4Launcher.AllocationPermit memory permit = _permit(CREATOR, a, 7);
        vm.prank(ALICE);
        vm.expectRevert(ArcV4Launcher.BadPermit.selector);
        launcher.launchWithAllocations(_p(), a, permit, 0, 0, T0 + 1 hours);
        a[0].bps = 600;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.BadPermit.selector);
        launcher.launchWithAllocations(_p(), a, permit, 0, 0, T0 + 1 hours);
        a[0].bps = 1_000; // 25% total
        ArcV4Launcher.AllocationPermit memory p2 = _permit(CREATOR, a, 8);
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.AllocationCap.selector);
        launcher.launchWithAllocations(_p(), a, p2, 0, 0, T0 + 1 hours);
        // the owner: up to 30%, no permit
        ArcV4Launcher.AllocationPermit memory none;
        (address token,) = launcher.launchWithAllocations(_p(), a, none, 0, 0, T0 + 1 hours);
        assertEq(launcher.getLaunch(token).allocatedBps, 2_500);
        // plumbing can't hold an allocation
        ArcV4Launcher.Allocation[] memory bad = new ArcV4Launcher.Allocation[](1);
        bad[0] = ArcV4Launcher.Allocation(HOOK, 100, 0, 0, 0);
        vm.expectRevert(ArcV4Launcher.BadAllocation.selector);
        launcher.launchWithAllocations(_p(), bad, none, 0, 0, T0 + 1 hours);
        bad[0].recipient = address(pm);
        vm.expectRevert(ArcV4Launcher.BadAllocation.selector);
        launcher.launchWithAllocations(_p(), bad, none, 0, 0, T0 + 1 hours);
    }

    // ── the permit format the server signs (web/scripts/arc-allocation-permit.test.mjs pins the same) ──

    function _indepDigest(address verifying, address creator, ArcV4Launcher.Allocation[] memory a, bytes32 salt, uint256 nonce, uint256 dl)
        internal
        view
        returns (bytes32)
    {
        bytes32 at = keccak256("Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)");
        bytes32[] memory h = new bytes32[](a.length);
        for (uint256 i; i < a.length; ++i) {
            h[i] = keccak256(abi.encode(at, a[i].recipient, a[i].bps, a[i].lock, a[i].cliff, a[i].duration));
        }
        bytes32 sh = keccak256(
            abi.encode(
                keccak256(
                    "AllocationPermit(address creator,Allocation[] allocations,bytes32 salt,string name,string symbol,uint256 nonce,uint256 deadline)Allocation(address recipient,uint16 bps,uint8 lock,uint64 cliff,uint64 duration)"
                ),
                creator, keccak256(abi.encodePacked(h)), salt, keccak256("Kept Aside"), keccak256("KEPT"), nonce, dl
            )
        );
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("ArcV4Launcher"), keccak256("1"), block.chainid, verifying
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", dom, sh));
    }

    function test_permitDigestMatchesViem() public needsCancun {
        ArcV4Launcher.Allocation[] memory a = new ArcV4Launcher.Allocation[](2);
        a[0] = ArcV4Launcher.Allocation(address(0x1111), 500, 0, 0, 0);
        a[1] = ArcV4Launcher.Allocation(address(0x2222), 750, 2, 1_800_000_000, 31_536_000);
        assertEq(
            _indepDigest(address(0xA11C), address(0xC0FFEE), a, bytes32(uint256(0x5a17)), 42, 1_790_000_600),
            0x091bb9077dfa24ab4496918d0e748c07fef8a4eb28202dc17ef23f88b832e687,
            "viem hashTypedData"
        );
        assertEq(
            launcher.permitDigest(CREATOR, a, bytes32(uint256(1)), "Kept Aside", "KEPT", 7, 123),
            _indepDigest(address(launcher), CREATOR, a, bytes32(uint256(1)), 7, 123)
        );
    }

    // ── launch mechanics ──────────────────────────────────────────────────────────────

    function test_openingBuyAtomic_noUsdcLeftBehind() public needsCancun {
        uint256 before = usdc.balanceOf(CREATOR);
        (address token, uint256 out) = _launch(40e6);
        assertGt(out, 0);
        assertEq(IERC20(token).balanceOf(CREATOR), out);
        assertEq(before - usdc.balanceOf(CREATOR), 40e6);
        assertEq(usdc.balanceOf(address(launcher)), 0);
        ArcV4Launcher.Launch memory L = launcher.getLaunch(token);
        assertEq(L.pool, HOOK);
        assertEq(L.quote, ARC_USDC);
        assertEq(L.platformFeeBps, 100);
        assertEq(LaunchToken(token).pair(), HOOK);
    }

    function test_mcapBoundsAndVenueGate() public needsCancun {
        ArcV4Launcher.LaunchParams memory p = _p();
        p.openMarketCapUsdc = 999e6;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.BadMcap.selector);
        launcher.launch(p, 0, 0, T0 + 1 hours);
        p.openMarketCapUsdc = 10_000_001e6;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.BadMcap.selector);
        launcher.launch(p, 0, 0, T0 + 1 hours);
        p.openMarketCapUsdc = 0; // default 5,000
        p.taxBps = 201;
        vm.prank(CREATOR);
        vm.expectRevert(ArcV4Launcher.BadTax.selector);
        launcher.launch(p, 0, 0, T0 + 1 hours);
        ArcV4Launcher fresh = new ArcV4Launcher(ARC_USDC, TREASURY, 100, 0);
        vm.expectRevert(ArcV4Launcher.VenueNotReady.selector);
        fresh.launch(_p(), 0, 0, T0 + 1 hours);
        vm.expectRevert(ArcV4Launcher.VenueAlreadySet.selector);
        launcher.wireVenue(address(venue));
    }
}

/// A "venue" that reports a sale it never paid for (internal review F1).
contract LyingVenue {
    address public immutable q;
    uint256 public immutable lie;

    constructor(address q_, uint256 lie_) {
        q = q_;
        lie = lie_;
    }

    function quoteFor(address) external view returns (address) {
        return q;
    }

    function sellFor(address, address, uint256, uint256, address, uint256) external view returns (uint256) {
        return lie;
    }
}
