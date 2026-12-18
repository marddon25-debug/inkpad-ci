// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// NO import of src/v4 or lib/v4-core here, on purpose: those compile at cancun, and pulling them into
// this (berlin) test's compilation unit makes Foundry build a second, cancun copy of LaunchToken /
// LaunchTokenDeployer that the WHOLE suite then links against (measured: 276 unrelated tests went
// NotActivated). The venue and hook are deployed from their artifacts and driven through interfaces.

/// ABI-identical to v4-core's PoolKey (Currency and IHooks are addresses).
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

interface IPoolManagerB {
    function initialize(PoolKey memory key, uint160 sqrtPriceX96) external returns (int24);
}

interface PadV4Venue {
    function setHook(address h) external;
    function unlockTimeOf(address token) external view returns (uint64);
    function keyOf(address token) external view returns (PoolKey memory);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

interface PadFeeHook {
    function flagsOk() external view returns (bool);
    function escrowedOf(address who, uint256 id) external view returns (uint256);
    function redeemEscrow(address currency, address to) external returns (uint256);
}

library PadV4VenueErrors {
    bytes4 constant NoAntiSnipeOnV4 = bytes4(keccak256("NoAntiSnipeOnV4()"));
    bytes4 constant NoAllowlistOnV4 = bytes4(keccak256("NoAllowlistOnV4()"));
}

interface IWETHb {
    function deposit() external payable;
}

interface IFiatB {
    function blacklister() external view returns (address);
    function blacklist(address who) external;
    function unBlacklist(address who) external;
    function isBlacklisted(address who) external view returns (bool);
}

interface IPermit2b {
    function approve(address token, address spender, uint160 amount, uint48 expiration) external;
}

interface IURb {
    function execute(bytes calldata commands, bytes[] calldata inputs, uint256 deadline) external payable;
}

interface IStateViewB {
    function getLiquidity(bytes32 poolId) external view returns (uint128);
    function getSlot0(bytes32 poolId) external view returns (uint160, int24, uint24, uint24);
}

/// Uniswap v4 Universal Router 2.1 single-hop params (lib/v4-periphery IV4Router).
struct ExactInSingle {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountIn;
    uint128 amountOutMinimum;
    uint256 minHopPriceX36;
    bytes hookData;
}

struct ExactOutSingle {
    PoolKey poolKey;
    bool zeroForOne;
    uint128 amountOut;
    uint128 amountInMaximum;
    uint256 minHopPriceX36;
    bytes hookData;
}

/// @notice PAD v3.2 ON A UNISWAP-v4 CHAIN, on a Base mainnet fork: curves graduate, and direct launches
/// open, into a v4 pool carrying PadFeeHook. The platform fee (and the creator's steady tax) is taken BY
/// THE POOL on: our app's route (PadV4Venue.buy/sell), Uniswap's Universal Router 2.1.2 directly (exact
/// in AND exact out), and the pad's own opening buy - at 0%, 1% and 6%. The token stays a plain ERC-20:
/// wallet transfers pay nothing. The fee can only go down; lowering moves no liquidity; the LP is owned
/// by the venue, which has no code path that removes it.
///
/// Run: FOUNDRY_PROFILE=execnew forge test --match-path test/PadV32V4Fork.t.sol   (cancun execution)
/// env BASE_RPC (default https://mainnet.base.org).
contract PadV32V4ForkTest is Test {
    address constant WETH = 0x4200000000000000000000000000000000000006;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913; // Base USDC (FiatToken, live blacklister)
    address constant V3F = 0x33128a8fC17869897dcE68Ed026d694621f6FDfD;
    address constant PM = 0x498581fF718922c3f8e6A244956aF099B2652b2b;
    address constant UR = 0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40; // Universal Router 2.1.2
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant STATEVIEW = 0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71;
    address constant HOOK = address(uint160(0x00000000000000000000000000000000Fee02044)); // flags 0x2044
    uint256 constant DL = type(uint256).max;

    Launchpad pad;
    PadV4Venue venue;
    PadFeeHook hook;
    address feeRecipient = address(0xFEE0FEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    bool forked;

    function setUp() public {
        // Opt-in: needs a cancun EXECUTION profile (FOUNDRY_PROFILE=execnew) and network access.
        if (!vm.envOr("V4_FORK_TESTS", false)) return;
        string memory rpc = vm.envOr("BASE_RPC", string("https://mainnet.base.org"));
        try vm.createSelectFork(rpc) {
            forked = true;
        } catch {
            return;
        }
        pad = new Launchpad(V3F, WETH, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        venue = PadV4Venue(deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(pad), PM)));
        address impl = deployCode("PadFeeHook.sol:PadFeeHook", abi.encode(PM, address(venue), feeRecipient));
        vm.etch(HOOK, impl.code);
        hook = PadFeeHook(HOOK);
        assertTrue(hook.flagsOk(), "hook address does not carry its flags");
        venue.setHook(HOOK);
        pad.setRouter(address(venue));
        pad.setGraduator(address(venue));
        pad.setV3lpOff();
    }

    // ── helpers ──────────────────────────────────────────────────────────────────────

    function _p(Launchpad.Mode mode, uint16 tax) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "V4";
        p.symbol = "V4";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = tax;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    function _weth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWETHb(WETH).deposit{value: amt}();
    }

