// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {V2Launcher} from "../src/v2/V2Launcher.sol";
import {V2LaunchToken} from "../src/v2/V2LaunchToken.sol";
import {V2DividendRouter} from "../src/v2/V2DividendRouter.sol";
import {IUniswapV2Pair} from "../src/v2/interfaces/IUniswapV2.sol";
import {VaultFactory, UniV2RewardSwapper} from "../src/VaultFactory.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {MockV2Factory, MockV2Pair, MockV2Router} from "./V2UniswapMocks.t.sol";

// The 1% of TOTAL supply every launch now sends the platform at creation (owner decision
// 2026-10-17, `V2Launcher.platformSupplyBps` default). Fee assertions measure on top of it.
uint256 constant PLATFORM_CUT = 10_000_000 ether;

// THE PLATFORM'S SLICE OF THE ANTI-SNIPE PREMIUM, in one place for this whole file.
// `V2LaunchToken.ANTI_SNIPE_PLATFORM_BPS` and `V2Launcher.ANTI_SNIPE_PLATFORM_BPS` are the
// two contract-side copies; this is the test-side one, and
// `test_the_rate_is_a_constant_the_launcher_verifies_against_the_deployed_token` asserts all
// three agree AND pins the literal, so moving the rate is one line here and one failing test
// there rather than nine silently-stale arithmetic expectations spread over three suites.
uint256 constant ANTI_SNIPE_SLICE_BPS = 10000; // 100% of the premium, and only of it

