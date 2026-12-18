// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

interface IUniswapV3Factory {
    function getPool(address, address, uint24) external view returns (address);
    function feeAmountTickSpacing(uint24) external view returns (int24);
}

interface IUniswapV3Pool {
    function fee() external view returns (uint24);
}

/**
 * THE GENERIC PAD ON REAL ARC, against real Circle-Arc state.
 *
 * Arc is the first chain where our base asset is NOT an 18-decimal wrapped native. USDC is the
 * gas token AND the pairing asset, at 6 decimals, and the native 18-dp balance and the 0x3600
 * ERC-20 view are ONE balance exactly 1e12 apart. Every other fork test in this suite funds by
 * wrapping native into a WETH-alike; here there is nothing to wrap, and that difference is the
 * whole reason this file exists rather than a parameter on an existing one.
 *
 * What it proves that a local test cannot: the pad's constructor tier detection against Arc's
 * OWN Uniswap v3 factory, a pool actually opening at that tier, and a taxed buy and sell
 * clearing through real pool code with 6-decimal amounts on both legs.
 *
 * Chain-guarded on 5042, so a normal `forge test` skips it:
 *
 *   ~/.foundry/bin/anvil --fork-url <arc rpc> --port 8556 --silent &
 *   ~/.foundry/bin/forge test --match-contract ArcMainnetFork --rpc-url http://127.0.0.1:8556 -vv
 */
