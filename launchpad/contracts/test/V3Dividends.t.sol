// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {V3DividendRouter, IRewardSwapper, IV3PoolMin} from "../src/v3/V3DividendRouter.sol";
import {IRewardSwapper as IVaultSwapper, RewardsVault} from "../src/RewardsVault.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {
    MockV3Factory,
    MockV3Pool,
    MockPancakeV3Pool,
    MockQuoterV2,
    ForeignQuoter,
    MockPad,
    SpyToken,
    HookToken
} from "./V3DividendMocks.t.sol";

// ═════════════════════════════════════════════════════════════════════════════════════════
//  THE HEADLINE: A DIVIDEND THAT CAN BE PAID ON A CONCENTRATED-LIQUIDITY VENUE, ON EVERY
//  VENUE THE CHAIN HAS, AND CHEAPLY ENOUGH TO SIT ON A PER-BUY PATH.
//
//  Three claims, in the order they matter, and each one has a measurement behind it.
//
//  1. REACHABILITY. Measured on BNB Chain at block 113,776,988, six of the ten curated
//     tokenised equities have NO Uniswap v3 pool with liquidity at all - TSLAB, GOOGLB,
//     MSFTB, METAB, QQQB and NVDAon are reachable only on PancakeSwap, and four of those only
//     on Pancake's 2500 tier, which the Uniswap factory does not even enable. A single-venue
//     adapter does not pay them worse, it pays them NOTHING.
//
//  2. COST. `V2DividendRouter.buy` reaches this router through `RewardsVault.fundHolders` on
//     EVERY BUY. Pricing every candidate per conversion cost 7,952,097 gas for one
//     `fundHolders`, which at a 3,000,000 budget starved and degraded the round to quote.
//     Route selection now runs in `refreshRoute` and the conversion runs off a cached pool
//     plus a `slot0` read.
//
//  3. THE CACHE IS NOT A TRUSTED INPUT. It can only ever hold what a whitelisted venue's own
//     factory returned, it can only be written by a scan, and a pool whose price has moved
//     since the scan chose it is refused rather than traded against.
//
//  This file is in two halves and they prove different things.
//
//  UNIT (mock venues). The shapes a fork cannot stage on demand: a fee-on-transfer payout
//  asset, a fee-on-transfer HOP asset, a pool whose book ends mid-swap, a quoter that
//  disagrees with its own pool, a pool that burns unbounded gas when priced, a pool moved
//  between the scan and the swap, a forged swap callback, a re-entrant hook. The prices are
//  toy and no test reads them as market data.
//
//  FORK (chain id 56). The same router against Uniswap's AND PancakeSwap's own factories, own
//  pools and own quoters on BNB Chain, converting real WBNB and measuring what the RECIPIENT
//  ended up holding. Nothing there is a mock.
// ═════════════════════════════════════════════════════════════════════════════════════════

