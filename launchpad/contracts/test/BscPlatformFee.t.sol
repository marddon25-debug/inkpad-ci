// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {IUniswapV2Pair, IUniswapV2Router02} from "../src/v2/interfaces/IUniswapV2.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWBNB {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @title BscPlatformFee
/// @notice THE MEASUREMENT THIS ROUND EXISTS FOR, taken where it counts: a real PancakeSwap
/// pair, PancakeSwap's own router and pair bytecode, real WBNB, on a forked BNB Chain. Nothing
/// here is a mock except the launchpad.
///
/// ── WHAT WAS BROKEN ─────────────────────────────────────────────────────────────────
/// The platform's per-trade fee lived entirely in `LaunchRouter`, a v3-only contract nobody is
/// obliged to route through. The instant a curve graduated onto PancakeSwap, every trade went
/// through Pancake's router (or an aggregator, or a raw pair call), and the platform's wallet
/// stopped moving. For ever. `grep -c platformFee src/LaunchToken.sol` returned 0 and that was
/// the whole story.
///
/// ── WHAT IS ASSERTED ────────────────────────────────────────────────────────────────
/// Not a getter. A BALANCE DELTA IN WEI on `feeRecipient`, before and after a swap sent through
/// `IUniswapV2Router02(0x10ED43C7…)` - the address the whole of BNB Chain routes through - in
/// BOTH directions, plus the arithmetic that says the fee came out of the leg in flight rather
/// than out of the pool's reserves.
///
/// Chain-guarded, so a normal `forge test` skips it:
///
///   ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
///       --fork-block-number <head-2000> --port 8661 --silent &
///   ~/.foundry/bin/forge test --match-contract BscPlatformFee --rpc-url http://127.0.0.1:8661 -vv
///
/// A local anvil fork is state to READ. Nothing in this file broadcasts.
contract BscPlatformFeeTest is Test {
    uint256 constant DL = type(uint256).max;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether; // pad v3.2: TOTAL - CURVE - the 1% platform cut

    address constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    /// The pad's v3 factory argument. Inert on the v2 path, but it must be the UNISWAP v3
    /// factory rather than PancakeSwap's: `Launchpad.FEE_TIER` is 3000 and Pancake v3 does not
    /// enable that tier, so the constructor refuses it. See BscGraduation.t.sol.
    address constant UNISWAP_V3_FACTORY_BSC = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;

    Launchpad pad;
    CurveGraduator grad;

    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    bool onBsc;

    function setUp() public {
        onBsc = block.chainid == 56;
        if (!onBsc) return;
        pad = new Launchpad(UNISWAP_V3_FACTORY_BSC, WBNB, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 1.35 ether);
        grad = new CurveGraduator(address(pad), PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
        pad.setGraduator(address(grad));
        // 0.1% everywhere, which is this round's target rate. Set explicitly rather than
        // assumed so the numbers below are readable against a named constant.
        pad.setTokenFeeBps(10); // pad v3.2: one per-launch rate, curve and token alike
        assertEq(pad.tokenFeeBps(), 10);
    }

    // ── helpers ────────────────────────────────────────────────────────────────

    function _wbnb(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWBNB(WBNB).deposit{value: amt}();
    }

    function _launch(uint16 taxBps, uint16 launchTaxBps, uint32 launchTaxDuration) internal returns (address token) {
        Launchpad.LaunchParams memory p;
        p.name = "PlatformFee";
        p.symbol = "PFEE";
        p.metadataURI = "ipfs://pfee";
        p.mode = Launchpad.Mode.CURVE;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = taxBps;
        p.lpMode = Launchpad.LpMode.LOCK;
        p.launchTaxBps = launchTaxBps;
        p.launchTaxDuration = launchTaxDuration;
        vm.prank(creator);
        token = pad.launch(p);
    }

    function _buyCurve(address who, address token, uint256 amt) internal returns (uint256 out) {
        _wbnb(who, amt);
        vm.startPrank(who);
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        (p[0], p[1]) = (a, b);
    }

    function _reserves(address token, address pair) internal view returns (uint256 rQuote, uint256 rToken) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        bool t0 = IUniswapV2Pair(pair).token0() == token;
        (rToken, rQuote) = t0 ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    /// @dev What the PAIR will send for `amountIn` of `path[0]`, asked of PANCAKESWAP'S OWN
    /// LIBRARY rather than recomputed here. Deliberately: Pancake v2 charges 0.25% where
    /// Uniswap v2 charges 0.30%, so a hand-rolled `997/1000` would be wrong on this chain in a
    /// way that still produces plausible numbers.
    function _quote(uint256 amountIn, address[] memory path) internal view returns (uint256) {
        return IUniswapV2Router02(PANCAKE_V2_ROUTER).getAmountsOut(amountIn, path)[1];
    }

    /// A graduated launch, ready to trade on a REAL PancakeSwap pair.
    function _graduated(uint16 taxBps) internal returns (address token, address pair) {
        token = _launch(taxBps, 0, 0);
        pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "did not graduate");
        assertTrue(LaunchToken(token).v2Venue(), "the v2 venue is not armed");
        assertEq(IUniswapV2Pair(pair).factory(), PANCAKE_V2_FACTORY, "not a PancakeSwap pair");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  THE BUY LEG
    // ═════════════════════════════════════════════════════════════════════════

    /// A buy through PancakeSwap's own router. The platform's wallet has to move, and it has to
    /// move by exactly 0.1% of what the PAIR SENT - not of what the buyer paid, and not of what
    /// the buyer received, because the levy is taken out of the leg in flight.
    function test_the_platform_is_paid_in_wei_on_a_real_pancakeswap_buy() public {
        if (!onBsc) return;
        (address token, address pair) = _graduated(600); // 6%, the UTILITY cap

        uint256 gross = _quote(1 ether, _path(WBNB, token));
        uint256 expectedPlatform = (gross * 10) / 10000;
        uint256 expectedCreator = (gross * 600) / 10000;
        assertGt(expectedPlatform, 0, "the case is vacuous at this size - fix the test, not the code");

        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 bobBefore = IERC20(token).balanceOf(bob);
        _wbnb(bob, 1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();

        uint256 platformGot = IERC20(token).balanceOf(feeRecipient) - platformBefore;
        uint256 received = IERC20(token).balanceOf(bob) - bobBefore;
        console2.log("BUY  pair sent / buyer got / platform wei:", gross, received, platformGot);
        assertGt(platformGot, 0, "THE PLATFORM WAS PAID NOTHING ON A PANCAKESWAP BUY");
        assertEq(platformGot, expectedPlatform, "not 0.1% of what the pair sent");
        assertEq(received, gross - expectedPlatform - expectedCreator, "the buyer did not get exactly the rest");
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  THE SELL LEG - the one that used to pay zero on every route
    // ═════════════════════════════════════════════════════════════════════════

    /// The direction a v3 launch structurally cannot charge at all, charged here, through
    /// PancakeSwap's own router, and measured three ways:
    ///   1. the platform's wallet moved by 0.1% of what the SELLER SENT;
    ///   2. the PAIR was credited the NET of both legs of the levy - a gross credit would mean
    ///      nothing was taken on the way in;
    ///   3. the pair priced the swap off that net, which is what makes a fee-on-transfer sell
    ///      legal on v2 rather than merely tolerated.
    function test_the_platform_is_paid_in_wei_on_a_real_pancakeswap_sell() public {
        if (!onBsc) return;
        (address token, address pair) = _graduated(600);

        // bob buys first, so what he sells has ordinary provenance.
        _wbnb(bob, 1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();

        uint256 sellSize = IERC20(token).balanceOf(bob) / 2;
        uint256 expectedPlatform = (sellSize * 10) / 10000;
        uint256 expectedCreator = (sellSize * 600) / 10000;
        uint256 netIn = sellSize - expectedPlatform - expectedCreator;
        assertGt(expectedPlatform, 0, "the case is vacuous at this size - fix the test, not the code");

        (, uint256 rT) = _reserves(token, pair);
        uint256 expectedOut = _quote(netIn, _path(token, WBNB));
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 quoteBefore = IWBNB(WBNB).balanceOf(bob);

        vm.startPrank(bob);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            sellSize, 0, _path(token, WBNB), bob, DL
        );
        vm.stopPrank();

        uint256 platformGot = IERC20(token).balanceOf(feeRecipient) - platformBefore;
        (, uint256 rTafter) = _reserves(token, pair);
        console2.log("SELL seller sent / platform wei / WBNB out:", sellSize, platformGot, IWBNB(WBNB).balanceOf(bob) - quoteBefore);
        assertGt(platformGot, 0, "THE PLATFORM WAS PAID NOTHING ON A PANCAKESWAP SELL - the original bug");
        assertEq(platformGot, expectedPlatform, "not 0.1% of what the seller sent");
        assertEq(rTafter - rT, netIn, "the pair must be credited the NET; a GROSS credit means nothing was levied");
        assertEq(IWBNB(WBNB).balanceOf(bob) - quoteBefore, expectedOut, "the pair did not price off the net input");
    }

    /// A trade sent STRAIGHT AT THE PAIR, with no router in the path at all. This is the
    /// strongest form of "no route can dodge it": there is nothing in the path to take a cut,
    /// so anything collected is collected by the token itself.
    function test_a_raw_pair_swap_with_no_router_at_all_still_pays_the_platform() public {
        if (!onBsc) return;
        (address token, address pair) = _graduated(600);

        uint256 amountIn = 1 ether;
        uint256 out = _quote(amountIn, _path(WBNB, token));
        uint256 expectedPlatform = (out * 10) / 10000;

        _wbnb(bob, amountIn);
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        vm.startPrank(bob);
        IERC20(WBNB).transfer(pair, amountIn); // pay the pair directly, no router in the path
        bool t0 = IUniswapV2Pair(pair).token0() == token;
        IUniswapV2Pair(pair).swap(t0 ? out : 0, t0 ? 0 : out, bob, "");
        vm.stopPrank();

        assertEq(
            IERC20(token).balanceOf(feeRecipient) - platformBefore,
            expectedPlatform,
            "a raw pair swap dodged the platform fee"
        );
    }

    // ═════════════════════════════════════════════════════════════════════════
    //  THE WHOLE LIFECYCLE
    // ═════════════════════════════════════════════════════════════════════════

    /// Before the curve, on the curve, and after graduation - the platform earns at every
    /// stage, at 0.1%, and the stage that used to be a hole is the one that now dominates.
    function test_the_platform_earns_at_every_stage_of_a_launch() public {
        if (!onBsc) return;
        address token = _launch(600, 0, 0);
        address pair = pad.getLaunch(token).pool;

        // 1. CURVE: the fee is charged in the BASE asset by the pad itself.
        uint256 baseBefore = IWBNB(WBNB).balanceOf(feeRecipient);
        _buyCurve(alice, token, 10 ether);
        uint256 curveFee = IWBNB(WBNB).balanceOf(feeRecipient) - baseBefore;
        assertGt(curveFee, 0, "the curve leg paid the platform nothing");
        assertTrue(pad.getLaunch(token).graduated, "and it graduated");

        // 2. AFTER GRADUATION: the fee is charged in the TOKEN, by the token, on every route.
        uint256 tokenBefore = IERC20(token).balanceOf(feeRecipient);
        for (uint256 i; i < 3; i++) {
            address who = address(uint160(0xB0B0 + i));
            _wbnb(who, 1 ether);
            vm.startPrank(who);
            IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
            IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
                1 ether, 0, _path(WBNB, token), who, DL
            );
            uint256 bag = IERC20(token).balanceOf(who);
            IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
            IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
                bag, 0, _path(token, WBNB), who, DL
            );
            vm.stopPrank();
        }
        uint256 postGrad = IERC20(token).balanceOf(feeRecipient) - tokenBefore;
        console2.log("curve fee (WBNB wei) / post-graduation fee (token wei):", curveFee, postGrad);
        assertGt(postGrad, 0, "SIX PANCAKESWAP TRADES PAID THE PLATFORM NOTHING - the bug is back");

        // And it is the pair's balance those tokens came out of, not a mint: total supply is
        // fixed at launch and nothing here can change it.
        assertEq(IERC20(token).totalSupply(), 1_000_000_000 ether, "supply moved");
        assertGt(IERC20(token).balanceOf(pair), 0, "the pair still holds the LP side");
    }

    /// The anti-snipe premium slice, at its new 20%, on a real route. It is charged on the
    /// PREMIUM and on nothing else, so a creator can check the napkin: the platform's take is
    /// its flat 0.1% plus a fifth of `currentTaxBps() - baseTaxBps`, and zero of that once the
    /// premium has decayed.
    function test_the_premium_slice_is_a_fifth_of_the_premium_on_a_real_route() public {
        if (!onBsc) return;
        address token = _launch(600, 3000, 1 hours); // 6% base, 30% at launch
        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);

        uint16 tax = LaunchToken(token).currentTaxBps();
        assertGt(tax, 600, "the premium must be live or nothing here is measured");
        uint256 premium = uint256(tax) - 600;

        uint256 gross = _quote(1 ether, _path(WBNB, token));
        uint256 slice = (((gross * premium) / 10000) * 2000) / 10000;
        assertGt(slice, 0, "the slice is a real amount, not a rounding artefact");

        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        uint256 treasuryBefore = IERC20(token).balanceOf(LaunchToken(token).treasury());
        _wbnb(bob, 1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            1 ether, 0, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();

        assertEq(
            IERC20(token).balanceOf(feeRecipient) - platformBefore,
            (gross * 10) / 10000 + slice,
            "platform: the flat fee plus a fifth of the premium, and nothing else"
        );
        assertEq(
            IERC20(token).balanceOf(LaunchToken(token).treasury()) - treasuryBefore,
            (gross * tax) / 10000 - slice,
            "creator: their own levy, less exactly that slice - never a wei of the base tax"
        );
    }

    /// The caps, armed on a curve launch, surviving a real graduation onto a real Pancake pair.
    /// A missing exemption here is not a failed assertion, it is a reverted graduation.
    function test_the_caps_survive_a_real_graduation_and_still_refuse_an_oversized_sell() public {
        if (!onBsc) return;
        address token = _launch(600, 0, 0);
        vm.prank(creator);
        pad.armLimits(token, 100, 1 days, 1 days, 500); // wallet 1%, sell 5%

        address pair = pad.getLaunch(token).pool;
        _buyCurve(alice, token, 10 ether);
        assertTrue(pad.getLaunch(token).graduated, "GRADUATION REVERTED with the caps armed");
        assertTrue(LaunchToken(token).maxSellActive() && LaunchToken(token).maxWalletActive(), "caps live");
        assertTrue(LaunchToken(token).limitExempt(pair), "the pair holds the whole LP side");

        // an ordinary buy still works and still pays the platform
        uint256 platformBefore = IERC20(token).balanceOf(feeRecipient);
        _wbnb(bob, 0.1 ether);
        vm.startPrank(bob);
        IWBNB(WBNB).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            0.1 ether, 0, _path(WBNB, token), bob, DL
        );
        vm.stopPrank();
        assertGt(IERC20(token).balanceOf(bob), 0, "an ordinary buy was refused - a cap is bricking the token");
        assertGt(IERC20(token).balanceOf(feeRecipient) - platformBefore, 0, "and the platform is still paid");

        // An oversized sell is refused - through PancakeSwap's own router, which surfaces it as
        // a failed swap rather than a named error. Sold by ALICE, who filled the curve before
        // any venue existed and is therefore already over the wallet cap: routing the bag
        // through a fresh wallet first would trip the WALLET cap instead and prove the wrong
        // thing. Nothing confiscates what she already holds - she just cannot dump it in one go.
        uint256 over = uint256(LaunchToken(token).maxSellTokens()) + 1;
        assertGt(IERC20(token).balanceOf(alice), over, "alice must be able to attempt the oversized sell");
        vm.startPrank(alice);
        IERC20(token).approve(PANCAKE_V2_ROUTER, type(uint256).max);
        vm.expectRevert();
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            over, 0, _path(token, WBNB), alice, DL
        );
        // …and exactly at the cap goes through, which is what makes it a cap and not a wall.
        IUniswapV2Router02(PANCAKE_V2_ROUTER).swapExactTokensForTokensSupportingFeeOnTransferTokens(
            uint256(LaunchToken(token).maxSellTokens()), 0, _path(token, WBNB), alice, DL
        );
        vm.stopPrank();
    }
}
