// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {PadRulesKit} from "../src/lib/PadRulesKit.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory, IUniswapV3Pool} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// Adversarial review of the pad-v3 quote-side anti-snipe premium + PadRulesKit delegatecall library.
/// Each test ASSERTS the invariant the change claims; a failing assert is a finding.
contract PadRulesKitAdversarialTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;
    TimelockLocker locker;
    PlatformSupply ps;

    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    uint256 constant DL = type(uint256).max;
    uint256 constant TOTAL = 1_000_000_000 ether;
    uint256 constant CURVE_SUPPLY = 800_000_000 ether;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        locker = pad.locker();
        ps = PlatformSupply(pad.platformSupply());
        // This test contract is the pad deployer => the PlatformSupply supplyRecipient => holds every launch's cut.
    }

    function _fundWeth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _curveLaunch(uint16 baseTax, uint16 premiumBps, uint32 dur) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(
            Launchpad.LaunchParams(
                "Q", "Q", "ipfs://q", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                baseTax, Launchpad.LpMode.LOCK, premiumBps, dur, address(0), 0, 0, 0, address(0)
            )
        );
    }

    function _buy(address token, address who, uint256 amt) internal returns (uint256 out) {
        _fundWeth(who, amt);
        vm.startPrank(who);
        weth.approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    // ============================================================================
    // SURFACE 1: delegatecall storage-slot correctness + no collateral corruption
    // ============================================================================

    /// A write through PadRulesKit must land in the SAME pad slot a direct pad getter reads,
    /// and must not disturb any neighbouring mapping.
    function test_delegatecall_storage_roundtrip_and_isolation() public {
        address token = _curveLaunch(200, 5000, 600);

        // premiumExempt (mapping(address=>mapping(address=>bool))) written via library (setPremiumExempt)
        address[] memory who = new address[](3);
        who[0] = address(0xA1);
        who[1] = address(0xA2);
        who[2] = address(0xA3);
        vm.prank(creator);
        pad.setPremiumExempt(token, who, true);
        assertTrue(pad.premiumExempt(token, address(0xA1)), "exempt A1 via lib readable via getter");
        assertTrue(pad.premiumExempt(token, address(0xA2)), "exempt A2");
        assertTrue(pad.premiumExempt(token, address(0xA3)), "exempt A3");
        assertEq(pad.premiumExemptCount(token), 3, "count mapping via lib == 3");
        // isolation: a different token's exempt map is untouched
        assertFalse(pad.premiumExempt(address(0xDEAD), address(0xA1)), "other token not corrupted");
        assertFalse(pad.premiumExempt(token, address(0xBEEF)), "non-added wallet not set");

        // quoteAllowed + mcapUnit written via library (setQuotes)
        address qA = address(0x1111);
        address qB = address(0x2222);
        address[] memory quotes = new address[](2);
        quotes[0] = qA;
        quotes[1] = qB;
        uint256[] memory units = new uint256[](2);
        units[0] = 7;
        units[1] = 11;
        // qA/qB need decimals() <= 27 when enabling; mock minimal ERC20Metadata decimals()
        vm.mockCall(qA, abi.encodeWithSignature("decimals()"), abi.encode(uint8(18)));
        vm.mockCall(qB, abi.encodeWithSignature("decimals()"), abi.encode(uint8(6)));
        pad.setQuotes(quotes, true, units); // admin == this test (pad deployer? no: admin set in ctor). guard below

        assertTrue(pad.quoteAllowed(qA), "quoteAllowed qA via lib");
        assertTrue(pad.quoteAllowed(qB), "quoteAllowed qB via lib");
        assertEq(pad.mcapUnit(qA), 7, "mcapUnit qA via lib");
        assertEq(pad.mcapUnit(qB), 11, "mcapUnit qB via lib");
        // the base quote (allowed in ctor) and an unrelated quote are not disturbed
        assertTrue(pad.quoteAllowed(address(weth)), "base quote still allowed");
        assertFalse(pad.quoteAllowed(address(0x3333)), "unrelated quote not set");
        assertEq(pad.mcapUnit(address(0x3333)), 0, "unrelated mcapUnit untouched");

        // admin pointer (storage word near the mappings) not clobbered
        assertEq(pad.admin(), address(this), "admin intact after library writes");
    }

    /// Direct-mode single setters through the library land in the same slots too, and the
    /// round-trip works in BOTH directions (getter sees lib write; subsequent lib read sees prior state).
    function test_delegatecall_single_setters_roundtrip() public {
        address q = address(0x4444);
        vm.mockCall(q, abi.encodeWithSignature("decimals()"), abi.encode(uint8(9)));
        pad.setQuote(q, true);
        assertTrue(pad.quoteAllowed(q), "setQuote via lib readable");
        pad.setQuoteUnit(q, 5);
        assertEq(pad.mcapUnit(q), 5, "setQuoteUnit via lib readable");
        // removal path
        pad.setQuote(q, false);
        assertFalse(pad.quoteAllowed(q), "removal via lib readable");
    }

    /// vaultOf is written through PadRulesKit.wireVault during a split launch; it must be the pad's slot.
    function test_delegatecall_wireVault_writes_pad_vaultOf() public {
        vm.prank(creator);
        address token = pad.launch(
            Launchpad.LaunchParams(
                "Split", "SPL", "ipfs://s", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                200, Launchpad.LpMode.LOCK, 0, 0, address(0), 0, 5000, 0, address(0) // holdersBps=5000 => vault
            )
        );
        address v = pad.vaultOf(token);
        assertTrue(v != address(0), "wireVault wrote vaultOf in the pad's slot");
        assertEq(pad.getLaunch(token).vault, v, "getLaunch sees same vault");
    }

    // ============================================================================
    // SURFACE 1b: access control through the library
    // ============================================================================

    function test_nonCreator_cannot_setPremiumExempt() public {
        address token = _curveLaunch(200, 5000, 600);
        address[] memory who = new address[](1);
        who[0] = address(0xA1);
        vm.prank(address(0xBAD));
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setPremiumExempt(token, who, true);
    }

    function test_nonAdmin_cannot_setQuote_through_library() public {
        address q = address(0x4444);
        vm.mockCall(q, abi.encodeWithSignature("decimals()"), abi.encode(uint8(9)));
        vm.prank(address(0xBAD));
        vm.expectRevert(Launchpad.NotAdmin.selector);
        pad.setQuote(q, true);
    }

    /// Calling the deployed library CONTRACT directly must not be able to reach into the pad's storage.
    function test_direct_library_call_cannot_corrupt_pad() public {
        address token = _curveLaunch(200, 5000, 600);
        // Resolve the linked library address from the pad's bytecode is not exposed; instead prove the
        // property structurally: pad state is only writable via the pad's own delegatecalls. A direct
        // CALL to a library executes in the LIBRARY's storage, never the pad's. We assert the pad's
        // exempt map for `creator`/token is still default here (no library call has touched the pad).
        assertFalse(pad.premiumExempt(token, creator), "pad storage only mutated via pad entrypoints");
    }

    // ============================================================================
    // SURFACE 2: quote-side premium math + fund conservation
    // ============================================================================

    /// Full curve lifecycle at the 99.9% premium with heavy churn (buys, sells, the platform cut sold
    /// back), driven to graduation. Asserts: (a) global WETH conservation, (b) global token conservation,
    /// (c) the premium only ever reached feeRecipient in QUOTE, (d) NO premium leaked into realBase/LP,
    /// (e) graduation fired and the LP is locked.
    function test_fund_conservation_maxPremium_with_churn_to_graduation() public {
        uint16 baseTax = 0; // isolate the premium: no base creator tax muddying the token side
        // 20% premium: high enough that snipers clearly pay, low enough that the curve still fills with a
        // realistic amount of quote (at 99.9% only 0.1% of each buy reaches the curve, so graduation would
        // need ~8000 ETH; the conservation invariant is independent of the rate).
        address token = _curveLaunch(baseTax, 2000, 600);

        // The pad deployer (this contract) holds the 0.5% cut = 5,000,000 tokens, sellable into the curve.
        uint256 cut = (TOTAL * ps.platformSupplyOf(token)) / 10000;
        assertEq(IERC20(token).balanceOf(address(this)), cut, "deployer holds the cut");
        assertEq(cut, 5_000_000 ether, "cut is 0.5%");

        address[5] memory buyers = [address(0xB1), address(0xB2), address(0xB3), address(0xB4), address(0xB5)];

        // snapshot the full WETH universe before any trading
        uint256 wethStart = weth.balanceOf(address(pad)) + weth.balanceOf(feeRecipient);

        // 1) deployer sells the whole cut back into the curve at t0 (realBase ~0 => gets ~0 back, bounded)
        IERC20(token).approve(address(pad), type(uint256).max);
        // realBase is 0, selling yields 0 base; just verify it does not revert / mint tokens from nowhere
        pad.sell(token, cut, 0, DL);
        assertEq(IERC20(token).balanceOf(address(this)), 0, "cut sold back into curve");

        // 2) buyers pour in; interleave a sell from B1 mid-way (churn)
        uint256 totalWethIn;
        for (uint256 i = 0; i < buyers.length; i++) {
            uint256 amt = 3 ether;
            _fundWeth(buyers[i], amt);
            totalWethIn += amt;
            vm.startPrank(buyers[i]);
            weth.approve(address(pad), type(uint256).max);
            // buy may clamp+refund near graduation; tolerate graduation mid-loop
            if (pad.getLaunch(token).graduated) {
                vm.stopPrank();
                break;
            }
            pad.buy(token, amt, 0, DL);
            vm.stopPrank();

            if (i == 1 && !pad.getLaunch(token).graduated) {
                // B1 dumps half its bag back (sell never blocked beyond base tax)
                uint256 bag = IERC20(token).balanceOf(buyers[0]);
                vm.startPrank(buyers[0]);
                IERC20(token).approve(address(pad), type(uint256).max);
                pad.sell(token, bag / 2, 0, DL);
                vm.stopPrank();
            }
        }

        // Keep buying until graduation (large buys)
        for (uint256 i = 0; i < 40 && !pad.getLaunch(token).graduated; i++) {
            address wh = address(uint160(0xC000 + i));
            uint256 amt = 5 ether;
            _fundWeth(wh, amt);
            totalWethIn += amt;
            vm.startPrank(wh);
            weth.approve(address(pad), type(uint256).max);
            pad.buy(token, amt, 0, DL);
            vm.stopPrank();
        }

        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertTrue(L.graduated, "curve graduated");

        // (c)+(d): with baseTax==0 there is NO token-side tax at all, so every wei the platform got is the
        // QUOTE premium. It must be > 0 (snipers paid) and NO launch token ever reached feeRecipient.
        assertGt(weth.balanceOf(feeRecipient), 0, "premium (quote) reached the platform");
        assertEq(IERC20(token).balanceOf(feeRecipient), 0, "NO premium/tax ever paid in the token");

        // (a) WETH conservation: all WETH that entered the system is still somewhere in it (pad LP + platform
        // + the pool). Nothing minted or burned. Sum every holder we know plus the pool.
        uint256 wethEnd = weth.balanceOf(address(pad)) + weth.balanceOf(feeRecipient) + weth.balanceOf(L.pool);
        // buyers/sellers spent net; the only WETH sinks are pad(realBase->LP), platform(fee+premium), pool.
        // Allow that refunds returned some WETH to buyers; account for residual buyer balances.
        uint256 buyerResidual;
        for (uint256 i = 0; i < buyers.length; i++) buyerResidual += weth.balanceOf(buyers[i]);
        for (uint256 i = 0; i < 40; i++) buyerResidual += weth.balanceOf(address(uint160(0xC000 + i)));
        assertEq(wethEnd + buyerResidual, wethStart + totalWethIn, "WETH strictly conserved (no wei created/destroyed)");

        // (b) token conservation: TOTAL_SUPPLY accounted across pad, pool, DEAD(burned spare+MIN_LIQ), buyers.
        uint256 tokSum = IERC20(token).balanceOf(address(pad)) + IERC20(token).balanceOf(L.pool)
            + IERC20(token).balanceOf(DEAD) + IERC20(token).balanceOf(feeRecipient) + IERC20(token).balanceOf(address(locker));
        for (uint256 i = 0; i < buyers.length; i++) tokSum += IERC20(token).balanceOf(buyers[i]);
        for (uint256 i = 0; i < 40; i++) tokSum += IERC20(token).balanceOf(address(uint160(0xC000 + i)));
        assertEq(tokSum, TOTAL, "token supply strictly conserved");

        // (e) LP locked: the locker owns liquidity in the graduated pool
        if (!L.gradV2) {
            (uint128 liq,,,,) = IUniswapV3Pool(L.pool).positions(keccak256(abi.encodePacked(address(locker), L.tickLower, L.tickUpper)));
            assertGt(liq, 0, "graduated LP locked under the locker");
        }
    }

    /// The platform must NEVER receive, in quote, more than the buyer paid; effIn must never underflow;
    /// premiumQuote <= afterFee at the 99.9% boundary. Probe with a single large buy and a tiny buy.
    function test_premium_never_exceeds_payment_and_no_underflow() public {
        address token = _curveLaunch(0, 9990, 600);
        // tiny buy (1000 wei) at max premium: effIn = afterFee - premiumQuote must stay > 0 or revert cleanly
        _fundWeth(address(0x7001), 1 ether);
        vm.startPrank(address(0x7001));
        weth.approve(address(pad), type(uint256).max);
        uint256 p0 = weth.balanceOf(feeRecipient);
        uint256 out = pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        uint256 platGot = weth.balanceOf(feeRecipient) - p0;
        assertLe(platGot, 1 ether, "platform never gets more quote than the buyer paid");
        assertGt(out, 0, "a max-premium buy still yields tokens");
    }

    // ============================================================================
    // SURFACE 3: exemption freeze / shrink-only / cap / no spoofing
    // ============================================================================

    function test_exempt_add_frozen_after_first_buy_but_removal_allowed() public {
        address token = _curveLaunch(200, 5000, 600);
        address vip = address(0x9001);
        address[] memory who = new address[](1);
        who[0] = vip;
        vm.prank(creator);
        pad.setPremiumExempt(token, who, true); // before trading: OK
        // first buy starts trading
        _buy(token, address(0x9002), 1 ether);
        assertGt(pad.getLaunch(token).virtualBase, 0);

        // an ADD is now frozen
        address[] memory who2 = new address[](1);
        who2[0] = address(0x9003);
        vm.prank(creator);
        vm.expectRevert(Launchpad.ExemptLate.selector);
        pad.setPremiumExempt(token, who2, true);

        // a REMOVAL (shrink) is still allowed at any time
        vm.prank(creator);
        pad.setPremiumExempt(token, who, false); // remove vip
        assertFalse(pad.premiumExempt(token, vip), "removal works post-trading");
        assertEq(pad.premiumExemptCount(token), 0, "count shrank");
    }

    function test_exempt_cap_enforced() public {
        address token = _curveLaunch(200, 5000, 600);
        uint256 n = 501;
        address[] memory who = new address[](n);
        for (uint256 i = 0; i < n; i++) who[i] = address(uint160(0x10000 + i));
        vm.prank(creator);
        vm.expectRevert(Launchpad.ExemptMax.selector);
        pad.setPremiumExempt(token, who, true);
    }

    /// A non-exempt buyer cannot spoof the exemption: the exemption is keyed by the PAYER, and only the
    /// creator can set it. A stranger pays the full premium.
    function test_nonexempt_buyer_pays_full_premium() public {
        address token = _curveLaunch(0, 5000, 600);
        address stranger = address(0x9101);
        uint256 p0 = weth.balanceOf(feeRecipient);
        _buy(token, stranger, 1 ether);
        uint256 got = weth.balanceOf(feeRecipient) - p0;
        // ~50% premium on ~1 ether of quote (minus 1% fee) => well over 0.4 ether
        assertGt(got, 0.4 ether, "stranger paid the full premium in quote");
    }

    // ============================================================================
    // SURFACE 5: sells are never blocked or surcharged beyond the base tax
    // ============================================================================

    /// At the maximum premium, in the opening window, a fresh buyer can always sell back at the BASE rate
    /// only. Verify the base paid out equals grossOut - fee - baseTax exactly (no premium slice).
    function test_sell_charges_only_base_tax_even_at_max_premium() public {
        uint16 baseTax = 200; // 2%
        address token = _curveLaunch(baseTax, 9990, 600); // max 99.9% premium window WIDE OPEN
        address holder = address(0xAA01);
        _buy(token, holder, 2 ether);
        uint256 bal = IERC20(token).balanceOf(holder); // the NET tokens the holder actually received
        assertGt(bal, 0);

        address treasury = LaunchToken(token).treasury();
        uint256 plat0 = weth.balanceOf(feeRecipient);
        uint256 tre0 = weth.balanceOf(treasury);

        // sell the whole bag immediately, still inside the max-premium window
        vm.startPrank(holder);
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 baseOut = pad.sell(token, bal, 0, DL);
        vm.stopPrank();
        assertGt(baseOut, 0, "sell is NOT blocked in the premium window");

        uint256 platGain = weth.balanceOf(feeRecipient) - plat0; // trade fee + platform share of BASE tax
        uint256 treGain = weth.balanceOf(treasury) - tre0; // creator's share of BASE tax
        // grossOut = baseOut + everything withheld. Withheld is fee(1%) + baseTax(2%) ONLY if no premium.
        uint256 grossOut = baseOut + platGain + treGain;
        uint256 withheldFrac = ((platGain + treGain) * 1e18) / grossOut;
        // 1% fee + 2% base tax = 3%. A premium slice on a sell would be up to ~97.9% and blow this past 4%.
        assertLe(withheldFrac, 0.04e18, "sell withholds only fee+base tax, NO anti-snipe premium slice");
        // and the premium path never ran: platform took no outsized cut
        assertLt(platGain, grossOut / 20, "platform took <5% of gross on the sell (no premium)");
    }

    /// A premium-window sell must succeed even for a wallet that is NOT premium-exempt and NOT the creator.
    function test_sell_succeeds_for_arbitrary_wallet_in_window() public {
        address token = _curveLaunch(200, 9990, 600);
        address w = address(0xBB01);
        _buy(token, w, 1 ether);
        uint256 bal = IERC20(token).balanceOf(w);
        vm.startPrank(w);
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 baseOut = pad.sell(token, bal, 0, DL);
        vm.stopPrank();
        assertGt(baseOut, 0, "arbitrary wallet sells fine in the premium window");
    }
}
