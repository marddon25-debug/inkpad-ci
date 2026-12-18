// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {IUniswapV2Pair} from "../src/v2/interfaces/IUniswapV2.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Pair, MockV2Router} from "./V2UniswapMocks.t.sol";

// The 1% of TOTAL supply every launch now sends the platform at creation (owner decision
// 2026-10-17, `V2Launcher.platformSupplyBps` default). Fee assertions measure on top of it.
uint256 constant PLATFORM_CUT = 10_000_000 ether;

// ─────────────────────────────────────────────────────────────────────────────
//  Adversarial stand-ins used by the "things that will bite" tests.
// ─────────────────────────────────────────────────────────────────────────────

/// @dev A pair that already reports minted LP, i.e. someone else set the price and owns a
/// slice of it. Reachable only through a hostile/broken factory, which is the point.
contract StubPair {
    address public token0;
    address public token1;
    uint256 public totalSupply;

    constructor(address t0, address t1, uint256 supply) {
        token0 = t0;
        token1 = t1;
        totalSupply = supply;
    }
}

contract StubFactory {
    address public lastPair;
    uint256 public immutable supplyToReport;
    address public immutable overrideToken1;

    constructor(uint256 supplyToReport_, address overrideToken1_) {
        supplyToReport = supplyToReport_;
        overrideToken1 = overrideToken1_;
    }

    function getPair(address, address) external pure returns (address) {
        return address(0);
    }

    function createPair(address a, address b) external returns (address) {
        (address t0, address t1) = a < b ? (a, b) : (b, a);
        if (overrideToken1 != address(0)) t1 = overrideToken1;
        lastPair = address(new StubPair(t0, t1, supplyToReport));
        return lastPair;
    }

    function feeTo() external pure returns (address) {
        return address(0);
    }
}

/// @dev A quote asset that calls back into the launcher while the launcher is mid-launch.
/// The classic hostile-quote shape, and the reason `launch` is `nonReentrant`.
contract ReentrantQuote is MockERC20 {
    address public target;
    bytes public payload;
    bool public tried;
    bool public innerSucceeded;

    constructor() MockERC20("Reentrant", "RE", 18, 0) {}

    function arm(address target_, bytes calldata payload_) external {
        target = target_;
        payload = payload_;
    }

    function transferFrom(address from, address to, uint256 value) public override returns (bool) {
        if (target != address(0) && !tried) {
            tried = true;
            (bool ok,) = target.call(payload);
            innerSucceeded = ok;
        }
        return super.transferFrom(from, to, value);
    }
}

/// @dev A quote asset that keeps 5% of every transfer. Admin-allowlisted quotes are meant
/// to be plain ERC-20s; this exists to measure what a mistake costs.
contract FotQuote is MockERC20 {
    constructor() MockERC20("FeeQuote", "FQ", 18, 0) {}

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = value / 20;
            super._update(from, address(0xF11), fee);
            value -= fee;
        }
        super._update(from, to, value);
    }
}

