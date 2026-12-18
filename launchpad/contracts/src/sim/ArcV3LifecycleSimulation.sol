// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ArcV3Launcher} from "../arc/ArcV3Launcher.sol";
import {LaunchRouter} from "../LaunchRouter.sol";
import {LaunchToken} from "../LaunchToken.sol";
import {TimelockLocker} from "../TimelockLocker.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../interfaces/IUniswapV3.sol";

/// @dev Separate seller distinguishes creator tax from trader net output. Created only
/// inside the discarded constructor eth_call, never installed by an override.
contract ArcV3SimulationSeller {
    function sell(LaunchRouter router, address token, uint256 amount, uint256 minOut) external returns (uint256) {
        require(IERC20(token).approve(address(router), amount), "approval");
        return router.sell(token, amount, minOut, address(this), block.timestamp + 1 hours);
    }
}

/// @notice Constructor-only eth_call rehearsal. NEVER deploy: the constructor returns an
/// ABI report, not usable runtime. Real USDC and V3 factory remain untouched. No clock warp.
contract ArcV3LifecycleSimulation {
    address private constant USDC = 0x3600000000000000000000000000000000000000;
    address private constant FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address private constant TREASURY = address(0xFEE5042);
    address private constant DEAD = 0x000000000000000000000000000000000000dEaD;
    error SimulationCheck(uint256 check);

    struct Report {
        uint256 chainId;
        uint256 blockNumber;
        uint256 blockTimestamp;
        address launcher;
        address router;
        address token;
        address pool;
        uint256 initialUsdc;
        uint256 openingBuyUsdc;
        uint256 tokensBought;
        uint256 saleReturnedUsdc;
        uint256 finalUsdc;
        uint256 finalNative;
        uint256 poolUsdc;
        uint128 burnedLiquidity;
        address locker;
        uint256 principalRoutingVersion;
        uint256 sellTaxPolicyVersion;
        bool taxed;
        bool locked;
        bool tokenIs0;
        address seller;
        uint256 grossOpeningTokens;
        uint256 creatorOpeningTokenTax;
        uint256 platformOpeningTokenTax;
        uint256 grossSaleUsdc;
        uint256 creatorSaleTaxUsdc;
        uint256 platformSalePremiumUsdc;
        uint256 platformTradeFeesUsdc;
        uint256 sellerFinalUsdc;
        uint256 creatorLpFeeUsdc;
        uint256 platformLpFeeUsdc;
        uint256 creatorLpFeeTokens;
        uint256 platformLpFeeTokens;
        uint128 positionLiquidityBeforeCollection;
        uint128 positionLiquidityAfterCollection;
        uint64 unlockTime;
        bool earlyUnlockRejected;
        bool impossibleMinOutRejected;
    }

    /// @param options Bit 0: creator/platform fees and live premium. Bit 1: LOCK.
    constructor(uint8 options) payable {
        _check(options <= 3 && block.chainid == 5042, 1);
        _check(msg.value == 100 ether, 2);
        Report memory r;
        r.chainId = block.chainid;
        r.blockNumber = block.number;
        r.blockTimestamp = block.timestamp;
        r.taxed = options & 1 != 0;
        r.locked = options & 2 != 0;
        IERC20 usdc = IERC20(USDC);
        r.initialUsdc = usdc.balanceOf(address(this));
        r.openingBuyUsdc = 40e6;
        _check(r.initialUsdc == 100e6, 3);
        uint256 platformQuoteBefore = usdc.balanceOf(TREASURY);
        uint256 platformNativeBefore = TREASURY.balance;
        // First CREATE: the runner predicts this launcher and its nonce-2 token.
        ArcV3Launcher launcher =
            new ArcV3Launcher(FACTORY, USDC, TREASURY, r.taxed ? 100 : 0, r.taxed ? 100 : 0, 0, 5_000);
        LaunchRouter router = new LaunchRouter(FACTORY, USDC, 10_000, address(launcher));
        launcher.wireRouter(address(router));
        TimelockLocker locker = launcher.locker();
        r.launcher = address(launcher);
        r.router = address(router);
        r.locker = address(locker);
        r.principalRoutingVersion = locker.PRINCIPAL_ROUTING_VERSION();
        r.sellTaxPolicyVersion = router.SELL_TAX_POLICY_VERSION();
        _check(r.principalRoutingVersion == 2 && r.sellTaxPolicyVersion == 2, 4);
        _check(usdc.approve(address(launcher), r.openingBuyUsdc), 5);
        (r.token, r.pool, r.tokensBought) = launcher.launch(
            ArcV3Launcher.LaunchParams({
                name: "Read-only Arc Lifecycle Rehearsal",
                symbol: "SIMARC",
                metadataURI: "",
                taxBps: r.taxed ? 200 : 0,
                launchTaxBps: r.taxed ? 3_000 : 0,
                launchTaxDuration: r.taxed ? 1 days : 0,
                lpMode: r.locked ? ArcV3Launcher.LpMode.LOCK : ArcV3Launcher.LpMode.BURN,
                lockDuration: r.locked ? 1 days : 0,
                startMarketCapUsdc: 3_000e6,
                endMarketCapUsdc: 69_000e6
            }),
            r.openingBuyUsdc,
            1,
            block.timestamp + 1 hours
        );
        IUniswapV3Pool pool = IUniswapV3Pool(r.pool);
        LaunchToken token = LaunchToken(r.token);
        r.tokenIs0 = pool.token0() == r.token;
        _check(IUniswapV3Factory(FACTORY).getPool(r.token, USDC, 10_000) == r.pool, 6);
        _check(r.tokenIs0 == (r.token < USDC), 7);
        _check(r.tokensBought > 5_000_000 ether && r.tokensBought < 15_000_000 ether, 8);
        _check(usdc.balanceOf(address(this)) == 60e6 && token.balanceOf(address(this)) == r.tokensBought, 9);
        uint256 buyTradeFee = r.taxed ? r.openingBuyUsdc / 100 : 0;
        _check(usdc.balanceOf(r.pool) == r.openingBuyUsdc - buyTradeFee, 10);
        _check(usdc.allowance(address(this), r.launcher) == 0 && usdc.allowance(r.launcher, r.router) == 0, 11);
        r.platformOpeningTokenTax = token.balanceOf(TREASURY);
        // Creator is buyer AND creator-tax recipient: balance includes its own tax receipt.
        // This is explicitly not an unrelated buyer's net-output quote.
        r.grossOpeningTokens = r.tokensBought + r.platformOpeningTokenTax;
        if (r.taxed) {
            _check(token.currentTaxBps() == 3_000 && token.ANTI_SNIPE_PLATFORM_BPS() == 10_000, 12);
            _check(!token.taxExempt(address(this)), 13);
            uint256 premium = r.grossOpeningTokens * 2_800 / 10_000;
            r.creatorOpeningTokenTax = r.grossOpeningTokens * 3_000 / 10_000 - premium;
            _check(r.platformOpeningTokenTax == r.grossOpeningTokens / 100 + premium, 14);
        } else {
            _check(r.platformOpeningTokenTax == 0 && token.currentTaxBps() == 0, 15);
        }
        _check(
            token.totalSupply()
                == token.balanceOf(r.pool) + token.balanceOf(DEAD) + r.tokensBought + r.platformOpeningTokenTax,
            16
        );
        uint256 quoteBeforeSell = usdc.balanceOf(r.pool);
        if (r.taxed) {
            ArcV3SimulationSeller seller = new ArcV3SimulationSeller();
            r.seller = address(seller);
            _check(token.transfer(r.seller, r.tokensBought), 17);
            // Caught revert must roll back both the pool trade AND the exact approval.
            (bool ok, bytes memory reason) = r.seller
                .call(abi.encodeCall(ArcV3SimulationSeller.sell, (router, r.token, r.tokensBought, type(uint256).max)));
            _check(!ok && keccak256(reason) == keccak256(abi.encodeWithSignature("Error(string)", "slippage")), 18);
            _check(
                token.balanceOf(r.seller) == r.tokensBought && token.allowance(r.seller, r.router) == 0
                    && usdc.balanceOf(r.pool) == quoteBeforeSell,
                19
            );
            r.impossibleMinOutRejected = true;
            r.saleReturnedUsdc = seller.sell(router, r.token, r.tokensBought, 1);
        } else {
            r.seller = address(this);
            _check(token.approve(r.router, r.tokensBought), 20);
            r.saleReturnedUsdc = router.sell(r.token, r.tokensBought, 1, address(this), block.timestamp + 1 hours);
        }
        r.grossSaleUsdc = quoteBeforeSell - usdc.balanceOf(r.pool);
        r.platformTradeFeesUsdc = buyTradeFee;
        if (r.taxed) {
            uint256 sellTradeFee = r.grossSaleUsdc / 100;
            uint256 afterTradeFee = r.grossSaleUsdc - sellTradeFee;
            uint256 fullTax = afterTradeFee * 3_000 / 10_000;
            r.platformSalePremiumUsdc = afterTradeFee * 2_800 / 10_000;
            r.creatorSaleTaxUsdc = fullTax - r.platformSalePremiumUsdc;
            r.platformTradeFeesUsdc += sellTradeFee;
            _check(r.saleReturnedUsdc == afterTradeFee - fullTax, 21);
            _check(usdc.balanceOf(r.seller) == r.saleReturnedUsdc, 22);
            _check(usdc.balanceOf(address(this)) == 60e6 + r.creatorSaleTaxUsdc, 23);
        } else {
            _check(r.saleReturnedUsdc > 39e6 && r.saleReturnedUsdc < 40e6, 24);
            _check(usdc.balanceOf(address(this)) == 60e6 + r.saleReturnedUsdc, 25);
        }
        _check(
            usdc.balanceOf(TREASURY) - platformQuoteBefore == r.platformTradeFeesUsdc + r.platformSalePremiumUsdc, 26
        );
        _check(token.balanceOf(r.seller) == 0 && token.allowance(r.seller, r.router) == 0, 27);
        ArcV3Launcher.Launch memory launch = launcher.getLaunch(r.token);
        bytes32 positionKey =
            keccak256(abi.encodePacked(r.locked ? r.locker : DEAD, launch.tickLower, launch.tickUpper));
        (r.positionLiquidityBeforeCollection,,,,) = pool.positions(positionKey);
        _check(r.positionLiquidityBeforeCollection > 0, 28);
        if (r.locked) {
            (address lp, address beneficiary, uint64 until, bool exists, bool withdrawn, bool unlockable) =
                locker.lockInfo(r.token);
            r.unlockTime = until;
            _check(lp == r.pool && beneficiary == address(this) && exists && !withdrawn && !unlockable, 29);
            _check(until == block.timestamp + 90 days && launch.unlockTime == until, 30);
            (bool ok, bytes memory reason) = r.locker.call(abi.encodeWithSignature("unlock(address)", r.token));
            _check(
                !ok && keccak256(reason) == keccak256(abi.encodeWithSignature("Error(string)", "locker: still locked")),
                31
            );
            r.earlyUnlockRejected = true;
            uint256 creatorQuote = usdc.balanceOf(address(this));
            uint256 platformQuote = usdc.balanceOf(TREASURY);
            uint256 creatorTokens = token.balanceOf(address(this));
            uint256 platformTokens = token.balanceOf(TREASURY);
            (uint256 f0, uint256 f1) = locker.collectFees(r.token);
            uint256 feeTokens = r.tokenIs0 ? f0 : f1;
            uint256 feeUsdc = r.tokenIs0 ? f1 : f0;
            _check(feeTokens > 0 && feeUsdc > 0, 32);
            r.creatorLpFeeTokens = feeTokens / 2;
            r.platformLpFeeTokens = feeTokens - r.creatorLpFeeTokens;
            r.creatorLpFeeUsdc = feeUsdc / 2;
            r.platformLpFeeUsdc = feeUsdc - r.creatorLpFeeUsdc;
            _check(
                token.balanceOf(address(this)) - creatorTokens == r.creatorLpFeeTokens
                    && token.balanceOf(TREASURY) - platformTokens == r.platformLpFeeTokens,
                33
            );
            _check(
                usdc.balanceOf(address(this)) - creatorQuote == r.creatorLpFeeUsdc
                    && usdc.balanceOf(TREASURY) - platformQuote == r.platformLpFeeUsdc,
                34
            );
            (uint256 again0, uint256 again1) = locker.collectFees(r.token);
            _check(again0 == 0 && again1 == 0, 35);
            (,,, bool stillExists, bool nowWithdrawn, bool nowUnlockable) = locker.lockInfo(r.token);
            _check(stillExists && !nowWithdrawn && !nowUnlockable, 36);
        } else {
            r.burnedLiquidity = r.positionLiquidityBeforeCollection;
            (,,, bool exists,,) = locker.lockInfo(r.token);
            _check(!exists && launch.unlockTime == 0, 37);
        }
        (uint128 afterLiquidity,,, uint128 owed0, uint128 owed1) = pool.positions(positionKey);
        r.positionLiquidityAfterCollection = afterLiquidity;
        _check(afterLiquidity == r.positionLiquidityBeforeCollection, 38);
        if (r.locked) _check(owed0 == 0 && owed1 == 0, 39);
        _check(usdc.balanceOf(r.router) == 0 && usdc.balanceOf(r.launcher) == 0 && usdc.balanceOf(r.locker) == 0, 40);
        _check(token.balanceOf(r.router) == 0 && token.balanceOf(r.launcher) == 0 && token.balanceOf(r.locker) == 0, 41);
        r.finalUsdc = usdc.balanceOf(address(this));
        r.finalNative = address(this).balance;
        r.sellerFinalUsdc = usdc.balanceOf(r.seller);
        r.poolUsdc = usdc.balanceOf(r.pool);
        _check(r.finalNative == r.finalUsdc * 1e12 && r.seller.balance == r.sellerFinalUsdc * 1e12, 42);
        uint256 platformQuoteDelta = usdc.balanceOf(TREASURY) - platformQuoteBefore;
        _check(TREASURY.balance - platformNativeBefore == platformQuoteDelta * 1e12, 43);
        _check(r.finalUsdc + (r.taxed ? r.sellerFinalUsdc : 0) + r.poolUsdc + platformQuoteDelta == r.initialUsdc, 44);
        _check(
            token.totalSupply()
                == token.balanceOf(r.pool) + token.balanceOf(DEAD) + token.balanceOf(address(this))
                    + token.balanceOf(TREASURY),
            45
        );
        bytes memory report = abi.encode(r);
        assembly ("memory-safe") {
            return(add(report, 0x20), mload(report))
        }
    }

    function _check(bool ok, uint256 check) private pure {
        if (!ok) revert SimulationCheck(check);
    }
}
