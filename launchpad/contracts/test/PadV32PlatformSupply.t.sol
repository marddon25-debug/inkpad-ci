// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {LaunchToken} from "../src/LaunchToken.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {PlatformSupply} from "../src/PlatformSupply.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";
import {LaunchBundler} from "../src/LaunchBundler.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWETH9s {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

interface IV2PairS {
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
}

interface IV2RouterS {
    function swapExactTokensForETHSupportingFeeOnTransferTokens(uint256, uint256, address[] calldata, address, uint256) external;
}

interface TimelockLockerS {
    function setPlatformShareBps(uint16) external;
}

interface ISnapEnc {
    function encodeSqrtPrice(uint256 reserve1, uint256 reserve0) external pure returns (uint160);
}

/// A stand-in for the v4 venue's DIRECT path (`PadV4Venue.openDirect` is cancun code, kept out of this
/// default-profile unit): it records what the pad pushed and hands back a marker, exactly the interface.
contract MockDirectVenue {
    uint256 public received;
    address public pm = address(0x4444);

    function openDirect(address token, address, uint256) external returns (address) {
        received = IERC20(token).balanceOf(address(this));
        return address(this);
    }

    function poolManager() external view returns (address) {
        return pm;
    }

    function buy(address, uint256, uint256, address, uint256) external pure returns (uint256) {
        revert("n/a");
    }
}

