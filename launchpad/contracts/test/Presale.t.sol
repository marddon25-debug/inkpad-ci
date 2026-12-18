// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {PresaleVault} from "../src/PresaleVault.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract PresaleTest is Test {
    IUniswapV3Factory factory;
    WETH9 weth;
    Launchpad pad;
    LaunchRouter router;
    PresaleVault vault;

    address feeRecipient = address(0xFEE);
    address dev = address(0xDE5);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address carol = address(0xCA401);

    uint256 constant DL = type(uint256).max;

    function setUp() public {
        factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        // 1% curve trade fee, 0 creation fee (presale requires creationFee == 0)
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        vault = new PresaleVault(address(pad));
    }

    // ---- helpers ----
    function _params(string memory name, string memory sym, uint16 launchTax, uint32 launchDur)
        internal
        pure
        returns (Launchpad.LaunchParams memory p)
    {
        p.name = name;
        p.symbol = sym;
        p.metadataURI = "ipfs://x";
        p.mode = Launchpad.Mode.CURVE;
        p.category = Launchpad.Category.MEME;
        p.taxBps = 0;
        p.lpMode = Launchpad.LpMode.LOCK;
        p.launchTaxBps = launchTax;
        p.launchTaxDuration = launchDur;
    }

    function _fund(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        weth.deposit{value: amt}();
    }

    function _contribute(uint256 id, address who, uint256 amt) internal {
        _fund(who, amt);
        vm.startPrank(who);
        weth.approve(address(vault), amt);
        vault.contribute(id, amt);
        vm.stopPrank();
    }

    function _createDefault(uint16 reservedBps, uint256 perWalletCap, uint32 ramp, uint32 mbWin, uint16 mbBps)
        internal
        returns (uint256 id)
    {
        vm.prank(dev);
        id = vault.createPresale(_params("Presale", "PRE", 0, 0), reservedBps, perWalletCap, uint64(block.timestamp + 1 days), ramp, mbWin, mbBps, false);
    }

    function _createGated(uint16 reservedBps, uint256 perWalletCap) internal returns (uint256 id) {
        vm.prank(dev);
        id = vault.createPresale(_params("Gated", "GATE", 0, 0), reservedBps, perWalletCap, uint64(block.timestamp + 1 days), 0, 0, 0, true);
    }

    // =====================================================================

    /// Full flow: two contributors, pro-rata split at ONE average price, raise → liquidity.
    function test_happy_path_prorata_single_price() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0); // 10% reserved, no caps
        _contribute(id, alice, 0.1 ether);
        _contribute(id, bob, 0.05 ether);
        assertEq(vault.contributed(id, alice), 0.1 ether);
        assertEq(vault.contributed(id, bob), 0.05 ether);

        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id);

        PresaleVault.PresaleView memory v = vault.getPresale(id);
        assertTrue(v.finalized);
        assertEq(v.token, token);
        assertGt(v.reservedTokens, 0);
        // raise became the curve's real liquidity (backs the eventual graduation LP)
        Launchpad.LaunchView memory L = pad.getLaunch(token);
        assertApproxEqAbs(L.realBase, 0.15 ether, 0.15 ether / 100); // ~raise minus platform fee

        // both claim; allocations are pro-rata (2:1) and sum to reservedTokens (minus dust)
        uint256 aAlloc = vault.allocationOf(id, alice);
        uint256 bAlloc = vault.allocationOf(id, bob);
        assertApproxEqRel(aAlloc, 2 * bAlloc, 1e12); // alice put in 2x bob
        assertApproxEqAbs(aAlloc + bAlloc, v.reservedTokens, 3);

        vm.prank(alice);
        vault.claim(id);
        vm.prank(bob);
        vault.claim(id);
        assertEq(IERC20(token).balanceOf(alice), aAlloc);
        assertEq(IERC20(token).balanceOf(bob), bAlloc);

        // single average price for everyone = raise / reservedTokens
        // alice's per-token cost == bob's per-token cost
        uint256 aPrice = (0.1 ether * 1e18) / aAlloc;
        uint256 bPrice = (0.05 ether * 1e18) / bAlloc;
        assertApproxEqRel(aPrice, bPrice, 1e12);
    }

    /// A public buyer entering AFTER the presale pays a strictly higher curve price.
    function test_public_pays_more_than_presale() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        _contribute(id, alice, 0.15 ether);
        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id);

        uint256 presaleTokensPerEth = (vault.allocationOf(id, alice) * 1e18) / 0.15 ether;

        // public buyer buys with 0.05 ETH off the curve
        _fund(bob, 0.05 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), 0.05 ether);
        uint256 got = pad.buy(token, 0.05 ether, 0, DL);
        vm.stopPrank();
        uint256 publicTokensPerEth = (got * 1e18) / 0.05 ether;

        assertLt(publicTokensPerEth, presaleTokensPerEth); // early buyers got the better price
    }

    /// Under-subscription still launches (no softcap / no refund).
    function test_undersubscribed_still_launches() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        _contribute(id, alice, 0.001 ether); // tiny raise
        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id);
        PresaleVault.PresaleView memory v = vault.getPresale(id);
        assertTrue(v.finalized);
        assertGt(v.reservedTokens, 0);
        assertLt(v.reservedTokens, v.reservedCap); // got less than the 10% cap
        vm.prank(alice);
        vault.claim(id);
        assertEq(IERC20(token).balanceOf(alice), v.reservedTokens);
    }

    /// Per-wallet cap bounds a single contributor; excess is not pulled.
    function test_per_wallet_cap() public {
        uint256 id = _createDefault(1000, 0.02 ether, 0, 0, 0); // cap 0.02 per wallet
        _fund(alice, 1 ether);
        vm.startPrank(alice);
        weth.approve(address(vault), 1 ether);
        vault.contribute(id, 1 ether); // tries 1, only 0.02 accepted
        vm.stopPrank();
        assertEq(vault.contributed(id, alice), 0.02 ether);
        assertEq(weth.balanceOf(alice), 1 ether - 0.02 ether); // rest untouched
        // a second wallet can still contribute its own cap
        _contribute(id, bob, 0.02 ether);
        assertEq(vault.contributed(id, bob), 0.02 ether);
    }

    /// Global base hard-cap: contributions past it are only partially pulled.
    function test_base_hardcap_partial_accept() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        PresaleVault.PresaleView memory v = vault.getPresale(id);
        uint256 cap = v.baseHardcap;
        // alice fills most of it
        _contribute(id, alice, cap - 0.001 ether);
        // bob tries to overfill by a lot; only the remaining room (~0.001) is taken
        _fund(bob, 1 ether);
        vm.startPrank(bob);
        weth.approve(address(vault), 1 ether);
        vault.contribute(id, 1 ether);
        vm.stopPrank();
        PresaleVault.PresaleView memory v2 = vault.getPresale(id);
        assertEq(v2.totalRaised, cap); // exactly filled, never exceeded
        assertEq(vault.contributed(id, bob), 0.001 ether);
        // once full, finalize is allowed before the deadline
        address token = vault.finalize(id);
        assertTrue(token != address(0));
    }

    /// contributeETH wraps native and refunds the unaccepted remainder.
    function test_contributeETH_refunds_excess() public {
        uint256 id = _createDefault(1000, 0.02 ether, 0, 0, 0);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        vault.contributeETH{value: 0.5 ether}(id); // cap 0.02 → refund 0.48
        assertEq(vault.contributed(id, alice), 0.02 ether);
        assertEq(alice.balance, 1 ether - 0.02 ether); // refunded the rest
    }

    /// Linear unlock ramp: allocation vests over time, not all at once.
    function test_unlock_ramp_vesting() public {
        uint32 ramp = 1000;
        uint256 id = _createDefault(1000, 0, ramp, 0, 0);
        _contribute(id, alice, 0.1 ether);
        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id);
        uint256 alloc = vault.allocationOf(id, alice);

        // nothing (or ~0) at t=0
        assertEq(vault.claimable(id, alice), 0);
        // half-way through the ramp ≈ 50%
        vm.warp(block.timestamp + ramp / 2);
        assertApproxEqRel(vault.claimable(id, alice), alloc / 2, 1e15);
        vm.prank(alice);
        vault.claim(id);
        // after the ramp fully elapses, the remainder is claimable
        vm.warp(block.timestamp + ramp);
        vm.prank(alice);
        vault.claim(id);
        assertEq(IERC20(token).balanceOf(alice), alloc);
    }

    /// Max-buy window: public buys are capped during the opening window; creator exempt.
    function test_max_buy_window_gates_public() public {
        // 1% of supply per public buy for 600s
        uint256 id = _createDefault(1000, 0, 0, 600, 100);
        _contribute(id, alice, 0.15 ether);
        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id); // vault's bootstrap buy (creator) was NOT gated

        uint256 cap = (pad.TOTAL_SUPPLY() * 100) / 10000; // 1% of supply

        // a large public buy that would exceed the cap reverts
        _fund(bob, 1 ether);
        vm.startPrank(bob);
        weth.approve(address(pad), 1 ether);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();

        // a small public buy under the cap succeeds
        _fund(carol, 0.0005 ether);
        vm.startPrank(carol);
        weth.approve(address(pad), 0.0005 ether);
        uint256 got = pad.buy(token, 0.0005 ether, 0, DL);
        vm.stopPrank();
        assertLe(got, cap);

        // after the window, the large buy goes through
        vm.warp(block.timestamp + 601);
        vm.startPrank(bob);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
    }

    /// Emergency refund only after deadline+grace, only when never finalized.
    function test_emergency_refund_only_when_stuck() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        _contribute(id, alice, 0.05 ether);

        // too early (before deadline+grace) reverts
        vm.warp(block.timestamp + 1 days + 1);
        vm.prank(alice);
        vm.expectRevert(PresaleVault.TooEarly.selector);
        vault.emergencyRefund(id);

        // after grace, alice recovers her full deposit
        vm.warp(block.timestamp + 7 days);
        vm.prank(alice);
        uint256 back = vault.emergencyRefund(id);
        assertEq(back, 0.05 ether);
        assertEq(weth.balanceOf(alice), 0.05 ether);

        // and finalize can no longer distribute what was refunded (raise now 0-ish);
        // but once finalized, refund is blocked
    }

    /// createPresale rejects V3LP mode, fee-split, and out-of-range reserved.
    function test_create_validations() public {
        Launchpad.LaunchParams memory p = _params("X", "X", 0, 0);
        p.mode = Launchpad.Mode.V3LP;
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadMode.selector);
        vault.createPresale(p, 1000, 0, uint64(block.timestamp + 1 days), 0, 0, 0, false);

        Launchpad.LaunchParams memory p2 = _params("Y", "Y", 0, 0);
        p2.holdersBps = 4000;
        p2.marketingBps = 1000;
        vm.prank(dev);
        vm.expectRevert(PresaleVault.FeeSplitNotAllowed.selector);
        vault.createPresale(p2, 1000, 0, uint64(block.timestamp + 1 days), 0, 0, 0, false);

        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadReserved.selector);
        vault.createPresale(_params("Z", "Z", 0, 0), 3000, 0, uint64(block.timestamp + 1 days), 0, 0, 0, false); // >25%
    }

    /// createPresale rejects tax params that launch() would later reject - else finalize
    /// bricks after funds are collected (audit fix, mirrors the max-buy up-front validation).
    function test_create_rejects_bad_tax() public {
        uint64 dl = uint64(block.timestamp + 1 days);
        // elevated launch tax with NO decay window (invalid pairing)
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadTax.selector);
        vault.createPresale(_params("A", "A", 2000, 0), 1000, 0, dl, 0, 0, 0, false);
        // launch tax over the 30% ceiling
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadTax.selector);
        vault.createPresale(_params("B", "B", 3001, 600), 1000, 0, dl, 0, 0, 0, false);
        // base tax over the MEME cap (2%)
        Launchpad.LaunchParams memory p = _params("C", "C", 0, 0);
        p.taxBps = 300;
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadTax.selector);
        vault.createPresale(p, 1000, 0, dl, 0, 0, 0, false);
    }

    /// createPresale rejects max-buy params that armMaxBuy would later reject (would
    /// otherwise brick finalize after funds are collected - the audited HIGH finding).
    function test_create_rejects_bad_maxbuy() public {
        uint64 dl = uint64(block.timestamp + 1 days);
        // bps below the floor (10)
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadMaxBuy.selector);
        vault.createPresale(_params("A", "A", 0, 0), 1000, 0, dl, 0, 600, 5, false);
        // bps above 100%
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadMaxBuy.selector);
        vault.createPresale(_params("B", "B", 0, 0), 1000, 0, dl, 0, 600, 20000, false);
        // window beyond MAX_MAXBUY_WINDOW (1 day)
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadMaxBuy.selector);
        vault.createPresale(_params("C", "C", 0, 0), 1000, 0, dl, 0, 2 days, 100, false);
        // a cap without a window (would be silently ignored by finalize)
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadMaxBuy.selector);
        vault.createPresale(_params("D", "D", 0, 0), 1000, 0, dl, 0, 0, 100, false);
        // valid params still create fine
        vm.prank(dev);
        uint256 id = vault.createPresale(_params("E", "E", 0, 0), 1000, 0, dl, 0, 600, 100, false);
        assertGt(id, 0);
    }

    /// Dev can contribute to their own presale and receives an allocation.
    function test_dev_can_contribute() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        _contribute(id, dev, 0.05 ether);
        _contribute(id, alice, 0.05 ether);
        vm.warp(block.timestamp + 1 days + 1);
        vault.finalize(id);
        assertGt(vault.allocationOf(id, dev), 0);
        assertApproxEqRel(vault.allocationOf(id, dev), vault.allocationOf(id, alice), 1e12);
    }

    /// finalize before deadline (and not full) is rejected.
    function test_finalize_not_ready() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        _contribute(id, alice, 0.01 ether);
        vm.expectRevert(PresaleVault.NotReady.selector);
        vault.finalize(id);
    }

    // =====================================================================
    //                          WHITELIST (bulk)
    // =====================================================================

    /// A gated presale only accepts wallets the dev uploaded; the rest are rejected.
    function test_whitelist_gates_contributions() public {
        uint256 id = _createGated(1000, 0);
        address[] memory wl = new address[](2);
        wl[0] = alice;
        wl[1] = bob;
        vm.prank(dev);
        assertEq(vault.setWhitelist(id, wl, true), 2);

        PresaleVault.PresaleView memory v = vault.getPresale(id);
        assertTrue(v.whitelistOnly);
        assertEq(v.whitelistCount, 2);
        assertTrue(vault.canContribute(id, alice));
        assertFalse(vault.canContribute(id, carol));

        _contribute(id, alice, 0.05 ether); // allowed

        _fund(carol, 0.05 ether);
        vm.startPrank(carol);
        weth.approve(address(vault), 0.05 ether);
        vm.expectRevert(PresaleVault.NotWhitelisted.selector);
        vault.contribute(id, 0.05 ether);
        vm.stopPrank();

        // native path is gated identically
        vm.deal(carol, 1 ether);
        vm.prank(carol);
        vm.expectRevert(PresaleVault.NotWhitelisted.selector);
        vault.contributeETH{value: 0.05 ether}(id);
    }

    /// Bulk add is idempotent: duplicates and re-sent batches never inflate the count.
    function test_whitelist_bulk_is_idempotent_and_counts_exactly() public {
        uint256 id = _createGated(1000, 0);
        address[] memory wl = new address[](4);
        wl[0] = alice;
        wl[1] = bob;
        wl[2] = alice; // duplicate in the same batch
        wl[3] = address(0); // ignored
        vm.prank(dev);
        assertEq(vault.setWhitelist(id, wl, true), 2);
        vm.prank(dev);
        assertEq(vault.setWhitelist(id, wl, true), 0); // re-sent batch changes nothing
        assertEq(vault.getPresale(id).whitelistCount, 2);

        address[] memory rm = new address[](2);
        rm[0] = alice;
        rm[1] = carol; // never added - not a change
        vm.prank(dev);
        assertEq(vault.setWhitelist(id, rm, false), 1);
        assertEq(vault.getPresale(id).whitelistCount, 1);
        assertFalse(vault.canContribute(id, alice));
    }

    /// A large upload works in one tx (the app still chunks, but 250 fits comfortably).
    function test_whitelist_bulk_large_batch() public {
        uint256 id = _createGated(1000, 0);
        address[] memory wl = new address[](250);
        for (uint256 i; i < 250; ++i) wl[i] = address(uint160(0x1000 + i));
        vm.prank(dev);
        assertEq(vault.setWhitelist(id, wl, true), 250);
        assertEq(vault.getPresale(id).whitelistCount, 250);
        assertTrue(vault.canContribute(id, address(uint160(0x1000 + 249))));
    }

    /// Removing a wallet blocks FUTURE deposits but never strips an existing allocation.
    function test_whitelist_removal_keeps_prior_contribution_claimable() public {
        uint256 id = _createGated(1000, 0);
        address[] memory wl = new address[](1);
        wl[0] = alice;
        vm.prank(dev);
        vault.setWhitelist(id, wl, true);
        _contribute(id, alice, 0.1 ether);

        vm.prank(dev);
        vault.setWhitelist(id, wl, false);
        assertEq(vault.contributed(id, alice), 0.1 ether); // deposit untouched

        vm.warp(block.timestamp + 1 days + 1);
        address token = vault.finalize(id);
        vm.prank(alice);
        vault.claim(id);
        assertGt(IERC20(token).balanceOf(alice), 0);
    }

    /// The gate is one-way: a dev can open a presale to everyone, never re-gate it.
    function test_whitelist_open_to_public_is_one_way() public {
        uint256 id = _createGated(1000, 0);
        assertFalse(vault.canContribute(id, carol));
        vm.prank(dev);
        vault.openToPublic(id);
        assertTrue(vault.canContribute(id, carol));
        _contribute(id, carol, 0.02 ether);
        assertEq(vault.contributed(id, carol), 0.02 ether);
        // no path back
        vm.prank(dev);
        vm.expectRevert(PresaleVault.NotGated.selector);
        vault.openToPublic(id);
    }

    /// Only the dev may touch the allowlist, and not after finalize.
    function test_whitelist_only_dev_and_only_before_finalize() public {
        uint256 id = _createGated(1000, 0);
        address[] memory wl = new address[](1);
        wl[0] = alice;

        vm.prank(alice);
        vm.expectRevert(PresaleVault.NotDev.selector);
        vault.setWhitelist(id, wl, true);

        vm.prank(alice);
        vm.expectRevert(PresaleVault.NotDev.selector);
        vault.openToPublic(id);

        vm.prank(dev);
        vault.setWhitelist(id, wl, true);
        _contribute(id, alice, 0.05 ether);
        vm.warp(block.timestamp + 1 days + 1);
        vault.finalize(id);

        vm.prank(dev);
        vm.expectRevert(PresaleVault.AlreadyFinalized.selector);
        vault.setWhitelist(id, wl, false);
        assertFalse(vault.canContribute(id, alice)); // finalized -> nobody contributes
    }

    /// A curve presale must pair against the canonical base. Any other quote would be
    /// accepted here and then revert forever inside finalize(), freezing contributions.
    function test_create_rejects_non_base_quote() public {
        Launchpad.LaunchParams memory p = _params("Q", "Q", 0, 0);
        p.quote = address(0xBEEF); // not the base asset
        vm.prank(dev);
        vm.expectRevert(PresaleVault.BadQuote.selector);
        vault.createPresale(p, 1000, 0, uint64(block.timestamp + 1 days), 0, 0, 0, false);

        // the canonical base (explicitly, and as address(0)) is accepted
        p.quote = address(weth);
        vm.prank(dev);
        vault.createPresale(p, 1000, 0, uint64(block.timestamp + 1 days), 0, 0, 0, false);
    }

    /// An ungated presale is open to everyone with no whitelist bookkeeping.
    function test_ungated_presale_accepts_anyone() public {
        uint256 id = _createDefault(1000, 0, 0, 0, 0);
        PresaleVault.PresaleView memory v = vault.getPresale(id);
        assertFalse(v.whitelistOnly);
        assertEq(v.whitelistCount, 0);
        assertTrue(vault.canContribute(id, carol));
        _contribute(id, carol, 0.02 ether);
        assertEq(vault.contributed(id, carol), 0.02 ether);
    }
}
