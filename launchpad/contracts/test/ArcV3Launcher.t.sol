// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {ArcV3Launcher} from "../src/arc/ArcV3Launcher.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {TickMath} from "../src/libraries/TickMath.sol";

contract FeeQuote is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function _update(address from, address to, uint256 value) internal override {
        if (from != address(0) && to != address(0) && value != 0) {
            uint256 fee = value / 100;
            super._update(from, address(0xBEEF), fee);
            super._update(from, to, value - fee);
        } else {
            super._update(from, to, value);
        }
    }
}

contract ArcV3LauncherTest is Test {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address internal constant CREATOR = address(0xC0FFEE);
    address internal constant ALICE = address(0xA11CE);
    address internal constant TREASURY = address(0xFEE);

    IUniswapV3Factory internal factory;
    IERC20 internal usdc;
    ArcV3Launcher internal launcher;
    LaunchRouter internal router;

    function setUp() public {
        vm.chainId(5042);
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));

        // Arc's USDC address is a system predeploy. Give that exact address ordinary 6-dp
        // ERC-20 behavior locally so every address and decimal invariant matches mainnet.
        MockERC20 quoteImplementation = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(quoteImplementation).code);
        usdc = IERC20(ARC_USDC);

        _configure(0, 0, 0);

        deal(ARC_USDC, CREATOR, 1_000e6, true);
        deal(ARC_USDC, ALICE, 1_000e6, true);
    }

    function _configure(uint16 tradeFee, uint16 tokenFee, uint256 creationFee) internal {
        launcher = new ArcV3Launcher(address(factory), ARC_USDC, TREASURY, tradeFee, tokenFee, creationFee, 5_000);
        router = new LaunchRouter(address(factory), ARC_USDC, launcher.FEE_TIER(), address(launcher));
        launcher.wireRouter(address(router));
    }

    function _params(ArcV3Launcher.LpMode mode) internal pure returns (ArcV3Launcher.LaunchParams memory) {
        return ArcV3Launcher.LaunchParams({
            name: "Arc V3 Prototype",
            symbol: "ARCX",
            metadataURI: "ipfs://arc-launch",
            taxBps: 0,
            launchTaxBps: 0,
            launchTaxDuration: 0,
            lpMode: mode,
            lockDuration: 0,
            startMarketCapUsdc: 3_000e6,
            endMarketCapUsdc: 69_000e6
        });
    }

    function _launch(uint256 openingBuy, ArcV3Launcher.LpMode mode)
        internal
        returns (address token, address pool, uint256 bought)
    {
        return _launchWithParams(_params(mode), openingBuy, 0);
    }

    function _launchWithParams(ArcV3Launcher.LaunchParams memory p, uint256 openingBuy, uint256 minimum)
        internal
        returns (address token, address pool, uint256 bought)
    {
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), openingBuy + launcher.creationFeeUsdc());
        (token, pool, bought) = launcher.launch(p, openingBuy, minimum, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function test_lockedPrincipalIsNotTaxedWithCreatorAndPlatformFees() public {
        _assertLockedPrincipalIsNotTaxed(false);
    }

    function test_lockedPrincipalIsNotTaxedByRemainingLaunchPremium() public {
        _assertLockedPrincipalIsNotTaxed(true);
    }

    function _assertLockedPrincipalIsNotTaxed(bool premium) internal {
        _configure(10, 100, 0);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        p.taxBps = 200;
        if (premium) {
            p.launchTaxBps = 3_000;
            p.launchTaxDuration = 1 hours;
        }
        (address token, address pool,) = _launchWithParams(p, premium ? 0 : 40e6, 0);
        TimelockLocker lock = launcher.locker();
        assertEq(lock.PRINCIPAL_ROUTING_VERSION(), 2, "corrected principal routing is discoverable");
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);
        vm.prank(CREATOR);
        lock.transferBeneficiary(token, ALICE);
        vm.warp(uint256(info.unlockTime) + 1);
        // The token's sales-volume axis can retain a premium even after the LP timelock.
        assertEq(LaunchToken(token).currentTaxBps(), premium ? 3_000 : 200);
        lock.collectFees(token); // settle genuine swap fees independently of principal
        uint256 creatorBefore = IERC20(token).balanceOf(CREATOR);
        uint256 protocolBefore = IERC20(token).balanceOf(TREASURY);
        uint256 beneficiaryBefore = IERC20(token).balanceOf(ALICE);
        uint256 quoteBefore = usdc.balanceOf(ALICE);

        vm.prank(ALICE);
        (uint256 amount0, uint256 amount1) = lock.unlock(token);
        bool tokenIs0 = IUniswapV3Pool(pool).token0() == token;
        uint256 principalToken = tokenIs0 ? amount0 : amount1;
        uint256 principalQuote = tokenIs0 ? amount1 : amount0;
        assertGt(principalToken, 0);
        assertEq(
            IERC20(token).balanceOf(ALICE) - beneficiaryBefore, principalToken, "full principal reaches beneficiary"
        );
        assertEq(usdc.balanceOf(ALICE) - quoteBefore, principalQuote, "six-decimal quote principal is exact");
        assertEq(IERC20(token).balanceOf(CREATOR), creatorBefore, "principal is not creator trading revenue");
        assertEq(IERC20(token).balanceOf(TREASURY), protocolBefore, "principal is not platform trading revenue");
        assertEq(IERC20(token).balanceOf(address(lock)), 0);
        assertEq(usdc.balanceOf(address(lock)), 0);
        assertFalse(LaunchToken(token).taxExempt(CREATOR), "creator still pays ordinary trading taxes");
        assertFalse(LaunchToken(token).taxExempt(ALICE), "beneficiary gains no standing trading exemption");
    }

    function test_v3Prototype_burnsRangeAndExecutesFortyUsdcOpeningBuy() public {
        (address token, address pool, uint256 bought) = _launch(40e6, ArcV3Launcher.LpMode.BURN);
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);

        assertEq(info.creator, CREATOR);
        assertEq(info.pool, pool);
        assertEq(info.startMarketCapUsdc, 3_000e6);
        assertEq(info.endMarketCapUsdc, 69_000e6);
        assertEq(info.initialBuyUsdc, 40e6);
        assertEq(IUniswapV3Pool(pool).fee(), 10_000);
        assertEq(LaunchToken(token).pair(), pool);

        // Decimal-aware V3 range math keeps this prototype's 40-USDC opening buy within
        // its expected range. This does not assert parity with an external launch system.
        assertGt(bought, 10_000_000 ether);
        assertLt(bought, 15_000_000 ether);
        assertEq(IERC20(token).balanceOf(CREATOR), bought);
        assertEq(usdc.balanceOf(pool), 40e6);
        assertEq(usdc.balanceOf(address(launcher)), 0);
        assertEq(IERC20(token).balanceOf(address(launcher)), 0);

        bytes32 key = keccak256(abi.encodePacked(DEAD, info.tickLower, info.tickUpper));
        (uint128 liquidity,,,,) = IUniswapV3Pool(pool).positions(key);
        assertGt(liquidity, 0, "burn address owns the immutable v3 position");

        uint256 accounted =
            IERC20(token).balanceOf(pool) + IERC20(token).balanceOf(CREATOR) + IERC20(token).balanceOf(DEAD);
        assertEq(accounted, launcher.TOTAL_SUPPLY(), "no launch token is stranded");
    }

    function test_lockModeRegistersNonCustodialNinetyDayPosition() public {
        (address token, address pool,) = _launch(0, ArcV3Launcher.LpMode.LOCK);
        ArcV3Launcher.Launch memory info = launcher.getLaunch(token);
        TimelockLocker lock = launcher.locker();

        (
            address lockedPool,
            int24 lower,
            int24 upper,
            address beneficiary,
            uint64 unlockAt,
            bool exists,
            bool withdrawn
        ) = lock.positionOf(token);
        assertEq(lockedPool, pool);
        assertEq(lower, info.tickLower);
        assertEq(upper, info.tickUpper);
        assertEq(beneficiary, CREATOR);
        assertGe(unlockAt, block.timestamp + 90 days);
        assertTrue(exists);
        assertFalse(withdrawn);

        bytes32 key = keccak256(abi.encodePacked(address(lock), lower, upper));
        (uint128 liquidity,,,,) = IUniswapV3Pool(pool).positions(key);
        assertGt(liquidity, 0);
    }

    function test_previewCoversBothTokenOrdersAtBoundaryTicks() public view {
        (int24 low0, int24 high0, uint160 start0, bool is0) = launcher.previewRange(address(1), 3_000e6, 69_000e6);
        assertTrue(is0);
        assertEq(start0, TickMath.getSqrtRatioAtTick(low0));
        assertEq(low0 % 200, 0);
        assertEq(high0 % 200, 0);
        assertLt(low0, high0);

        (int24 low1, int24 high1, uint160 start1, bool is1) =
            launcher.previewRange(address(type(uint160).max), 3_000e6, 69_000e6);
        assertFalse(is1);
        assertEq(start1, TickMath.getSqrtRatioAtTick(high1));
        assertEq(low1 % 200, 0);
        assertEq(high1 % 200, 0);
        assertLt(low1, high1);
    }

    function test_precreatedPoolFailsClosedInsteadOfAdoptingHostilePrice() public {
        uint64 nonce = vm.getNonce(address(launcher));
        address predicted = vm.computeCreateAddress(address(launcher), nonce);
        factory.createPool(predicted, ARC_USDC, launcher.FEE_TIER());

        vm.prank(CREATOR);
        vm.expectRevert(ArcV3Launcher.PoolAlreadyExists.selector);
        launcher.launch(_params(ArcV3Launcher.LpMode.BURN), 0, 0, block.timestamp + 1 hours);
        assertEq(launcher.tokenCount(), 0);
    }

    function test_feeOnTransferQuoteIsRejectedBeforeAnythingCanLaunch() public {
        FeeQuote feeImplementation = new FeeQuote();
        vm.etch(ARC_USDC, address(feeImplementation).code);
        deal(ARC_USDC, CREATOR, 1_000e6, true);

        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 40e6);
        vm.expectRevert(ArcV3Launcher.QuoteTransferMismatch.selector);
        launcher.launch(_params(ArcV3Launcher.LpMode.BURN), 40e6, 0, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(launcher.tokenCount(), 0);
    }

    function test_slippageRevertsTheEntireLaunch() public {
        uint256 impossibleMinimum = launcher.TOTAL_SUPPLY();
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 40e6);
        vm.expectRevert(bytes("slippage"));
        launcher.launch(_params(ArcV3Launcher.LpMode.BURN), 40e6, impossibleMinimum, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(launcher.tokenCount(), 0);
    }

    function test_routerCanBuyAndSellAfterLaunch() public {
        (address token,,) = _launch(40e6, ArcV3Launcher.LpMode.BURN);

        vm.startPrank(ALICE);
        usdc.approve(address(router), 10e6);
        uint256 tokens = router.buy(token, 10e6, 1, ALICE, block.timestamp + 1 hours);
        assertGt(tokens, 0);
        uint256 afterBuy = usdc.balanceOf(ALICE);
        IERC20(token).approve(address(router), tokens / 2);
        uint256 quoteOut = router.sell(token, tokens / 2, 1, ALICE, block.timestamp + 1 hours);
        vm.stopPrank();

        assertGt(quoteOut, 0);
        assertGt(usdc.balanceOf(ALICE), afterBuy);
    }

    function test_creationCreatorAndPlatformFeesUseExactSixDecimalQuoteAccounting() public {
        _configure(100, 100, 5e6);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.BURN);
        p.taxBps = 200;
        (address token, address pool,) = _launchWithParams(p, 40e6, 1);
        assertEq(usdc.balanceOf(CREATOR), 955e6, "40 USDC buy plus 5 USDC creation fee");
        assertEq(usdc.balanceOf(TREASURY), 5_400_000, "creation fee plus 1% of 40 USDC");
        assertEq(usdc.balanceOf(pool), 39_600_000);
        assertEq(usdc.allowance(CREATOR, address(launcher)), 0);
        assertEq(usdc.allowance(address(launcher), address(router)), 0);

        uint256 poolTokensBefore = IERC20(token).balanceOf(pool);
        uint256 creatorTokensBefore = IERC20(token).balanceOf(CREATOR);
        uint256 platformTokensBefore = IERC20(token).balanceOf(TREASURY);
        vm.startPrank(ALICE);
        usdc.approve(address(router), 10e6);
        uint256 bought = router.buy(token, 10e6, 1, ALICE, block.timestamp + 1 hours);
        vm.stopPrank();
        uint256 grossTokens = poolTokensBefore - IERC20(token).balanceOf(pool);
        uint256 creatorTokens = grossTokens * 200 / 10_000;
        uint256 platformTokens = grossTokens * 100 / 10_000;
        assertEq(IERC20(token).balanceOf(CREATOR) - creatorTokensBefore, creatorTokens);
        assertEq(IERC20(token).balanceOf(TREASURY) - platformTokensBefore, platformTokens);
        assertEq(bought, grossTokens - creatorTokens - platformTokens, "buyer receives the exact net token amount");
        assertEq(usdc.balanceOf(ALICE), 990e6);
        assertEq(usdc.allowance(ALICE, address(router)), 0);

        uint256 poolQuoteBefore = usdc.balanceOf(pool);
        uint256 creatorQuoteBefore = usdc.balanceOf(CREATOR);
        uint256 platformQuoteBefore = usdc.balanceOf(TREASURY);
        vm.startPrank(ALICE);
        IERC20(token).approve(address(router), bought);
        vm.expectRevert(bytes("slippage"));
        router.sell(token, bought, 1_000e6, ALICE, block.timestamp + 1 hours);
        assertEq(IERC20(token).balanceOf(ALICE), bought, "reverted sale restores every input token");
        assertEq(IERC20(token).allowance(ALICE, address(router)), bought, "separate approval remains after a revert");
        assertEq(usdc.balanceOf(TREASURY), platformQuoteBefore, "failed sale transfers no platform fee");
        assertEq(usdc.balanceOf(CREATOR), creatorQuoteBefore, "failed sale transfers no creator fee");
        uint256 returned = router.sell(token, bought, 1, ALICE, block.timestamp + 1 hours);
        vm.stopPrank();
        uint256 grossQuote = poolQuoteBefore - usdc.balanceOf(pool);
        uint256 platformQuote = grossQuote * 100 / 10_000;
        uint256 creatorQuote = (grossQuote - platformQuote) * 200 / 10_000;
        assertEq(usdc.balanceOf(TREASURY) - platformQuoteBefore, platformQuote);
        assertEq(usdc.balanceOf(CREATOR) - creatorQuoteBefore, creatorQuote);
        assertEq(returned, grossQuote - platformQuote - creatorQuote);
        assertEq(usdc.balanceOf(ALICE), 990e6 + returned);
        assertEq(IERC20(token).balanceOf(ALICE), 0, "the buyer can sell their entire taxed token balance");
        assertEq(IERC20(token).allowance(ALICE, address(router)), 0);
        assertEq(IERC20(token).balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(address(launcher)), 0);
    }

    function test_failedOpeningBuyRollsBackFeePoolAndTemporaryApprovalThenCanRetry() public {
        _configure(100, 100, 5e6);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.LOCK);
        p.taxBps = 200;
        address predicted = vm.computeCreateAddress(address(launcher), vm.getNonce(address(launcher)));
        uint256 impossibleMinimum = launcher.TOTAL_SUPPLY();
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 45e6);
        vm.expectRevert(bytes("slippage"));
        launcher.launch(p, 40e6, impossibleMinimum, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(usdc.balanceOf(CREATOR), 1_000e6, "both opening buy and creation fee roll back");
        assertEq(usdc.balanceOf(TREASURY), 0);
        assertEq(usdc.balanceOf(address(launcher)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(usdc.allowance(CREATOR, address(launcher)), 45e6, "prior approval is its own transaction");
        assertEq(usdc.allowance(address(launcher), address(router)), 0, "temporary internal approval rolls back");
        assertEq(predicted.code.length, 0);
        assertEq(factory.getPool(predicted, ARC_USDC, 10_000), address(0));
        assertEq(launcher.tokenCount(), 0);
        (,,, bool exists,,) = launcher.locker().lockInfo(predicted);
        assertFalse(exists);

        vm.prank(CREATOR);
        (address token,, uint256 bought) = launcher.launch(p, 40e6, 1, block.timestamp + 1 hours);
        assertEq(token, predicted, "failed CREATE consumed no persistent nonce");
        assertGt(bought, 0);
        assertEq(launcher.tokenCount(), 1);
        assertEq(usdc.allowance(CREATOR, address(launcher)), 0);
        assertEq(usdc.allowance(address(launcher), address(router)), 0);
    }

    function test_openingBuyBeyondEntireRangeRefundsAllQuoteByReverting() public {
        _configure(10, 10, 5e6);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.BURN);
        p.startMarketCapUsdc = 100e6;
        p.endMarketCapUsdc = 101e6;
        vm.startPrank(CREATOR);
        usdc.approve(address(launcher), 1_000e6);
        vm.expectRevert(bytes("partial fill"));
        launcher.launch(p, 995e6, 0, block.timestamp + 1 hours);
        vm.stopPrank();
        assertEq(usdc.balanceOf(CREATOR), 1_000e6);
        assertEq(usdc.balanceOf(TREASURY), 0);
        assertEq(usdc.balanceOf(address(launcher)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
        assertEq(usdc.allowance(address(launcher), address(router)), 0);
        assertEq(launcher.tokenCount(), 0);
    }

    function test_priorQuoteDonationIsNotSpentByAnotherLaunch() public {
        vm.prank(ALICE);
        usdc.transfer(address(launcher), 7e6);
        _launch(40e6, ArcV3Launcher.LpMode.BURN);
        assertEq(usdc.balanceOf(address(launcher)), 7e6, "opening buy uses only caller-provided quote");
        assertEq(usdc.balanceOf(CREATOR), 960e6);
        assertEq(usdc.allowance(address(launcher), address(router)), 0);
    }

    function test_nativeValueIsRejectedWithoutRetainingEvenOneWei() public {
        uint256 nativeBefore = address(this).balance;
        vm.expectRevert(ArcV3Launcher.NativeValueUnsupported.selector);
        launcher.launch{value: 1}(_params(ArcV3Launcher.LpMode.BURN), 0, 0, block.timestamp + 1 hours);
        assertEq(address(this).balance, nativeBefore);
        assertEq(address(launcher).balance, 0);
        assertEq(launcher.tokenCount(), 0);
    }

    function test_routerSellPremiumPaysPlatformAndOnlyBaseTaxPaysCreator() public {
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(100, 10e6);
        assertEq(router.SELL_TAX_POLICY_VERSION(), 2);
        assertEq(LaunchToken(token).currentTaxBps(), 3_000);
        _assertPremiumSell(token, pool, ALICE, bought, 10_000);
    }

    function test_routerSellPremiumStillPaysPlatformWithZeroFlatFee() public {
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(0, 10e6);
        _assertPremiumSell(token, pool, ALICE, bought, 10_000);
    }

    function test_creatorSellingCannotRecoverThePlatformLaunchPremium() public {
        _configure(100, 10, 0);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.BURN);
        p.taxBps = 200;
        p.launchTaxBps = 3_000;
        p.launchTaxDuration = 1 hours;
        (address token, address pool, uint256 bought) = _launchWithParams(p, 40e6, 1);
        _assertPremiumSell(token, pool, CREATOR, bought, 10_000);
    }

    function test_routerSellAfterPremiumDecayKeepsExistingBaseTaxAccounting() public {
        // This buy clears the 2%-of-supply sales axis; elapsed time clears the other axis.
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(100, 100e6);
        vm.warp(block.timestamp + 2 hours);
        assertEq(LaunchToken(token).currentTaxBps(), 200);
        _assertPremiumSell(token, pool, ALICE, bought, 10_000);
    }

    function test_routerHonorsDeclaredPremiumShareInsteadOfHardcodingIt() public {
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(100, 10e6);
        // Emulate an earlier token generation declaring a 20% share of the premium.
        vm.mockCall(token, abi.encodeWithSignature("ANTI_SNIPE_PLATFORM_BPS()"), abi.encode(uint16(2_000)));
        _assertPremiumSell(token, pool, ALICE, bought, 2_000);
    }

    function test_legacyTokenWithoutBaseTaxGetterRetainsItsSellExit() public {
        _assertLegacyPolicyGetterFallback(bytes4(keccak256("baseTaxBps()")));
    }

    function test_legacyTokenWithoutPremiumShareGetterRetainsItsSellExit() public {
        _assertLegacyPolicyGetterFallback(bytes4(keccak256("ANTI_SNIPE_PLATFORM_BPS()")));
    }

    function test_legacyTokenWithoutPlatformRecipientGetterRetainsItsSellExit() public {
        _assertLegacyPolicyGetterFallback(bytes4(keccak256("platformRecipient()")));
    }

    function test_legacyTokenWithEmptyPolicyReturnRetainsItsSellExit() public {
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(100, 10e6);
        vm.mockCall(token, abi.encodeWithSignature("ANTI_SNIPE_PLATFORM_BPS()"), bytes(""));
        _assertPremiumSell(token, pool, ALICE, bought, 0);
    }

    function _assertLegacyPolicyGetterFallback(bytes4 missingSelector) internal {
        (address token, address pool, uint256 bought) = _premiumLaunchAndBuy(100, 10e6);
        // Absent Solidity selectors revert with empty data on older deployed contracts.
        vm.mockCallRevert(token, abi.encodeWithSelector(missingSelector), bytes(""));
        _assertPremiumSell(token, pool, ALICE, bought, 0);
    }

    function _premiumLaunchAndBuy(uint16 tradeFee, uint256 quoteIn)
        internal
        returns (address token, address pool, uint256 bought)
    {
        _configure(tradeFee, 10, 0);
        ArcV3Launcher.LaunchParams memory p = _params(ArcV3Launcher.LpMode.BURN);
        p.taxBps = 200;
        p.launchTaxBps = 3_000;
        p.launchTaxDuration = 1 hours;
        (token, pool,) = _launchWithParams(p, 0, 0);
        vm.startPrank(ALICE);
        usdc.approve(address(router), quoteIn);
        bought = router.buy(token, quoteIn, 1, ALICE, block.timestamp + 1 hours);
        vm.stopPrank();
    }

    function _assertPremiumSell(address token, address pool, address seller, uint256 bought, uint16 premiumShare)
        internal
    {
        uint256 currentTax = LaunchToken(token).currentTaxBps();
        uint256 flatFeeBps = router.platformFeeBps();
        uint256 quoteInPool = usdc.balanceOf(pool);
        uint256 creatorBefore = usdc.balanceOf(CREATOR);
        uint256 platformBefore = usdc.balanceOf(TREASURY);
        uint256 sellerBefore = usdc.balanceOf(seller);
        vm.startPrank(seller);
        IERC20(token).approve(address(router), bought);
        uint256 received = router.sell(token, bought, 1, seller, block.timestamp + 1 hours);
        vm.stopPrank();
        uint256 gross = quoteInPool - usdc.balanceOf(pool);
        uint256 flatFee = gross * flatFeeBps / 10_000;
        uint256 net = gross - flatFee;
        uint256 totalTax = net * currentTax / 10_000;
        uint256 premium = ((net * (currentTax - 200) / 10_000) * premiumShare) / 10_000;
        assertEq(received, net - totalTax, "seller deductions stay identical to the prior formula");
        assertEq(usdc.balanceOf(TREASURY) - platformBefore, flatFee + premium, "declared premium reaches platform");
        uint256 creatorTax = totalTax - premium;
        assertEq(usdc.balanceOf(CREATOR) - creatorBefore, creatorTax + (seller == CREATOR ? received : 0));
        assertEq(usdc.balanceOf(seller) - sellerBefore, received + (seller == CREATOR ? creatorTax : 0));
        assertEq(IERC20(token).balanceOf(seller), 0, "full token exit remains possible");
        assertEq(IERC20(token).allowance(seller, address(router)), 0);
        assertEq(IERC20(token).balanceOf(address(router)), 0);
        assertEq(usdc.balanceOf(address(router)), 0);
    }
}
