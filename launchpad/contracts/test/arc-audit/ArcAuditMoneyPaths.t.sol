// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {LaunchToken} from "../../src/LaunchToken.sol";
import {TimelockLocker} from "../../src/TimelockLocker.sol";
import {ArcV4Launcher, ArcPoolKey} from "../../src/arc/ArcV4Launcher.sol";
import {ArcAllocationVault} from "../../src/arc/ArcAllocationVault.sol";
import {ArcV4LauncherTest, IPM, SwapParamsB, IVenueT, IHookT, DirectSwapper} from "../ArcV4Launcher.t.sol";

/// 6-dp USDC stand-in that, like Arc USDC (precompile 0x1800..0001), refuses a transfer to or from
/// a blocklisted address.
contract BlocklistUSDC is ERC20 {
    mapping(address => bool) public isBlocklisted;

    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function setBlocked(address a, bool v) external {
        isBlocklisted[a] = v;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function _update(address from, address to, uint256 v) internal override {
        require(!isBlocklisted[from] && !isBlocklisted[to], "Blocklistable: account is blocklisted");
        super._update(from, to, v);
    }
}

/// Generic third-party router, EXACT-OUTPUT (what Universal Router's SWAP_EXACT_OUT_SINGLE does).
contract ExactOutSwapper {
    IPM internal immutable pm;

    constructor(IPM pm_) {
        pm = pm_;
    }

    function swapExactOut(ArcPoolKey memory key, address tin, uint256 amountOut, uint256 maxIn, address to)
        external
        returns (uint256 paid)
    {
        paid = abi.decode(pm.unlock(abi.encode(key, tin, amountOut, maxIn, to, msg.sender)), (uint256));
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        require(msg.sender == address(pm), "pm");
        (ArcPoolKey memory key, address tin, uint256 amountOut, uint256 maxIn, address to, address payer) =
            abi.decode(data, (ArcPoolKey, address, uint256, uint256, address, address));
        bool z = key.currency0 == tin;
        int256 d = pm.swap(
            key,
            SwapParamsB(z, int256(amountOut), z ? 4295128739 + 1 : 1461446703485210103287273052203988822378723970342 - 1),
            ""
        );
        int128 a0 = int128(d >> 128);
        int128 a1 = int128(d);
        (int128 dIn, int128 dOut) = z ? (a0, a1) : (a1, a0);
        uint256 paid = uint256(int256(-dIn));
        require(paid <= maxIn, "maxIn");
        require(uint256(int256(dOut)) == amountOut, "partial");
        pm.sync(tin);
        IERC20(tin).transferFrom(payer, address(pm), paid);
        pm.settle();
        pm.take(z ? key.currency1 : key.currency0, to, amountOut);
        return abi.encode(paid);
    }
}

/// Internal audit 2026-10-16, reviewer (a) money paths and fees (ops/arc-alloc-2026-10-16/INTERNAL_AUDIT.md).
/// Run: FOUNDRY_PROFILE=execnew forge test --match-contract ArcAuditMoneyPathsTest -j 1
contract ArcAuditMoneyPathsTest is ArcV4LauncherTest {
    BlocklistUSDC internal bl;
    ExactOutSwapper internal exo;

    modifier bl6() {
        _bl();
        _;
    }

    function _bl() internal {
        if (!cancun) return;
        // Swap the plain mock for a blocklisting one at the same address (fresh storage).
        BlocklistUSDC impl = new BlocklistUSDC();
        vm.etch(ARC_USDC, address(impl).code);
        bl = BlocklistUSDC(ARC_USDC);
        for (uint256 i; i < 4; ++i) {
            address w = [CREATOR, ALICE, BOB, TEAM][i];
            deal(ARC_USDC, w, 100_000e6, true);
        }
        exo = new ExactOutSwapper(pm);
    }

    /// Bump the launcher's CREATE nonce until its next token sorts on the requested side of USDC.
    function _forceOrder(bool tokenIsCurrency0) internal {
        uint64 n = vm.getNonce(address(launcher));
        for (;; ++n) {
            address next = vm.computeCreateAddress(address(launcher), n);
            if ((next < ARC_USDC) == tokenIsCurrency0) break;
        }
        vm.setNonce(address(launcher), n);
    }

    function _buyAlice(address token, uint256 amt) internal returns (uint256 got) {
        vm.startPrank(ALICE);
        usdc.approve(address(venue), amt);
        got = venue.buy(token, amt, 0, ALICE, type(uint256).max);
        vm.stopPrank();
    }

    // ───────────── A-1: a blocklisted fee recipient freezes every exact-in sell ─────────────

    /// Desired behaviour: a holder can always sell through the app and any exact-in router, whoever
    /// the creator turns out to be. FAILED on PadFeeHook; passes on ArcFeeHook.
    function test_audit_A1_sellSurvivesBlocklistedCreatorTreasury() public needsCancun bl6 {
        (address token,) = _launch(0);
        uint256 got = _buyAlice(token, 1_000e6);
        bl.setBlocked(CREATOR, true); // Circle blocklists the creator after launch

        vm.startPrank(ALICE);
        IERC20(token).approve(address(venue), got / 2);
        uint256 out = venue.sell(token, got / 2, 0, ALICE, type(uint256).max); // reverted on PadFeeHook
        vm.stopPrank();
        assertGt(out, 0);
    }

    /// Same, for the platform recipient (immutable in the hook).
    function test_audit_A1_sellSurvivesBlocklistedPlatform() public needsCancun bl6 {
        (address token,) = _launch(0);
        uint256 got = _buyAlice(token, 1_000e6);
        bl.setBlocked(TREASURY, true);
        vm.startPrank(ALICE);
        IERC20(token).approve(address(venue), got / 2);
        uint256 out = venue.sell(token, got / 2, 0, ALICE, type(uint256).max);
        vm.stopPrank();
        assertGt(out, 0);
    }

    /// F-1 (A-1/B-1/C-3) FIXED by ArcFeeHook: with the creator AND the platform recipient blocklisted, in
    /// both currency orderings, every route still trades (app sell, exact-in router sell, exact-out buy,
    /// exact-in buy, exact-out sell); the USDC cut they cannot receive is escrowed, redeem refuses while
    /// they are blocklisted and pays exactly the escrow once they are not. On PadFeeHook every one of the
    /// first three reverted ("Blocklistable: account is blocklisted").
    function test_audit_A1_fixed_everyRouteSurvives_cutEscrowed() public needsCancun bl6 {
        for (uint256 o; o < 2; ++o) {
            _forceOrder(o == 0);
            (address token,) = _launch(0);
            ArcPoolKey memory k = venue.keyOf(token);
            uint256 got = _buyAlice(token, 1_000e6);
            bl.setBlocked(CREATOR, true);
            bl.setBlocked(TREASURY, true);
            uint256 escC = _esc(CREATOR, ARC_USDC);
            uint256 escP = _esc(TREASURY, ARC_USDC);

            vm.startPrank(ALICE);
            IERC20(token).approve(address(venue), got);
            assertGt(venue.sell(token, got / 4, 0, ALICE, type(uint256).max), 0, "app sell");
            IERC20(token).approve(address(direct), got);
            assertGt(direct.swapExactIn(k, token, got / 4, ALICE), 0, "exact-in router sell");
            usdc.approve(address(exo), type(uint256).max);
            assertGt(exo.swapExactOut(k, ARC_USDC, 1_000 ether, type(uint256).max, ALICE), 0, "exact-out buy");
            usdc.approve(address(direct), 10e6);
            direct.swapExactIn(k, ARC_USDC, 10e6, ALICE);
            IERC20(token).approve(address(exo), type(uint256).max);
            exo.swapExactOut(k, token, 1e6, type(uint256).max, ALICE);
            vm.stopPrank();
            assertGt(_esc(CREATOR, ARC_USDC), escC, "creator's USDC cut escrowed");
            assertGt(_esc(TREASURY, ARC_USDC), escP, "platform's USDC cut escrowed");

            vm.expectRevert();
            hook.redeemEscrow(ARC_USDC, CREATOR); // still blocklisted: USDC refuses, nothing moves
            bl.setBlocked(CREATOR, false);
            bl.setBlocked(TREASURY, false);
            uint256 e = _esc(CREATOR, ARC_USDC);
            uint256 b = usdc.balanceOf(CREATOR);
            vm.prank(BOB);
            hook.redeemEscrow(ARC_USDC, CREATOR);
            assertEq(usdc.balanceOf(CREATOR) - b, e, "escrow paid exactly, to the named recipient");
            hook.redeemEscrow(ARC_USDC, TREASURY);
            assertEq(_esc(TREASURY, ARC_USDC), 0);
        }
    }

    // ───────────── fee exactness, both currency orderings, exact-in and exact-out ─────────────

    function _paidTo(address who, address cur) internal view returns (uint256) {
        return IERC20(cur).balanceOf(who) + _esc(who, cur);
    }

    function test_audit_feeExact_bothOrderings_allSwapKinds() public needsCancun bl6 {
        for (uint256 o; o < 2; ++o) {
            _forceOrder(o == 0);
            (address token,) = _launch(0);
            ArcPoolKey memory k = venue.keyOf(token);
            assertEq(k.currency0 == token, o == 0, "ordering forced");
            uint256 rate = 100 + 100; // platform 1% + creator 1%

            // exact-in buy: fee on token output
            uint256 p0 = _paidTo(TREASURY, token);
            uint256 c0 = _paidTo(CREATOR, token);
            vm.startPrank(ALICE);
            usdc.approve(address(direct), 500e6);
            uint256 out = direct.swapExactIn(k, ARC_USDC, 500e6, ALICE);
            vm.stopPrank();
            uint256 fp = _paidTo(TREASURY, token) - p0;
            uint256 fc = _paidTo(CREATOR, token) - c0;
            uint256 gross = out + fp + fc;
            assertEq(fp, gross * 100 / 10_000, "exact-in buy platform");
            assertEq(fc, gross * 100 / 10_000, "exact-in buy creator");

            // exact-in sell: fee on USDC output
            p0 = _paidTo(TREASURY, ARC_USDC);
            c0 = _paidTo(CREATOR, ARC_USDC);
            uint256 a0 = usdc.balanceOf(ALICE);
            vm.startPrank(ALICE);
            IERC20(token).approve(address(direct), out / 3);
            direct.swapExactIn(k, token, out / 3, ALICE);
            vm.stopPrank();
            uint256 got = usdc.balanceOf(ALICE) - a0;
            fp = _paidTo(TREASURY, ARC_USDC) - p0;
            fc = _paidTo(CREATOR, ARC_USDC) - c0;
            gross = got + fp + fc;
            assertEq(fp, gross * 100 / 10_000, "exact-in sell platform");
            assertEq(fc, gross * 100 / 10_000, "exact-in sell creator");

            // exact-out buy: fee on USDC input (swapper pays gross + fee)
            p0 = _paidTo(TREASURY, ARC_USDC);
            c0 = _paidTo(CREATOR, ARC_USDC);
            vm.startPrank(ALICE);
            usdc.approve(address(exo), type(uint256).max);
            uint256 paid = exo.swapExactOut(k, ARC_USDC, 1_000_000 ether, type(uint256).max, ALICE);
            vm.stopPrank();
            fp = _paidTo(TREASURY, ARC_USDC) - p0;
            fc = _paidTo(CREATOR, ARC_USDC) - c0;
            gross = paid - fp - fc;
            assertEq(fp, gross * 100 / 10_000, "exact-out buy platform");
            assertEq(fc, gross * 100 / 10_000, "exact-out buy creator");

            // exact-out sell: fee on token input
            p0 = _paidTo(TREASURY, token);
            c0 = _paidTo(CREATOR, token);
            vm.startPrank(ALICE);
            IERC20(token).approve(address(exo), type(uint256).max);
            paid = exo.swapExactOut(k, token, 5e6, type(uint256).max, ALICE);
            vm.stopPrank();
            fp = _paidTo(TREASURY, token) - p0;
            fc = _paidTo(CREATOR, token) - c0;
            gross = paid - fp - fc;
            assertEq(fp, gross * 100 / 10_000, "exact-out sell platform");
            assertEq(fc, gross * 100 / 10_000, "exact-out sell creator");
            rate;

            // escrowed token cuts redeem to the named owner, once; nothing left on the hook
            uint256 e = _esc(CREATOR, token);
            uint256 b = IERC20(token).balanceOf(CREATOR);
            vm.prank(BOB);
            hook.redeemEscrow(token, CREATOR);
            assertEq(IERC20(token).balanceOf(CREATOR) - b, e);
            vm.expectRevert();
            hook.redeemEscrow(token, CREATOR);
            assertEq(IERC20(token).balanceOf(address(hook)), 0);
        }
    }

    /// Info: a 6-dp quote leg under 100 raw units (0.0001 USDC) pays no fee (floor). Gas dwarfs it.
    function test_audit_tinyQuoteLegRoundsFeeToZero() public needsCancun bl6 {
        (address token,) = _launch(0);
        ArcPoolKey memory k = venue.keyOf(token);
        _buyAlice(token, 1_000e6);
        uint256 p0 = _paidTo(TREASURY, ARC_USDC);
        vm.startPrank(ALICE);
        usdc.approve(address(exo), type(uint256).max);
        uint256 paid = exo.swapExactOut(k, ARC_USDC, 0.4 ether, type(uint256).max, ALICE);
        vm.stopPrank();
        assertLt(paid, 100);
        assertGt(paid, 0);
        assertEq(_paidTo(TREASURY, ARC_USDC) - p0, 0, "no platform fee on a sub-100-unit quote leg");
    }

    /// Donated USDC sitting on the launcher (and a donation of the NEXT token, impossible in practice)
    /// does not brick launches; donated USDC is simply stranded (no sweep).
    function test_audit_donationToLauncherDoesNotBrick() public needsCancun bl6 {
        vm.prank(BOB);
        usdc.transfer(address(launcher), 7);
        (address token, uint256 out) = _launch(40e6);
        assertGt(out, 0);
        assertEq(usdc.balanceOf(address(launcher)), 7, "donation stranded, launch fine");
        token;
    }

    // ───────────── allocation vault edges ─────────────

    function test_audit_vault_linearEdges_andRounding() public needsCancun bl6 {
        ArcV4Launcher.Allocation[] memory a = new ArcV4Launcher.Allocation[](3);
        a[0] = ArcV4Launcher.Allocation(VESTED, 1, 2, uint64(T0 - 1 days), 3); // past cliff -> starts now
        a[1] = ArcV4Launcher.Allocation(TEAM, 2_000, 2, 0, 10 * 365 days); // cliff 0 -> starts now
        a[2] = ArcV4Launcher.Allocation(VAULTED, 999, 2, uint64(T0 + 10 * 365 days), 10 * 365 days); // max horizon
        // the owner (this test) launches without a permit, up to the 30% hard cap
        (address token,) = launcher.launchWithAllocations(
            _p(), a, ArcV4Launcher.AllocationPermit(bytes32(0), 0, 0, ""), 0, 0, T0 + 1 hours
        );
        ArcAllocationVault.Grant[] memory g = vault.grantsOf(token);
        assertEq(g[0].start, T0);
        assertEq(g[1].start, T0);
        assertEq(g[2].start, T0 + 10 * 365 days);
        assertEq(vault.outstanding(token), IERC20(token).balanceOf(address(vault)));
        vm.warp(T0 + 1);
        vm.prank(VESTED);
        uint256 p1 = vault.claim(token, 0);
        assertEq(p1, uint256(g[0].amount) / 3);
        vm.warp(T0 + 2);
        vm.prank(VESTED);
        vault.claim(token, 0);
        vm.warp(T0 + 3);
        vm.prank(VESTED);
        vault.claim(token, 0);
        assertEq(IERC20(token).balanceOf(VESTED), g[0].amount, "rounding never loses or overpays");
        vm.warp(T0 + 30 * 365 days);
        vm.prank(TEAM);
        vault.claim(token, 1);
        vm.prank(VAULTED);
        vault.claim(token, 2);
        assertEq(vault.outstanding(token), 0);
        assertEq(IERC20(token).balanceOf(address(vault)), 0);
    }
}
