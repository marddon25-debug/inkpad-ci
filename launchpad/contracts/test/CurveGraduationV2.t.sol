// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {PoolSnapper} from "../src/PoolSnapper.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Pair, MockV2Router} from "./V2UniswapMocks.t.sol";

/// @dev A passer-by clearing a poisoned graduation venue, in ONE transaction. Give the pair
/// the wei of token it is missing, fold it into the reserves the way the poison was folded in,
/// and finish the migration - so there is no block between the rescue and the graduation for
/// the griefer to re-poison in. Holds no privileges: `Launchpad.graduate` is permissionless
/// and everything else here is the pair's own public plumbing.
/// @dev A v3 factory with PANCAKESWAP's fee ladder: 0.01%, 0.05%, 0.25%, 1%. Note what is
/// missing - 0.3%, which is `Launchpad.FEE_TIER`, and which Uniswap's own factory enables in
/// its constructor. Everything else about a Pancake v3 factory is irrelevant here: the pad
/// reads exactly this one getter before it will accept a factory at all.
contract PancakeShapedV3Factory {
    mapping(uint24 => int24) public feeAmountTickSpacing;

    constructor() {
        feeAmountTickSpacing[100] = 1;
        feeAmountTickSpacing[500] = 10;
        feeAmountTickSpacing[2500] = 50;
        feeAmountTickSpacing[10000] = 200;
    }
}

// A factory that enables NEITHER 0.3% nor 0.25% - the pad can open no pool on it and must
// refuse to be born (the empty mapping returns 0 for every tier).
contract NoTierV3Factory {
    mapping(uint24 => int24) public feeAmountTickSpacing;
}

contract Rescuer {
    function rescue(address pad, address token, address pair) external {
        IERC20(token).transfer(pair, 1);
        MockV2Pair(pair).sync();
        (bool ok,) = pad.call(abi.encodeWithSignature("graduate(address)", token));
        require(ok, "rescue failed");
    }
}