    function _graduated(uint16 fee, uint16 tax) internal returns (address token) {
        if (pad.tokenFeeBps() != fee) pad.setTokenFeeBps(fee);
        vm.prank(creator);
        token = pad.launch(_p(Launchpad.Mode.CURVE, tax));
        _weth(alice, 12 ether);
        vm.startPrank(alice);
        IERC20(WETH).approve(address(pad), type(uint256).max);
        pad.buy(token, 12 ether, 0, DL);
        vm.stopPrank();
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated && v.gradV2, "not graduated onto the venue");
        assertEq(v.pool, HOOK, "venue marker is not the hook");
        assertEq(uint256(v.unlockTime), 0, "a v3.2 graduation carries an unlock time");
    }

    function _id(address token) internal view returns (bytes32) {
        return keccak256(abi.encode(venue.keyOf(token)));
    }

    function _esc(address who, address cur) internal view returns (uint256) {
        return hook.escrowedOf(who, uint256(uint160(cur)));
    }

    /// platform + creator take of one swap, wherever it landed (paid in kind or escrowed)
    function _take(address cur) internal view returns (uint256 p, uint256 c) {
        p = IERC20(cur).balanceOf(feeRecipient) + _esc(feeRecipient, cur);
        c = IERC20(cur).balanceOf(creator) + _esc(creator, cur);
    }

    function _urApprove(address who, address token) internal {
        vm.startPrank(who);
        IERC20(token).approve(PERMIT2, type(uint256).max);
        IPermit2b(PERMIT2).approve(token, UR, type(uint160).max, type(uint48).max);
        vm.stopPrank();
    }

    function _urExactIn(address who, address token, bool buy_, uint128 amtIn) internal {
        PoolKey memory key = venue.keyOf(token);
        address quote = key.currency0 == token ? key.currency1 : key.currency0;
        address tin = buy_ ? quote : token;
        address tout = buy_ ? token : quote;
        bool z = key.currency0 == tin;
        bytes memory actions = abi.encodePacked(uint8(0x06), uint8(0x0c), uint8(0x0f));
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactInSingle(key, z, amtIn, 0, 0, ""));
        params[1] = abi.encode(tin, uint256(amtIn));
        params[2] = abi.encode(tout, uint256(0));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        vm.prank(who);
        IURb(UR).execute(abi.encodePacked(uint8(0x10)), inputs, DL);
    }

    function _urExactOutBuy(address who, address token, uint128 amtOut, uint128 maxIn) internal {
        PoolKey memory key = venue.keyOf(token);
        bool z = key.currency0 == WETH;
        bytes memory actions = abi.encodePacked(uint8(0x08), uint8(0x0c), uint8(0x0f));
        bytes[] memory params = new bytes[](3);
        params[0] = abi.encode(ExactOutSingle(key, z, amtOut, maxIn, 0, ""));
        params[1] = abi.encode(WETH, uint256(maxIn));
        params[2] = abi.encode(token, uint256(0));
        bytes[] memory inputs = new bytes[](1);
        inputs[0] = abi.encode(actions, params);
        vm.prank(who);
        IURb(UR).execute(abi.encodePacked(uint8(0x10)), inputs, DL);
    }

    // ── 1. graduation lands in a hooked v4 pool, LP owned by the venue, token is plain ──

    function test_graduation_into_hooked_v4_pool() public {
        if (!forked) return;
        address token = _graduated(100, 200);
        uint128 liq = IStateViewB(STATEVIEW).getLiquidity(_id(token));
        assertGt(liq, 0, "no liquidity in the v4 pool");
        assertEq(IERC20(token).balanceOf(address(venue)), 0, "venue kept tokens");
        // the token's own levy is dormant on this venue: a wallet transfer moves the full amount
        uint256 a = IERC20(token).balanceOf(alice) / 3;
        vm.prank(alice);
        IERC20(token).transfer(bob, a);
        assertEq(IERC20(token).balanceOf(bob), a, "wallet transfer was levied");
        // nobody can open a look-alike pool on our hook
        PoolKey memory k = venue.keyOf(token);
        k.tickSpacing = 10;
        vm.expectRevert();
        IPoolManagerB(PM).initialize(k, uint160(1) << 96);
    }

    // ── 2. the fee on every route, at 0 / 1 / 6 % ──

    function _routes(uint16 fee, uint16 tax) internal {
        address token = _graduated(fee, tax);
        bytes32 id = _id(token);
        uint128 liq0 = IStateViewB(STATEVIEW).getLiquidity(id);

        // (a) our app: venue.buy
        _weth(bob, 3 ether);
        vm.prank(bob);
        IERC20(WETH).approve(address(venue), type(uint256).max);
        (uint256 p0, uint256 c0) = _take(token);
        vm.prank(bob);
        uint256 out = venue.buy(token, 0.5 ether, 1, bob, DL);
        (uint256 p1, uint256 c1) = _take(token);
        uint256 g = out + (p1 - p0) + (c1 - c0);
        assertEq(p1 - p0, (g * fee) / 10000, "app buy: platform");
        assertEq(c1 - c0, (g * tax) / 10000, "app buy: creator");
        assertEq(IERC20(token).balanceOf(bob), out, "app buy: buyer");

        // (b) our app: venue.sell half
        uint256 half = out / 2;
        vm.startPrank(bob);
        IERC20(token).approve(address(venue), type(uint256).max);
        (p0, c0) = _take(WETH);
        uint256 w0 = IERC20(WETH).balanceOf(bob);
        uint256 q = venue.sell(token, half, 1, bob, DL);
        vm.stopPrank();
        (p1, c1) = _take(WETH);
        assertEq(IERC20(WETH).balanceOf(bob) - w0, q);
        g = q + (p1 - p0) + (c1 - c0);
        assertEq(p1 - p0, (g * fee) / 10000, "app sell: platform");
        assertEq(c1 - c0, (g * tax) / 10000, "app sell: creator");

        // (c) Universal Router, exact in, buy
        _urApprove(bob, WETH);
        _urApprove(bob, token);
        (p0, c0) = _take(token);
        uint256 t0 = IERC20(token).balanceOf(bob);
        _urExactIn(bob, token, true, 0.5 ether);
        (p1, c1) = _take(token);
        uint256 got = IERC20(token).balanceOf(bob) - t0;
        g = got + (p1 - p0) + (c1 - c0);
        assertGt(got, 0);
        assertEq(p1 - p0, (g * fee) / 10000, "UR buy: platform");
        assertEq(c1 - c0, (g * tax) / 10000, "UR buy: creator");

        // (d) Universal Router, exact OUT, buy: the fee comes on top of the input
        (p0, c0) = _take(WETH);
        w0 = IERC20(WETH).balanceOf(bob);
        t0 = IERC20(token).balanceOf(bob);
        _urExactOutBuy(bob, token, uint128(got / 4), 1 ether);
        (p1, c1) = _take(WETH);
        assertEq(IERC20(token).balanceOf(bob) - t0, got / 4, "UR exact-out: amount");
        uint256 paid = w0 - IERC20(WETH).balanceOf(bob);
        g = paid - (p1 - p0) - (c1 - c0);
        assertEq(p1 - p0, (g * fee) / 10000, "UR exact-out: platform");
        assertEq(c1 - c0, (g * tax) / 10000, "UR exact-out: creator");

        // (e) Universal Router, exact in, SELL 100% of the wallet
        uint256 all = IERC20(token).balanceOf(bob);
        (p0, c0) = _take(WETH);
        w0 = IERC20(WETH).balanceOf(bob);
        _urExactIn(bob, token, false, uint128(all));
        (p1, c1) = _take(WETH);
        assertEq(IERC20(token).balanceOf(bob), 0, "a 100% sell left a balance");
        g = (IERC20(WETH).balanceOf(bob) - w0) + (p1 - p0) + (c1 - c0);
        assertEq(p1 - p0, (g * fee) / 10000, "UR sell: platform");

        // (f) lower-only, and lowering moves no liquidity
        LaunchToken t = LaunchToken(token);
        vm.expectRevert(LaunchToken.FeeCap.selector);
        t.lowerPlatformFee(fee + 1);
        if (fee > 0) {
            uint128 before = IStateViewB(STATEVIEW).getLiquidity(id);
            t.lowerPlatformFee(fee - 1);
            assertEq(IStateViewB(STATEVIEW).getLiquidity(id), before, "lowering moved liquidity");
            (p0, c0) = _take(token);
            vm.prank(bob);
            out = venue.buy(token, 0.1 ether, 1, bob, DL);
            (p1, c1) = _take(token);
            g = out + (p1 - p0) + (c1 - c0);
            assertEq(p1 - p0, (g * (fee - 1)) / 10000, "the lowered rate is not what the pool charges");
            vm.expectRevert(LaunchToken.FeeCap.selector);
            t.lowerPlatformFee(fee); // never back up
        }
        // the venue's locked position is still there in full (no LP left the pool)
        assertGe(IStateViewB(STATEVIEW).getLiquidity(id), liq0, "LP left the pool");
    }

    function test_fee_routes_0pct() public {
        if (!forked) return;
        _routes(0, 0);
    }

    function test_fee_routes_1pct() public {
        if (!forked) return;
        _routes(100, 200);
    }

    function test_fee_routes_6pct() public {
        if (!forked) return;
        _routes(600, 600);
    }

    // ── 3. direct launch on v4 (the pad's V3LP entry points route to the venue) ──

    function test_direct_launch_opens_hooked_pool_with_opening_buy() public {
        if (!forked) return;
        _weth(creator, 1 ether);
        vm.startPrank(creator);
        IERC20(WETH).approve(address(pad), type(uint256).max);
        (address token, uint256 bought) = pad.launchAt(_p(Launchpad.Mode.V3LP, 200), 5000, 0, 0.1 ether, 1, DL);
        vm.stopPrank();
        assertGt(bought, 0, "opening buy bought nothing");
        assertEq(IERC20(token).balanceOf(creator), bought);
        assertEq(pad.getLaunch(token).pool, HOOK);
        assertGt(_esc(feeRecipient, token), 0, "the opening buy paid no platform fee");
        // opened at (or one 0.6% grid step under) the requested 5,000-unit cap
        (uint160 sp,,,) = IStateViewB(STATEVIEW).getSlot0(_id(token));
        assertGt(sp, 0);
        // and trades both ways through the Universal Router
        _weth(bob, 1 ether);
        _urApprove(bob, WETH);
        _urApprove(bob, token);
        _urExactIn(bob, token, true, 0.2 ether);
        uint256 b = IERC20(token).balanceOf(bob);
        _urExactIn(bob, token, false, uint128(b));
        assertEq(IERC20(token).balanceOf(bob), 0);
    }

    /// OWNER RULE 2026-10-29 on the v4 venue: EVERY launch pays the platform 0.5% of supply in the launch tx (the
    /// direct pool opens on the rest; a curve burns the spare 0.5% of the 1% maximum at launch, so the pool
    /// still takes 190M), and nothing is held.
    function test_platform_supply_on_v4_direct_and_curve() public {
        if (!forked) return;
        PlatformSupply ps = PlatformSupply(pad.platformSupply());
        address sr = ps.supplyRecipient();
        assertEq(sr, address(this), "the deployer is the initial supply recipient");
        _weth(creator, 1 ether);
        vm.startPrank(creator);
        IERC20(WETH).approve(address(pad), type(uint256).max);
        (address d,) = pad.launchAt(_p(Launchpad.Mode.V3LP, 0), 5000, 0, 0.1 ether, 1, DL);
        vm.stopPrank();
        assertEq(IERC20(d).balanceOf(sr), 5_000_000 ether, "direct: 0.5% straight to the platform");
        assertEq(IERC20(d).balanceOf(address(pad)), 0, "direct: the pad pushed the rest");
        assertEq(IERC20(d).balanceOf(address(venue)), 0, "direct: the venue kept nothing");

        address token = _graduated(100, 0);
        assertEq(ps.heldOf(token), 0, "curve: nothing held");
        assertEq(IERC20(token).balanceOf(sr), 5_000_000 ether, "curve: paid at launch");
        uint256 dead = IERC20(token).balanceOf(address(0xdEaD));
        assertApproxEqAbs(dead, 5_000_000 ether, 1e18, "curve: the spare 0.5% burned at launch, dust at graduation");
        assertEq(venue.unlockTimeOf(token), uint64(block.timestamp + 90 days), "90-day lock");
    }

    function test_direct_launch_refuses_anti_snipe_and_allowlist_on_v4() public {
        if (!forked) return;
        Launchpad.LaunchParams memory p = _p(Launchpad.Mode.V3LP, 200);
        p.launchTaxBps = 2000;
        p.launchTaxDuration = 1 hours;
        vm.prank(creator);
        vm.expectRevert(PadV4VenueErrors.NoAntiSnipeOnV4);
        pad.launch(p);
        vm.prank(creator);
        vm.expectRevert(PadV4VenueErrors.NoAllowlistOnV4);
        pad.launchAt(_p(Launchpad.Mode.V3LP, 200), 5000, 600, 0, 0, DL);
    }

    // ── 4. the platform owner's takeover powers on the v4 path: fee rights move, liquidity never ──

    function test_takeover_moves_fee_rights_only_never_the_position() public {
        if (!forked) return;
        TimelockLocker locker = pad.locker();
        locker.setCommunityImpl(address(new CommunityPool()));
        address token = _graduated(100, 300);
        bytes32 id = _id(token);
        uint128 liq0 = IStateViewB(STATEVIEW).getLiquidity(id);
        (uint160 sp0,,,) = IStateViewB(STATEVIEW).getSlot0(id);
        _weth(bob, 3 ether);
        vm.prank(bob);
        IERC20(WETH).approve(address(venue), type(uint256).max);

        // (a) reassign the creator's fee stream (a rugging creator loses it; nothing else moves)
        address newRecv = address(0xBEEF);
        locker.setTaxReceiver(token, newRecv);
        (uint160 sp1,,,) = IStateViewB(STATEVIEW).getSlot0(id);
        assertEq(IStateViewB(STATEVIEW).getLiquidity(id), liq0, "reassignment moved liquidity");
        assertEq(sp1, sp0, "reassignment moved the price");
        uint256 cOld = _esc(creator, token);
        vm.prank(bob);
        venue.buy(token, 0.3 ether, 1, bob, DL);
        assertGt(_esc(newRecv, token), 0, "the new receiver got nothing");
        assertEq(_esc(creator, token), cOld, "the old creator still accrues");

        // (b) community mode: the stream goes to the holder snapshot, claimable by merkle proof
        address holder = address(0xC0FFEE2);
        bytes32 root = keccak256(bytes.concat(keccak256(abi.encode(holder, uint256(1)))));
        (address cp,) = locker.setCommunity(token, root, 1, "v4-fork");
        assertEq(LaunchToken(token).treasury(), cp, "tax stream not pointed at the community");
        vm.prank(bob);
        venue.buy(token, 0.3 ether, 1, bob, DL);
        uint256 owed = _esc(cp, token);
        assertGt(owed, 0, "the community pool accrued nothing");
        hook.redeemEscrow(token, cp);
        CommunityPool(cp).claim(1, holder, 1, new bytes32[](0));
        assertGt(IERC20(token).balanceOf(holder), 0, "the holder claimed nothing");
        // the venue's position: untouched by every power (only trades moved the price)
        assertEq(IStateViewB(STATEVIEW).getLiquidity(id), liq0, "a power moved liquidity");
        assertEq(IERC20(token).balanceOf(address(venue)), 0, "venue holds tokens");
    }

    // ── 5. Arc audit F-1: a fee recipient the QUOTE token blocklists can never freeze a sell ──

    function _usdcLaunch() internal returns (address token) {
        address[] memory q = new address[](1);
        q[0] = USDC;
        uint256[] memory u = new uint256[](1);
        u[0] = 1e6; // one unit = $1: a 5,000-unit cap opens at $5,000
        pad.setQuotes(q, true, u);
        Launchpad.LaunchParams memory p = _p(Launchpad.Mode.V3LP, 200);
        p.quote = USDC;
        vm.prank(creator);
        (token,) = pad.launchAt(p, 5000, 0, 0, 0, DL);
        assertEq(venue.keyOf(token).currency0 == USDC || venue.keyOf(token).currency1 == USDC, true, "not a USDC pool");
    }

    function _blocklist(address who) internal {
        vm.prank(IFiatB(USDC).blacklister());
        IFiatB(USDC).blacklist(who);
        assertTrue(IFiatB(USDC).isBlacklisted(who));
    }

    function test_blocklisted_fee_recipients_never_block_a_sell() public {
        if (!forked) return;
        address token = _usdcLaunch();
        deal(USDC, bob, 2_000e6);
        vm.startPrank(bob);
        IERC20(USDC).approve(address(venue), type(uint256).max);
        IERC20(token).approve(address(venue), type(uint256).max);
        uint256 got = venue.buy(token, 1_000e6, 1, bob, DL);
        vm.stopPrank();
        // the creator (default treasury) AND the platform recipient are now blocked by USDC itself
        _blocklist(creator);
        _blocklist(feeRecipient);
        uint256 ce0 = _esc(creator, USDC);
        uint256 pe0 = _esc(feeRecipient, USDC);
        // our app's sell: the USDC-side cuts cannot be paid in kind -> escrowed, and the sell SUCCEEDS
        vm.prank(bob);
        uint256 q = venue.sell(token, got / 2, 1, bob, DL);
        assertGt(q, 0, "sell paid nothing");
        assertGt(_esc(creator, USDC) - ce0, 0, "the creator's cut vanished");
        assertGt(_esc(feeRecipient, USDC) - pe0, 0, "the platform's cut vanished");
        // ...and through the Universal Router, a 100% sell
        _urApprove(bob, token);
        uint256 rest = IERC20(token).balanceOf(bob);
        _urExactIn(bob, token, false, uint128(rest));
        assertEq(IERC20(token).balanceOf(bob), 0, "the 100% sell did not go through");
        // buys still work too
        deal(USDC, alice, 100e6);
        vm.startPrank(alice);
        IERC20(USDC).approve(address(venue), type(uint256).max);
        assertGt(venue.buy(token, 100e6, 1, alice, DL), 0);
        vm.stopPrank();
        // the escrow stays claimable: refused while blocked, paid once unblocked
        uint256 owed = _esc(creator, USDC);
        vm.expectRevert();
        hook.redeemEscrow(USDC, creator);
        vm.prank(IFiatB(USDC).blacklister());
        IFiatB(USDC).unBlacklist(creator);
        hook.redeemEscrow(USDC, creator);
        assertEq(IERC20(USDC).balanceOf(creator), owed, "the escrow did not pay out in full");
    }

    // ── 6. the escrow pays out as the real asset, only to the address it names ──

    function test_escrow_redeems_to_platform() public {
        if (!forked) return;
        address token = _graduated(100, 0);
        _weth(bob, 1 ether);
        vm.startPrank(bob);
        IERC20(WETH).approve(address(venue), type(uint256).max);
        venue.buy(token, 0.5 ether, 1, bob, DL);
        vm.stopPrank();
        uint256 owed = _esc(feeRecipient, token);
        assertGt(owed, 0);
        vm.prank(address(0xDEAD1)); // anyone may push it
        hook.redeemEscrow(token, feeRecipient);
        assertEq(IERC20(token).balanceOf(feeRecipient), owed);
        assertEq(_esc(feeRecipient, token), 0);
    }
}