contract ArcMainnetForkTest is Test {
    uint256 constant DL = type(uint256).max;
    // Read on chain 2026-09-16: 24,535 bytes, owner 0xbCA30b54…, feeAmountTickSpacing(3000) = 60.
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    // symbol() "USDC", decimals() 6. Gas token and default quote.
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    // Circle's BLOCKLIST, consulted by Arc USDC on EVERY transfer. On chain its "code" is the
    // single byte 0xef - a native precompile marker, not EVM bytecode - so anvil cannot run it.
    address constant ARC_BLOCKLIST = 0x1800000000000000000000000000000000000001;

    Launchpad pad;
    LaunchRouter router;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    bool onArc;

    function setUp() public {
        onArc = block.chainid == 5042;
        if (!onArc) return;
        pad = new Launchpad(ARC_V3_FACTORY, ARC_USDC, feeRecipient, 10, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new LaunchRouter(ARC_V3_FACTORY, ARC_USDC, pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
    }

    /**
     * ARC USDC CANNOT RUN UNDER ANVIL, and the failure is deeply misleading: the trace dies in
     * LaunchRouter.buy with OpcodeNotFound a hundred frames down, inside USDC's own
     * implementation, looking exactly like our bug. It is not. Arc USDC is the GAS TOKEN, so
     * its implementation delegates to two native precompiles, and both are a single 0xef byte
     * on chain rather than EVM bytecode:
     *     0x1800…0001  isBlocklisted(address)          - Circle's blocklist, checked per transfer
     *     0x1800…0000  transfer(from,to,amount18)      - the actual native balance move
     * Mocking the second one to "succeed" would be worse than useless: no balance would move,
     * the pool would receive nothing, and the test would go green while proving the opposite
     * of what it claims.
     *
     * So this substitutes a STANDARD 6-dp ERC-20 at the same address. What the fork is for is
     * our pad against ARC'S REAL UNISWAP v3 FACTORY AND POOL CODE with a six-decimal base, and
     * that is fully preserved - only the token's internal plumbing is replaced. The real USDC's
     * behaviour is covered instead by the mainnet reads in the other two tests here.
     */
    function _installSixDecimalUsdc() internal {
        MockERC20 impl = new MockERC20("USD Coin", "USDC", 6, 0);
        vm.etch(ARC_USDC, address(impl).code); // `_dec` is immutable, so 6 survives the etch
        assertEq(IERC20Metadata(ARC_USDC).decimals(), 6, "substitute is still 6-dp");
    }

    /// Against the REAL Arc USDC (no substitution): balanceOf is a pure read and needs no
    /// precompile, so this is the genuine article answering.
    function test_arc_usdc_is_the_gas_token_and_the_erc20_view_is_the_same_balance() public {
        if (!onArc) return;
        assertEq(IERC20Metadata(ARC_USDC).decimals(), 6, "Arc USDC is 6-dp");
        vm.deal(alice, 1e18); // 1 USDC expressed in 18-dp native
        assertEq(IERC20(ARC_USDC).balanceOf(alice), 1e6, "the ERC-20 view is the native balance / 1e12");
    }

    function test_pad_deploys_V3LP_ONLY_against_a_six_decimal_base() public {
        if (!onArc) return;
        assertEq(pad.FEE_TIER(), 3000, "Arc's v3 is Uniswap-shaped: the 0.3% tier");
        assertEq(IUniswapV3Factory(ARC_V3_FACTORY).feeAmountTickSpacing(3000), int24(60), "tier enabled on Arc's own factory");
        // The property the whole Arc integration rests on: a 6-dp base pad exists, and refuses
        // the curve rather than shipping unreachable graduation math.
        assertFalse(pad.BASE_IS_18(), "pad knows its base is not 18-dp");
        vm.prank(creator);
        vm.expectRevert(Launchpad.Base18.selector);
        pad.launch(
            Launchpad.LaunchParams(
                "ArcCurve", "ACRV", "u", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                0, Launchpad.LpMode.BURN, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
    }


    /**
     * THE FIRST BUY ON A FRESH POOL MUST BE EXITABLE. A V3LP launch seeds TOKEN-ONLY
     * liquidity, so the very first buyer is the one who puts the quote side into the pool.
     * If that buyer could not sell back out, every launch would be a one-way door and the
     * first person through it would be trapped by construction - so this is a property, not
     * an observation, and it is asserted against real Arc pool code.
     *
     * It also PRICES the round trip, because "recoverable" is not the same as "whole": the
     * buyer pays the creator tax and the platform cut on the way in, the pool fee on both
     * legs, and the sell-side levy on the way out. The assertion is a floor, and the log is
     * the honest number a first buyer should expect.
     */

    /**
     * A DUST FIRST BUY MUST NOT TRAP THE BUYER. Six-decimal USDC makes small amounts genuinely
     * small in integer terms - 1 USDC is 1e6, and a 2% levy on a tiny leg is where
     * round-to-zero lives. Either the buy must revert cleanly, or whatever it produced must be
     * sellable; what it must never do is take the quote, hand back tokens, and then have the
     * exit round to nothing.
     */
    function test_dustFirstBuyEitherRevertsOrStaysExitable() public {
        if (!onArc) return;
        _installSixDecimalUsdc();
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "ArcDust", "AD1", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
        uint256 dust = 1e6; // one whole USDC, the smallest a human would plausibly send
        MockERC20(ARC_USDC).mint(alice, dust);
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);
        try router.buy(token, dust, 0, alice, DL) returns (uint256 bought) {
            assertGt(bought, 0, "a buy that SUCCEEDS must deliver something, never zero tokens");
            IERC20(token).approve(address(router), type(uint256).max);
            uint256 back = router.sell(token, bought, 0, alice, DL);
            console2.log("REAL Arc v3 - dust buy (6dp):", dust);
            console2.log("REAL Arc v3 - dust returned (6dp):", back);
            assertGt(back, 0, "a dust position must still be exitable, not stranded");
        } catch {
            console2.log("REAL Arc v3 - dust buy reverted cleanly (acceptable: nothing was taken)");
            assertEq(IERC20(ARC_USDC).balanceOf(alice), dust, "a reverted buy leaves the quote with the buyer");
        }
        vm.stopPrank();
    }

    function test_firstBuyOnAFreshPoolIsFullyExitable() public {
        if (!onArc) return;
        _installSixDecimalUsdc();
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "ArcFirst", "AF1", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        uint256 spend = 1_000e6;
        MockERC20(ARC_USDC).mint(alice, spend);
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);
        uint256 bought = router.buy(token, spend, 0, alice, DL);
        vm.stopPrank();
        assertGt(bought, 0, "the very first buy on the fresh pool filled");
        assertEq(IERC20(token).balanceOf(alice), bought, "buyer holds exactly what the router reported");

        // Sell back EVERY token, immediately, in the same state. No waiting, no partial exit.
        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 back = router.sell(token, bought, 0, alice, DL);
        vm.stopPrank();

        assertEq(IERC20(token).balanceOf(alice), 0, "the whole position left the wallet");
        assertGt(back, 0, "THE FIRST BUYER CAN EXIT - the pool paid quote back out");
        assertEq(IERC20(ARC_USDC).balanceOf(alice), back, "and the quote actually landed");

        // Floor, not an equality: the exact figure moves with pool fee and price impact, and
        // pinning it would make this a change-detector instead of a safety property. 85%
        // still fails loudly if a levy is ever double-charged or an exit path silently taxes
        // twice, which is what this is guarding.
        uint256 bps = (back * 10000) / spend;
        console2.log("REAL Arc v3 - first-buy round trip, bps of principal returned:", bps);
        console2.log("REAL Arc v3 - spent (6dp):", spend);
        console2.log("REAL Arc v3 - returned (6dp):", back);
        assertGt(bps, 8500, "a first buyer must recover most of their principal on an immediate exit");
        assertLt(bps, 10000, "and cannot profit from a round trip with no price movement");
    }

    function test_v3lp_launch_buy_and_sell_on_REAL_arc_uniswap_v3() public {
        if (!onArc) return;
        _installSixDecimalUsdc();
        uint16 taxBps = 200; // 2%, the MEME cap

        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "ArcInstant", "ARC1", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME,
                taxBps, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );

        address pool = pad.getLaunch(token).pool;
        assertEq(pool, IUniswapV3Factory(ARC_V3_FACTORY).getPool(token, ARC_USDC, 3000), "launch pool is Arc's 0.3% pool");
        assertEq(IUniswapV3Pool(pool).fee(), 3000, "and it really is a 0.3% pool");

        // 1,000 USDC in - six-decimal units end to end, which is the thing a stray 1e18 breaks.
        uint256 spend = 1_000e6;
        MockERC20(ARC_USDC).mint(alice, 2_000e6);
        // Measure the creator's balance as a DELTA. A V3LP launch can leave the creator
        // holding supply of its own, and treating the absolute balance as "the tax" silently
        // inflates the rate - it read 2.002% instead of 2.000% here, which is small enough to
        // hide behind a loose tolerance and wrong enough to mean the test proves nothing.
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 platformBefore = IERC20(token).balanceOf(pad.feeRecipient());
        vm.startPrank(alice);
        IERC20(ARC_USDC).approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, spend, 0, alice, DL);
        vm.stopPrank();

        uint256 aliceBal = IERC20(token).balanceOf(alice);
        uint256 tax = IERC20(token).balanceOf(creator) - creatorBefore;
        // `_levy` takes TWO cuts out of the leg, not one: creatorCut = value*taxBps/10000 AND
        // platformCut = value*platformFeeBps/10000 (LaunchToken.sol:799-800). Reconstructing
        // the pool's gross as net+creatorTax alone understates it, which made the creator's
        // share read as 2.002% and is exactly the kind of "close enough" a loose tolerance
        // hides. `router.buy` returns the buyer's NET, so `got` and `aliceBal` are equal by
        // construction.
        uint256 platformCut = IERC20(token).balanceOf(pad.feeRecipient()) - platformBefore;
        uint256 gross = aliceBal + tax + platformCut;
        console2.log("REAL Arc v3 - pool gross out:", gross);
        console2.log("REAL Arc v3 - buyer net:     ", aliceBal);
        console2.log("REAL Arc v3 - creator tax:   ", tax);
        console2.log("REAL Arc v3 - platform cut:  ", platformCut);
        assertEq(got, aliceBal, "router reports the NET the buyer actually received");
        assertGt(aliceBal, 0, "buy filled on real Arc Uniswap v3");
        assertApproxEqRel(tax, (gross * taxBps) / 10000, 0.0005e18, "creator levy is exactly 2% of the pool's gross output");
        assertEq(aliceBal, gross - tax - platformCut, "every token out of the pool is accounted for");

        vm.startPrank(alice);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 baseBack = router.sell(token, IERC20(token).balanceOf(alice), 0, alice, DL);
        vm.stopPrank();
        console2.log("REAL Arc v3 - USDC back on sell (6dp):", baseBack);
        assertGt(baseBack, 0, "sell filled on real Arc Uniswap v3 and paid 6-dp USDC");
    }
}