/// @notice THE V2 GRADUATION VENUE. `Launchpad._graduate` used to be hardwired to
/// `factory.createPool` - Uniswap v3 - which on BNB Chain lands a graduated token in a pool
/// nobody routes through while PancakeSwap holds the entire market. These tests are the proof
/// that the venue is now a property of the launch: that a curve can migrate into a v2 pair, at
/// the SAME deterministic price the v3 path mints at, with the LP where the launch said to put
/// it, and that the three ways a v2 pair can be poisoned before we get there are handled.
///
/// The AMM here is `V2UniswapMocks`' line-for-line port of `UniswapV2Pair`: the balance-derived
/// `mint`, the geometric-mean first mint, MINIMUM_LIQUIDITY, `skim` and the K check are all the
/// real ones, which is what makes an assertion about a mock mean anything. `BscGraduation.t.sol`
/// then runs the same launch against PancakeSwap itself on a forked BSC.
contract CurveGraduationV2Test is Test {
    uint256 constant DL = type(uint256).max;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// `Launchpad.GRAD_LP_SUPPLY`, which is internal there. The graduator is constructed with
    /// it, and `test_a_graduator_built_on_the_wrong_ratio_cannot_mint` is what happens when
    /// this number and the pad's disagree.
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut

    IUniswapV3Factory v3factory;
    MockV2Factory v2factory;
    MockV2Router v2router;
    WETH9 weth;
    Launchpad pad;
    CurveGraduator grad;

    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address griefer = address(0x6817E);
    address marketing = address(0x3A4E);

    function setUp() public {
        v3factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new WETH9();
        pad = new Launchpad(address(v3factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        grad = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
    }

    // ─────────────────────────────────────────────────────────────────────────
    //                                helpers
    // ─────────────────────────────────────────────────────────────────────────

    /// Every CURVE launch this test file opens, so `_unattributed` can price the pad's whole
    /// base account against the launches that are entitled to it.
    address[] internal launched;

    function _launch(uint16 taxBps, Launchpad.LpMode lpMode) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "PancakeCoin",
                "CAKE4",
                "ipfs://v2",
                Launchpad.Mode.CURVE,
                Launchpad.Category.MEME,
                taxBps,
                lpMode,
                0,
                0,
                address(0),
                0,
                0,
                0,
                address(0)
            )
        );
        launched.push(token);
    }

    /// @dev The same launch with a fee split configured. `marketing` is a DISTINCT address on
    /// purpose: the vault resolves a zero marketing wallet to the creator, which would collapse
    /// two of the three slices into one balance and make "the creator got only their own share"
    /// unassertable - the exact shape of the bug being tested.
    function _launchSplit(uint16 taxBps, uint16 holdersBps, uint16 marketingBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "SplitCurve",
                "SPLIT",
                "ipfs://split",
                Launchpad.Mode.CURVE,
                Launchpad.Category.MEME,
                taxBps,
                Launchpad.LpMode.LOCK,
                0,
                0,
                address(0),
                0,
                holdersBps,
                marketingBps,
                marketing
            )
        );
        launched.push(token);
    }

    function _sellCurve(address who, address token, uint256 amt) internal {
        vm.startPrank(who);
        IERC20(token).approve(address(pad), type(uint256).max);
        pad.sell(token, amt, 0, DL);
        vm.stopPrank();
    }

    /// @dev QUOTE THE PAD IS HOLDING THAT NO LAUNCH CAN CLAIM. The pad's base account pools
    /// every live curve's `realBase`, and that is the ONLY thing it is supposed to hold: a
    /// graduated launch has pushed its raise to the graduator and its `sell` reverts NotCurve,
    /// so every wei above the live curves' credit is money nothing on this pad can move.
    ///
    /// This is the assertion the stranded-surplus bug failed. It is deliberately computed
    /// rather than compared against a snapshot, so it catches a leak that arrives by any route
    /// - a residue handed back, a donation, a future sweep that overshoots - and not merely the
    /// one route that caused it.
    /// @return held the pad's whole quote balance
    /// @return owed what the live curves are collectively entitled to
    function _padBooks() internal view returns (uint256 held, uint256 owed) {
        for (uint256 i = 0; i < launched.length; i++) {
            Launchpad.LaunchView memory v = pad.getLaunch(launched[i]);
            if (!v.graduated) owed += v.realBase;
        }
        held = weth.balanceOf(address(pad));
    }

    /// @dev An EQUALITY, in both directions on purpose. Too much is the stranded surplus; too
    /// little would be a launch whose sellers cannot be paid.
    function _assertPadBooksBalance(string memory why) internal view {
        (uint256 held, uint256 owed) = _padBooks();
        assertEq(held, owed, why);
    }

    function _unattributed() internal view returns (uint256) {
        (uint256 held, uint256 owed) = _padBooks();
        return held > owed ? held - owed : 0;
    }

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _buyCurve(address who, address token, uint256 amt) internal returns (uint256 out) {
        _fundWeth(who, amt);
        vm.startPrank(who);
        weth.approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    /// @dev The graduation price the launch recorded, recomputed the way the pad computes it.
    /// The pad keeps `gradSqrt` off `LaunchView` (size), so this derives it from the same two
    /// constants and the same encoder - which is exactly the number the invariant compares to.
    function _gradSqrt(address token) internal view returns (uint160) {
        PoolSnapper s = pad.snapper();
        return token < address(weth)
            ? s.encodeSqrtPrice(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY)
            : s.encodeSqrtPrice(GRAD_LP_SUPPLY, pad.GRAD_BASE_TARGET());
    }

    /// @dev (quote reserve, token reserve) of the pair, in the launch's terms rather than the
    /// pair's address ordering.
    function _reserves(address token, address pair) internal view returns (uint256 rQuote, uint256 rToken) {
        (uint112 r0, uint112 r1,) = MockV2Pair(pair).getReserves();
        return MockV2Pair(pair).token0() == token ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
    }

    /// @dev THE INVARIANT, asserted from outside the contract that enforces it: the pair sits
    /// on the launch-time graduation price, EXACTLY, and its reserves are an exact multiple of
    /// the (8 base : 200M token) ratio that price came from.
    function _assertDeterministic(address token, address pair) internal view {
        (uint112 r0, uint112 r1,) = MockV2Pair(pair).getReserves();
        assertEq(
            pad.snapper().encodeSqrtPrice(r1, r0), _gradSqrt(token), "pair did not open on the deterministic price"
        );
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        assertEq(rQ * GRAD_LP_SUPPLY, rT * pad.GRAD_BASE_TARGET(), "reserves are not on the deterministic ratio");
    }

    /// @dev Mint LP into the pair the way a griefer would: with tokens bought off the curve.
    function _hostileMint(address token, address pair, uint256 quoteIn, uint256 tokenIn) internal {
        _buyCurve(griefer, token, 0.01 ether);
        _fundWeth(griefer, quoteIn);
        vm.startPrank(griefer);
        weth.transfer(pair, quoteIn);
        IERC20(token).transfer(pair, tokenIn);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  1. THE VENUE IS CLAIMED AT LAUNCH AND RECORDED ON THE LAUNCH
    // ─────────────────────────────────────────────────────────────────────────

    /// The v3 path opens its graduation pool at launch because the token address is public for
    /// the whole bonding phase. v2 needs it MORE, not less: `createPair` is free and there is
    /// only ever one pair, so a venue created lazily at graduation is one a griefer creates
    /// first. The pair is claimed in the same transaction that mints the supply, when nobody
    /// else can be holding the token.
    function test_a_curve_launch_claims_its_v2_pair_at_launch() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        Launchpad.LaunchView memory L = pad.getLaunch(token);

        assertTrue(L.gradV2, "the launch recorded the v2 venue");
        assertEq(L.pool, v2factory.getPair(token, address(weth)), "pool is the factory's pair, not a computed guess");
        assertEq(MockV2Pair(L.pool).totalSupply(), 0, "claimed virgin: nobody can have minted into it yet");
        assertEq(pad.poolOf(token), L.pool, "poolOf reports the pair");
        assertEq(grad.pairFor(token), L.pool, "and so does the graduator");
        // Nothing trades yet: the tax is not armed until graduation names the pair.
        assertEq(LaunchToken(token).pair(), address(0), "pair not armed during the bonding phase");
    }

    /// The venue is written per launch, so re-wiring the pad cannot move a live curve's
    /// liquidity to a venue its buyers did not buy into - in either direction.
    function test_the_venue_is_frozen_per_launch_and_rewiring_only_steers_new_ones() public {
        address v2Token = _launch(0, Launchpad.LpMode.LOCK);
        pad.setGraduator(address(0));
        address v3Token = _launch(0, Launchpad.LpMode.LOCK);

        assertTrue(pad.getLaunch(v2Token).gradV2, "the earlier launch kept the v2 venue");
        assertFalse(pad.getLaunch(v3Token).gradV2, "the later one went back to v3");
        // And the launch names the graduator it opened on, not the one wired right now. That
        // is the address everything downstream hangs off: the pair, and the locker holding
        // its LP. `graduator` alone would answer zero here and lose both.
        assertEq(pad.gradVenueOf(v2Token), address(grad), "the launch is pinned to its own graduator");
        assertEq(pad.gradVenueOf(v3Token), address(0), "and the v3 one to none");
        assertEq(pad.graduator(), address(0), "while the pad's own setting has moved on");

        // Both still graduate, each into its own venue.
        _buyCurve(alice, v2Token, 10 ether);
        _buyCurve(bob, v3Token, 10 ether);
        assertTrue(pad.getLaunch(v2Token).graduated && pad.getLaunch(v3Token).graduated, "both graduated");
        _assertDeterministic(v2Token, pad.getLaunch(v2Token).pool);
        // The v3 one really is a v3 pool: it answers slot0, which a v2 pair does not have.
        (uint160 sqrtP,,,,,,) = IUniswapV3Pool(pad.getLaunch(v3Token).pool).slot0();
        assertEq(sqrtP, _gradSqrt(v3Token), "the v3 venue still mints at the same deterministic price");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  2. THE MIGRATION ITSELF
    // ─────────────────────────────────────────────────────────────────────────

    function test_a_curve_graduates_into_a_v2_pair_at_the_deterministic_price() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _buyCurve(alice, token, 10 ether);

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertTrue(L.graduated, "graduated");
        assertEq(L.pool, pair, "still the pair claimed at launch");
        _assertDeterministic(token, pair);

        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        console2.log("v2 pair quote reserve:", rQ);
        console2.log("v2 pair token reserve:", rT);
        assertGt(rQ, 0, "quote leg funded");
        assertGt(rT, 0, "token leg funded");
        // Everything the curve raised reached the pair: the pad keeps nothing back and the
        // graduator holds nothing between calls.
        assertEq(weth.balanceOf(address(grad)), 0, "graduator holds no quote at rest");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "graduator holds no token at rest");
        assertApproxEqRel(rQ, pad.GRAD_BASE_TARGET(), 0.001e18, "the raise is the quote leg");

        // The curve is closed and the pair is armed.
        assertEq(LaunchToken(token).pair(), pair, "the tax is armed on the pair");
        _fundWeth(bob, 1 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
    }

    /// A v2 pair burns 1000 wei of LP to address(0) on its first mint and never returns it.
    /// It is accounted rather than assumed away: what reaches the locker is the MEASURED
    /// balance, so nothing is ever promised that the 1000 wei has already taken.
    function test_minimum_liquidity_is_accounted_not_assumed_away() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        V2LpLocker locker = grad.locker();
        uint256 held = MockV2Pair(pair).balanceOf(address(locker));
        assertEq(MockV2Pair(pair).balanceOf(address(0)), 1000, "the pair burned MINIMUM_LIQUIDITY to address(0)");
        assertEq(held + 1000, MockV2Pair(pair).totalSupply(), "the locker holds every LP token that exists but those");

        (, address ben, uint256 amount,,,,, bool secured) = locker.lockInfo(token);
        assertEq(amount, held, "the lock promises exactly what the locker was handed");
        assertEq(ben, creator, "released to the creator, not the platform");
        assertTrue(secured, "and the locker demonstrably holds it");
    }

    function test_lock_mode_holds_the_lp_for_ninety_days_then_pays_the_creator() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        V2LpLocker locker = grad.locker();
        (,, uint256 amount, uint64 unlockTime,,, bool unlockable,) = locker.lockInfo(token);
        assertGe(unlockTime, block.timestamp + 90 days, "at least the 90-day floor");
        assertFalse(unlockable, "not yet");

        vm.prank(creator);
        vm.expectRevert(V2LpLocker.StillLocked.selector);
        locker.unlock(token);

        vm.warp(unlockTime);
        vm.prank(creator);
        assertEq(locker.unlock(token), amount, "released in full");
        assertEq(MockV2Pair(pair).balanceOf(creator), amount, "and it went to the creator");
    }

    function test_burn_mode_sends_the_lp_where_no_key_exists() public {
        address token = _launch(0, Launchpad.LpMode.BURN);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        assertEq(MockV2Pair(pair).balanceOf(address(grad.locker())), 0, "the locker was not used");
        assertEq(
            MockV2Pair(pair).balanceOf(DEAD) + 1000,
            MockV2Pair(pair).totalSupply(),
            "every LP token but the pair's own MINIMUM_LIQUIDITY is at 0x...dEaD"
        );
        (,,,,, bool withdrawn,,) = grad.locker().lockInfo(token);
        assertFalse(withdrawn, "no lock exists at all for a burned launch");
        _assertDeterministic(token, pair);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  3. V2'S OWN ATTACK SURFACE
    // ─────────────────────────────────────────────────────────────────────────

    /// EXPOSURE 1: a pre-created pair. `createPair` is permissionless and the token address is
    /// a CREATE address anyone can predict off the pad's nonce. An unfunded pair belongs to
    /// nobody, so it is adopted rather than fought - and the launch that adopts it still opens
    /// on its own price.
    function test_a_pair_created_before_the_launch_is_adopted() public {
        address predicted = vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
        vm.prank(griefer);
        address squatted = v2factory.createPair(predicted, address(weth));

        address token = _launch(0, Launchpad.LpMode.LOCK);
        assertEq(token, predicted, "the launch landed on the address the squatter targeted");
        assertEq(pad.getLaunch(token).pool, squatted, "and used the squatter's pair");

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, squatted);
    }

    /// EXPOSURE 2: a donated balance. A v2 pair prices its FIRST mint off its own realised
    /// balances, so a transfer to the pair address before graduation is a price nobody chose -
    /// this is v2's analogue of shoving an empty v3 pool's slot0. `skim` pays out
    /// balance-minus-reserve to any caller, so the donation is taken back into the launch's own
    /// legs, and the pair opens where it was always going to.
    function test_a_donated_balance_is_skimmed_and_cannot_set_the_opening_price() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // Both directions of the donation attack: quote pushes the opening price up, token
        // (bought off the curve, which is the only source) pushes it down.
        _fundWeth(griefer, 3 ether);
        vm.prank(griefer);
        weth.transfer(pair, 3 ether);
        uint256 got = _buyCurve(griefer, token, 0.5 ether);
        vm.prank(griefer);
        IERC20(token).transfer(pair, got);

        assertGt(weth.balanceOf(pair), 0, "the pair really is holding donated quote");
        assertGt(IERC20(token).balanceOf(pair), 0, "and donated token");

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);

        // The donation was not left on the table for a passing skim bot either: it is inside
        // the locked position (quote) or burned (token surplus), never sitting in the pair.
        assertEq(weth.balanceOf(pair), _quoteReserve(token, pair), "no unskimmed quote left in the pair");
        assertEq(IERC20(token).balanceOf(pair), _tokenReserve(token, pair), "no unskimmed token left in the pair");
        assertEq(weth.balanceOf(address(grad)), 0, "and none of it stuck to the graduator");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "nor did any token");
    }

    /// A v2 pair has no ranges, so there is no equivalent of the v3 path's one-sided sink for
    /// the leg the deterministic ratio could not take: transferring it to the pair and calling
    /// `sync` would move the very price the graduation just proved. So the token side is
    /// BURNED. That is the honest disposition - permanent supply reduction, reversible by
    /// nobody including us - and it is what a skimmed token donation ultimately becomes.
    function test_the_token_the_ratio_could_not_take_is_burned_not_donated_to_the_pair() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        uint256 got = _buyCurve(griefer, token, 0.5 ether);
        vm.prank(griefer);
        IERC20(token).transfer(pair, got); // a donation the ratio has no room for

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);

        uint256 burned = IERC20(token).balanceOf(DEAD);
        console2.log("token surplus burned:", burned);
        assertGt(burned, 0, "the surplus went to 0x...dEaD");
        // Conservation: every token that ever existed is in the pair, with a holder, or burned.
        assertEq(IERC20(token).balanceOf(address(pad)), 0, "the pad kept nothing back");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "and neither did the graduator");
    }

    /// The two legs a graduation spends are bounded by, and debited from, ONE launch. The pad's
    /// base account pools every live curve's collected base, so a graduation that reached past
    /// its own would be taking from a curve that is still trading. It is pushed rather than
    /// approved for exactly this reason, and this is the check that it stays inside the line.
    function test_a_graduation_cannot_reach_into_another_live_curves_base() public {
        address other = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(bob, other, 3 ether);
        uint256 otherRaise = pad.getLaunch(other).realBase;
        assertGt(otherRaise, 0, "the second curve really is holding base at the pad");

        address token = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "the first one graduated");

        assertEq(pad.getLaunch(other).realBase, otherRaise, "the live curve's accounting is untouched");
        assertGe(weth.balanceOf(address(pad)), otherRaise, "and the pad still holds the base backing it");

        // ...and it can still be sold back out, which is the only proof that matters.
        vm.startPrank(bob);
        IERC20(other).approve(address(pad), type(uint256).max);
        uint256 back = pad.sell(other, IERC20(other).balanceOf(bob), 0, DL);
        vm.stopPrank();
        assertGt(back, 0, "the untouched curve still pays its sellers");
    }

    function _quoteReserve(address token, address pair) internal view returns (uint256 q) {
        (q,) = _reserves(token, pair);
    }

    function _tokenReserve(address token, address pair) internal view returns (uint256 t) {
        (, t) = _reserves(token, pair);
    }

    /// EXPOSURE 3, the cheap half: a DUST first mint. LP is fungible, so once anybody holds LP
    /// the pair's `mint` pays us `min(...)` and donates the non-binding leg's excess to every
    /// holder pro rata. At dust scale the incumbent is diluted to nothing and the price still
    /// lands exactly where it was always going to.
    function test_a_dust_first_mint_by_a_griefer_is_diluted_and_the_price_still_lands() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // A wild price: 1e-6 quote against 1e-9 of a token, i.e. ~1000x over the graduation
        // price, and it costs the griefer essentially nothing to set.
        _hostileMint(token, pair, 1e12, 1e9);
        uint256 stolenLp = MockV2Pair(pair).balanceOf(griefer);
        assertGt(stolenLp, 0, "the griefer really did mint the first LP and set the price");

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);

        // Their share of the finished pool, in bps. Diluted to nothing by the real mint.
        uint256 shareBps = (stolenLp * 10000) / MockV2Pair(pair).totalSupply();
        console2.log("griefer LP share of the graduated pool, bps:", shareBps);
        assertEq(shareBps, 0, "a dust incumbent ends with under a basis point of the pool");
    }

    /// EXPOSURE 3, the expensive half. A REAL incumbent at a wrong price collects the
    /// difference between the two legs when a naive graduation tops the pair up to the
    /// deterministic ratio - roughly 12% of an 8-base raise for a 1-quote-against-1-token
    /// mint. There is no second venue to walk to the way `PoolSnapper.pickVenue` walks fee
    /// tiers, because a v2 factory has exactly one pair per asset pair.
    ///
    /// It used to be REFUSED, which meant a griefer could deny a launch its graduation. It is
    /// now ARBITRAGED: `CurveGraduator.rebalance` trades the pair back onto the deterministic
    /// ratio before minting, which is a thing v2 permits and v3 does not (one constant-product
    /// curve, no ranges, so every wei crosses in the launch's favour and only the marginal one
    /// at `gradSqrt`). Three statements, and the second is the one that says the fix is a fix
    /// rather than a surrender:
    ///
    ///   1. the launch graduates, at the deterministic price, with a griefer sitting in it;
    ///   2. the griefer ends with essentially none of the finished pool - they were diluted by
    ///      the trade, not by generosity - and is out roughly the base they parked;
    ///   3. and the launch is RICHER for it: the base it took off them comes back to the pad.
    function test_a_funded_hostile_first_mint_is_arbitraged_rather_than_paid_or_refused() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // 1 quote against 1 token: 25,000,000x over the graduation price.
        _hostileMint(token, pair, 1 ether, 1 ether);
        uint256 stolenLp = MockV2Pair(pair).balanceOf(griefer);
        assertGt(stolenLp, 0, "the griefer really did set the price with the first mint");

        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "the launch graduated THROUGH the incumbent");
        _assertDeterministic(token, pair);

        // What their 1 base bought them. The old code paid this position ~12% of the raise.
        uint256 shareBps = (stolenLp * 10000) / MockV2Pair(pair).totalSupply();
        console2.log("hostile incumbent's share of the graduated pool, bps:", shareBps);
        assertEq(shareBps, 0, "a funded hostile mint ends under a basis point of the pool");

        // And their base did not evaporate - the graduation took it. It is not in the pair
        // (the pair holds exactly the deterministic reserves) and it is not with the griefer.
        (uint256 rQ,) = _reserves(token, pair);
        assertApproxEqRel(rQ, pad.GRAD_BASE_TARGET(), 0.001e18, "the pair holds the raise, not the raise plus a base");
        assertEq(weth.balanceOf(griefer), 0, "the griefer did not get their base back");
        assertEq(weth.balanceOf(address(grad)), 0, "and it is not stuck on the graduator");
    }

    /// THE CHEAPEST KNOWN BLOCK, PRICED. Parking (1 gwei of quote, 8.05e24 token wei bought
    /// for 0.05 base off the launch's own curve) used to make every graduating buy revert
    /// `Incumbent`, taking the buyer's whole transaction with it - a denial of service on the
    /// product's central mechanic for about a gwei.
    ///
    /// The same park now graduates, and the numbers are the point: the snap buys the griefer's
    /// whole token stack for a rounding error, so the ammunition they bought at the bottom of
    /// the curve is DESTROYED (the launch cannot fit it in the deterministic ratio, so it
    /// burns) rather than returned to them when they unwind.
    function test_the_cheapest_known_block_no_longer_blocks_anything() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // Exactly the shape the sweep found: a gwei of quote against curve-bought token.
        _buyCurve(griefer, token, 0.05 ether);
        uint256 ammo = IERC20(token).balanceOf(griefer);
        assertGt(ammo, 8e24, "0.05 base at the bottom of the curve really is this many tokens");
        _fundWeth(griefer, 1e9);
        vm.startPrank(griefer);
        weth.transfer(pair, 1e9);
        IERC20(token).transfer(pair, ammo);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();

        uint256 burnedBefore = IERC20(token).balanceOf(DEAD);
        _buyCurve(alice, token, 10 ether);

        assertTrue(pad.getLaunch(token).graduated, "a gwei no longer blocks a graduation");
        _assertDeterministic(token, pair);
        assertEq((MockV2Pair(pair).balanceOf(griefer) * 10000) / MockV2Pair(pair).totalSupply(), 0, "diluted");
        // Their stack did not come back to them and it is not in the pool: it was burned.
        assertGt(IERC20(token).balanceOf(DEAD) - burnedBefore, 8e24, "the parked ammunition was destroyed");
        assertEq(IERC20(token).balanceOf(griefer), 0, "and none of it is back in their hands");
    }

    /// THE OTHER SHAPE, and the one the shipped comment was wrong about. A quote-heavy park
    /// (9 base against 1 wei of token) refused with `Unreachable`, and the claim that "the
    /// block clears the moment the incumbent withdraws" was FALSE for it: `burn` pays
    /// `liquidity * balance / totalSupply` on each leg and reverts INSUFFICIENT_LIQUIDITY_
    /// BURNED when either rounds to zero, which a 1-wei leg always does. The incumbent could
    /// not leave even if they wanted to, so nor could the launch.
    ///
    /// Both halves are asserted here: that the withdrawal really is impossible, and that it
    /// no longer matters.
    function test_a_quote_heavy_park_the_incumbent_cannot_even_withdraw_is_snapped_through() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _hostileMint(token, pair, 9 ether, 1); // 9 base against ONE WEI of token

        // The claim that used to stand in for a defence, tested.
        vm.startPrank(griefer);
        MockV2Pair(pair).transfer(pair, MockV2Pair(pair).balanceOf(griefer));
        vm.expectRevert(bytes("UniswapV2: INSUFFICIENT_LIQUIDITY_BURNED"));
        MockV2Pair(pair).burn(griefer);
        vm.stopPrank();

        // This is the only curve on this pad, so everything the pad holds at the end is this
        // launch's raise plus whatever the graduation handed back - never someone else's.
        uint256 platformBefore = weth.balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated over a park that could not be withdrawn");
        _assertDeterministic(token, pair);

        // The 9 base the griefer could not take out went to the launch, not to them. The pool
        // is fixed at the deterministic size, so the surplus cannot go into it - it is protocol
        // revenue and it LEAVES. This assertion used to read "the parked base came back to the
        // pad", which is where the money was frozen: nothing credited it to a launch, the
        // graduated launch's `sell` reverts NotCurve, and no other curve could reach it.
        (uint256 rQ,) = _reserves(token, pair);
        assertApproxEqRel(rQ, pad.GRAD_BASE_TARGET(), 0.001e18, "the pair still opens on the raise alone");
        uint256 toPlatform = weth.balanceOf(feeRecipient) - platformBefore;
        console2.log("base the snap took off the park, paid to the platform:", toPlatform);
        assertGt(toPlatform, 8.9 ether, "the parked base became protocol revenue");
        _assertPadBooksBalance("and the pad kept nothing it cannot account for");
        assertEq(weth.balanceOf(address(grad)), 0, "nothing stuck to the graduator");
        assertEq(weth.balanceOf(griefer), 0, "and the griefer got none of it");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  3b. WHAT THE SNAP WINS HAS AN OWNER
    // ─────────────────────────────────────────────────────────────────────────

    /// THE HOLE THE SNAP OPENED, AND ITS FLOOR. Teaching graduation to arbitrage a parked
    /// position instead of refusing it made the parks REACHABLE - they used to bounce off
    /// `Incumbent` and the money was never taken in the first place - and the arbitrage's
    /// winnings then had nowhere to go. `migrate` handed whatever the deterministic ratio
    /// could not absorb back to the pad as a loose ERC-20 balance, credited to no launch. It
    /// was not recoverable by anything: the graduated launch's `sell` reverts `NotCurve`, and
    /// another live curve's `_curveSell` is capped at its own `realBase`. Measured against an
    /// 8 base raise it was up to 4.2x the raise, not the "rounding residue" the comment on it
    /// claimed, and the v3 path it claimed parity with does not leave its surplus behind at
    /// all (`Launchpad._sink` mints it single-sided and burns it).
    ///
    /// THE INVARIANT THIS ASSERTS is not "the pad is empty" - it is that the pad's quote
    /// account equals, TO THE WEI, what the still-live curves are collectively owed. A
    /// neighbouring curve is kept trading throughout for exactly that reason: an equality
    /// against zero would be satisfied by a graduator that swept the whole account, which is
    /// the opposite failure and a far worse one. It is checked in both directions.
    ///
    /// WHERE IT GOES is `surplusTo`, the pad's own immutable `feeRecipient`, and the argument
    /// for that is in `CurveGraduator`'s header. The two assertions that carry it here are that
    /// the launch is made whole FIRST (the pool always ends holding at least the entire raise,
    /// at every park size, so the surplus is never money the launch was owed) and that the
    /// surplus really is the size of the park rather than a rounding tail.
    function test_the_pad_holds_no_unattributed_quote_after_a_graduation() public {
        address neighbour = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(bob, neighbour, 3 ether);
        uint256 neighbourRaise = pad.getLaunch(neighbour).realBase;
        assertGt(neighbourRaise, 0, "the neighbour really is holding base at the pad");

        // The table from the report, wei for wei.
        _surplusCase(1 ether);
        _surplusCase(4 ether);
        _surplusCase(12 ether);
        _surplusCase(24 ether);
        _surplusCase(34 ether);

        // The equality above says the neighbour's credit is still there. This says the credit
        // is still MONEY: it can be sold back out in full, after five graduations paid five
        // surpluses out of the same pooled account.
        assertEq(pad.getLaunch(neighbour).realBase, neighbourRaise, "the live curve's accounting is untouched");
        vm.startPrank(bob);
        IERC20(neighbour).approve(address(pad), type(uint256).max);
        uint256 back = pad.sell(neighbour, IERC20(neighbour).balanceOf(bob), 0, DL);
        vm.stopPrank();
        assertGt(back, 2.9 ether, "the untouched curve still pays its seller out in full");
    }

    /// @dev One park, one launch, one full accounting of the quote that passed through it.
    ///
    /// The park is the quote-heavy shape (a big quote leg against ONE WEI of token), because
    /// that is the shape that maximises the surplus: the deterministic ratio is bounded by the
    /// TOKEN side, so quote is what it cannot absorb.
    function _surplusCase(uint256 parkQuote) internal {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _buyCurve(griefer, token, 0.01 ether);
        _fundWeth(griefer, parkQuote);
        vm.startPrank(griefer);
        weth.transfer(pair, parkQuote);
        IERC20(token).transfer(pair, 1);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();
        assertGt(MockV2Pair(pair).balanceOf(griefer), 0, "the park did not take - fix the test, not the code");

        uint256 platformBefore = weth.balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);

        // It MIGRATED. Not "the flag is set" - `_graduateV2` restores the flag on a deferral,
        // but a graduator that quietly kept the legs would still leave an empty locker.
        assertTrue(pad.getLaunch(token).graduated, "a park refused a graduation");
        assertGt(MockV2Pair(pair).balanceOf(address(grad.locker())), 0, "no LP reached the locker");
        _assertDeterministic(token, pair);

        // THE LAUNCH IS MADE WHOLE FIRST. `k` is the min over the COMBINED holdings of the
        // graduator and the pair, and the graduator is pushed the entire raise, so the pool's
        // quote reserve is at or above the whole raise for every park - which is what licenses
        // calling the remainder somebody else's money.
        (uint256 rQ,) = _reserves(token, pair);
        assertGe(rQ, pad.GRAD_BASE_TARGET(), "the pool did not take the whole raise first");

        // Conservation, in one line: the graduator was pushed `realBase` and the pair was
        // holding `parkQuote`; whatever the pool did not end up with is the surplus.
        uint256 raise = pad.getLaunch(token).realBase;
        uint256 surplus = raise + parkQuote - rQ;
        console2.log("park / surplus / % of the raise:", parkQuote, surplus, (surplus * 100) / raise);
        assertGt(surplus, (parkQuote * 9) / 10, "the surplus is the park, not a rounding tail");

        // 1. IT IS NOT AT THE PAD. Both directions, against the live curves' credit.
        _assertPadBooksBalance("the pad is holding quote no launch can claim");
        // 2. IT IS NOT ON THE GRADUATOR EITHER, which is the other place it could hide.
        assertEq(weth.balanceOf(address(grad)), 0, "the graduator kept the surplus");
        // 3. IT REACHED THE PLATFORM. Two-sided: the only other quote the platform can have
        // gained across this buy is the curve trade fee on the buy itself, which is bounded by
        // `tradeFeeBps` of what alice sent. Anything paid anywhere else - burned, refunded to
        // the parker, left behind - lands under the floor.
        uint256 gained = weth.balanceOf(feeRecipient) - platformBefore;
        assertGe(gained, surplus, "the platform did not receive the surplus");
        assertLe(gained, surplus + (10 ether * uint256(pad.tradeFeeBps())) / 10000, "the platform received more than the surplus plus the trade fee");
        // 4. AND THE PARKER DID NOT GET IT BACK, which is the disposition that would have
        // refunded the attack the snap exists to take.
        assertEq(weth.balanceOf(griefer), 0, "the parker was refunded");
    }

    /// THE SWEEP, WHICH IS THE ACTUAL CLAIM. One cleared shape is an anecdote. This runs a
    /// fresh launch under each of six parks - the cheapest known block, dust, a symmetric
    /// mint, the quote-heavy park that could not be withdrawn, and two genuinely funded
    /// positions - and asserts the same three things about every one of them. Five of these
    /// six refused before.
    ///
    /// The third assertion is the one that keeps the fix honest, because "graduates" on its
    /// own could be bought by paying the incumbent off: AN INCUMBENT NEVER ENDS AHEAD.
    /// Their LP is valued at the deterministic price, against what the same two legs were
    /// worth at that price when they parked them.
    function test_a_sweep_of_incumbent_parks_graduates_at_every_one_and_pays_none_of_them() public {
        _sweepCase(1e9, 0.05 ether, 10000); // the cheapest known block: a gwei of quote
        _sweepCase(1e12, 0.01 ether, 1); // dust on both sides
        _sweepCase(1 ether, 0.01 ether, 10000); // 1 base against a whole curve position
        _sweepCase(9 ether, 0.01 ether, 0); // quote-heavy: 9 base against ONE WEI of token
        _sweepCase(0.5 ether, 0.1 ether, 10000); // a real position, token-heavy
        _sweepCase(3 ether, 0.25 ether, 10000); // a large position on both legs
    }

    /// @dev One park, one launch. `curveSpend` buys the ammunition off the launch's own curve
    /// (the only source of the token before graduation) and `tokenBps` is how much of it goes
    /// into the park - 0 means the one-wei leg.
    function _sweepCase(uint256 quoteIn, uint256 curveSpend, uint256 tokenBps) internal {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _buyCurve(griefer, token, curveSpend);
        uint256 held = IERC20(token).balanceOf(griefer);
        uint256 tokenIn = tokenBps == 0 ? 1 : (held * tokenBps) / 10000;
        _fundWeth(griefer, quoteIn);
        vm.startPrank(griefer);
        weth.transfer(pair, quoteIn);
        IERC20(token).transfer(pair, tokenIn);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();
        uint256 parkedLp = MockV2Pair(pair).balanceOf(griefer);
        assertGt(parkedLp, 0, "the park did not take - fix the test, not the code");

        uint256 platformBefore = weth.balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);

        // 1. IT MIGRATED - and that is a stronger statement than the flag. `_graduateV2`
        // reports a deferral by putting `graduated` back to false, so the flag alone would
        // catch a graduator that refuses every park; it would NOT catch one that goes through
        // the motions and keeps the legs, because nothing else here reads a balance the
        // migration is responsible for. So the LP is checked where the launch said to put it.
        // Everything below this line prices a migration that happened; this is the line that
        // says one did.
        assertTrue(pad.getLaunch(token).graduated, "a park refused a graduation");
        assertGt(MockV2Pair(pair).balanceOf(address(grad.locker())), 0, "no LP reached the locker");
        assertEq(MockV2Pair(pair).balanceOf(address(grad)), 0, "the graduator kept LP for itself");
        assertEq(weth.balanceOf(address(grad)), 0, "the graduator kept quote");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "the graduator kept token");
        // 1b. and every wei of quote it did not use has an owner: the pad's account is exactly
        // what the live curves are owed, and the rest reached the platform (see
        // `test_the_pad_holds_no_unattributed_quote_after_a_graduation`).
        _assertPadBooksBalance("a park left quote at the pad that no launch can claim");
        assertGe(weth.balanceOf(feeRecipient), platformBefore, "the platform's balance went backwards");

        // 2. on the deterministic price.
        _assertDeterministic(token, pair);
        (uint256 rQ,) = _reserves(token, pair);
        // The pool is never SMALLER than the launch alone would have made it: a swap moves
        // value between the graduator and the pair without creating or destroying either leg,
        // so the mint size the snap starts from is the one it would have had anyway.
        assertGe(rQ, pad.GRAD_BASE_TARGET(), "the snap shrank the graduated pool");

        // 3. THE INCUMBENT IS NOT AHEAD. Both sides valued at the deterministic price, where
        // GRAD_LP_SUPPLY of token IS GRAD_BASE_TARGET of quote.
        uint256 parkedValue = quoteIn + (tokenIn * pad.GRAD_BASE_TARGET()) / GRAD_LP_SUPPLY;
        uint256 finalValue = (2 * rQ * parkedLp) / MockV2Pair(pair).totalSupply();
        console2.log("park in / out (quote at gradSqrt):", parkedValue, finalValue);
        assertLe(finalValue, parkedValue, "the graduation paid the incumbent");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  3c. WHAT "THE LP IS LOCKED" ACTUALLY COVERS
    // ─────────────────────────────────────────────────────────────────────────

    /// THE ONE PARK THE SNAP CANNOT TOUCH, AND THE CLAIM IT BREAKS.
    ///
    /// Every other shape in this file is a MISPRICING, and a mispricing is an arbitrage the
    /// graduation takes. A park placed EXACTLY on the deterministic ratio is not mispriced, so
    /// there is nothing to take: `rebalance` returns on `lhs == rhs` before it trades, and
    /// `_incumbent` measures `given == back` to the wei and lets it through. The parker walks
    /// out of the graduation still holding their position - and on a v2 pair that position is
    /// a share of the SAME pool the launch page calls locked.
    ///
    /// Priced here rather than argued: 8 base of quote beside 2e8 token bought off the FRONT of
    /// the curve (where it is cheapest), total outlay about 8.5 base, buys 4,999 bps of the
    /// finished LP, withdrawable the moment the migration lands. The launch is not robbed - it
    /// put 16 base of value in and its locked position is worth 16 base out - but "the pool
    /// cannot be pulled" is false, and that is the single most load-bearing sentence this
    /// product says.
    ///
    /// IT IS NOT FIXED BY REFUSING, and that is a decision rather than a shrug. A share cap on
    /// the incumbent would be a permanent denial of service: an on-ratio park is by
    /// construction the one shape no snap clears and no passing arbitrageur wants to clear, so
    /// 8.5 base would buy a launch that can never migrate, for ever, with its buyers already
    /// in. Losing the launch AND the promise is strictly worse than keeping the launch and
    /// qualifying the promise. So the promise is qualified, and the number behind it is
    /// published on-chain by `lockedLpBps` and in the `Migrated` event, which is what the last
    /// two assertions here are for: an app that says "LP locked" flat is now choosing not to
    /// read a number that is sitting in front of it.
    function test_an_on_ratio_park_dilutes_the_lock_and_the_contract_says_so() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // The exact curve cost of the first 2e8 tokens: the curve opens at (2 base : 1e9
        // token), so k/(1e27 - 2e26) - 2e18 = 0.5 base, grossed up for the trade fee.
        uint256 want = GRAD_LP_SUPPLY;
        uint256 spend = (0.5 ether * 10000) / (10000 - uint256(pad.tradeFeeBps())) + 2;
        _fundWeth(griefer, spend);
        vm.startPrank(griefer);
        weth.approve(address(pad), type(uint256).max);
        pad.buy(token, spend, 0, DL);
        vm.stopPrank();
        assertGe(IERC20(token).balanceOf(griefer), want, "the front of the curve really is this cheap");

        // EXACTLY on the ratio: the lattice is (GRAD_BASE_TARGET : GRAD_LP_SUPPLY) reduced,
        // so `want` token against `onRatio` quote sits on the ray with nothing left over.
        uint256 onRatio = (want * pad.GRAD_BASE_TARGET()) / GRAD_LP_SUPPLY;
        assertEq(onRatio * GRAD_LP_SUPPLY, want * pad.GRAD_BASE_TARGET(), "the park is not on the ray - fix the test");
        _fundWeth(griefer, onRatio);
        vm.startPrank(griefer);
        weth.transfer(pair, onRatio);
        IERC20(token).transfer(pair, want);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();
        uint256 parkedLp = MockV2Pair(pair).balanceOf(griefer);
        console2.log("on-ratio park: outlay wei / LP", spend + onRatio, parkedLp);

        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "an on-ratio park graduates - it is not a block");
        _assertDeterministic(token, pair);
        _assertPadBooksBalance("an on-ratio park left unattributed quote at the pad");

        // THE HALF THAT IS TRUE: the launch's own liquidity is locked in full. Its position is
        // worth the entire raise plus the entire reserved supply, priced at gradSqrt.
        (uint256 rQ,) = _reserves(token, pair);
        uint256 lockedLp = MockV2Pair(pair).balanceOf(address(grad.locker()));
        uint256 lockedValue = (2 * rQ * lockedLp) / MockV2Pair(pair).totalSupply();
        assertApproxEqRel(lockedValue, 2 * pad.GRAD_BASE_TARGET(), 0.001e18, "the launch's own liquidity is short");

        // THE HALF THAT IS NOT: the parker owns the rest of the pool and can take it.
        uint256 theirBps = (parkedLp * 10000) / MockV2Pair(pair).totalSupply();
        console2.log("parker's share of the 'locked' pool, bps:", theirBps);
        assertGt(theirBps, 4900, "the on-ratio park really does hold about half the LP");

        // THE CONTRACT SAYS SO, before anybody pulls anything. This is the number a launch page
        // has to read before it prints the word "locked".
        uint256 reported = grad.lockedLpBps(token);
        console2.log("lockedLpBps:", reported);
        assertLt(reported, 5200, "lockedLpBps claims a lock the pair does not have");
        assertApproxEqAbs(reported + theirBps, 10000, 2, "lockedLpBps and the parker do not add up to the pool");

        // AND THEY REALLY CAN PULL IT. Half the pool leaves; the launch's own 8 base stays.
        uint256 hadQuote = weth.balanceOf(griefer);
        vm.startPrank(griefer);
        MockV2Pair(pair).transfer(pair, parkedLp);
        MockV2Pair(pair).burn(griefer);
        vm.stopPrank();
        assertGt(weth.balanceOf(griefer) - hadQuote, (onRatio * 99) / 100, "the parker could not withdraw after all");
        (uint256 rQAfter,) = _reserves(token, pair);
        console2.log("pool quote before / after the parker's exit:", rQ, rQAfter);
        assertGe(rQAfter, pad.GRAD_BASE_TARGET(), "the parker's exit reached into the launch's own liquidity");
        // The published number tracks it down, live, rather than freezing at migration time.
        assertGe(grad.lockedLpBps(token), 9990, "lockedLpBps did not follow the withdrawal");
    }

    /// THE ORDINARY LAUNCH, WHICH IS WHAT THE NUMBER HAS TO SAY WHEN NOBODY INTERFERED.
    /// `lockedLpBps` is only worth reading if it can distinguish the two cases, and a view that
    /// returned "diluted" for every launch would be as useless as one that returned "locked".
    /// Both dispositions are checked, because BURN and LOCK put the LP at different addresses
    /// and a view that counted only one of them would quietly under-report half the product.
    function test_an_uncontested_graduation_locks_the_whole_pool_and_says_so() public {
        assertEq(grad.lockedLpBps(address(0xdead)), 0, "a token with no pair is not 'locked'");

        address locked = _launch(0, Launchpad.LpMode.LOCK);
        assertEq(grad.lockedLpBps(locked), 0, "a curve that has not graduated has no pool to lock");
        _buyCurve(alice, locked, 10 ether);
        assertTrue(pad.getLaunch(locked).graduated, "graduated");
        assertEq(grad.lockedLpBps(locked), 10000, "an uncontested LOCK graduation is 100% beyond reach");

        address burned = _launch(0, Launchpad.LpMode.BURN);
        _buyCurve(bob, burned, 10 ether);
        assertTrue(pad.getLaunch(burned).graduated, "graduated");
        assertEq(grad.lockedLpBps(burned), 10000, "an uncontested BURN graduation is 100% beyond reach");

        // And it falls when the timelock runs out and the creator takes their position, which
        // is the other half of "read it live rather than at migration time".
        address pair = pad.getLaunch(locked).pool;
        V2LpLocker lk = grad.locker();
        vm.warp(block.timestamp + 400 days);
        vm.prank(creator);
        lk.unlock(locked);
        assertGt(MockV2Pair(pair).balanceOf(creator), 0, "the creator got their LP");
        assertLt(grad.lockedLpBps(locked), 100, "an expired lock still reports as locked");
    }

    /// THE ONE SHAPE THAT PROFITS, PRICED. Every park in the sweep above ends behind, and it
    /// would be easy to stop there and call the snap free. It is not free, and the leak has a
    /// name: the pair keeps its swap fee on whatever we send it, and that fee is FIRST-order
    /// in how far off the ratio the park is, while the arbitrage we take off them is SECOND-
    /// order. So there is a narrow window - a whisker off the ratio, where the trade is tiny
    /// but the fee still lands - in which an incumbent ends ahead.
    ///
    /// The window is swept rather than sampled, so "0.3% is the worst case" is a measurement
    /// and not an assertion: the profit peaks where the fee's linear term and the arbitrage's
    /// quadratic one balance, which for a 30-bps venue is a 30-bps mispricing, and it is gone
    /// by a few times that. What every point has in common is the SIZE: single-digit-to-low-
    /// tens of parts per million of the attacker's own capital, which is not a business. The
    /// window is bounded on the other axis too - past the affordability line in `rebalance`'s
    /// header there is no swap at all, so there is no fee to collect.
    function test_a_whale_parked_a_whisker_off_the_ratio_collects_only_the_swap_fee() public {
        _whaleCase(5); // 0.05% over the deterministic price
        _whaleCase(30); // 0.30%
        _whaleCase(60); // 0.60% - THE PEAK, found by bisecting this same sweep
        _whaleCase(100); // 1.00%
        _whaleCase(300); // 3.00% - past the window; the arbitrage has taken over
        _whaleCase(1000); // 10.0% - they lose outright
    }

    /// @dev Park a position the size of the whole raise, `overBps` above the deterministic
    /// price, and price the incumbent's round trip in quote at that same price.
    function _whaleCase(uint256 overBps) internal {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _buyCurve(griefer, token, 0.25 ether);
        uint256 tokenIn = IERC20(token).balanceOf(griefer);
        uint256 onRatio = (tokenIn * pad.GRAD_BASE_TARGET()) / GRAD_LP_SUPPLY;
        uint256 quoteIn = (onRatio * (10000 + overBps)) / 10000;
        _fundWeth(griefer, quoteIn);
        vm.startPrank(griefer);
        weth.transfer(pair, quoteIn);
        IERC20(token).transfer(pair, tokenIn);
        MockV2Pair(pair).mint(griefer);
        vm.stopPrank();
        uint256 parkedLp = MockV2Pair(pair).balanceOf(griefer);

        _buyCurve(alice, token, 10 ether);
        // The same "it MIGRATED" pair as the sweep: the flag, and then the LP where the launch
        // said to put it, so a graduator that pockets the legs cannot pass by pricing nothing.
        assertTrue(pad.getLaunch(token).graduated, "a near-ratio whale does not block anything");
        assertGt(MockV2Pair(pair).balanceOf(address(grad.locker())), 0, "no LP reached the locker");
        assertEq(MockV2Pair(pair).balanceOf(address(grad)), 0, "the graduator kept LP for itself");
        _assertPadBooksBalance("a whale's park left quote at the pad that no launch can claim");
        _assertDeterministic(token, pair);

        (uint256 rQ,) = _reserves(token, pair);
        uint256 parkedValue = quoteIn + onRatio;
        uint256 finalValue = (2 * rQ * parkedLp) / MockV2Pair(pair).totalSupply();
        uint256 gain = finalValue > parkedValue ? finalValue - parkedValue : 0;
        // In PPM of their own capital, because in bps of the raise it rounds to zero and a
        // number that always prints 0 is not evidence of anything.
        console2.log("park bps over / net gain wei / ppm of their capital:", overBps, gain);
        console2.log("   ppm:", (gain * 1_000_000) / parkedValue);

        // Two ceilings, each with about 5x the measured headroom. The peak is 3.99e13 wei at
        // a 60-bps mispricing: 4 ppm of the attacker's own capital, 0.0005% of the raise. It
        // was 4.49e14 (50 ppm) before `migrate` tried the tight fee before the loose one, and
        // that is the whole reason it does.
        assertLt(gain, parkedValue / 50_000, "the fee window pays more than 20 ppm of the parked capital");
        assertLt(gain, pad.GRAD_BASE_TARGET() / 50_000, "and more than 20 ppm of the raise it is taken out of");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  4. THE DETERMINISTIC-PRICE INVARIANT IS ENFORCED ON THE RESULT
    // ─────────────────────────────────────────────────────────────────────────

    /// FIRST LINE: the mis-wiring never gets to have launches under it.
    ///
    /// `gradTokenSupply` is a constructor argument because `GRAD_LP_SUPPLY` is internal on the
    /// pad, and a constructor argument is a thing a deploy script gets wrong. A graduator built
    /// on the wrong one is entirely self-consistent - it claims pairs, launches open, buyers
    /// fill the curve - and then the first graduation mints at a price the launch never
    /// published and reverts, and so does every graduation after it, for ever, with the buyers
    /// already in and nothing minted. Re-wiring afterwards does not help: the venue is pinned
    /// per launch at the moment the launch opened. So it is refused at WIRING time, which is
    /// the last moment at which refusing it costs nobody anything.
    function test_a_graduator_built_on_the_wrong_ratio_is_refused_at_wiring() public {
        address good = address(grad);

        CurveGraduator half = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY / 2, platformOwner);
        vm.expectRevert(Launchpad.Cfg.selector);
        pad.setGraduator(address(half));

        // A factor the other way, and one that is not a factor at all, so the check is testing
        // the ratio rather than a magnitude.
        CurveGraduator dbl = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY * 2, platformOwner);
        vm.expectRevert(Launchpad.Cfg.selector);
        pad.setGraduator(address(dbl));
        CurveGraduator odd = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY + 1, platformOwner);
        vm.expectRevert(Launchpad.Cfg.selector);
        pad.setGraduator(address(odd));

        // Numbers big enough to overflow the cross-multiplication are refused too. The revert
        // is a panic rather than Cfg, which is the same answer spelled differently - what must
        // never happen is that it passes.
        CurveGraduator huge =
            new CurveGraduator(address(pad), address(v2factory), type(uint256).max, platformOwner);
        vm.expectRevert();
        pad.setGraduator(address(huge));

        assertEq(pad.graduator(), good, "not one of them was wired");

        // The right one still passes, and the check is not merely rejecting everything.
        pad.setGraduator(address(0));
        pad.setGraduator(good);
        assertEq(pad.graduator(), good, "the correctly-built graduator is still accepted");
        assertTrue(grad.agreesWithRatio(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY), "and says so itself");
    }

    /// SECOND LINE, and it is still the one that matters. The wiring check is a check on an
    /// ARGUMENT; this is a check on the RESULT - what the pair ends holding, re-encoded through
    /// the pad's own price encoder. It is the test that dies if that assertion is deleted: a
    /// graduator on a ratio that disagrees with the pad's mints a perfectly self-consistent
    /// pool at a price the launch never published, and every other assertion in this file
    /// still passes.
    ///
    /// Driven by pranking as the pad, because the setter now refuses to wire this graduator at
    /// all - which is the point of the test above and exactly why the backstop needs its own.
    ///
    /// What "refuses" means changed with F2 and the change is visible here: `graduate` REPORTS
    /// rather than reverts, so the assertion is now on the three things that make a refusal a
    /// refusal - nothing was minted, nothing was kept, and the caller was told. A revert would
    /// have proved only the first two, and it is exactly the revert that used to land on an
    /// innocent buyer's transaction.
    function test_the_deterministic_price_assertion_still_backstops_a_wrong_lattice() public {
        CurveGraduator wrong = new CurveGraduator(address(pad), address(v2factory), GRAD_LP_SUPPLY / 2, platformOwner);
        address token = _launch(0, Launchpad.LpMode.LOCK); // opened under the CORRECT graduator
        address pair = pad.getLaunch(token).pool;
        uint160 target = _gradSqrt(token);

        // A REAL RAISE FIRST, and it is not decoration. `_graduateV2` pushes exactly
        // `L.realBase`, and the refusal path pays exactly that number back - so a hand-dealt
        // push against a curve NOBODY HAS BOUGHT is a fixture the pad cannot produce, and a
        // test built on it would be asserting about a state that does not exist. Under 8 quote,
        // so this curve does not graduate through the CORRECT graduator on the way in.
        _buyCurve(alice, token, 4 ether);
        uint256 raise = pad.getLaunch(token).realBase;
        assertGt(raise, 0, "the fixture raised nothing - there is no push to return");
        assertFalse(pad.getLaunch(token).graduated, "the fixture graduated itself before the test began");

        // Push the two legs the way `_graduateV2` does: the quote it collected, and the supply
        // the launch reserved for its pool. The quote is dealt rather than moved off the pad
        // so the pad's own credit for this launch stays intact and the deltas below are clean.
        deal(address(weth), address(wrong), raise);
        vm.prank(address(pad));
        IERC20(token).transfer(address(wrong), GRAD_LP_SUPPLY);
        uint256 padQuote = weth.balanceOf(address(pad));
        uint256 padToken = IERC20(token).balanceOf(address(pad));

        vm.prank(address(pad));
        (bool ok, uint256 q, uint256 t) = wrong.graduate(token, pair, target, creator, 0);

        assertFalse(ok, "a lattice that disagrees with the pad's must not mint");
        assertEq(q + t, 0, "and must not report having used anything");
        assertEq(MockV2Pair(pair).totalSupply(), 0, "the pair was never minted into");
        // Both legs came straight back, to the wei. This is what lets the pad put the launch
        // back exactly as it found it instead of stranding a raise inside a graduator.
        assertEq(weth.balanceOf(address(wrong)), 0, "the graduator kept no quote");
        assertEq(IERC20(token).balanceOf(address(wrong)), 0, "nor any token");
        assertEq(weth.balanceOf(address(pad)) - padQuote, raise, "the quote leg is back at the pad");
        assertEq(IERC20(token).balanceOf(address(pad)) - padToken, GRAD_LP_SUPPLY, "and so is the token leg");
    }

    /// The two try/catch frames are frames, not doors. Only the pad reaches `graduate`, and
    /// only `graduate` reaches the two functions it wraps - so a griefer cannot drive a
    /// migration, and cannot make the graduator trade against a pair on its own account.
    function test_the_try_catch_frames_are_not_a_public_entry_point() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        uint160 target = _gradSqrt(token);

        vm.startPrank(griefer);
        vm.expectRevert(CurveGraduator.NotSelf.selector);
        grad.migrate(token, pair, target, griefer, 0);
        vm.expectRevert(CurveGraduator.NotSelf.selector);
        grad.rebalance(token, pair, true, 30);
        vm.stopPrank();

        // Not even the pad, which is the only caller of the wrapper above them.
        vm.prank(address(pad));
        vm.expectRevert(CurveGraduator.NotSelf.selector);
        grad.rebalance(token, pair, true, 30);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  3b. A MIGRATION THAT CANNOT HAPPEN COSTS NOBODY THEIR TRANSACTION
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev The one poison the snap genuinely cannot reach, built out of the pair's own
    /// permissionless plumbing: donate quote and call `sync()`. `sync` folds a donated balance
    /// into the RESERVES, so `skim` has nothing to take back, and it leaves the pair holding
    /// `(9 base, 0 token)` with no LP minted at all. There is no price to trade against - one
    /// leg is zero - so `rebalance` steps aside, and the mint cannot reach a lattice point at
    /// or above 9 base with only 200M token to pay for it. `Unreachable`, legitimately.
    function _poisonBySync(address pair, uint256 amount) internal {
        _fundWeth(griefer, amount);
        vm.prank(griefer);
        weth.transfer(pair, amount);
        MockV2Pair(pair).sync();
    }

    /// THE HEADLINE OF F2. The old code reverted the migration, and the migration runs inside
    /// `buy`, so the revert landed on whichever buyer's trade happened to fill the curve - and
    /// on every buyer after them, for as long as the poison sat there. That is a denial of
    /// service on the token, not on the launchpad.
    ///
    /// Now the buy settles, the launch is told it did not graduate, and everything a launch
    /// can do while un-graduated it can still do.
    function test_a_migration_that_cannot_happen_defers_instead_of_reverting_the_buy() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _poisonBySync(pair, 9 ether);

        // Funded first and bought explicitly, because `expectEmit` matches the NEXT event and
        // wrapping native emits one of its own.
        _fundWeth(alice, 10 ether);
        vm.startPrank(alice);
        weth.approve(address(pad), type(uint256).max);
        vm.expectEmit(true, false, false, false, address(pad));
        emit Launchpad.GraduationDeferred(token, 0);
        uint256 got = pad.buy(token, 10 ether, 0, DL); // THE buy that fills the curve
        vm.stopPrank();

        assertGt(got, 0, "the buyer whose trade filled the curve still got their tokens");
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertFalse(L.graduated, "and the launch honestly reports that it did not graduate");
        assertEq(L.unlockTime, 0, "the lock timer was rolled back with it");
        assertEq(MockV2Pair(pair).totalSupply(), 0, "nothing was minted into the poisoned pair");
        assertEq(LaunchToken(token).pair(), address(0), "and the tax was not armed on a venue with no liquidity");

        // NOTHING WAS LOST. Both legs are back at the pad, which is what lets the curve carry
        // on: the raise still backs every seller and the reserved supply is still here.
        assertGe(weth.balanceOf(address(pad)), L.realBase, "the raise is still at the pad");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "the graduator kept no token");
        assertEq(weth.balanceOf(address(grad)), 0, "nor any quote");

        // The curve keeps trading for everyone already in it.
        vm.startPrank(alice);
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 back = pad.sell(token, got / 2, 0, DL);
        vm.stopPrank();
        assertGt(back, 0, "sellers are still paid");
        assertGt(_buyCurve(bob, token, 1 ether), 0, "and buyers can still buy");
    }

    /// THE SAME INVARIANT, ON THE OTHER BRANCH. `test_the_pad_holds_no_unattributed_quote…`
    /// proves the pad ends with nothing it cannot account for after a graduation SUCCEEDS. The
    /// refusal path used to be exempt, and the exemption was not theoretical: its catch paid
    /// the pad this contract's ENTIRE quote balance and called the difference a gift, so quote
    /// a third party had donated to the shared graduator was handed to an account that pools
    /// every live curve's raise and reads nothing but that pooled number. Nothing on the pad
    /// can move it afterwards - a graduated launch's `sell` reverts `NotCurve` and a live one's
    /// is capped at its own `realBase`.
    ///
    /// Two things have to hold at once, which is why the assertion is an EQUALITY rather than
    /// a ceiling: the deferred launch's whole raise is still credited to it (or the curve it
    /// keeps trading on is insolvent), and not one wei more is there (or that wei is lost).
    ///
    /// The donation is 7 quote against an 8 quote raise, the size from the report, and it is
    /// made to the GRADUATOR rather than to the pair - a donation to the pair is a different
    /// mechanic entirely, already covered, and `skim` recovers it.
    ///
    /// NOT COVERED, and said out loud rather than left to be assumed: the `owed > bq` clamp in
    /// that catch is unreachable with a conforming ERC-20 and no test exercises it. The pad
    /// pushes exactly `realBase` into a contract holding nothing at rest and the failed
    /// sub-call unwinds every transfer it made, so the balance IS the push, exactly. The clamp
    /// exists for a quote asset that delivers less than it is sent - the pad's constructor
    /// only requires 18 decimals, so a rebasing base is configurable - where without it the
    /// transfer would revert and take down the buy that "a refusal is not a revert" exists to
    /// protect. A mutation that deletes it therefore survives this test, by construction.
    function test_a_refused_graduation_returns_the_push_and_strands_no_donation() public {
        address neighbour = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(bob, neighbour, 3 ether);
        uint256 neighbourRaise = pad.getLaunch(neighbour).realBase;

        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _poisonBySync(pair, 9 ether); // a shape no snap reaches: the migration will refuse

        // The donation. Straight to the graduator, which holds nothing at rest, so this is the
        // whole of what is there before the pad pushes the launch's own legs in.
        _fundWeth(griefer, 7 ether);
        vm.prank(griefer);
        weth.transfer(address(grad), 7 ether);
        assertEq(weth.balanceOf(address(grad)), 7 ether, "the donation did not land");

        uint256 platformBefore = weth.balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertFalse(L.graduated, "the migration was supposed to refuse - fix the test, not the code");
        assertGt(L.realBase, 0, "the deferred launch has no raise to be owed");

        // THE PUSH CAME BACK WHOLE. Asserted through the books rather than as a balance, so it
        // covers the neighbouring curve's credit in the same breath.
        _assertPadBooksBalance("a refusal left the pad holding quote no launch can claim");
        assertEq(weth.balanceOf(address(grad)), 0, "the graduator kept quote of its own");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "the graduator kept token of its own");

        // AND THE DONATION WENT WHERE THE SUCCESS PATH SENDS ITS SURPLUS. Not to the pad, where
        // it would freeze; not to the griefer, who would be refunded their own attack. Bounded
        // on both sides: the only other quote that can reach this address is the curve trade
        // fee on alice's own buy, so anything outside the window is the launch's raise leaking.
        uint256 gained = weth.balanceOf(feeRecipient) - platformBefore;
        assertGe(gained, 7 ether, "the donation did not reach the platform - it stranded at the pad");
        assertLe(gained, 7 ether + _feeCeiling(10 ether), "the platform was paid more than the donation and the fee");

        // The curve carries on, and so does the neighbour: both raises are still real money.
        assertEq(pad.getLaunch(neighbour).realBase, neighbourRaise, "the live neighbour's credit moved");
        vm.startPrank(alice);
        IERC20(token).approve(address(pad), type(uint256).max);
        assertGt(pad.sell(token, IERC20(token).balanceOf(alice) / 2, 0, DL), 0, "the deferred curve cannot pay a seller");
        vm.stopPrank();
        vm.startPrank(bob);
        IERC20(neighbour).approve(address(pad), type(uint256).max);
        assertGt(pad.sell(neighbour, IERC20(neighbour).balanceOf(bob), 0, DL), 0, "the neighbour cannot pay its seller");
        vm.stopPrank();
    }

    /// @dev The most the platform can have collected in trade fee on a buy of `sent`.
    function _feeCeiling(uint256 sent) internal view returns (uint256) {
        return (sent * uint256(pad.tradeFeeBps())) / 10000;
    }

    /// ...and clearing it needs no key, no admin, no cooperation from whoever set it, and
    /// ONE WEI. The poison is a pair whose token leg is zero, so there is no price for the
    /// snap to trade against; give it one - a single wei of the token, `sync`ed into the
    /// reserves the same way the poison was - and the snap takes the whole 9 base off it.
    ///
    /// ATOMIC, through a helper that does both in one call, and that is not decoration. The
    /// griefer can re-poison, so a rescue split across two transactions is one a griefer
    /// front-runs forever. `Launchpad.graduate` being permissionless is exactly what lets the
    /// rescue and the migration share a transaction, which is the same residual - and the same
    /// answer to it - that `PoolSnapper.pickVenue` documents for the v3 venue.
    function test_a_deferred_graduation_is_cleared_by_anyone_in_one_transaction() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _poisonBySync(pair, 9 ether);
        uint256 platformBefore = weth.balanceOf(feeRecipient);
        uint256 got = _buyCurve(alice, token, 10 ether);
        assertFalse(pad.getLaunch(token).graduated, "deferred");
        // A DEFERRAL PAYS THE PLATFORM NO SURPLUS. Both legs have to be back at the pad intact
        // for the retry to be a retry, and `_graduateV2` restores `graduated` on that promise.
        // The only quote that reached the platform is the curve trade fee on alice's own buy,
        // which is bounded by tradeFeeBps of what she sent (and is under it here, because the
        // buy was clamped at the supply cap and the fee on the unspent part was refunded).
        assertLe(
            weth.balanceOf(feeRecipient) - platformBefore,
            (10 ether * uint256(pad.tradeFeeBps())) / 10000,
            "a deferral paid the platform more than the trade fee on the buy"
        );
        _assertPadBooksBalance("the deferred launch's raise is still credited to it, to the wei");

        // Retrying while the poison is still there defers again - a no-op, not a revert.
        pad.graduate(token);
        assertFalse(pad.getLaunch(token).graduated, "still deferred while the poison sits there");

        // The rescue. `bob` has never touched this launch and holds no privileges; alice
        // lends him the one wei of token it takes, off her curve position.
        vm.prank(alice);
        IERC20(token).transfer(bob, 1);
        Rescuer r = new Rescuer();
        vm.startPrank(bob);
        IERC20(token).transfer(address(r), 1);
        r.rescue(address(pad), token, pair);
        vm.stopPrank();

        assertTrue(pad.getLaunch(token).graduated, "cleared, in one transaction, by a caller with no privileges");
        _assertDeterministic(token, pair);
        assertEq(LaunchToken(token).pair(), pair, "and the tax armed on the venue at last");
        assertGt(got, 0, "the original buyer kept their tokens throughout");
        // The 9 base the griefer burned to set the poison did not go back to them, and it did
        // not freeze at the pad either: it is protocol revenue, paid out in the same call that
        // cleared the block.
        assertGt(weth.balanceOf(feeRecipient) - platformBefore, 8.9 ether, "the poison became protocol revenue");
        _assertPadBooksBalance("and the pad holds nothing it cannot account for");
    }

    /// The retry is a WHEN, never a WHAT. It cannot pull a graduation forward, cannot be used
    /// twice, and does not exist for a launch that is not a curve.
    function test_the_permissionless_retry_cannot_force_an_early_graduation() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);

        vm.prank(griefer);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.graduate(token); // nothing raised at all

        _buyCurve(alice, token, 1 ether); // well short of the 8-base target
        vm.prank(griefer);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.graduate(token);

        // A V3LP launch has no curve to graduate, and answers the same way.
        vm.prank(creator);
        address v3lp = pad.launch(
            Launchpad.LaunchParams(
                "V3Coin", "V3C", "ipfs://v3", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0,
                Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.graduate(v3lp);

        // And once it HAS graduated, the door is shut.
        _buyCurve(bob, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated on the buy");
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.graduate(token);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  5. THE GRADUATED TOKEN TRADES, AND THE TAX TRADES WITH IT
    // ─────────────────────────────────────────────────────────────────────────

    /// @dev HOW A TAXED LEG SPLITS, mirroring `LaunchToken._levy` statement for statement.
    ///
    /// The two helpers below used to compute one number, `value * rateBps / 10000`, and assert
    /// both "the treasury got this" and "the counterparty got the rest" against it. A taxed leg
    /// has had THREE destinations since the platform fee moved onto the token, so that single
    /// number was the treasury's cut standing in for the whole levy, and every "the buyer got
    /// exactly the rest" assertion was over by `platformFeeBps` of the leg.
    ///
    /// Reproduced rather than read off `taxSplitBps()`, because a helper that asked the contract
    /// what it charges could not fail when the contract charges the wrong thing. Two details
    /// have to be reproduced exactly or the difference gets blamed on the token: the cuts are
    /// floored INDEPENDENTLY (not one floor of the sum), and the anti-snipe premium slice is
    /// MOVED from the creator's bucket into the platform's rather than added to the levy - so
    /// on a launch with a live premium the creator's cut is strictly under `rateBps` while what
    /// the trader pays is unchanged.
    ///
    /// @param taxBps the creator rate in effect for the leg, read PRE-trade the way `_update`
    /// reads it. Passed in rather than fetched here: both decay axes advance during the trade,
    /// so a helper asking afterwards would sometimes price a different rate than was charged.
    function _levySplit(address token, uint256 value, uint256 taxBps)
        internal
        view
        returns (uint256 toCreator, uint256 toPlatform)
    {
        LaunchToken t = LaunchToken(token);
        toCreator = (value * taxBps) / 10000;
        toPlatform = (value * t.platformFeeBps()) / 10000;
        uint256 premium = taxBps - t.baseTaxBps();
        if (premium != 0) {
            uint256 slice = (((value * premium) / 10000) * t.ANTI_SNIPE_PLATFORM_BPS()) / 10000;
            toCreator -= slice;
            toPlatform += slice;
        }
    }

    /// @dev Buy `quoteIn` of `token` through the v2 router's own entry point - nothing of ours
    /// in the path - and MEASURE the levy against the rate the launch configured.
    ///
    /// The buy side works on v2 for the reason it works on v3: the pair sends the full amount
    /// out, its own balance drops by exactly that, and the levy is taken out of what reaches
    /// the buyer, so the pair's K check never notices.
    ///
    /// @return received what the buyer actually walked away with.
    function _routerBuyAndAssert(address token, address pair, uint256 quoteIn, uint16 rateBps)
        internal
        returns (uint256 received)
    {
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 gross = v2router.getAmountOut(quoteIn, rQ, rT); // what the PAIR sends
        (uint256 expCreator, uint256 expPlatform) = _levySplit(token, gross, rateBps);
        uint256 expectedLevy = expCreator + expPlatform;
        assertGt(expCreator, 0, "the buy case is vacuous at this size/rate - fix the test, not the code");
        assertGt(expPlatform, 0, "and the platform half is vacuous too - it is half the claim");

        address platformBucket = LaunchToken(token).platformRecipient();
        uint256 treasuryBefore = IERC20(token).balanceOf(LaunchToken(token).treasury());
        uint256 platformBefore = IERC20(token).balanceOf(platformBucket);
        uint256 bobBefore = IERC20(token).balanceOf(bob);
        _fundWeth(bob, quoteIn);
        address[] memory path = new address[](2);
        (path[0], path[1]) = (address(weth), token);
        vm.startPrank(bob);
        weth.approve(address(v2router), type(uint256).max);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(quoteIn, 0, path, bob, DL);
        vm.stopPrank();

        received = IERC20(token).balanceOf(bob) - bobBefore;
        uint256 levied = IERC20(token).balanceOf(LaunchToken(token).treasury()) - treasuryBefore;
        uint256 toPlatform = IERC20(token).balanceOf(platformBucket) - platformBefore;
        console2.log("BUY  pair sent / buyer got / levy:", gross, received, levied + toPlatform);
        assertEq(levied, expCreator, "the buy levy is not the configured rate on what the pair sent");
        assertEq(toPlatform, expPlatform, "the platform's cut of the buy is not its per-leg fee plus its slice");
        assertEq(received, gross - expectedLevy, "and the buyer did not get exactly the rest");
    }

    /// @dev Sell `tokensIn` back through the same router and MEASURE the levy against the same
    /// configured rate. THIS IS THE ONE THAT WAS MISSING. Three independent statements, because
    /// the bug this replaces (a graduated curve paying zero sell tax on every route) passed an
    /// `assertGt(quoteBalance, before)` without difficulty - a seller getting SOMETHING back is
    /// true whether the levy is 2% or 0%:
    ///
    ///   1. the treasury was credited exactly `rateBps` of what the seller handed the pair;
    ///   2. THE PAIR WAS CREDITED THE NET, not the gross. This is the measurement that named
    ///      the bug: `rT_after - rT_before == tokensIn` means nothing was levied, and
    ///      `== tokensIn - levy` means it was;
    ///   3. and the pair priced the swap off that net input, which is what makes a fee-on-
    ///      transfer sell legal on v2 at all rather than merely permitted.
    function _routerSellAndAssert(address token, address pair, uint256 tokensIn, uint16 rateBps) internal {
        (uint256 expCreator, uint256 expPlatform) = _levySplit(token, tokensIn, rateBps);
        assertGt(expCreator, 0, "the sell case is vacuous at this size/rate - fix the test, not the code");
        assertGt(expPlatform, 0, "and the platform half is vacuous too - it is half the claim");
        // THE PAIR IS CREDITED WHAT IS LEFT AFTER BOTH CUTS. Netting only the creator's would
        // over-state the pair's input, and therefore its own quote, by the platform fee - which
        // is exactly the miss the app's `v2Math` carried and the one this file has to be able
        // to catch.
        uint256 netIn = tokensIn - expCreator - expPlatform;

        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 expectedOut = v2router.getAmountOut(netIn, rT, rQ);
        address platformBucket = LaunchToken(token).platformRecipient();
        uint256 treasuryBefore = IERC20(token).balanceOf(LaunchToken(token).treasury());
        uint256 platformBefore = IERC20(token).balanceOf(platformBucket);
        uint256 quoteBefore = weth.balanceOf(bob);

        address[] memory path = new address[](2);
        (path[0], path[1]) = (token, address(weth));
        vm.startPrank(bob);
        IERC20(token).approve(address(v2router), type(uint256).max);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(tokensIn, 0, path, bob, DL);
        vm.stopPrank();

        uint256 levied = IERC20(token).balanceOf(LaunchToken(token).treasury()) - treasuryBefore;
        uint256 toPlatform = IERC20(token).balanceOf(platformBucket) - platformBefore;
        (, uint256 rTafter) = _reserves(token, pair);
        console2.log("SELL seller sent / levy / quote out:", tokensIn, levied + toPlatform, weth.balanceOf(bob) - quoteBefore);
        assertEq(levied, expCreator, "the sell levy is not the configured rate on what the seller sent");
        assertEq(toPlatform, expPlatform, "the platform's cut of the sell is not its per-leg fee plus its slice");
        // Reads in the direction it is asserted: the pair must be credited the NET. The failure
        // it names is the bug - a GROSS credit means nothing was levied on the way in.
        assertEq(rTafter - rT, netIn, "the pair must be credited the NET; a GROSS credit means nothing was levied");
        assertEq(weth.balanceOf(bob) - quoteBefore, expectedOut, "the pair did not price the swap off the net input");
    }

    /// A graduation into a venue nobody can trade through is not a graduation - and one where
    /// only HALF the tax survives the migration is a launchpad advertising something its
    /// bytecode does not do. Both directions, both measured against the configured 2%.
    function test_the_graduated_token_trades_through_the_v2_router_with_the_tax_applying() public {
        address token = _launch(200, Launchpad.LpMode.LOCK); // 2%, the MEME cap
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        assertTrue(LaunchToken(token).v2Venue(), "graduation armed the sell tax");
        assertEq(LaunchToken(token).pair(), pair, "and pointed it at the pair it graduated into");

        uint256 received = _routerBuyAndAssert(token, pair, 1 ether, 200);
        _routerSellAndAssert(token, pair, received, 200);
    }

    /// THE TWO LEGS NOBODY MEANT TO TAX, MEASURED AND ACCEPTED.
    ///
    /// `LaunchToken._update` levies on a transfer INTO the pair and OUT of it, which is what
    /// makes the sell tax hold on every route. But on a v2 pair `addLiquidity` is ALSO a
    /// transfer into the pair and `removeLiquidity` is ALSO a transfer out of it, so both
    /// liquidity legs are levied at the trading rate. Nothing reverts and nothing warns: an LP
    /// adder's token leg simply arrives short, the pair mints against what it sees, and the
    /// difference is donated to the LPs already there - which on a graduated launch is mostly
    /// the locked position. A remover is paid their token side net of the same rate.
    ///
    /// IT IS WONTFIX, AND THE REASON IS THAT THE TWO CASES ARE THE SAME EVENT. A v2 sell and a
    /// v2 `addLiquidity` are both "a transfer to the pair address"; what tells them apart is
    /// which function the pair is called with NEXT, which `_update` cannot see and no amount of
    /// care inside the token can recover. Every fee-on-transfer token has this property - it is
    /// why Uniswap ships `swapExactTokensForTokensSupportingFeeOnTransferTokens` and why its
    /// `addLiquidity` has no counterpart. So the disposition is disclosure, and the disclosure
    /// has to be in the product: the terms page says it, because a third party adding liquidity
    /// to a graduated token has no on-chain warning they could have read instead.
    ///
    /// This test exists so the wontfix is a MEASUREMENT. It pins both numbers at the rate the
    /// token was configured with, so a future change that quietly makes either leg worse - or
    /// quietly fixes one and leaves the disclosure stale - fails here rather than in the wild.
    function test_the_liquidity_legs_are_levied_at_the_trading_rate() public {
        uint16 rate = 200; // 2%, the MEME cap
        address token = _launch(rate, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);
        assertTrue(LaunchToken(token).v2Venue(), "the venue is armed - both branches are live");
        assertEq(LaunchToken(token).currentTaxBps(), rate, "no launch tax in the way of the measurement");

        // ── ADDING. bob buys a bag off the graduated pair, then adds it back as liquidity
        // alongside the matching quote. He is a third party: no exemption, no privileges.
        _fundWeth(bob, 3 ether);
        vm.prank(bob);
        weth.transfer(pair, 1 ether);
        {
            (uint256 rQ0, uint256 rT0) = _reserves(token, pair);
            uint256 outT = (997 * 1 ether * rT0) / (rQ0 * 1000 + 997 * 1 ether);
            bool t0 = MockV2Pair(pair).token0() == token;
            MockV2Pair(pair).swap(t0 ? outT : 0, t0 ? 0 : outT, bob, "");
        }
        uint256 addT = IERC20(token).balanceOf(bob);
        assertGt(addT, 0, "bob has a bag to add");

        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        uint256 supply = MockV2Pair(pair).totalSupply();
        // The quote leg is deliberately generous, so the TOKEN leg is what binds the mint and
        // the whole of the shortfall is the levy rather than a sizing mistake.
        uint256 addQ = ((addT * rQ) / rT) + 1e15;
        assertLe(addQ, weth.balanceOf(bob), "fund bob more - the test is mis-sized, not the code");
        uint256 fair = (addT * supply) / rT; // what an untaxed mint of the same bag would pay

        vm.startPrank(bob);
        weth.transfer(pair, addQ);
        IERC20(token).transfer(pair, addT);
        uint256 got = MockV2Pair(pair).mint(bob);
        vm.stopPrank();

        // THE TRADING RATE IS BOTH CUTS. `_update` does not know a liquidity leg from a swap,
        // so an add is levied exactly what a sell is: creator tax AND the token's own platform
        // fee. Pinning this at `rate` alone would have quietly under-stated the disclosure by
        // the platform fee, which is the number a third-party LP actually loses.
        uint256 tradingPpm = (uint256(rate) + LaunchToken(token).platformFeeBps()) * 100;
        uint256 shortPpm = ((fair - got) * 1_000_000) / fair;
        console2.log("adding liquidity: fair LP / actual LP / ppm short:", fair, got, shortPpm);
        assertLt(got, fair, "the add was not levied - the disclosure is now the stale thing");
        assertApproxEqAbs(shortPpm, tradingPpm, 200, "the add is levied at something other than the trading rate");

        // ── REMOVING. The same position straight back out. `burn` pays the token side FROM
        // the pair, which is the buy leg, so it is levied at the same rate.
        (, uint256 rT2) = _reserves(token, pair);
        uint256 supply2 = MockV2Pair(pair).totalSupply();
        uint256 owed = (got * rT2) / supply2;
        uint256 hadT = IERC20(token).balanceOf(bob);
        vm.startPrank(bob);
        MockV2Pair(pair).transfer(pair, got);
        MockV2Pair(pair).burn(bob);
        vm.stopPrank();
        uint256 delivered = IERC20(token).balanceOf(bob) - hadT;

        uint256 outPpm = ((owed - delivered) * 1_000_000) / owed;
        console2.log("removing liquidity: owed / delivered / ppm short:", owed, delivered, outPpm);
        assertLt(delivered, owed, "the removal was not levied - the disclosure is now the stale thing");
        assertApproxEqAbs(outPpm, tradingPpm, 200, "the removal is levied at something other than the trading rate");
    }

    /// The levy is a RATE, not a number: the same two legs at the 6% UTILITY cap, so a test that
    /// only ever sees one rate cannot pass by coincidence. It also proves the sell survives a
    /// rate three times the one the MEME cap allows, which matters because the whole reason the
    /// v3 path could not do this is that a levy on the leg going in breaks the venue - v2 simply
    /// reads its own balance afterwards, and does so at any rate.
    function test_the_sell_levy_tracks_the_configured_rate_and_not_a_constant() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "UtilCoin",
                "UTIL",
                "ipfs://util",
                Launchpad.Mode.CURVE,
                Launchpad.Category.UTILITY,
                600, // 6%, the UTILITY cap
                Launchpad.LpMode.LOCK,
                0,
                0,
                address(0),
                0,
                0,
                0,
                address(0)
            )
        );
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);

        uint256 received = _routerBuyAndAssert(token, pair, 1 ether, 600);
        _routerSellAndAssert(token, pair, received, 600);
    }

    /// The anti-snipe premium reaches the sell leg too, and the SALES axis does not move when it
    /// does. Both halves matter: a launch tax that only bites buyers is a sniper tax a sniper
    /// exits through, and an axis that counted sells would let a wash trader retire the premium
    /// against themselves for the cost of the levy.
    /// A CURVE launch takes its anti-snipe premium in the QUOTE during the curve phase (see the Launchpad/
    /// CustomCurve tests); the premium is NOT stamped onto the token, so the GRADUATED token carries only its
    /// base transfer tax - no elevated, decaying token-side tax follows to the external pair. That is the whole
    /// point of taking the anti-snipe in quote: the graduated pool is never a honeypot, and sells are never
    /// punished beyond the base rate.
    function test_curve_anti_snipe_is_quote_side_so_the_graduated_token_has_only_base_tax() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "SnipeMe",
                "SNIPE",
                "ipfs://snipe",
                Launchpad.Mode.CURVE,
                Launchpad.Category.MEME,
                200, // base 2%
                Launchpad.LpMode.LOCK,
                1000, // curve anti-snipe premium 10% (taken in QUOTE, curve phase only)
                600, // within the 10-minute curve window cap
                address(0),
                0,
                0,
                0,
                address(0)
            )
        );
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether); // graduates in the same block

        // The graduated token has NO elevated token-side tax - the anti-snipe was quote-side on the curve and
        // does not follow to the pair. Both legs pay only the base 2% token transfer tax, immediately and later.
        assertEq(LaunchToken(token).currentTaxBps(), 200, "graduated token carries only the base tax (no token-side anti-snipe)");
        uint256 received = _routerBuyAndAssert(token, pair, 1 ether, 200);
        _routerSellAndAssert(token, pair, received, 200);

        vm.warp(block.timestamp + 2 hours);
        assertEq(LaunchToken(token).currentTaxBps(), 200, "still just the base tax");
        uint256 more = _routerBuyAndAssert(token, pair, 1 ether, 200);
        _routerSellAndAssert(token, pair, more, 200);
    }

    /// THE GUARD, from the other side. The sell branch exists because a v2 pair tolerates a
    /// short input; a v3 pool does not, which is why this token was written buy-only and why
    /// the branch is gated on the venue rather than simply added. So: every v3 path must leave
    /// `v2Venue` false, and a transfer INTO a v3 pool must still arrive WHOLE.
    ///
    /// The second assertion is the one with teeth. If the gate were ever dropped, this transfer
    /// would land the pool short of what its `swap` computed it was owed, and every sell on
    /// every V3LP launch and every v3-graduated curve would revert - a total loss of the venue,
    /// not a leak.
    function test_the_sell_branch_is_off_on_every_v3_path_and_v3_transfers_arrive_whole() public {
        // (a) a V3LP launch: the pool is named at launch, the sell tax is not armed.
        vm.prank(creator);
        address v3lp = pad.launch(
            Launchpad.LaunchParams(
                "V3Coin",
                "V3C",
                "ipfs://v3",
                Launchpad.Mode.V3LP,
                Launchpad.Category.MEME,
                200,
                Launchpad.LpMode.LOCK,
                0,
                0,
                address(0),
                0,
                0,
                0,
                address(0)
            )
        );
        address v3pool = pad.getLaunch(v3lp).pool;
        assertFalse(LaunchToken(v3lp).v2Venue(), "a V3LP launch must never arm the sell tax");
        assertEq(LaunchToken(v3lp).pair(), v3pool, "but it does name the pool, so buys are taxed");

        // (b) a curve that graduates onto v3, which is the path that shares `_graduate` with
        // the v2 one and therefore the path most able to arm it by accident.
        pad.setGraduator(address(0));
        address curve = _launch(200, Launchpad.LpMode.LOCK);
        _buyCurve(alice, curve, 10 ether);
        assertTrue(pad.getLaunch(curve).graduated, "graduated");
        assertFalse(LaunchToken(curve).v2Venue(), "a v3 graduation must never arm the sell tax");
        assertEq(LaunchToken(curve).pair(), pad.getLaunch(curve).pool, "and it names the v3 pool");

        // (c) THE LEG INTO THE POOL ARRIVES WHOLE. Taken directly rather than through a router,
        // so what is measured is the token's own behaviour and not a router's tolerance of it.
        address pool = pad.getLaunch(curve).pool;
        uint256 held = IERC20(curve).balanceOf(alice);
        assertGt(held, 0, "alice holds tokens off the curve");
        uint256 poolBefore = IERC20(curve).balanceOf(pool);
        uint256 treasuryBefore = IERC20(curve).balanceOf(creator);
        vm.prank(alice);
        IERC20(curve).transfer(pool, held);
        assertEq(IERC20(curve).balanceOf(pool) - poolBefore, held, "a v3 pool was sent short - this breaks every sell");
        assertEq(IERC20(curve).balanceOf(creator), treasuryBefore, "and nothing was levied on the way in");
    }

    /// A launch with a fee split routes the creator tax into a RewardsVault, and the vault's
    /// exclusion set is keyed on the POOL address. On v3 that address can still move at
    /// graduation (a fallback fee tier), which is why the pad re-excludes there; on v2 the pair
    /// claimed at launch IS the venue, so the exclusion made at launch is already the right
    /// one. What this proves is that it really is: the pair holds the entire float, and a pair
    /// earning dividends would route the holders' slice straight back into the LP.
    function test_the_v2_venue_works_with_a_rewards_vault_and_the_pair_earns_nothing() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "SplitCoin",
                "SPLIT",
                "ipfs://split",
                Launchpad.Mode.CURVE,
                Launchpad.Category.MEME,
                200,
                Launchpad.LpMode.LOCK,
                0,
                0,
                address(0),
                0,
                6000, // 60% of the creator tax to holder dividends
                1000, // 10% to marketing
                address(0)
            )
        );
        address pair = pad.getLaunch(token).pool;
        address vault = pad.getLaunch(token).vault;
        assertTrue(vault != address(0), "a vault was deployed");

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);

        (bool ok, bytes memory data) = vault.staticcall(abi.encodeWithSignature("excluded(address)", pair));
        assertTrue(ok && abi.decode(data, (bool)), "the pair is excluded from dividends");
        (ok, data) = vault.staticcall(abi.encodeWithSignature("excluded(address)", DEAD));
        assertTrue(ok && abi.decode(data, (bool)), "and so is the burn address the surplus goes to");

        // The tax the curve collected really did land in the vault, not on the creator.
        assertGt(IERC20(address(weth)).balanceOf(vault) + IERC20(token).balanceOf(vault), 0, "the vault was funded");

        // And so does the POST-graduation tax, on both legs. The helpers measure against
        // `token.treasury()`, which `setDistributor` repointed at the vault - so this is the
        // statement that the sell levy reaches the holders' split rather than only the buy
        // levy doing so. On v2 no quote ever reaches this vault (there is no LaunchRouter in
        // the path to skim one), which is exactly why the token side has to carry both legs.
        //
        // AND THAT IS WHERE THIS TEST STOPS, WHICH IS HOW R4 SURVIVED IT: "the levy reached the
        // vault" says nothing about what the vault does with it, and for the whole life of this
        // venue the answer was "gives the holders' share to the creator".
        // `test_a_graduated_launch_pays_the_holders_percentage_it_advertises` is the missing half.
        assertEq(LaunchToken(token).treasury(), vault, "the token pays its levy to the vault");
        uint256 received = _routerBuyAndAssert(token, pair, 1 ether, 200);
        _routerSellAndAssert(token, pair, received, 200);
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  5b. THE HOLDERS' PERCENTAGE IS PAID ON THIS VENUE (R4)
    //
    //  The test above proves the levy reaches the VAULT. It says nothing about what the
    //  vault then does with it, and for the whole life of the v2 venue the answer was: the
    //  holders' share became creator revenue, silently. `RewardsVault.distribute` pays the
    //  holders' bps of the QUOTE side unconditionally and of the TOKEN side only when a
    //  payout asset is named - and once a curve graduates onto a pair, EVERY leg of the levy
    //  arrives as the launch token, because `LaunchRouter` is v3-only and structurally cannot
    //  execute against a pair. Quote side empty, token side off, holders paid zero.
    //
    //  The acceptance criterion is blunt: a launch that shows a holders' percentage must pay
    //  it or must not launch. These tests are that criterion, on the venue where it failed.
    // ─────────────────────────────────────────────────────────────────────────

    /// THE HEADLINE. 30% to holders, advertised at launch, PAID after graduation - and paid
    /// without a single token being sold, which is what makes paying better than refusing.
    function test_a_graduated_launch_pays_the_holders_percentage_it_advertises() public {
        address token = _launchSplit(200, 3000, 1000); // holders 30%, marketing 10%, creator 60%
        address pair = pad.getLaunch(token).pool;
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        assertEq(vault.holdersBps(), 3000, "the launch advertises 30% of the tax to holders");

        // ── THE BONDING PHASE IS UNCHANGED, and that boundary is deliberate. The curve levies
        // its SELL tax in BASE, so the quote side of the split funds holders there exactly as
        // it always has, and bucket R is never touched. Nothing about this fix reaches the
        // curve, the v3 venue, or a v3 graduation - only the venue where holders got zero.
        uint256 bought = _buyCurve(alice, token, 1 ether);
        _sellCurve(alice, token, bought / 2);
        assertEq(vault.rewardAsset(), address(0), "no payout asset is pinned during the bonding phase");
        vault.distribute();
        assertGt(vault.withdrawableOf(alice), 0, "the curve's quote levy pays holders, as it always did");
        assertEq(vault.reservedReward(), 0, "and it does so in the quote, not through bucket R");

        // ── GRADUATION. From here the pair is the only venue and the levy is in-token on both
        // legs, so the vault is told to pay holders in the launch token itself.
        _buyCurve(bob, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated onto the pair");
        assertEq(vault.rewardAsset(), token, "the payout asset is now the launch token itself");
        assertEq(vault.rewardToken(), token, "and it is live, not merely recorded");
        assertTrue(vault.taxTokenToHolders(), "funded out of the token-denominated levy - the only one there is");

        // Real trades on the real pair, both legs, so the pot is a levy and not a fixture.
        uint256 received = _routerBuyAndAssert(token, pair, 1 ether, 200);
        _routerSellAndAssert(token, pair, received, 200);

        uint256 pot = IERC20(token).balanceOf(address(vault)) - vault.reservedReward();
        assertGt(pot, 0, "the pair's levy reached the vault");
        uint256 mkt = (pot * 1000) / 10000;
        uint256 holders = (pot * 3000) / 10000;
        assertGt(holders, 0, "the holders' case would be vacuous at this size - fix the test, not the code");
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 mktBefore = IERC20(token).balanceOf(marketing);

        // THE PAIR MUST NOT MOVE. Paying holders in the launch token needs no venue: the slice
        // is booked and simply stays here. A distribution that SOLD it would push the token
        // reserve up and pull the quote reserve down, which is what a red candle is.
        (uint256 rQbefore, uint256 rTbefore) = _reserves(token, pair);
        vault.distribute();
        (uint256 rQafter, uint256 rTafter) = _reserves(token, pair);
        assertEq(rTafter, rTbefore, "not one wei of the launch token was sold into the pair");
        assertEq(rQafter, rQbefore, "and no quote was drained out of it");

        // The three slices are three, and they add up to the whole pot with nothing left over.
        assertEq(IERC20(token).balanceOf(marketing) - mktBefore, mkt, "marketing got its 10%");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, pot - mkt - holders, "the creator got 60%, not 90%");
        assertEq(vault.reservedReward(), holders, "and the holders' 30% is booked to holders");
        assertEq(IERC20(token).balanceOf(address(vault)), holders, "backed, wei for wei, by what is still here");

        // And it is really theirs. Both curve buyers are eligible holders; between them they
        // are owed the whole slice, and each can take their part.
        uint256 owedA = vault.rewardWithdrawableOf(alice);
        uint256 owedB = vault.rewardWithdrawableOf(bob);
        // pad v3.2: the platform's cut (paid at launch) is an ordinary holding - no exemption either way.
        uint256 owedP = vault.rewardWithdrawableOf(PlatformSupply(pad.platformSupply()).supplyRecipient());
        // Since 2026-10-29 the cut is paid in the launch tx, before the vault is wired, so the vault first
        // sees that balance on the platform's first transfer (setBalance is absolute): until then it is owed
        // nothing, and nothing is stranded - the slice is owed in full to the holders it does know.
        assertEq(owedP, 0, "the platform's cut is not yet a vault-known holding");
        assertApproxEqAbs(owedA + owedB + owedP, holders, 3, "the slice is owed to the holders, all of it");
        assertGt(owedA, 0, "alice is owed some of it");
        assertGt(owedB, 0, "and so is bob");
        uint256 aBefore = IERC20(token).balanceOf(alice);
        vm.prank(alice);
        assertEq(vault.claimReward(), owedA);
        assertEq(IERC20(token).balanceOf(alice) - aBefore, owedA, "paid, in the launch token, untaxed");
        vm.prank(bob);
        vault.claimReward();
        vm.prank(PlatformSupply(pad.platformSupply()).supplyRecipient());
        vault.claimReward();
        assertLe(vault.reservedReward(), 3, "all paid; only floor dust stays behind as backing");
    }

    /// THE SAME LAUNCH ON THE V3 VENUE IS UNTOUCHED, which is what makes the change a fix for
    /// a venue rather than a change of product. A curve that graduates into a v3 pool keeps
    /// paying holders in the quote (`LaunchRouter` levies the sell tax there in quote), so
    /// there is nothing to reflect and nothing gets pinned.
    function test_a_v3_graduation_is_not_reflected_and_keeps_paying_in_the_quote() public {
        pad.setGraduator(address(0));
        address token = _launchSplit(200, 3000, 1000);
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);

        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated");
        assertFalse(pad.getLaunch(token).gradV2, "into a v3 pool");
        assertEq(vault.rewardAsset(), address(0), "no payout asset was pinned");
        assertEq(vault.rewardToken(), address(0), "holders are still paid in the pairing asset");
        assertFalse(vault.taxTokenToHolders(), "and the token side is still the creator's, as it always was");
    }

    /// A CREATOR WHO ALREADY CHOSE IS NOT OVERRIDDEN - and the graduation says so out loud.
    ///
    /// Re-pointing bucket R here would re-denominate entitlements holders have already earned,
    /// which is exactly what `setRewardToken`'s pin exists to prevent; forcing the token side on
    /// would start selling their token into their own pair, which is the creator's decision and
    /// not one a graduation gets to make for them. So it defers - and emits anyway, so the
    /// graduation transaction itself states what holders will be paid in. Silence is the one
    /// outcome that is not allowed, in either direction.
    function test_a_creator_who_already_named_a_payout_asset_is_not_overridden_at_graduation() public {
        MockERC20 usd = new MockERC20("USD", "USD", 6, 0);
        address token = _launchSplit(200, 3000, 1000);
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);

        vm.prank(creator);
        vault.setRewardToken(address(usd), false);
        assertEq(vault.rewardAsset(), address(usd));

        vm.recordLogs();
        _buyCurve(alice, token, 10 ether); // graduates
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertTrue(pad.getLaunch(token).graduated, "graduated");
        assertEq(vault.rewardAsset(), address(usd), "the creator's asset stands");
        assertEq(vault.rewardToken(), address(usd), "and is still the live one");
        assertFalse(vault.taxTokenToHolders(), "their explicit 'do not sell my token' stands too");

        // NOT SILENT. The disposition is on chain, in the graduating transaction.
        bytes32 sig = keccak256("RewardTokenSet(address,address,bool)");
        bool found;
        for (uint256 i = 0; i < logs.length; i++) {
            if (logs[i].emitter == address(vault) && logs[i].topics[0] == sig) {
                assertEq(logs[i].topics[1], bytes32(uint256(uint160(address(usd)))), "reported rewardToken");
                assertEq(logs[i].topics[2], bytes32(uint256(uint160(address(usd)))), "reported rewardAsset");
                assertEq(abi.decode(logs[i].data, (bool)), false, "reported the token side is off");
                found = true;
            }
        }
        assertTrue(found, "the graduation did not state the payout disposition at all");
    }

    /// A DEFERRAL IS NOT A GRADUATION, and the vault must not be told otherwise. The pad reports
    /// rather than reverts when a poisoned pair cannot be migrated into, and a launch in that
    /// state is still trading on the CURVE - where the sell levy is denominated in base and the
    /// quote side funds holders normally. Pinning the payout asset there would take the creator's
    /// choice away for a migration that did not happen, and it would do it on a griefer's cue.
    ///
    /// This is what makes "after the `if (!ok) return`" a tested placement rather than a comment.
    function test_a_deferred_graduation_does_not_pin_the_payout_asset() public {
        address token = _launchSplit(200, 3000, 1000);
        address pair = pad.getLaunch(token).pool;
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        _poisonBySync(pair, 9 ether);

        _buyCurve(alice, token, 10 ether); // the buy that fills the curve; the migration defers
        assertFalse(pad.getLaunch(token).graduated, "deferred, as the poison intends");
        assertEq(vault.rewardAsset(), address(0), "a deferral pinned the payout asset anyway");
        assertFalse(vault.taxTokenToHolders(), "and switched the token side on for a venue with no pair");

        // Cleared by anyone, and THEN the vault is told - because only now is the pair the venue.
        Rescuer r = new Rescuer();
        vm.prank(alice);
        IERC20(token).transfer(address(r), 1); // the one wei the rescue needs, off her position
        r.rescue(address(pad), token, pair);
        assertTrue(pad.getLaunch(token).graduated, "the retry migrated");
        assertEq(vault.rewardAsset(), token, "and the retry is what wires the reflection");
        assertTrue(vault.taxTokenToHolders());
    }

    /// Nobody but the launcher can flip a vault onto in-token reflections. It pins the payout
    /// asset, so an open door here would let a passer-by close off a creator's choice.
    function test_only_the_pad_can_tell_a_vault_the_venue_levies_in_token() public {
        address token = _launchSplit(200, 3000, 1000);
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);

        vm.prank(griefer);
        vm.expectRevert(bytes("vault: auth"));
        vault.reflectTokenTax();

        vm.prank(creator); // not even the creator, who owns every other payout lever
        vm.expectRevert(bytes("vault: auth"));
        vault.reflectTokenTax();

        assertEq(vault.rewardAsset(), address(0), "and nothing moved");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  6. WIRING AND AUTHORITY
    // ─────────────────────────────────────────────────────────────────────────

    /// The graduator is admin-wired rather than pad-deployed, which is exactly why it gets no
    /// standing allowance and why the pad refuses one that names a different pad: a graduator
    /// built for somewhere else would read its quote, its price encoder and its ratio off that
    /// other pad and quietly migrate this pad's launches on those terms.
    function test_the_pad_refuses_a_graduator_wired_to_another_pad() public {
        Launchpad other =
            new Launchpad(address(v3factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        CurveGraduator foreign = new CurveGraduator(address(other), address(v2factory), GRAD_LP_SUPPLY, platformOwner);

        vm.expectRevert(Launchpad.Cfg.selector);
        pad.setGraduator(address(foreign));

        vm.prank(alice);
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setGraduator(address(grad));
    }

    /// Both entry points are pad-only. `graduate` moves whatever the graduator is holding into
    /// a pair and hands the LP to a locker, so a permissionless one would let anybody direct a
    /// graduation - and `claimPair` is what a launch's venue record comes from.
    function test_only_the_pad_can_drive_the_graduator() public {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;
        uint160 target = _gradSqrt(token); // hoisted: it staticcalls the pad, which must not
            // land between an expectRevert and the call it is guarding

        vm.startPrank(griefer);
        vm.expectRevert(CurveGraduator.NotPad.selector);
        grad.claimPair(token);
        vm.expectRevert(CurveGraduator.NotPad.selector);
        grad.graduate(token, pair, target, griefer, 0);
        vm.stopPrank();
    }

    /// The pad pushes the two legs immediately before calling and there is deliberately no
    /// standing allowance, so a graduator holding nothing can take nothing.
    function test_the_pad_grants_the_graduator_no_standing_allowance() public {
        assertEq(weth.allowance(address(pad), address(grad)), 0, "no base allowance at rest");
        address token = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(alice, token, 10 ether);
        assertEq(weth.allowance(address(pad), address(grad)), 0, "and none after a graduation either");
        assertEq(IERC20(token).allowance(address(pad), address(grad)), 0, "nor on the token");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  7. THE V3 VENUE IS UNCHANGED
    // ─────────────────────────────────────────────────────────────────────────

    /// UNWIRING IS ONLY A ROLLBACK IF THERE IS SOMETHING TO ROLL BACK TO, and `setGraduator`
    /// used to call it "the ordinary way to steer a chain back to v3" without saying so.
    /// `FEE_TIER` is 3000. PancakeSwap v3 enables 100/500/2500/10000 and NOT 3000 - so a pad
    /// deployed against PANCAKE's v3 factory on BSC, which is exactly the mistake a BSC
    /// runbook invites, has no v3 pool it can open at all: `setGraduator(0)` would take out
    /// every CURVE launch AND every V3LP launch, permanently, on the one chain the v2 venue
    /// exists for.
    ///
    /// Fixed in the constructor rather than in the doc, because a pad that cannot open its own
    /// pool should not exist. This is that check, driven against a factory shaped exactly like
    /// PancakeSwap v3's.
    function test_a_pad_auto_detects_the_fee_tier_its_factory_enables() public {
        address vf = address(new VaultFactory());

        // A PancakeSwap-shaped factory enables 0.25% and NOT 0.3%. It used to be rejected; now
        // the pad picks 0.25% off it, which is the whole point - one bytecode, either DEX family.
        PancakeShapedV3Factory cake = new PancakeShapedV3Factory();
        assertEq(cake.feeAmountTickSpacing(3000), 0, "Pancake-shaped: 0.3% absent");
        assertGt(cake.feeAmountTickSpacing(2500), 0, "Pancake-shaped: 0.25% present");
        Launchpad cakePad = new Launchpad(address(cake), address(weth), feeRecipient, 100, 0, 5000, vf, 0.4 ether);
        assertEq(cakePad.FEE_TIER(), 2500, "a Pancake-family pad opens 0.25% pools");

        // A Uniswap-shaped factory (this suite's own) enables 0.3%, and the pad picks that.
        assertEq(pad.FEE_TIER(), 3000, "a Uniswap-family pad opens 0.3% pools");
        assertGt(v3factory.feeAmountTickSpacing(3000), 0, "the launch tier is enabled here");

        // A factory that enables NEITHER tier still cannot host a pad: the pool it would open
        // does not exist, so the deploy must not happen. Hoisted because `expectRevert` guards
        // the NEXT call and deploying the factory is a call of its own.
        NoTierV3Factory empty = new NoTierV3Factory();
        vm.expectRevert(Launchpad.Cfg.selector);
        new Launchpad(address(empty), address(weth), feeRecipient, 100, 0, 5000, vf, 0.4 ether);
    }

    /// The v2 path is additive: with no graduator wired, a curve behaves exactly as it did -
    /// same v3 pool, same deterministic price, same locked position.
    function test_with_no_graduator_wired_nothing_about_v3_changes() public {
        pad.setGraduator(address(0));
        address token = _launch(0, Launchpad.LpMode.LOCK);
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertFalse(L.gradV2, "v3 venue");
        assertEq(L.pool, v3factory.getPool(token, address(weth), pad.FEE_TIER()), "the v3 pool, claimed at launch");

        _buyCurve(alice, token, 10 ether);
        L = pad.getLaunch(token);
        (uint160 sqrtP,,,,,,) = IUniswapV3Pool(L.pool).slot0();
        assertEq(sqrtP, _gradSqrt(token), "still mints at the deterministic price");
        (uint128 liq,,,,) =
            IUniswapV3Pool(L.pool).positions(keccak256(abi.encodePacked(address(pad.locker()), L.tickLower, L.tickUpper)));
        assertGt(liq, 0, "still locked in the v3 TimelockLocker");
    }

    /// THE RETRY IS A V2 FUNCTION, AND THE DOC USED TO SAY OTHERWISE.
    ///
    /// `Launchpad.graduate` claimed to serve the v3 venue as well: "until this existed there was
    /// no such call". It cannot, and the reason is structural rather than a missing case. On v3
    /// `_graduate` REVERTS when it cannot mint, so the buy that would have crossed
    /// `GRAD_BASE_TARGET` reverts with it and `realBase` is never written - which means a v3
    /// CURVE launch can never be sitting in the state the guard requires (un-graduated, target
    /// met). Every call refuses `NotCurve`, for ever, for every v3 launch.
    ///
    /// Asserted from the outside, over the whole state space a v3 curve can reach: buy it right
    /// up to the boundary and past it, and at every point either the retry refuses because the
    /// target is not met or it refuses because the launch already graduated. There is no third
    /// state. The doc now says exactly this; this is what keeps it saying it.
    function test_the_permissionless_retry_is_unreachable_on_the_v3_venue() public {
        pad.setGraduator(address(0));
        address token = _launch(0, Launchpad.LpMode.LOCK);
        assertFalse(pad.getLaunch(token).gradV2, "this launch is on the v3 venue");

        // Walk the curve to the boundary in slices. After every one of them the retry refuses,
        // and the reason it refuses is one of exactly two - never "it worked".
        for (uint256 i = 0; i < 12; i++) {
            Launchpad.LaunchView memory L = pad.getLaunch(token);
            bool targetMet = L.realBase >= pad.GRAD_BASE_TARGET();
            // The state the guard was written for - un-graduated with the target met - is the
            // one a v3 launch cannot be in. This is that claim, checked at every step.
            assertFalse(targetMet && !L.graduated, "a v3 curve reached the state the retry exists for");
            vm.prank(griefer);
            vm.expectRevert(Launchpad.NotCurve.selector);
            pad.graduate(token);
            if (L.graduated) break;
            _buyCurve(alice, token, 1 ether);
        }
        assertTrue(pad.getLaunch(token).graduated, "the curve did graduate, on the buy that filled it");

        // The v3 residual never needed the call anyway: the rescue and the migration already
        // share a transaction there, because the graduating BUY is what triggers the migration.
        // A v2 launch is the one that ends up needing it, and it is reachable there - which is
        // what `test_a_deferred_graduation_is_cleared_by_anyone_in_one_transaction` exercises.
    }
}