contract V2LaunchTest is Test {
    MockV2Factory v2factory;
    MockV2Router v2router;
    MockERC20 weth;
    V2Launcher launcher;
    V2LpLocker locker;
    VaultFactory vaultFactory;

    address platform = address(0xFEE); // platform fee recipient
    address platformOwner = address(0x0FF1CE); // owns the locker
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address griefer = address(0x6817FE7);
    address marketing = address(0x3A4E);

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint256 constant SEED_QUOTE = 100 ether;

    uint16 constant PLATFORM_BPS = 100; // 1%/leg, mirrors the v3 router's trade fee
    uint16 constant TAX_BPS = 600; // 6% creator tax (UTILITY cap)

    function setUp() public {
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        vaultFactory = new VaultFactory();
        launcher = new V2Launcher(address(v2factory), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        launcher.setQuote(address(weth), true, 1 ether, 0);
        locker = launcher.locker();
    }

    // ── helpers ────────────────────────────────────────────────────────────────

    function _params() internal view returns (V2Launcher.LaunchParams memory p) {
        p.name = "Meme";
        p.symbol = "MEME";
        p.metadataURI = "ipfs://meme";
        p.quote = address(weth);
        p.quoteAmount = SEED_QUOTE;
        p.category = V2Launcher.Category.UTILITY;
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM;
        p.taxBps = TAX_BPS;
        p.salt = bytes32(uint256(1));
    }

    function _launch(V2Launcher.LaunchParams memory p) internal returns (address token, address pair) {
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        (token, pair) = launcher.launch(p);
        vm.stopPrank();
    }

    function _launchDefault() internal returns (address token, address pair) {
        return _launch(_params());
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    /// Buy `token` with `quoteIn` through UNISWAP'S OWN ROUTER - never ours.
    function _buy(address who, address token, uint256 quoteIn) internal returns (uint256 received) {
        weth.mint(who, quoteIn);
        uint256 before = IERC20(token).balanceOf(who);
        vm.startPrank(who);
        weth.approve(address(v2router), quoteIn);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            quoteIn, 0, _path(address(weth), token), who, DL
        );
        vm.stopPrank();
        received = IERC20(token).balanceOf(who) - before;
    }

    /// Sell `tokensIn` of `token` through UNISWAP'S OWN ROUTER - never ours.
    function _sell(address who, address token, uint256 tokensIn) internal returns (uint256 quoteOut) {
        uint256 before = weth.balanceOf(who);
        vm.startPrank(who);
        IERC20(token).approve(address(v2router), tokensIn);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            tokensIn, 0, _path(token, address(weth)), who, DL
        );
        vm.stopPrank();
        quoteOut = weth.balanceOf(who) - before;
    }

    function _reserves(address pair, address token) internal view returns (uint256 rToken, uint256 rQuote) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    // =========================================================================
    //  1. A LAUNCH PRODUCES A TRADEABLE PAIR
    // =========================================================================

    function test_launch_creates_a_tradeable_pair_seeded_untaxed() public {
        (address token, address pair) = _launchDefault();

        assertEq(v2factory.getPair(token, address(weth)), pair, "factory must know the pair");
        assertEq(V2LaunchToken(token).pair(), pair, "tax must be armed at the pair");
        assertEq(launcher.pairOf(token), pair, "launcher records the venue");

        // The whole supply LESS the platform's 1% reached the pair: seeding happens before
        // `setPair`, so the initial liquidity is untaxed without granting an exemption that
        // outlives launch.
        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        assertEq(rToken, SUPPLY - PLATFORM_CUT, "whole supply less the 1% seeded, untaxed");
        assertEq(IERC20(token).balanceOf(platform), PLATFORM_CUT, "the platform got its 1%");
        assertEq(rQuote, SEED_QUOTE, "quote leg seeded");

        // Reserves == balances: nothing is left sitting on the pair for `skim` to take.
        assertEq(IERC20(token).balanceOf(pair), rToken, "no skimmable token surplus");
        assertEq(weth.balanceOf(pair), rQuote, "no skimmable quote surplus");

        // The launcher keeps nothing.
        assertEq(IERC20(token).balanceOf(address(launcher)), 0, "launcher holds no token");
        assertEq(IERC20(pair).balanceOf(address(launcher)), 0, "launcher holds no LP");
        assertEq(weth.balanceOf(address(launcher)), 0, "launcher holds no quote");

        // And it actually trades.
        uint256 got = _buy(alice, token, 1 ether);
        assertGt(got, 0, "buy delivers tokens");
        assertGt(_sell(alice, token, got), 0, "sell delivers quote");
    }

    function test_minimum_liquidity_is_accounted_not_ignored() public {
        (address token, address pair) = _launchDefault();
        V2Launcher.Launch memory L = launcher.getLaunch(token);

        // The pair burns 1000 wei of LP to address(0) on the first mint. That dust is
        // unrecoverable by construction, so total = ours + exactly MINIMUM_LIQUIDITY.
        assertEq(IUniswapV2Pair(pair).totalSupply(), L.lpMinted + 1000, "lpMinted + MINIMUM_LIQUIDITY");
        assertEq(IERC20(pair).balanceOf(address(0)), 1000, "MINIMUM_LIQUIDITY sits at address(0)");
        assertEq(IERC20(pair).balanceOf(address(locker)), L.lpMinted, "every other LP wei is locked (platform custody)");
    }

    // =========================================================================
    //  2. THE HEADLINE CLAIM: BUY *AND* SELL ARE TAXED WITH NO ROUTER OF OURS
    // =========================================================================

    function test_buy_through_uniswaps_own_router_is_taxed() public {
        (address token, address pair) = _launchDefault();
        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);

        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rToken);
        uint256 expCreator = (gross * TAX_BPS) / 10000;
        uint256 expPlatform = (gross * PLATFORM_BPS) / 10000;

        uint256 received = _buy(alice, token, 1 ether);

        assertEq(received, gross - expCreator - expPlatform, "buyer receives net of both levies");
        assertEq(IERC20(token).balanceOf(creator), expCreator, "creator tax collected");
        assertEq((IERC20(token).balanceOf(platform) - PLATFORM_CUT), expPlatform, "platform fee collected");
        // The pair paid out the FULL gross - its accounting never saw a shortfall.
        (uint256 rToken2,) = _reserves(pair, token);
        assertEq(rToken2, rToken - gross, "pair balance dropped by the full output");
    }

    /// THE reason this venue exists. On v3 this same trade pays ZERO, because the v3 sell
    /// tax lives in `LaunchRouter` and this path never touches it.
    function test_sell_through_uniswaps_own_router_is_taxed() public {
        (address token, address pair) = _launchDefault();
        uint256 held = _buy(alice, token, 1 ether);

        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 platformBefore = IERC20(token).balanceOf(platform);
        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);

        uint256 expCreator = (held * TAX_BPS) / 10000;
        uint256 expPlatform = (held * PLATFORM_BPS) / 10000;
        uint256 netIn = held - expCreator - expPlatform;

        uint256 quoteOut = _sell(alice, token, held);

        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, expCreator, "creator taxed on the SELL");
        assertEq(IERC20(token).balanceOf(platform) - platformBefore, expPlatform, "platform fee on the SELL");
        assertEq(IERC20(token).balanceOf(alice), 0, "seller is out of the position");

        // The pair priced the NET input, exactly - no more, no less. This is the precise
        // statement that the tax created no gap in the constant-product accounting.
        assertEq(quoteOut, v2router.getAmountOut(netIn, rToken, rQuote), "pair charged K on the net input");

        // And the pair credited itself with exactly the net.
        (uint256 rToken2,) = _reserves(pair, token);
        assertEq(rToken2, rToken + netIn, "reserves grew by the net, not the gross");
    }

    /// The revert that PROVES the tax reached the pair's K check instead of being absorbed
    /// somewhere upstream. `swapExactTokensForTokens` quotes the gross from reserves and
    /// demands that exact output; the pair is short by the levy and rejects the trade.
    function test_plain_swapExactTokensForTokens_reverts_on_a_taxed_sell() public {
        (address token,) = _launchDefault();
        uint256 held = _buy(alice, token, 1 ether);

        vm.startPrank(alice);
        IERC20(token).approve(address(v2router), held);
        vm.expectRevert(bytes("UniswapV2: K"));
        v2router.swapExactTokensForTokens(held, 0, _path(token, address(weth)), alice, DL);
        vm.stopPrank();
    }

    /// A trader who skips the router entirely - raw transfer into the pair, then `swap`
    /// by hand - is taxed the same way. There is no route around a transfer hook.
    function test_a_hand_rolled_swap_that_skips_every_router_is_still_taxed() public {
        (address token, address pair) = _launchDefault();
        uint256 held = _buy(alice, token, 1 ether);

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        uint256 creatorBefore = IERC20(token).balanceOf(creator);

        uint256 netIn = held - (held * TAX_BPS) / 10000 - (held * PLATFORM_BPS) / 10000;
        uint256 out = v2router.getAmountOut(netIn, rToken, rQuote);

        vm.startPrank(alice);
        IERC20(token).transfer(pair, held); // taxed on the way in
        bool tokenIsToken0 = IUniswapV2Pair(pair).token0() == token;
        IUniswapV2Pair(pair).swap(tokenIsToken0 ? 0 : out, tokenIsToken0 ? out : 0, alice, "");
        vm.stopPrank();

        assertEq(weth.balanceOf(alice), out, "hand-rolled swap gets only what the net buys");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, (held * TAX_BPS) / 10000, "still taxed");
    }

    /// The creator is NOT on the exempt list. A tax the founder can walk past is a courtesy.
    function test_the_creator_pays_the_same_sell_tax_as_everyone_else() public {
        (address token,) = _launchDefault();
        uint256 held = _buy(creator, token, 1 ether);
        // The buy tax already landed on the creator (they are the treasury), so measure the
        // sell leg against the balance immediately before it.
        uint256 before = IERC20(token).balanceOf(creator);
        assertGe(before, held, "creator holds their buy plus the tax they earned");

        uint256 platformBefore = IERC20(token).balanceOf(platform);
        _sell(creator, token, held);
        assertEq(
            IERC20(token).balanceOf(platform) - platformBefore,
            (held * PLATFORM_BPS) / 10000,
            "creator's own sell pays the platform fee"
        );
        // The creator's creator-tax cut comes straight back to them (they ARE the treasury),
        // but it was levied: the pair received the net, which is what the price sees.
        assertEq(IERC20(token).balanceOf(creator), before - held + (held * TAX_BPS) / 10000, "levied, then rebated");
    }

    /// Removing liquidity pays out of the pair, which is the same direction as a buy - so it
    /// is taxed too. Otherwise "add liquidity, then remove it" would be an untaxed exit.
    function test_removing_liquidity_is_taxed_like_a_buy() public {
        V2Launcher.LaunchParams memory p = _params();
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM;
        p.lockDuration = 90 days;
        (address token, address pair) = _launch(p);

        vm.warp(block.timestamp + 91 days);
        vm.prank(platformOwner);
        locker.unlock(token);

        uint256 lp = IERC20(pair).balanceOf(platformOwner);
        (uint256 rToken,) = _reserves(pair, token);
        uint256 grossOut = lp * rToken / IUniswapV2Pair(pair).totalSupply();
        uint256 platformBefore = IERC20(token).balanceOf(platform);

        vm.startPrank(platformOwner);
        IERC20(pair).transfer(pair, lp);
        IUniswapV2Pair(pair).burn(platformOwner);
        vm.stopPrank();

        assertEq(
            IERC20(token).balanceOf(platform) - platformBefore,
            (grossOut * PLATFORM_BPS) / 10000,
            "LP removal pays the platform fee too"
        );
    }

    /// v3 caps what a token can charge at all - it is only "6%-safe" because the sell side
    /// is not on the token. A v2 pair prices whatever actually arrives, so the rate is not
    /// bounded by the venue: 31% off BOTH legs still round-trips.
    function test_a_thirty_one_percent_levy_still_round_trips_on_both_legs() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000; // 30% creator + 1% platform
        p.launchTaxDuration = 1 hours;
        (address token, address pair) = _launch(p);

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rToken);
        uint256 held = _buy(alice, token, 1 ether);
        assertEq(held, gross - (gross * 3000) / 10000 - (gross * PLATFORM_BPS) / 10000, "31% off the buy");

        (rToken, rQuote) = _reserves(pair, token);
        uint256 netIn = held - (held * 3000) / 10000 - (held * PLATFORM_BPS) / 10000;
        assertEq(_sell(alice, token, held), v2router.getAmountOut(netIn, rToken, rQuote), "31% off the sell");
    }

    // =========================================================================
    //  3. K-INVARIANT, SKIM AND SYNC
    // =========================================================================

    /// The classic way a fee-on-transfer token bleeds to sandwichers is by sending its own
    /// fee TO THE PAIR: the pair's balance then exceeds its reserves and anyone can `skim`
    /// it or `sync` it into the price. This token's levy leaves for the treasury, so the
    /// surplus is permanently zero and `skim` pays a skimmer nothing.
    function test_the_tax_leaves_nothing_on_the_pair_for_skim_or_sync_to_capture() public {
        (address token, address pair) = _launchDefault();
        uint256 held = _buy(alice, token, 1 ether);
        _sell(alice, token, held / 2);

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        assertEq(IERC20(token).balanceOf(pair), rToken, "no token surplus after a taxed sell");
        assertEq(weth.balanceOf(pair), rQuote, "no quote surplus after a taxed sell");

        vm.prank(bob);
        IUniswapV2Pair(pair).skim(bob);
        assertEq(IERC20(token).balanceOf(bob), 0, "skim pays a skimmer nothing");
        assertEq(weth.balanceOf(bob), 0, "skim pays a skimmer nothing");

        // sync() is likewise a no-op: there is nothing unaccounted to bake into the price.
        IUniswapV2Pair(pair).sync();
        (uint256 rToken2, uint256 rQuote2) = _reserves(pair, token);
        assertEq(rToken2, rToken, "sync moves no token reserve");
        assertEq(rQuote2, rQuote, "sync moves no quote reserve");
    }

    /// Force-feeding the pair does not mint value out of the tax accounting: the donation is
    /// itself taxed on the way in, and `sync` only credits the pair with what arrived.
    function test_force_feeding_the_pair_then_syncing_pays_the_donor_nothing() public {
        (address token, address pair) = _launchDefault();
        uint256 held = _buy(griefer, token, 1 ether);

        (uint256 rTokenBefore,) = _reserves(pair, token);
        uint256 quoteBefore = weth.balanceOf(griefer);

        vm.prank(griefer);
        IERC20(token).transfer(pair, held);
        IUniswapV2Pair(pair).sync();

        (uint256 rTokenAfter,) = _reserves(pair, token);
        uint256 netIn = held - (held * TAX_BPS) / 10000 - (held * PLATFORM_BPS) / 10000;
        assertEq(rTokenAfter, rTokenBefore + netIn, "the pair banked the NET donation");
        assertEq(weth.balanceOf(griefer), quoteBefore, "the donor got nothing back");
        assertEq(IERC20(token).balanceOf(griefer), 0, "and kept nothing");
    }

    /// A sandwich around a taxed sell cannot mine the tax. The attacker's own two legs are
    /// taxed at the same rate, which is strictly more than the price improvement the
    /// victim's shrunken (net) trade leaves on the table.
    function test_a_sandwich_around_a_taxed_sell_loses_money() public {
        (address token,) = _launchDefault();
        uint256 victimBag = _buy(alice, token, 2 ether);

        uint256 attackerSpend = 3 ether;
        uint256 attackerBag = _buy(bob, token, attackerSpend); // front-run
        _sell(alice, token, victimBag); // the victim's taxed sell
        uint256 back = _sell(bob, token, attackerBag); // back-run

        assertLt(back, attackerSpend, "the sandwich returns less quote than it cost");
    }

    // =========================================================================
    //  4. LP DISPOSITION
    // =========================================================================

    /// Owner decision 2026-10-17: ONE disposition. Every other mode is REFUSED, never
    /// silently rewritten - a caller that showed its user "burned" or "creator lock" must fail.
    function test_every_retired_lp_mode_is_refused() public {
        V2Launcher.LpMode[3] memory retired =
            [V2Launcher.LpMode.LOCK, V2Launcher.LpMode.BURN, V2Launcher.LpMode.PLATFORM];
        for (uint256 i; i < 3; i++) {
            V2Launcher.LaunchParams memory p = _params();
            p.lpMode = retired[i];
            p.lockDuration = 365 days;
            weth.mint(creator, p.quoteAmount);
            vm.startPrank(creator);
            weth.approve(address(launcher), p.quoteAmount);
            vm.expectRevert(V2Launcher.LpModeRetired.selector);
            launcher.launch(p);
            vm.stopPrank();
        }
    }

    /// Exactly 90 days whatever `lockDuration` says (0, below the floor, or above it), the
    /// locker custodies it, and only the PLATFORM is ever paid.
    function test_lp_is_locked_exactly_ninety_days_for_the_platform_whatever_is_requested() public {
        uint32[4] memory asked = [uint32(0), 1 days, 90 days, 400 days];
        for (uint256 i; i < 4; i++) {
            V2Launcher.LaunchParams memory p = _params();
            p.lockDuration = asked[i];
            p.salt = bytes32(uint256(0x900 + i));
            (address token, address pair) = _launch(p);

            V2Launcher.Launch memory L = launcher.getLaunch(token);
            assertTrue(L.lpMode == V2Launcher.LpMode.TIMED_PLATFORM, "the one mode");
            assertEq(IERC20(pair).balanceOf(address(locker)), L.lpMinted, "locker custodies the LP");
            assertEq(L.unlockTime, uint64(block.timestamp + 90 days), "exactly 90 days");
            (, address ben, uint256 amt, uint64 ut, bool exists,,, bool secured) = locker.lockInfo(token);
            assertEq(ben, platformOwner, "beneficiary = the platform");
            assertEq(amt, L.lpMinted);
            assertEq(ut, L.unlockTime, "the public unlock-time view");
            assertTrue(exists && secured, "lock is backed by a real balance");
            assertTrue(locker.platformCustody(token));
        }
    }

    function test_lock_mode_is_genuinely_locked_for_at_least_ninety_days() public {
        V2Launcher.LaunchParams memory p = _params();
        p.lockDuration = 1 days; // ignored
        (address token, address pair) = _launch(p);

        V2Launcher.Launch memory L = launcher.getLaunch(token);
        assertEq(IERC20(pair).balanceOf(address(locker)), L.lpMinted, "locker custodies the LP");
        assertEq(L.unlockTime, uint64(block.timestamp + 90 days), "exactly MIN_LOCK");

        vm.prank(platformOwner);
        vm.expectRevert(V2LpLocker.StillLocked.selector);
        locker.unlock(token);

        // Neither a stranger nor the creator.
        vm.warp(block.timestamp + 90 days);
        vm.prank(bob);
        vm.expectRevert(V2LpLocker.NotAuthorized.selector);
        locker.unlock(token);
        vm.prank(creator);
        vm.expectRevert(V2LpLocker.NotAuthorized.selector);
        locker.unlock(token);

        // The platform, at exactly the unlock time, with the loud event.
        vm.expectEmit(true, true, true, true, address(locker));
        emit V2LpLocker.PlatformWithdrawn(token, pair, platformOwner, L.lpMinted);
        vm.prank(platformOwner);
        locker.unlock(token);
        assertEq(IERC20(pair).balanceOf(platformOwner), L.lpMinted, "principal pays the platform");
        assertEq(IERC20(pair).balanceOf(creator), 0, "never the creator");

        vm.prank(platformOwner);
        vm.expectRevert(V2LpLocker.AlreadyWithdrawn.selector);
        locker.unlock(token);
    }

    function test_owner_can_extend_but_never_shorten_and_the_creator_cannot_repoint() public {
        V2Launcher.LaunchParams memory p = _params();
        (address token,) = _launch(p);
        (,,, uint64 unlockTime,,,,) = locker.lockInfo(token);

        vm.prank(platformOwner);
        vm.expectRevert(V2LpLocker.NotLater.selector);
        locker.extend(token, unlockTime - 1);

        vm.prank(platformOwner);
        locker.extend(token, unlockTime + 30 days);
        (,,, uint64 newUnlock,,,,) = locker.lockInfo(token);
        assertEq(newUnlock, unlockTime + 30 days, "extended");

        // The beneficiary (the platform) is the only one who can move it.
        vm.prank(creator);
        vm.expectRevert(V2LpLocker.NotBeneficiary.selector);
        locker.setBeneficiary(token, creator);

        vm.prank(platformOwner);
        vm.expectRevert(V2LpLocker.NoRenounce.selector);
        locker.renounceOwnership();
    }

    /// The fungibility trap: LP is an ERC-20, so `balanceOf(this) >= amount` is NOT proof of
    /// custody once the locker holds LP for more than one launch on the same pair. A second
    /// registration must be backed by FREE balance, not by the first launch's tokens.
    function test_locker_refuses_to_promise_lp_it_has_already_promised() public {
        V2Launcher.LaunchParams memory p = _params();
        (address token, address pair) = _launch(p);

        assertEq(locker.heldOf(pair), launcher.getLaunch(token).lpMinted, "held is tracked per pair");

        vm.prank(address(launcher));
        vm.expectRevert(V2LpLocker.NotHeld.selector);
        locker.register(address(0xBEEF), pair, 1, creator, uint64(block.timestamp + 90 days));

        // ... and a lock shorter than the floor is refused outright rather than silently
        // weakened, so the locker and the launcher can never drift apart.
        deal(pair, address(locker), IERC20(pair).balanceOf(address(locker)) + 1 ether);
        vm.prank(address(launcher));
        vm.expectRevert(V2LpLocker.BelowMinLock.selector);
        locker.register(address(0xBEEF), pair, 1 ether, creator, uint64(block.timestamp + 89 days));
    }

    function test_locker_register_is_launcher_only() public {
        V2Launcher.LaunchParams memory p = _params();
        (, address pair) = _launch(p);
        vm.prank(bob);
        vm.expectRevert(V2LpLocker.NotLaunchpad.selector);
        locker.register(address(0xBEEF), pair, 1, bob, uint64(block.timestamp + 90 days));
    }

    // =========================================================================
    //  5. ANTI-SNIPE
    // =========================================================================

    function test_max_buy_cap_binds_then_expires() public {
        V2Launcher.LaunchParams memory p = _params();
        p.maxBuyWindow = 1 hours;
        p.maxBuyBps = 50; // 0.5% of supply
        (address token,) = _launch(p);

        assertTrue(V2LaunchToken(token).maxBuyActive(), "cap is live at launch");

        // ~0.99% of supply: over the cap. The pair wraps the revert in TRANSFER_FAILED
        // because v2 pays out through a low-level call - what matters is that it reverts.
        weth.mint(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(v2router), 1 ether);
        vm.expectRevert(bytes("UniswapV2: TRANSFER_FAILED"));
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(address(weth), token), alice, DL
        );
        vm.stopPrank();

        // Under the cap: fine.
        assertGt(_buy(alice, token, 0.4 ether), 0, "a compliant buy goes through");

        // After the window: the cap is gone.
        vm.warp(block.timestamp + 1 hours + 1);
        assertFalse(V2LaunchToken(token).maxBuyActive(), "cap expired");
        assertGt(_buy(bob, token, 1 ether), 0, "the same buy now succeeds");
    }

    /// Metered on the GROSS pool output, not on what the buyer nets. A net cap silently
    /// widens as the tax rises, which would let a 30%-launch-tax sniper take 1.43x the slice.
    function test_max_buy_is_metered_on_the_gross_output() public {
        V2Launcher.LaunchParams memory p = _params();
        p.maxBuyWindow = 1 hours;
        p.maxBuyBps = 50;
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        (address token, address pair) = _launch(p);

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        uint128 cap = V2LaunchToken(token).maxBuyTokens();

        // Find an input whose GROSS output sits just above the cap. Under a gross meter it
        // must revert even though the buyer would only NET 69% of it.
        uint256 quoteIn = (rQuote * uint256(cap) * 1000) / ((rToken - cap) * 997) + 1e12;
        assertGt(v2router.getAmountOut(quoteIn, rQuote, rToken), cap, "gross is over the cap");

        weth.mint(alice, quoteIn);
        vm.startPrank(alice);
        weth.approve(address(v2router), quoteIn);
        vm.expectRevert(bytes("UniswapV2: TRANSFER_FAILED"));
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            quoteIn, 0, _path(address(weth), token), alice, DL
        );
        vm.stopPrank();
    }

    function test_launch_tax_holds_until_BOTH_time_and_volume_windows_clear() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000; // 30% at launch
        p.launchTaxDuration = 1 hours;
        (address token,) = _launch(p);

        assertEq(V2LaunchToken(token).currentTaxBps(), 3000, "elevated at t=0");

        // TIME alone does not clear it. Half the decay window has run - the time axis has
        // stepped down twice on its own - but no volume has been absorbed, so the SALES
        // axis pins the rate at the full launch rate. This is the hole a plain timer leaves.
        vm.warp(block.timestamp + 30 minutes);
        assertEq(V2LaunchToken(token).currentTaxBps(), 3000, "half the clock, zero volume -> still full rate");

        // VOLUME alone does not clear it either. Buying past the 2%-of-supply sales window
        // releases the SALES axis, and the rate falls only as far as the CLOCK allows.
        _buy(alice, token, 3 ether); // > 2% of supply
        uint16 midway = V2LaunchToken(token).currentTaxBps();
        assertLt(midway, 3000, "sales axis released");
        assertGt(midway, TAX_BPS, "but the clock still holds it above base");

        // Both cleared -> base.
        vm.warp(block.timestamp + 31 minutes);
        assertEq(V2LaunchToken(token).currentTaxBps(), TAX_BPS, "decayed to base");
    }

    function test_a_buyer_cannot_discount_their_own_tax_with_their_own_volume() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        (address token, address pair) = _launch(p);

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(3 ether, rQuote, rToken);
        uint256 received = _buy(alice, token, 3 ether);
        // Rate read PRE-trade: 30% + 1%, on the whole order.
        assertEq(received, gross - (gross * 3000) / 10000 - (gross * PLATFORM_BPS) / 10000, "full rate on the whole order");
    }

    // =========================================================================
    //  6. THE PAIR MAY ALREADY EXIST
    // =========================================================================

    /// Our token address is a CREATE2 address, so it is predictable before it exists and
    /// anyone can call `createPair` on it first - and donate quote into it. A pair with no
    /// LP belongs to nobody, so the launch adopts it and absorbs the donation instead of
    /// handing a griefer a denial of service for the price of one wei.
    function test_a_pre_created_pair_with_a_donation_does_not_break_the_launch() public {
        V2Launcher.LaunchParams memory p = _params();
        address predicted = launcher.predictToken(creator, p);

        vm.prank(griefer);
        address squatted = v2factory.createPair(predicted, address(weth));
        weth.mint(griefer, 5 ether);
        vm.prank(griefer);
        weth.transfer(squatted, 5 ether); // force-fed before we ever ran

        (address token, address pair) = _launch(p);
        assertEq(token, predicted, "landed on the predicted address");
        assertEq(pair, squatted, "adopted the squatter's pair");

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        assertEq(rToken, SUPPLY - PLATFORM_CUT, "whole supply less the 1% still seeded");
        assertEq(rQuote, SEED_QUOTE + 5 ether, "the donation was absorbed into the locked LP");
        assertEq(weth.balanceOf(pair), rQuote, "nothing left over to skim");

        // The griefer paid 5 ether into a position they do not own a wei of.
        assertEq(IERC20(pair).balanceOf(griefer), 0, "the donor owns no LP");
        assertEq(IERC20(pair).balanceOf(address(locker)), launcher.getLaunch(token).lpMinted, "all of it is locked");
    }

    /// A pair that already has LP minted means somebody else set the price and owns part of
    /// the opening liquidity. Refuse rather than mint into it; the creator retries with a
    /// different salt. (Unreachable through an honest factory - the launcher holds the whole
    /// supply - which is exactly why it is asserted against a hostile one.)
    function test_a_pair_that_already_has_lp_is_refused() public {
        StubFactory evil = new StubFactory(1, address(0));
        V2Launcher l2 = new V2Launcher(address(evil), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        l2.setQuote(address(weth), true, 1 ether, 0);

        V2Launcher.LaunchParams memory p = _params();
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(l2), p.quoteAmount);
        vm.expectRevert(V2Launcher.PairNotVirgin.selector);
        l2.launch(p);
        vm.stopPrank();
    }

    /// The factory is injected config. A pair whose two assets are not ours is rejected
    /// rather than seeded, so a misconfigured or hostile factory cannot redirect the supply.
    function test_a_factory_returning_the_wrong_pair_is_rejected() public {
        StubFactory evil = new StubFactory(0, address(0xDEAD5A1D));
        V2Launcher l2 = new V2Launcher(address(evil), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        l2.setQuote(address(weth), true, 1 ether, 0);

        V2Launcher.LaunchParams memory p = _params();
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(l2), p.quoteAmount);
        vm.expectRevert(V2Launcher.PairMismatch.selector);
        l2.launch(p);
        vm.stopPrank();
    }

    // =========================================================================
    //  6b. SLIPPAGE - v2 HAS NONE OF ITS OWN
    // =========================================================================

    /// A v2 pair enforces no minimum output; that lives entirely in the router, and only the
    /// `...SupportingFeeOnTransferTokens` variants measure it on the RECIPIENT'S balance
    /// delta - i.e. net of the levy. So the number a frontend signs must be the net, and a
    /// caller who signs the raw `getAmountsOut` quote is correctly rejected rather than
    /// silently short-changed.
    function test_slippage_is_enforced_on_the_net_received_not_the_pool_quote() public {
        (address token, address pair) = _launchDefault();
        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);

        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rToken);
        uint256 net = gross - (gross * TAX_BPS) / 10000 - (gross * PLATFORM_BPS) / 10000;
        // The two cuts are floored INDEPENDENTLY, so the trader keeps up to 1 wei more than
        // a single combined-rate floor would leave them. Rounding never favours the levy.
        assertGe(net, (gross * (10000 - TAX_BPS - PLATFORM_BPS)) / 10000, "rounding favours the trader");
        // Two independent floors vs one combined floor differ by at most 2 wei.
        assertApproxEqAbs(net, (gross * (10000 - TAX_BPS - PLATFORM_BPS)) / 10000, 2, "net ~= gross less totalFeeBps");
        assertEq(V2LaunchToken(token).totalFeeBps(), TAX_BPS + PLATFORM_BPS, "the token quotes its own levy");

        weth.mint(alice, 2 ether);
        vm.startPrank(alice);
        weth.approve(address(v2router), 2 ether);

        // Signing the raw pool quote reverts - the levy is not a hidden loss.
        vm.expectRevert(bytes("UniswapV2Router: INSUFFICIENT_OUTPUT_AMOUNT"));
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, gross, _path(address(weth), token), alice, DL
        );

        // Signing the net goes through, exactly.
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, net, _path(address(weth), token), alice, DL
        );
        vm.stopPrank();
        assertEq(IERC20(token).balanceOf(alice), net, "delivered exactly the net that was signed");
    }

    // =========================================================================
    //  7. HOSTILE QUOTE / REENTRANCY
    // =========================================================================

    /// The quote allowlist is the only defence against a hostile pairing asset, so what a
    /// slip past it costs matters. A fee-on-transfer quote does NOT corrupt the launch:
    /// the seed is minted from the pair's realised balances, so the pool simply opens at the
    /// price the surviving quote implies, the LP is still fully locked, and the launcher
    /// still walks away holding nothing.
    function test_a_fee_on_transfer_quote_shifts_the_price_but_strands_nothing() public {
        FotQuote fot = new FotQuote();
        launcher.setQuote(address(fot), true, 1 ether, 0);

        V2Launcher.LaunchParams memory p = _params();
        p.quote = address(fot);
        p.salt = bytes32(uint256(11));

        fot.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        fot.approve(address(launcher), p.quoteAmount);
        (address token, address pair) = launcher.launch(p);
        vm.stopPrank();

        (uint256 rToken, uint256 rQuote) = _reserves(pair, token);
        assertEq(rToken, SUPPLY - PLATFORM_CUT, "the whole supply (less the 1%) still landed");
        assertEq(rQuote, (SEED_QUOTE * 95) / 100, "only the surviving quote is in the pool");
        assertEq(fot.balanceOf(pair), rQuote, "reserves match balances - nothing skimmable");
        assertEq(fot.balanceOf(address(launcher)), 0, "launcher strands nothing");
        assertEq(IERC20(pair).balanceOf(address(locker)), launcher.getLaunch(token).lpMinted, "LP still fully locked");
    }

    function test_a_reentrant_quote_cannot_reenter_the_launch() public {
        ReentrantQuote evilQuote = new ReentrantQuote();
        launcher.setQuote(address(evilQuote), true, 1 ether, 0);

        V2Launcher.LaunchParams memory p = _params();
        p.quote = address(evilQuote);
        p.salt = bytes32(uint256(7));

        V2Launcher.LaunchParams memory inner = p;
        inner.salt = bytes32(uint256(8));
        evilQuote.arm(address(launcher), abi.encodeCall(V2Launcher.launch, (inner)));

        evilQuote.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        evilQuote.approve(address(launcher), p.quoteAmount);
        launcher.launch(p);
        vm.stopPrank();

        assertTrue(evilQuote.tried(), "the quote did try to reenter");
        assertFalse(evilQuote.innerSucceeded(), "and the guard stopped it");
    }

    // =========================================================================
    //  8. FEE SPLIT
    // =========================================================================

    /// R4/R10. THE THREE-WAY SPLIT IS THREE-WAY, and on this venue that is the whole test.
    ///
    /// This test used to assert `creator == pot - marketing` with `holdersBps == 3000` set on
    /// the very launch it was checking - i.e. it asserted, in so many words, that the holders'
    /// 30% was the creator's. It passed for exactly as long as the bug lived, which is what a
    /// test asserting the wrong thing does. On a v2 pair EVERY leg of the levy arrives as the
    /// launch TOKEN (the pair prices a swap off its own balance afterwards, which is what lets
    /// the sell leg carry a fee at all), the vault paid the holders' bps of the QUOTE side only,
    /// and with no `quoteSkimBps` no quote ever arrives - so holders were paid zero, silently,
    /// for ever, and the accounting called it creator revenue.
    function test_fee_split_routes_the_creator_tax_into_the_rewards_vault() public {
        V2Launcher.LaunchParams memory p = _params();
        p.holdersBps = 3000;
        p.marketingBps = 2000;
        p.marketing = marketing;
        (address token, address pair) = _launch(p);

        address vault = launcher.getLaunch(token).vault;
        assertTrue(vault != address(0), "vault deployed");
        assertEq(V2LaunchToken(token).treasury(), vault, "tax treasury is the vault");
        assertEq(V2LaunchToken(token).distributor(), vault, "shares tracked by the vault");
        assertTrue(RewardsVault(vault).excluded(pair), "the pair never earns dividends");
        assertTrue(RewardsVault(vault).excluded(platform), "the platform bucket is revenue, not a holding");

        // The launch was born paying holders in the launch token, because on this venue with no
        // skim there is nothing else it could ever pay them in.
        assertEq(RewardsVault(vault).rewardAsset(), token, "holders are paid in the launch token");
        assertTrue(RewardsVault(vault).taxTokenToHolders(), "and out of the token-denominated levy");

        uint256 held = _buy(alice, token, 1 ether);
        assertGt(IERC20(token).balanceOf(vault), 0, "buy tax accrued to the vault");
        _sell(alice, token, held / 2);

        uint256 pot = IERC20(token).balanceOf(vault);
        uint256 mkt = (pot * 2000) / 10000;
        uint256 holders = (pot * 3000) / 10000;

        // THE PAIR MUST NOT MOVE. Paying holders in the launch token needs no venue: the slice
        // is booked and stays in the vault. A distribution that SOLD it would push the token
        // reserve up and pull the quote reserve down - that is what a red candle is.
        (uint256 rTokBefore, uint256 rQuoteBefore) = _reserves(pair, token);
        RewardsVault(vault).distribute();
        (uint256 rTokAfter, uint256 rQuoteAfter) = _reserves(pair, token);
        assertEq(rTokAfter, rTokBefore, "not one wei of the launch token was sold into the pair");
        assertEq(rQuoteAfter, rQuoteBefore, "and no quote was drained out of it");

        assertEq(IERC20(token).balanceOf(marketing), mkt, "marketing slice paid");
        assertEq(IERC20(token).balanceOf(creator), pot - mkt - holders, "creator slice paid - and ONLY the creator's");
        // What is left in the vault is not undistributed income, it is the holders' backing.
        assertEq(RewardsVault(vault).reservedReward(), holders, "the holders' slice is booked to holders");
        assertEq(IERC20(token).balanceOf(vault), holders, "and is sitting here backing exactly that claim");

        // And it is really theirs: alice is the only eligible holder, so she can take it.
        uint256 owed = RewardsVault(vault).rewardWithdrawableOf(alice);
        assertApproxEqAbs(owed, holders, 1, "alice is owed the holders' slice");
        uint256 before = IERC20(token).balanceOf(alice);
        vm.prank(alice);
        assertEq(RewardsVault(vault).claimReward(), owed);
        assertEq(IERC20(token).balanceOf(alice), before + owed, "paid, in the launch token, untaxed");

        // Shares track real holders, and the pair is not one of them.
        assertEq(RewardsVault(vault).sharesOf(pair), 0, "pair holds no shares");
        assertEq(RewardsVault(vault).sharesOf(alice), IERC20(token).balanceOf(alice), "alice's shares track her balance");
    }

    // =========================================================================
    //  9. THE TOKEN'S POLICY IS SEALED AT LAUNCH
    // =========================================================================

    function test_no_address_can_be_exempted_or_repointed_after_the_launch() public {
        (address token, address pair) = _launchDefault();
        V2LaunchToken t = V2LaunchToken(token);

        // setPair / setDistributor are one-shot and launcher-only.
        vm.prank(bob);
        vm.expectRevert(V2LaunchToken.NotLaunchpad.selector);
        t.setPair(bob);

        vm.prank(address(launcher));
        vm.expectRevert(V2LaunchToken.AlreadySet.selector);
        t.setPair(bob);

        vm.prank(bob);
        vm.expectRevert(V2LaunchToken.NotLaunchpad.selector);
        t.setDistributor(bob);

        // The exempt set is exactly what the constructor wrote. In particular the CREATOR,
        // the treasury and the pair are all taxable.
        assertTrue(t.taxExempt(address(launcher)), "the launcher seeded the pool");
        assertFalse(t.taxExempt(platform), "the platform is NOT exempt (it holds 1% of supply)");
        assertFalse(t.taxExempt(creator), "the creator is NOT exempt");
        assertFalse(t.taxExempt(t.treasury()), "the treasury is NOT exempt");
        assertFalse(t.taxExempt(pair), "the pair is NOT exempt");
    }

    /// The token refuses to name a pair that is also a fee sink - which is what would let a
    /// levy land back inside the pool and become skimmable.
    function test_a_pair_that_is_also_a_fee_sink_is_refused() public {
        V2LaunchToken t = new V2LaunchToken(
            V2LaunchToken.Config({
                name: "X",
                symbol: "X",
                metadataURI: "",
                supply: SUPPLY,
                creator: creator,
                treasury: creator,
                baseTaxBps: 100,
                launchTaxBps: 0,
                launchTaxDuration: 0,
                maxBuyWindow: 0,
                maxBuyTokens: 0,
                maxSellWindow: 0,
                maxSellTokens: 0,
                platformRecipient: platform,
                platformFeeBps: PLATFORM_BPS,
                burnBps: 0,
                quoteSkimBps: 0
            })
        );
        vm.expectRevert(V2LaunchToken.PairIsASink.selector);
        t.setPair(creator); // == treasury
        vm.expectRevert(V2LaunchToken.PairIsASink.selector);
        t.setPair(platform); // == platform recipient
        vm.expectRevert(V2LaunchToken.ZeroAddress.selector);
        t.setPair(address(0));
    }

    // =========================================================================
    //  10. LAUNCH VALIDATION
    // =========================================================================

    function test_launch_validation() public {
        V2Launcher.LaunchParams memory p = _params();

        p.category = V2Launcher.Category.MEME;
        p.taxBps = 300; // over the 2% MEME cap
        vm.expectRevert(V2Launcher.TaxCap.selector);
        launcher.launch(p);

        p = _params();
        p.launchTaxBps = 3100;
        p.launchTaxDuration = 1 hours;
        vm.expectRevert(V2Launcher.LaunchTaxTooHigh.selector);
        launcher.launch(p);

        p = _params();
        p.launchTaxBps = 2000; // elevated but no decay window -> a setting that does nothing
        vm.expectRevert(V2Launcher.LaunchTaxPairing.selector);
        launcher.launch(p);

        p = _params();
        p.launchTaxBps = 2000;
        p.launchTaxDuration = 8 days;
        vm.expectRevert(V2Launcher.LaunchTaxWindow.selector);
        launcher.launch(p);

        p = _params();
        p.maxBuyWindow = 1 hours; // window with no cap
        vm.expectRevert(V2Launcher.MaxBuyConfig.selector);
        launcher.launch(p);

        p = _params();
        p.maxBuyWindow = 2 days;
        p.maxBuyBps = 100;
        vm.expectRevert(V2Launcher.MaxBuyConfig.selector);
        launcher.launch(p);

        p = _params();
        p.quote = address(new MockERC20("Nope", "NOPE", 18, 0));
        vm.expectRevert(V2Launcher.BadQuote.selector);
        launcher.launch(p);

        // A v2 pair needs BOTH legs funded, so a floor on the opening quote is not optional:
        // without it a launch opens at a price one wei can move.
        p = _params();
        p.quoteAmount = 0.5 ether;
        vm.expectRevert(V2Launcher.ThinLiquidity.selector);
        launcher.launch(p);

        p = _params();
        p.holdersBps = 6000;
        p.marketingBps = 5000;
        vm.expectRevert(V2Launcher.BadSplit.selector);
        launcher.launch(p);
    }

    function test_quote_config_is_admin_only_and_creation_fee_is_charged() public {
        vm.prank(bob);
        vm.expectRevert(V2Launcher.NotAdmin.selector);
        launcher.setQuote(address(weth), true, 1 ether, 0);

        launcher.setQuote(address(weth), true, 1 ether, 2 ether);
        V2Launcher.LaunchParams memory p = _params();

        weth.mint(creator, p.quoteAmount + 2 ether);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount + 2 ether);
        launcher.launch(p);
        vm.stopPrank();
        assertEq(weth.balanceOf(platform), 2 ether, "creation fee charged in the quote");

        launcher.transferAdmin(bob);
        assertEq(launcher.admin(), bob, "admin rotated");
    }

    function test_platform_fee_is_capped_at_construction() public {
        vm.expectRevert(V2Launcher.BadFee.selector);
        new V2Launcher(address(v2factory), platform, 201, address(vaultFactory), platformOwner);
    }

    // =========================================================================
    //  11. FUZZ: THE LEVY NEVER EXCEEDS THE TRANSFER, IN EITHER DIRECTION
    // =========================================================================

    function testFuzz_every_taxed_leg_conserves_supply(uint96 quoteIn, uint16 sellPct) public {
        quoteIn = uint96(bound(quoteIn, 1e12, 20 ether));
        sellPct = uint16(bound(sellPct, 1, 10000));
        (address token, address pair) = _launchDefault();

        uint256 got = _buy(alice, token, quoteIn);
        uint256 toSell = (got * sellPct) / 10000;
        if (toSell > 0) _sell(alice, token, toSell);

        // Nothing is minted or destroyed by the levy: every wei is in one of five places.
        uint256 total = IERC20(token).balanceOf(pair) + IERC20(token).balanceOf(alice)
            + IERC20(token).balanceOf(creator) + IERC20(token).balanceOf(platform)
            + IERC20(token).balanceOf(address(launcher));
        assertEq(total, SUPPLY, "supply conserved across taxed legs");
        // And the pair is never left holding an unaccounted surplus.
        (uint256 rToken,) = _reserves(pair, token);
        assertEq(IERC20(token).balanceOf(pair), rToken, "no skimmable surplus, ever");
    }

    // =========================================================================
    //  12. THE PER-TX MAX SELL, AND THE FENCE THAT KEEPS IT FROM BEING A HONEYPOT
    // =========================================================================
    //
    //  A max-sell is the mirror of the max-buy and it is also, one bad parameter away,
    //  the commonest scam construction on BSC: buys work, sells do not. So these tests
    //  are in two halves. The first half is that the feature does its job. The second
    //  half - and the one that matters - is that the honeypot SHAPE cannot be built,
    //  including by someone who skips the launcher entirely and deploys the token by hand.

    /// A cap in the same shape the buy side uses: it binds, and then it stops, for ever.
    function test_max_sell_cap_binds_then_expires() public {
        V2Launcher.LaunchParams memory p = _params();
        p.maxSellWindow = 1 hours;
        p.maxSellBps = 100; // 1% of supply
        (address token,) = _launch(p);

        V2LaunchToken t = V2LaunchToken(token);
        assertTrue(t.maxSellActive(), "cap is live at launch");
        assertEq(t.maxSellTokens(), (SUPPLY * 100) / 10000, "1% of supply");

        uint256 bag = _buy(alice, token, 5 ether);
        assertGt(bag, t.maxSellTokens(), "alice really is holding more than one ticket's worth");

        // The whole bag at once: refused. The router wraps it because v2 moves the seller's
        // input with a low-level call - what matters is that the pair never receives it.
        vm.startPrank(alice);
        IERC20(token).approve(address(v2router), bag);
        vm.expectRevert(bytes("TransferHelper: TRANSFER_FROM_FAILED"));
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            bag, 0, _path(token, address(weth)), alice, DL
        );
        vm.stopPrank();

        // Under the cap: fine. The cap slows a dump down, it does not stop an exit.
        assertGt(_sell(alice, token, t.maxSellTokens() / 2), 0, "a compliant sell goes through");

        // And once the window has run it is gone, permanently.
        vm.warp(block.timestamp + 1 hours + 1);
        assertFalse(t.maxSellActive(), "cap expired");
        assertGt(_sell(alice, token, IERC20(token).balanceOf(alice)), 0, "the whole bag now sells in one go");
    }

    /// Metered on the GROSS transfer, which is what stops the anti-snipe tax from quietly
    /// widening the cap. If it were metered on what the pair NETS, a 30% launch tax would
    /// let a seller push 1.43x the configured slice through in one transaction - and the
    /// minutes when the tax is highest are exactly the minutes when the book is thinnest.
    function test_the_sell_cap_is_metered_gross_so_the_tax_cannot_widen_it() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000; // 30%, the anti-snipe ceiling
        p.launchTaxDuration = 1 hours;
        p.maxSellWindow = 1 hours;
        p.maxSellBps = 100;
        (address token, address pair) = _launch(p);

        V2LaunchToken t = V2LaunchToken(token);
        assertGt(t.currentTaxBps(), 2000, "the launch tax really is elevated for this test");
        uint256 cap = t.maxSellTokens();

        _buy(alice, token, 5 ether);
        assertGt(IERC20(token).balanceOf(alice), cap + 1, "alice can afford to try both");

        // Straight at the pair rather than through the router, so the boundary is exact.
        // A transfer to the pair IS a sell as far as the token is concerned.
        vm.prank(alice);
        vm.expectRevert(V2LaunchToken.MaxSell.selector);
        IERC20(token).transfer(pair, cap + 1);

        // Exactly the cap passes. Under a NET reading, everything up to cap/(1 - 31%) would
        // have passed too, so the previous line failing is the whole assertion.
        vm.prank(alice);
        assertTrue(IERC20(token).transfer(pair, cap), "the cap itself is allowed");
    }

    /// THE HONEYPOT SHAPE IS UNREACHABLE. Four ways to build "you can buy but you cannot
    /// sell", all refused - and refused at BOTH levels, because a launcher-only check is
    /// only a guarantee for tokens this launcher happened to mint.
    function test_the_honeypot_shape_is_unreachable() public {
        // ── level 1: the launcher, where a creator gets a named error ──
        V2Launcher.LaunchParams memory p = _params();

        p.maxSellWindow = 1 days + 1; // a cap that outlives the day it launched
        p.maxSellBps = 100;
        vm.expectRevert(V2Launcher.MaxSellConfig.selector);
        launcher.launch(p);

        p.maxSellWindow = 3650 days; // "ten years" - the cage, stated plainly
        vm.expectRevert(V2Launcher.MaxSellConfig.selector);
        launcher.launch(p);

        p.maxSellWindow = 1 hours;
        p.maxSellBps = 9; // 0.09% of supply, just under the floor
        vm.expectRevert(V2Launcher.MaxSellConfig.selector);
        launcher.launch(p);

        p.maxSellBps = 0; // a window with no size: a setting that does nothing
        vm.expectRevert(V2Launcher.MaxSellConfig.selector);
        launcher.launch(p);

        p.maxSellWindow = 0;
        p.maxSellBps = 100; // a size with no window: a cap that never expires
        vm.expectRevert(V2Launcher.MaxSellConfig.selector);
        launcher.launch(p);

        // The boundary values themselves are legal - this is a fence, not a ban.
        p.maxSellWindow = 1 days;
        p.maxSellBps = 10;
        (address token,) = _launch(p);
        assertEq(V2LaunchToken(token).maxSellTokens(), (SUPPLY * 10) / 10000, "0.1% of supply is allowed");

        // ── level 2: the TOKEN, bypassing the launcher completely ──
        // This is the half that makes the guarantee a property of the bytecode a buyer is
        // trading against rather than of a launcher's current policy.
        V2LaunchToken.Config memory c = _cfg();
        c.maxSellWindow = 1 hours;
        c.maxSellTokens = 1; // one wei. "You can buy but you cannot sell", literally.
        vm.expectRevert(V2LaunchToken.SellCapFloor.selector);
        new V2LaunchToken(c);

        c.maxSellTokens = uint128((SUPPLY * 10) / 10000 - 1); // a hair under the floor
        vm.expectRevert(V2LaunchToken.SellCapFloor.selector);
        new V2LaunchToken(c);

        c.maxSellTokens = uint128((SUPPLY * 10) / 10000);
        c.maxSellWindow = 3650 days;
        vm.expectRevert(V2LaunchToken.SellCapWindow.selector);
        new V2LaunchToken(c);

        c.maxSellWindow = 0; // half-configured: a cap with no expiry at all
        vm.expectRevert(V2LaunchToken.SellCapPairing.selector);
        new V2LaunchToken(c);

        c.maxSellTokens = 0; // both off is the default, and is always fine
        V2LaunchToken plain = new V2LaunchToken(c);
        assertFalse(plain.maxSellActive(), "off by default");
    }

    /// The cap cannot be tightened - or introduced - once people have bought. There is no
    /// setter to call, and the values a buyer read before they bought are the values that
    /// are still there after the launcher, the creator and the platform have all had a turn.
    function test_the_sell_cap_is_immutable_after_launch() public {
        V2Launcher.LaunchParams memory p = _params();
        p.maxSellWindow = 1 hours;
        p.maxSellBps = 100;
        (address token,) = _launch(p);

        uint32 window = V2LaunchToken(token).maxSellWindow();
        uint128 cap = V2LaunchToken(token).maxSellTokens();

        // Nothing answers to a setter, whoever is asking. These selectors do not exist;
        // the assertion is that no OTHER selector quietly does the same job either, which
        // the equality checks below carry.
        for (uint256 i; i < 3; i++) {
            address who = [address(launcher), creator, platformOwner][i];
            vm.prank(who);
            (bool ok,) = token.call(abi.encodeWithSignature("setMaxSell(uint32,uint128)", uint32(1), uint128(1)));
            assertFalse(ok, "no max-sell setter exists");
            vm.prank(who);
            (ok,) = token.call(abi.encodeWithSignature("setMaxSellTokens(uint128)", uint128(1)));
            assertFalse(ok, "nor a size-only one");
        }

        _buy(alice, token, 2 ether);
        _sell(alice, token, cap / 4);
        assertEq(V2LaunchToken(token).maxSellWindow(), window, "window unchanged by trading");
        assertEq(V2LaunchToken(token).maxSellTokens(), cap, "cap unchanged by trading");
    }

    /// PUBLISHED, not merely bounded. A scanner or a launch page can state the rule as a
    /// fact from one chain read - "sells capped at 100 bps for 1 hour, until <t>" - which is
    /// the difference between a disclosed anti-dump rule and a trap.
    function test_the_sell_cap_is_published_as_a_chain_read_fact() public {
        V2Launcher.LaunchParams memory p = _params();
        p.maxSellWindow = 1 hours;
        p.maxSellBps = 100;
        (address token,) = _launch(p);
        uint64 launchedAt = uint64(block.timestamp);

        (bool capped, uint128 maxTokens, uint16 bps, uint32 window, uint64 endsAt, bool activeNow) =
            V2LaunchToken(token).sellLimit();
        assertTrue(capped, "this launch shipped a cap");
        assertEq(maxTokens, (SUPPLY * 100) / 10000);
        assertEq(bps, 100, "renders as 1% of supply");
        assertEq(window, 1 hours);
        assertEq(endsAt, launchedAt + 1 hours, "and the exact second it stops binding");
        assertTrue(activeNow);

        // `capped` and `activeNow` are different questions, and a page needs both: one is
        // "this launch has a sell rule", the other is "it applies to the trade you are
        // about to sign". After expiry the first stays true - the history is still true -
        // and the second goes false for ever.
        vm.warp(uint256(endsAt) + 1);
        (capped,,,,, activeNow) = V2LaunchToken(token).sellLimit();
        assertTrue(capped, "the launch still shipped a cap");
        assertFalse(activeNow, "but nothing is capped any more");

        // A launch with no cap says so cleanly rather than reporting a zero-size one.
        (address plain,) = _launchDefault();
        (capped, maxTokens, bps, window, endsAt, activeNow) = V2LaunchToken(plain).sellLimit();
        assertFalse(capped);
        assertEq(maxTokens, 0);
        assertEq(bps, 0);
        assertEq(endsAt, 0, "no cap, no end date to render");
        assertFalse(activeNow);
    }

    // =========================================================================
    //  13. LP CUSTODY MODES - AND THE WORD "BURN" MEANING ONE THING ONLY
    // =========================================================================

    /// TIMED custody: the locker holds it under the same 90-day floor as a creator lock,
    /// but the PLATFORM is who it pays at the end - and the creator is not.
    function test_timed_platform_custody_pays_the_platform_and_not_the_creator() public {
        V2Launcher.LaunchParams memory p = _params();
        p.lpMode = V2Launcher.LpMode.TIMED_PLATFORM;
        p.lockDuration = 1 days; // below the floor on purpose
        (address token, address pair) = _launch(p);

        V2Launcher.Launch memory L = launcher.getLaunch(token);
        assertEq(IERC20(pair).balanceOf(address(locker)), L.lpMinted, "the locker custodies it");
        assertEq(L.unlockTime, uint64(block.timestamp + 90 days), "the 90-day floor still applies");
        assertTrue(locker.platformCustody(token), "recorded as platform custody, not inferred later");

        (, address ben,,,,,, bool secured) = locker.lockInfo(token);
        assertEq(ben, platformOwner, "the platform is the beneficiary");
        assertTrue(secured);

        // The same three facts through the launcher's one-call view, which is what a token
        // page reads. It must agree with the locker rather than paraphrase it.
        (
            V2Launcher.LpMode mode,
            address holder,
            uint64 unlockTime,
            address beneficiary,
            bool recoverable
        ) = launcher.lpDisposition(token);
        assertTrue(mode == V2Launcher.LpMode.TIMED_PLATFORM);
        assertEq(holder, address(locker), "the locker is holding it right now");
        assertEq(unlockTime, L.unlockTime);
        assertEq(beneficiary, platformOwner, "and the platform is who it pays");
        assertTrue(recoverable, "which is exactly what the honest bit reports");

        // The creator is not the beneficiary and cannot release it - not before the timer
        // and not after. That is the whole difference from LpMode.LOCK.
        vm.warp(block.timestamp + 91 days);
        vm.prank(creator);
        vm.expectRevert(V2LpLocker.NotAuthorized.selector);
        locker.unlock(token);

        // The withdrawal is LOUD: a distinct event, on top of the ordinary one, that an
        // indexer can recognise without knowing which address the platform was using.
        vm.expectEmit(true, true, true, true, address(locker));
        emit V2LpLocker.PlatformWithdrawn(token, pair, platformOwner, L.lpMinted);
        vm.prank(platformOwner);
        locker.unlock(token);

        assertEq(IERC20(pair).balanceOf(platformOwner), L.lpMinted, "the platform was paid");
        assertEq(IERC20(pair).balanceOf(creator), 0, "the creator was not");
    }

    /// @dev A `V2LaunchToken.Config` with every field at a sane default, so a test that is
    /// about ONE field can set that field and nothing else. Deliberately built by hand
    /// rather than via the launcher: half the point of the honeypot fence is that it holds
    /// for a token nobody launched.
    function _cfg() internal view returns (V2LaunchToken.Config memory c) {
        c.name = "X";
        c.symbol = "X";
        c.supply = SUPPLY;
        c.creator = creator;
        c.treasury = creator;
        c.baseTaxBps = 100;
        c.platformRecipient = platform;
        c.platformFeeBps = PLATFORM_BPS;
    }
}