/// @notice pad v3.2, owner decisions 2026-10-17 on the generic EVM pad:
///   1. 1% OF SUPPLY TO THE PLATFORM on every launch, every path, stamped per launch, owner-settable 0..1%
///      either way for future launches;
///   2. HOLD UNTIL GRADUATION on curve launches (the cut sits in `PlatformSupply`), free after it;
///   3. the platform's share (0/25/50%) of the curve's creator tax;
///   4. the bundler's app-fee cap is 1%, and the app's fee router works on the curve under max-buy.
/// Against the canonical Uniswap v2 bytecode etched at its real addresses, as PadV32OnchainFee.t.sol.
contract PadV32PlatformSupplyTest is Test {
    address constant WETH = 0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2;
    address constant V2_FACTORY = 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f;
    address constant V2_ROUTER = 0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant GRAD_LP_SUPPLY = 190_000_000 ether;
    uint256 constant TOTAL = 1_000_000_000 ether;
    uint256 constant CURVE = 800_000_000 ether;
    uint256 constant DL = type(uint256).max;

    Launchpad pad;
    CurveGraduator grad;
    PlatformSupply ps;
    address feeRecipient = address(0xFEE);
    address platformOwner = address(0x9111);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    address bob = address(0xB0B);
    address supplyTo = address(0x5A1E);

    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);
    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyReleased(address indexed token, address indexed to, uint256 amount);

    function setUp() public {
        vm.etch(WETH, vm.parseBytes(vm.readFile("test/fixtures/univ2/weth9.runtime.hex")));
        vm.store(WETH, bytes32(uint256(2)), bytes32(uint256(18)));
        vm.etch(V2_FACTORY, vm.parseBytes(vm.readFile("test/fixtures/univ2/factory.runtime.hex")));
        vm.etch(V2_ROUTER, vm.parseBytes(vm.readFile("test/fixtures/univ2/router02.runtime.hex")));
        pad = _pad(true);
    }

    /// The pad under test. Virtual so `LaunchpadSplit.t.sol` can run this whole suite on the two-transaction pad.
    function _newPad(address v3) internal virtual returns (Launchpad p) {
        p = new Launchpad(v3, WETH, feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
    }

    function _pad(bool v32) internal returns (Launchpad p) {
        address v3 = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
        p = _newPad(v3);
        ps = PlatformSupply(p.platformSupply());
        ps.setSupplyRecipient(supplyTo);
        if (v32) {
            grad = new CurveGraduator(address(p), V2_FACTORY, GRAD_LP_SUPPLY, platformOwner);
            p.setGraduator(address(grad));
            p.setV3lpOff();
        }
    }

    // ── helpers ─────────────────────────────────────────────────────────────────────────

    function _params(Launchpad.Mode mode, uint16 taxBps) internal pure returns (Launchpad.LaunchParams memory p) {
        p.name = "Cut";
        p.symbol = "CUT";
        p.mode = mode;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = taxBps;
        p.lpMode = Launchpad.LpMode.LOCK;
    }

    function _launch(uint16 taxBps) internal returns (address token) {
        vm.prank(creator);
        token = pad.launch(_params(Launchpad.Mode.CURVE, taxBps));
    }

    function _weth(address who, uint256 amt) internal {
        vm.deal(who, amt);
        vm.prank(who);
        IWETH9s(WETH).deposit{value: amt}();
    }

    function _buy(address who, address token, uint256 amt) internal returns (uint256 out) {
        _weth(who, amt);
        vm.startPrank(who);
        IWETH9s(WETH).approve(address(pad), type(uint256).max);
        out = pad.buy(token, amt, 0, DL);
        vm.stopPrank();
    }

    function _bal(address token, address who) internal view returns (uint256) {
        return IERC20(token).balanceOf(who);
    }

    function _reserves(address token, address pair) internal view returns (uint256 rQ, uint256 rT) {
        (uint112 r0, uint112 r1,) = IV2PairS(pair).getReserves();
        (rT, rQ) = IV2PairS(pair).token0() == token ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  1 + 2. CURVE: exactly the stamped cut, PAID in the launch tx (owner rule 2026-10-29); curve and pool intact
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _curveCase(uint16 bps) internal {
        if (ps.platformSupplyBps() != bps) ps.setPlatformSupplyBps(bps);
        uint256 cut = (TOTAL * bps) / 10000;
        address predicted = vm.computeCreateAddress(address(pad), vm.getNonce(address(pad)));
        vm.expectEmit(true, true, false, true, address(ps));
        emit PlatformSupplyTaken(predicted, supplyTo, cut, bps);
        address token = _launch(0);
        assertEq(token, predicted);
        assertEq(ps.platformSupplyOf(token), bps, "stamp");
        assertTrue(ps.stamped(token));
        assertEq(ps.heldOf(token), 0, "nothing held");
        assertEq(_bal(token, address(ps)), 0, "the vault holds nothing");
        assertEq(_bal(token, address(pad)), TOTAL - TOTAL / 100, "the pad holds 99% (the rest of the 1% burned)");
        assertEq(_bal(token, DEAD), TOTAL / 100 - cut, "spare under the 1% burned at launch");
        assertEq(_bal(token, supplyTo), cut, "paid in the launch tx");
        assertEq(ps.release(token), 0, "nothing to release");
        vm.expectRevert(PlatformSupply.NotPad.selector);
        ps.take(token, false);

        // the curve sells EXACTLY CURVE_SUPPLY and graduates at the same 8-ether target
        _buy(alice, token, 7 ether);
        assertFalse(pad.getLaunch(token).graduated);
        uint256 burned0 = _bal(token, DEAD);
        _buy(bob, token, 5 ether);
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated && v.gradV2, "graduated into the v2 pair");
        assertEq(_bal(token, alice) + _bal(token, bob), CURVE, "the curve sold exactly 800M (no tax)");
        assertGe(v.realBase, 8 ether, "the target");

        // the platform still holds exactly its cut; nothing was held, nothing is released
        assertEq(ps.heldOf(token), 0);
        assertEq(_bal(token, supplyTo), cut, "the cut, untouched by graduation");
        assertEq(_bal(token, address(ps)), 0);
        assertEq(ps.release(token), 0, "nothing to release");

        // THE POOL IS ON PRICE: reserves encode to the launch's gradSqrt = target : 190M, with ALL of the
        // raise in it; the surplus a sub-1% stamp leaves is burned, never paid to anyone.
        (uint256 rQ, uint256 rT) = _reserves(token, v.pool);
        ISnapEnc enc = ISnapEnc(address(pad.snapper()));
        bool t0 = token < WETH;
        assertEq(
            t0 ? enc.encodeSqrtPrice(rQ, rT) : enc.encodeSqrtPrice(rT, rQ),
            t0 ? enc.encodeSqrtPrice(8 ether, GRAD_LP_SUPPLY) : enc.encodeSqrtPrice(GRAD_LP_SUPPLY, 8 ether),
            "pool not on the graduation price"
        );
        assertApproxEqAbs(rT, GRAD_LP_SUPPLY, 1e17, "pool token side is 190M");
        assertApproxEqAbs(rQ, 8 ether, 1e9, "the whole raise is in the pool");
        assertApproxEqAbs(_bal(token, DEAD), (100 - bps) * TOTAL / 10000, 1e17, "sub-1% surplus burned (at launch)");
        assertApproxEqAbs(_bal(token, DEAD) - burned0, 0, 1e17, "nothing more burned at graduation");
        // continuity: the pool opens BELOW the curve's last marginal price (5vb : 200M), as before
        assertLt(rQ * 200_000_000 ether, 10 ether * rT, "pool must not open above the curve's last price");
    }

    function test_curve_cut_100bps() public { _curveCase(100); }
    function test_curve_cut_50bps() public { _curveCase(50); }
    function test_curve_cut_0bps() public { _curveCase(0); }

    /// The stamp is the launch's own: moving the rate (either way) after it never reaches it.
    function test_stamp_unaffected_by_later_setter_calls() public {
        assertEq(ps.platformSupplyBps(), 50, "0.5% by default");
        address a = _launch(0);
        ps.setPlatformSupplyBps(0);
        address b = _launch(0);
        ps.setPlatformSupplyBps(37);
        address c = _launch(0);
        ps.setPlatformSupplyBps(100);
        assertEq(ps.platformSupplyOf(a), 50);
        assertEq(ps.platformSupplyOf(b), 0);
        assertEq(ps.platformSupplyOf(c), 37);
        assertEq(_bal(a, supplyTo), TOTAL / 200);
        assertEq(_bal(b, supplyTo), 0);
        assertEq(_bal(c, supplyTo), (TOTAL * 37) / 10000);
        _buy(alice, a, 12 ether);
        assertEq(_bal(a, supplyTo), TOTAL / 200, "a keeps its own 0.5%");
    }

    function test_setter_admin_only_capped_either_direction() public {
        vm.prank(alice);
        vm.expectRevert(PlatformSupply.NotAdmin.selector);
        ps.setPlatformSupplyBps(50);
        vm.expectRevert(PlatformSupply.BadBps.selector);
        ps.setPlatformSupplyBps(101);
        vm.expectEmit(false, false, false, true, address(ps));
        emit PlatformSupplyBpsSet(50, 0);
        ps.setPlatformSupplyBps(0);
        ps.setPlatformSupplyBps(100); // back UP (owner decision: either direction, for future launches)
        assertEq(ps.platformSupplyBps(), 100);
        assertEq(ps.MAX_PLATFORM_SUPPLY_BPS(), 100);
        // the admin is the pad's, live: after a handover the old admin loses it
        pad.transferAdmin(alice);
        vm.expectRevert(PlatformSupply.NotAdmin.selector);
        ps.setPlatformSupplyBps(10);
        vm.prank(alice);
        ps.setPlatformSupplyBps(10);
        // the recipient: never zero, never the fee recipient (its token exemptions)
        vm.startPrank(alice);
        vm.expectRevert(PlatformSupply.BadRecipient.selector);
        ps.setSupplyRecipient(feeRecipient);
        vm.expectRevert(PlatformSupply.BadRecipient.selector);
        ps.setSupplyRecipient(address(0));
        vm.stopPrank();
    }

    /// The custom-curve entry point and the atomic opening bundle take the same cut, and still graduate.
    function test_launchCurve_and_launchAndBuy_take_the_cut() public {
        vm.prank(creator);
        address t1 = pad.launchCurve(_params(Launchpad.Mode.CURVE, 0), 0.4 ether);
        assertEq(_bal(t1, supplyTo), TOTAL / 200, "paid at launch");
        _buy(alice, t1, 3 ether); // 4 x 0.4 = 1.6 target
        assertTrue(pad.getLaunch(t1).graduated, "custom curve graduates");
        assertEq(_bal(t1, supplyTo), TOTAL / 200);

        address[] memory rec = new address[](2);
        uint256[] memory amt = new uint256[](2);
        (rec[0], rec[1]) = (alice, bob);
        (amt[0], amt[1]) = (1 ether, 1 ether);
        _weth(creator, 2 ether);
        vm.startPrank(creator);
        IWETH9s(WETH).approve(address(pad), type(uint256).max);
        address t2 = pad.launchAndBuy(_params(Launchpad.Mode.CURVE, 0), rec, amt, DL);
        vm.stopPrank();
        assertEq(_bal(t2, supplyTo), TOTAL / 200, "paid before the opening bundle");
        assertEq(_bal(t2, address(ps)), 0);
        assertGt(_bal(t2, alice), 0);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  DIRECT launches: straight to the platform, the pool gets the rest
    // ═══════════════════════════════════════════════════════════════════════════════════

    /// v3.2 on a Uniswap-v4 chain: the venue opens the direct pool with everything the pad holds.
    function test_direct_v4_path_pays_the_platform_and_pushes_the_rest() public {
        MockDirectVenue venue = new MockDirectVenue();
        pad.setRouter(address(venue));
        vm.prank(creator);
        address token = pad.launch(_params(Launchpad.Mode.V3LP, 0));
        assertEq(_bal(token, supplyTo), TOTAL / 200, "0.5% straight to the platform");
        assertEq(venue.received(), TOTAL - TOTAL / 200, "the pool gets the rest");
        assertEq(ps.heldOf(token), 0, "nothing held on a direct launch");
        assertEq(ps.platformSupplyOf(token), 50);
    }

    /// A pad with the v3 switch on (v3.1 behaviour): the single-sided v3 pool gets the rest.
    function test_direct_v3_pool_pays_the_platform() public {
        pad = _pad(false);
        ps.setPlatformSupplyBps(50);
        vm.prank(creator);
        address token = pad.launch(_params(Launchpad.Mode.V3LP, 0));
        assertEq(_bal(token, supplyTo), TOTAL / 200);
        address pool = pad.getLaunch(token).pool;
        assertEq(_bal(token, pool) + _bal(token, address(pad)), TOTAL - TOTAL / 200, "the pool gets the rest");
        assertGt(_bal(token, pool), TOTAL - TOTAL / 100, "seeded");
    }

    /// The v3 curve venue (v3.1 behaviour) graduates at 190M too; the cut was paid at launch, nothing held.
    function test_v3_curve_venue_paid_at_launch() public {
        pad = _pad(false);
        address token = _launch(0);
        assertEq(_bal(token, supplyTo), TOTAL / 200);
        _buy(alice, token, 12 ether);
        assertTrue(pad.getLaunch(token).graduated);
        assertEq(_bal(token, supplyTo), TOTAL / 200);
        assertEq(ps.heldOf(token), 0);
        vm.prank(bob);
        assertEq(ps.release(token), 0);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  NO EXEMPTIONS for the platform's cut
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_no_exemptions_for_the_cut() public {
        address token = _launch(300);
        LaunchToken t = LaunchToken(token);
        assertFalse(t.taxExempt(address(ps)) || t.limitExempt(address(ps)), "vault exempt");
        assertFalse(t.taxExempt(supplyTo) || t.limitExempt(supplyTo), "recipient exempt");
        // max-buy binds the recipient on the curve like any buyer
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, 10); // 0.1% of supply per tx
        _weth(supplyTo, 1 ether);
        vm.startPrank(supplyTo);
        IWETH9s(WETH).approve(address(pad), type(uint256).max);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        pad.buy(token, 1 ether, 0, DL);
        vm.stopPrank();
        vm.warp(block.timestamp + 2 hours);
        _buy(alice, token, 12 ether);
        // after graduation the platform's 0.5% is taxed on a sell into the pair (creator tax + platform fee)
        uint256 cut = _bal(token, supplyTo);
        assertEq(cut, TOTAL / 200);
        uint256 c0 = _bal(token, creator);
        uint256 f0 = _bal(token, feeRecipient);
        address[] memory path = new address[](2);
        (path[0], path[1]) = (token, WETH);
        vm.startPrank(supplyTo);
        IERC20(token).approve(V2_ROUTER, type(uint256).max);
        IV2RouterS(V2_ROUTER).swapExactTokensForETHSupportingFeeOnTransferTokens(cut / 10, 0, path, supplyTo, DL);
        vm.stopPrank();
        assertGt(_bal(token, creator), c0, "creator tax charged on the platform's sell");
        assertGt(_bal(token, feeRecipient), f0, "platform fee charged on the platform's sell");
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  3. PLATFORM SHARE of the curve's creator tax, 0 / 25 / 50%
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _shareCase(uint16 shareBps) internal {
        pad.locker().setPlatformShareBps(shareBps);
        address token = _launch(200); // 2% creator tax, 1% platform fee
        uint256 c0 = _bal(token, creator);
        uint256 p0 = _bal(token, feeRecipient);
        uint256 gross = _buy(alice, token, 1 ether);
        uint256 tax = (gross * 200) / 10000;
        uint256 share = (tax * shareBps) / 10000;
        assertEq(_bal(token, creator) - c0, tax - share, "creator's buy tax net of the platform share");
        assertEq(_bal(token, feeRecipient) - p0, share, "platform share of the buy tax");
        // sell: the tax is in base
        uint256 cb = IWETH9s(WETH).balanceOf(creator);
        uint256 pb = IWETH9s(WETH).balanceOf(feeRecipient);
        uint256 sellAmt = _bal(token, alice) / 2;
        vm.startPrank(alice);
        IERC20(token).approve(address(pad), type(uint256).max);
        uint256 out = pad.sell(token, sellAmt, 0, DL);
        vm.stopPrank();
        uint256 sTax = IWETH9s(WETH).balanceOf(creator) - cb;
        uint256 sPlat = IWETH9s(WETH).balanceOf(feeRecipient) - pb;
        uint256 grossOut = out + sTax + sPlat; // the seller, the creator and the platform split the gross
        uint256 expTax = (grossOut * 200) / 10000;
        assertEq(sPlat, (grossOut * 100) / 10000 + (expTax * shareBps) / 10000, "platform fee + its share");
        assertEq(sTax, expTax - (expTax * shareBps) / 10000, "creator's sell tax net of the platform share");
    }

    function test_share_0() public { _shareCase(0); }
    function test_share_25pct() public { _shareCase(2500); }
    function test_share_50pct() public { _shareCase(5000); }

    function test_share_capped_at_50pct() public {
        TimelockLockerS lk = TimelockLockerS(address(pad.locker()));
        vm.expectRevert(bytes("locker: share cap"));
        lk.setPlatformShareBps(5001);
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  4. BUNDLER CAP and THE APP'S FEE ROUTER on the curve
    // ═══════════════════════════════════════════════════════════════════════════════════

    function test_bundler_app_fee_capped_at_1pct() public {
        LaunchBundler b = new LaunchBundler(address(pad));
        assertEq(b.MAX_FEE_BPS(), 100);
        address token = _launch(0);
        address[] memory rec = new address[](1);
        uint256[] memory amt = new uint256[](1);
        (rec[0], amt[0]) = (alice, 1 ether);
        vm.deal(bob, 3 ether);
        vm.prank(bob);
        vm.expectRevert(bytes("fee>max"));
        b.bundleBuyCurve{value: 1.02 ether}(token, rec, amt, 101, DL);
        uint256 f0 = IWETH9s(WETH).balanceOf(feeRecipient) + feeRecipient.balance;
        vm.prank(bob);
        b.bundleBuyCurve{value: 1.02 ether}(token, rec, amt, 100, DL);
        assertGt(_bal(token, alice), 0);
        assertGe(IWETH9s(WETH).balanceOf(feeRecipient) + feeRecipient.balance - f0, 0.02 ether - 2, "1% curve + 1% app fee");
    }

    /// The app's fee router buys on the curve as `msg.sender` of `pad.buy`: the anti-snipe max-buy binds per
    /// trade exactly as for a direct buyer (no way around it), the creator's exemption does NOT carry through
    /// the router (a creator buys direct), the wallet caps are inert while the curve runs (`venueTime == 0`), and
    /// the router keeps nothing.
    function test_fee_router_curve_buy_and_sell_under_max_buy() public {
        PadFeeRouter fr = new PadFeeRouter(feeRecipient, 30);
        address token = _launch(200);
        vm.prank(creator);
        pad.armMaxBuy(token, 1 hours, 100); // 1% of supply per tx
        _weth(alice, 5 ether);
        vm.startPrank(alice);
        IWETH9s(WETH).approve(address(fr), type(uint256).max);
        vm.expectRevert(Launchpad.MaxBuy.selector); // too big for the cap, through the router too
        fr.curveBuy(address(pad), token, 1 ether, 0, alice, DL);
        uint256 w0 = IWETH9s(WETH).balanceOf(feeRecipient);
        uint256 out = fr.curveBuy(address(pad), token, 0.01 ether, 1, alice, DL);
        assertEq(_bal(token, alice), out);
        assertEq(IWETH9s(WETH).balanceOf(feeRecipient) - w0, (0.01 ether * 30) / 10000 + ((0.01 ether - 0.00003 ether) * 100) / 10000);
        assertEq(_bal(token, address(fr)), 0, "router keeps no token");
        IERC20(token).approve(address(fr), type(uint256).max);
        fr.curveSell(address(pad), token, out, 1, alice, DL);
        vm.stopPrank();
        assertEq(_bal(token, address(fr)), 0);
        assertEq(IWETH9s(WETH).balanceOf(address(fr)), 0, "router keeps no base");
        // the creator through the router is capped (their exemption is for direct buys)
        _weth(creator, 1 ether);
        vm.startPrank(creator);
        IWETH9s(WETH).approve(address(fr), type(uint256).max);
        vm.expectRevert(Launchpad.MaxBuy.selector);
        fr.curveBuy(address(pad), token, 1 ether, 0, creator, DL);
        vm.stopPrank();
    }

    // ═══════════════════════════════════════════════════════════════════════════════════
    //  0.5% PAID AT LAUNCH (owner rule 2026-10-29): the cut counts as already sold
    // ═══════════════════════════════════════════════════════════════════════════════════

    function _sell(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(pad), type(uint256).max);
        out = pad.sell(token, amt, 0, DL);
        vm.stopPrank();
    }

    /// The platform sells its whole cut into a fresh curve: nothing to pay it with (the curve holds no base),
    /// so it gets 0; buyers then need CURVE_SUPPLY + the cut to finish the curve, and no other launch's base
    /// is touched.
    function test_cut_sold_into_an_empty_curve_pays_nothing() public {
        address other = _launch(0);
        _buy(bob, other, 1 ether); // another live curve's base sits in the same pad
        uint256 padBase0 = IWETH9s(WETH).balanceOf(address(pad));
        address token = _launch(0);
        uint256 cut = TOTAL / 200;
        uint256 got = _sell(supplyTo, token, cut);
        assertEq(got, 0, "no base behind the cut");
        assertEq(IWETH9s(WETH).balanceOf(address(pad)), padBase0, "no other launch paid");
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertEq(v.virtualToken, 1_000_000_000 ether + cut, "the cut is back on the curve");
        assertEq(v.realBase, 0);
    }

    /// The pool opens on gradSqrt (target : 190M), never above the curve's last price, also when the cut was
    /// sold back first and the last sells were capped at the reserve.
    function test_pool_price_at_graduation_after_cut_sold_back() public {
        address token = _launch(0);
        uint256 cut = TOTAL / 200;
        _buy(alice, token, 2 ether);
        _sell(supplyTo, token, cut); // paid from alice's base, fully
        _sell(alice, token, _bal(token, alice)); // capped at what is left
        Launchpad.LaunchView memory v0 = pad.getLaunch(token);
        assertEq(v0.realBase, 0, "every last wei paid out, never more");
        uint256 burned0 = _bal(token, DEAD);
        _buy(bob, token, 20 ether);
        Launchpad.LaunchView memory v = pad.getLaunch(token);
        assertTrue(v.graduated && v.gradV2, "graduated");
        (uint256 rQ, uint256 rT) = _reserves(token, v.pool);
        ISnapEnc enc = ISnapEnc(address(pad.snapper()));
        bool t0 = token < WETH;
        assertEq(
            t0 ? enc.encodeSqrtPrice(rQ, rT) : enc.encodeSqrtPrice(rT, rQ),
            t0 ? enc.encodeSqrtPrice(8 ether, GRAD_LP_SUPPLY) : enc.encodeSqrtPrice(GRAD_LP_SUPPLY, 8 ether),
            "pool not on the graduation price"
        );
        // pool price rQ/rT <= last curve price vB/vT
        assertLe(rQ * v.virtualToken, v.virtualBase * rT, "pool opened above the curve's last price");
        // conservation: platform + buyers + pool + burned = TOTAL
        assertApproxEqAbs(_bal(token, supplyTo) + _bal(token, bob) + _bal(token, alice) + rT + _bal(token, DEAD)
            + _bal(token, address(pad)), TOTAL, 1e6, "supply conserved");
        assertApproxEqAbs(rT, GRAD_LP_SUPPLY, 1e17, "pool token side 190M");
        burned0;
        assertEq(_bal(token, address(pad)), 0, "pad keeps nothing");
    }

    /// FUZZ: random buys/sells by three buyers and the platform (its cut), then EVERYONE sells everything.
    /// The curve never pays out more than it took in, every sell is covered by the launch's own realBase,
    /// and other launches' base in the same pad is never touched.
    function testFuzz_sell_everything_never_pays_more_than_the_reserve(uint256 seed, uint16 bps) public {
        bps = uint16(bound(bps, 0, 100));
        ps.setPlatformSupplyBps(bps);
        address other = _launch(0);
        _buy(bob, other, 1 ether);
        uint256 otherBase = pad.getLaunch(other).realBase;
        address token = _launch(0);
        address[4] memory who = [alice, bob, creator, supplyTo];
        uint256 paidIn;
        uint256 paidOut;
        for (uint256 i; i < 24; i++) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            address w = who[seed % 4];
            if ((seed >> 8) % 3 != 0 && w != supplyTo) {
                uint256 amt = 1e15 + (seed >> 16) % 1.5 ether;
                uint256 w0 = IWETH9s(WETH).balanceOf(address(pad));
                _buy(w, token, amt);
                if (pad.getLaunch(token).graduated) return; // graduation is covered elsewhere
                paidIn += IWETH9s(WETH).balanceOf(address(pad)) - w0;
            } else {
                uint256 b = _bal(token, w);
                if (b == 0) continue;
                uint256 amt = (b * (1 + (seed >> 24) % 100)) / 100;
                uint256 r0 = pad.getLaunch(token).realBase;
                uint256 w0 = IWETH9s(WETH).balanceOf(address(pad));
                _sell(w, token, amt);
                uint256 out = w0 - IWETH9s(WETH).balanceOf(address(pad));
                assertLe(out, r0, "a sell paid more than the reserve");
                paidOut += out;
            }
        }
        for (uint256 j; j < 4; j++) {
            uint256 b = _bal(token, who[j]);
            if (b == 0) continue;
            uint256 r0 = pad.getLaunch(token).realBase;
            uint256 w0 = IWETH9s(WETH).balanceOf(address(pad));
            _sell(who[j], token, b); // never reverts
            uint256 out = w0 - IWETH9s(WETH).balanceOf(address(pad));
            assertLe(out, r0, "a sell-all paid more than the reserve");
            paidOut += out;
        }
        assertLe(paidOut, paidIn, "paid out more than paid in");
        assertEq(pad.getLaunch(other).realBase, otherBase, "another launch's reserve moved");
        assertGe(IWETH9s(WETH).balanceOf(address(pad)), otherBase + pad.getLaunch(token).realBase, "pad base short");
    }

    /// Review 2026-10-29 (reproduced): the platform's cut sold back must not reopen the creator's
    /// "before any buy" controls once buyers hold tokens.
    function test_review_armLimits_after_trading_via_cut_sellback() public {
        address token = _launch(0);
        uint256 got = _buy(alice, token, 0.005 ether);
        assertGt(_bal(token, alice), 0, "alice holds curve tokens");
        _sell(supplyTo, token, got);
        assertGt(_bal(token, alice), 0, "alice still holds");
        vm.prank(creator);
        vm.expectRevert(Launchpad.LimitsLate.selector);
        pad.armLimits(token, 10, 1 days, 0, 0);
    }

    function test_review_armMaxBuy_after_trading_via_cut_sellback() public {
        address token = _launch(0);
        uint256 got = _buy(alice, token, 0.005 ether);
        _sell(supplyTo, token, got);
        vm.prank(creator);
        vm.expectRevert(Launchpad.MbCfg.selector);
        pad.armMaxBuy(token, 1 days, 10);
    }
}