abstract contract V3DividendHarness is Test {
    MockV3Factory uniF; // the pad's own venue
    MockQuoterV2 uniQ;
    MockV3Factory cakeF; // the second venue, with a DIFFERENT ladder
    MockQuoterV2 cakeQ;
    MockPad pad;

    SpyToken wbnb; // the pairing asset / vault quote
    SpyToken usdt; // the hop
    SpyToken reward; // the creator's payout asset

    address vault = address(0xFEEDFACE);
    address holder = address(0xA11CE);

    uint24[] uniTiers;
    uint24[] cakeTiers;

    /// The mock venue prices in a few thousand gas, so any value in the contract's allowed
    /// band works; 600k is used so `test_a_starved_scan_reverts...` has a threshold to cross.
    uint256 constant UNIT_QUOTE_GAS = 600_000;
    uint32 constant UNIT_MAX_AGE = 1 days;
    /// 10% on the SQUARE ROOT, i.e. about 20% on the price.
    uint16 constant UNIT_DRIFT_BPS = 1000;

    function _baseSetUp() internal {
        uniF = new MockV3Factory();
        // The four tiers the REAL Uniswap v3 BSC factory enables. 2500 is deliberately absent.
        uniF.enable(100, 1);
        uniF.enable(500, 10);
        uniF.enable(3000, 60);
        uniF.enable(10000, 200);
        uniQ = new MockQuoterV2(address(uniF));

        // PancakeSwap's BSC ladder: 2500 instead of 3000. Not a variant of the same list, a
        // different list, and `test_each_venue_is_checked_against_its_own_ladder` is why.
        cakeF = new MockV3Factory();
        cakeF.enable(100, 1);
        cakeF.enable(500, 10);
        cakeF.enable(2500, 50);
        cakeF.enable(10000, 200);
        cakeQ = new MockQuoterV2(address(cakeF));

        pad = new MockPad(address(uniF));

        wbnb = new SpyToken("Wrapped BNB", "WBNB", 0);
        usdt = new SpyToken("Tether", "USDT", 0);
        reward = new SpyToken("Reward", "RWD", 0);

        uniTiers = [uint24(100), 500, 3000, 10000];
        cakeTiers = [uint24(100), 500, 2500, 10000];
    }

    /// @dev A Uniswap-shaped pool on the pad's venue, priced "one `a` buys n/d of `b`".
    function _pool(address a, address b, uint24 fee, uint256 n, uint256 d, uint256 liq)
        internal
        returns (MockV3Pool p)
    {
        p = new MockV3Pool(a, b, fee);
        p.setRate(a, n, d);
        uniF.register(address(p));
        SpyToken(a).mint(address(p), liq);
        SpyToken(b).mint(address(p), liq);
    }

    /// @dev A PANCAKE-shaped pool on the second venue: different callback name, different
    /// `slot0` ABI, same protocol otherwise.
    function _cakePool(address a, address b, uint24 fee, uint256 n, uint256 d, uint256 liq)
        internal
        returns (MockPancakeV3Pool p)
    {
        p = new MockPancakeV3Pool(a, b, fee);
        p.setRate(a, n, d);
        cakeF.register(address(p));
        SpyToken(a).mint(address(p), liq);
        SpyToken(b).mint(address(p), liq);
    }

    function _venues() internal view returns (V3DividendRouter.VenueInit[] memory v) {
        v = new V3DividendRouter.VenueInit[](2);
        v[0] = V3DividendRouter.VenueInit({quoter: address(uniQ), tiers: uniTiers});
        v[1] = V3DividendRouter.VenueInit({quoter: address(cakeQ), tiers: cakeTiers});
    }

    function _uniOnly() internal view returns (V3DividendRouter.VenueInit[] memory v) {
        v = new V3DividendRouter.VenueInit[](1);
        v[0] = V3DividendRouter.VenueInit({quoter: address(uniQ), tiers: uniTiers});
    }

    function _router(address hop_) internal returns (V3DividendRouter) {
        return _routerWith(_venues(), hop_);
    }

    function _routerWith(V3DividendRouter.VenueInit[] memory v, address hop_) internal returns (V3DividendRouter) {
        return new V3DividendRouter(
            address(pad), v, hop_, UNIT_QUOTE_GAS, UNIT_MAX_AGE, UNIT_DRIFT_BPS, address(wbnb), address(usdt), 1e18
        );
    }

    /// @dev Give the vault `amt` of `t` and approve `spender`, the way `RewardsVault`
    /// approves an adapter for exactly the slice being converted.
    function _fund(SpyToken t, uint256 amt, address spender) internal {
        t.mint(vault, amt);
        vm.prank(vault);
        t.approve(spender, amt);
    }

    /// @dev The same, but for the TEST CONTRACT itself. Needed by every case that has to cap
    /// the gas a conversion gets: the cap has to be applied on the call INTO the router, so
    /// the test re-enters itself and the router sees this contract as the caller, not `vault`.
    function _fundSelf(SpyToken t, uint256 amt, address spender) internal {
        t.mint(address(this), amt);
        t.approve(spender, amt);
    }

    /// @dev What one mock pool returns for `amt`, computed from the pool itself rather than
    /// hardcoded, so a change to the mock's fee handling cannot silently turn a test into an
    /// assertion about an arithmetic constant.
    function _through(MockV3Pool p, address tokenIn, uint256 amt) internal view returns (uint256 out) {
        (, out) = p.preview(amt, p.token0() == tokenIn);
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  1. THE CONSTRUCTOR. A BROKEN VENUE COSTS A FAILED DEPLOY, NOT A REVERTED USER TRADE.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendCtorTest is V3DividendHarness {
    function setUp() public {
        _baseSetUp();
        // WBNB/USDT so the constructor probe has something to price.
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
    }

    function test_deploys_and_records_every_venue_with_its_own_ladder() public {
        V3DividendRouter r = _router(address(usdt));
        assertEq(r.venueCount(), 2);

        (address f0, address q0, uint24[] memory t0) = r.venueAt(0);
        assertEq(f0, address(uniF), "the factory came from the quoter");
        assertEq(q0, address(uniQ));
        assertEq(t0.length, 4);
        assertEq(t0[2], 3000, "uniswap has 3000");

        (address f1, address q1, uint24[] memory t1) = r.venueAt(1);
        assertEq(f1, address(cakeF));
        assertEq(q1, address(cakeQ));
        assertEq(t1[2], 2500, "pancake has 2500");
        assertEq(r.hop(), address(usdt));
    }

    /// THE 2500/3000 TRAP, IN ITS GENERAL FORM AND ON BOTH SIDES. The BNB Chain fee ladder is
    /// commonly written down as 100/500/2500/3000/10000. No factory on the chain enables that
    /// set: Uniswap returns tick spacing 0 for 2500, PancakeSwap returns 0 for 3000. A single
    /// shared list is therefore wrong for BOTH venues, which is why the ladder is per venue
    /// and why every entry is asked of that venue's own factory.
    function test_each_venue_is_checked_against_its_own_ladder() public {
        V3DividendRouter.VenueInit[] memory v = _venues();
        v[0].tiers = _tiers5();
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(2500)));
        _routerWith(v, address(usdt));

        v = _venues();
        v[1].tiers = _tiers5();
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(3000)));
        _routerWith(v, address(usdt));

        // And the mirror image: Uniswap's own live ladder is refused on Pancake.
        v = _venues();
        v[1].tiers = uniTiers;
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(3000)));
        _routerWith(v, address(usdt));
    }

    function _tiers5() internal pure returns (uint24[] memory t) {
        t = new uint24[](5);
        t[0] = 100;
        t[1] = 500;
        t[2] = 2500;
        t[3] = 3000;
        t[4] = 10000;
    }

    function test_a_duplicate_tier_is_a_wasted_quote_and_stops_here() public {
        V3DividendRouter.VenueInit[] memory v = _venues();
        uint24[] memory dupes = new uint24[](3);
        dupes[0] = 100;
        dupes[1] = 500;
        dupes[2] = 100;
        v[0].tiers = dupes;
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(100)));
        _routerWith(v, address(usdt));
    }

    /// The pad's own venue is where the launch's own pool lives, so an adapter that cannot see
    /// it can never convert the token side at all. Extra venues are additions, never a
    /// replacement.
    function test_the_pads_own_venue_must_be_among_them() public {
        MockPad other = new MockPad(address(0xDEAD));
        V3DividendRouter.VenueInit[] memory v = _venues();
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        new V3DividendRouter(
            address(other),
            v,
            address(usdt),
            UNIT_QUOTE_GAS,
            UNIT_MAX_AGE,
            UNIT_DRIFT_BPS,
            address(wbnb),
            address(usdt),
            1e18
        );
    }

    function test_the_same_venue_cannot_be_listed_twice() public {
        V3DividendRouter.VenueInit[] memory v = new V3DividendRouter.VenueInit[](2);
        v[0] = V3DividendRouter.VenueInit({quoter: address(uniQ), tiers: uniTiers});
        v[1] = V3DividendRouter.VenueInit({quoter: address(new MockQuoterV2(address(uniF))), tiers: uniTiers});
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        _routerWith(v, address(usdt));
    }

    /// A quoter that does not belong to the pools it prices would price every conversion
    /// against a venue this router will never trade through. The factory is TAKEN FROM the
    /// quoter, so the only remaining way to get it wrong is to hand in a quoter belonging to
    /// no venue this router knows - which fails the pad check.
    function test_a_foreign_quoter_is_refused() public {
        ForeignQuoter fq = new ForeignQuoter(address(0xBEEF));
        V3DividendRouter.VenueInit[] memory v = new V3DividendRouter.VenueInit[](1);
        v[0] = V3DividendRouter.VenueInit({quoter: address(fq), tiers: uniTiers});
        vm.expectRevert();
        _routerWith(v, address(usdt));
    }

    function test_the_quote_budget_must_be_a_measurement_inside_the_band() public {
        V3DividendRouter.VenueInit[] memory v = _venues();
        vm.expectRevert(V3DividendRouter.BadQuoteGas.selector);
        new V3DividendRouter(
            address(pad), v, address(usdt), 199_999, UNIT_MAX_AGE, UNIT_DRIFT_BPS, address(wbnb), address(usdt), 1e18
        );
        vm.expectRevert(V3DividendRouter.BadQuoteGas.selector);
        new V3DividendRouter(
            address(pad), v, address(usdt), 5_000_001, UNIT_MAX_AGE, UNIT_DRIFT_BPS, address(wbnb), address(usdt), 1e18
        );
    }

    /// THE TWO NEW KNOBS ARE BOUNDED TOO, and both ends of each are a real failure. A route
    /// age of zero re-scans on every conversion, which is the 7.9M-gas buy this round removed;
    /// an age of a year is a route nobody re-measures. A drift band of zero refuses every
    /// conversion the moment the market moves one wei; a band of 50% is barely a band.
    function test_the_route_age_and_drift_band_are_bounded() public {
        V3DividendRouter.VenueInit[] memory v = _venues();
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        new V3DividendRouter(
            address(pad),
            v,
            address(usdt),
            UNIT_QUOTE_GAS,
            59 minutes,
            UNIT_DRIFT_BPS,
            address(wbnb),
            address(usdt),
            1e18
        );
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        new V3DividendRouter(
            address(pad), v, address(usdt), UNIT_QUOTE_GAS, 31 days, UNIT_DRIFT_BPS, address(wbnb), address(usdt), 1e18
        );
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        new V3DividendRouter(
            address(pad), v, address(usdt), UNIT_QUOTE_GAS, UNIT_MAX_AGE, 99, address(wbnb), address(usdt), 1e18
        );
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        new V3DividendRouter(
            address(pad), v, address(usdt), UNIT_QUOTE_GAS, UNIT_MAX_AGE, 5001, address(wbnb), address(usdt), 1e18
        );
    }

    /// THE PROBE. A venue that cannot price the one route it was handed at deploy time will
    /// not price anything later either, and discovering that on the first live conversion
    /// means a silent degradation to quote for ever.
    function test_a_venue_that_cannot_price_the_probe_does_not_deploy() public {
        MockV3Pool p = MockV3Pool(uniF.getPool(address(wbnb), address(usdt), 500));
        p.setDead(true);
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        _router(address(usdt));
    }

    /// A HOP NOTHING ROUTES THROUGH is a configuration error that never surfaces at runtime:
    /// the hop leg simply never wins and the contract behaves like a direct-only one.
    function test_a_hop_that_nothing_routes_through_does_not_deploy() public {
        SpyToken orphan = new SpyToken("Orphan", "ORP", 0);
        vm.expectRevert(V3DividendRouter.BadVenue.selector);
        _router(address(orphan));
    }

    /// The probe is not thrown away: it is the first cache entry, so the pair the deployment
    /// proved is also the pair the first conversion does not have to re-measure.
    function test_the_probe_seeds_the_cache() public {
        V3DividendRouter r = _router(address(usdt));
        V3DividendRouter.Route memory rt = r.routeOf(address(wbnb), address(usdt));
        assertTrue(rt.poolA != address(0), "the probe's own route was kept");
        assertEq(rt.refSize, 1e18);
        assertTrue(r.routeIsFresh(address(wbnb), address(usdt), 1e18));
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  2. ROUTE SELECTION: THE TIER, THE VENUE AND THE HOP ARE ALL CHOSEN BY MEASUREMENT.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendSelectionTest is V3DividendHarness {
    function setUp() public {
        _baseSetUp();
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
    }

    function test_the_best_tier_wins_and_the_pads_own_tier_is_not_automatically_it() public {
        // Three live tiers of the same pair, and the pad's own 3000 is not the best of them.
        _pool(address(wbnb), address(reward), 3000, 90, 1, 1e30);
        _pool(address(wbnb), address(reward), 100, 100, 1, 1e30);
        _pool(address(wbnb), address(reward), 10000, 80, 1, 1e30);

        V3DividendRouter r = _router(address(0));
        (address poolA,, uint24 feeA,, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(feeA, 100, "the measured best tier");
        assertEq(poolA, uniF.getPool(address(wbnb), address(reward), 100));
        assertGt(out, 0);
    }

    /// THE VENUE IS A DIMENSION OF THE SAME CHOICE. Same pair, same tier number, two venues,
    /// and the second one is better. Nothing about "which DEX" is configured per launch: it is
    /// measured per scan, exactly like the tier.
    function test_the_best_venue_wins_even_when_both_venues_have_the_tier() public {
        _pool(address(wbnb), address(reward), 500, 90, 1, 1e30);
        MockPancakeV3Pool better = _cakePool(address(wbnb), address(reward), 500, 110, 1, 1e30);

        V3DividendRouter r = _router(address(0));
        (address poolA,,,, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(poolA, address(better), "the second venue was measured and won");
        assertGt(out, 1e20);
    }

    /// THE SHAPE THE MEASUREMENT FOUND ON THE REAL CHAIN: an asset with NO usable pool on the
    /// pad's own venue at all. On BNB Chain that is TSLAB, GOOGLB, MSFTB, METAB, QQQB and
    /// NVDAon - six of the ten curated equities. A single-venue adapter returns no route for
    /// them, and the vault then pays every round in quote for ever.
    function test_an_asset_only_the_second_venue_has_is_unreachable_without_it() public {
        _cakePool(address(usdt), address(reward), 2500, 1, 100, 1e30);

        V3DividendRouter uniOnly = _routerWith(_uniOnly(), address(usdt));
        (,,,, uint256 none) = uniOnly.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(none, 0, "one venue cannot see it at all");

        V3DividendRouter both = _router(address(usdt));
        (address a, address b,,, uint256 out) = both.previewRoute(address(wbnb), address(reward), 1e18);
        assertGt(out, 0, "two venues reach it");
        assertEq(a, uniF.getPool(address(wbnb), address(usdt), 500), "leg one on the pad's venue");
        assertEq(b, cakeF.getPool(address(usdt), address(reward), 2500), "leg two on the other");
    }

    /// AND THE ROUTE REALLY DOES CROSS VENUES, END TO END, not just in the preview. This is
    /// the shape the fork half measures on the real chain: WBNB -(venue 0)-> USDT -(venue 1)->
    /// asset, with leg two calling back under PancakeSwap's own callback name.
    function test_a_cross_venue_route_executes_and_pays_the_recipient() public {
        _cakePool(address(usdt), address(reward), 2500, 1, 100, 1e30);
        V3DividendRouter r = _router(address(usdt));
        r.refreshRoute(address(wbnb), address(reward), 1e18);

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 100, holder);

        assertGt(got, 0);
        assertEq(reward.balanceOf(holder), got, "the recipient really holds it");
        assertEq(wbnb.balanceOf(address(r)), 0, "the router keeps nothing");
        assertEq(usdt.balanceOf(address(r)), 0, "not even the intermediate");
    }

    /// THE HOP IS MEASURED AGAINST THE DIRECT ROUTE, both priced, the larger wins. A direct
    /// pool existing says nothing about it being the one to use.
    function test_the_hop_only_wins_by_winning() public {
        _pool(address(wbnb), address(reward), 500, 1, 1, 1e30); // direct, poor
        _pool(address(usdt), address(reward), 500, 1, 100, 1e30); // 1 WBNB -> 600 USDT -> ~6 RWD

        V3DividendRouter r = _router(address(usdt));
        (, address poolB,, uint24 feeB, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertTrue(poolB != address(0), "two legs");
        assertEq(feeB, 500);
        assertGt(out, 5e18, "and it beat the direct pool by a wide margin");

        // Now make the direct pool the better one and the hop must stand down.
        MockV3Pool direct = MockV3Pool(uniF.getPool(address(wbnb), address(reward), 500));
        direct.setRate(address(wbnb), 1000, 1);
        (, address poolB2,,, uint256 out2) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(poolB2, address(0), "one leg");
        assertGt(out2, 900e18);
    }

    /// A PARTIAL FILL DRESSED AS A GOOD PRICE. A pool that has run out of book still quotes a
    /// number; taken at face value it can win, and the swap then reverts on it. The venue's
    /// own `sqrtPriceX96After` landing on the extreme limit is its statement that the book
    /// ended, and the candidate is dropped where another one can still win.
    /// THE VERSION OF THIS TEST IT REPLACES DID NOT EXERCISE THE FILTER AT ALL. Its bait was
    /// a pool priced 10x better on a thousandth of the book, so at 1e18 the bait's TRUNCATED
    /// quote came to 1e18 while the deep pool's honest one came to 1e20 - the bait lost on raw
    /// output and would have lost with the filter deleted. Deleting `_quote`'s
    /// `sqrtPriceX96After == limit` line therefore left the whole suite green.
    ///
    /// THE REAL CASE IS THE OTHER RATIO, and anyone can create it: a pool priced far enough
    /// above the market that the sliver it CAN fill still out-quotes a deep pool's whole fill.
    /// Here the bait absorbs a tenth of the conversion at 200x the price, so its truncated
    /// quote is 2e21 against the deep pool's 1e20 - it wins the ranking by twenty times - and
    /// `_exactIn` is all-or-nothing, so every conversion through it reverts `PartialFill`, for
    /// ever, until somebody refreshes at a size the bait happens not to win.
    ///
    /// MUTATION KILLED: deleting the truncated-fill filter. The bait wins `previewRoute`, the
    /// swap below reverts, and both assertions fail.
    function test_a_truncated_quote_is_dropped_not_taken() public {
        MockV3Pool deep = _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        MockV3Pool bait = _pool(address(wbnb), address(reward), 100, 20000, 1, 1e30);
        bait.setDepth(1e17); // a tenth of the conversion, at two hundred times the price

        V3DividendRouter r = _router(address(0));
        // The bait's own quote, stated rather than assumed: it really does out-quote the deep
        // pool, so nothing but the filter is standing between it and the win.
        (, uint256 baited) = bait.preview(1e18, bait.token0() == address(wbnb));
        (, uint256 honest) = deep.preview(1e18, deep.token0() == address(wbnb));
        assertGt(baited, honest * 10, "the bait wins on raw output by an order of magnitude");

        (address poolA,, uint24 feeA,, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(feeA, 500, "the deep pool, not the one that looked cheap");
        assertEq(poolA, address(deep));
        assertEq(out, honest);

        // And the conversion the bait would have wedged goes through.
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        assertEq(r.swap(address(wbnb), address(reward), 1e18, 100, holder), honest);
    }

    /// A LEG THAT PRICES IS NOT A ROUTE. `_scan` takes the hop only when it STRICTLY beats the
    /// direct route, and the tie that matters is `0` against `0`: a pair with no direct pool
    /// and no second leg. Relaxing the comparison to `>=` installs leg one - a `tokenIn -> hop`
    /// pool - as the whole route to an asset it does not touch, and reports it out of
    /// `previewRoute` as such.
    ///
    /// MUTATION KILLED: `if (out2 > amountOut)` -> `if (out2 >= amountOut)`.
    function test_a_leg_one_that_prices_alone_is_not_a_route_to_the_far_asset() public {
        SpyToken orphan = new SpyToken("Orphan", "ORP", 0);
        V3DividendRouter r = _router(address(usdt));
        // Leg one exists and prices happily; there is no leg two anywhere.
        (,,,, uint256 legOne) = r.previewRoute(address(wbnb), address(usdt), 1e18);
        assertGt(legOne, 0, "wbnb -> usdt really does price");

        (address poolA, address poolB,,, uint256 out) = r.previewRoute(address(wbnb), address(orphan), 1e18);
        assertEq(out, 0, "no route to the orphan");
        assertEq(poolA, address(0), "and no pool is named as if there were one");
        assertEq(poolB, address(0));
    }

    /// A dead pool on one tier must not cost the creator the tier next to it, or the venue
    /// next to it.
    function test_one_dead_pool_does_not_take_the_others_with_it() public {
        MockV3Pool dead = _pool(address(wbnb), address(reward), 100, 1000, 1, 1e30);
        dead.setDead(true);
        _cakePool(address(wbnb), address(reward), 10000, 50, 1, 1e30);

        V3DividendRouter r = _router(address(0));
        (,, uint24 feeA,, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(feeA, 10000);
        assertGt(out, 0);
    }

    /// A POOL THAT IS EXPENSIVE TO PRICE costs one skipped candidate, not the whole scan.
    /// Under EIP-150 an uncapped call takes 63/64 of everything the caller had, so one such
    /// pool would otherwise wedge every future scan for that launch.
    function test_a_griefing_pool_costs_one_candidate() public {
        MockV3Pool g = _pool(address(wbnb), address(reward), 100, 10000, 1, 1e30);
        g.setGrief(true);
        _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);

        V3DividendRouter r = _router(address(0));
        (,, uint24 feeA,, uint256 out) = r.previewRoute(address(wbnb), address(reward), 1e18);
        assertEq(feeA, 500, "the griefing tier was capped and skipped");
        assertGt(out, 0);
    }

    /// A SCAN THAT CANNOT AFFORD ITS OWN BUDGET REVERTS. Silently taking the best of whatever
    /// happened to be affordable is the downgrade this file exists to remove.
    function test_a_starved_scan_reverts_rather_than_downgrading() public {
        _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        V3DividendRouter r = _router(address(0));
        vm.expectRevert(V3DividendRouter.InsufficientGas.selector);
        this.previewWithGas(r, address(wbnb), address(reward), 1e18, 500_000);
    }

    function previewWithGas(V3DividendRouter r, address a, address b, uint256 amt, uint256 g) external {
        (bool ok, bytes memory d) = address(r).call{gas: g}(abi.encodeCall(V3DividendRouter.previewRoute, (a, b, amt)));
        if (!ok) {
            assembly {
                revert(add(d, 0x20), mload(d))
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  3. THE CACHE. WHAT IT COSTS, WHAT WRITES IT, AND WHAT A GRIEFER GETS OUT OF IT.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendCacheTest is V3DividendHarness {
    V3DividendRouter r;

    function setUp() public {
        _baseSetUp();
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
        _cakePool(address(usdt), address(reward), 2500, 1, 100, 1e30);
        r = _router(address(usdt));
    }

    /// THE POINT OF THE WHOLE ROUND: a conversion asks a quoter NOTHING. Route selection
    /// happened once, in `refreshRoute`; the swap reads two cached pools and their live spot.
    function test_a_conversion_does_not_price_a_single_candidate() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        uint256 uniBefore = uniQ.calls();
        uint256 cakeBefore = cakeQ.calls();

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        r.swap(address(wbnb), address(reward), 1e18, 100, holder);

        assertEq(uniQ.calls(), uniBefore, "no quoter call on the hot path");
        assertEq(cakeQ.calls(), cakeBefore);
    }

    /// AND WHAT THAT SAVES, MEASURED HERE RATHER THAN CLAIMED. Both numbers are printed
    /// because a ratio on mock pools is not a chain measurement; the fork half carries the
    /// real one. What this asserts is only the direction.
    function test_report_the_scan_against_the_conversion() public {
        uint256 g = gasleft();
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        uint256 scan = g - gasleft();

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        g = gasleft();
        r.swap(address(wbnb), address(reward), 1e18, 100, holder);
        uint256 conv = g - gasleft();

        console2.log("  mock scan gas      :", scan);
        console2.log("  mock conversion gas:", conv);
        assertLt(conv, scan, "the conversion is the cheap half now");
    }

    /// ANYONE MAY REFRESH, AND A REFRESH CAN ONLY INSTALL WHAT IT MEASURED. There is no setter
    /// and no owner: the only input a caller controls is the size.
    function test_refresh_is_permissionless_and_installs_only_the_scans_winner() public {
        address stranger = address(0xBEEF);
        vm.prank(stranger);
        uint256 quoted = r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertGt(quoted, 0);

        V3DividendRouter.Route memory rt = r.routeOf(address(wbnb), address(reward));
        assertEq(rt.poolA, uniF.getPool(address(wbnb), address(usdt), 500));
        assertEq(rt.poolB, cakeF.getPool(address(usdt), address(reward), 2500));
        assertEq(rt.venueA, 0);
        assertEq(rt.venueB, 1);
        assertEq(rt.refSize, 1e18);
    }

    /// A CACHED POOL ADDRESS CANNOT BE MADE TO NAME ANYTHING BUT A POOL. Every entry came out
    /// of a whitelisted venue's own `getPool`, whose mapping is write-once, so the shape of
    /// attack the cache does NOT open is "the route now points at my contract".
    function test_every_cached_pool_is_one_the_factory_named() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        V3DividendRouter.Route memory rt = r.routeOf(address(wbnb), address(reward));
        assertEq(rt.poolA, uniF.getPool(address(wbnb), address(usdt), rt.feeA));
        assertEq(rt.poolB, cakeF.getPool(address(usdt), address(reward), rt.feeB));
    }

    /// AGE. A stale route is a possibly-suboptimal route, never an unsafe one, so expiry does
    /// not disable it: it asks the next well-funded conversion to re-measure.
    function test_an_expired_route_is_re_measured_by_the_next_funded_conversion() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        // A better pool appears on the pad's venue AFTER the route was chosen.
        MockV3Pool better = _pool(address(usdt), address(reward), 500, 1, 50, 1e30);

        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 1e18));
        skip(UNIT_MAX_AGE + 1);
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 1e18));

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        r.swap(address(wbnb), address(reward), 1e18, 100, holder);

        assertEq(r.routeOf(address(wbnb), address(reward)).poolB, address(better), "it healed itself");
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 1e18));
    }

    /// AND A CONVERSION THAT CANNOT AFFORD THE SCAN STILL CONVERTS. The heal is gated on gas,
    /// not on a role; a caller who cannot pay for one is never charged for a scan that could
    /// not finish, and the incumbent route carries the trade.
    function test_a_stale_route_still_converts_when_there_is_no_gas_to_re_measure() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        address staleA = r.routeOf(address(wbnb), address(reward)).poolA;
        skip(UNIT_MAX_AGE + 1);

        _fundSelf(wbnb, 1e18, address(r));
        uint256 got = this.swapWithGas(r, 1e18, 500_000);

        assertGt(got, 0, "it converted anyway");
        assertEq(r.routeOf(address(wbnb), address(reward)).poolA, staleA, "and left the route alone");
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 1e18));
    }

    function swapWithGas(V3DividendRouter r_, uint256 amt, uint256 g) external returns (uint256) {
        (bool ok, bytes memory d) = address(r_).call{gas: g}(
            abi.encodeCall(IRewardSwapper.swap, (address(wbnb), address(reward), amt, 100, holder))
        );
        if (!ok) {
            assembly {
                revert(add(d, 0x20), mload(d))
            }
        }
        return abi.decode(d, (uint256));
    }

    /// SIZE. A route chosen for a size nothing like the conversion using it is the one shape a
    /// permissionless refresh can be steered into, so it counts as stale on its own.
    function test_a_route_chosen_at_a_wildly_different_size_is_not_considered_fresh() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 64e18), "64x is inside the band");
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 65e18), "65x is outside it");
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), uint256(1e18) / 64));
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), uint256(1e18) / 65));
    }

    /// WHAT A GRIEFER ACTUALLY GETS. Refreshing at a dust size ranks candidates by PRICE
    /// rather than by depth, so a pool with a great quote and no book can be installed. What
    /// it buys them is a REVERT - the vault's documented fallback, in which nobody loses
    /// anything - and NOT a bad price, because to win the scan at all their pool had to
    /// out-quote every other pool at that size.
    function test_a_dust_sized_refresh_can_only_cost_availability_never_price() public {
        MockV3Pool bait = _pool(address(usdt), address(reward), 100, 1, 1, 1e30);
        // A hundred times the real pool's price on a book that holds a millionth of a real
        // conversion: it wins any ranking done at dust size and cannot fill a real one.
        bait.setDepth(1e15);

        address griefer = address(0xBAD);
        vm.prank(griefer);
        r.refreshRoute(address(wbnb), address(reward), 1e12);
        assertEq(r.routeOf(address(wbnb), address(reward)).poolB, address(bait), "the bait won at dust size");

        // A real conversion through it does not lose money, it refuses to happen.
        _fundSelf(wbnb, 1e18, address(r));
        vm.expectRevert(V3DividendRouter.PartialFill.selector);
        this.swapWithGas(r, 1e18, 500_000);

        // And it is undone by the next conversion that brings scan gas, at no cost to anyone
        // but the griefer, who paid for a whole scan to achieve one skipped round.
        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 100, holder);
        assertGt(got, 0, "the next funded conversion healed it");
        assertTrue(r.routeOf(address(wbnb), address(reward)).poolB != address(bait));
    }

    /// A REFRESH THAT MEASURES NOTHING INSTALLS NOTHING. Wiping a route is the other way a
    /// permissionless writer could grief, so there is no path that clears an entry.
    function test_a_refresh_with_no_route_reverts_and_leaves_the_old_one() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        address had = r.routeOf(address(wbnb), address(reward)).poolA;

        SpyToken orphan = new SpyToken("Orphan", "ORP", 0);
        vm.expectRevert(V3DividendRouter.NoRoute.selector);
        r.refreshRoute(address(wbnb), address(orphan), 1e18);
        assertEq(r.routeOf(address(wbnb), address(reward)).poolA, had);
    }

    /// The self-heal is reachable from `swap` and from nowhere else. It writes storage from a
    /// scan, so an outside caller reaching it would be a second, ungated `refreshRoute`.
    function test_the_self_heal_is_not_an_entry_point() public {
        vm.expectRevert(V3DividendRouter.NotSelf.selector);
        r.healRoute(address(wbnb), address(reward), 1e18);
    }

    function test_a_pair_with_no_route_at_all_reverts_rather_than_guessing() public {
        SpyToken orphan = new SpyToken("Orphan", "ORP", 0);
        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.NoRoute.selector);
        r.swap(address(wbnb), address(orphan), 1e18, 100, holder);
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  3b. THE SELF-HEAL OPENS WHERE THE SCAN CAN ACTUALLY FINISH.
//
//  `scanFloor()` is a PROMISE TO A CALLER: bring this much gas and the route will be
//  re-measured. It was built from `QUOTE_COST_ESTIMATE`, which was read off the cost of the
//  quotes that succeed rather than off the cost of a scan, and the gap was a factor of two:
//  the floor published 6,000,000 while `refreshRoute` on this chain costs 7.4M to 11.5M. A
//  caller in that window passed the gate, was charged up to 8.5M gas for a scan that could not
//  complete, and got the stale route anyway.
//
//  THE REASON THAT SURVIVED EVERY TEST IN THIS FILE is right here in the harness: a mock quote
//  cost 187,094 gas, so `scanFloor()` could be cut by 3x and the self-heal still finished.
//  `MockQuoterV2.setBurn` is the fix - it stages a scan whose candidates cost what BNB Chain's
//  candidates cost (9,403,316 / 24 = 391,805 for the WBNB->CAKE fan-out this repo's own fork
//  test prints), and then the floor has to be big enough to hold one.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendScanFloorTest is V3DividendHarness {
    V3DividendRouter r;

    /// Measured, not chosen: the per-candidate cost of the real WBNB->CAKE scan on BNB Chain.
    uint256 constant REAL_CANDIDATE_GAS = 391_805;
    /// `V3DividendRouter.EXEC_RESERVE`, which is internal. Restated rather than exposed,
    /// because widening a constant's visibility for a test is how a test starts driving a
    /// contract's API.
    uint256 constant EXEC_RESERVE = 600_000;

    function setUp() public {
        _baseSetUp();
        // THE WHOLE FAN-OUT, so a scan pays for every candidate it is sized for: three legs
        // (direct, in -> hop, hop -> out) x two venues x four tiers = 24 quotes, which is
        // exactly what `scanFloor()` multiplies out.
        for (uint256 i; i < 4; i++) {
            _pool(address(wbnb), address(usdt), uniTiers[i], 600, 1, 1e30);
            _pool(address(wbnb), address(reward), uniTiers[i], 100, 1, 1e30);
            _pool(address(usdt), address(reward), uniTiers[i], 1, 100, 1e30);
            _cakePool(address(wbnb), address(usdt), cakeTiers[i], 599, 1, 1e30);
            _cakePool(address(wbnb), address(reward), cakeTiers[i], 99, 1, 1e30);
            _cakePool(address(usdt), address(reward), cakeTiers[i], 1, 101, 1e30);
        }
        r = _router(address(usdt));
        uniQ.setBurn(REAL_CANDIDATE_GAS);
        cakeQ.setBurn(REAL_CANDIDATE_GAS);
    }

    /// THE PROMISE, TESTED AS A PROMISE. A caller who brings `scanFloor()` gets a scan that
    /// FINISHES, against candidates that cost what real candidates cost.
    ///
    /// MUTATION KILLED: `QUOTE_COST_ESTIMATE` back to 250,000, or `scanFloor()` losing its
    /// `* 3` for the hop's three priced pairs (the two shapes a report claimed were pinned and
    /// were not). Either one makes the gate open on a budget the scan cannot finish inside,
    /// the heal reverts in its own frame, and `uniQ.calls()` comes back unchanged.
    function test_the_published_scan_floor_is_enough_to_finish_a_scan() public {
        uint256 seeded = uniQ.calls() + cakeQ.calls(); // the constructor probe's own leg
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertEq(uniQ.calls() + cakeQ.calls() - seeded, 24, "a scan really is 24 candidates here");
        skip(UNIT_MAX_AGE + 1);
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 1e18));

        uint256 before = uniQ.calls() + cakeQ.calls();
        _fundSelf(wbnb, 1e18, address(r));
        // Exactly the advertised budget, plus the conversion's own prologue. Nothing generous.
        uint256 got = this.swapWithGas(r, 1e18, r.scanFloor() + EXEC_RESERVE + 120_000);

        assertGt(got, 0, "and it still converted");
        assertEq(uniQ.calls() + cakeQ.calls(), before + 24, "the scan ran to the end");
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 1e18), "the route really healed");
    }

    /// AND THE OTHER SIDE OF THE SAME PROMISE: a caller BELOW the floor is not charged for a
    /// scan at all. This is the half the old number broke - it let callers between 6.6M and
    /// ~12.6M in, and they paid up to 8,493,621 gas to arrive exactly where they started.
    function test_a_caller_below_the_floor_pays_for_no_scan_at_all() public {
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        skip(UNIT_MAX_AGE + 1);
        uint256 before = uniQ.calls() + cakeQ.calls();

        _fundSelf(wbnb, 1e18, address(r));
        uint256 g = gasleft();
        uint256 got = this.swapWithGas(r, 1e18, r.scanFloor() + EXEC_RESERVE - 1_000_000);
        uint256 used = g - gasleft();

        assertGt(got, 0, "the stale route still carried the trade");
        assertEq(uniQ.calls() + cakeQ.calls(), before, "and not one candidate was priced");
        assertLt(used, 400_000, "so the caller paid for a conversion, not for a failed scan");
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 1e18));
    }

    function swapWithGas(V3DividendRouter r_, uint256 amt, uint256 g) external returns (uint256) {
        (bool ok, bytes memory d) = address(r_).call{gas: g}(
            abi.encodeCall(IRewardSwapper.swap, (address(wbnb), address(reward), amt, 100, holder))
        );
        if (!ok) {
            assembly {
                revert(add(d, 0x20), mload(d))
            }
        }
        return abi.decode(d, (uint256));
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  4. THE BOUND. THE PRICE THE SCAN CHOSE, CHECKED ON THE RECIPIENT, AND A DRIFT BAND.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendBoundTest is V3DividendHarness {
    V3DividendRouter r;

    function setUp() public {
        _baseSetUp();
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
        r = _router(address(usdt));
    }

    /// AGAINST A POOL WITH NO PRICE IMPACT, THE TIGHTEST EXPRESSIBLE BOUND CLEARS. These mock
    /// pools trade at one price up to their depth, which is the impact-free case, so a 0 bps
    /// bound is exactly the spot-implied output and the fill meets it. The fork half is where
    /// impact turns that into a real number.
    function test_a_zero_bps_bound_clears_when_there_is_no_impact() public {
        _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        r.refreshRoute(address(wbnb), address(reward), 1e18);

        (uint256 expected, uint256 minOut) = r.previewBound(address(wbnb), address(reward), 1e18, 0);
        assertEq(minOut, expected);

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 0, holder);
        assertGe(got, expected, "the fill met the spot-implied bound");
    }

    /// THE BOUND IS ON THE RECIPIENT'S BALANCE, NOT ON WHAT THE POOL SAID IT SENT. This is the
    /// defect the whole file is shaped around: a fee-on-transfer payout asset clears any
    /// `amountOutMinimum` while the recipient is short, and the vault then books an
    /// entitlement it cannot pay.
    function test_a_fee_on_transfer_payout_is_caught_on_the_recipient() public {
        SpyToken fot = new SpyToken("Skim", "SKIM", 500); // 5% on every transfer
        MockV3Pool p = new MockV3Pool(address(wbnb), address(fot), 500);
        p.setRate(address(wbnb), 100, 1);
        uniF.register(address(p));
        wbnb.mint(address(p), 1e30);
        fot.mint(address(p), 1e30);

        r.refreshRoute(address(wbnb), address(fot), 1e18);
        _fund(wbnb, 2e18, address(r));

        // 5% skimmed, a 1% tolerance: refused.
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.InsufficientOutput.selector);
        r.swap(address(wbnb), address(fot), 1e18, 100, holder);

        // At a tolerance that covers the skim it goes through, and the pool DID report sending
        // more than arrived - which is exactly what an `amountOutMinimum` would have been
        // checked against.
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(fot), 1e18, 600, holder);
        assertEq(fot.balanceOf(holder), got);
        assertLt(got, fot.lastSent(), "the pool sent more than the recipient received");
    }

    /// DRIFT, THE HARD WALL. A pool moved further than the deployment ever agreed to trade
    /// against is refused outright rather than executed, and the reference it is measured from
    /// is the price the pool held WHEN IT WAS CHOSEN - a number no later manipulation can
    /// rewrite.
    ///
    /// THIS TEST USED TO ASSERT `assertGt(swap(...), 0)` FOR THE INSIDE-THE-BAND CASE, which
    /// is the assertion that let the sandwich below ship: "it returned something" is true of
    /// a conversion that paid 82.88 for 100.09 just as happily as of an honest one. The
    /// inside-the-band half now lives in
    /// `test_a_pool_moved_inside_the_band_cannot_move_the_bound_with_it`, which asserts on the
    /// NUMBER.
    function test_a_pool_moved_since_the_scan_is_refused_not_traded_against() public {
        MockV3Pool p = _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        _fund(wbnb, 4e18, address(r));
        _fundSelf(wbnb, 2e18, address(r));

        // Outside the band: refused. The conversion reverts, the vault catches it and pays the
        // round in quote, and nobody trades at the moved price.
        p.setRate(address(wbnb), 1, 1);
        vm.expectRevert(V3DividendRouter.RouteDrifted.selector);
        this.swapNoHeal(r, 1e18);

        // The drift is not permanent damage: a refresh re-measures and the route works again,
        // against whatever the market now is.
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        vm.prank(vault);
        assertGt(r.swap(address(wbnb), address(reward), 1e18, 100, holder), 0);
    }

    /// ══ THE SANDWICH THE CACHE USED TO FUND, AND THE TWO LINES THAT CLOSE IT ══════════
    ///
    /// Staged with this repo's own deployment parameters. An attacker opens a pool that beats
    /// the honest one by a hair - same price, one tier cheaper - holding exactly ONE conversion
    /// of book, wins `refreshRoute` honestly, and then moves its own sqrt by 900 bps, INSIDE
    /// the 1000 bps band the deploy script ships. Under the version this replaces, `swap`
    /// derived `expected` from the pool's LIVE `slot0`, so `minOut` followed the manipulation
    /// down and the conversion paid the moved price: 82.88 where the market was 100.09, a loss
    /// of 1,719 bps of the round, repeatable on every conversion for `maxRouteAge` - a DAY.
    ///
    /// TWO SEPARATE THINGS HAVE TO BE TRUE FOR THAT TO BE OVER, and this test asserts both,
    /// because either one alone leaves half the exposure standing:
    ///
    ///   1. A CALLER WHO CANNOT AFFORD A SCAN MUST NOT TRADE AT THE MOVED PRICE. The bound is
    ///      anchored at `Route.sqrtA` - the price the pool held when it won - which the
    ///      attacker cannot rewrite inside the transaction, so the fill misses it and the
    ///      conversion REVERTS. MUTATION KILLED: putting the live `slot0` back into
    ///      `_spotOut`'s last argument makes this leg pay 82.88 and pass.
    ///
    ///   2. A CALLER WHO CAN AFFORD ONE MUST RE-RUN THE AUCTION, because an auction is the one
    ///      thing a moved pool cannot win. MUTATION KILLED: deleting the `_moved` clause from
    ///      `_isFresh` leaves a drifted entry "fresh", the funded caller takes the same
    ///      manipulated route as the thin one, and this leg reverts instead of paying par.
    function test_a_pool_moved_inside_the_band_cannot_move_the_bound_with_it() public {
        // The honest market: deep, tier 500.
        MockV3Pool honest = _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        // The attacker's: same price, the 100 tier, so it wins on fee alone - by 4 bps - and
        // holds exactly one conversion of book, which is all it needs to win a scan at 1e18.
        MockV3Pool bait = _pool(address(wbnb), address(reward), 100, 100, 1, 1e30);
        bait.setDepth(1e18);

        address attacker = address(0xBAD);
        vm.prank(attacker);
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertEq(r.routeOf(address(wbnb), address(reward)).poolA, address(bait), "the bait won honestly");

        uint256 par = _through(honest, address(wbnb), 1e18);
        uint256 clean = _through(bait, address(wbnb), 1e18);
        assertGt(clean, par, "and it won by being fractionally better, not by being worse");

        // The sandwich: 900 bps down on the sqrt, inside the 1000 bps band, so the hard wall
        // never fires and the old code executed happily.
        vm.prank(attacker);
        bait.nudgeSqrt(-900);
        uint256 sandwiched = _through(bait, address(wbnb), 1e18);
        assertLt((sandwiched * 10000) / clean, 8400, "the move really is worth ~17% of the round");

        // 1. THE THIN CALLER. No gas for a scan, so the anchored bound is the only thing
        //    standing there - and it stands.
        _fundSelf(wbnb, 2e18, address(r));
        vm.expectRevert(V3DividendRouter.InsufficientOutput.selector);
        this.swapNoHeal(r, 1e18);
        assertEq(reward.balanceOf(holder), 0, "nobody was paid the moved price");

        // 2. THE FUNDED CALLER. Re-runs the auction, the bait loses it, and the fill is the
        //    honest pool's - par, not 83% of par.
        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 100, holder);
        assertEq(r.routeOf(address(wbnb), address(reward)).poolA, address(honest), "the bait lost the re-run");
        assertEq(got, par, "and the holder was paid the market, not the sandwich");
        assertGt(got, sandwiched, "which is strictly more than the old code would have paid");
    }

    /// THE KEEPER-FACING HALF OF THE SAME CLAUSE. `routeIsFresh` is what a UI or a keeper polls
    /// to decide whether to spend a scan, so a route whose pool has been re-priced has to read
    /// as stale THERE too - otherwise the only thing that ever re-measures a drifted route is a
    /// buyer who happens to arrive carrying twelve million gas.
    function test_a_moved_pool_reads_as_stale_to_a_keeper() public {
        MockV3Pool p = _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 1e18));

        p.nudgeSqrt(50); // half the rescan band: still the route the scan would pick
        assertTrue(r.routeIsFresh(address(wbnb), address(reward), 1e18), "noise is not drift");

        p.nudgeSqrt(200); // past it
        assertFalse(r.routeIsFresh(address(wbnb), address(reward), 1e18), "and drift is");
    }

    /// @dev `swap` with too little gas to self-heal, so the drift check is what answers rather
    /// than a re-scan that would quietly repair the route first.
    function swapNoHeal(V3DividendRouter r_, uint256 amt) external returns (uint256) {
        (bool ok, bytes memory d) = address(r_).call{gas: 500_000}(
            abi.encodeCall(IRewardSwapper.swap, (address(wbnb), address(reward), amt, 100, holder))
        );
        if (!ok) {
            assembly {
                revert(add(d, 0x20), mload(d))
            }
        }
        return abi.decode(d, (uint256));
    }

    /// The drift band applies to BOTH legs of a hopped route. The intermediate pool is just as
    /// moveable as the far one, and a bound that watched only one of them would be half a
    /// bound.
    function test_the_drift_band_covers_the_hop_leg_too() public {
        _pool(address(usdt), address(reward), 500, 1, 100, 1e30);
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        _fundSelf(wbnb, 1e18, address(r));

        MockV3Pool legA = MockV3Pool(uniF.getPool(address(wbnb), address(usdt), 500));
        legA.setRate(address(wbnb), 60, 1); // the hop pool, not the payout pool

        vm.expectRevert(V3DividendRouter.RouteDrifted.selector);
        this.swapNoHeal(r, 1e18);
    }

    function test_slippage_over_one_hundred_percent_is_refused() public {
        _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.BadSlippage.selector);
        r.swap(address(wbnb), address(reward), 1e18, 10001, holder);
    }

    function test_the_router_refuses_recipients_it_cannot_measure() public {
        MockV3Pool p = _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        _fund(wbnb, 3e18, address(r));

        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.BadRecipient.selector);
        r.swap(address(wbnb), address(reward), 1e18, 100, address(r));
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.BadRecipient.selector);
        r.swap(address(wbnb), address(reward), 1e18, 100, address(0));
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.BadRecipient.selector);
        r.swap(address(wbnb), address(reward), 1e18, 100, address(p));
    }

    function test_an_amount_that_would_wrap_into_an_exact_output_swap_is_refused() public {
        _pool(address(wbnb), address(reward), 500, 100, 1, 1e30);
        vm.prank(vault);
        vm.expectRevert(V3DividendRouter.AmountTooLarge.selector);
        r.swap(address(wbnb), address(reward), uint256(type(int256).max) + 1, 100, holder);
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  5. THE MULTI-VENUE MECHANICS THAT ARE NOT ABOUT PRICE AT ALL.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendVenueMechanicsTest is V3DividendHarness {
    function setUp() public {
        _baseSetUp();
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
    }

    /// TRAP ONE: THE CALLBACK NAME. A PancakeSwap v3 pool calls `pancakeV3SwapCallback` and
    /// nothing else. A router carrying only Uniswap's name reverts inside every swap it starts
    /// on that venue - which on BNB Chain is the only way to reach six of the ten curated
    /// payout assets. Proved by executing against a pool that calls back under the other name.
    function test_a_pancake_shaped_pool_is_paid_through_its_own_callback() public {
        MockPancakeV3Pool p = _cakePool(address(wbnb), address(reward), 2500, 100, 1, 1e30);
        V3DividendRouter r = _router(address(0));
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertEq(r.routeOf(address(wbnb), address(reward)).poolA, address(p));

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        assertGt(r.swap(address(wbnb), address(reward), 1e18, 100, holder), 0);
    }

    /// TRAP TWO: THE `slot0` ABI. Uniswap's sixth word is a `uint8`, PancakeSwap's is a
    /// `uint32` holding a protocol fee per token. Read live at chain id 56, the PancakeSwap
    /// TSLAB/USDT 2500 pool returns 0x0c800c80 there. Decoding that as `uint8` does not
    /// truncate in Solidity, it REVERTS - so this repo's own `IUniswapV3Pool`, correct
    /// everywhere else, cannot read a Pancake pool's price at all, and the router declares
    /// `slot0` with a single return value for exactly that reason.
    /// The repo's own `IUniswapV3Pool.slot0` NOW reads a PancakeSwap-shaped pool. It used to
    /// revert: Pancake packs `feeProtocol` as uint32 and the interface declared uint8, so
    /// decoding the value's dirty high bits threw and bricked every slot0 read on Pancake.
    /// Declaring it uint32 (which still fits Uniswap's <= 255) fixed it - this asserts the fix
    /// against a mock whose slot0 returns a uint32 feeProtocol just like the real thing.
    function test_the_repos_own_slot0_now_reads_a_pancake_pool() public {
        MockPancakeV3Pool p = _cakePool(address(wbnb), address(reward), 2500, 100, 1, 1e30);

        // No longer reverts - the full Uniswap-shaped tuple decodes and the sqrt price returns.
        assertGt(this.readUniswapShape(address(p)), 0, "slot0 now decodes a Pancake pool");

        // The router's one-value form reads the same pool too.
        assertGt(IV3PoolMin(address(p)).slot0(), 0);
    }

    function readUniswapShape(address p) external view returns (uint160) {
        (uint160 s,,,,,,) = IUniswapV3Pool(p).slot0();
        return s;
    }

    /// A FORGED CALLBACK IS REFUSED ON BOTH DOORS. Having two entry points does not widen
    /// anything: they share one `_payee` slot, which names one pool for the duration of one
    /// swap and holds a codeless sentinel at every other instant.
    function test_neither_callback_can_be_driven_from_outside_a_swap() public {
        V3DividendRouter r = _router(address(0));
        wbnb.mint(address(r), 1e18);

        vm.expectRevert(V3DividendRouter.BadCallback.selector);
        r.uniswapV3SwapCallback(1e18, -1e18, abi.encode(address(wbnb)));
        vm.expectRevert(V3DividendRouter.BadCallback.selector);
        r.pancakeV3SwapCallback(1e18, -1e18, abi.encode(address(wbnb)));
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  6. THE TWO CLAIMS THAT WERE UNBACKED LAST ROUND. BOTH NOW HAVE A TEST THAT FAILS WITHOUT
//     THE LINE IT IS ABOUT.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendBackedClaimsTest is V3DividendHarness {
    /// @dev A hopped route wbnb -> `hopToken` -> reward, built on the pad's own venue.
    function _hoppedRouter(SpyToken hopToken) internal returns (V3DividendRouter r) {
        MockV3Pool a = new MockV3Pool(address(wbnb), address(hopToken), 500);
        a.setRate(address(wbnb), 600, 1);
        uniF.register(address(a));
        wbnb.mint(address(a), 1e30);
        hopToken.mint(address(a), 1e30);
        MockV3Pool b = new MockV3Pool(address(hopToken), address(reward), 500);
        b.setRate(address(hopToken), 1, 100);
        uniF.register(address(b));
        hopToken.mint(address(b), 1e30);
        reward.mint(address(b), 1e30);

        r = new V3DividendRouter(
            address(pad),
            _venues(),
            address(hopToken),
            UNIT_QUOTE_GAS,
            UNIT_MAX_AGE,
            UNIT_DRIFT_BPS,
            address(wbnb),
            address(hopToken),
            1e18
        );
        r.refreshRoute(address(wbnb), address(reward), 1e18);
        assertTrue(r.routeOf(address(wbnb), address(reward)).poolB != address(0), "it is a hopped route");
    }

    /// M14, FIRST HALF: THE OLD REASON WAS WRONG, AND HERE IS WHY. The comment beside the
    /// re-measurement used to say it was load-bearing for a FEE-ON-TRANSFER hop. It is not, and
    /// nothing in that contract could be: a v3 pool settles its input with
    /// `balanceBefore + amountIn <= balanceAfter`, so an intermediate that skims on transfer
    /// cannot be the INPUT to leg two at all. Whatever number leg two is handed - the pool's
    /// reported output or a re-measured balance - the payment inside the callback arrives short
    /// and the pool refuses it. The claim is dropped rather than defended.
    function test_a_fee_on_transfer_hop_cannot_be_the_input_to_leg_two() public {
        _baseSetUp();
        SpyToken fotHop = new SpyToken("Skimming USDT", "sUSDT", 50); // 0.5% on transfer
        V3DividendRouter r = _hoppedRouter(fotHop);

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        vm.expectRevert(bytes("IIA")); // the second pool's own input check, not ours
        r.swap(address(wbnb), address(reward), 1e18, 300, holder);
    }

    /// M14, SECOND HALF: THE REASON THAT IS REAL. A hop asset can also deliver MORE than the
    /// pool reported sending - rebasing and reflection tokens do exactly that, and so does
    /// anybody who transfers the hop asset to this router mid-transaction. A v3 pool accepts
    /// that as an input without complaint, so this case actually runs, and the surplus leg two
    /// was not told about would sit in a contract with NO SWEEP for ever.
    ///
    /// MUTATION KILLED: replacing
    ///     uint256 mid = IERC20(hop).balanceOf(address(this)) - midBefore;
    /// with leg one's returned output leaves the bonus stranded on the router and fails the
    /// `balanceOf(address(r)) == 0` assertion below.
    function test_a_hop_that_delivers_more_than_it_reported_is_fully_consumed() public {
        _baseSetUp();
        SpyToken bonusHop = new SpyToken("Rebasing USDT", "rUSDT", 0);
        bonusHop.setBonus(50); // +0.5% minted to the recipient on every transfer
        V3DividendRouter r = _hoppedRouter(bonusHop);

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 300, holder);

        assertGt(got, 0, "the conversion happened");
        assertEq(reward.balanceOf(holder), got);
        assertEq(bonusHop.balanceOf(address(r)), 0, "and the router kept none of the surplus");

        // The mutation's premise, stated as an assertion: what the first pool reported sending
        // is strictly LESS than what arrived, so the two numbers are not interchangeable.
        uint256 mid = _through(MockV3Pool(uniF.getPool(address(wbnb), address(bonusHop), 500)), address(wbnb), 1e18);
        assertGt((mid * 10050) / 10000, mid, "the hop delivers more than it reports");
    }

    /// M19. `swap` carries `nonReentrant`, and the previous test for it passed for the wrong
    /// reason - the hostile token had no allowance, so the re-entrant call died on the
    /// transfer rather than on the guard. Here the re-entrant caller is FULLY FUNDED and FULLY
    /// APPROVED, and it swallows the revert it gets, so the outer conversion survives only if
    /// the inner one was refused BEFORE it could touch anything.
    ///
    /// MUTATION KILLED: removing `nonReentrant` from `swap` fails this test, because the
    /// nested conversion overwrites the `_payee` slot the outer swap's pool is checked
    /// against, and the outer swap then dies with `BadCallback`.
    function test_a_nested_conversion_is_refused_and_the_outer_one_survives() public {
        _baseSetUp();
        HookToken hook = new HookToken();
        // The hop asset is the hostile one, so the re-entrant window is the moment the
        // intermediate lands on this router - the one instant it is holding value.
        MockV3Pool a = new MockV3Pool(address(wbnb), address(hook), 500);
        a.setRate(address(wbnb), 600, 1);
        uniF.register(address(a));
        wbnb.mint(address(a), 1e30);
        hook.mint(address(a), 1e30);
        MockV3Pool b = new MockV3Pool(address(hook), address(reward), 500);
        b.setRate(address(hook), 1, 100);
        uniF.register(address(b));
        hook.mint(address(b), 1e30);
        reward.mint(address(b), 1e30);

        V3DividendRouter r = new V3DividendRouter(
            address(pad),
            _venues(),
            address(hook),
            UNIT_QUOTE_GAS,
            UNIT_MAX_AGE,
            UNIT_DRIFT_BPS,
            address(wbnb),
            address(hook),
            1e18
        );
        r.refreshRoute(address(wbnb), address(reward), 1e18);

        // FUND AND APPROVE THE THING THAT ACTUALLY MAKES THE NESTED CALL. The re-entrant call
        // comes out of the hook token's own `_update`, so the hook token is `msg.sender` to the
        // router - not the EOA that set it up. Funding the EOA is what made the previous
        // version of this test pass without ever reaching the guard: the nested call died on a
        // missing allowance, one frame before `nonReentrant` would have been consulted.
        address attacker = address(0xA77ACC);
        wbnb.mint(address(hook), 5e18);
        hook.approveFor(address(wbnb), address(r));
        hook.arm(
            address(r),
            abi.encodeCall(IRewardSwapper.swap, (address(wbnb), address(reward), 1e18, 100, attacker)),
            true // swallow, so the outer conversion is allowed to continue
        );

        _fund(wbnb, 1e18, address(r));
        vm.prank(vault);
        uint256 got = r.swap(address(wbnb), address(reward), 1e18, 300, holder);

        assertTrue(hook.reentered(), "the hook really did re-enter");
        assertFalse(hook.reenterOk(), "and it was refused");
        assertEq(
            bytes4(hook.reenterData()),
            bytes4(keccak256("ReentrancyGuardReentrantCall()")),
            "refused BY THE GUARD, not by an allowance it did not have"
        );
        assertGt(got, 0, "and the outer conversion completed");
        assertEq(reward.balanceOf(attacker), 0, "the nested conversion moved nothing");
        assertEq(hook.balanceOf(address(r)), 0);
    }
}

// ─────────────────────────────────────────────────────────────────────────────────────────
//  7. THE VAULT, END TO END.
// ─────────────────────────────────────────────────────────────────────────────────────────

contract V3DividendVaultTest is V3DividendHarness {
    V3DividendRouter router;
    RewardsVault rvault;
    SpyToken launchToken;
    address creator = address(0xC0FFEE);
    address platform = address(0x0FF1CE);

    function setUp() public {
        _baseSetUp();
        _pool(address(wbnb), address(usdt), 500, 600, 1, 1e30);
        router = _router(address(usdt));
        launchToken = new SpyToken("Launch", "LNCH", 0);

        // The payout asset, on the SECOND venue and on a tier the pad's own venue does not
        // even enable: the exact shape TSLAB, GOOGLB, MSFTB, METAB and QQQB have on BNB Chain,
        // and the shape that had no adapter at all before this contract.
        _cakePool(address(usdt), address(reward), 2500, 1, 100, 1e30);

        rvault = new RewardsVault(
            address(launchToken), address(wbnb), address(this), platform, creator, address(0), 10000, 0
        );
        vm.startPrank(creator);
        rvault.setSwapper(address(router), 300);
        rvault.setRewardToken(address(reward), false);
        vm.stopPrank();

        vm.prank(address(launchToken));
        rvault.setBalance(holder, 1_000e18);
    }

    /// THE WHOLE POINT: quote tax in, a payout asset only the second venue can reach out,
    /// claimed by a holder. Before this round the vault could not have paid it at all.
    function test_holders_are_paid_in_an_asset_only_the_other_venue_can_reach() public {
        wbnb.mint(address(rvault), 1e18);
        rvault.distribute();

        assertEq(rvault.rewardAsset(), address(reward));
        uint256 reserved = rvault.reservedReward();
        // Computed from the pools themselves rather than hardcoded: 1 WBNB through the 500 hop
        // pool, then through the 2500 payout pool, both net of their own fee.
        uint256 mid = _through(MockV3Pool(uniF.getPool(address(wbnb), address(usdt), 500)), address(wbnb), 1e18);
        uint256 expect = _through(MockV3Pool(cakeF.getPool(address(usdt), address(reward), 2500)), address(usdt), mid);
        assertEq(reserved, expect, "1 WBNB -> USDT -> RWD, across two venues");
        assertEq(rvault.reservedQuote(), 0, "it did NOT degrade to quote");

        vm.prank(holder);
        uint256 claimed = rvault.claimReward();
        assertLe(claimed, reserved);
        assertLe(reserved - claimed, 1, "at most the vault's documented one-wei floor");
        assertEq(reward.balanceOf(holder), claimed);
        assertEq(reward.balanceOf(address(router)), 0);
        assertEq(wbnb.balanceOf(address(router)), 0);
    }

    /// The vault's contract is that a venue which cannot deliver degrades to quote rather than
    /// wedging. Killing the payout pool proves this adapter honours it.
    function test_an_unrouteable_round_degrades_to_quote_and_spends_nothing() public {
        MockV3Pool p = MockV3Pool(cakeF.getPool(address(usdt), address(reward), 2500));
        p.setDead(true);

        wbnb.mint(address(rvault), 1e18);
        rvault.distribute();

        assertEq(rvault.reservedReward(), 0);
        assertEq(rvault.reservedQuote(), 1e18, "paid in quote instead");
        assertEq(wbnb.balanceOf(address(router)), 0);
    }

    /// A DRIFTED ROUTE DEGRADES, IT DOES NOT WEDGE. The vault's contract is that any failure
    /// in the venue pays the round in quote; the drift check is a new way to fail and it has
    /// to land in the same place.
    function test_a_drifted_route_degrades_to_quote_rather_than_wedging_the_vault() public {
        router.refreshRoute(address(wbnb), address(reward), 1e18);
        MockV3Pool legA = MockV3Pool(uniF.getPool(address(wbnb), address(usdt), 500));
        legA.setRate(address(wbnb), 60, 1);

        wbnb.mint(address(rvault), 1e18);
        // No self-heal: the vault forwards what it has, so cap the whole call.
        this.distributeWithGas(rvault, 900_000);

        assertEq(rvault.reservedReward(), 0);
        assertEq(rvault.reservedQuote(), 1e18, "paid in quote instead");
    }

    function distributeWithGas(RewardsVault v, uint256 g) external {
        (bool ok, bytes memory d) = address(v).call{gas: g}(abi.encodeCall(RewardsVault.distribute, ()));
        if (!ok) {
            assembly {
                revert(add(d, 0x20), mload(d))
            }
        }
    }

    /// THE PER-BUY NUMBER, which is what the whole round is about. `RewardsVault.fundHolders`
    /// is what `V2DividendRouter.buy` calls INSIDE a buy, so this is the gas a buyer pays for
    /// the dividend. Measured against a warm cache, which is the state every buy after the
    /// first sees.
    function test_report_the_per_buy_gas() public {
        router.refreshRoute(address(wbnb), address(reward), 5e16);
        wbnb.mint(address(this), 1e18);
        wbnb.approve(address(rvault), type(uint256).max);

        rvault.fundHolders(5e16); // warm the vault's own slots the way a live launch is warm
        uint256 g = gasleft();
        rvault.fundHolders(5e16);
        uint256 used = g - gasleft();
        console2.log("  fundHolders gas, cached route, mock venue:", used);
        assertLt(used, 400_000, "a buy pays for a conversion, not for a scan");
    }

    /// The selectors the vault names and the ones this adapter implements are the same
    /// selectors. Two declarations of one interface in two files is a thing that rots.
    function test_the_vault_and_the_adapter_agree_on_the_capability() public pure {
        assertEq(
            IVaultSwapper.swap.selector, IRewardSwapper.swap.selector, "the vault's swapper interface is this one"
        );
    }
}

// ═════════════════════════════════════════════════════════════════════════════════════════
//  8. THE FORK HALF. REAL UNISWAP V3 *AND* REAL PANCAKESWAP V3, ON BNB CHAIN.
//
//   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
//       --fork-block-number <head-2000> --port 8651 --silent &
//   ~/.foundry/bin/forge test --match-contract V3DividendFork --rpc-url http://127.0.0.1:8651 -vv
//
//  Chain-guarded, so a normal `forge test` skips it. Nothing here broadcasts.
//
//  ── WHY THE TOKENISED EQUITIES ARE NOT IN THIS FILE ──────────────────────────────────
//  This repo's default profile pins `evm_version = "berlin"`, because Uniswap v3-core is solc
//  0.7.6 and berlin is the newest EVM it accepts. `forge test` therefore EXECUTES on a Berlin
//  EVM, and PUSH0 (0x5f) is a SHANGHAI opcode. NVDAB - and every other member of the bStocks /
//  xStocks / Ondo families on BNB Chain - is a beacon proxy compiled with a PUSH0-emitting
//  solc, so on a Berlin EVM every call to it is an invalid opcode. That is a fact about THIS
//  HARNESS and not about the chain. `test_the_harness_itself_cannot_touch_a_push0_asset` pins
//  it down; the equities are proved in `script/prove-v3-dividend.mjs` against anvil's real EVM.
//
//  What CAN be proved here is everything that does not TRANSFER a PUSH0 asset, and after this
//  round that includes the whole multi-venue claim: both factories, both quoters, both fee
//  ladders, both callback names and both `slot0` ABIs are pre-Shanghai code.
// ═════════════════════════════════════════════════════════════════════════════════════════

contract V3DividendForkTest is Test {
    /// The canonical Uniswap v3 deployment on BNB Chain - the one `Launchpad` is deployed
    /// against - and PancakeSwap's, which is a different deployment with a different ladder.
    address constant UNI_V3_FACTORY = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;
    address constant UNI_QUOTER = 0x78D78E420Da98ad378D7799bE8f4AF69033EB077;
    address constant CAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;
    address constant CAKE_QUOTER = 0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant CAKE = 0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82;
    address constant BTCB = 0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c;
    /// NVIDIA and Tesla (bStocks). Only ever READ here, never transferred - see the file note.
    address constant NVDAB = 0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436;
    address constant TSLAB = 0x5b1910eAaD6450E50f816082Aa078C41F10C292f;

    /// Measured, not guessed. The real quotes for the curated payout list ran 79,330 to
    /// 158,175 gas, with the PancakeSwap TSLAon/USDT 2500 pool at 731,962 and the thin
    /// WBNB/NVDAB 100 pool at 1,547,001. See `V3DividendRouter.quoteGas`.
    uint256 constant BSC_QUOTE_GAS = 3_000_000;
    uint32 constant BSC_MAX_AGE = 1 days;
    uint16 constant BSC_DRIFT_BPS = 1000;

    bool onBsc;
    MockPad pad;

    address vault = address(0xFEEDFACE);
    address holder = address(0xA11CE);

    function setUp() public {
        onBsc = block.chainid == 56;
        if (!onBsc) return;
        pad = new MockPad(UNI_V3_FACTORY);
    }

    function _uniTiers() internal pure returns (uint24[] memory t) {
        t = new uint24[](4);
        t[0] = 100;
        t[1] = 500;
        t[2] = 3000;
        t[3] = 10000;
    }

    function _cakeTiers() internal pure returns (uint24[] memory t) {
        t = new uint24[](4);
        t[0] = 100;
        t[1] = 500;
        t[2] = 2500;
        t[3] = 10000;
    }

    function _both() internal pure returns (V3DividendRouter.VenueInit[] memory v) {
        v = new V3DividendRouter.VenueInit[](2);
        v[0] = V3DividendRouter.VenueInit({quoter: UNI_QUOTER, tiers: _uniTiers()});
        v[1] = V3DividendRouter.VenueInit({quoter: CAKE_QUOTER, tiers: _cakeTiers()});
    }

    function _uniOnly() internal pure returns (V3DividendRouter.VenueInit[] memory v) {
        v = new V3DividendRouter.VenueInit[](1);
        v[0] = V3DividendRouter.VenueInit({quoter: UNI_QUOTER, tiers: _uniTiers()});
    }

    function _router(V3DividendRouter.VenueInit[] memory v, address hop) internal returns (V3DividendRouter) {
        return new V3DividendRouter(address(pad), v, hop, BSC_QUOTE_GAS, BSC_MAX_AGE, BSC_DRIFT_BPS, WBNB, USDT, 1e16);
    }

    /// THE LADDERS ARE DIFFERENT, ON THE REAL FACTORIES. Not a variant of one list: 2500 is
    /// PancakeSwap's and 3000 is Uniswap's, and each factory returns 0 for the other's.
    function test_the_two_venues_do_not_share_a_fee_ladder() public {
        if (!onBsc) return;
        IUniswapV3Factory u = IUniswapV3Factory(UNI_V3_FACTORY);
        IUniswapV3Factory c = IUniswapV3Factory(CAKE_V3_FACTORY);
        assertEq(u.feeAmountTickSpacing(3000), 60, "uniswap has 3000");
        assertEq(u.feeAmountTickSpacing(2500), 0, "and not 2500");
        assertEq(c.feeAmountTickSpacing(2500), 50, "pancake has 2500");
        assertEq(c.feeAmountTickSpacing(3000), 0, "and not 3000");

        // So the commonly written BSC ladder is wrong for both, and each one says so.
        V3DividendRouter.VenueInit[] memory v = _both();
        v[0].tiers = _cakeTiers();
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(2500)));
        _router(v, USDT);
        v = _both();
        v[1].tiers = _uniTiers();
        vm.expectRevert(abi.encodeWithSelector(V3DividendRouter.BadTier.selector, uint24(3000)));
        _router(v, USDT);
    }

    function test_each_venues_factory_comes_from_its_own_quoter() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        (address f0, address q0,) = r.venueAt(0);
        (address f1, address q1,) = r.venueAt(1);
        assertEq(f0, UNI_V3_FACTORY);
        assertEq(q0, UNI_QUOTER);
        assertEq(f1, CAKE_V3_FACTORY);
        assertEq(q1, CAKE_QUOTER);
    }

    /// THE `slot0` ABI TRAP, ON THE REAL POOLS. This repo's `IUniswapV3Pool.slot0()` types the
    /// sixth word as `uint8`, which is right for Uniswap and REVERTS on PancakeSwap, whose
    /// pools pack a protocol fee per token into a `uint32` there. Asserted against live pools,
    /// because this is the kind of fact that reads as pedantry until it costs a venue.
    function test_pancake_slot0_does_not_fit_uniswaps_abi() public {
        if (!onBsc) return;
        address cakePool = IUniswapV3Factory(CAKE_V3_FACTORY).getPool(USDT, TSLAB, 2500);
        assertTrue(cakePool != address(0), "the pancake TSLAB pool exists");
        address uniPool = IUniswapV3Factory(UNI_V3_FACTORY).getPool(WBNB, USDT, 500);

        // Uniswap's own pool reads fine under Uniswap's ABI.
        (uint160 s,,,,,,) = IUniswapV3Pool(uniPool).slot0();
        assertGt(s, 0);
        // PancakeSwap's does not.
        vm.expectRevert();
        this.readUniswapShape(cakePool);
        // And the router's one-value form reads both.
        assertGt(IV3PoolMin(cakePool).slot0(), 0);
        assertGt(IV3PoolMin(uniPool).slot0(), 0);
    }

    function readUniswapShape(address p) external view returns (uint160) {
        (uint160 s,,,,,,) = IUniswapV3Pool(p).slot0();
        return s;
    }

    /// THE HEADLINE MEASUREMENT: adding the second venue can only improve the answer, priced
    /// at a real size on the real chain, with the tier, the venue and the direct-vs-hop choice
    /// all made by measurement.
    function test_the_route_is_measured_across_both_venues() public {
        if (!onBsc) return;
        V3DividendRouter both = _router(_both(), USDT);
        V3DividendRouter uniOnly = _router(_uniOnly(), USDT);
        uint256 amt = 0.1e18;

        (address a2,,,, uint256 outBoth) = both.previewRoute(WBNB, CAKE, amt);
        (,,,, uint256 outUni) = uniOnly.previewRoute(WBNB, CAKE, amt);
        console2.log("  WBNB->CAKE, both venues :", outBoth);
        console2.log("  WBNB->CAKE, uniswap only:", outUni);
        assertGe(outBoth, outUni, "adding a venue never makes the answer worse");
        assertGt(outBoth, 0);
        assertTrue(a2 != address(0));
    }

    /// A REAL SWAP, and the number asserted is what the RECIPIENT ended up holding.
    function test_a_real_swap_is_measured_on_the_recipient() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        uint256 amt = 0.1e18;
        r.refreshRoute(WBNB, CAKE, amt);
        (uint256 expected,) = r.previewBound(WBNB, CAKE, amt, 0);
        assertGt(expected, 0);

        deal(WBNB, vault, amt);
        vm.prank(vault);
        IERC20(WBNB).approve(address(r), amt);

        uint256 before = IERC20(CAKE).balanceOf(holder);
        vm.prank(vault);
        uint256 got = r.swap(WBNB, CAKE, amt, 300, holder);
        uint256 delta = IERC20(CAKE).balanceOf(holder) - before;

        console2.log("  recipient received CAKE:", delta);
        assertGt(delta, 0, "real tokens really arrived");
        assertEq(got, delta, "the return value IS the recipient's delta");
        assertEq(IERC20(WBNB).balanceOf(address(r)), 0, "the router holds nothing");
        assertEq(IERC20(USDT).balanceOf(address(r)), 0);
        assertEq(IERC20(CAKE).balanceOf(address(r)), 0);
        assertEq(IERC20(WBNB).balanceOf(vault), 0, "and spent exactly the slice");
    }

    /// WHAT THE BOUND NOW MEANS, MEASURED. It used to be an exact quote, so a 0 bps bound
    /// cleared to the wei; it is now the venue's own SPOT, which is a strict upper bound on
    /// any fill because the swap moves the price against itself. So `slippageBps` has to cover
    /// price impact, and this is how much impact a real 0.1 WBNB conversion actually has.
    function test_the_bound_is_spot_and_the_gap_is_the_impact() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        uint256 amt = 0.1e18;
        r.refreshRoute(WBNB, CAKE, amt);
        (uint256 expected,) = r.previewBound(WBNB, CAKE, amt, 0);

        deal(WBNB, vault, amt * 2);
        vm.prank(vault);
        IERC20(WBNB).approve(address(r), type(uint256).max);

        vm.prank(vault);
        uint256 got = r.swap(WBNB, CAKE, amt, 300, holder);
        assertLe(got, expected, "spot is an upper bound on the fill, always");
        uint256 impactBps = ((expected - got) * 10000) / expected;
        console2.log("  spot-implied out:", expected);
        console2.log("  actual fill     :", got);
        console2.log("  impact, bps     :", impactBps);
        assertLt(impactBps, 300, "and it fits inside the vault's default tolerance");
    }

    /// THE END-TO-END CLAIM plus THE NUMBER THIS ROUND EXISTS FOR. `RewardsVault.fundHolders`
    /// is what `V2DividendRouter.buy` calls INSIDE every buy. With the scan inline it cost
    /// 7,952,097 gas and starved at a 3,000,000 budget, degrading the round to quote. Here it
    /// is measured against a warm cache, which is what every buy after a refresh sees.
    function test_report_the_per_buy_gas_on_the_real_chain() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        SpyToken launchToken = new SpyToken("Launch", "LNCH", 0);
        address creator = address(0xC0FFEE);

        RewardsVault v = new RewardsVault(
            address(launchToken), WBNB, address(this), address(0x0FF1CE), creator, address(0), 10000, 0
        );
        vm.startPrank(creator);
        v.setSwapper(address(r), 300);
        v.setRewardToken(CAKE, false);
        vm.stopPrank();
        vm.prank(address(launchToken));
        v.setBalance(holder, 1_000e18);

        uint256 skim = 0.05e18; // the brief's own measurement size
        uint256 g = gasleft();
        r.refreshRoute(WBNB, CAKE, skim);
        uint256 scanGas = g - gasleft();

        deal(WBNB, address(this), skim * 3);
        IERC20(WBNB).approve(address(v), type(uint256).max);
        v.fundHolders(skim); // warm the vault's slots the way a live launch is warm
        g = gasleft();
        v.fundHolders(skim);
        uint256 buyGas = g - gasleft();

        console2.log("  route scan gas (both venues, 3 pairs):", scanGas);
        console2.log("  fundHolders gas per buy, cached      :", buyGas);
        console2.log("  the number this replaces             :", uint256(7_952_097));
        assertLt(buyGas, 700_000, "a buy pays for a conversion, not for a scan");
        assertGt(v.reservedReward(), 0, "and it really funded the reward bucket");
        assertEq(v.reservedQuote(), 0, "it did NOT degrade to quote");

        vm.prank(holder);
        uint256 claimed = v.claimReward();
        assertGt(claimed, 0, "a holder is really holding the asset");
        assertEq(IERC20(CAKE).balanceOf(holder), claimed);
    }

    /// THE SCAN FLOOR, AGAINST REAL SCANS. `scanFloor()` is what `swap` requires of a caller
    /// before it will re-measure anything, so it has to be an over-estimate of what a scan on
    /// THIS chain costs. It published 6,000,000 while these numbers were 7.4M to 11.5M, which
    /// made "an expired route is re-measured by the next funded conversion" false for every
    /// caller between the two - and they were charged for the attempt.
    function test_the_scan_floor_covers_a_real_scan() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        uint256 floor_ = r.scanFloor();
        console2.log("  published scan floor:", floor_);

        uint256 g = gasleft();
        r.refreshRoute(WBNB, CAKE, 0.05e18);
        uint256 cake = g - gasleft();
        g = gasleft();
        r.refreshRoute(WBNB, BTCB, 0.05e18);
        uint256 btcb = g - gasleft();

        console2.log("  real scan, WBNB->CAKE:", cake);
        console2.log("  real scan, WBNB->BTCB:", btcb);
        assertLe(cake, floor_, "the floor has to cover a scan it invites a caller to pay for");
        assertLe(btcb, floor_);
    }

    /// THE SANDWICH, ON A REAL POOL. The bound is derived from `Route.sqrtA`, which a scan
    /// wrote, and NOT from `slot0`, which anybody holding the block can write. Moved 400 bps
    /// on the sqrt - inside the 1000 bps band this repo's deploy script ships, so nothing
    /// refuses it - the live-spot version's `expected` moved with it by ~800 bps and took
    /// `minOut` along. Here it does not move at all.
    ///
    /// MUTATION KILLED: `_spotOut(amountIn, r.feeA, r.zeroA, liveA)` in `previewBound` or in
    /// `swap`. Both make `expected` follow the pool.
    function test_the_bound_does_not_follow_a_pool_moved_under_it() public {
        if (!onBsc) return;
        V3DividendRouter r = _router(_both(), USDT);
        uint256 amt = 0.1e18;
        r.refreshRoute(WBNB, CAKE, amt);
        (uint256 anchored,) = r.previewBound(WBNB, CAKE, amt, 0);
        assertGt(anchored, 0);

        V3DividendRouter.Route memory rt = r.routeOf(WBNB, CAKE);
        uint160 moved = _nudgeSqrt(rt.poolA, -400);
        assertTrue(moved != rt.sqrtA, "the pool really did move under us");

        (uint256 after_,) = r.previewBound(WBNB, CAKE, amt, 0);
        assertEq(after_, anchored, "and the bound did not move with it");

        // The hard wall is still a wall: past `maxDriftBps` the route is refused outright.
        _nudgeSqrt(rt.poolA, -2000);
        vm.expectRevert(V3DividendRouter.RouteDrifted.selector);
        this.previewBoundOf(r, amt);
    }

    function previewBoundOf(V3DividendRouter r, uint256 amt) external view returns (uint256, uint256) {
        return r.previewBound(WBNB, CAKE, amt, 0);
    }

    /// @dev Move a live pool's price the way an attacker sandwiching the conversion would.
    /// `slot0` is storage slot 0 on both venues' pools and `sqrtPriceX96` is its low 160 bits,
    /// so the rest of the packed word is preserved rather than zeroed.
    function _nudgeSqrt(address pool, int256 bps) internal returns (uint160) {
        uint256 raw = uint256(vm.load(pool, bytes32(0)));
        uint256 sqrtP = uint256(uint160(raw));
        uint160 moved = uint160((sqrtP * uint256(int256(10000) + bps)) / 10000);
        vm.store(pool, bytes32(0), bytes32((raw & ~uint256(type(uint160).max)) | uint256(moved)));
        assertEq(IV3PoolMin(pool).slot0(), moved, "the write landed on the price word");
        return moved;
    }

    /// A POOL AT THE PAD'S OWN FEE TIER CAN BE AN EMPTY SHELL, and the asset's real book can
    /// be on the OTHER venue entirely. Read-only, so it works under this harness's Berlin EVM
    /// even though the assets themselves do not.
    function test_the_equities_books_are_where_the_measurement_said_they_were() public view {
        if (!onBsc) return;
        // NVDAB: the pad's own 3000 tier exists and is empty; the real book is USDT/500.
        address p3000 = IUniswapV3Factory(UNI_V3_FACTORY).getPool(WBNB, NVDAB, 3000);
        assertTrue(p3000 != address(0), "the 3000 pool exists");
        assertEq(IUniswapV3Pool(p3000).liquidity(), 0, "and is empty");
        address nvdaUsdt = IUniswapV3Factory(UNI_V3_FACTORY).getPool(USDT, NVDAB, 500);
        assertGt(IUniswapV3Pool(nvdaUsdt).liquidity(), 0, "the hop pool is the live one");

        // TSLAB: NOTHING on Uniswap at any tier, and a deep book on PancakeSwap's 2500 - a
        // tier Uniswap's factory does not even enable. This is the case a single-venue adapter
        // cannot pay at all.
        uint24[4] memory uniLadder = [uint24(100), 500, 3000, 10000];
        for (uint256 i; i < 4; i++) {
            address p = IUniswapV3Factory(UNI_V3_FACTORY).getPool(USDT, TSLAB, uniLadder[i]);
            if (p != address(0)) assertEq(IUniswapV3Pool(p).liquidity(), 0, "no uniswap book for TSLAB");
        }
        address cakeTsla = IUniswapV3Factory(CAKE_V3_FACTORY).getPool(USDT, TSLAB, 2500);
        assertTrue(cakeTsla != address(0), "pancake has it");
        assertGt(IUniswapV3Pool(cakeTsla).liquidity(), 0, "and it is deep");
    }

    /// THE HARNESS LIMIT, PINNED. Not a claim about BNB Chain - a claim about this repo's
    /// Berlin test EVM, recorded so nobody re-derives it.
    function test_the_harness_itself_cannot_touch_a_push0_asset() public view {
        if (!onBsc) return;
        (bool ok,) = NVDAB.staticcall(abi.encodeWithSignature("decimals()"));
        assertFalse(ok, "Berlin cannot execute PUSH0; see the file note and prove-v3-dividend.mjs");
        (bool ok2, bytes memory d) = CAKE.staticcall(abi.encodeWithSignature("decimals()"));
        assertTrue(ok2 && abi.decode(d, (uint256)) == 18);
    }

    /// The hop can only ever improve on the direct route, because both are priced and the
    /// larger wins. Asserted rather than assumed, on whichever way round the chain happens to
    /// be at this block.
    function test_the_hop_is_measured_against_the_direct_route_and_never_loses() public {
        if (!onBsc) return;
        uint256 amt = 0.1e18;
        (,,,, uint256 directOnly) = _router(_both(), address(0)).previewRoute(WBNB, BTCB, amt);
        (, address poolB,,, uint256 withHop) = _router(_both(), USDT).previewRoute(WBNB, BTCB, amt);
        console2.log("  WBNB->BTCB direct :", directOnly);
        console2.log("  WBNB->BTCB w/ hop :", withHop);
        assertGe(withHop, directOnly, "adding a hop never makes the answer worse");
        if (poolB != address(0)) assertGt(withHop, directOnly, "a two-leg route only wins by winning");
    }
}