/// @dev A second AMM deployment. Exists for one test: a router whose pricer belongs to a
/// different factory than the pad's must not deploy, because it would price every trade with
/// the wrong venue's fee.
contract ForeignRouter {
    address public immutable factory;

    constructor(address f) {
        factory = f;
    }

    function getAmountOut(uint256 amountIn, uint256 rIn, uint256 rOut) external pure returns (uint256) {
        uint256 withFee = amountIn * 997;
        return (withFee * rOut) / (rIn * 1000 + withFee);
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  THE HEADLINE: A DIVIDEND THAT NEVER SELLS THE LAUNCH TOKEN
//
//  Every test in this file is written against the same shape: a real v2 launch on a
//  ported Uniswap-v2 pair, a real RewardsVault, and a real reward asset the holders
//  are actually paid in. The claim under test is not "a dividend arrives" - the
//  pre-existing suite already proves that - but WHERE THE MONEY TO PAY IT CAME FROM.
// ═════════════════════════════════════════════════════════════════════════════

abstract contract V2DividendHarness is Test {
    MockV2Factory v2factory;
    MockV2Router v2router;
    MockERC20 weth;
    MockERC20 usd;
    V2Launcher launcher;
    VaultFactory vaultFactory;
    UniV2RewardSwapper swapper;
    V2DividendRouter router;

    address platform = address(0xFEE);
    address platformOwner = address(0x0FF1CE);
    address creator = address(0xC0FFEE);
    address marketing = address(0x3A4E);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCAA0);
    address dan = address(0xDA4);

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint256 constant SEED_QUOTE = 100 ether;

    uint16 constant PLATFORM_BPS = 100; // 1%/leg
    uint16 constant TAX_BPS = 600; // 6% creator tax (UTILITY cap)
    uint16 constant SKIM_BPS = 300; // 3% of a buy's incoming quote -> holders

    function setUp() public {
        v2factory = new MockV2Factory();
        v2router = new MockV2Router(address(v2factory));
        weth = new MockERC20("Wrapped Ether", "WETH", 18, 0);
        usd = new MockERC20("USD", "USD", 18, 0);
        vaultFactory = new VaultFactory();
        launcher = new V2Launcher(address(v2factory), platform, PLATFORM_BPS, address(vaultFactory), platformOwner);
        launcher.setQuote(address(weth), true, 1 ether, 0);
        swapper = UniV2RewardSwapper(vaultFactory.createV2Swapper(address(v2router), address(weth)));
        router = new V2DividendRouter(address(launcher), address(v2router));

        // A WETH/USD pool, so a quote -> reward conversion has somewhere to go that is NOT
        // the launch pair. That separation is the whole experiment.
        address up = v2factory.createPair(address(weth), address(usd));
        weth.mint(up, 1_000 ether);
        usd.mint(up, 3_000_000 ether);
        MockV2Pair(up).mint(address(this));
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
        p.holdersBps = 5000;
        p.marketingBps = 1000;
        p.marketing = marketing;
        p.salt = bytes32(uint256(1));
    }

    function _launch(V2Launcher.LaunchParams memory p)
        internal
        returns (address token, address pair, RewardsVault vault)
    {
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        (token, pair) = launcher.launch(p);
        vm.stopPrank();
        vault = RewardsVault(launcher.getLaunch(token).vault);
    }

    /// The default subject: 3% quote skim, 6% creator tax, USD dividends.
    function _launchSkimmed() internal returns (address token, address pair, RewardsVault vault) {
        V2Launcher.LaunchParams memory p = _params();
        p.quoteSkimBps = SKIM_BPS;
        (token, pair, vault) = _launch(p);
        _useUsdRewards(vault);
    }

    function _useUsdRewards(RewardsVault vault) internal {
        vm.startPrank(creator);
        vault.setSwapper(address(swapper), 1000);
        vault.setRewardToken(address(usd), true);
        vm.stopPrank();
    }

    function _path(address a, address b) internal pure returns (address[] memory p) {
        p = new address[](2);
        p[0] = a;
        p[1] = b;
    }

    /// A buy THROUGH OUR ROUTER - the skimmed path.
    function _buyRouted(address who, address token, uint256 quoteIn) internal returns (uint256 got) {
        weth.mint(who, quoteIn);
        vm.startPrank(who);
        weth.approve(address(router), quoteIn);
        got = router.buy(token, quoteIn, 0, who, DL);
        vm.stopPrank();
    }

    /// A buy STRAIGHT THROUGH THE AMM'S OWN ROUTER - the unskimmed path a user can always
    /// take, and the tradeoff this design owns rather than hides.
    function _buyDirect(address who, address token, uint256 quoteIn) internal returns (uint256 got) {
        weth.mint(who, quoteIn);
        uint256 before = IERC20(token).balanceOf(who);
        vm.startPrank(who);
        weth.approve(address(v2router), quoteIn);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            quoteIn, 0, _path(address(weth), token), who, DL
        );
        vm.stopPrank();
        got = IERC20(token).balanceOf(who) - before;
    }

    function _sellDirect(address who, address token, uint256 amount) internal {
        vm.startPrank(who);
        IERC20(token).approve(address(v2router), amount);
        v2router.swapExactTokensForTokensSupportingFeeOnTransferTokens(
            amount, 0, _path(token, address(weth)), who, DL
        );
        vm.stopPrank();
    }

    function _reserves(address pair, address token) internal view returns (uint256 rToken, uint256 rQuote) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return IUniswapV2Pair(pair).token0() == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    function _skimParams() internal view returns (V2Launcher.LaunchParams memory p) {
        p = _params();
        p.quoteSkimBps = SKIM_BPS;
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  1. THE HEADLINE - THE DIVIDEND IS FUNDED WITHOUT A SINGLE TOKEN SOLD
// ═════════════════════════════════════════════════════════════════════════════

contract V2DividendsTest is V2DividendHarness {

    /// THE TEST THE WHOLE FEATURE EXISTS FOR, and it is a CONTRAST, because "no tokens were
    /// sold" is only meaningful next to the path that sells them.
    ///
    /// Two identical launches, two identical USD dividends, one difference: A funds holders
    /// out of the TOKEN-denominated tax (`taxTokenToHolders`), which means the vault must
    /// sell the launch token into its own pair to get USD. B funds them out of the QUOTE a
    /// buyer brought in, skimmed before the swap.
    ///
    /// The assertion is on the LAUNCH PAIR'S RESERVES. A sale pushes the token reserve UP and
    /// pulls the quote reserve DOWN - that is what a red candle is. B must not move either.
    function test_a_quote_skimmed_dividend_puts_zero_sell_pressure_on_the_pair() public {
        // ── A: the tax-funded path. Holders paid in USD, funded by selling the token. ──
        V2Launcher.LaunchParams memory pa = _params();
        pa.salt = bytes32(uint256(0xA));
        (address tokA, address pairA, RewardsVault vaultA) = _launch(pa);
        _useUsdRewards(vaultA);
        _buyDirect(alice, tokA, 10 ether); // generates in-token tax
        assertGt(IERC20(tokA).balanceOf(address(vaultA)), 0, "A: the levy is sitting here in TOKEN");

        (uint256 aTokBefore, uint256 aQuoteBefore) = _reserves(pairA, tokA);
        vaultA.distribute();
        (uint256 aTokAfter, uint256 aQuoteAfter) = _reserves(pairA, tokA);
        assertGt(vaultA.reservedReward(), 0, "A: holders really were paid in USD");
        assertGt(aTokAfter, aTokBefore, "A: the vault SOLD the launch token into the pair");
        assertLt(aQuoteAfter, aQuoteBefore, "A: and drained quote out of it doing so");

        // ── B: the quote-skimmed path. Same USD dividend, funded from incoming quote. ──
        V2Launcher.LaunchParams memory pb = _params();
        pb.salt = bytes32(uint256(0xB));
        pb.quoteSkimBps = SKIM_BPS;
        (address tokB, address pairB, RewardsVault vaultB) = _launch(pb);
        _useUsdRewards(vaultB);
        _buyRouted(alice, tokB, 10 ether); // seeds a share base, and skims

        (uint256 bTokBefore, uint256 bQuoteBefore) = _reserves(pairB, tokB);
        uint256 rewardBefore = vaultB.reservedReward();
        _buyRouted(bob, tokB, 10 ether);
        (uint256 bTokAfter, uint256 bQuoteAfter) = _reserves(pairB, tokB);

        assertGt(vaultB.reservedReward(), rewardBefore, "B: holders were paid in USD too");
        // The pair only ever saw a BUY: token reserve down, quote reserve up. If any part of
        // the dividend had been funded by selling, the token reserve would have risen.
        assertLt(bTokAfter, bTokBefore, "B: the pair only ever sold tokens out (a buy)");
        assertGt(bQuoteAfter, bQuoteBefore, "B: and only ever took quote in");
    }

    /// The skim is taken BEFORE the swap, so it never touches the pool at all: the pair's
    /// quote reserve grows by exactly `quoteIn - skim`, never by `quoteIn`.
    function test_the_skim_never_reaches_the_pair() public {
        (address token, address pair,) = _launchSkimmed();
        _buyRouted(alice, token, 5 ether); // establish a share base

        (, uint256 qBefore) = _reserves(pair, token);
        uint256 quoteIn = 10 ether;
        (uint256 skim, uint256 swapIn,) = router.previewBuy(token, quoteIn);
        assertEq(skim, (quoteIn * SKIM_BPS) / 10000, "the skim is the configured bps");
        assertEq(swapIn, quoteIn - skim);

        _buyRouted(bob, token, quoteIn);
        (, uint256 qAfter) = _reserves(pair, token);
        assertEq(qAfter - qBefore, swapIn, "only the un-skimmed remainder reached the pair");
    }

    /// 100% of the skim reaches HOLDERS. It does not run the creator/marketing split, which
    /// is the property that makes the rate something a holder can price: a creator who later
    /// sets `holdersBps` to zero takes the whole tax, and still takes none of the skim.
    function test_the_whole_skim_goes_to_holders_and_the_creator_cannot_redirect_it() public {
        V2Launcher.LaunchParams memory p = _params();
        p.quoteSkimBps = SKIM_BPS;
        (address token,, RewardsVault vault) = _launch(p);

        _buyRouted(alice, token, 5 ether); // share base
        // The creator now takes the entire tax for themselves. The skim must not follow.
        vm.prank(creator);
        vault.setSplit(0, 0);
        assertEq(vault.holdersBps(), 0);

        uint256 creatorQuoteBefore = weth.balanceOf(creator);
        uint256 mktQuoteBefore = weth.balanceOf(marketing);
        uint256 reservedBefore = vault.reservedQuote();

        uint256 quoteIn = 10 ether;
        _buyRouted(bob, token, quoteIn);

        uint256 skim = (quoteIn * SKIM_BPS) / 10000;
        assertEq(vault.reservedQuote() - reservedBefore, skim, "every wei of the skim is owed to holders");
        assertEq(weth.balanceOf(creator), creatorQuoteBefore, "the creator got none of it");
        assertEq(weth.balanceOf(marketing), mktQuoteBefore, "nor did marketing");
    }

    /// THE TRADEOFF, TESTED RATHER THAN ASSERTED IN A COMMENT. A buy sent straight to
    /// PancakeSwap pays zero skim, because only something in the path can take a cut in
    /// quote. What it does NOT escape is the token-level tax - which is the whole reason
    /// that lever is kept as a separate, unavoidable one.
    function test_a_buy_routed_around_us_skips_the_skim_but_never_the_tax() public {
        (address token,, RewardsVault vault) = _launchSkimmed();
        _buyRouted(alice, token, 5 ether); // share base first

        uint256 reservedBefore = vault.reservedQuote() + vault.reservedReward();
        uint256 vaultTokensBefore = IERC20(token).balanceOf(address(vault));
        uint256 platformBefore = IERC20(token).balanceOf(platform);

        _buyDirect(bob, token, 10 ether);

        assertEq(
            vault.reservedQuote() + vault.reservedReward(),
            reservedBefore,
            "routed around us: not one wei of quote was skimmed"
        );
        assertGt(
            IERC20(token).balanceOf(address(vault)),
            vaultTokensBefore,
            "but the token-level creator tax was levied anyway"
        );
        assertGt(IERC20(token).balanceOf(platform), platformBefore, "and so was the platform fee");
    }

    /// Both levers on one launch, and they are legible side by side. `feeConfig` is what a UI
    /// reads to tell a creator which of their two numbers a trader can dodge.
    function test_the_two_levers_are_separately_visible_on_the_token() public {
        (address token,,) = _launchSkimmed();
        (
            uint16 baseTax,
            ,
            uint16 currentTax,
            uint16 platformFee,
            uint16 antiSnipePlatform,
            uint16 burnBps,
            uint16 quoteSkim
        ) = V2LaunchToken(token).feeConfig();
        assertEq(baseTax, TAX_BPS, "the unavoidable lever");
        assertEq(currentTax, TAX_BPS);
        assertEq(quoteSkim, SKIM_BPS, "the avoidable one, reported separately");
        assertEq(platformFee, PLATFORM_BPS);
        assertEq(antiSnipePlatform, ANTI_SNIPE_SLICE_BPS);
        assertEq(burnBps, 0, "off by default");
        // The token's own record is immutable and matches the launcher's.
        assertEq(launcher.getLaunch(token).quoteSkimBps, SKIM_BPS);
    }

    /// The skim pays the holders who were ALREADY there. A buyer does not partly refund their
    /// own skim to themselves, because the accrual happens before their tokens land.
    function test_the_skim_pays_prior_holders_and_not_the_buyer_who_paid_it() public {
        (address token,, RewardsVault vault) = _launch(_skimParams());
        _buyRouted(alice, token, 5 ether); // alice is the incumbent
        uint256 aliceOwedBefore = vault.withdrawableOf(alice);

        _buyRouted(bob, token, 10 ether); // bob pays the skim

        assertEq(vault.withdrawableOf(bob), 0, "bob earned nothing from his own skim");
        assertGt(vault.withdrawableOf(alice), aliceOwedBefore, "alice, who was already here, did");

        // And on the NEXT buy bob is an incumbent like anybody else.
        uint256 bobBefore = vault.withdrawableOf(bob);
        _buyRouted(carol, token, 10 ether);
        assertGt(vault.withdrawableOf(bob), bobBefore, "from the next buy onward he earns normally");
    }

    /// The documented edge: the very first buy into a launch has no holders to pay, so the
    /// vault's existing fallback routes it to the creator. Nothing is stranded and nothing
    /// reverts - a router on a hot path must never revert because a launch is new.
    function test_the_first_buy_ever_has_nobody_to_pay_and_funds_the_creator() public {
        (address token,, RewardsVault vault) = _launch(_skimParams());
        assertEq(vault.totalShares(), 0, "the pair holds the float and is excluded");

        uint256 creatorBefore = weth.balanceOf(creator);
        uint256 quoteIn = 10 ether;
        uint256 got = _buyRouted(alice, token, quoteIn);

        assertGt(got, 0, "the buy still succeeded");
        assertEq(vault.reservedQuote(), 0, "nothing was booked against an empty share base");
        assertEq(weth.balanceOf(creator) - creatorBefore, (quoteIn * SKIM_BPS) / 10000, "it went to the creator");
        assertGt(vault.totalShares(), 0, "and alice is a holder now, so the next buy pays her");
    }

    /// A launch with no skim configured is a plain, honest router: the trade goes through
    /// untouched. Proves the feature is genuinely opt-in rather than a default with a zero.
    function test_a_launch_with_no_skim_is_an_ordinary_router() public {
        (address token, address pair, RewardsVault vault) = _launch(_params());
        _buyRouted(alice, token, 5 ether);
        (, uint256 qBefore) = _reserves(pair, token);
        uint256 reservedBefore = vault.reservedQuote();

        _buyRouted(bob, token, 10 ether);

        (, uint256 qAfter) = _reserves(pair, token);
        assertEq(qAfter - qBefore, 10 ether, "the whole input reached the pair");
        assertEq(vault.reservedQuote(), reservedBefore, "nothing was skimmed");
    }

    /// Selling through this router is taxed exactly like selling straight to the pair - the
    /// router is not exempt and must never be - and it is taxed ONCE, not twice.
    ///
    /// Measured on the LEVY rather than on the proceeds, because proceeds depend on where the
    /// pool happens to be and the levy does not. `seller -> router` is not a pool leg, so it
    /// is untaxed; `router -> pair` is, so exactly one leg's worth of tokens leaves for the
    /// treasury and the platform. Double-taxing would show up here as roughly twice this.
    function test_selling_through_the_router_is_taxed_once_and_no_more() public {
        (address token, address pair, RewardsVault vault) = _launchSkimmed();
        _buyRouted(alice, token, 10 ether);

        uint256 amount = IERC20(token).balanceOf(alice) / 2;
        uint256 tax = V2LaunchToken(token).currentTaxBps();
        uint256 expectedCreator = (amount * tax) / 10000;
        uint256 expectedPlatform = (amount * PLATFORM_BPS) / 10000;

        uint256 vaultBefore = IERC20(token).balanceOf(address(vault));
        uint256 platformBefore = IERC20(token).balanceOf(platform);
        (uint256 rTokBefore,) = _reserves(pair, token);

        vm.startPrank(alice);
        IERC20(token).approve(address(router), amount);
        uint256 routed = router.sell(token, amount, 0, alice, DL);
        vm.stopPrank();

        assertGt(routed, 0, "the sale delivered quote");
        assertEq(IERC20(token).balanceOf(address(vault)) - vaultBefore, expectedCreator, "one creator levy, not two");
        assertEq(IERC20(token).balanceOf(platform) - platformBefore, expectedPlatform, "one platform fee, not two");
        (uint256 rTokAfter,) = _reserves(pair, token);
        assertEq(rTokAfter - rTokBefore, amount - expectedCreator - expectedPlatform, "the pair got the net, once");
        assertEq(IERC20(token).balanceOf(address(router)), 0, "and the router kept nothing");
    }

    /// THE STRONGEST FORM OF THE CLAIM. Point the reward asset at the LAUNCH TOKEN itself -
    /// buyback-and-reflect - and the skim does not merely avoid selling, it BUYS. The quote a
    /// buyer skimmed is spent on the launch token, which is credited to holders as a dividend
    /// they claim in the token. On the tax-funded path this same configuration is a wash (the
    /// levy is already in the token, so nothing is bought); here it is a genuine bid.
    ///
    /// Note that this is the one case where the skim does touch the launch pair, and the
    /// direction is the whole point: token reserve DOWN, quote reserve UP. A buy.
    function test_with_the_launch_token_as_the_reward_the_skim_becomes_a_buyback() public {
        V2Launcher.LaunchParams memory p = _skimParams();
        p.salt = bytes32(uint256(0xB0B0));
        (address token,, RewardsVault vault) = _launch(p);
        _buyRouted(alice, token, 5 ether); // share base

        vm.startPrank(creator);
        vault.setSwapper(address(swapper), 1000);
        vault.setRewardToken(token, false); // reward == the launch token
        vm.stopPrank();
        assertTrue(vault.rewardIsLaunchToken());

        uint256 reservedBefore = vault.reservedReward();
        uint256 vaultTokensBefore = IERC20(token).balanceOf(address(vault));
        _buyRouted(bob, token, 10 ether);

        assertGt(vault.reservedReward(), reservedBefore, "holders are owed launch tokens now");
        assertGt(
            IERC20(token).balanceOf(address(vault)) - vaultTokensBefore,
            0,
            "and the vault is actually holding them"
        );
        // The whole reserve is backed, and alice - who held through it - can take her share
        // in the token itself.
        assertLe(vault.reservedReward(), IERC20(token).balanceOf(address(vault)), "backed");
        uint256 owed = vault.rewardWithdrawableOf(alice);
        assertGt(owed, 0);
        uint256 aliceBefore = IERC20(token).balanceOf(alice);
        vm.prank(alice);
        assertEq(vault.claimReward(), owed);
        assertEq(IERC20(token).balanceOf(alice), aliceBefore + owed, "paid in the launch token");
    }

    /// The venue proof. A token this pad never launched has no `pairOf` record, so the router
    /// refuses it - which is also what stops an attacker-written "token" from naming a
    /// `distributor` this router would approve.
    function test_the_router_refuses_anything_this_pad_did_not_launch() public {
        (address token,,) = _launchSkimmed();
        vm.expectRevert(V2DividendRouter.UnknownLaunch.selector);
        router.launchOf(address(weth));

        vm.expectRevert(V2DividendRouter.UnknownLaunch.selector);
        router.buy(address(weth), 1 ether, 0, alice, DL);

        // The real one resolves cleanly.
        (address pair, address quote, address vault, uint16 skimBps) = router.launchOf(token);
        assertEq(pair, launcher.pairOf(token));
        assertEq(quote, address(weth));
        assertEq(vault, V2LaunchToken(token).distributor());
        assertEq(skimBps, SKIM_BPS);
    }

    /// A router whose pricer belongs to a different AMM deployment would charge every trade
    /// the wrong venue's fee. It must not deploy at all.
    function test_a_router_cannot_be_wired_to_a_foreign_venue() public {
        MockV2Factory other = new MockV2Factory();
        ForeignRouter foreign = new ForeignRouter(address(other));
        vm.expectRevert(V2DividendRouter.BadVenue.selector);
        new V2DividendRouter(address(launcher), address(foreign));
    }

    /// A skim promised with no vault to receive it would be a launch page advertising a
    /// dividend that structurally cannot pay. Refused at launch.
    function test_a_skim_without_a_vault_is_refused_at_launch() public {
        V2Launcher.LaunchParams memory p = _params();
        p.quoteSkimBps = SKIM_BPS;
        p.holdersBps = 0;
        p.marketingBps = 0;
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        vm.expectRevert(V2Launcher.SkimWithoutVault.selector);
        launcher.launch(p);
        vm.stopPrank();
    }

    function test_the_skim_rate_is_capped() public {
        V2Launcher.LaunchParams memory p = _params();
        p.quoteSkimBps = launcher.MAX_QUOTE_SKIM_BPS() + 1;
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        vm.expectRevert(V2Launcher.SkimCap.selector);
        launcher.launch(p);
        vm.stopPrank();
    }

    /// Slippage is enforced on what the buyer ACTUALLY receives - after the skim, after the
    /// pool fee and after the token's buy tax. A bound measured on the pool's pre-tax quote
    /// is a decoration.
    function test_slippage_is_measured_on_what_the_buyer_actually_receives() public {
        (address token,,) = _launchSkimmed();
        _buyRouted(alice, token, 5 ether);

        (,, uint256 grossOut) = router.previewBuy(token, 10 ether);
        weth.mint(bob, 10 ether);
        vm.startPrank(bob);
        weth.approve(address(router), 10 ether);
        // Asking for the pool's gross output must fail: the token's tax is still to come.
        vm.expectRevert(V2DividendRouter.Slippage.selector);
        router.buy(token, 10 ether, grossOut, bob, DL);
        // Net of the token's total fee it succeeds.
        uint256 net = (grossOut * (10000 - V2LaunchToken(token).totalFeeBps())) / 10000;
        assertGe(router.buy(token, 10 ether, net, bob, DL), net);
        vm.stopPrank();
    }

    function test_an_expired_deadline_is_refused() public {
        (address token,,) = _launchSkimmed();
        weth.mint(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(router), 1 ether);
        vm.expectRevert(V2DividendRouter.Expired.selector);
        router.buy(token, 1 ether, 0, alice, block.timestamp - 1);
        vm.stopPrank();
    }

    /// The router is stateless by construction: it must never hold a user's funds between
    /// transactions, because it has no sweep and nobody could get them back.
    function test_the_router_keeps_nothing() public {
        (address token,,) = _launchSkimmed();
        _buyRouted(alice, token, 5 ether);
        _buyRouted(bob, token, 10 ether);
        uint256 amount = IERC20(token).balanceOf(alice) / 2;
        vm.startPrank(alice);
        IERC20(token).approve(address(router), amount);
        router.sell(token, amount, 0, alice, DL);
        vm.stopPrank();

        assertEq(weth.balanceOf(address(router)), 0, "no quote left behind");
        assertEq(IERC20(token).balanceOf(address(router)), 0, "no tokens left behind");
        assertEq(weth.allowance(address(router), V2LaunchToken(token).distributor()), 0, "no dangling allowance");
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  2. THE PLATFORM'S 100% OF THE ANTI-SNIPE PREMIUM
//
//  The elevated launch tax exists to punish snipers, and the machinery that makes it
//  enforceable on every route - the transfer hook, the max-buy cap, the two-axis decay -
//  is the platform's. So the platform is paid out of what the anti-snipe collects, and
//  out of nothing else: 100% OF THE PREMIUM (`currentTax - baseTax`), never of the base
//  tax and never of the trade.
// ═════════════════════════════════════════════════════════════════════════════

contract V2AntiSnipePlatformSliceTest is V2DividendHarness {
    /// A launch with a live anti-snipe premium.
    function _sniped() internal returns (address token, address pair, RewardsVault vault) {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000; // 30% at t=0, decaying to 6%
        p.launchTaxDuration = 1 hours;
        p.salt = bytes32(uint256(0x51));
        return _launch(p);
    }

    /// THE NUMBER, CHECKED EXACTLY. The platform's take on a taxed leg is
    /// `platformFeeBps` of the trade PLUS `ANTI_SNIPE_SLICE_BPS` of the premium - and the
    /// treasury's is the creator tax minus that same slice. Nothing else moves.
    function test_the_platform_takes_its_slice_of_the_premium_and_nothing_more() public {
        (address token, address pair, RewardsVault vault) = _sniped();
        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);

        uint256 tax = V2LaunchToken(token).currentTaxBps();
        assertGt(tax, TAX_BPS, "the premium is live for this test to mean anything");
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rTok);

        uint256 premiumSlice = (((gross * (tax - TAX_BPS)) / 10000) * ANTI_SNIPE_SLICE_BPS) / 10000;
        uint256 expPlatform = (gross * PLATFORM_BPS) / 10000 + premiumSlice;
        uint256 expTreasury = (gross * tax) / 10000 - premiumSlice;

        _buyDirect(alice, token, 1 ether);

        assertGt(premiumSlice, 0, "the slice is a real amount, not a rounding artefact");
        assertEq((IERC20(token).balanceOf(platform) - PLATFORM_CUT), expPlatform, "platform fee + the slice of the premium");
        assertEq(IERC20(token).balanceOf(address(vault)), expTreasury, "the creator levy, less that slice");
        // And the two together are still exactly the levy the trader always paid.
        // (two independent floors vs one combined floor: at most 1 wei apart)
        assertApproxEqAbs(
            (IERC20(token).balanceOf(platform) - PLATFORM_CUT) + IERC20(token).balanceOf(address(vault)),
            (gross * (tax + PLATFORM_BPS)) / 10000,
            1,
            "the split is a move between buckets"
        );
    }

    /// THE TRADER PAYS NOTHING EXTRA. The slice is carved out of the creator's own levy, so
    /// two launches identical but for the slice deliver the buyer the same tokens. This is
    /// the assertion that stops this from becoming a stealth fee increase.
    function test_a_trader_pays_no_more_because_the_platform_takes_a_slice() public {
        (address token, address pair,) = _sniped();
        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rTok);
        uint256 tax = V2LaunchToken(token).currentTaxBps();

        uint256 got = _buyDirect(alice, token, 1 ether);
        assertEq(got, gross - (gross * tax) / 10000 - (gross * PLATFORM_BPS) / 10000, "unchanged: tax + fee, no more");
        (uint16 toTreasury, uint16 toPlatform, uint16 toBurn) = V2LaunchToken(token).taxSplitBps();
        assertEq(uint256(toTreasury) + toPlatform + toBurn, tax + PLATFORM_BPS, "the view agrees with the levy");
        // Not vacuous: the platform really is taking more than its per-leg fee right now, and
        // the treasury really is receiving less than the headline tax. Without both of these
        // the assertion above would hold for a launch that had no slice at all.
        assertGt(toPlatform, PLATFORM_BPS, "the platform's live take exceeds its plain fee");
        assertLt(toTreasury, tax, "and the treasury's is short by exactly that much");
        assertEq(
            uint256(toPlatform) - PLATFORM_BPS,
            ((tax - TAX_BPS) * ANTI_SNIPE_SLICE_BPS) / 10000,
            "the platform's slice of the premium"
        );
    }

    /// ONCE THE PREMIUM HAS DECAYED THE SLICE IS EXACTLY ZERO, for the rest of the token's
    /// life. No cliff, no window to remember: a share of nothing is nothing.
    function test_the_slice_is_zero_once_the_anti_snipe_has_decayed() public {
        (address token, address pair, RewardsVault vault) = _sniped();

        // BEFORE: the slice is live, so this test is a before/after and not just an "after".
        {
            (, uint16 platformNow,) = V2LaunchToken(token).taxSplitBps();
            assertGt(platformNow, PLATFORM_BPS, "the premium slice is being charged right now");
        }

        // Run out BOTH axes: the clock, and the 2%-of-supply sales window.
        _buyDirect(alice, token, 30 ether);
        vm.warp(block.timestamp + 2 hours);
        assertEq(V2LaunchToken(token).currentTaxBps(), TAX_BPS, "back to the base tax");

        uint256 platformBefore = IERC20(token).balanceOf(platform);
        uint256 vaultBefore = IERC20(token).balanceOf(address(vault));
        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rTok);

        _buyDirect(bob, token, 1 ether);

        assertEq(
            IERC20(token).balanceOf(platform) - platformBefore,
            (gross * PLATFORM_BPS) / 10000,
            "the platform is back to its plain per-leg fee"
        );
        assertEq(
            IERC20(token).balanceOf(address(vault)) - vaultBefore,
            (gross * TAX_BPS) / 10000,
            "and the creator keeps the whole base tax"
        );
        (, uint16 toPlatform,) = V2LaunchToken(token).taxSplitBps();
        assertEq(toPlatform, PLATFORM_BPS);
    }

    /// A launch with no anti-snipe at all never pays this line, on any leg, ever.
    function test_a_launch_with_no_anti_snipe_never_pays_the_slice() public {
        (address token, address pair, RewardsVault vault) = _launch(_params()); // launchTaxBps = 0
        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rTok);
        _buyDirect(alice, token, 1 ether);
        assertEq((IERC20(token).balanceOf(platform) - PLATFORM_CUT), (gross * PLATFORM_BPS) / 10000);
        assertEq(IERC20(token).balanceOf(address(vault)), (gross * TAX_BPS) / 10000);
    }

    /// THE RATE IS A CONSTANT AND CANNOT BE RAISED. There is no setter on the token - it has
    /// none for anything - and the launcher checks its own mirror against the bytecode of the
    /// token it just deployed, so the two can never publish different numbers.
    function test_the_rate_is_a_constant_the_launcher_verifies_against_the_deployed_token() public {
        (address token, address pair,) = _sniped();
        // THE LITERAL IS PINNED HERE AND NOWHERE ELSE. Every other expectation in this file
        // derives from `ANTI_SNIPE_SLICE_BPS`, so this is the single test that fails when the
        // rate moves - which is the point of having one. It also proves the file's constant is
        // the chain's, so "derived" never means "assumed".
        assertEq(V2LaunchToken(token).ANTI_SNIPE_PLATFORM_BPS(), 10000, "100%, in the bytecode");
        assertEq(launcher.ANTI_SNIPE_PLATFORM_BPS(), 10000, "and the launcher publishes the same number");
        assertEq(ANTI_SNIPE_SLICE_BPS, 10000, "and this file's own constant is the same number");
        (,,,, uint16 antiSnipePlatform,,) = V2LaunchToken(token).feeConfig();
        assertEq(antiSnipePlatform, 10000, "and so does the config a creator reads");

        // "Cannot be raised later" is a claim about the whole surface, not one getter. There
        // is no setter for the rate because there is no setter for anything: the only two
        // mutating entry points the token ever had are one-shot and were spent at launch.
        _buyDirect(alice, token, 20 ether);
        vm.warp(block.timestamp + 30 days);
        vm.startPrank(platformOwner);
        vm.expectRevert(V2LaunchToken.NotLaunchpad.selector);
        V2LaunchToken(token).setPair(pair);
        vm.expectRevert(V2LaunchToken.NotLaunchpad.selector);
        V2LaunchToken(token).setDistributor(platformOwner);
        vm.stopPrank();
        vm.prank(address(launcher));
        vm.expectRevert(V2LaunchToken.AlreadySet.selector);
        V2LaunchToken(token).setPair(pair); // not even the launcher, and it is the only caller
        assertEq(V2LaunchToken(token).ANTI_SNIPE_PLATFORM_BPS(), 10000, "unchanged, and unchangeable");
    }

    /// The creator is TOLD, on chain, at the moment the number is fixed. `LaunchFees` is
    /// where "what the platform takes" stops being something you have to read out of bytecode.
    function test_the_launch_config_event_states_what_the_platform_takes() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        p.burnBps = 1000;
        p.quoteSkimBps = SKIM_BPS;
        p.salt = bytes32(uint256(0x1E));

        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        vm.recordLogs();
        (address token,) = launcher.launch(p);
        vm.stopPrank();

        Vm.Log[] memory logs = vm.getRecordedLogs();
        bytes32 sig = keccak256("LaunchFees(address,uint16,uint16,uint16,uint16,uint16,uint16)");
        bool seen;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics.length == 0 || logs[i].topics[0] != sig) continue;
            seen = true;
            assertEq(address(uint160(uint256(logs[i].topics[1]))), token);
            (
                uint16 baseTax,
                uint16 launchTax,
                uint16 platformFee,
                uint16 antiSnipePlatform,
                uint16 burnBps,
                uint16 quoteSkim
            ) = abi.decode(logs[i].data, (uint16, uint16, uint16, uint16, uint16, uint16));
            assertEq(baseTax, TAX_BPS);
            assertEq(launchTax, 3000);
            assertEq(platformFee, PLATFORM_BPS);
            assertEq(antiSnipePlatform, ANTI_SNIPE_SLICE_BPS, "the platform's cut of the premium is in the record");
            assertEq(burnBps, 1000);
            assertEq(quoteSkim, SKIM_BPS);
        }
        assertTrue(seen, "LaunchFees must be emitted");
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  3. THE OPTIONAL BURN
//
//  `burnBps` of the creator levy goes to 0x…dEaD on every taxed leg. Off by default,
//  capped at half the levy, and - the part that actually needed proving - it must leave
//  the vault's share accounting and its magnified accumulator consistent.
// ═════════════════════════════════════════════════════════════════════════════

