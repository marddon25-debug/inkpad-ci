// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {IUniswapV2Factory, IUniswapV2Pair, IUniswapV2Router02} from "../src/v2/interfaces/IUniswapV2.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWBNB {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @notice THE PROOF, ON THE CHAIN IT WAS BUILT FOR. Everything else about the v2 venue is
/// argued against a port of `UniswapV2Pair`; this runs the same launch against PancakeSwap's
/// OWN factory, PancakeSwap's OWN pair code and PancakeSwap's OWN router, on a forked BSC,
/// with real WBNB. Nothing here is a mock and nothing here is ours except the launchpad.
///
/// What it establishes, in one lifecycle:
///   • a curve launch claims a real PancakeSwap pair at launch, virgin;
///   • it graduates into that pair at the DETERMINISTIC price - the same `gradSqrt` the v3
///     path would have minted at, re-encoded from the pair's own reserves after the fact;
///   • the pair's MINIMUM_LIQUIDITY is accounted rather than assumed away;
///   • the LP lands exactly where the launch configured it (locked to the creator, or burned);
///   • and the graduated token then trades through PancakeSwap's own router, in both
///     directions, with the creator tax applying - which is the thing a v3 graduation on BNB
///     Chain cannot deliver, because there is nothing on the other side of it.
///
/// Chain-guarded, so a normal `forge test` skips it:
///
///   ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8555 --silent &
///   ~/.foundry/bin/forge test --match-contract BscGraduation --rpc-url http://127.0.0.1:8555 -vv
///
/// A local anvil fork is state to READ. Nothing in this file broadcasts.
contract BscGraduationTest is Test {
    uint256 constant DL = type(uint256).max;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut // Launchpad.GRAD_LP_SUPPLY (internal there)

    /// PancakeSwap v2, which on BNB Chain is where the market is: ~2.66M pairs and
    /// essentially all of the routing. A v3 graduation here lands a token nobody can reach.
    address constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    /// BiSwap's v2 factory. LIVE on BNB Chain, same interface, working `createPair` - the
    /// wrong-but-alive venue R8 is about. Never wired to anything; it exists in this file so
    /// the refusal can be proved against a real fork of a real DEX rather than a mock.
    address constant BISWAP_V2_FACTORY = 0x858E3312ed3A876947EA49d572A7C42DE08af7EE;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    /// The pad's v3 factory argument. Inert on the v2 path - a launch that records the v2
    /// venue never touches it - but NOT arbitrary, and the reason is the whole of F3.
    ///
    /// `Launchpad.FEE_TIER` is 3000, and PancakeSwap v3 does not enable that tier: its ladder
    /// is 100 / 500 / 2500 / 10000. A pad constructed against PANCAKE's v3 factory can
    /// therefore open no v3 pool at all - every V3LP launch reverts inside `createPool`, and
    /// so does every CURVE launch the moment `setGraduator(0)` sends them back to v3. Passing
    /// it here (which this file used to do, precisely because it looked like "the v3 factory a
    /// BSC operator would use") made the tests agree with a deployment that was one admin call
    /// away from an outage.
    ///
    /// BSC has a UNISWAP v3 deployment too, at its own address, and that one does enable
    /// 3000/60 - `DeployBSC.check()` proves it against the live chain. It is the correct
    /// argument on this chain and the pad's constructor now refuses the other one.
    address constant UNISWAP_V3_FACTORY_BSC = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;
    /// PancakeSwap v3's factory, kept ONLY so the trap above can be asserted rather than
    /// asserted about. Never passed to a Launchpad.
    address constant PANCAKE_V3_FACTORY = 0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865;

    Launchpad pad;
    CurveGraduator grad;

    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address griefer = address(0x6817E);
    address marketing = address(0x3A4E);
    bool onBsc;

    function setUp() public {
        onBsc = block.chainid == 56;
        if (!onBsc) return;
        pad = new Launchpad(UNISWAP_V3_FACTORY_BSC, WBNB, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 1.35 ether);
        grad = new CurveGraduator(address(pad), PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
    }

    /// F3, ON THE CHAIN IT BITES ON. Two facts about BNB Chain, read off BNB Chain, and the
    /// consequence of getting them the wrong way round.
    ///
    /// PancakeSwap v3 is the venue with the liquidity here, so "the v3 factory on BSC" reads
    /// like PancakeSwap - and PancakeSwap's ladder has no 0.3% tier, which is the one and only
    /// tier `Launchpad` opens pools on. A pad built on it has a dead v3 half from block one,
    /// and `setGraduator(0)` - which its own doc used to call the ordinary way back to v3 -
    /// takes out every launch instead of rolling anything back.
    ///
    /// So the constructor refuses it. This test is what makes that refusal a statement about
    /// BSC rather than about a mock: it asserts the absent tier on Pancake's real factory, the
    /// present one on Uniswap's, and that the pad really will not be built on the first.
    /// F3, REVISITED. The pad USED to refuse PancakeSwap's v3 factory, because it only ever
    /// opened 0.3% pools and Pancake's ladder has no 0.3% tier. It no longer has to: the pad
    /// auto-detects the tier its factory enables - 0.25% on Pancake, 0.3% on Uniswap - so BOTH
    /// BSC v3 factories now host a working pad. The full Pancake-v3 launch-and-trade path is in
    /// BscPancakeV3.t.sol; this asserts the tiers and that both factories are accepted, and that
    /// the Uniswap pad's v3 half is still alive (so setGraduator(0) remains a rollback).
    function test_the_pad_opens_on_both_bsc_v3_factories_at_their_own_tiers() public {
        if (!onBsc) return;

        assertEq(
            IUniswapV3Factory(PANCAKE_V3_FACTORY).feeAmountTickSpacing(3000), 0, "PancakeSwap v3 has no 0.3% tier"
        );
        assertGt(
            IUniswapV3Factory(PANCAKE_V3_FACTORY).feeAmountTickSpacing(2500), 0, "PancakeSwap v3 enables 0.25%"
        );
        assertGt(
            IUniswapV3Factory(UNISWAP_V3_FACTORY_BSC).feeAmountTickSpacing(3000), 0, "Uniswap v3 on BSC enables 0.3%"
        );

        address vf = address(new VaultFactory());
        // Pancake's factory is now ACCEPTED, and the pad picks 0.25% off it.
        Launchpad cakePad = new Launchpad(PANCAKE_V3_FACTORY, WBNB, feeRecipient, 100, 0, 5000, vf, 1.35 ether);
        assertEq(cakePad.FEE_TIER(), 2500, "a pad on Pancake's v3 opens 0.25% pools");
        // This suite's own pad is on Uniswap's factory, at 0.3%.
        assertEq(pad.FEE_TIER(), 3000, "a pad on Uniswap's v3 opens 0.3% pools");

        // And with the Uniswap pad, unwiring really is a rollback: a curve launched after it
        // opens a v3 pool and graduates into it, on this chain, with no graduator in sight.
        pad.setGraduator(address(0));
        address token = _launch(0, Launchpad.LpMode.LOCK);
        assertFalse(pad.getLaunch(token).gradV2, "back on the v3 venue");
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "and it graduated there");
    }

    /// R8, ON THE CHAIN IT BITES ON. A graduator bound to a LIVE BUT WRONG v2 factory used to
    /// be accepted in silence, and BNB Chain is exactly where that matters: BiSwap's factory is
    /// live here, its `createPair` works, and every check the pad makes is blind to which venue
    /// a graduator names.
    ///
    /// The test is in three parts, because the middle one is what makes it a bug report rather
    /// than a tautology:
    ///   1. the pad's OWN wiring checks pass for a contract with no venue at all, so they were
    ///      never going to catch this;
    ///   2. BiSwap is live and would have handed the launch a real pair - the graduation would
    ///      have completed, onto a DEX nobody chose, with no revert anywhere;
    ///   3. so the refusal is moved to the earliest point it can be: the graduator cannot be
    ///      constructed against it at all.
    function test_a_graduator_bound_to_biswap_cannot_exist_on_this_chain() public {
        if (!onBsc) return;

        // (1) THE PAD CANNOT SEE A VENUE. `VenueBlindGraduator` names this pad and agrees with
        // its ratio, which is everything `setGraduator` asks, and it has no factory whatsoever.
        // It is accepted. That is the hole, stated as an assertion instead of as prose.
        address blind = address(new VenueBlindGraduator(address(pad), pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY));
        pad.setGraduator(blind);
        assertEq(pad.graduator(), blind, "the pad's wiring checks are venue-blind - that is the premise");
        pad.setGraduator(address(grad)); // put the real one back

        // (2) BISWAP IS LIVE, AND WOULD HAVE PLAYED ALONG. Not a dead address whose
        // `claimPair` would have reverted at launch, which is what the old comment on
        // `setGraduator` assumed: it has code, and its `createPair` really does hand back a
        // fresh pair for a token that did not exist a moment ago - which is precisely the call
        // a curve launch makes on its graduator's factory.
        assertGt(BISWAP_V2_FACTORY.code.length, 0, "BiSwap is not deployed on this fork - re-read R8");
        address ghost = address(new LaunchToken("Ghost", "GHOST", 1e24, creator, "", 0, 0, 0, creator));
        address biswapPair = IUniswapV2Factory(BISWAP_V2_FACTORY).createPair(ghost, WBNB);
        assertGt(biswapPair.code.length, 0, "BiSwap's createPair works - the wrong venue is a WORKING venue");
        assertEq(
            IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(ghost, WBNB),
            address(0),
            "and PancakeSwap holds no pair for it, which is what 'a DEX nobody chose' means"
        );

        // (3) THE REFUSAL. Construction, not wiring: there is no window in which a graduator
        // bound to BiSwap exists on chain 56 for an admin to wire by hand.
        vm.expectRevert(CurveGraduator.WrongVenue.selector);
        new CurveGraduator(address(pad), BISWAP_V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);

        // The venue it does insist on is the one with the liquidity, read off the graduator
        // that is actually wired rather than off a constant in this file.
        assertEq(grad.canonicalV2Factory(), PANCAKE_V2_FACTORY, "chain 56's canonical venue is PancakeSwap v2");
        assertEq(address(grad.factory()), PANCAKE_V2_FACTORY, "and the wired graduator is on it");

        // Scope, asserted rather than assumed: the guard binds the chains we have verified a
        // canonical venue for and NOTHING else. On a chain with no entry the same constructor
        // call succeeds, because inventing a venue there would refuse correct deployments
        // while proving nothing. This is the residual R8 leaves, spelled out.
        vm.chainId(8453); // Base, which has no entry
        CurveGraduator elsewhere = new CurveGraduator(address(pad), BISWAP_V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
        assertEq(elsewhere.canonicalV2Factory(), address(0), "no canonical venue recorded for that chain");
        vm.chainId(56);
    }

    /// R1, AND IT IS AN APP TEST WEARING A CONTRACT'S CLOTHES. Everything else in this file
    /// proves what the CHAIN does; this one proves that the numbers `web/lib/client/exec.ts`
    /// computes for a graduated sell survive contact with PancakeSwap's real router.
    ///
    /// The app's sell path, mirrored line for line from `v2Quote` + `applySlippage` +
    /// `tradeClient`:
    ///
    ///     legBps      = totalFeeBps()                           (legLevyBps, on a v2 pair)
    ///     netIn       = amt - amt*legBps/10000                   (the pair is credited the NET)
    ///     expectedOut = getAmountsOut(netIn, [token, quote])     (the VENUE'S own pricing)
    ///     minOut      = expectedOut * 9800 / 10000               (DEFAULT_SLIPPAGE_BPS = 200)
    ///     swapExactTokensForTokensSupportingFeeOnTransferTokens(amt, minOut, …)
    ///
    /// `totalFeeBps()` AND NOT `antiSnipe().currentTax`, which is what this test mirrored until
    /// the platform fee moved onto the token and the token started taking TWO cuts off a taxed
    /// leg. Netting only the creator's understates what the pair is credited by
    /// `platformFeeBps`, so `expectedOut` sits above the true fill and `minOut` with it - which
    /// is a certain revert at any tolerance under the platform fee, and the app's own floor is
    /// 1 bp (`clampSlippageBps`). Case (2b) below signs that quote and watches it refused.
    ///
    /// Four things are asserted, and the middle two are the bugs:
    ///   1. the app's quote is EXACT - the seller receives `expectedOut` to the wei, so the 2%
    ///      tolerance is spent on other people's trades and not on our own arithmetic;
    ///   2. the NAIVE quote - `getAmountsOut` on the GROSS, which is what a caller who has not
    ///      thought about fee-on-transfer writes - over-states the fill by the whole levy, and
    ///      the minOut it produces is one the trade cannot clear at ANY tolerance smaller than
    ///      that. Asserted by sending it: the router refuses;
    ///  2b. the CREATOR-TAX-ONLY quote is the same failure at a smaller size, and it is the one
    ///      that hides: it clears at the 2% default and reverts at the 1 bp the app also
    ///      offers. Asserted at that setting, by sending it;
    ///   3. the plain `swapExactTokensForTokens` reverts outright, so the fee-on-transfer
    ///      entry point is not a preference. `Pancake: K` is the pair rejecting a swap it was
    ///      underpaid for, which is also the proof the levy reached the pair at all.
    function test_the_apps_own_sell_arithmetic_clears_on_the_real_pancake_router() public {
        if (!onBsc) return;
        uint16 taxBps = 600; // 6%, the UTILITY cap - see _launchUtility
        address token = _launchUtility(taxBps);
        _buyCurve(alice, token, 10 ether); // fills the curve and graduates it onto the pair
        assertTrue(pad.getLaunch(token).gradV2, "this test is about the v2 venue");

        // A buy off the pair, so the seller holds tokens that came out of the real venue.
        _wbnb(bob, 1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();

        uint256 amt = IERC20(token).balanceOf(bob);
        assertGt(amt, 0, "bob holds nothing to sell - the premise is gone");
        (uint16 tax,,,,) = LaunchToken(token).antiSnipe();
        assertEq(tax, taxBps, "antiSnipe() still reports the CREATOR rate, which is not the leg rate");
        uint16 legBps = LaunchToken(token).totalFeeBps();
        assertEq(legBps, taxBps + LaunchToken(token).platformFeeBps(), "the app reads THIS number off totalFeeBps()");
        assertGt(legBps, tax, "the two differ, or (2b) below proves nothing");

        // ── the app's arithmetic ──
        uint256 netIn = amt - (amt * legBps) / 10000;
        uint256 expectedOut = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(netIn, _path(token, WBNB))[1];
        uint256 minOut = (expectedOut * (10000 - 200)) / 10000; // DEFAULT_SLIPPAGE_BPS
        // ── and the quote a caller who ignores the levy entirely would sign ──
        uint256 naiveOut = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(amt, _path(token, WBNB))[1];
        uint256 naiveMinOut = (naiveOut * (10000 - 200)) / 10000;
        assertGt(naiveMinOut, expectedOut, "the naive quote must exceed what the trade can return, or this proves nothing");
        // ── and the one this round is about: netting the CREATOR TAX ONLY, at the tightest
        // tolerance the app itself offers (clampSlippageBps floors at 1 bp). Over by the
        // platform fee, which is 10x that floor.
        uint256 taxOnlyIn = amt - (amt * tax) / 10000;
        uint256 taxOnlyOut = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(taxOnlyIn, _path(token, WBNB))[1];
        uint256 taxOnlyMinOut = (taxOnlyOut * (10000 - 1)) / 10000;
        assertGt(taxOnlyMinOut, expectedOut, "a creator-tax-only quote must exceed the true fill, or (2b) is vacuous");
        console2.log("app minOut / naive minOut / true out:", minOut, naiveMinOut, expectedOut);
        console2.log("creator-tax-only minOut at 1bp:", taxOnlyMinOut);

        vm.startPrank(bob);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);

        // (3) the plain entry point: rejected by the pair's K check, every time.
        vm.expectRevert(bytes("Pancake: K"));
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokens(amt, 0, _path(token, WBNB), bob, DL);

        // (2) the fee-on-transfer entry point with the NAIVE minOut: the route is right and the
        // NUMBER is wrong, which is the failure a user reads as "this app cannot sell".
        vm.expectRevert(bytes("PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT"));
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, naiveMinOut, _path(token, WBNB), bob, DL
        );

        // (2b) THE SAME FAILURE, ONE FEE WIDE. `currentTaxBps` instead of `totalFeeBps` is not
        // a nearly-right number, it is a number the chain refuses at the app's own floor.
        vm.expectRevert(bytes("PancakeRouter: INSUFFICIENT_OUTPUT_AMOUNT"));
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, taxOnlyMinOut, _path(token, WBNB), bob, DL
        );

        // (1) the app's route with the app's number: it clears, and it is exact.
        uint256 bnbBefore = IWBNB(WBNB).balanceOf(bob);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, minOut, _path(token, WBNB), bob, DL
        );
        vm.stopPrank();
        uint256 got = IWBNB(WBNB).balanceOf(bob) - bnbBefore;
        assertEq(got, expectedOut, "the app's quote is the fill, to the wei - not an estimate");
        assertGe(got, minOut, "and it clears the minOut the app would have signed");
        // EXACT MEANS IT SURVIVES THE FLOOR TOO: the same quote at 1 bp, which is the setting
        // that refused the creator-tax-only number three lines up.
        assertGe(got, (expectedOut * (10000 - 1)) / 10000, "the app's own number does not even need a tolerance");
        assertEq(IERC20(token).balanceOf(bob), 0, "the whole position went");
    }

    /// The BUY half of the same arithmetic, where the levy lands on the OTHER leg. The pair
    /// pays out its full quote and the token levies the transfer to the buyer, so the app's
    /// number is `getAmountsOut(gross)` NET of the levy - the mirror image of the sell, and
    /// getting the two the same way round is the whole of `v2Quote`.
    ///
    /// And "the levy" is `totalFeeBps()` here as well: `LaunchToken._update` takes the creator
    /// tax AND `platformFeeBps` out of the tokens the pair sends, so a buy quote netted at
    /// `currentTaxBps` promises the wallet more tokens than arrive, by the platform fee.
    function test_the_apps_own_buy_arithmetic_is_the_fill_on_the_real_pancake_router() public {
        if (!onBsc) return;
        uint16 taxBps = 600;
        address token = _launchUtility(taxBps);
        _buyCurve(alice, token, 10 ether);

        uint256 amt = 1 ether;
        _wbnb(bob, amt);
        (uint16 tax,,,,) = LaunchToken(token).antiSnipe();
        uint16 legBps = LaunchToken(token).totalFeeBps();
        assertEq(legBps, taxBps + LaunchToken(token).platformFeeBps(), "the app nets THIS, not the creator tax");
        assertGt(legBps, tax, "the two differ, or the last assertion below is vacuous");
        uint256 gross = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(amt, _path(WBNB, token))[1];
        uint256 expectedOut = gross - (gross * legBps) / 10000;
        uint256 minOut = (expectedOut * (10000 - 200)) / 10000;

        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amt, minOut, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();
        assertEq(IERC20(token).balanceOf(bob), expectedOut, "the app's buy quote is the fill, to the wei");
        // And the number a caller would get by NOT netting the levy is unreachable, so the same
        // mistake on this side would revert every buy at the user's own tolerance.
        assertGt((gross * (10000 - 200)) / 10000, expectedOut, "the gross quote over-states a taxed buy");
        // …as is the number from netting the CREATOR TAX ALONE, at the 1 bp floor the app
        // offers. This is the exact regression `legLevyBps` exists to prevent.
        uint256 taxOnly = gross - (gross * tax) / 10000;
        assertGt((taxOnly * (10000 - 1)) / 10000, expectedOut, "a creator-tax-only buy quote is unreachable at 1 bp");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //                                helpers
    // ─────────────────────────────────────────────────────────────────────────

    /// Every CURVE launch this file opens, so `_assertPadBooksBalance` can price the pad's
    /// whole WBNB account against the launches entitled to it.
    address[] internal launched;

    /// A UTILITY launch, whose tax cap is 6% rather than MEME's 2%. Used by the app-path test:
    /// at 2% tax and the app's 2% default slippage the naive and correct quotes are a hair
    /// apart, and a proof that turns on which side of a rounding boundary they land is not a
    /// proof. At 6% the gap is three times the tolerance and the failure is unambiguous.
    function _launchUtility(uint16 taxBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "BnbUtil",
                "BNBU",
                "ipfs://bsc-util",
                Launchpad.Mode.CURVE,
                Launchpad.Category.UTILITY,
                taxBps,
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
        launched.push(token);
    }

    function _launch(uint16 taxBps, Launchpad.LpMode lpMode) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "BnbCurve",
                "BNBC",
                "ipfs://bsc",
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

    /// @dev The same launch with a fee split. `marketing` is a DISTINCT address on purpose:
    /// the vault resolves a zero marketing wallet to the creator, and two of the three slices
    /// landing in one balance is precisely what makes "the creator took only their own share"
    /// unassertable - which is the shape of the bug under test.
    function _launchSplit(uint16 taxBps, uint16 holdersBps, uint16 marketingBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "BnbSplit",
                "BNBS",
                "ipfs://bsc-split",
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

    /// @dev WBNB the pad holds that no launch can claim, asserted to be none. An EQUALITY in
    /// both directions: too much is a stranded surplus, too little is a curve whose sellers
    /// cannot be paid.
    function _assertPadBooksBalance(string memory why) internal view {
        uint256 owed;
        for (uint256 i = 0; i < launched.length; i++) {
            Launchpad.LaunchView memory v = pad.getLaunch(launched[i]);
            if (!v.graduated) owed += v.realBase;
        }
        assertEq(IWBNB(WBNB).balanceOf(address(pad)), owed, why);
    }

    function _wbnb(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWBNB(WBNB).deposit{value: amt}();
    }

    function _buyCurve(address who, address token, uint256 amt) internal returns (uint256 out) {
        _wbnb(who, amt);
        vm.startPrank(who);
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    function _reserves(address token, address pair) internal view returns (uint256 rQuote, uint256 rToken) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == token ? (uint256(r1), uint256(r0)) : (uint256(r0), uint256(r1));
    }

    /// @dev The launch-time graduation price, recomputed the way the pad computes it, and the
    /// exact-ratio statement it stands for. Both, because either alone is weaker: the sqrt is
    /// the number the contract enforces, the cross-multiplication is what that number means.
    function _assertDeterministic(address token, address pair) internal view {
        uint160 expected = token < WBNB
            ? pad.snapper().encodeSqrtPrice(pad.GRAD_BASE_TARGET(), GRAD_LP_SUPPLY)
            : pad.snapper().encodeSqrtPrice(GRAD_LP_SUPPLY, pad.GRAD_BASE_TARGET());
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        assertEq(pad.snapper().encodeSqrtPrice(r1, r0), expected, "PancakeSwap pair is NOT on the deterministic price");
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        assertEq(rQ * GRAD_LP_SUPPLY, rT * pad.GRAD_BASE_TARGET(), "reserves are not on the deterministic ratio");
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    // ─────────────────────────────────────────────────────────────────────────
    //                            THE LIFECYCLE
    // ─────────────────────────────────────────────────────────────────────────

    function test_a_curve_graduates_into_a_real_pancakeswap_pair_and_trades_there() public {
        if (!onBsc) return;

        // ── launch: the venue is a REAL Pancake pair, claimed in the launch tx ──────────
        address token = _launch(200, Launchpad.LpMode.LOCK); // 2% creator tax, the MEME cap
        address pair = pad.getLaunch(token).pool;
        assertTrue(pad.getLaunch(token).gradV2, "the launch recorded the v2 venue");
        assertEq(pair, IUniswapV2Factory(PANCAKE_V2_FACTORY).getPair(token, WBNB), "it is Pancake's own pair");
        assertEq(IUniswapV2Pair(pair).factory(), PANCAKE_V2_FACTORY, "and the pair says so itself");
        assertEq(IUniswapV2Pair(pair).totalSupply(), 0, "claimed virgin");
        console2.log("PancakeSwap pair claimed at launch:", pair);

        // ── graduate ───────────────────────────────────────────────────────────────────
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated off the curve");

        _assertDeterministic(token, pair);
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        console2.log("pair WBNB reserve :", rQ);
        console2.log("pair token reserve:", rT);
        assertApproxEqRel(rQ, pad.GRAD_BASE_TARGET(), 0.001e18, "the whole raise became the WBNB leg");

        // MINIMUM_LIQUIDITY: 1000 wei of LP the pair burned to address(0) and will never
        // return. Counted, so the locker is only ever promised what actually exists.
        uint256 total = IUniswapV2Pair(pair).totalSupply();
        assertEq(IUniswapV2Pair(pair).balanceOf(address(0)), IUniswapV2Pair(pair).MINIMUM_LIQUIDITY(), "MIN_LIQ burned");
        V2LpLocker locker = grad.locker();
        uint256 locked = IUniswapV2Pair(pair).balanceOf(address(locker));
        assertEq(locked + 1000, total, "the locker holds every LP token but the pair's own 1000 wei");
        (, address ben, uint256 amount, uint64 unlockTime,,,, bool secured) = locker.lockInfo(token);
        assertEq(ben, creator, "released to the creator");
        assertEq(amount, locked, "the lock promises exactly what it holds");
        assertGe(unlockTime, block.timestamp + 90 days, "at least the 90-day floor");
        assertTrue(secured, "and the custody check agrees");
        console2.log("LP locked with V2LpLocker:", locked);

        // Nothing stuck to the graduator, and the curve is closed.
        assertEq(IWBNB(WBNB).balanceOf(address(grad)), 0, "graduator holds no WBNB at rest");
        assertEq(IERC20(token).balanceOf(address(grad)), 0, "graduator holds no token at rest");
        _wbnb(bob, 1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.NotCurve.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        // ── it trades on PancakeSwap, through PancakeSwap's own router, taxed BOTH WAYS ──
        // Pancake's fee is 25 bps, not Uniswap's 30, so the expected output is read off the
        // router itself rather than computed with a constant that would be wrong here.
        assertTrue(LaunchToken(token).v2Venue(), "graduation armed the sell tax");
        uint256[] memory quoted = IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(1 ether, _path(WBNB, token));
        uint256 gross = quoted[1]; // what the PAIR sends
        uint256 treasuryBefore = IERC20(token).balanceOf(creator);
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        // TWO CUTS COME OFF THIS LEG, and the buyer gets what is left after BOTH. "The rest"
        // used to mean `gross - creatorTax`, which is over by the platform's per-leg fee.
        uint256 platformBps = LaunchToken(token).platformFeeBps();

        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(WBNB, token), bob, block.timestamp + 1
        );
        vm.stopPrank();

        uint256 got = IERC20(token).balanceOf(bob);
        uint256 tax = IERC20(token).balanceOf(creator) - treasuryBefore;
        uint256 platformTook = IERC20(token).balanceOf(feeRecipient) - platformBefore;
        console2.log("PancakeSwap router - pair sent :", gross);
        console2.log("PancakeSwap router - buyer got :", got);
        console2.log("PancakeSwap router - 2% buy tax:", tax);
        console2.log("PancakeSwap router - platform  :", platformTook);
        assertEq(tax, (gross * 200) / 10000, "the creator took exactly 2% of what the pair sent");
        assertEq(platformTook, (gross * platformBps) / 10000, "and the platform its per-leg fee off the same leg");
        assertGt(platformTook, 0, "the platform half is vacuous - it is half of what the buyer is short");
        assertEq(got, gross - tax - platformTook, "and the buyer got the rest");

        // ...and back out again, which is what makes it a market rather than a honeypot - and
        // the sell is MEASURED against the same 2%, not merely observed to have produced some
        // WBNB. `assertGt(balance, before)` was what stood here, and it is true whether the
        // levy is 2% or 0%: it passed for as long as the graduated token charged no sell tax on
        // any route at all. Three statements now, and the middle one is the one that names it.
        uint256 expectedSellTax = (got * 200) / 10000;
        assertGt(expectedSellTax, 0, "the sell case would be vacuous at this size");
        // Same on the way in: the PAIR is credited what survives both cuts, and Pancake prices
        // the swap off that. A `netIn` short by only the creator tax over-states the pair's
        // input and therefore its own quote.
        uint256 expectedSellPlatform = (got * platformBps) / 10000;
        uint256 netIn = got - expectedSellTax - expectedSellPlatform;
        (uint256 rQ2, uint256 rT2) = _reserves(token, pair);
        // PancakeSwap v2 takes 25 bps, so this is Pancake's own getAmountOut, not Uniswap's.
        uint256 expectedOut = (netIn * 9975 * rQ2) / (rT2 * 10000 + netIn * 9975);

        uint256 bnbBefore = IWBNB(WBNB).balanceOf(bob);
        treasuryBefore = IERC20(token).balanceOf(creator);
        vm.startPrank(bob);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            got, 0, _path(token, WBNB), bob, block.timestamp + 1
        );
        vm.stopPrank();

        uint256 sellTax = IERC20(token).balanceOf(creator) - treasuryBefore;
        (, uint256 rT3) = _reserves(token, pair);
        console2.log("PancakeSwap router - seller sent:", got);
        console2.log("PancakeSwap router - 2% sell tax:", sellTax);
        console2.log("PancakeSwap router - WBNB out   :", IWBNB(WBNB).balanceOf(bob) - bnbBefore);
        assertEq(sellTax, expectedSellTax, "the creator took exactly 2% of what the seller sent the pair");
        assertEq(
            IERC20(token).balanceOf(feeRecipient) - platformBefore - platformTook,
            expectedSellPlatform,
            "and the platform is paid on the SELL leg too, which is the leg a v3 launch cannot charge"
        );
        assertEq(rT3 - rT2, netIn, "the pair must be credited the NET; a GROSS credit means nothing was levied");
        assertEq(IWBNB(WBNB).balanceOf(bob) - bnbBefore, expectedOut, "Pancake did not price off the NET input");
    }

    /// BURN, on the real pair: the LP goes to an address with no key, and on v2 that takes the
    /// accrued swap fees with it, because a v2 pair retains fees INSIDE the reserves.
    function test_burn_mode_puts_the_pancake_lp_beyond_everyone() public {
        if (!onBsc) return;
        address token = _launch(0, Launchpad.LpMode.BURN);
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        _assertDeterministic(token, pair);
        assertEq(IUniswapV2Pair(pair).balanceOf(address(grad.locker())), 0, "the locker was not used");
        assertEq(
            IUniswapV2Pair(pair).balanceOf(DEAD) + 1000,
            IUniswapV2Pair(pair).totalSupply(),
            "every LP token but the pair's own MINIMUM_LIQUIDITY is at 0x...dEaD"
        );
    }

    /// The donation self-heal, against the real pair's own `skim`. A Pancake pair prices its
    /// first mint off realised balances exactly as Uniswap's does, so an unmatched transfer to
    /// the pair address is a price nobody chose - and it is taken back rather than obeyed.
    function test_a_donation_to_the_real_pair_cannot_set_the_opening_price() public {
        if (!onBsc) return;
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _wbnb(griefer, 3 ether);
        vm.prank(griefer);
        IERC20(WBNB).transfer(pair, 3 ether);
        uint256 got = _buyCurve(griefer, token, 0.5 ether);
        vm.prank(griefer);
        IERC20(token).transfer(pair, got);

        _buyCurve(alice, token, 10 ether);
        _assertDeterministic(token, pair);
        (uint256 rQ, uint256 rT) = _reserves(token, pair);
        assertEq(IWBNB(WBNB).balanceOf(pair), rQ, "no unskimmed WBNB left sitting in the pair");
        assertEq(IERC20(token).balanceOf(pair), rT, "no unskimmed token left sitting in the pair");
        // The skimmed 3 WBNB is not the launch's, cannot fit in the deterministic ratio, and
        // above all does not sit at the pad uncredited. See the next test for the full argument.
        _assertPadBooksBalance("the skimmed donation was left at the pad, credited to nobody");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //          THE SNAP'S WINNINGS, AND THE LOCK, ON THE REAL PAIR
    // ─────────────────────────────────────────────────────────────────────────

    /// R5, ON PANCAKESWAP ITSELF. The snap turned a griefer's parked liquidity from a refusal
    /// into an arbitrage, and the arbitrage's winnings then had nowhere to go: `migrate` handed
    /// them back to the pad as a loose WBNB balance credited to no launch, where a graduated
    /// launch's `sell` reverts `NotCurve` and another live curve's `_curveSell` is capped at its
    /// own `realBase`. Frozen, and up to 4.2x the raise rather than the "rounding residue" the
    /// comment on it claimed.
    ///
    /// This runs the same five park sizes as the mock suite against PancakeSwap's own pair code
    /// and its own 25 bps fee, with a SECOND curve trading throughout so the assertion is an
    /// equality against a live credit rather than against zero. Three claims per park: the pool
    /// takes the whole raise first (so the surplus is never the launch's money), the pad's
    /// books balance to the wei, and the surplus reached the platform.
    function test_a_park_on_the_real_pair_leaves_the_pad_no_unattributed_wbnb() public {
        if (!onBsc) return;
        address neighbour = _launch(0, Launchpad.LpMode.LOCK);
        _buyCurve(bob, neighbour, 3 ether);
        uint256 neighbourRaise = pad.getLaunch(neighbour).realBase;
        assertGt(neighbourRaise, 0, "the neighbour really is holding WBNB at the pad");

        _bscSurplusCase(1 ether);
        _bscSurplusCase(4 ether);
        _bscSurplusCase(12 ether);
        _bscSurplusCase(24 ether);
        _bscSurplusCase(34 ether);

        // The neighbour's credit is still money, not just a number: it sells back out in full
        // after five graduations paid five surpluses out of the same pooled account.
        assertEq(pad.getLaunch(neighbour).realBase, neighbourRaise, "the live curve's accounting is untouched");
        vm.startPrank(bob);
        IERC20(neighbour).approve(address(pad), type(uint256).max);
        uint256 back = pad.sell(neighbour, IERC20(neighbour).balanceOf(bob), 0, DL);
        vm.stopPrank();
        assertGt(back, 2.9 ether, "the untouched curve still pays its seller out in full");
    }

    /// @dev One park on the real pair. Quote-heavy (a big WBNB leg against ONE WEI of token),
    /// because the deterministic ratio is bounded by the TOKEN side, so WBNB is the leg it
    /// cannot absorb and the shape that maximises the surplus.
    function _bscSurplusCase(uint256 parkQuote) internal {
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        _buyCurve(griefer, token, 0.01 ether);
        _wbnb(griefer, parkQuote);
        vm.startPrank(griefer);
        IERC20(WBNB).transfer(pair, parkQuote);
        IERC20(token).transfer(pair, 1);
        IUniswapV2Pair(pair).mint(griefer);
        vm.stopPrank();
        assertGt(IUniswapV2Pair(pair).balanceOf(griefer), 0, "the park did not take on the real pair");

        uint256 platformBefore = IWBNB(WBNB).balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);

        // It MIGRATED - the flag AND the LP where the launch said to put it, because
        // `_graduateV2` puts the flag back on a deferral but nothing else here reads a balance
        // the migration is responsible for.
        assertTrue(pad.getLaunch(token).graduated, "a park refused a graduation on PancakeSwap");
        assertGt(IUniswapV2Pair(pair).balanceOf(address(grad.locker())), 0, "no LP reached the locker");
        _assertDeterministic(token, pair);

        // The launch is made whole FIRST: `k` is the min over the combined holdings of the
        // graduator and the pair and the graduator is pushed the entire raise, so the pool ends
        // at or above the whole raise for every park. That is what licenses calling the rest
        // somebody else's money.
        (uint256 rQ,) = _reserves(token, pair);
        assertGe(rQ, pad.GRAD_BASE_TARGET(), "the pool did not take the whole raise first");

        uint256 raise = pad.getLaunch(token).realBase;
        uint256 surplus = raise + parkQuote - rQ;
        console2.log("pancake park / surplus / % of raise:", parkQuote, surplus, (surplus * 100) / raise);
        assertGt(surplus, (parkQuote * 9) / 10, "the surplus is the park, not a rounding tail");

        _assertPadBooksBalance("the pad is holding WBNB no launch can claim");
        assertEq(IWBNB(WBNB).balanceOf(address(grad)), 0, "the graduator kept the surplus");
        uint256 gained = IWBNB(WBNB).balanceOf(feeRecipient) - platformBefore;
        assertGe(gained, surplus, "the platform did not receive the surplus");
        assertLe(
            gained,
            surplus + (10 ether * uint256(pad.tradeFeeBps())) / 10000,
            "the platform received more than the surplus plus the trade fee"
        );
        assertEq(IWBNB(WBNB).balanceOf(griefer), 0, "the parker was refunded their own attack");
    }

    /// R7, ON PANCAKESWAP ITSELF. The one park shape the snap cannot touch, because it is not
    /// mispriced: placed EXACTLY on the deterministic ratio, `rebalance` returns before it
    /// trades and `_incumbent` measures `given == back` and lets it through. The parker keeps
    /// their position, and on a v2 pair that position is a share of the same pool the launch
    /// page calls locked.
    ///
    /// Both halves are asserted against Pancake's real pair. TRUE: the launch's own liquidity
    /// is locked in full - worth the whole raise plus the whole reserved supply at gradSqrt, and
    /// still there after the parker leaves. FALSE: "the pool cannot be pulled". The number that
    /// makes the difference readable is `lockedLpBps`, and it is checked against the parker's
    /// own share and again after they withdraw.
    function test_an_on_ratio_park_on_the_real_pair_dilutes_the_lock_and_the_contract_says_so() public {
        if (!onBsc) return;
        address token = _launch(0, Launchpad.LpMode.LOCK);
        address pair = pad.getLaunch(token).pool;

        // The exact curve cost of the first GRAD_LP_SUPPLY tokens: the curve opens at
        // (2 base : 1e9 token), so k/(1e27 - 2e26) - 2e18 = 0.5 base, grossed up for the fee.
        uint256 want = GRAD_LP_SUPPLY;
        uint256 spend = (0.5 ether * 10000) / (10000 - uint256(pad.tradeFeeBps())) + 2;
        _wbnb(griefer, spend);
        vm.startPrank(griefer);
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        pad.buy(token, spend, 0, DL);
        vm.stopPrank();
        assertGe(IERC20(token).balanceOf(griefer), want, "the front of the curve really is this cheap");

        uint256 onRatio = (want * pad.GRAD_BASE_TARGET()) / GRAD_LP_SUPPLY;
        assertEq(onRatio * GRAD_LP_SUPPLY, want * pad.GRAD_BASE_TARGET(), "the park is not on the ray - fix the test");
        _wbnb(griefer, onRatio);
        vm.startPrank(griefer);
        IERC20(WBNB).transfer(pair, onRatio);
        IERC20(token).transfer(pair, want);
        IUniswapV2Pair(pair).mint(griefer);
        vm.stopPrank();
        uint256 parkedLp = IUniswapV2Pair(pair).balanceOf(griefer);
        console2.log("pancake on-ratio park: outlay wei / LP", spend + onRatio, parkedLp);

        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "an on-ratio park graduates - it is not a block");
        _assertDeterministic(token, pair);
        _assertPadBooksBalance("an on-ratio park left unattributed WBNB at the pad");

        (uint256 rQ,) = _reserves(token, pair);
        uint256 lockedLp = IUniswapV2Pair(pair).balanceOf(address(grad.locker()));
        uint256 lockedValue = (2 * rQ * lockedLp) / IUniswapV2Pair(pair).totalSupply();
        assertApproxEqRel(lockedValue, 2 * pad.GRAD_BASE_TARGET(), 0.001e18, "the launch's own liquidity is short");

        uint256 theirBps = (parkedLp * 10000) / IUniswapV2Pair(pair).totalSupply();
        uint256 reported = grad.lockedLpBps(token);
        console2.log("parker bps / lockedLpBps:", theirBps, reported);
        assertGt(theirBps, 4900, "the on-ratio park really does hold about half of Pancake's LP");
        assertLt(reported, 5200, "lockedLpBps claims a lock the real pair does not have");
        assertApproxEqAbs(reported + theirBps, 10000, 2, "lockedLpBps and the parker do not add up to the pool");

        uint256 hadQuote = IWBNB(WBNB).balanceOf(griefer);
        vm.startPrank(griefer);
        IUniswapV2Pair(pair).transfer(pair, parkedLp);
        IUniswapV2Pair(pair).burn(griefer);
        vm.stopPrank();
        assertGt(IWBNB(WBNB).balanceOf(griefer) - hadQuote, (onRatio * 99) / 100, "the parker could not withdraw");
        (uint256 rQAfter,) = _reserves(token, pair);
        console2.log("pancake pool WBNB before / after the parker's exit:", rQ, rQAfter);
        assertGe(rQAfter, pad.GRAD_BASE_TARGET(), "the parker's exit reached into the launch's own liquidity");
        assertGe(grad.lockedLpBps(token), 9990, "lockedLpBps did not follow the withdrawal");
    }

    /// @dev A UTILITY launch (6% cap) WITH a fee split, so a RewardsVault is deployed and
    /// `setDistributor` repoints the token's treasury at it. `_launchSplit` is MEME, capped at
    /// 2%, which is too small a levy to separate from price impact on a sell this size.
    function _launchUtilitySplit(uint16 taxBps, uint16 holdersBps, uint16 marketingBps)
        internal
        returns (address token)
    {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "BnbUtilSplit",
                "BNBUS",
                "ipfs://bsc-util-split",
                Launchpad.Mode.CURVE,
                Launchpad.Category.UTILITY,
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

    /// @dev One sell of EXACTLY `amount` through PancakeSwap's own fee-on-transfer entry point,
    /// measured on the three quantities a holder cares about: what the levy took, what the pair
    /// was actually credited, and what came back out in WBNB.
    ///
    /// `sink` is where the levy lands. Pass `address(0)` when the seller IS the sink - with no
    /// fee split the treasury is the creator, so a balance delta there measures the sale rather
    /// than the levy, and the number would be a subtraction of the larger from the smaller.
    function _sellIntoPancake(address who, address token, address pair, address sink, uint256 amount)
        internal
        returns (uint256 levy, uint256 credited, uint256 weiOut)
    {
        require(sink != who, "measure the pool, not the seller's own pocket");
        uint256 sink0 = IERC20(token).balanceOf(sink);
        uint256 w0 = IWBNB(WBNB).balanceOf(who);
        (, uint256 rT0) = _reserves(token, pair);
        vm.startPrank(who);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amount, 0, _path(token, WBNB), who, block.timestamp + 1
        );
        vm.stopPrank();
        (, uint256 rT1) = _reserves(token, pair);
        levy = IERC20(token).balanceOf(sink) - sink0;
        credited = rT1 - rT0;
        weiOut = IWBNB(WBNB).balanceOf(who) - w0;
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  R4-2, ON THE REAL PAIR: THE CREATOR IS NOT ABOVE THE TAX
    // ─────────────────────────────────────────────────────────────────────────

    /// R4-2. `LaunchToken`'s constructor used to mark its `treasury` tax-exempt, and
    /// `Launchpad._deployToken` passes the CREATOR as the treasury. `setDistributor` then
    /// repointed `treasury` at the RewardsVault and exempted THAT too, without ever clearing
    /// the creator - so the creator was permanently exempt on the graduated pair.
    ///
    /// The comment that justified the exemption reasoned "self-harm, never a third-party gain",
    /// and it was written for a buy-only v3 token whose treasury WAS the creator, where the
    /// levy is a self-transfer and nets to nothing. Two later changes falsified it
    /// independently: a vault means the levy is owed to holders and marketing rather than to
    /// the exempt party, and `setV2Pair` armed the leg INTO the pair, where an exemption is
    /// never a no-op because it decides how many tokens the POOL is credited and therefore how
    /// much BNB leaves it. This is the vault half; the next test is the other half.
    ///
    /// The measurement is the one a holder would make: two identical sells of the same size,
    /// from the same starting state, through PancakeSwap's own router into the same pair, one
    /// by the creator and one by a stranger. `vm.snapshotState` is what makes them identical -
    /// whoever sells first moves the price, so run each against the same chain.
    function test_the_creator_pays_the_same_levy_as_a_stranger_on_an_identical_sell() public {
        if (!onBsc) return;

        address token = _launchUtilitySplit(600, 3000, 2000); // 6% tax, holders 30%, marketing 20%
        address pair = pad.getLaunch(token).pool;
        address vault = pad.getLaunch(token).vault;
        assertTrue(vault != address(0), "no vault - this test is about the repointed treasury");
        assertEq(LaunchToken(token).treasury(), vault, "setDistributor repointed the treasury at the vault");

        _buyCurve(alice, token, 10 ether); // graduates onto the real Pancake pair
        assertTrue(pad.getLaunch(token).graduated, "graduated");
        assertTrue(LaunchToken(token).v2Venue(), "the sell leg is armed - otherwise nothing is measured");

        // Identical positions with identical provenance: alice, who bought the curve, hands the
        // creator a slice with a PLAIN transfer. Neither end of that leg is the pair, so it is
        // untaxed for both of them and neither side starts the comparison ahead.
        uint256 size = 1_000_000 ether;
        vm.prank(alice);
        IERC20(token).transfer(creator, size);
        assertGe(IERC20(token).balanceOf(alice), size, "alice must still be able to sell the same size");
        assertEq(IERC20(token).balanceOf(creator), size, "the creator holds exactly the size under test");

        // THE PREMISE, asserted rather than assumed. An exemption on either side and the two
        // sells are not comparable at all.
        assertFalse(LaunchToken(token).taxExempt(creator), "THE CREATOR IS TAX-EXEMPT - the levy has a hole in it");
        assertFalse(LaunchToken(token).taxExempt(alice), "alice is exempt - the fixture would prove nothing");

        uint256 snap = vm.snapshotState();
        (uint256 cLevy, uint256 cIn, uint256 cWei) = _sellIntoPancake(creator, token, pair, vault, size);
        vm.revertToState(snap);
        (uint256 aLevy, uint256 aIn, uint256 aWei) = _sellIntoPancake(alice, token, pair, vault, size);

        console2.log("creator  levy / credited to the pair / WBNB out:", cLevy, cIn, cWei);
        console2.log("stranger levy / credited to the pair / WBNB out:", aLevy, aIn, aWei);

        assertEq(aLevy, (size * 600) / 10000, "a stranger pays the 6% the launch advertises");
        assertEq(cLevy, aLevy, "the creator pays the SAME levy a stranger pays on the same size");
        assertEq(cIn, aIn, "the pair is credited the same number of tokens either way");
        assertEq(cWei, aWei, "so the same BNB leaves the pool either way - no privileged exit");
        assertGt(cLevy, 0, "and the levy the creator paid is not zero");
    }

    /// The other half of R4-2, and the reason clearing the exemption inside `setDistributor`
    /// would not have been enough. With NO fee split there is no vault, `setDistributor` is
    /// never called, and `treasury` stays the creator for ever - the exact configuration the
    /// "self-harm, never a third-party gain" comment described.
    ///
    /// It is still not self-harm on a v2 pair. The levy is taken out of the leg going IN, so an
    /// exempt seller credits the pool the GROSS and is paid for all of it, while everybody else
    /// credits the net. The tokens the levy holds back are not a fee anyone collects here (they
    /// return to the creator, who is the treasury) - they are tokens that never entered the
    /// pool, and the difference comes out of the pool's BNB, which belongs to the holders.
    ///
    /// So this test measures the POOL rather than a fee sink: same size, same starting state,
    /// and the pair must be credited the same and pay out the same to either seller.
    function test_a_creator_with_no_vault_cannot_drain_the_pool_faster_than_a_stranger() public {
        if (!onBsc) return;

        address token = _launchUtility(600); // 6% tax, NO split, so no vault is ever deployed
        address pair = pad.getLaunch(token).pool;
        assertEq(pad.getLaunch(token).vault, address(0), "no vault - that is the premise");
        assertEq(LaunchToken(token).treasury(), creator, "the treasury is the creator, for ever");

        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "graduated");
        assertTrue(LaunchToken(token).v2Venue(), "the sell leg is armed");

        uint256 size = 1_000_000 ether;
        vm.prank(alice);
        IERC20(token).transfer(creator, size);
        assertFalse(LaunchToken(token).taxExempt(creator), "THE CREATOR IS TAX-EXEMPT - the pool pays for it");

        // The sink is the creator either way here, so a balance delta says nothing. What the
        // holders own is the pool, so measure the pool.
        uint256 snap = vm.snapshotState();
        (, uint256 cIn, uint256 cWei) = _sellIntoPancake(creator, token, pair, address(0), size);
        vm.revertToState(snap);
        (, uint256 aIn, uint256 aWei) = _sellIntoPancake(alice, token, pair, address(0), size);

        console2.log("no vault - creator  credited / WBNB out:", cIn, cWei);
        console2.log("no vault - stranger credited / WBNB out:", aIn, aWei);

        assertEq(cIn, aIn, "the creator credits the pair exactly what a stranger credits it");
        // NET OF BOTH CUTS. The pair is credited what is left after the creator tax AND the
        // token's own platform fee, each floored on its own. Netting only the advertised 6%
        // reads the pair as receiving more than it does, by exactly the platform fee.
        assertEq(
            aIn,
            size - (size * 600) / 10000 - (size * LaunchToken(token).platformFeeBps()) / 10000,
            "and that is the net of the advertised 6% AND the per-leg platform fee"
        );
        assertEq(cWei, aWei, "so the creator takes no more BNB out of the pool than anybody else");
    }

    // ─────────────────────────────────────────────────────────────────────────
    //  R4, ON THE REAL PAIR: THE HOLDERS' PERCENTAGE IS ACTUALLY PAID
    // ─────────────────────────────────────────────────────────────────────────

    /// The mock proves the arithmetic; this proves it against PancakeSwap's own pair code,
    /// PancakeSwap's own router and real WBNB, because the premise the bug rested on is a fact
    /// about THIS venue: once a curve graduates onto a pair, every leg of the creator levy
    /// arrives as the launch TOKEN. `LaunchRouter` is v3-only and structurally cannot execute
    /// against a pair, so no quote reaches the vault ever again - and `RewardsVault.distribute`
    /// paid the holders' bps of the quote side only. A launch advertising "holders 30%" paid
    /// holders zero for the rest of its life, and the accounting called it creator revenue.
    ///
    /// Four statements, and the third is the one that makes paying better than refusing:
    ///   1. the graduation names the launch token as the payout asset, on this chain;
    ///   2. the three slices are three - creator 60%, marketing 10%, holders 30% - and they
    ///      add up to the whole pot with nothing left over;
    ///   3. PANCAKE'S RESERVES DO NOT MOVE across the distribution. Paying holders in the
    ///      launch token needs no venue, so nothing is sold and no quote is drained;
    ///   4. a real holder claims it and the tokens land on them.
    function test_a_graduated_pancake_launch_pays_the_holders_percentage_it_advertises() public {
        if (!onBsc) return;

        address token = _launchSplit(200, 3000, 1000); // holders 30%, marketing 10%, creator 60%
        address pair = pad.getLaunch(token).pool;
        RewardsVault vault = RewardsVault(pad.getLaunch(token).vault);
        assertEq(vault.holdersBps(), 3000, "the launch advertises 30% of the tax to holders");
        assertEq(vault.rewardAsset(), address(0), "nothing is pinned during the bonding phase");

        _buyCurve(alice, token, 10 ether); // graduates onto the real Pancake pair
        assertTrue(pad.getLaunch(token).graduated, "graduated");
        assertEq(vault.rewardAsset(), token, "the payout asset is the launch token itself");
        assertTrue(vault.taxTokenToHolders(), "funded out of the token levy - the only income this venue has");

        // A real round trip through PancakeSwap's own router, so the pot is a levy.
        _wbnb(bob, 2 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            2 ether, 0, _path(WBNB, token), bob, block.timestamp + 1
        );
        uint256 got = IERC20(token).balanceOf(bob);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            got / 2, 0, _path(token, WBNB), bob, block.timestamp + 1
        );
        vm.stopPrank();
        assertEq(IWBNB(WBNB).balanceOf(address(vault)), 0, "no WBNB reaches this vault, which is the premise");

        uint256 pot = IERC20(token).balanceOf(address(vault));
        uint256 mkt = (pot * 1000) / 10000;
        uint256 holders = (pot * 3000) / 10000;
        assertGt(holders, 0, "the case would be vacuous at this size - fix the test, not the code");
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 mktBefore = IERC20(token).balanceOf(marketing);

        (uint256 rQbefore, uint256 rTbefore) = _reserves(token, pair);
        vault.distribute();
        (uint256 rQafter, uint256 rTafter) = _reserves(token, pair);
        console2.log("pancake reserves across the distribution - WBNB:", rQbefore, rQafter);
        console2.log("pancake reserves across the distribution - token:", rTbefore, rTafter);
        assertEq(rTafter, rTbefore, "not one wei of the launch token was sold into Pancake's pair");
        assertEq(rQafter, rQbefore, "and no WBNB was drained out of it");

        console2.log("pot / creator / marketing / HOLDERS:", pot, pot - mkt - holders, mkt);
        console2.log("holders slice:", holders);
        assertEq(IERC20(token).balanceOf(marketing) - mktBefore, mkt, "marketing 10%");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, pot - mkt - holders, "creator 60%, not 90%");
        assertEq(vault.reservedReward(), holders, "holders 30%, booked to holders");
        assertEq(IERC20(token).balanceOf(address(vault)), holders, "and backed, wei for wei, by what is still here");

        uint256 owedA = vault.rewardWithdrawableOf(alice);
        uint256 owedB = vault.rewardWithdrawableOf(bob);
        assertApproxEqAbs(owedA + owedB, holders, 2, "the slice is owed to the holders, all of it");
        assertGt(owedA, 0, "alice is owed some of it");
        uint256 before = IERC20(token).balanceOf(alice);
        vm.prank(alice);
        assertEq(vault.claimReward(), owedA);
        assertEq(IERC20(token).balanceOf(alice) - before, owedA, "paid, in the launch token, untaxed");
    }
}

/// @notice A "graduator" that satisfies every check `Launchpad.setGraduator` makes and names no
/// venue at all. It exists to assert the premise of R8 rather than to be used: the pad's wiring
/// checks are about a graduator's SHAPE - the pad it names, the lattice it mints on - and there
/// is no question either contract can ask that separates one live v2 factory from another.
contract VenueBlindGraduator {
    address public immutable pad;
    uint256 private immutable q;
    uint256 private immutable t;

    constructor(address pad_, uint256 quoteSide, uint256 tokenSide) {
        pad = pad_;
        q = quoteSide;
        t = tokenSide;
    }

    function agreesWithRatio(uint256 quoteSide, uint256 tokenSide) external view returns (bool) {
        return q * tokenSide == t * quoteSide;
    }
}
