// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {LaunchToken} from "../../src/LaunchToken.sol";
import {TimelockLocker} from "../../src/TimelockLocker.sol";
import {ArcV4Launcher, ArcPoolKey} from "../../src/arc/ArcV4Launcher.sol";
import {TickMath} from "../../src/libraries/TickMath.sol";
import {ArcV4LauncherTest, IPM, SwapParamsB, ModifyLiquidityParamsB} from "../ArcV4Launcher.t.sol";

/// FiatToken-style USDC: reverts any transfer from or to a blacklisted address (Arc USDC is a
/// FiatToken proxy with a live `blacklister()`; verified with eth_call on rpc.mainnet.arc.io).
contract BlUSDC is ERC20 {
    mapping(address => bool) public isBlacklisted;

    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function blacklist(address a) external {
        isBlacklisted[a] = true;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 v) internal override {
        require(!isBlacklisted[from] && !isBlacklisted[to], "Blacklistable: account is blacklisted");
        super._update(from, to, v);
    }
}

/// Generic v4 swapper: any sign of amountSpecified, any limit, settles what it owes, takes what it is owed.
contract AnySwapper {
    IPM internal immutable pm;

    constructor(IPM pm_) {
        pm = pm_;
    }

    function swap(ArcPoolKey memory key, bool z, int256 amountSpecified, uint160 limit, address payer)
        external
        returns (int128 a0, int128 a1)
    {
        bytes memory r = pm.unlock(abi.encode(key, z, amountSpecified, limit, payer));
        (a0, a1) = abi.decode(r, (int128, int128));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (ArcPoolKey memory key, bool z, int256 amt, uint160 limit, address payer) =
            abi.decode(data, (ArcPoolKey, bool, int256, uint160, address));
        int256 d = pm.swap(key, SwapParamsB(z, amt, limit), "");
        int128 a0 = int128(d >> 128);
        int128 a1 = int128(d);
        _square(key.currency0, a0, payer);
        _square(key.currency1, a1, payer);
        return abi.encode(a0, a1);
    }

    function _square(address c, int128 a, address payer) internal {
        if (a < 0) {
            pm.sync(c);
            IERC20(c).transferFrom(payer, address(pm), uint256(int256(-a)));
            pm.settle();
        } else if (a > 0) {
            pm.take(c, payer, uint256(int256(a)));
        }
    }
}