contract V2BurnFromTaxTest is V2DividendHarness {
    uint16 constant BURN_BPS = 5000; // half the creator levy

    function _burning() internal returns (address token, address pair, RewardsVault vault) {
        V2Launcher.LaunchParams memory p = _params();
        p.burnBps = BURN_BPS;
        p.salt = bytes32(uint256(0xB04));
        return _launch(p);
    }

    /// Off by default. A launch that did not ask for a burn burns nothing, ever.
    function test_the_burn_is_off_by_default() public {
        (address token,,) = _launch(_params());
        assertEq(V2LaunchToken(token).burnBps(), 0);
        _buyDirect(alice, token, 5 ether);
        _sellDirect(alice, token, IERC20(token).balanceOf(alice) / 2);
        assertEq(IERC20(token).balanceOf(DEAD), 0, "nothing was burned");
    }

    /// THE CARVE-OUT, CHECKED EXACTLY: the burn comes OUT OF the creator levy, not on top of
    /// it, so the trader pays exactly what they would have without it.
    function test_the_burn_is_carved_out_of_the_levy_and_costs_the_trader_nothing() public {
        (address token, address pair, RewardsVault vault) = _burning();
        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);
        uint256 gross = v2router.getAmountOut(1 ether, rQuote, rTok);
        uint256 levy = (gross * TAX_BPS) / 10000;
        uint256 fee = (gross * PLATFORM_BPS) / 10000;
        uint256 expBurn = (levy * BURN_BPS) / 10000;

        uint256 got = _buyDirect(alice, token, 1 ether);

        assertEq(IERC20(token).balanceOf(DEAD), expBurn, "half the levy burned");
        assertEq(IERC20(token).balanceOf(address(vault)), levy - expBurn, "the vault got the other half");
        assertEq((IERC20(token).balanceOf(platform) - PLATFORM_CUT), fee, "the platform fee is untouched by the burn");
        assertEq(got, gross - levy - fee, "and the buyer received exactly what they always would");
    }

    /// 0x…dEaD, NEVER address(0), and never a supply-reducing burn. The ERC-20 `Transfer` to
    /// dEaD is the burn event, so `balanceOf(dEaD)` is the running total every explorer
    /// already reads.
    function test_burned_tokens_go_to_dEaD_and_total_supply_never_moves() public {
        (address token,,) = _burning();
        assertEq(V2LaunchToken(token).BURN_ADDRESS(), DEAD);

        _buyDirect(alice, token, 5 ether);
        _sellDirect(alice, token, IERC20(token).balanceOf(alice) / 2);
        _buyDirect(bob, token, 5 ether);

        assertGt(IERC20(token).balanceOf(DEAD), 0, "tokens really were burned");
        assertEq(IERC20(token).balanceOf(address(0)), 0, "and none of them went to address(0)");
        assertEq(IERC20(token).totalSupply(), SUPPLY, "totalSupply is a launch-time constant");
    }

    /// THE REASON IT IS dEaD AND NOT A REAL `_burn`, TESTED. `RewardsVault.rewardMagCeiling()`
    /// bounds an accumulator that NEVER RESETS, and it derives that bound from
    /// `token.totalSupply()`. A bound that can loosen after the fact is not a bound: a real
    /// burn would shrink the denominator and raise the ceiling, retroactively re-authorising
    /// products that were already written down under the old one. Burning to dEaD holds the
    /// supply at its launch value, so the ceiling is a constant anyone can compute once.
    function test_burning_cannot_loosen_the_reward_ceiling() public {
        (address token,, RewardsVault vault) = _burning();
        _buyDirect(alice, token, 5 ether);
        uint256 ceilingBefore = vault.rewardMagCeiling();

        for (uint256 i; i < 6; i++) {
            _buyDirect(bob, token, 5 ether);
            _sellDirect(bob, token, IERC20(token).balanceOf(bob) / 2);
        }

        assertGt(IERC20(token).balanceOf(DEAD), 1e22, "a lot of supply is now at dEaD");
        assertEq(vault.rewardMagCeiling(), ceilingBefore, "and the ceiling did not budge");
    }

    /// Burned supply must not earn. dEaD is excluded in the vault's constructor, so the burn
    /// shrinks `totalShares` by exactly what it destroyed - which is the correct direction:
    /// every surviving holder's slice of the NEXT accrual goes up, and no correction already
    /// written moves.
    function test_burned_supply_earns_nothing_and_shrinks_the_share_base() public {
        (address token,, RewardsVault vault) = _burning();
        _buyDirect(alice, token, 5 ether);
        _buyDirect(bob, token, 5 ether);

        assertEq(vault.sharesOf(DEAD), 0, "dEaD holds tokens but no shares");
        assertGt(IERC20(token).balanceOf(DEAD), 0);
        assertEq(
            vault.totalShares(),
            IERC20(token).balanceOf(alice) + IERC20(token).balanceOf(bob),
            "the share base is exactly the real holders, burn excluded"
        );

        // A dividend now, and dEaD is not among the claimants.
        weth.mint(address(vault), 10 ether);
        vault.distribute();
        assertGt(vault.withdrawableOf(alice), 0);
        assertEq(vault.withdrawableOf(DEAD), 0, "the fire claims nothing");
        assertLe(
            vault.withdrawableOf(alice) + vault.withdrawableOf(bob),
            vault.reservedQuote(),
            "and the reserve still covers everyone"
        );
    }

    /// Capped, and the cap is enforced at launch where a creator can still change their mind.
    function test_the_burn_is_capped() public {
        V2Launcher.LaunchParams memory p = _params();
        p.burnBps = launcher.MAX_BURN_BPS() + 1;
        weth.mint(creator, p.quoteAmount);
        vm.startPrank(creator);
        weth.approve(address(launcher), p.quoteAmount);
        vm.expectRevert(V2Launcher.BurnCap.selector);
        launcher.launch(p);
        vm.stopPrank();
    }

    /// All three carve-outs on one launch at once: the anti-snipe premium slice, the burn,
    /// and the dividend skim. They compose without any of them eating another's share, and
    /// the trader's total cost is still just tax + platform fee (+ the skim, in quote).
    function test_the_burn_the_platform_slice_and_the_skim_compose() public {
        V2Launcher.LaunchParams memory p = _params();
        p.launchTaxBps = 3000;
        p.launchTaxDuration = 1 hours;
        p.burnBps = BURN_BPS;
        p.quoteSkimBps = SKIM_BPS;
        p.salt = bytes32(uint256(0xA11));
        (address token, address pair, RewardsVault vault) = _launch(p);

        _buyRouted(alice, token, 5 ether); // share base + first skim (to the creator)

        (uint256 rTok, uint256 rQuote) = _reserves(pair, token);
        uint256 tax = V2LaunchToken(token).currentTaxBps();
        uint256 quoteIn = 10 ether;
        uint256 skim = (quoteIn * SKIM_BPS) / 10000;
        uint256 gross = v2router.getAmountOut(quoteIn - skim, rQuote, rTok);

        uint256 levy = (gross * tax) / 10000;
        uint256 premiumSlice = (((gross * (tax - TAX_BPS)) / 10000) * ANTI_SNIPE_SLICE_BPS) / 10000;
        uint256 creatorAfterSlice = levy - premiumSlice;
        uint256 expBurn = (creatorAfterSlice * BURN_BPS) / 10000;

        uint256 deadBefore = IERC20(token).balanceOf(DEAD);
        uint256 platBefore = IERC20(token).balanceOf(platform);
        uint256 vaultBefore = IERC20(token).balanceOf(address(vault));
        uint256 reservedBefore = vault.reservedQuote();

        uint256 got = _buyRouted(bob, token, quoteIn);

        assertEq(IERC20(token).balanceOf(DEAD) - deadBefore, expBurn, "burn: bps of the levy AFTER the slice");
        assertEq(
            IERC20(token).balanceOf(platform) - platBefore,
            (gross * PLATFORM_BPS) / 10000 + premiumSlice,
            "platform: per-leg fee + the slice of the premium"
        );
        assertEq(
            IERC20(token).balanceOf(address(vault)) - vaultBefore,
            creatorAfterSlice - expBurn,
            "treasury: what is left of the creator levy"
        );
        assertEq(vault.reservedQuote() - reservedBefore, skim, "skim: in quote, straight to holders");
        assertEq(got, gross - levy - (gross * PLATFORM_BPS) / 10000, "and the buyer's token cost is unchanged");
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  4. THE TWO RECIPIENTS THAT WOULD SILENTLY EAT A TRADE
// ═════════════════════════════════════════════════════════════════════════════

contract V2RouterRecipientTest is V2DividendHarness {
    /// This router has no sweep, so tokens delivered to it are unrecoverable; and a buy
    /// delivered back into the pair is a donation to the next trader. Neither reverts on its
    /// own, so the router refuses both rather than letting a caller lose a whole trade to a
    /// mistyped recipient.
    function test_the_router_refuses_to_deliver_to_itself_or_to_the_pair() public {
        (address token, address pair,) = _launchSkimmed();
        _buyRouted(alice, token, 5 ether);

        weth.mint(bob, 2 ether);
        vm.startPrank(bob);
        weth.approve(address(router), 2 ether);
        vm.expectRevert(V2DividendRouter.BadRecipient.selector);
        router.buy(token, 1 ether, 0, address(router), DL);
        vm.expectRevert(V2DividendRouter.BadRecipient.selector);
        router.buy(token, 1 ether, 0, pair, DL);
        // A normal recipient still works, so this is a guard and not a wall.
        assertGt(router.buy(token, 1 ether, 0, carol, DL), 0);
        vm.stopPrank();

        uint256 amount = IERC20(token).balanceOf(alice) / 2;
        vm.startPrank(alice);
        IERC20(token).approve(address(router), amount);
        vm.expectRevert(V2DividendRouter.BadRecipient.selector);
        router.sell(token, amount, 0, pair, DL);
        vm.stopPrank();
    }
}

// ═════════════════════════════════════════════════════════════════════════════
//  5. THE PAYOUT ASSET, CHOSEN AT LAUNCH
//
//  `RewardsVault.setRewardToken` is `onlyCreator`, which is correct - the payout asset
//  is the creator's revenue config and a platform admin who could rewrite it could
//  redirect a whole launch's dividends. The consequence, before this feature, was that
//  choosing one meant a SECOND transaction after the launch, which most creators never
//  make. So `V2Launcher` is born as the vault's creator, sets the asset, and hands the
//  seat back inside the launch transaction.
//
//  These tests are mostly about the handover being EXACT, because a launcher that keeps
//  any part of the creator seat would be a far worse bug than the one being fixed.
// ═════════════════════════════════════════════════════════════════════════════

contract V2LaunchTimeDividendAssetTest is V2DividendHarness {
    /// THE HEADLINE: the creator picks USD in the launch form and never signs anything
    /// else about it. Compare `_useUsdRewards`, which every other test in this file has to
    /// call - that is the second transaction this feature removes.
    function test_the_payout_asset_is_chosen_at_launch_with_no_second_transaction() public {
        V2Launcher.LaunchParams memory p = _skimParams();
        p.dividendToken = address(usd);
        (address token,, RewardsVault vault) = _launch(p);

        assertEq(vault.rewardToken(), address(usd), "the vault was born paying in USD");
        assertEq(vault.rewardAsset(), address(usd), "and the asset is pinned to it");
        assertFalse(
            vault.taxTokenToHolders(),
            "picking an ASSET is not picking a new split - that stays the creator's call"
        );

        // End to end. The venue adapter is platform/creator config rather than part of this
        // feature (see the note in `_wireVault`), so it is set here explicitly - but note
        // that `setRewardToken` is NEVER called by anyone in this test.
        vm.prank(creator);
        vault.setSwapper(address(swapper), 1000);

        _buyRouted(alice, token, 5 ether); // share base, and the skim that funds the round
        _buyRouted(bob, token, 10 ether);

        uint256 owed = vault.rewardWithdrawableOf(alice);
        assertGt(owed, 0, "alice is owed a dividend");
        uint256 before = usd.balanceOf(alice);
        vm.prank(alice);
        assertEq(vault.claimReward(), owed);
        assertEq(usd.balanceOf(alice), before + owed, "and it arrived as USD, not as the quote");
    }

    /// The seat is handed BACK, completely. The creator owns their revenue config exactly as
    /// they would on a launch that never named an asset, and the launcher owns none of it.
    function test_the_creator_gets_the_vault_seat_back_intact() public {
        V2Launcher.LaunchParams memory p = _skimParams();
        p.dividendToken = address(usd);
        (,, RewardsVault vault) = _launch(p);

        assertEq(vault.creator(), creator, "the creator seat went to the creator");
        assertTrue(vault.excluded(creator), "whose bucket still must not self-dividend");
        assertTrue(vault.excluded(address(launcher)), "and the launcher is still system-excluded");

        // The launcher kept nothing. Every creator-owned lever refuses it.
        vm.startPrank(address(launcher));
        vm.expectRevert(bytes("vault: not creator"));
        vault.setRewardToken(address(weth), false);
        vm.expectRevert(bytes("vault: not creator"));
        vault.setSplit(0, 0);
        vm.expectRevert(bytes("vault: not creator"));
        vault.setCreator(address(launcher));
        vm.stopPrank();

        // And the creator has the full set, including the ability to change their mind about
        // the asset - the escape hatch a launch-time choice must not close.
        vm.startPrank(creator);
        vault.setSplit(4000, 1000);
        vault.setRewardToken(address(0), false);
        vm.stopPrank();
        assertEq(vault.rewardToken(), address(0), "back to paying in the pairing asset");
        assertEq(vault.rewardAsset(), address(usd), "what was already earned stays earned in USD");
    }

    /// The subtle one. `RewardsVault` resolves a zero `marketing` to "the creator" - and
    /// during the handover the creator is momentarily the LAUNCHER, so a naive wiring would
    /// leave the marketing wallet pointing at the launchpad for ever, where the marketing
    /// slice would be stranded. The launcher resolves the default itself for that reason.
    function test_the_marketing_default_survives_the_launchers_brief_tenure() public {
        V2Launcher.LaunchParams memory p = _skimParams();
        p.dividendToken = address(usd);
        p.marketing = address(0); // "send it to me"
        (,, RewardsVault vault) = _launch(p);

        assertEq(vault.marketing(), creator, "the marketing wallet is the CREATOR, not the launcher");
        assertTrue(vault.marketing() != address(launcher), "and emphatically not the launchpad");
        assertTrue(vault.excluded(creator));

        // The same default on a launch with no dividend asset, so the two paths agree.
        V2Launcher.LaunchParams memory q = _skimParams();
        q.marketing = address(0);
        q.salt = bytes32(uint256(0xDEFA));
        (,, RewardsVault plain) = _launch(q);
        assertEq(plain.marketing(), creator, "identical on the path that never took the seat");
        assertEq(plain.creator(), creator);
    }

    /// address(0) IS the default and it must stay the default: nothing about a launch that
    /// does not name an asset may change.
    function test_address_zero_keeps_paying_in_the_pairing_asset() public {
        (address token,, RewardsVault vault) = _launchSkimmedNoReward();

        assertEq(vault.rewardToken(), address(0), "no reward asset");
        assertEq(vault.rewardAsset(), address(0), "and none pinned");
        assertEq(vault.creator(), creator);
        assertEq(vault.marketing(), marketing);

        _buyRouted(alice, token, 5 ether);
        _buyRouted(bob, token, 10 ether);
        uint256 owed = vault.withdrawableOf(alice);
        assertGt(owed, 0, "the dividend still accrues");
        uint256 before = weth.balanceOf(alice);
        vm.prank(alice);
        vault.claim();
        assertEq(weth.balanceOf(alice), before + owed, "paid in the pairing asset, as always");
    }

    /// An asset the vault could never actually pay in is refused AT LAUNCH, where a creator
    /// can still change it - not on the first distribution, months later, by silently
    /// degrading to the quote.
    function test_a_dividend_asset_that_cannot_work_is_refused_at_launch() public {
        V2Launcher.LaunchParams memory p = _skimParams();

        // The quote itself. The vault spells "pay in quote" as address(0); naming it
        // explicitly would put one asset in both of its buckets.
        p.dividendToken = address(weth);
        vm.expectRevert(V2Launcher.BadDividendToken.selector);
        launcher.launch(p);

        // A wallet, not a token.
        p.dividendToken = address(0xBEEF);
        vm.expectRevert(V2Launcher.BadDividendToken.selector);
        launcher.launch(p);

        // A token whose decimals would walk the vault's accumulator to its ceiling. This is
        // `RewardsVault.MAX_REWARD_DECIMALS`, enforced here so the launch fails instead.
        MockERC20 huge = new MockERC20("Huge", "HUGE", 28, 0);
        p.dividendToken = address(huge);
        vm.expectRevert(V2Launcher.BadDividendToken.selector);
        launcher.launch(p);

        // 27 decimals is the boundary and is allowed - this is a bound, not a ban.
        MockERC20 wide = new MockERC20("Wide", "WIDE", 27, 0);
        p.dividendToken = address(wide);
        p.salt = bytes32(uint256(0x27));
        (,, RewardsVault ok) = _launch(p);
        assertEq(ok.rewardToken(), address(wide));

        // And a payout asset with no vault to pay it: without a holders' share no
        // RewardsVault is created at all, so the choice would be silently discarded.
        V2Launcher.LaunchParams memory q = _skimParams();
        q.dividendToken = address(usd);
        q.holdersBps = 0;
        q.quoteSkimBps = 0; // else SkimWithoutVault fires first and proves nothing
        q.salt = bytes32(uint256(0x28));
        vm.expectRevert(V2Launcher.DividendWithoutVault.selector);
        launcher.launch(q);
    }

    /// THE HARDER HALF OF THE SAME MISTAKE, and the one that used to be silent all the way
    /// through: a vault EXISTS, a payout asset is recorded, the launch page renders a dividend
    /// - and nothing will ever be paid, in that asset or in any other.
    ///
    /// The arithmetic, because "it does not work" is not an argument. On this venue the creator
    /// levy arrives as the launch TOKEN. `RewardsVault.distribute` routes the holders' bps of
    /// that token-side income only when `taxTokenToHolders` is on, and `_wireVault` passes it
    /// OFF deliberately - turning it on would sell the creator's token into their own pair on
    /// every distribution, which is a decision that belongs to the creator and not to a field
    /// that names an asset. So the holders' bps is computed against the QUOTE the vault holds,
    /// and on this venue the ONLY thing that ever sends it quote is `V2DividendRouter`, out of
    /// `quoteSkimBps`. Zero skim, zero quote, zero dividend, no revert and no event.
    ///
    /// Three statements: the combination is refused; each half of it is still fine on its own;
    /// and the config that was silently broken is exactly the config that now works.
    function test_a_dividend_asset_with_nothing_to_fund_it_is_refused_at_launch() public {
        V2Launcher.LaunchParams memory p = _skimParams();
        p.dividendToken = address(usd);
        p.quoteSkimBps = 0; // a payout asset, a vault to pay it, and no funding at all
        p.salt = bytes32(uint256(0xF6));
        vm.expectRevert(V2Launcher.DividendWithoutFunding.selector);
        launcher.launch(p);

        // Neither half is banned on its own. A skim with no payout asset pays holders in the
        // pairing asset, which is what every launch did before the asset field existed...
        V2Launcher.LaunchParams memory a = _skimParams();
        a.salt = bytes32(uint256(0xF7));
        (,, RewardsVault plain) = _launch(a);
        assertEq(plain.rewardToken(), address(0), "no asset named, and that is a complete launch");

        // ...and a launch with neither names no FOREIGN asset - but it is emphatically not a
        // launch with no dividend. It carries `holdersBps == 5000`, and on this venue with no
        // skim the only income there will ever be is the launch TOKEN, so that is what holders
        // are paid in. This assertion used to read `assertEq(bare.rewardToken(), address(0))`
        // and called the result "the plainest launch there is": it was R10, asserted as a
        // feature. See `test_a_holders_share_with_no_skim_is_paid_in_the_launch_token`.
        V2Launcher.LaunchParams memory b = _params();
        b.salt = bytes32(uint256(0xF8));
        (,, RewardsVault bare) = _launch(b);
        assertEq(bare.rewardToken(), bare.rewardAsset(), "one asset, and the vault is paying in it");
        assertEq(bare.rewardAsset(), address(bare.token()), "which is the launch token itself");
        assertTrue(bare.taxTokenToHolders(), "funded out of the only levy this venue produces");

        // The refused combination, with the one field that was missing. This is the same
        // launch the creator was trying to make, and now it pays.
        V2Launcher.LaunchParams memory c = _skimParams();
        c.dividendToken = address(usd);
        c.salt = bytes32(uint256(0xF9));
        (address token,, RewardsVault vault) = _launch(c);
        assertEq(vault.rewardToken(), address(usd));
        vm.prank(creator);
        vault.setSwapper(address(swapper), 1000);
        _buyRouted(alice, token, 5 ether);
        _buyRouted(bob, token, 10 ether);
        assertGt(vault.rewardWithdrawableOf(alice), 0, "a funded dividend actually accrues");
    }

    /// R10. THE SAME DEFECT AS R4, ONE LEVEL UP: A LAUNCH THAT SHOWS A HOLDERS' PERCENTAGE
    /// PAYS IT, AND ON THIS VENUE THAT MEANS PAYING IT IN THE LAUNCH TOKEN.
    ///
    /// The arithmetic that was wrong. `holdersBps != 0`, `quoteSkimBps == 0`,
    /// `dividendToken == 0` was accepted, a vault WAS created reporting `holdersBps() == 3000`,
    /// and then: on a v2 pair every leg of the levy arrives as the launch TOKEN, the vault paid
    /// the holders' bps of the QUOTE side only, and with no skim no quote ever arrived. Reward
    /// bucket zero, quote bucket zero, the whole levy to the creator, no revert and no event.
    ///
    /// Why it is PAID rather than REFUSED, which was the other candidate. Refusing would make
    /// holder dividends available only to launches that ALSO run the router's buy-side quote
    /// skim - a second, different levy on buyers, and a route-dependent one that a buyer going
    /// straight to the AMM's own router simply declines. Paying costs the creator exactly the
    /// slice that was always labelled the holders' and costs a buyer nothing.
    ///
    /// Why paying in the launch token is not the thing the last round refused to do. That
    /// refusal was about the SWAP: routing the token-denominated levy to holders while the
    /// payout asset is FOREIGN means selling the launch token into the creator's own pair on
    /// every distribution. When the payout asset IS the launch token there is no swap at all -
    /// the slice is already denominated in it - so the pair does not move. That is asserted
    /// here on the reserves, not argued.
    function test_a_holders_share_with_no_skim_is_paid_in_the_launch_token() public {
        V2Launcher.LaunchParams memory p = _params();
        p.holdersBps = 3000;
        p.marketingBps = 1000; // creator 60%
        p.quoteSkimBps = 0; // nothing will ever send this vault quote
        p.salt = bytes32(uint256(0x10));
        (address token, address pair, RewardsVault vault) = _launch(p);

        assertEq(vault.holdersBps(), 3000, "the launch page's 30% is on chain");
        assertEq(vault.rewardAsset(), token, "and the vault pays it in the launch token");
        assertTrue(vault.taxTokenToHolders(), "out of the token levy, which is the only income there is");

        // Real trades, through the AMM's own router, both legs.
        uint256 held = _buyDirect(alice, token, 10 ether);
        _sellDirect(alice, token, held / 2);
        _buyDirect(bob, token, 5 ether);
        assertEq(weth.balanceOf(address(vault)), 0, "no quote reaches this vault, which is the premise");

        uint256 pot = IERC20(token).balanceOf(address(vault));
        uint256 mkt = (pot * 1000) / 10000;
        uint256 holders = (pot * 3000) / 10000;
        assertGt(holders, 0, "the case would be vacuous at this size - fix the test, not the code");
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 mktBefore = IERC20(token).balanceOf(marketing);

        (uint256 rTokBefore, uint256 rQuoteBefore) = _reserves(pair, token);
        vault.distribute();
        (uint256 rTokAfter, uint256 rQuoteAfter) = _reserves(pair, token);
        assertEq(rTokAfter, rTokBefore, "not one wei was sold into the pair");
        assertEq(rQuoteAfter, rQuoteBefore, "and no quote was drained out of it");

        assertEq(IERC20(token).balanceOf(marketing) - mktBefore, mkt, "marketing 10%");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, pot - mkt - holders, "creator 60%, not 90%");
        assertEq(vault.reservedReward(), holders, "holders 30%, booked to holders");
        assertEq(IERC20(token).balanceOf(address(vault)), holders, "and backed by what is still here");

        uint256 owedA = vault.rewardWithdrawableOf(alice);
        uint256 owedB = vault.rewardWithdrawableOf(bob);
        assertApproxEqAbs(owedA + owedB, holders, 2, "the slice is owed to the holders, all of it");
        uint256 before = IERC20(token).balanceOf(alice);
        vm.prank(alice);
        assertEq(vault.claimReward(), owedA);
        assertEq(IERC20(token).balanceOf(alice) - before, owedA, "paid, in the launch token, untaxed");
    }

    /// SCOPE. A launch that IS funded in quote keeps paying in quote and pins nothing, so the
    /// creator's ability to name a payout asset later survives. Reflections are the answer to
    /// "there is no other income", not a new default for every v2 launch.
    function test_a_skimmed_launch_is_untouched_and_keeps_its_payout_asset_free() public {
        (address token,, RewardsVault vault) = _launchSkimmedNoReward();
        assertEq(vault.rewardToken(), address(0), "still paying in the pairing asset");
        assertEq(vault.rewardAsset(), address(0), "and nothing is pinned");
        assertFalse(vault.taxTokenToHolders(), "the token side is still the creator's");

        _buyRouted(alice, token, 5 ether); // seeds the share base; her own skim predates it
        _buyRouted(bob, token, 10 ether);
        assertGt(vault.withdrawableOf(alice), 0, "the skim pays holders in quote, as designed");

        // The seat is still worth something: the creator can still choose USD afterwards.
        vm.prank(creator);
        vault.setRewardToken(address(usd), false);
        assertEq(vault.rewardAsset(), address(usd), "the creator's choice is still open to them");
    }

    /// @dev The default skimmed launch WITHOUT `_useUsdRewards` - i.e. exactly what every
    /// launch looked like before this feature existed.
    function _launchSkimmedNoReward() internal returns (address token, address pair, RewardsVault vault) {
        (token, pair, vault) = _launch(_skimParams());
    }
}
