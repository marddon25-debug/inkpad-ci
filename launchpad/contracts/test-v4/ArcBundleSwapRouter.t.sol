// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ArcBundleSwapRouter} from "../src/arc/ArcBundleSwapRouter.sol";
import {TToken, TUsdc} from "./ArcBundleTradeRouter.t.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract ArcBundleSwapRouterTest
// Mock aggregator: swap(tin, tout, amountIn, keepBps, rateNum, rateDen) pulls `amountIn - keep` from msg.sender and pays
// (pulled * rateNum / rateDen) of tout to msg.sender - like a KyberSwap build whose recipient is the caller.
contract MockAgg {
    function swap(address tin, address tout, uint256 amountIn, uint256 keepBps, uint256 num, uint256 den) external {
        uint256 pull = amountIn - (amountIn * keepBps) / 10_000;
        TToken(tin).transferFrom(msg.sender, address(this), pull);
        uint256 out = (pull * num) / den;
        TToken(tout).mint(msg.sender, out);
    }
    /// A hostile payload: tries to spend a wallet's approval to the bundle router (it can't: msg.sender is this contract).
    function steal(address token, address victim, address router) external {
        TToken(token).transferFrom(victim, address(this), 1);
        router;
    }
}

contract ArcBundleSwapRouterTest is Test {
    address constant FEE = 0xa6274c9b22C127143B201294EDdc51C344444444;
    TUsdc usdc;
    TToken token;
    MockAgg agg;
    ArcBundleSwapRouter r;
    uint256[] keys;
    address[] ws;

    function setUp() public {
        usdc = new TUsdc();
        token = new TToken();
        agg = new MockAgg();
        r = new ArcBundleSwapRouter(address(usdc), FEE, address(agg));
        for (uint256 i; i < 50; ++i) {
            uint256 k = uint256(keccak256(abi.encode("sw", i)));
            keys.push(k);
            ws.push(vm.addr(k));
        }
    }

    function _wallets(uint256 n) internal view returns (address[] memory w) {
        w = new address[](n);
        for (uint256 i; i < n; ++i) w[i] = ws[i];
    }

    function _orders(ArcBundleSwapRouter.Route memory rt, uint256 n, uint256[] memory amts, bytes memory data, uint256 minOut)
        internal view returns (ArcBundleSwapRouter.Order[] memory os)
    {
        bytes32 bid = r.bundleIdOf(_wallets(n));
        os = new ArcBundleSwapRouter.Order[](n);
        uint256 dl = block.timestamp + 600;
        for (uint256 i; i < n; ++i) {
            bytes32 d = r.orderDigest(rt, amts[i], minOut, keccak256(data), bid, r.nonces(ws[i]), dl);
            (uint8 v, bytes32 rr, bytes32 s) = vm.sign(keys[i], d);
            os[i] = ArcBundleSwapRouter.Order({wallet: ws[i], amountIn: amts[i], minOut: minOut, deadline: dl, sig: abi.encodePacked(rr, s, v)});
        }
    }

    function _buy(uint256 n, uint256 each, uint16 feeBps, uint256 keepBps) internal returns (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) {
        rt = ArcBundleSwapRouter.Route({token: address(token), sell: false, feeBps: feeBps});
        uint256[] memory amts = new uint256[](n);
        ps = new ArcBundleSwapRouter.Permit[](n);
        for (uint256 i; i < n; ++i) { amts[i] = each; usdc.mint(ws[i], each); ps[i] = ArcBundleSwapRouter.Permit({value: each, deadline: block.timestamp + 600, v: 27, r: 0, s: 0}); }
        uint256 spend = n * each - (n * each * feeBps) / 10_000;
        data = abi.encodeCall(MockAgg.swap, (address(usdc), address(token), spend, keepBps, 1e18, 1e6));
        os = _orders(rt, n, amts, data, 0);
    }

    function test_buy_one_swap_pro_rata_and_fee() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(10, 10e6, 200, 0);
        uint256 out = r.bundleSwap(rt, os, ps, data);
        assertEq(out, 98e18);
        assertEq(usdc.balanceOf(FEE), 2e6);
        for (uint256 i; i < 10; ++i) assertEq(token.balanceOf(ws[i]), 9.8e18);
        assertEq(usdc.balanceOf(address(r)), 0);
        assertEq(token.balanceOf(address(r)), 0);
    }

    function test_buy_unused_input_refunded() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(4, 10e6, 200, 1000);
        r.bundleSwap(rt, os, ps, data);
        uint256 back;
        for (uint256 i; i < 4; ++i) back += usdc.balanceOf(ws[i]);
        assertEq(back, 3.92e6); // 10% of the 39.2 spent
        assertEq(usdc.balanceOf(address(r)), 0);
    }

    function test_sell_one_swap_fee_on_out() public {
        ArcBundleSwapRouter.Route memory rt = ArcBundleSwapRouter.Route({token: address(token), sell: true, feeBps: 400});
        uint256 n = 12;
        uint256[] memory amts = new uint256[](n);
        for (uint256 i; i < n; ++i) { amts[i] = (i + 1) * 1e18; token.mint(ws[i], amts[i]); vm.prank(ws[i]); token.approve(address(r), type(uint256).max); }
        bytes memory data = abi.encodeCall(MockAgg.swap, (address(token), address(usdc), 78e18, 0, 1e6, 1e18));
        ArcBundleSwapRouter.Order[] memory os = _orders(rt, n, amts, data, 0);
        uint256 out = r.bundleSwap(rt, os, new ArcBundleSwapRouter.Permit[](0), data);
        assertEq(out, 78e6);
        assertEq(usdc.balanceOf(FEE), 3.12e6);
        assertApproxEqAbs(usdc.balanceOf(ws[11]), usdc.balanceOf(ws[0]) * 12, 12);
        assertEq(token.balanceOf(address(r)), 0);
        assertEq(usdc.balanceOf(address(r)), 0);
    }

    function test_fifty_wallets_gas() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(50, 1e6 + 3, 1000, 0);
        uint256 g = gasleft();
        r.bundleSwap(rt, os, ps, data);
        emit log_named_uint("gas 50-wallet buy (mock swap)", g - gasleft());
    }

    function test_changed_swap_data_rejected() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps,) = _buy(3, 10e6, 200, 0);
        bytes memory other = abi.encodeCall(MockAgg.swap, (address(usdc), address(token), 29.4e6, 0, 1, 1e6)); // terrible rate
        vm.expectRevert(ArcBundleSwapRouter.BadSignature.selector);
        r.bundleSwap(rt, os, ps, other);
    }

    function test_one_order_peeled_off_rejected() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(3, 10e6, 200, 0);
        ArcBundleSwapRouter.Order[] memory one = new ArcBundleSwapRouter.Order[](1);
        one[0] = os[0];
        ArcBundleSwapRouter.Permit[] memory p1 = new ArcBundleSwapRouter.Permit[](1);
        p1[0] = ps[0];
        vm.expectRevert(ArcBundleSwapRouter.BadSignature.selector); // bundle id differs
        r.bundleSwap(rt, one, p1, data);
    }

    function test_fee_and_side_bound() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(2, 10e6, 200, 0);
        rt.feeBps = 0;
        vm.expectRevert(ArcBundleSwapRouter.BadSignature.selector);
        r.bundleSwap(rt, os, ps, data);
        rt.feeBps = 200; rt.sell = true;
        vm.expectRevert(ArcBundleSwapRouter.BadSignature.selector);
        r.bundleSwap(rt, os, ps, data);
    }

    function test_replay_rejected() public {
        (ArcBundleSwapRouter.Route memory rt, ArcBundleSwapRouter.Order[] memory os, ArcBundleSwapRouter.Permit[] memory ps, bytes memory data) = _buy(2, 10e6, 200, 0);
        r.bundleSwap(rt, os, ps, data);
        usdc.mint(ws[0], 10e6); usdc.mint(ws[1], 10e6);
        vm.expectRevert(ArcBundleSwapRouter.BadSignature.selector);
        r.bundleSwap(rt, os, ps, data);
    }

    function test_min_out_enforced() public {
        ArcBundleSwapRouter.Route memory rt = ArcBundleSwapRouter.Route({token: address(token), sell: false, feeBps: 200});
        uint256[] memory amts = new uint256[](2);
        ArcBundleSwapRouter.Permit[] memory ps = new ArcBundleSwapRouter.Permit[](2);
        for (uint256 i; i < 2; ++i) { amts[i] = 10e6; usdc.mint(ws[i], 10e6); ps[i] = ArcBundleSwapRouter.Permit({value: 10e6, deadline: block.timestamp + 600, v: 27, r: 0, s: 0}); }
        bytes memory data = abi.encodeCall(MockAgg.swap, (address(usdc), address(token), 19.6e6, 0, 1e18, 1e6));
        ArcBundleSwapRouter.Order[] memory os = _orders(rt, 2, amts, data, 10e18); // each wants 10, gets 9.8
        vm.expectRevert(ArcBundleSwapRouter.Slippage.selector);
        r.bundleSwap(rt, os, ps, data);
    }

    function test_hostile_payload_cannot_reach_wallet_approvals() public {
        // a wallet that approved the router for sells; a bundle whose (self-signed) payload tries to spend it
        token.mint(ws[5], 100e18);
        vm.prank(ws[5]); token.approve(address(r), type(uint256).max);
        ArcBundleSwapRouter.Route memory rt = ArcBundleSwapRouter.Route({token: address(token), sell: false, feeBps: 0});
        uint256[] memory amts = new uint256[](1);
        amts[0] = 1e6; usdc.mint(ws[0], 1e6);
        ArcBundleSwapRouter.Permit[] memory ps = new ArcBundleSwapRouter.Permit[](1);
        ps[0] = ArcBundleSwapRouter.Permit({value: 1e6, deadline: block.timestamp + 600, v: 27, r: 0, s: 0});
        bytes memory data = abi.encodeCall(MockAgg.steal, (address(token), ws[5], address(r)));
        ArcBundleSwapRouter.Order[] memory os = _orders(rt, 1, amts, data, 0);
        vm.expectRevert(); // the aggregator is msg.sender of the transferFrom: no allowance from the victim
        r.bundleSwap(rt, os, ps, data);
        assertEq(token.balanceOf(ws[5]), 100e18);
    }

    function test_constructor_needs_code() public {
        vm.expectRevert(ArcBundleSwapRouter.BadConfig.selector);
        new ArcBundleSwapRouter(address(usdc), FEE, address(0xBEEF));
    }
}