interface IVenueX {
    function openDirect(address token, address quoteAsset, uint256 quoteAmt) external returns (address);
    function claimPair(address token) external returns (address);
    function graduate(address token, address, uint160 gradSqrt, address, uint64) external returns (bool, uint256, uint256);
    function migrate(address token, uint160 gradSqrt) external returns (uint256, uint256);
    function setHook(address h) external;
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

interface IHookX {
    function register(ArcPoolKey calldata key, address token) external;
    function unlockCallback(bytes calldata data) external returns (bytes memory);
}

interface IPMDonate {
    function donate(ArcPoolKey memory key, uint256 amount0, uint256 amount1, bytes calldata hookData)
        external
        returns (int256);
}

contract Donator {
    IPM internal immutable pm;

    constructor(IPM pm_) {
        pm = pm_;
    }

    function donate(ArcPoolKey memory key, uint256 a0, uint256 a1) external {
        pm.unlock(abi.encode(key, a0, a1));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (ArcPoolKey memory key, uint256 a0, uint256 a1) = abi.decode(data, (ArcPoolKey, uint256, uint256));
        IPMDonate(address(pm)).donate(key, a0, a1, "");
        if (a0 > 0) {
            pm.sync(key.currency0);
            IERC20(key.currency0).transfer(address(pm), a0);
            pm.settle();
        }
        if (a1 > 0) {
            pm.sync(key.currency1);
            IERC20(key.currency1).transfer(address(pm), a1);
            pm.settle();
        }
        return "";
    }
}

/// Internal audit 2026-10-16, reviewer (b) v4 hook/venue integration, pre-init, donations, 6-dp rounding,
/// gas (ops/arc-alloc-2026-10-16/INTERNAL_AUDIT.md). B-1 and B-3 failed on the pre-fix code and pass now.
/// Run: FOUNDRY_PROFILE=execnew forge test --match-contract ArcAuditV4IntegrationTest -j 1
contract ArcAuditV4IntegrationTest is ArcV4LauncherTest {
    uint160 internal constant MIN_LIM = 4295128739 + 1;
    uint160 internal constant MAX_LIM = 1461446703485210103287273052203988822378723970342 - 1;
    address internal constant MALLORY = address(0xBAD);

    // ── helpers ──

    /// Bump the launcher's nonce so its next CREATE (the token) lands on the wanted side of 0x3600….
    function _forceOrder(bool tokenIsCurrency0) internal {
        uint64 n = vm.getNonce(address(launcher));
        while (true) {
            address a = vm.computeCreateAddress(address(launcher), n);
            if ((a < ARC_USDC) == tokenIsCurrency0) break;
            ++n;
        }
        vm.setNonce(address(launcher), n);
    }

    function _launchMcap(uint256 mcap, uint256 buy) internal returns (address token) {
        ArcV4Launcher.LaunchParams memory p = _p();
        p.openMarketCapUsdc = mcap;
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), buy);
        (token,) = launcher.launch(p, buy, 0, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    /// Opening FDV in raw USDC for TOTAL_SUPPLY at the pool's current price.
    function _fdv(address token) internal view returns (uint256) {
        uint256 sp = _sqrtPrice(token);
        bool t0 = venue.keyOf(token).currency0 == token;
        uint256 pX96 = Math.mulDiv(sp, sp, 1 << 96); // currency1/currency0 in Q96
        return t0 ? Math.mulDiv(pX96, SUPPLY, 1 << 96) : Math.mulDiv(SUPPLY, 1 << 96, pX96);
    }

    // ── 1. opening price: both orderings, MIN / DEFAULT / MAX / odd caps ─────────────────

    function test_audit_openingFdv_bothOrders() public needsCancun {
        uint256[6] memory caps = [uint256(1_000e6), 5_000e6, 10_000_000e6, 1_234_567_891, 7_777_777_777, 999_999_999_999];
        for (uint256 o; o < 2; ++o) {
            for (uint256 i; i < caps.length; ++i) {
                _forceOrder(o == 0);
                uint256 pmUsdc = usdc.balanceOf(address(pm));
                address token = _launchMcap(caps[i], 0);
                assertEq(venue.keyOf(token).currency0 == token, o == 0, "ordering forced");
                uint256 fdv = _fdv(token);
                emit log_named_uint(o == 0 ? "t0 cap" : "t1 cap", caps[i]);
                emit log_named_uint("   fdv", fdv);
                assertGe(fdv, (caps[i] * 9_939) / 10_000, "within one 60-tick step below the cap");
                assertLe(fdv, caps[i], "never above the requested cap (B-3 fixed in ArcV4Launcher.encodeSqrtPrice)");
                assertEq(usdc.balanceOf(address(pm)), pmUsdc, "single-sided: 0 USDC deposited");
                assertEq(IERC20(token).balanceOf(address(venue)), 0, "venue keeps no token");
                assertEq(IERC20(token).balanceOf(address(launcher)), 0, "launcher keeps no token");
            }
        }
    }

    // ── B-3: token = currency1 and the opening tick already on the 60-grid → opens ABOVE the cap ──

    function _t1OnGridCap() internal view returns (uint256 mcap) {
        for (uint256 m = 5_000e6; m < 5_000e6 + 200_000_000; m += 7_919) {
            uint160 target = uint160(Math.sqrt(Math.mulDiv(SUPPLY, 1 << 192, m))); // the raw target, independent of the encoder
            int24 tick = TickMath.getTickAtSqrtRatio(target);
            if (tick % 60 == 0 && TickMath.getSqrtRatioAtTick(tick) != target) return m;
        }
        revert("none");
    }

    function test_audit_B3_t1OnGridOpensAboveRequestedCap() public needsCancun {
        uint256 mcap = _t1OnGridCap();
        _forceOrder(false);
        address token = _launchMcap(mcap, 0);
        uint256 fdv = _fdv(token);
        emit log_named_uint("requested openMarketCapUsdc", mcap);
        emit log_named_uint("opening FDV (raw USDC)      ", fdv);
        assertLe(fdv, mcap, "B-3: venue opened ABOVE the requested cap (doc: at or just under)");
        assertGe(fdv, (mcap * 9_939) / 10_000, "and within one 60-tick step below it");
    }

    // ── 2. pre-init: every route ─────────────────────────────────────────────────────────

    function test_audit_preInit_allRoutesClosed() public needsCancun {
        address next = vm.computeCreateAddress(address(launcher), vm.getNonce(address(launcher)));
        (address c0, address c1) = next < ARC_USDC ? (next, ARC_USDC) : (ARC_USDC, next);
        uint160 hostile = next < ARC_USDC ? MAX_LIM : MIN_LIM; // token astronomically cheap
        // (a) our hook, the venue's exact key, from an attacker
        vm.prank(MALLORY);
        vm.expectRevert();
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, HOOK), hostile);
        // (b) our hook, every other fee / spacing → never registered → NotVenue
        uint24[3] memory fees = [uint24(0), 3000, 0x800000];
        int24[3] memory sps = [int24(1), 10, 200];
        for (uint256 i; i < 3; ++i) {
            for (uint256 j; j < 3; ++j) {
                vm.prank(MALLORY);
                vm.expectRevert();
                pm.initialize(ArcPoolKey(c0, c1, fees[i], sps[j], HOOK), hostile);
            }
        }
        // (c) the venue / hook entry points an attacker might use to register or init
        vm.startPrank(MALLORY);
        vm.expectRevert();
        IVenueX(address(venue)).openDirect(next, ARC_USDC, 1);
        vm.expectRevert();
        IVenueX(address(venue)).claimPair(next);
        vm.expectRevert();
        IVenueX(address(venue)).graduate(next, address(0), hostile, address(0), 0);
        vm.expectRevert();
        IVenueX(address(venue)).migrate(next, hostile);
        vm.expectRevert();
        IVenueX(address(venue)).setHook(MALLORY);
        vm.expectRevert();
        IHookX(HOOK).register(ArcPoolKey(c0, c1, 0, 60, HOOK), next);
        vm.expectRevert();
        IVenueX(address(venue)).unlockCallback(abi.encode(uint8(1), bytes("")));
        vm.expectRevert();
        IHookX(HOOK).unlockCallback(abi.encode(ARC_USDC, MALLORY, uint256(1)));
        vm.stopPrank();
        // (d) a HOOKLESS pool for the predicted pair, pre-initialized at a hostile price: allowed by v4,
        //     but it is a different PoolId; our launch is unaffected and opens at its own price.
        vm.prank(MALLORY);
        pm.initialize(ArcPoolKey(c0, c1, 0, 60, address(0)), hostile);
        vm.prank(MALLORY);
        pm.initialize(ArcPoolKey(c0, c1, 3000, 60, address(0)), hostile);
        (address token,) = _launch(40e6);
        assertEq(token, next);
        uint256 fdv = _fdv(token);
        assertGt(fdv, 4_900e6, "launch opened at its own cap despite the hookless look-alikes");
    }

    // ── 3. donations ─────────────────────────────────────────────────────────────────────

    function test_audit_donations_noEffect() public needsCancun {
        // a launch that exists first, so a launch token can be donated too
        (address other, uint256 got) = _launch(100e6);
        // pre-launch donations of USDC (and another launch's token) to every piece of plumbing
        address[4] memory sinks = [address(venue), HOOK, address(launcher), address(pm)];
        vm.startPrank(CREATOR);
        for (uint256 i; i < 4; ++i) {
            usdc.transfer(sinks[i], 1_000e6);
            IERC20(other).transfer(sinks[i], got / 8);
        }
        vm.stopPrank();
        uint256 creatorBefore = usdc.balanceOf(CREATOR);
        (address token, uint256 out) = _launch(500e6);
        assertGt(out, 0);
        assertEq(creatorBefore - usdc.balanceOf(CREATOR), 500e6, "creator paid exactly the opening buy");
        assertEq(usdc.balanceOf(address(launcher)), 1_000e6, "launcher kept only the donation");
        // pool donate (v4 donate → venue's position fee growth, never collectable by anyone)
        Donator d = new Donator(pm);
        deal(ARC_USDC, address(d), 10e6, true);
        ArcPoolKey memory k = venue.keyOf(token);
        uint128 L = _activeLiquidity(token);
        uint160 sp = _sqrtPrice(token);
        d.donate(k, k.currency0 == ARC_USDC ? 10e6 : 0, k.currency1 == ARC_USDC ? 10e6 : 0);
        assertEq(_activeLiquidity(token), L, "donate moves no liquidity");
        assertEq(_sqrtPrice(token), sp, "donate moves no price");
        // trading still exact afterwards
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 10e6);
        assertGt(venue.buy(token, 10e6, 1, ALICE, type(uint256).max), 0);
        vm.stopPrank();
    }

    // ── 4. exact-output through the PoolManager (what UR's EXACT_OUT does) ────────────────

    function test_audit_exactOutput_feeSignsAndAmounts() public needsCancun {
        (address token,) = _launch(1_000e6);
        ArcPoolKey memory k = venue.keyOf(token);
        bool t0 = k.currency0 == token;
        AnySwapper s = new AnySwapper(pm);
        vm.prank(ALICE);
        usdc.approve(address(s), type(uint256).max);
        vm.prank(ALICE);
        IERC20(token).approve(address(s), type(uint256).max);
        // exact-OUTPUT buy of 1M tokens: fee is on the USDC input, the swapper pays more
        uint256 a = usdc.balanceOf(ALICE);
        uint256 p0 = usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC);
        vm.prank(ALICE);
        (int128 d0, int128 d1) = s.swap(k, !t0, int256(1_000_000 ether), t0 ? MAX_LIM : MIN_LIM, ALICE);
        int128 tokOut = t0 ? d0 : d1;
        int128 usdIn = t0 ? d1 : d0;
        assertEq(uint256(int256(tokOut)), 1_000_000 ether, "exact out delivered");
        uint256 paid = a - usdc.balanceOf(ALICE);
        assertEq(paid, uint256(int256(-usdIn)));
        uint256 toP = usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC) - p0;
        emit log_named_uint("exact-out buy paid (USDC raw)", paid);
        emit log_named_uint("platform cut", toP);
        // gross = paid - platform - creator(1%)
        assertApproxEqAbs(toP, ((paid - 2 * toP) * 100) / 10_000, 2, "1% of the gross input");
        // exact-OUTPUT sell for 5 USDC: fee on the token input (escrowed)
        uint256 e0 = _esc(TREASURY, token);
        vm.prank(ALICE);
        (d0, d1) = s.swap(k, t0, int256(5e6), t0 ? MIN_LIM : MAX_LIM, ALICE);
        assertEq(uint256(int256(t0 ? d1 : d0)), 5e6, "exact USDC out");
        assertGt(_esc(TREASURY, token), e0, "token-side fee escrowed");
    }

    // ── 5. USDC 6-dp rounding: a sell whose output is < 100 raw pays no fee ───────────────

    function test_audit_dustSellPaysNoFee() public needsCancun {
        (address token, uint256 got) = _launch(1_000e6);
        ArcPoolKey memory k = venue.keyOf(token);
        bool t0 = k.currency0 == token;
        AnySwapper s = new AnySwapper(pm);
        vm.prank(CREATOR);
        IERC20(token).approve(address(s), type(uint256).max);
        uint256 p0 = usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC);
        // ~99 raw USDC of output: price ≈ 5e-6 USDC per token → ~ 19e18 tokens
        vm.prank(CREATOR);
        (int128 d0, int128 d1) = s.swap(k, t0, -int256(10 ether), t0 ? MIN_LIM : MAX_LIM, CREATOR);
        uint256 outUsdc = uint256(int256(t0 ? d1 : d0));
        emit log_named_uint("dust sell out (raw USDC)", outUsdc);
        assertLt(outUsdc, 100);
        assertEq(usdc.balanceOf(TREASURY) + _esc(TREASURY, ARC_USDC) - p0, 0, "fee rounds to zero below 100 raw");
        got;
    }

    // ── B-2: slot0 can be pushed to the price limit for free on a pool nobody has bought yet ──

    function test_audit_B2_freeSlot0PushBeforeFirstBuy() public needsCancun {
        for (uint256 o; o < 2; ++o) {
            _forceOrder(o == 0);
            (address token,) = _launch(0);
            ArcPoolKey memory k = venue.keyOf(token);
            bool t0 = k.currency0 == token;
            uint256 fdvBefore = _fdv(token);
            AnySwapper s = new AnySwapper(pm);
            // MALLORY holds nothing at all: a 1-wei exact-in SELL meets zero liquidity and costs 0
            assertEq(IERC20(token).balanceOf(MALLORY), 0);
            vm.prank(MALLORY);
            (int128 d0, int128 d1) = s.swap(k, t0, -1, t0 ? MIN_LIM : MAX_LIM, MALLORY);
            assertEq(d0, 0);
            assertEq(d1, 0);
            uint256 fdvAfter = _fdv(token);
            emit log_named_uint(t0 ? "t0 fdv before" : "t1 fdv before", fdvBefore);
            emit log_named_uint("   fdv after free push", fdvAfter);
            assertEq(_sqrtPrice(token), t0 ? MIN_LIM : MAX_LIM, "slot0 at the limit");
            // the next real buy still pays the seeded price (no value lost), only reads are poisoned
            vm.startPrank(ALICE);
            usdc.approve(address(venue), 100e6);
            uint256 out = venue.buy(token, 100e6, 1, ALICE, type(uint256).max);
            vm.stopPrank();
            assertLt(out, (SUPPLY * 100e6) / fdvBefore, "buyer still paid at least the opening price");
        }
    }

    // ── B-1: a USDC-blacklisted creator treasury (or platform) makes the token unsellable ────

    function _blacklistable() internal {
        // same OZ ERC20 layout as the etched MockERC20, so every balance dealt in setUp survives
        vm.etch(ARC_USDC, address(new BlUSDC()).code);
    }

    function test_audit_B1_blacklistedTreasury_sellsSurvive() public needsCancun {
        _blacklistable();
        (address token, uint256 got) = _launch(100e6); // CREATOR = treasury, holds `got`
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 200e6);
        uint256 bought = venue.buy(token, 200e6, 1, ALICE, type(uint256).max);
        vm.stopPrank();
        // Circle blacklists the creator (e.g. after scam reports). Sells must still work for ALICE.
        BlUSDC(ARC_USDC).blacklist(CREATOR);
        vm.startPrank(ALICE);
        IERC20(token).approve(address(venue), bought);
        (bool ok, bytes memory why) =
            address(venue).call(abi.encodeCall(venue.sell, (token, bought / 2, 0, ALICE, type(uint256).max)));
        vm.stopPrank();
        if (!ok) emit log_named_bytes("app-route sell reverted with", why);
        // any third-party route too
        ArcPoolKey memory k = venue.keyOf(token);
        vm.startPrank(ALICE);
        IERC20(token).approve(address(direct), bought);
        (bool ok2,) = address(direct).call(abi.encodeCall(direct.swapExactIn, (k, token, bought / 4, ALICE)));
        vm.stopPrank();
        // buys keep working (fee in the token, escrowed) - a buy-only token: a honeypot
        vm.startPrank(BOB);
        usdc.approve(address(venue), 10e6);
        assertGt(venue.buy(token, 10e6, 1, BOB, type(uint256).max), 0, "buys still work");
        vm.stopPrank();
        assertTrue(ok2 == ok, "same on every route");
        assertTrue(ok, "B-1: holders cannot sell once the creator treasury is USDC-blacklisted");
        assertGt(_esc(CREATOR, ARC_USDC), 0, "the creator's USDC cut is escrowed instead");
        got;
    }

    function test_audit_B1b_blacklistedPlatform_sellsSurvive() public needsCancun {
        _blacklistable();
        (address token,) = _launch(100e6);
        BlUSDC(ARC_USDC).blacklist(TREASURY); // the hook's immutable `platform`
        vm.startPrank(CREATOR);
        IERC20(token).approve(address(venue), type(uint256).max);
        (bool ok,) = address(venue).call(abi.encodeCall(venue.sell, (token, 1_000_000 ether, 0, CREATOR, type(uint256).max)));
        vm.stopPrank();
        assertTrue(ok, "B-1b: a blacklisted platform recipient freezes every sell of every pool; immutable");
        assertGt(_esc(TREASURY, ARC_USDC), 0, "the platform's USDC cut is escrowed instead");
    }

    function test_audit_B1_ownerRemedyRestoresSells() public needsCancun {
        _blacklistable();
        (address token,) = _launch(100e6);
        BlUSDC(ARC_USDC).blacklist(CREATOR);
        launcher.locker().setTaxReceiver(token, BOB); // platform owner's receiver power
        vm.startPrank(CREATOR);
        IERC20(token).approve(address(venue), type(uint256).max);
        vm.stopPrank();
        vm.startPrank(ALICE);
        usdc.approve(address(venue), 50e6);
        uint256 b = venue.buy(token, 50e6, 1, ALICE, type(uint256).max);
        IERC20(token).approve(address(venue), b);
        assertGt(venue.sell(token, b / 2, 0, ALICE, type(uint256).max), 0, "owner remedy works");
        vm.stopPrank();
    }

    // ── 6. gas: worst case the web can send ──────────────────────────────────────────────

    function _str(uint256 n, bytes1 c) internal pure returns (string memory) {
        bytes memory b = new bytes(n);
        for (uint256 i; i < n; ++i) b[i] = c;
        return string(b);
    }

    function _allocs20() internal pure returns (ArcV4Launcher.Allocation[] memory a) {
        a = new ArcV4Launcher.Allocation[](20);
        for (uint256 i; i < 20; ++i) {
            uint8 lk = uint8(i % 3);
            a[i] = ArcV4Launcher.Allocation(
                address(uint160(0x10000 + i)),
                100, // 20 x 1% = 20% (the default cap)
                lk,
                lk == 1 ? uint64(T0 + 365 days) : (lk == 2 ? uint64(T0 + 30 days) : 0),
                lk == 2 ? 365 days : 0
            );
        }
    }

    function _gasLaunch(uint256 uriLen, uint256 buy, uint256 n) internal returns (uint256 used) {
        ArcV4Launcher.LaunchParams memory p =
            ArcV4Launcher.LaunchParams(_str(32, "N"), _str(10, "S"), _str(uriLen, "u"), 200, 5_000e6);
        ArcV4Launcher.Allocation[] memory a = _allocs20();
        assembly {
            mstore(a, n)
        }
        bytes32 d = launcher.permitDigest(CREATOR, a, bytes32("salt"), p.name, p.symbol, 77, T0 + 10 minutes);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(SIGNER_PK, d);
        ArcV4Launcher.AllocationPermit memory permit =
            ArcV4Launcher.AllocationPermit(bytes32("salt"), 77, T0 + 10 minutes, abi.encodePacked(r, s, v));
        vm.prank(CREATOR);
        usdc.approve(address(launcher), buy);
        vm.prank(CREATOR);
        uint256 g = gasleft();
        launcher.launchWithAllocations(p, a, permit, buy, 1, T0 + 1 hours);
        used = g - gasleft();
    }

    function test_audit_gas_worstCaseWebLaunch() public needsCancun {
        uint256 g = _gasLaunch(5_800, 5_000e6, 20);
        emit log_named_uint("launchWithAllocations 20 allocs, 5.8KB URI, 32/10 name/symbol, 5k USDC buy", g);
        assertLt(g, 1 << 24, "under Arc's per-tx cap");
    }

    function test_audit_gas_simBaselineConfig() public needsCancun {
        uint256 g = _gasLaunch(0, 50e6, 3);
        emit log_named_uint("baseline (3 allocs, empty URI, 50 USDC buy) - sim on real Arc measured 3,768,034", g);
    }

    function test_audit_gas_uriLengthToCap() public needsCancun {
        uint256 g = _gasLaunch(20_000, 5_000e6, 20);
        emit log_named_uint("20 allocs + 20KB URI", g);
    }
}
